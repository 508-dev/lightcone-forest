import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { readEnrichConfig, trimBaseUrl, type EnrichConfig } from '../enrich/config.ts';
import { withLegacyEnv } from '../env.ts';
import { decryptSecret, encryptSecret, secretsAvailable, type SecretContext } from '../social/crypto.ts';
import { settingDefault } from '../edition/settings.ts';
import { QWEN3_QUERY_TEMPLATE } from '../enrich/embedding.ts';

/**
 * Settings → Models: the instance's two OpenAI-compatible endpoints. Environment variables are the
 * defaults; values saved in the UI override them. API keys are stored encrypted with LF_SECRETS_KEY and
 * never shown again.
 */
export type Endpoint = 'chat' | 'embedding';
export type ValueSource = 'saved' | 'environment' | 'unset';

interface SavedEndpoint { baseUrl?: string; model?: string; apiKey?: string; queryTemplate?: string }
type SavedModels = Partial<Record<Endpoint, SavedEndpoint>>;

const MODELS_KEY = 'models';
const LAST_EMBEDDING_KEY = 'models.last_embedding_model';
const NOTICE_KEY = 'models.notice';

/** Base URL presets. They fill in the base URL only; the model name is always the reader's choice. */
export const PRESETS: ReadonlyArray<{ id: string; label: string; baseUrl: string }> = [
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { id: 'llamacpp', label: 'llama.cpp server', baseUrl: 'http://127.0.0.1:8080/v1' },
  { id: 'vllm', label: 'vLLM', baseUrl: 'http://127.0.0.1:8000/v1' },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'other', label: 'Other', baseUrl: '' },
];

/**
 * Similarity thresholds on an absolute cosine scale. Each embedding model has its own scale, so these go
 * back to their defaults when the embedding model changes. Day-centred and rank-based thresholds don't
 * (docs/models.md lists them all).
 */
export const ABSOLUTE_THRESHOLDS = [
  'scoring.min_similarity',
  'social.match_threshold',
  'social.match_band',
  'social.mute_threshold',
  'social.text_mute_threshold',
  'interests.grounding_floor',
  'interests.match_threshold',
] as const;

/** A Qwen3-Embedding model expects an instruction on the query side; the page suggests it, never applies it. */
export function suggestsQueryTemplate(model: string): string | null {
  return /qwen3[-_ .]?embed/i.test(model) ? QWEN3_QUERY_TEMPLATE : null;
}

const secretContext = (endpoint: Endpoint): SecretContext =>
  ({ workspaceId: 'instance', network: endpoint === 'chat' ? 'model-chat' : 'model-embedding', id: 'api-key' });

async function readInstance<T>(db: Kysely<Database>, key: string): Promise<T | undefined> {
  return (await sql<{ value: T }>`select value from instance_setting where key = ${key}`.execute(db)).rows[0]?.value;
}
async function writeInstance(db: Kysely<Database>, key: string, value: unknown): Promise<void> {
  await sql`insert into instance_setting (key, value) values (${key}, ${JSON.stringify(value)}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(db);
}
async function loadSaved(db: Kysely<Database>): Promise<SavedModels> {
  return (await readInstance<SavedModels>(db, MODELS_KEY)) ?? {};
}

function unlock(endpoint: Endpoint, value: string | undefined): { key?: string; unreadable: boolean } {
  if (!value) return { unreadable: false };
  try { return { key: decryptSecret(value, secretContext(endpoint)), unreadable: false }; } catch { return { unreadable: true }; }
}

/**
 * The model settings in effect: saved values over `base` (the environment, or what a test injects).
 * A saved key that can't be unlocked (the secrets key changed) is not used; the page says so.
 */
export async function resolveEnrichConfig(db: Kysely<Database>, base: EnrichConfig = readEnrichConfig()): Promise<EnrichConfig> {
  const saved = await loadSaved(db);
  const chatKey = unlock('chat', saved.chat?.apiKey).key;
  const embeddingKey = unlock('embedding', saved.embedding?.apiKey).key;
  const chat = {
    baseUrl: saved.chat?.baseUrl ?? base.articleSummary.baseUrl,
    model: saved.chat?.model ?? base.articleSummary.model,
    apiKey: chatKey ?? base.articleSummary.apiKey,
  };
  return {
    ...base,
    articleSummary: chat,
    discussionSummary: { ...chat },
    embedding: {
      baseUrl: saved.embedding?.baseUrl ?? base.embedding.baseUrl,
      model: saved.embedding?.model ?? base.embedding.model,
      apiKey: embeddingKey ?? base.embedding.apiKey,
      queryTemplate: saved.embedding?.queryTemplate ?? base.embedding.queryTemplate ?? '',
    },
  };
}

interface SavedEndpoint { inputPrice?: number; outputPrice?: number; priceModel?: string }

export interface FieldView { value: string; source: ValueSource }
export interface EndpointView {
  baseUrl: FieldView;
  model: FieldView;
  apiKey: { set: boolean; source: ValueSource; unreadable: boolean };
  inputPrice: string;
  outputPrice: string;
}
export interface ModelsView {
  chat: EndpointView;
  embedding: EndpointView & { queryTemplate: FieldView; suggestedTemplate: string | null };
  secrets: boolean;
  notice: ModelNotice | null;
}

/** What the page shows: each value, where it comes from, and only whether a key is set. */
export async function describeModels(db: Kysely<Database>, base: EnrichConfig = readEnrichConfig()): Promise<ModelsView> {
  const saved = await loadSaved(db);
  const field = (savedValue: string | undefined, baseValue: string | undefined): FieldView =>
    savedValue !== undefined ? { value: savedValue, source: 'saved' }
      : baseValue ? { value: baseValue, source: 'environment' } : { value: '', source: 'unset' };
  const keyView = (endpoint: Endpoint, savedValue: string | undefined, baseValue: string | undefined) => {
    const { key, unreadable } = unlock(endpoint, savedValue);
    return key ? { set: true, source: 'saved' as const, unreadable: false }
      : baseValue ? { set: true, source: 'environment' as const, unreadable }
        : { set: false, source: 'unset' as const, unreadable };
  };
  const embeddingModel = field(saved.embedding?.model, base.embedding.model);
  const chatModel = field(saved.chat?.model, base.articleSummary.model);
  return {
    chat: {
      baseUrl: field(saved.chat?.baseUrl, base.articleSummary.baseUrl),
      model: chatModel,
      apiKey: keyView('chat', saved.chat?.apiKey, base.articleSummary.apiKey),
      inputPrice: saved.chat?.priceModel === chatModel.value ? saved.chat?.inputPrice?.toString() ?? '' : '',
      outputPrice: saved.chat?.priceModel === chatModel.value ? saved.chat?.outputPrice?.toString() ?? '' : '',
    },
    embedding: {
      baseUrl: field(saved.embedding?.baseUrl, base.embedding.baseUrl),
      model: embeddingModel,
      apiKey: keyView('embedding', saved.embedding?.apiKey, base.embedding.apiKey),
      inputPrice: saved.embedding?.priceModel === embeddingModel.value ? saved.embedding?.inputPrice?.toString() ?? '' : '', outputPrice: '',
      queryTemplate: field(saved.embedding?.queryTemplate, base.embedding.queryTemplate),
      suggestedTemplate: suggestsQueryTemplate(embeddingModel.value),
    },
    secrets: secretsAvailable(),
    notice: (await readInstance<ModelNotice>(db, NOTICE_KEY)) ?? null,
  };
}

export class ModelSettingsError extends Error {
  readonly field: string;
  constructor(field: string, message: string) { super(message); this.field = field; }
}

export interface EndpointInput {
  baseUrl: string;
  model: string;
  /** A new key to store; empty keeps the current one. */
  apiKey?: string;
  /** Forget the saved key (the environment's, if any, applies again). */
  clearKey?: boolean;
  /** Embedding only: '' for no prefix, or a template with `{text}`. */
  queryTemplate?: string;
  inputPrice?: string;
  outputPrice?: string;
  confirmPrices?: boolean;
}

export function validBaseUrl(value: string): string {
  const trimmed = trimBaseUrl(value);
  if (trimmed === '') return '';
  let url: URL;
  try { url = new URL(trimmed); } catch { throw new ModelSettingsError('baseUrl', 'Enter a URL starting with http:// or https://.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ModelSettingsError('baseUrl', 'Enter a URL starting with http:// or https://.');
  if (url.username || url.password) throw new ModelSettingsError('baseUrl', 'Put the API key in the key field, not in the URL.');
  if (url.search || url.hash) throw new ModelSettingsError('baseUrl', 'Enter the base URL without a query or #fragment.');
  if (trimmed.length > 500) throw new ModelSettingsError('baseUrl', 'That URL is too long.');
  return trimmed;
}

export interface SaveResult { embeddingModelChanged?: { from: string; to: string; reset: number } }

/**
 * Save one endpoint. A value equal to the environment's is not stored, so the page keeps showing where
 * each value comes from. Changing the embedding model resets the absolute thresholds (see
 * `noteEmbeddingModel`).
 */
export async function saveEndpoint(db: Kysely<Database>, endpoint: Endpoint, input: EndpointInput,
  actorUserId: string | null, base: EnrichConfig = readEnrichConfig()): Promise<SaveResult> {
  const baseUrl = validBaseUrl(input.baseUrl);
  const model = input.model.trim();
  const parsePrice = (value: string | undefined, field: string): number | undefined => {
    if (value === undefined || value.trim() === '') return undefined;
    const price = Number(value);
    if (!Number.isFinite(price) || price < 0 || price > 1000000) throw new ModelSettingsError(field, 'Enter a non-negative price up to 1000000.');
    return price;
  };
  const inputPrice = parsePrice(input.inputPrice, 'input_price');
  const outputPrice = parsePrice(input.outputPrice, 'output_price');
  if (model.length > 200) throw new ModelSettingsError('model', 'That model name is too long.');
  if (/\s/.test(model)) throw new ModelSettingsError('model', 'A model name has no spaces.');
  const newKey = (input.apiKey ?? '').trim();
  if (newKey.length > 1000) throw new ModelSettingsError('apiKey', 'That key is too long.');
  if (newKey && !secretsAvailable()) {
    throw new ModelSettingsError('apiKey', `Set LF_SECRETS_KEY before saving a key here, or set ${endpoint === 'chat' ? 'LF_LLM_API_KEY' : 'LF_EMBEDDING_API_KEY'} in the environment.`);
  }
  let template: string | undefined;
  if (endpoint === 'embedding' && input.queryTemplate !== undefined) {
    template = input.queryTemplate.replace(/\r\n/g, '\n').trim();
    if (template && !template.includes('{text}')) throw new ModelSettingsError('queryTemplate', 'The template must contain {text} where the text goes.');
    if (template.length > 1000) throw new ModelSettingsError('queryTemplate', 'That template is too long.');
  }

  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(5151, 2)`.execute(trx);
    const before = await resolveEnrichConfig(trx, base);
    const saved = await loadSaved(trx);
    const current = { ...saved[endpoint] };
    const env = endpoint === 'chat' ? base.articleSummary : base.embedding;
    const keep = (value: string, envValue: string | undefined) => (value === (envValue ?? '') ? undefined : value);
    const bindPrice = (submitted: string | undefined, parsed: number | undefined, previous: number | undefined) => {
      if (submitted === undefined) return current.priceModel === model ? previous : undefined;
      if (current.priceModel !== model && previous !== undefined && parsed === previous && !input.confirmPrices) return undefined;
      return parsed;
    };
    const next: SavedEndpoint = {
      baseUrl: keep(baseUrl, env.baseUrl),
      model: keep(model, env.model),
      apiKey: newKey ? encryptSecret(newKey, secretContext(endpoint)) : input.clearKey ? undefined : current.apiKey,
      inputPrice: bindPrice(input.inputPrice, inputPrice, current.inputPrice),
      outputPrice: endpoint === 'chat' ? bindPrice(input.outputPrice, outputPrice, current.outputPrice) : undefined,
      priceModel: model,
    };
    if (endpoint === 'embedding') {
      const nextTemplate = template ?? current.queryTemplate;
      next.queryTemplate = nextTemplate === undefined ? undefined : keep(nextTemplate, base.embedding.queryTemplate);
    }
    const cleaned = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) as SavedEndpoint;
    await writeInstance(trx, MODELS_KEY, { ...saved, [endpoint]: cleaned });
    for (const key of ['inputPrice', 'outputPrice'] as const) {
      if (current[key] !== next[key] || (current.priceModel !== next.priceModel && (current[key] !== undefined || next[key] !== undefined))) {
        await sql`insert into instance_setting_change (user_id, key, old_value, new_value)
          values (${actorUserId}, ${`models.${endpoint}.${key}`}, ${JSON.stringify({ model: current.priceModel ?? null, price: current[key] ?? null })}::jsonb,
            ${JSON.stringify({ model: next.priceModel ?? null, price: next[key] ?? null })}::jsonb)`.execute(trx);
      }
    }
    const after = await resolveEnrichConfig(trx, base);
    if (endpoint !== 'embedding' || before.embedding.model === after.embedding.model) return {};
    const change = await noteEmbeddingModel(trx, after.embedding.model, actorUserId);
    return change ? { embeddingModelChanged: change } : {};
  });
}

/** Forget everything saved for one endpoint: the environment applies again. */
export async function resetEndpoint(db: Kysely<Database>, endpoint: Endpoint, actorUserId: string | null,
  base: EnrichConfig = readEnrichConfig()): Promise<SaveResult> {
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(5151, 2)`.execute(trx);
    const saved = await loadSaved(trx);
    const current = saved[endpoint];
    for (const key of ['inputPrice', 'outputPrice'] as const) if (current?.[key] !== undefined) {
      await sql`insert into instance_setting_change (user_id, key, old_value, new_value)
        values (${actorUserId}, ${`models.${endpoint}.${key}`}, ${JSON.stringify({ model: current.priceModel ?? null, price: current[key] })}::jsonb, null)`.execute(trx);
    }
    delete saved[endpoint];
    await writeInstance(trx, MODELS_KEY, saved);
    const after = await resolveEnrichConfig(trx, base);
    if (endpoint !== 'embedding') return {};
    const change = await noteEmbeddingModel(trx, after.embedding.model, actorUserId);
    return change ? { embeddingModelChanged: change } : {};
  });
}

export interface ModelNotice { at: string; from: string; to: string; reset: Array<{ workspace: string; keys: string[] }> }

/**
 * Record the embedding model in use. When it differs from the last one recorded, every workspace's
 * absolute thresholds go back to their defaults (each reset is in the workspace's setting history, with no
 * user), and a notice says so. Setting a model for the first time, or unsetting it, resets nothing. Called
 * when the page saves a model and when the core starts (the environment may have changed).
 */
export async function noteEmbeddingModel(db: Kysely<Database>, model: string, actorUserId: string | null):
  Promise<{ from: string; to: string; reset: number } | null> {
  if (!model) return null;
  const last = await readInstance<string>(db, LAST_EMBEDDING_KEY);
  if (last === model) return null;
  await writeInstance(db, LAST_EMBEDDING_KEY, model);
  if (!last) return null;
  const rows = (await sql<{ workspace_id: string; key: string; value: unknown }>`select workspace_id, key, value from workspace_setting
    where key = any(${[...ABSOLUTE_THRESHOLDS]}::text[]) order by workspace_id, key`.execute(db)).rows;
  const byWorkspace = new Map<string, string[]>();
  for (const row of rows) {
    const fallback = settingDefault(row.key);
    if (JSON.stringify(row.value) === JSON.stringify(fallback)) continue;
    await sql`delete from workspace_setting where workspace_id = ${row.workspace_id} and key = ${row.key}`.execute(db);
    await sql`insert into setting_change (workspace_id, user_id, key, old_value, new_value, reason)
      values (${row.workspace_id}, ${actorUserId}, ${row.key}, ${JSON.stringify(row.value)}::jsonb, ${JSON.stringify(fallback)}::jsonb,
        ${`The embedding model changed from ${last} to ${model}.`})`.execute(db);
    byWorkspace.set(row.workspace_id, [...(byWorkspace.get(row.workspace_id) ?? []), row.key]);
  }
  const notice: ModelNotice = { at: new Date().toISOString(), from: last, to: model,
    reset: [...byWorkspace].map(([workspace, keys]) => ({ workspace, keys })) };
  await writeInstance(db, NOTICE_KEY, notice);
  return { from: last, to: model, reset: [...byWorkspace.values()].reduce((n, keys) => n + keys.length, 0) };
}

export async function dismissNotice(db: Kysely<Database>): Promise<void> {
  await sql`delete from instance_setting where key = ${NOTICE_KEY}`.execute(db);
}

/** The model notice, as one workspace should read it. */
export async function modelNotice(db: Kysely<Database>, workspaceId: string): Promise<{ text: string; keys: string[] } | null> {
  const notice = await readInstance<ModelNotice>(db, NOTICE_KEY);
  if (!notice) return null;
  const keys = notice.reset.find((r) => r.workspace === workspaceId)?.keys ?? [];
  return {
    text: `The embedding model changed from ${notice.from} to ${notice.to}. Stories embedded with the old model lack the ` +
      'meaning signals until they are re-embedded (Settings → Models → Re-embed recent items).' +
      (keys.length ? ' These similarity thresholds went back to their defaults, because each model has its own scale:' : ''),
    keys,
  };
}

/** Which environment variable names an endpoint's values (for the page's help text). */
export function envNames(endpoint: Endpoint): { baseUrl: string; model: string; apiKey: string } {
  return endpoint === 'chat'
    ? { baseUrl: 'LF_LLM_BASE_URL', model: 'LF_LLM_MODEL', apiKey: 'LF_LLM_API_KEY' }
    : { baseUrl: 'LF_EMBEDDING_BASE_URL', model: 'LF_EMBEDDING_MODEL', apiKey: 'LF_EMBEDDING_API_KEY' };
}

/** Whether the environment sets anything for an endpoint (the page offers "Use the environment" only then). */
export function environmentSets(endpoint: Endpoint, env: NodeJS.ProcessEnv = process.env): boolean {
  const e = withLegacyEnv(env);
  return Object.values(envNames(endpoint)).some((name) => !!e[name]);
}
