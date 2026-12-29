import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EmbeddingConfig, EnrichConfig, LlmFeatureConfig } from './config.ts';
import { abortableSleep, acquireModelSlot, BackgroundDeferredError, type BackgroundOperation } from '../models/concurrency.ts';
import { ModelHttpError, ModelNotSetError } from './llm.ts';
import { BatchMismatch, modelErrorCode } from './errors.ts';
import { recordErrorSafely } from '../operations/errors.ts';
import { checkModelBudget, estimateEmbeddingTokens, QuotaError } from '../quotas.ts';
import { inputHash } from './hash.ts';
import {
  currentEmbeddingModel,
  getDoneEnrichment,
  getEnrichment,
  insertEnrichment,
  insertLlmUsage,
  loadItem,
} from './db.ts';
import { isSocialPlatform } from '../social/types.ts';
import {
  adoptStoredStatus,
  claimsActive,
  enrichmentClaimKey,
  leaseLost,
  themeDocumentClaimKey,
  themeQueryClaimKey,
  withWorkClaim,
  workspaceThemeClaimKey,
} from './claim.ts';

export const EMBEDDING_KIND = 'embedding';
const EMBEDDING_VERSION = 'v1';
const TIMEOUT_MS = 180_000;

/** The `embedding_query` enrichment stores the query-side embedding of a story (worded with the
 * embedding query template, if any), used when the story is a *preference* (liked/less) and compared
 * against candidate stories' document embeddings. */
export const EMBEDDING_QUERY_KIND = 'embedding_query';
const EMBEDDING_QUERY_VERSION = 'v1';

/**
 * The query-side template suggested for Qwen3-Embedding models, which expect an instruction on the query
 * (preference) side only; candidates stay plain documents. It is never applied unless chosen under
 * Settings → Models. Until M10 it was always applied.
 */
export const QWEN3_QUERY_TEMPLATE =
  'Instruct: Given a news story or discussion theme, retrieve the most similar stories and themes\nQuery: {text}';

/** Word a preference text for the query side: as it is, or inside the configured template. */
export function queryEmbeddingInput(text: string, template = ''): string {
  return template.includes('{text}') ? template.replaceAll('{text}', text) : text;
}

export type EnrichStatus = 'done' | 'skipped' | 'unsupported' | 'failed' | 'over_limit';

/** Cosine similarity between two vectors. Vectors of unequal length compare on
 * their shared prefix (defensive; all real vectors here share one dimension). */
export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Normalize a theme string for caching: same casing and whitespace collapse
 * so "Post-quantum  crypto" and "post-quantum crypto" share one embedding. */
export function normalizeTheme(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The story embedding input: title, the article's one-line gist and summary. */
export function storyEmbeddingInput(title: string, oneLine: string, summary: string): string {
  return [title, oneLine, summary].filter((s) => s.trim().length > 0).join('\n');
}

interface EmbeddingResponse {
  data?: Array<{ embedding?: unknown; index?: unknown }>;
  usage?: { prompt_tokens?: number; total_tokens?: number };
}

/**
 * Ask an OpenAI-compatible `/embeddings` endpoint for vectors. Entries are put back in input order by
 * their `index` when the server gives one. A single input is sent as a plain string, which servers that
 * reject arrays accept.
 */
export async function embedOnce(cfg: LlmFeatureConfig, inputs: string[], opts: { timeoutMs?: number; signal?: AbortSignal; interactive?: boolean; backgroundOperation?: BackgroundOperation } = {}): Promise<{ vectors: number[][]; inputTokens: number | undefined }> {
  if (!cfg.baseUrl || !cfg.model) throw new ModelNotSetError('embedding');
  const release = await acquireModelSlot('embedding', opts.signal,
    { interactive: opts.interactive, background: cfg.background === true, operation: opts.backgroundOperation });
  try {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS);
    const res = await fetch(`${cfg.baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: cfg.model, input: inputs.length === 1 ? inputs[0] : inputs }),
      signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    });
    if (!res.ok) throw new ModelHttpError('embedding', res.status, await res.text());
    const data = (await res.json()) as EmbeddingResponse;
    const entries = Array.isArray(data.data) ? data.data : [];
    const indexed = entries.every((e, i) => Number.isInteger(e?.index)) && new Set(entries.map((e) => e.index)).size === entries.length;
    const ordered = indexed ? [...entries].sort((a, b) => (a.index as number) - (b.index as number)) : entries;
    const vectors = ordered.map((entry) => (Array.isArray(entry?.embedding) ? entry.embedding.map(Number) : []));
    if (vectors.length !== inputs.length) throw new BatchMismatch(`${vectors.length} vectors for ${inputs.length} inputs`);
    return { vectors, inputTokens: data.usage?.prompt_tokens ?? data.usage?.total_tokens };
  } finally {
    release();
  }
}

/** Endpoints and models that answer only one input at a time, learnt and remembered for the process. */
const oneAtATime = new Set<string>();
export function forgetEmbeddingQuirks(): void { oneAtATime.clear(); }
export function embedsOneAtATime(cfg: LlmFeatureConfig): boolean { return oneAtATime.has(JSON.stringify([cfg.baseUrl, cfg.model])); }

async function withRetry<T>(fn: () => Promise<T>, attempts = 3, signal?: AbortSignal): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw signal.reason ?? error;
      const permanent = error instanceof BackgroundDeferredError || error instanceof ModelNotSetError || error instanceof BatchMismatch ||
        (error instanceof ModelHttpError && error.status < 500 && error.status !== 429 && error.status !== 408);
      if (permanent) break;
      if (attempt < attempts - 1) {
        await abortableSleep(1000 * (attempt + 1), signal);
      }
    }
  }
  throw lastError;
}

/**
 * Embed a list of inputs in batches. Writes one `llm_usage` row per batch. When a batch fails with a
 * client error, or comes back with the wrong number of vectors, the endpoint is asked one input at a time
 * from then on.
 */
type EmbeddingOutcome = { vector: number[] } | { error: unknown };

export interface EmbedManyOptions { enforceBudget?: boolean; quotasOn?: boolean }

async function embedManyOutcomes(
  db: Kysely<Database>,
  cfg: LlmFeatureConfig,
  inputs: string[],
  batchSize: number,
  workspaceId?: string | null,
  continueOnInputError = false,
  signal?: AbortSignal,
  opts: EmbedManyOptions = {},
): Promise<EmbeddingOutcome[]> {
  const outcomes: EmbeddingOutcome[] = [];
  const key = JSON.stringify([cfg.baseUrl, cfg.model]);
  const backgroundOperation = cfg.background ? { started: false } : undefined;
  for (let i = 0; i < inputs.length;) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
    const size = oneAtATime.has(key) ? 1 : Math.max(1, batchSize);
    const chunk = inputs.slice(i, i + size);
    if (opts.enforceBudget !== false) {
      await checkModelBudget(db, workspaceId, estimateEmbeddingTokens(chunk), { quotasOn: opts.quotasOn });
    }
    let result: Awaited<ReturnType<typeof embedOnce>>;
    try {
      result = await withRetry(() => embedOnce(cfg, chunk, { signal, backgroundOperation }), 3, signal);
    } catch (error) {
      if (error instanceof BackgroundDeferredError) throw error;
      if (signal?.aborted) throw signal.reason ?? error;
      const batchProblem = error instanceof BatchMismatch || (error instanceof ModelHttpError && error.status >= 400 && error.status < 500
        && ![401, 403, 404, 408, 429].includes(error.status));
      if (chunk.length > 1 && batchProblem) { oneAtATime.add(key); continue; }
      await recordErrorSafely(db, { place: 'model:embedding', code: modelErrorCode(error), error });
      if (continueOnInputError) {
        if (chunk.length === 1 && oneAtATime.has(key) && batchProblem) {
          outcomes.push({ error });
          i++;
          continue;
        }
        while (i++ < inputs.length) outcomes.push({ error });
        break;
      }
      throw error;
    }
    i += chunk.length;
    outcomes.push(...result.vectors.map(vector => ({ vector })));
    const estimated = result.inputTokens === undefined;
    await insertLlmUsage(db, {
      feature: EMBEDDING_KIND,
      workspaceId,
      model: cfg.model,
      inputTokens: result.inputTokens ?? estimateEmbeddingTokens(chunk),
      outputTokens: 0,
      estimated,
    });
  }
  return outcomes;
}

export async function embedMany(
  db: Kysely<Database>, cfg: LlmFeatureConfig, inputs: string[], batchSize: number, workspaceId?: string | null, signal?: AbortSignal,
  opts: EmbedManyOptions = {},
): Promise<number[][]> {
  const outcomes = await embedManyOutcomes(db, cfg, inputs, batchSize, workspaceId, false, signal, opts);
  return outcomes.map(outcome => {
    if ('error' in outcome) throw outcome.error;
    return outcome.vector;
  });
}

/**
 * The `embedding` enrichment: compute a vector for a story item from its title,
 * `one_line` and summary. Output is `{ embedding: number[] }`, stored in the
 * enrichment output (JSON) like every other enrichment; the vector is read back
 * as a number array and cosine similarity is computed in TypeScript.
 */
type PreparedStory = { status: EnrichStatus } |
  { itemId: string; input: string; hash: string; workspaceId: string | null; shared: boolean };

async function prepareStoryEmbedding(db: Kysely<Database>, itemId: string, config: EnrichConfig): Promise<PreparedStory> {
  const model = config.embedding.model;

  const item = await loadItem(db, itemId);
  const articleSummary = await getDoneEnrichment(db, itemId, 'article_summary');
  const output = articleSummary?.output as { summary?: string; one_line?: string } | null | undefined;
  const summary = typeof output?.summary === 'string' ? output.summary : '';
  const oneLine = typeof output?.one_line === 'string' ? output.one_line : '';
  const social = item && isSocialPlatform(item.source_platform);
  const socialData = item?.raw?.social as {external?:{title?:string};quote?:{text?:string};mediaDescriptions?:string[]} | undefined;
  // Post text, link-card title and the quoted post's text (calibrated on real data, Dec 2026). Posts
  // stored without a quoted text keep their earlier input, so they aren't re-embedded. Instagram has
  // no link-card or quoted text; its caption and image alt text carry the post's meaning.
  const altText = item?.source_platform === 'instagram'
    ? (socialData?.mediaDescriptions ?? []).filter(Boolean).join('\n').slice(0, 2000) : '';
  const input = social ? [item.content_text??'',socialData?.external?.title??'',socialData?.quote?.text??'',altText].filter(Boolean).join('\n') :
    storyEmbeddingInput(item?.title ?? '', oneLine, summary);

  if (!input) {
    await insertEnrichment(db, {
      itemId,
      kind: EMBEDDING_KIND,
      inputHash: inputHash(EMBEDDING_VERSION, ''),
      promptVersion: EMBEDDING_VERSION,
      model,
      status: 'unsupported',
      output: null,
      error: 'no article summary available',
    });
    return { status: 'unsupported' as const };
  }

  const hash = inputHash(EMBEDDING_VERSION, input);
  const existing = await getEnrichment(db, itemId, EMBEDDING_KIND, hash, EMBEDDING_VERSION);
  // A vector from another embedding model is stale: embed again (the row is replaced).
  if (existing && existing.status === 'done' && existing.model === model) return { status: 'skipped' as const };

  return { itemId, input, hash, workspaceId: item?.owner_workspace_id ?? null,
    shared: item?.owner_workspace_id === null };
}

/** Embed batches without combining texts belonging to different workspaces. */
export async function runStoryEmbeddings(
  db: Kysely<Database>, itemIds: string[], config: EnrichConfig,
  hooks: { check?: () => Promise<void>; progress?: (id: string, status: EnrichStatus) => Promise<void>; signal?: AbortSignal;
    chargeWorkspace?: boolean; enforceBudget?: boolean; quotasOn?: boolean } = {},
): Promise<EnrichStatus[]> {
  const statuses: EnrichStatus[] = [];
  let pending: Array<{ itemId: string; input: string; hash: string; workspaceId: string | null; shared: boolean }> = [];
  const flush = async () => {
    if (!pending.length) return;
    await hooks.check?.();
    const batch = pending;
    pending = [];
    const shared = batch[0]!.shared;
    const adopted = new Map<string, EnrichStatus>();
    const check = async (): Promise<{ value: EnrichStatus[] } | null> => {
      if (batch.every(entry => adopted.has(entry.itemId))) {
        return { value: batch.map(entry => adopted.get(entry.itemId)!) };
      }
      for (const entry of batch) {
        if (adopted.has(entry.itemId)) continue;
        const stored = await getEnrichment(db, entry.itemId, EMBEDDING_KIND, entry.hash, EMBEDDING_VERSION);
        // A done vector from another embedding model is stale, never adopted.
        const status = stored?.status === 'done' && stored.model !== config.embedding.model
          ? null : adoptStoredStatus(stored, { claims: shared && claimsActive(), negativeCache: true });
        if (status !== null) adopted.set(entry.itemId, status);
      }
      return batch.every(entry => adopted.has(entry.itemId))
        ? { value: batch.map(entry => adopted.get(entry.itemId)!) } : null;
    };
    const ordered = await withWorkClaim(db, shared,
      batch.map(entry => enrichmentClaimKey(entry.itemId, EMBEDDING_KIND, entry.hash, EMBEDDING_VERSION, config.embedding.model)),
      { signal: hooks.signal, check }, async info => {
        const remaining = batch.filter(entry => !adopted.has(entry.itemId));
        if (remaining.length) {
          let outcomes: EmbeddingOutcome[] | undefined;
          let failure: unknown;
          try {
            const workspaceId = hooks.chargeWorkspace === false ? null : remaining[0]!.workspaceId;
            outcomes = await embedManyOutcomes(db, config.embedding, remaining.map(p => p.input), config.embeddingBatchSize,
              workspaceId, true, hooks.signal, { enforceBudget: hooks.enforceBudget, quotasOn: hooks.quotasOn });
          } catch (error) { failure = error; }
          if (hooks.signal?.aborted) throw failure ?? hooks.signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
          if (failure instanceof BackgroundDeferredError) throw failure;
          if (failure instanceof QuotaError) {
            for (const entry of remaining) adopted.set(entry.itemId, 'over_limit');
          } else for (let i = 0; i < remaining.length; i++) {
            const entry = remaining[i]!;
            const outcome = outcomes?.[i];
            const vector = outcome && 'vector' in outcome ? outcome.vector : undefined;
            const itemFailure = outcome && 'error' in outcome ? outcome.error : failure;
            if (!vector?.length && hooks.signal?.aborted) throw itemFailure ?? hooks.signal.reason;
            const status: EnrichStatus = vector?.length ? 'done' : 'failed';
            if (!(await info.stillOwns())) leaseLost();
            await insertEnrichment(db, {
              itemId: entry.itemId, kind: EMBEDDING_KIND, inputHash: entry.hash,
              promptVersion: EMBEDDING_VERSION, model: config.embedding.model, status,
              output: status === 'done' ? { embedding: vector } : null,
              error: status === 'done' ? null : vector && !vector.length ? 'model-no-vector' : modelErrorCode(itemFailure),
            });
            adopted.set(entry.itemId, status);
          }
        }
        return batch.map(entry => adopted.get(entry.itemId)!);
      });
    for (let i = 0; i < batch.length; i++) {
      const entry = batch[i]!;
      const status = ordered[i]!;
      statuses.push(status);
      await hooks.progress?.(entry.itemId, status);
    }
  };
  for (const itemId of itemIds) {
    await hooks.check?.();
    const prepared = await prepareStoryEmbedding(db, itemId, config);
    if ('status' in prepared) {
      await flush();
      statuses.push(prepared.status);
      await hooks.progress?.(itemId, prepared.status);
    } else {
      if (pending.length && pending[0]!.workspaceId !== prepared.workspaceId) await flush();
      pending.push(prepared);
      if (pending.length >= Math.max(1, config.embeddingBatchSize)) await flush();
    }
  }
  await flush();
  return statuses;
}

export async function runStoryEmbedding(db: Kysely<Database>, itemId: string, config: EnrichConfig): Promise<EnrichStatus> {
  return (await runStoryEmbeddings(db, [itemId], config))[0]!;
}

interface ThemeEmbeddingRow {
  id: string;
  theme_text: string;
  theme_norm: string;
  model: string;
  input_hash: string;
  embedding: number[];
  query_embedding: number[] | null;
  query_template: string | null;
}

/** The global cache may only contain themes actually produced by shared items.
 * Check provenance here, at both write entry points, even for system callers.
 * Returns the themes a shared source's discussion summary has; any other theme text may be private. */
export async function sharedThemeTexts(db: Kysely<Database>, themes: string[]): Promise<string[]> {
  if (!themes.length) return [];
  const rows = await sql<{ theme: string }>`
    select distinct t.theme from enrichment e
    join item i on i.id = e.item_id join source s on s.id = i.source_id
    cross join lateral jsonb_array_elements_text(
      case when jsonb_typeof(e.output->'themes') = 'array' then e.output->'themes' else '[]'::jsonb end
    ) t(theme)
    where s.scope = 'shared' and e.kind = 'discussion_summary' and e.status = 'done'
  `.execute(db);
  const allowed = new Set(rows.rows.map((r) => normalizeTheme(r.theme)));
  return themes.filter((theme) => allowed.has(normalizeTheme(theme)));
}

function toRealArrayLiteral(values: number[]): string {
  return `{${values.map((v) => (Number.isFinite(v) ? String(v) : '0')).join(',')}}`;
}

async function loadThemeEmbeddings(
  db: Kysely<Database>,
  norms: string[],
): Promise<ThemeEmbeddingRow[]> {
  const result = await sql<ThemeEmbeddingRow>`
    select id, theme_text, theme_norm, model, input_hash, embedding, query_embedding, query_template
    from theme_embedding
    where theme_norm = any(${norms}::text[])
  `.execute(db);
  return result.rows;
}

async function insertThemeEmbedding(
  db: Kysely<Database>,
  e: { themeText: string; themeNorm: string; model: string; inputHash: string; embedding: number[] },
): Promise<void> {
  const current = await currentEmbeddingModel(db);
  await sql`
    insert into theme_embedding (theme_text, theme_norm, model, input_hash, embedding)
    values (${e.themeText}, ${e.themeNorm}, ${e.model}, ${e.inputHash}, ${toRealArrayLiteral(e.embedding)}::real[])
    on conflict (theme_norm) do update set
      model = excluded.model, input_hash = excluded.input_hash,
      embedding = excluded.embedding, updated_at = now(),
      -- a query vector from another model is stale with the document vector it replaces
      query_embedding = case when theme_embedding.model = excluded.model then theme_embedding.query_embedding end,
      query_template = case when theme_embedding.model = excluded.model then theme_embedding.query_template end
    where not (theme_embedding.model = ${current} and ${current} <> '' and excluded.model <> ${current})
  `.execute(db);
}

/**
 * Ensure an embedding exists for each theme string, cached by normalized theme
 * text. Returns a map from normalized theme text to its vector. Missing themes
 * are embedded in batches and cached for every later workspace/story.
 *
 * Theme embeddings use a dedicated `theme_embedding` table (rather than the
 * `enrichment` table) because themes are free-form strings, not items: the
 * enrichment table's uniqueness is `(item_id, kind, input_hash, prompt_version)`
 * and cannot cache a theme by text. A `real[]` column keeps the vector a
 * first-class, queryable value while cosine similarity stays in TypeScript.
 */
export async function ensureThemeEmbeddings(
  db: Kysely<Database>,
  themes: string[],
  config: EnrichConfig,
  cacheOnly = false,
  signal?: AbortSignal,
): Promise<Map<string, number[]>> {
  themes = await sharedThemeTexts(db, themes);
  const normToText = new Map<string, string>();
  for (const theme of themes) {
    const norm = normalizeTheme(theme);
    if (norm && !normToText.has(norm)) normToText.set(norm, theme);
  }
  const result = new Map<string, number[]>();
  const norms = [...normToText.keys()];
  if (norms.length === 0) return result;

  // Only vectors from the current embedding model count; others are re-embedded (or, cache-only, missing).
  for (const row of await loadThemeEmbeddings(db, norms)) {
    if (row.model === config.embedding.model) result.set(row.theme_norm, row.embedding);
  }

  const missing = norms.filter((norm) => !result.has(norm));
  if (cacheOnly || missing.length === 0) return result;

  const check = async (): Promise<{ value: void } | null> => {
    for (const row of await loadThemeEmbeddings(db, missing)) {
      if (row.model === config.embedding.model) result.set(row.theme_norm, row.embedding);
    }
    return missing.every((norm) => result.has(norm)) ? { value: undefined } : null;
  };
  await withWorkClaim(db, true, missing.map((norm) => themeDocumentClaimKey(config.embedding.model, norm)),
    { signal, check }, async info => {
      const todo = missing.filter((norm) => !result.has(norm));
      if (!todo.length) return;
      const vectors = await embedMany(
        db,
        config.embedding,
        todo.map((norm) => normToText.get(norm)!),
        config.embeddingBatchSize,
        undefined,
        signal,
      );
      if (!(await info.stillOwns())) leaseLost();
      for (let i = 0; i < todo.length; i++) {
        const norm = todo[i]!;
        const embedding = vectors[i];
        if (!embedding || embedding.length === 0) continue;
        await insertThemeEmbedding(db, {
          themeText: normToText.get(norm)!,
          themeNorm: norm,
          model: config.embedding.model,
          inputHash: inputHash(EMBEDDING_VERSION, norm),
          embedding,
        });
        result.set(norm, embedding);
      }
    });
  return result;
}

async function updateThemeQueryEmbedding(
  db: Kysely<Database>,
  norm: string,
  config: EmbeddingConfig,
  queryEmbedding: number[],
): Promise<void> {
  await sql`
    update theme_embedding
    set query_embedding = ${toRealArrayLiteral(queryEmbedding)}::real[],
        query_template = ${config.queryTemplate ?? ''}, updated_at = now()
    where theme_norm = ${norm} and model = ${config.model}
  `.execute(db);
}

/**
 * Ensure a *query* embedding (worded with the query template, if any) exists
 * for each theme, cached in `theme_embedding.query_embedding` for the current
 * model and template. Returns a map keyed by the original theme text. The
 * preference side (liked/less themes) is compared to candidate themes as
 * query-vs-document. The document rows are ensured first (themes come from
 * discussions so they normally already exist), then any missing query
 * embeddings are computed in one batch.
 */
export async function ensureThemeQueryEmbeddings(
  db: Kysely<Database>,
  themes: string[],
  config: EnrichConfig,
  cacheOnly = false,
  workspaceId?: string,
  signal?: AbortSignal,
  opts: { chargeWorkspace?: boolean } = {},
): Promise<Map<string, number[]>> {
  if (workspaceId) return ensureWorkspaceThemeQueries(db, workspaceId, themes, config, cacheOnly, signal, opts);
  themes = await sharedThemeTexts(db, themes);
  const normToText = new Map<string, string>();
  for (const theme of themes) {
    const norm = normalizeTheme(theme);
    if (norm && !normToText.has(norm)) normToText.set(norm, theme);
  }
  const result = new Map<string, number[]>();
  const norms = [...normToText.keys()];
  if (norms.length === 0) return result;

  // Ensure a row exists for every theme (computes document embeddings only if
  // the theme is genuinely new).
  if (!cacheOnly) await ensureThemeEmbeddings(db, [...normToText.values()], config, false, signal);

  const missing: Array<{ norm: string; text: string }> = [];
  const haveQuery = new Set<string>();
  for (const row of await loadThemeEmbeddings(db, norms)) {
    const current = row.model === config.embedding.model && (row.query_template ?? '') === (config.embedding.queryTemplate ?? '');
    if (current && row.query_embedding && row.query_embedding.length > 0) {
      result.set(normToText.get(row.theme_norm) ?? row.theme_text, row.query_embedding);
      haveQuery.add(row.theme_norm);
    }
  }
  for (const norm of norms) {
    if (!haveQuery.has(norm)) missing.push({ norm, text: normToText.get(norm)! });
  }

  if (cacheOnly || missing.length === 0) return result;

  const check = async (): Promise<{ value: void } | null> => {
    for (const row of await loadThemeEmbeddings(db, missing.map((m) => m.norm))) {
      const current = row.model === config.embedding.model && (row.query_template ?? '') === (config.embedding.queryTemplate ?? '');
      if (current && row.query_embedding && row.query_embedding.length > 0) {
        result.set(normToText.get(row.theme_norm) ?? row.theme_text, row.query_embedding);
      }
    }
    return missing.every((m) => result.has(m.text)) ? { value: undefined } : null;
  };
  await withWorkClaim(db, true, missing.map((m) => themeQueryClaimKey(config.embedding.model,
    config.embedding.queryTemplate ?? '', m.norm)), { signal, check }, async info => {
      const todo = missing.filter((m) => !result.has(m.text));
      if (todo.length === 0) return;
      const vectors = await embedMany(
        db,
        config.embedding,
        todo.map((m) => queryEmbeddingInput(m.text, config.embedding.queryTemplate)),
        config.embeddingBatchSize,
        undefined,
        signal,
        { enforceBudget: false },
      );
      if (!(await info.stillOwns())) leaseLost();
      for (let i = 0; i < todo.length; i++) {
        const { norm, text } = todo[i]!;
        const embedding = vectors[i];
        if (!embedding || embedding.length === 0) continue;
        await updateThemeQueryEmbedding(db, norm, config.embedding, embedding);
        result.set(text, embedding);
      }
    });
  return result;
}

/**
 * Ensure an instruction-prefixed *query* embedding exists for each story item,
 * stored as an `embedding_query` enrichment. Returns a map keyed by item id.
 * Stories with no article summary have no query embedding and are skipped.
 */
export async function ensureStoryQueryEmbeddings(
  db: Kysely<Database>,
  itemIds: string[],
  config: EnrichConfig,
  cacheOnly = false,
  workspaceId?: string,
  signal?: AbortSignal,
  opts: { chargeWorkspace?: boolean } = {},
): Promise<Map<string, number[]>> {
  const result = new Map<string, number[]>();
  const unique = [...new Set(itemIds)];
  if (unique.length === 0) return result;

  const inputs: Array<{ itemId: string; text: string; owner: string | null }> = [];
  for (const itemId of unique) {
    const item = await loadItem(db, itemId);
    if (!item || (workspaceId && item.owner_workspace_id && item.owner_workspace_id !== workspaceId)) continue;
    const articleSummary = await getDoneEnrichment(db, itemId, 'article_summary');
    const output = articleSummary?.output as { summary?: string; one_line?: string } | null | undefined;
    const summary = typeof output?.summary === 'string' ? output.summary : '';
    const oneLine = typeof output?.one_line === 'string' ? output.one_line : '';
    const docText = storyEmbeddingInput(item?.title ?? '', oneLine, summary);
    if (!docText) continue;
    inputs.push({ itemId, text: queryEmbeddingInput(docText, config.embedding.queryTemplate), owner: item.owner_workspace_id });
  }

  const missing: typeof inputs = [];
  for (const input of inputs) {
    const hash = inputHash(EMBEDDING_QUERY_VERSION, input.text);
    const existing = await getEnrichment(db, input.itemId, EMBEDDING_QUERY_KIND, hash, EMBEDDING_QUERY_VERSION);
    // The hash covers the template; the model must match too.
    const vec = existing?.status === 'done' && existing.model === config.embedding.model
      ? (existing.output as { embedding?: number[] } | undefined)?.embedding
      : undefined;
    if (vec && vec.length > 0) {
      result.set(input.itemId, vec);
    } else {
      missing.push(input);
    }
  }

  if (cacheOnly || missing.length === 0) return result;

  const byOwner = new Map<string | null, typeof inputs>();
  for (const entry of missing) byOwner.set(entry.owner, [...(byOwner.get(entry.owner) ?? []), entry]);
  for (const [owner, entries] of byOwner) {
    const check = async (): Promise<{ value: void } | null> => {
      for (const entry of entries) {
        if (result.has(entry.itemId)) continue;
        const hash = inputHash(EMBEDDING_QUERY_VERSION, entry.text);
        const existing = await getEnrichment(db, entry.itemId, EMBEDDING_QUERY_KIND, hash, EMBEDDING_QUERY_VERSION);
        const vec = existing?.status === 'done' && existing.model === config.embedding.model
          ? (existing.output as { embedding?: number[] } | undefined)?.embedding
          : undefined;
        if (vec && vec.length > 0) result.set(entry.itemId, vec);
      }
      return entries.every(entry => result.has(entry.itemId)) ? { value: undefined } : null;
    };
    const work = async (info: { stillOwns: () => Promise<boolean> }): Promise<void> => {
      const todo = entries.filter(entry => !result.has(entry.itemId));
      if (!todo.length) return;
      const vectors = await embedMany(db, config.embedding, todo.map(entry => entry.text), config.embeddingBatchSize,
        opts.chargeWorkspace === false ? null : owner, signal, { enforceBudget: false });
      if (!(await info.stillOwns())) leaseLost();
      for (let i = 0; i < todo.length; i++) {
        const { itemId, text } = todo[i]!;
        const embedding = vectors[i];
        if (!embedding || embedding.length === 0) continue;
        await insertEnrichment(db, {
          itemId,
          kind: EMBEDDING_QUERY_KIND,
          inputHash: inputHash(EMBEDDING_QUERY_VERSION, text),
          promptVersion: EMBEDDING_QUERY_VERSION,
          model: config.embedding.model,
          status: 'done',
          output: { embedding },
          error: null,
        });
        result.set(itemId, embedding);
      }
    };
    if (owner === null) {
      await withWorkClaim(db, true, entries.map(entry => enrichmentClaimKey(entry.itemId, EMBEDDING_QUERY_KIND,
        inputHash(EMBEDDING_QUERY_VERSION, entry.text), EMBEDDING_QUERY_VERSION, config.embedding.model)),
        { signal, check }, work);
    } else {
      await check();
      await work({ stillOwns: async () => true });
    }
  }
  return result;
}

/** Same query path as themes, but private text is cached only in its owning workspace and model. */
async function ensureWorkspaceThemeQueries(db: Kysely<Database>, workspace: string, texts: string[], config: EnrichConfig, cacheOnly: boolean,
  signal?: AbortSignal, opts: { chargeWorkspace?: boolean } = {}) {
  const result=new Map<string,number[]>();
  if(!texts.length)return result;
  const unique=new Map(texts.map(t=>[normalizeTheme(t),t]));
  const model=JSON.stringify([config.embedding.baseUrl,config.embedding.model,EMBEDDING_QUERY_VERSION,config.embedding.queryTemplate??'']);
  const rows=(await sql<{theme_norm:string;query_embedding:number[]}>`select theme_norm,query_embedding from workspace_theme_embedding
    where workspace_id=${workspace} and model=${model} and theme_norm=any(${[...unique.keys()]}::text[])`.execute(db)).rows;
  const vectors=new Map(rows.map(r=>[r.theme_norm,r.query_embedding]));
  const missing=[...unique.keys()].filter(n=>!vectors.has(n));
  if(!cacheOnly && missing.length) {
    const check = async (): Promise<{ value: void } | null> => {
      const fresh = (await sql<{theme_norm:string;query_embedding:number[]}>`select theme_norm,query_embedding from workspace_theme_embedding
        where workspace_id=${workspace} and model=${model} and theme_norm=any(${missing}::text[])`.execute(db)).rows;
      for (const row of fresh) vectors.set(row.theme_norm,row.query_embedding);
      return missing.every(n => vectors.has(n)) ? { value: undefined } : null;
    };
    await withWorkClaim(db, true, missing.map(n => workspaceThemeClaimKey(workspace, model, n)), { signal, check }, async info => {
      const todo = missing.filter(n => !vectors.has(n));
      if (!todo.length) return;
      const embedded=await embedMany(db,config.embedding,todo.map(n=>queryEmbeddingInput(unique.get(n)!,config.embedding.queryTemplate)),
        config.embeddingBatchSize, opts.chargeWorkspace === false ? null : workspace, signal, { enforceBudget: false });
      if (!(await info.stillOwns())) leaseLost();
      for(let i=0;i<todo.length;i++) {
        const vec=embedded[i];if(!vec?.length||!vec.every(Number.isFinite)||!vec.some(v=>v!==0))continue;
        await sql`insert into workspace_theme_embedding(workspace_id,theme_norm,model,query_embedding)
          values(${workspace},${todo[i]!},${model},${toRealArrayLiteral(vec)}::real[]) on conflict do nothing`.execute(db);
        vectors.set(todo[i]!,vec);
      }
    });
  }
  for(const text of texts) {const vec=vectors.get(normalizeTheme(text));if(vec)result.set(text,vec);}
  return result;
}
