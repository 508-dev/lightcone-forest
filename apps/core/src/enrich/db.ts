import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { withLegacyEnv } from '../env.ts';

export interface EnrichmentRow {
  id: string;
  item_id: string;
  kind: string;
  input_hash: string;
  prompt_version: string;
  model: string;
  status: 'pending' | 'done' | 'failed' | 'unsupported';
  output: Record<string, unknown> | null;
  error: string | null;
  updated_at?: Date;
}

export interface ItemRow {
  owner_workspace_id: string | null;
  id: string;
  source_id: string;
  source_item_id: string;
  source_platform: string;
  type: string;
  url: string | null;
  title: string | null;
  content_text: string | null;
  content_html: string | null;
  actor: Record<string, unknown> | null;
  raw: Record<string, unknown> | null;
  engagement: Record<string, unknown> | null;
}

export async function loadItem(db: Kysely<Database>, itemId: string): Promise<ItemRow | null> {
  const result = await sql<ItemRow>`
    select id, source_id, source_item_id, source_platform, type, url, title, content_text, content_html, actor, engagement, raw, owner_workspace_id
    from item where id = ${itemId}
  `.execute(db);
  return result.rows[0] ?? null;
}

export async function getEnrichment(
  db: Kysely<Database>,
  itemId: string,
  kind: string,
  inputHash: string,
  promptVersion: string,
): Promise<EnrichmentRow | null> {
  const result = await sql<EnrichmentRow>`
    select id, item_id, kind, input_hash, prompt_version, model, status, output, error, updated_at
    from enrichment
    where item_id = ${itemId} and kind = ${kind} and input_hash = ${inputHash} and prompt_version = ${promptVersion}
  `.execute(db);
  return result.rows[0] ?? null;
}

export async function getDoneEnrichment(
  db: Kysely<Database>,
  itemId: string,
  kind: string,
): Promise<EnrichmentRow | null> {
  const result = await sql<EnrichmentRow>`
    select id, item_id, kind, input_hash, prompt_version, model, status, output, error, updated_at
    from enrichment
    where item_id = ${itemId} and kind = ${kind} and status = 'done'
    order by updated_at desc
    limit 1
  `.execute(db);
  return result.rows[0] ?? null;
}

export interface NewEnrichment {
  itemId: string;
  kind: string;
  inputHash: string;
  promptVersion: string;
  model: string;
  status: 'done' | 'failed' | 'unsupported';
  output: Record<string, unknown> | null;
  error: string | null;
  updated_at?: Date;
}

/**
 * The instance's current embedding model, read at write time: saved Settings → Models first, then the
 * environment, then the latest embedding job. Used to stop a run that still holds old settings from
 * overwriting a vector written by the current model (for example while re-embedding runs).
 */
export async function currentEmbeddingModel(db: Kysely<Database>): Promise<string> {
  try {
    const saved = (await sql<{ value: { embedding?: { model?: string } } | null }>`
      select value from instance_setting where key = 'models'`.execute(db)).rows[0]?.value?.embedding?.model?.trim();
    if (saved) return saved;
    const fromEnv = (withLegacyEnv(process.env).LF_EMBEDDING_MODEL ?? '').trim();
    if (fromEnv) return fromEnv;
    const job = (await sql<{ model: string }>`select model from embedding_job
      where status in ('queued','running','done') order by created_at desc, id desc limit 1`.execute(db)).rows[0];
    return job?.model?.trim() ?? '';
  } catch {
    return '';
  }
}

export async function insertEnrichment(db: Kysely<Database>, e: NewEnrichment): Promise<void> {
  if (e.kind === 'embedding' || e.kind === 'embedding_query') {
    const current = await currentEmbeddingModel(db);
    await sql`
      insert into enrichment (item_id, kind, input_hash, prompt_version, model, status, output, error)
      values (${e.itemId}, ${e.kind}, ${e.inputHash}, ${e.promptVersion}, ${e.model}, ${e.status},
              ${e.output == null ? null : JSON.stringify(e.output)}, ${e.error})
      on conflict (item_id, kind, input_hash, prompt_version) do update set
        model = excluded.model, status = excluded.status, output = excluded.output,
        error = excluded.error, updated_at = now()
      where not (enrichment.status = 'done' and ${current} <> '' and enrichment.model = ${current}
        and excluded.model <> ${current})
    `.execute(db);
    return;
  }
  await sql`
    insert into enrichment (item_id, kind, input_hash, prompt_version, model, status, output, error)
    values (${e.itemId}, ${e.kind}, ${e.inputHash}, ${e.promptVersion}, ${e.model}, ${e.status},
            ${e.output == null ? null : JSON.stringify(e.output)}, ${e.error})
    on conflict (item_id, kind, input_hash, prompt_version) do update set
      model = excluded.model, status = excluded.status, output = excluded.output,
      error = excluded.error, updated_at = now()
  `.execute(db);
}

export async function insertLlmUsage(
  db: Kysely<Database>,
  usage: { feature: string; model: string; inputTokens: number; outputTokens: number; workspaceId?:string|null; estimated?:boolean },
): Promise<void> {
  await sql`
    insert into llm_usage (workspace_id, feature, model, input_tokens, output_tokens, cost_usd, estimated)
    select ${usage.workspaceId??null}, ${usage.feature}, ${usage.model}, ${usage.inputTokens}, ${usage.outputTokens},
      case when p->>'priceModel' = ${usage.model} and p->>'inputPrice' is not null
        and (${usage.feature} = 'embedding' or p->>'outputPrice' is not null)
      then (${usage.inputTokens}::numeric * (p->>'inputPrice')::numeric +
        ${usage.outputTokens}::numeric * coalesce((p->>'outputPrice')::numeric, 0)) / 1000000
      else null end,
      ${usage.estimated === true}
    from (select (select value from instance_setting where key='models')->
      (case when ${usage.feature} = 'embedding' then 'embedding' else 'chat' end) as p) prices
  `.execute(db);
}

export interface CommentRow {
  id: string;
  source_item_id: string;
  thread_parent: string;
  content_text: string | null;
  actor: Record<string, unknown> | null;
  siblingRank: number | null;
}

export async function loadStoryComments(
  db: Kysely<Database>,
  sourceId: string,
  sourceItemId: string,
): Promise<CommentRow[]> {
  const result = await sql<CommentRow>`
    select id, source_item_id, thread_parent, content_text, actor,
           (engagement->>'siblingRank')::int as "siblingRank"
    from item
    where source_id = ${sourceId} and thread_root = ${sourceItemId} and type = 'note'
    order by created_at,source_item_id
  `.execute(db);
  return result.rows;
}
