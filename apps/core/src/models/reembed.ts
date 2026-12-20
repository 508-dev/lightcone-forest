import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { endpointSet, type EnrichConfig } from '../enrich/config.ts';
import { ensureStoryQueryEmbeddings, ensureThemeQueryEmbeddings, runStoryEmbeddings } from '../enrich/embedding.ts';
import { REEMBED_QUEUE } from '../pipeline/runs.ts';

/**
 * "Re-embed recent items": after the embedding model changes, embed again with the current model the
 * stories and posts of the last 7 days that have a vector from another model, then the reader-side texts
 * (liked and less-liked stories and themes, accepted interests, imported mutes). Vectors of different
 * models never mix: each cache is keyed by model, so until this runs the stale ones are simply unused.
 * On demand only, one job at a time, on the core's in-process queue.
 */
export interface EmbeddingJob {
  id: string; status: 'queued' | 'running' | 'done' | 'failed'; model: string;
  counts: Record<string, number>; message: string; created_at: Date; finished_at: Date | null;
}

export const REEMBED_DAYS = 7;

export async function latestEmbeddingJob(db: Kysely<Database>): Promise<EmbeddingJob | null> {
  return (await sql<EmbeddingJob>`select * from embedding_job order by created_at desc, id desc limit 1`.execute(db)).rows[0] ?? null;
}

/** How many recent stories and posts have a vector from another model. */
export async function staleRecentCount(db: Kysely<Database>, model: string): Promise<number> {
  return Number((await sql<{ n: string }>`select count(distinct i.id) as n from item i
    join enrichment e on e.item_id = i.id and e.kind = 'embedding' and e.status = 'done'
    where coalesce(i.published_at, i.created_at) >= now() - make_interval(days => ${REEMBED_DAYS})
      and not exists (select 1 from enrichment c where c.item_id = i.id and c.kind = 'embedding' and c.status = 'done' and c.model = ${model})`
    .execute(db)).rows[0]?.n ?? 0);
}

export async function requestReembed(db: Kysely<Database>, userId: string, model: string): Promise<EmbeddingJob> {
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(5151, 3)`.execute(trx);
    const active = (await sql<EmbeddingJob>`select * from embedding_job where status in ('queued','running')`.execute(trx)).rows[0];
    if (active) return active;
    const job = (await sql<EmbeddingJob>`insert into embedding_job (status, model, message, requested_by)
      values ('queued', ${model}, 'Waiting to start.', ${userId}) returning *`.execute(trx)).rows[0]!;
    await sql`select graphile_worker.add_job('reembed', ${JSON.stringify({ id: job.id })}::json,
      queue_name := ${REEMBED_QUEUE}, max_attempts := 1, job_key := ${`reembed:${job.id}`})`.execute(trx);
    return job;
  });
}

export async function runReembedJob(db: Kysely<Database>, config: EnrichConfig, payload: unknown, check: () => void = () => {}): Promise<void> {
  const id = (payload as { id?: unknown })?.id;
  if (typeof id !== 'string') return;
  const job = (await sql<EmbeddingJob>`update embedding_job set status = 'running', started_at = now(), message = 'Starting.'
    where id::text = ${id} and status = 'queued' returning *`.execute(db)).rows[0];
  if (!job) return;
  const counts = { items: 0, done: 0, failed: 0, preferences: 0, interests: 0 };
  const progress = async (message: string) => {
    check();
    await sql`update embedding_job set counts = ${JSON.stringify(counts)}::jsonb, message = ${message} where id = ${job.id}`.execute(db);
  };
  try {
    if (!endpointSet(config.embedding)) throw new Error('No embedding model is set.');
    const model = config.embedding.model;
    // Wait for active runs to finish before re-embedding. A run that already read the old model
    // settings can otherwise overwrite a vector from the new model; runs started after this see
    // the current settings. This replaces serialising re-embed behind every workspace queue.
    for (;;) {
      check();
      const active = (await sql<{ n: number }>`select count(*)::int as n from pipeline_run
        where status in ('queued','running','cancelling')`.execute(db)).rows[0]!.n;
      if (active === 0) break;
      await sql`update embedding_job set message = ${`Waiting for ${active} active run${active === 1 ? '' : 's'} to finish.`} where id = ${job.id}`.execute(db);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    const items = (await sql<{ id: string }>`select distinct i.id from item i
      join enrichment e on e.item_id = i.id and e.kind = 'embedding' and e.status = 'done'
      where coalesce(i.published_at, i.created_at) >= now() - make_interval(days => ${REEMBED_DAYS})
        and not exists (select 1 from enrichment c where c.item_id = i.id and c.kind = 'embedding' and c.status = 'done' and c.model = ${model})
      order by i.id`.execute(db)).rows;
    counts.items = items.length;
    await progress(`Re-embedding ${items.length} recent stories and posts.`);
    await runStoryEmbeddings(db, items.map(item => item.id), config, {
      check: async () => { check(); },
      progress: async (_id, status) => {
        if (status === 'failed') counts.failed++; else counts.done++;
        await progress(`${counts.done + counts.failed} of ${items.length} stories and posts.`);
      },
    });
    if (items.length && counts.failed === items.length) throw new Error('every item failed');

    await progress('Re-embedding liked and less-liked stories and themes.');
    const preferences = (await sql<{workspace_id:string; item_id:string|null; theme_text:string|null}>`
      select distinct workspace_id, item_id, theme_text from preference_event
      where undone_at is null and ((kind in ('like_story','less_story') and item_id is not null)
        or (kind in ('like_theme','less_theme') and theme_text is not null)) order by workspace_id`.execute(db)).rows;
    const workspaceIds = [...new Set(preferences.map(row => row.workspace_id))];
    for (const workspace of workspaceIds) {
      check();
      const rows = preferences.filter(row => row.workspace_id === workspace);
      const stories = rows.flatMap(row => row.item_id ? [row.item_id] : []);
      const themes = rows.flatMap(row => row.theme_text ? [row.theme_text] : []);
      counts.preferences += (await ensureStoryQueryEmbeddings(db, stories, config, false, workspace)).size;
      counts.preferences += (await ensureThemeQueryEmbeddings(db, themes, config, false, workspace)).size;
    }

    await progress('Re-embedding interests and imported mutes.');
    const texts = (await sql<{ workspace_id: string; text: string }>`
      select workspace_id, text from interest where status = 'accepted'
      union select workspace_id, text from text_mute where retired_at is null
      union select workspace_id, theme_text from preference_event
        where kind = 'mute_topic' and undone_at is null and embedding_model is distinct from ${model}
      order by 1, 2`.execute(db)).rows;
    const byWorkspace = new Map<string, string[]>();
    for (const row of texts) byWorkspace.set(row.workspace_id, [...(byWorkspace.get(row.workspace_id) ?? []), row.text]);
    for (const [workspace, list] of byWorkspace) {
      check();
      counts.interests += (await ensureThemeQueryEmbeddings(db, list, config, false, workspace)).size;
    }
    await sql`update embedding_job set status = 'done', counts = ${JSON.stringify(counts)}::jsonb, finished_at = now(),
      message = ${`Done: ${counts.done} of ${counts.items} recent stories and posts re-embedded` +
        (counts.failed ? `, ${counts.failed} failed (they keep lacking the meaning signals)` : '') +
        `; ${counts.preferences} liked or less-liked texts and ${counts.interests} interests and mutes.`}
      where id = ${job.id}`.execute(db);
  } catch {
    await sql`update embedding_job set status = 'failed', counts = ${JSON.stringify(counts)}::jsonb, finished_at = now(),
      message = 'Re-embedding stopped. Check the embedding model under Settings → Models, then start it again.'
      where id = ${job.id}`.execute(db);
  }
}
