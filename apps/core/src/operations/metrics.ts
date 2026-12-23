/**
 * Prometheus text metrics (#30). Counts and ages only, never content or workspace names.
 * The endpoint is off by default and, when on, reachable only from loopback or with the bearer
 * token in LF_METRICS_TOKEN. No new dependencies: the text format is a few lines per series.
 */
import { statfs } from 'node:fs/promises';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { queueDepth, databaseSize, feedHealthCounts } from '../console/queries.ts';
import { resolveStoredTimezone } from '../edition/window.ts';
import { addDays, wallClock } from '../local-time.ts';

const counters = { feedPolls: 0, feedFailures: 0 };

/** Called by pollSource for each attempt that actually reached (or tried to reach) a feed. */
export function recordFeedPoll(ok: boolean): void {
  if (ok) counters.feedPolls += 1;
  else counters.feedFailures += 1;
}

export function metricsCounters(): { feedPolls: number; feedFailures: number } {
  return { ...counters };
}

export function resetMetricsCounters(): void {
  counters.feedPolls = 0;
  counters.feedFailures = 0;
}

function label(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function safeLabel(value: string, fallback = 'other'): string {
  const clean = value.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 80);
  return clean || fallback;
}

function metric(name: string, type: 'gauge' | 'counter', help: string, lines: string[]): string[] {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines];
}

async function diskFree(): Promise<{ freeBytes: number; totalBytes: number } | null> {
  try {
    const stats = await statfs('/');
    return { freeBytes: Number(stats.bavail) * Number(stats.bsize), totalBytes: Number(stats.blocks) * Number(stats.bsize) };
  } catch {
    return null;
  }
}

/**
 * Editions whose latest scheduled slot has passed but whose edition for that day is not stored.
 * Suspended sole-member schedules (no active member) are paused, not due. One query.
 */
export async function editionsDueButNotBuilt(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const rows = (await sql<{ workspace_id: string; timezone: string; local_time: string }>`
    select s.workspace_id, coalesce(tz.value #>> '{}', 'UTC') as timezone, s.local_time
    from edition_schedule s
    left join workspace_setting tz on tz.workspace_id = s.workspace_id and tz.key = 'edition.timezone'
    where s.enabled
      and exists (
        select 1 from membership m join app_user u on u.id = m.user_id
        left join login_identity l on l.user_id = u.id
        where m.workspace_id = s.workspace_id and l.disabled_at is null
      )
  `.execute(db)).rows;
  let due = 0;
  for (const row of rows) {
    const timezone = resolveStoredTimezone(row.timezone).timezone;
    const local = wallClock(now, timezone);
    const [hour, minute] = row.local_time.split(':').map(Number) as [number, number];
    const expected = addDays(local.date, -1 - (local.minutes >= hour * 60 + minute ? 0 : 1));
    const built = (await sql<{ ok: boolean }>`select exists(select 1 from edition
      where workspace_id=${row.workspace_id} and period=${expected}) as ok`.execute(db)).rows[0]?.ok === true;
    if (!built) due++;
  }
  return due;
}

export async function renderMetrics(db: Kysely<Database>, now: Date = new Date()): Promise<string> {
  const lines: string[] = [];
  const since = new Date(now.getTime() - 24 * 3600_000);

  const [queue, runs, due, modelRequests, modelErrors, feedHealth, dbBytes, disk] = await Promise.all([
    queueDepth(db),
    sql<{ status: string; count: number }>`select status, count(*)::int as count from pipeline_run
      where finished_at >= ${since} and finished_at <= ${now} group by status order by status`.execute(db).then(r => r.rows),
    editionsDueButNotBuilt(db, now),
    sql<{ kind: string; count: number }>`select case when feature = 'embedding' then 'embedding' else 'chat' end as kind,
      count(*)::int as count from llm_usage where created_at >= ${since} and created_at <= ${now}
      group by kind order by kind`.execute(db).then(r => r.rows),
    sql<{ kind: string; code: string; count: number }>`select case when place = 'model:embedding' then 'embedding' else 'chat' end as kind,
      code, sum(count)::int as count from error_event
      where place in ('model:chat', 'model:embedding') and created_at >= ${since} and created_at <= ${now}
      group by kind, code order by kind, code`.execute(db).then(r => r.rows),
    feedHealthCounts(db),
    databaseSize(db),
    diskFree(),
  ]);

  lines.push(...metric('lf_queue_waiting_jobs', 'gauge', 'Waiting jobs by task.',
    queue.rows.map(row => `lf_queue_waiting_jobs{task="${label(safeLabel(row.task))}"} ${row.waiting}`)));
  const oldestAge = queue.oldest ? Math.max(0, Math.floor((now.getTime() - queue.oldest.at.getTime()) / 1000)) : 0;
  lines.push(...metric('lf_queue_oldest_waiting_seconds', 'gauge', 'Age of the oldest waiting job in seconds.', [
    `lf_queue_oldest_waiting_seconds ${oldestAge}`,
  ]));

  lines.push(...metric('lf_runs_finished_24h', 'gauge', 'Pipeline runs finished in the last 24 hours, by status.',
    runs.map(row => `lf_runs_finished_24h{status="${label(safeLabel(row.status))}"} ${row.count}`)));

  lines.push(...metric('lf_editions_due_not_built', 'gauge', 'Enabled schedules whose latest due edition is not built.', [
    `lf_editions_due_not_built ${due}`,
  ]));

  lines.push(...metric('lf_model_requests_24h', 'gauge', 'Model usage rows recorded in the last 24 hours, by kind.',
    modelRequests.map(row => `lf_model_requests_24h{kind="${row.kind === 'embedding' ? 'embedding' : 'chat'}"} ${row.count}`)));
  lines.push(...metric('lf_model_errors_24h', 'gauge', 'Model errors in the last 24 hours, by kind and sanitised code.',
    modelErrors.map(row => `lf_model_errors_24h{kind="${row.kind === 'embedding' ? 'embedding' : 'chat'}",code="${label(safeLabel(row.code, 'model-error'))}"} ${row.count}`)));

  lines.push(...metric('lf_feed_polls_total', 'counter', 'Feed poll attempts since this process started, by result.', [
    `lf_feed_polls_total{result="ok"} ${counters.feedPolls}`,
    `lf_feed_polls_total{result="failed"} ${counters.feedFailures}`,
  ]));
  lines.push(...metric('lf_feeds_failing', 'gauge', 'Subscribed feeds currently failing or paused.', [
    `lf_feeds_failing ${feedHealth.failing}`,
    `lf_feeds_paused ${feedHealth.paused}`,
  ]));

  lines.push(...metric('lf_database_size_bytes', 'gauge', 'Database size on disk in bytes.', [
    `lf_database_size_bytes ${dbBytes}`,
  ]));
  if (disk) {
    lines.push(...metric('lf_disk_free_bytes', 'gauge', 'Free disk space in bytes.', [
      `lf_disk_free_bytes ${disk.freeBytes}`,
      `lf_disk_total_bytes ${disk.totalBytes}`,
    ]));
  }

  return lines.join('\n') + '\n';
}
