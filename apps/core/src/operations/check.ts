/**
 * `lf check` (#30): one plain line per problem, exit non-zero when there is any.
 *
 * Thresholds come from the environment with sensible defaults; an operator runs this from a timer
 * and sends its output wherever they like. No reader content or workspace names appear in the lines.
 */
import { statfs } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { queueDepth } from '../console/queries.ts';

export const CHECK_DEFAULTS = {
  queueStuckSeconds: 900,
  runFailureRate: 0.5,
  modelErrorRate: 0.25,
  minSample: 5,
  minDiskGb: 10,
  backupMaxAgeHours: 26,
  backupStampFile: 'var/backups/last-good',
} as const;

export interface CheckOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  diskFreeBytes?: () => Promise<number | null>;
  readStamp?: (path: string) => Promise<string | null>;
}

function numberEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min ? value : fallback;
}

const GIB = 1024 ** 3;

/** One line per problem; an empty array means everything checked out. */
export async function runChecks(db: Kysely<Database>, options: CheckOptions = {}): Promise<string[]> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const problems: string[] = [];
  const queueStuck = numberEnv(env, 'LF_CHECK_QUEUE_STUCK_SECONDS', CHECK_DEFAULTS.queueStuckSeconds);
  const failureRate = numberEnv(env, 'LF_CHECK_RUN_FAILURE_RATE', CHECK_DEFAULTS.runFailureRate);
  const modelRate = numberEnv(env, 'LF_CHECK_MODEL_ERROR_RATE', CHECK_DEFAULTS.modelErrorRate);
  const minSample = Math.max(1, Math.floor(numberEnv(env, 'LF_CHECK_MIN_SAMPLE', CHECK_DEFAULTS.minSample)));
  const minDisk = numberEnv(env, 'LF_CHECK_MIN_DISK_GB', CHECK_DEFAULTS.minDiskGb);
  const rawBackupHours = env.LF_CHECK_BACKUP_MAX_AGE_HOURS?.trim().toLowerCase();
  const backupDisabled = rawBackupHours === 'off' || rawBackupHours === '0';
  const backupMaxHours = backupDisabled ? 0 : numberEnv(env, 'LF_CHECK_BACKUP_MAX_AGE_HOURS', CHECK_DEFAULTS.backupMaxAgeHours);
  const stampFile = env.LF_BACKUP_STAMP_FILE?.trim() || CHECK_DEFAULTS.backupStampFile;

  try {
    // 1. Queue is stuck.
    const queue = await queueDepth(db);
    if (queue.oldest && now.getTime() - queue.oldest.at.getTime() > queueStuck * 1000) {
      const minutes = Math.floor((now.getTime() - queue.oldest.at.getTime()) / 60_000);
      problems.push(`queue stuck: oldest waiting job (${queue.oldest.task}) has waited ${minutes} minutes, over ${Math.round(queueStuck / 60)} minutes`);
    }

    // 2. Too many runs failing in the last hour.
    const hourAgo = new Date(now.getTime() - 3600_000);
    const runRow = (await sql<{ failed: number; total: number }>`
      select count(*) filter (where status = 'failed')::int as failed, count(*)::int as total
      from pipeline_run where finished_at >= ${hourAgo} and finished_at <= ${now}
    `.execute(db)).rows[0];
    if (runRow && runRow.total >= minSample && runRow.failed / runRow.total > failureRate) {
      problems.push(`runs failing: ${runRow.failed} of ${runRow.total} finished runs failed in the last hour`);
    }

    // 3. Model error rate is too high.
    const modelErrors = (await sql<{ n: number }>`select coalesce(sum(count), 0)::int as n from error_event
      where place in ('model:chat', 'model:embedding') and created_at >= ${hourAgo} and created_at <= ${now}`
      .execute(db)).rows[0]!.n;
    const modelRequests = (await sql<{ n: number }>`select count(*)::int as n from llm_usage
      where created_at >= ${hourAgo} and created_at <= ${now}`.execute(db)).rows[0]!.n;
    const modelTotal = modelErrors + modelRequests;
    if (modelTotal >= minSample && modelErrors / modelTotal > modelRate) {
      problems.push(`model errors: ${modelErrors} of ${modelTotal} model calls failed in the last hour`);
    }

    // 4. A failed deletion-ledger write can resurrect that account on restore; warn for 7 days.
    const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
    const ledgerFailures = (await sql<{ n: number }>`select coalesce(sum(count), 0)::int as n from error_event
      where code = 'deletion-ledger-write-failed' and created_at >= ${weekAgo} and created_at <= ${now}`
      .execute(db)).rows[0]!.n;
    if (ledgerFailures > 0) {
      problems.push(`deletion ledger: ${ledgerFailures} ledger write${ledgerFailures === 1 ? '' : 's'} failed in the last 7 days; a restore could bring those accounts back`);
    }
  } catch {
    problems.push('database: could not read operational health');
  }

  // 4. Disk is low.
  try {
    const free = options.diskFreeBytes
      ? await options.diskFreeBytes()
      : await statfs('/').then(s => Number(s.bavail) * Number(s.bsize));
    if (free !== null && free < minDisk * GIB) {
      problems.push(`disk low: ${(free / GIB).toFixed(1)} GB free, below ${minDisk} GB`);
    }
  } catch {
    problems.push('disk low: free space could not be read');
  }

  // 5. The newest backup is too old (or missing); 0 or off disables this check.
  if (!backupDisabled) {
    try {
      const text = options.readStamp
        ? await options.readStamp(stampFile)
        : await readFile(stampFile, 'utf8').then(value => value.trim()).catch(() => null);
      if (text === null || text.trim() === '') {
        problems.push('backup old: no successful backup is recorded');
      } else {
        const at = Date.parse(text.trim());
        if (!Number.isFinite(at)) {
          problems.push('backup old: the backup timestamp could not be read');
        } else if (now.getTime() - at > backupMaxHours * 3600_000) {
          const hours = ((now.getTime() - at) / 3600_000).toFixed(1);
          problems.push(`backup old: the newest backup is ${hours} hours old, over ${backupMaxHours} hours`);
        }
      }
    } catch {
      problems.push('backup old: no successful backup is recorded');
    }
  }

  return problems;
}
