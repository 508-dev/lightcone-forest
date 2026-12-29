import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { endpointSet } from '../enrich/config.ts';
import type { SsrfDeps } from '../enrich/ssrf.ts';
import { pollSource } from '../feeds/poll.ts';
import type { FeedConfig } from '../feeds/detect.ts';
import { runArticleText } from '../enrich/article-text.ts';
import { runArticleSummary } from '../enrich/article-summary.ts';
import { runDiscussionSummary } from '../enrich/discussion-summary.ts';
import { ensureThemeEmbeddings, runStoryEmbeddings } from '../enrich/embedding.ts';
import { sharedPrefetchEnabled } from '../instance/features.ts';
import {
  BackgroundDeferredError, backgroundModelLimits, backgroundSlotLimit, backgroundWindowsSeeded,
  seedBackgroundRequestWindows,
} from '../models/concurrency.ts';
import { applyPrefetchModelLimits, PREFETCH_STATE_THROTTLE_MS, savePrefetchState, type PrefetchState } from './settings.ts';
import { recordErrorSafely, unexpectedErrorCode } from '../operations/errors.ts';

export const PREFETCH_TASK = 'shared_prefetch';
export const PREFETCH_JOB_KEY = 'shared_prefetch';
/** graphile-worker orders jobs by ascending priority: run steps stay at 0, background work yields. */
export const PREFETCH_PRIORITY = 10;
export const PREFETCH_MAX_ATTEMPTS = 25;
/** The background job only handles recently arrived shared items; older ones are left to runs. */
export const PREFETCH_WINDOW_HOURS = 48;
/** A batch starts no new feed poll or item after this long. */
export const PREFETCH_BATCH_BUDGET_MS = 15_000;
export const PREFETCH_IDLE_MS = 5_000;
/** A shared feed this overdue is polled by the run's feeds step even while the job is healthy. */
export const PREFETCH_OVERDUE_FALLBACK_MS = 15 * 60_000;
/** When the job has not run for this long (three state-write intervals), the run's feeds step falls
 * back to polling shared feeds. */
export const PREFETCH_STALE_RUN_MS = 3 * PREFETCH_STATE_THROTTLE_MS;
export const PREFETCH_ERROR_RETRY_MS = 30_000;
export const PREFETCH_WATCHDOG_MS = 30_000;
const DEFAULT_MAX_ITEMS = 4;
const DEFAULT_RETRY_FAILED_MS = 30_000;

/** The shared-sources background job: one singleton job that polls due shared feeds and enriches a
 * small batch of shared items, then re-enqueues itself. Off unless the instance feature is on. */
export async function syncPrefetchSchedule(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const enabled = await sharedPrefetchEnabled(db, env);
  if (enabled) {
    await applyPrefetchModelLimits(db, env);
    if (!backgroundWindowsSeeded()) await seedPrefetchRequestWindowsFromUsage(db);
    await sql`select graphile_worker.add_job(${PREFETCH_TASK}, '{}'::json, priority := ${PREFETCH_PRIORITY},
      max_attempts := ${PREFETCH_MAX_ATTEMPTS}, job_key := ${PREFETCH_JOB_KEY}, run_at := now())`.execute(db);
  } else {
    await sql`select graphile_worker.remove_job(${PREFETCH_JOB_KEY})`.execute(db);
  }
  return enabled;
}

/** Seed the rolling request window from recent shared usage rows (no workspace), per kind. */
export async function seedPrefetchRequestWindowsFromUsage(db: Kysely<Database>): Promise<void> {
  const rows = (await sql<{ feature: string; created_at: Date }>`select feature, created_at from llm_usage
    where workspace_id is null and created_at > now() - interval '60 seconds'`.execute(db)).rows;
  seedBackgroundRequestWindows(rows.map(row => ({
    kind: row.feature === 'embedding' ? 'embedding' : 'chat',
    at: new Date(row.created_at).getTime(),
  })));
}

/** Re-add the singleton if it went missing or failed, without moving a pending run_at earlier. */
export async function watchPrefetchSchedule(db: Kysely<Database>, options: { env?: NodeJS.ProcessEnv; enabled?: boolean } = {}): Promise<boolean> {
  const enabled = options.enabled ?? await sharedPrefetchEnabled(db, options.env ?? process.env);
  if (!enabled) return false;
  const existing = (await sql<{ locked_at: Date | null }>`select j.locked_at from graphile_worker._private_jobs j
    join graphile_worker._private_tasks t on t.id = j.task_id
    where j.key = ${PREFETCH_JOB_KEY} and t.identifier = ${PREFETCH_TASK} limit 1`.execute(db)).rows[0];
  if (existing?.locked_at) return true;
  await sql`select graphile_worker.add_job(${PREFETCH_TASK}, '{}'::json, priority := ${PREFETCH_PRIORITY},
    max_attempts := ${PREFETCH_MAX_ATTEMPTS}, job_key := ${PREFETCH_JOB_KEY}, run_at := now(),
    job_key_mode := 'preserve_run_at')`.execute(db);
  return true;
}

export async function scheduleNextPrefetch(db: Kysely<Database>, delayMs: number): Promise<void> {
  const runAt = new Date(Date.now() + Math.max(0, delayMs));
  await sql`select graphile_worker.add_job(${PREFETCH_TASK}, '{}'::json, priority := ${PREFETCH_PRIORITY},
    max_attempts := ${PREFETCH_MAX_ATTEMPTS}, job_key := ${PREFETCH_JOB_KEY}, run_at := ${runAt})`.execute(db);
}

interface ItemCandidate { id: string; source_id: string; source_platform: string }

interface NeedKinds {
  summary: boolean;
  discussion: boolean;
  embedding: boolean;
  hnSettled: boolean;
}

function missingWorkSql(needs: NeedKinds) {
  const parts = [
    sql`not exists (select 1 from enrichment e where e.item_id = i.id and e.kind = 'article_text' and e.status in ('done','unsupported'))`,
  ];
  if (needs.summary) parts.push(sql`not exists (select 1 from enrichment e where e.item_id = i.id and e.kind = 'article_summary' and e.status in ('done','unsupported'))`);
  if (needs.discussion) parts.push(sql`(i.source_platform = 'hacker-news' and not exists (select 1 from enrichment e where e.item_id = i.id and e.kind = 'discussion_summary' and e.status in ('done','unsupported')))`);
  if (needs.embedding) {
    // Only stories with a summary are eligible for embedding (matching enrichWindow); an
    // unsupported embedding is settled too, so it is not picked again forever.
    parts.push(sql`(exists (select 1 from enrichment e where e.item_id = i.id and e.kind = 'article_summary' and e.status in ('done','skipped'))
      and not exists (select 1 from enrichment e where e.item_id = i.id and e.kind = 'embedding' and e.status in ('done','unsupported')))`);
  }
  return sql.join(parts, sql` or `);
}

function sharedItemBaseSql(needs: NeedKinds) {
  const hnSettled = needs.hnSettled
    ? sql`and (i.source_platform <> 'hacker-news' or exists (
        select 1 from (
          select substring(l.key from '^hn:front:([0-9]{4}-[0-9]{2}-[0-9]{2})$') as day
          from listing_entry le join listing l on l.id = le.listing_id
          where l.source_id = i.source_id and le.item_id = i.id
          union all
          select to_char(coalesce(i.published_at, i.fetched_at, i.created_at) at time zone 'UTC', 'YYYY-MM-DD')
          where not exists (
            select 1 from listing_entry le join listing l on l.id = le.listing_id
            where l.source_id = i.source_id and le.item_id = i.id
          )
        ) d join hn_fetch_claim c on c.day = d.day and c.completed_at is not null
        where d.day is not null
      ))`
    : sql``;
  return sql`
    from item i join source s on s.id = i.source_id
    where s.scope = 'shared' and s.kind in ('rss', 'hn')
      and i.owner_workspace_id is null and i.thread_parent is null
      and i.source_platform in ('rss', 'hacker-news')
      and coalesce(i.published_at, i.fetched_at, i.created_at) > now() - make_interval(hours => ${PREFETCH_WINDOW_HOURS}::int)
      and exists (select 1 from subscription sub where sub.source_id = s.id and sub.ended_at is null)
      and (${missingWorkSql(needs)})
      and not exists (
        select 1 from enrichment f where f.item_id = i.id and f.status = 'failed' and (
          f.updated_at > now() - interval '15 minutes'
          or (f.error in ('model-invalid-json', 'model-no-vector', 'model-bad-vectors', 'model-truncated')
            and f.updated_at > now() - interval '24 hours')
        )
      )
      ${hnSettled}`;
}

/** Recent shared items from followed sources that still need something, for the operator's waiting count. */
export async function sharedWaitingCount(db: Kysely<Database>): Promise<number> {
  const result = await sql<{ n: number }>`select count(*)::int as n ${sharedItemBaseSql({ summary: true, discussion: true, embedding: true, hnSettled: false })}`.execute(db);
  return result.rows[0]?.n ?? 0;
}

async function selectCandidates(db: Kysely<Database>, config: EnrichConfig, limit: number): Promise<ItemCandidate[]> {
  const summary = endpointSet(config.articleSummary);
  const discussion = summary && endpointSet(config.discussionSummary);
  const embedding = summary && endpointSet(config.embedding);
  return (await sql<ItemCandidate>`select i.id, i.source_id, i.source_platform
    ${sharedItemBaseSql({ summary, discussion, embedding, hnSettled: true })}
    order by coalesce(i.published_at, i.fetched_at, i.created_at) desc, i.id limit ${limit}`.execute(db)).rows;
}

async function pollDueSharedSources(db: Kysely<Database>, deps: SsrfDeps, counts: Record<string, number>,
  deadline: number, maxSources?: number): Promise<void> {
  for (;;) {
    if (Date.now() >= deadline) { counts.timeBoxed = 1; break; }
    if (maxSources !== undefined && (counts.polled ?? 0) >= maxSources) break;
    const claimed = (await sql<{ id: string; config: FeedConfig }>`
      update source s set ui_last_fetch_at = now()
      where s.id = (
        select s2.id from source s2
        where s2.kind = 'rss' and s2.scope = 'shared'
          and not coalesce((s2.config->>'dead')::boolean, false)
          and (s2.config->>'nextPollAt' is null or (s2.config->>'nextPollAt')::timestamptz <= now())
          and exists (select 1 from subscription sub where sub.source_id = s2.id and sub.ended_at is null)
          and (s2.ui_last_fetch_at is null or s2.ui_last_fetch_at < now() - interval '5 minutes')
        order by s2.id
        limit 1
        for update skip locked
      )
      returning s.id, s.config
    `.execute(db)).rows[0];
    if (!claimed) break;
    counts.polled = (counts.polled ?? 0) + 1;
    const result = await pollSource(db, claimed, deps);
    counts.newItems = (counts.newItems ?? 0) + result.accepted;
    if (result.error) counts.feedErrors = (counts.feedErrors ?? 0) + 1;
  }
}

function backgroundConfig(config: EnrichConfig): EnrichConfig {
  return {
    ...config,
    articleSummary: { ...config.articleSummary, background: true },
    discussionSummary: { ...config.discussionSummary, background: true },
    embedding: { ...config.embedding, background: true },
  };
}

export interface PrefetchBatchOptions {
  network?: SsrfDeps;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  idleMs?: number;
  batchMs?: number;
  maxItems?: number;
  maxSources?: number;
  /** Tests may run one batch without scheduling the next job. */
  schedule?: boolean;
  now?: () => Date;
}

export interface PrefetchBatchResult {
  ran: boolean;
  outcome?: PrefetchState['lastOutcome'];
  counts: Record<string, number>;
  deferredUntil?: number;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

async function processItems(db: Kysely<Database>, items: ItemCandidate[], config: EnrichConfig, deps: SsrfDeps,
  signal: AbortSignal | undefined, counts: Record<string, number>, deadline: number) {
  const summarySet = endpointSet(config.articleSummary);
  const discussionSet = summarySet && endpointSet(config.discussionSummary);
  const embeddingSet = summarySet && endpointSet(config.embedding);
  const eligible: string[] = [];
  const themeTexts: string[] = [];
  const errors: unknown[] = [];
  const limit = Math.max(1, Math.min(items.length, Math.max(1, backgroundSlotLimit('chat') || 1)));
  let next = 0;
  let timeBoxed = false;
  const outOfTime = () => {
    if (Date.now() < deadline) return false;
    if (!timeBoxed) { timeBoxed = true; counts.timeBoxed = 1; }
    return true;
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      if (errors.length) return;
      checkAborted(signal);
      if (outOfTime()) return;
      const index = next++;
      if (index >= items.length) return;
      const item = items[index]!;
      try {
        const articleText = await runArticleText(db, item.id, config, deps, { signal });
        let discussion: string | undefined;
        if (discussionSet && item.source_platform === 'hacker-news') {
          checkAborted(signal);
          discussion = await runDiscussionSummary(db, item.id, config, { signal, quotasOn: false });
          if (discussion === 'done') {
            const row = (await sql<{ output: { themes?: unknown } | null }>`select output from enrichment
              where item_id = ${item.id} and kind = 'discussion_summary' and status = 'done'
              order by updated_at desc limit 1`.execute(db)).rows[0];
            if (Array.isArray(row?.output?.themes)) {
              for (const theme of row.output.themes) if (typeof theme === 'string' && theme.trim()) themeTexts.push(theme);
            }
          }
        }
        let summary: string | undefined;
        if (summarySet) {
          checkAborted(signal);
          summary = await runArticleSummary(db, item.id, config, { signal, quotasOn: false });
        }
        if (embeddingSet && summary && ['done', 'skipped'].includes(summary)) eligible.push(item.id);
        if ([articleText, discussion, summary].includes('failed')) counts.failed = (counts.failed ?? 0) + 1;
        counts.processed = (counts.processed ?? 0) + 1;
      } catch (error) {
        errors.push(error);
        return;
      }
    }
  };
  // Use only as many workers as the background share allows, and never keep going after a deferral.
  await Promise.all(Array.from({ length: limit }, () => worker()));
  let deferred: BackgroundDeferredError | undefined;
  for (const error of errors) {
    if (error instanceof BackgroundDeferredError) { deferred = error; break; }
  }
  const fatal = deferred ?? errors[0];
  const embedCatch = async (fn: () => Promise<void>) => {
    try { await fn(); } catch (error) {
      if (error instanceof BackgroundDeferredError) { deferred = error; return; }
      throw error;
    }
  };
  if (Date.now() < deadline) {
    if (embeddingSet && eligible.length) {
      await embedCatch(async () => {
        await runStoryEmbeddings(db, eligible, config, {
          signal, chargeWorkspace: false, enforceBudget: false, quotasOn: false,
          check: async () => { checkAborted(signal); },
        });
        counts.embedded = (counts.embedded ?? 0) + eligible.length;
      });
    }
    if (endpointSet(config.embedding) && themeTexts.length) {
      await embedCatch(async () => {
        await ensureThemeEmbeddings(db, [...new Set(themeTexts)], config, false, signal);
        counts.themes = (counts.themes ?? 0) + new Set(themeTexts).size;
      });
    }
  } else if (eligible.length || themeTexts.length) {
    counts.timeBoxed = 1;
  }
  if (deferred) throw deferred;
  if (fatal) throw fatal;
}

/** One small batch: poll due followed shared feeds, enrich a few recent shared items, record status
 * and re-enqueue the next batch with a delay. The handler is total: errors log and retry in 30 s. */
export async function runSharedPrefetchJob(db: Kysely<Database>, config: EnrichConfig, options: PrefetchBatchOptions = {}): Promise<PrefetchBatchResult> {
  const env = options.env ?? process.env;
  const counts: Record<string, number> = {};
  const now = options.now ?? (() => new Date());
  const schedule = options.schedule !== false;
  const aborted = () => options.signal?.aborted === true;
  let outcome: PrefetchState['lastOutcome'] = 'idle';
  let deferredError: BackgroundDeferredError | undefined;
  let ran = false;
  try {
    if (!(await sharedPrefetchEnabled(db, env))) return { ran: false, counts };
    ran = true;
    await applyPrefetchModelLimits(db, env);
    const idleMs = Math.max(0, options.idleMs ?? PREFETCH_IDLE_MS);
    const batchMs = Math.max(1, options.batchMs ?? PREFETCH_BATCH_BUDGET_MS);
    const deadline = Date.now() + batchMs;
    const bgConfig = backgroundConfig(config);
    const summarySet = endpointSet(config.articleSummary);
    const embeddingSet = endpointSet(config.embedding);
    try {
      checkAborted(options.signal);
      await pollDueSharedSources(db, options.network ?? {}, counts, deadline, options.maxSources);
      if (aborted()) {
        outcome = 'stopped';
      } else if (Date.now() >= deadline) {
        counts.timeBoxed = 1;
        outcome = (counts.polled ?? 0) > 0 || (counts.newItems ?? 0) > 0 ? 'done' : 'idle';
      } else {
        const candidates = await selectCandidates(db, config, Math.max(1, options.maxItems ?? DEFAULT_MAX_ITEMS));
        if (candidates.length) {
          await processItems(db, candidates, bgConfig, options.network ?? {}, options.signal, counts, deadline);
          outcome = 'done';
        } else if (!summarySet && !embeddingSet && await sharedWaitingCount(db) > 0) {
          outcome = 'models-unset';
        } else {
          outcome = (counts.newItems ?? 0) > 0 ? 'done' : 'idle';
        }
      }
    } catch (error) {
      if (aborted()) {
        outcome = 'stopped';
      } else if (error instanceof BackgroundDeferredError) {
        deferredError = error;
        outcome = 'deferred';
      } else {
        outcome = 'error';
        await recordErrorSafely(db, { place: 'task:shared_prefetch', code: unexpectedErrorCode(error, 'job-failed'), error });
        console.warn('Job runner: warning: task shared_prefetch (see lf errors)');
      }
    }
    try {
      await savePrefetchState(db, { lastRunAt: now().toISOString(), lastOutcome: outcome, counts },
        { force: outcome === 'stopped' || outcome === 'error' });
    } catch { /* status is informative; never fail the job over it */ }
    if (schedule && !aborted()) {
      let delay = idleMs;
      if (outcome === 'error') delay = PREFETCH_ERROR_RETRY_MS;
      else if (deferredError) {
        if (deferredError.kind === 'budget') {
          delay = Math.max(0, Math.min(idleMs, (deferredError.until ?? Date.now()) - Date.now()));
        } else if (deferredError.kind === 'share' && backgroundModelLimits().sharePercent <= 0) delay = idleMs;
        else delay = 250;
      } else if (outcome === 'done') {
        const failed = counts.failed ?? 0;
        delay = failed > 0 && failed === (counts.processed ?? 0) ? Math.max(idleMs, DEFAULT_RETRY_FAILED_MS) : 50;
      } else if (outcome === 'models-unset') delay = idleMs;
      else if ((counts.failed ?? 0) > 0) delay = Math.max(idleMs, DEFAULT_RETRY_FAILED_MS);
      if (await sharedPrefetchEnabled(db, env)) await scheduleNextPrefetch(db, delay);
    }
    return { ran, outcome, counts, ...(deferredError?.until ? { deferredUntil: deferredError.until } : {}) };
  } catch (error) {
    if (aborted()) {
      try { await savePrefetchState(db, { lastRunAt: now().toISOString(), lastOutcome: 'stopped', counts }, { force: true }); } catch { /* best effort */ }
      return { ran, outcome: 'stopped', counts };
    }
    await recordErrorSafely(db, { place: 'task:shared_prefetch', code: unexpectedErrorCode(error, 'job-failed'), error });
    console.warn('Job runner: warning: task shared_prefetch (see lf errors)');
    try { await savePrefetchState(db, { lastRunAt: now().toISOString(), lastOutcome: 'error', counts }, { force: true }); } catch { /* best effort */ }
    if (schedule) await scheduleNextPrefetch(db, PREFETCH_ERROR_RETRY_MS).catch(() => {});
    return { ran, outcome: 'error', counts };
  } finally {
    // The handler stays total: status and re-enqueue failures above never escape this task.
  }
}
