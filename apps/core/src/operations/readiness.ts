/**
 * Readiness (#30): fails when the database is unreachable or, on an instance that should run jobs,
 * when no job runner holds the lease. The answer is only ok or not ok plus a short reason code.
 */
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';

export type ReadinessReason = 'database' | 'job-runner';
export interface ReadinessResult { ok: boolean; reason?: ReadinessReason }

const RUNNER_LOCK_CLASS = 5151;
const RUNNER_LOCK_ID = 1;

/** Whether this database currently has an active core job runner lease. */
export async function jobRunnerHoldsLease(db: Kysely<Database>): Promise<boolean> {
  const row = (await sql<{ held: boolean }>`
    select exists (
      select 1 from pg_locks
      where locktype = 'advisory' and granted and objsubid = 2
        and classid = ${RUNNER_LOCK_CLASS} and objid = ${RUNNER_LOCK_ID}
        and database = (select oid from pg_database where datname = current_database())
    ) as held
  `.execute(db)).rows[0];
  return Boolean(row?.held);
}

export async function checkReadiness(
  db: Kysely<Database>,
  options: { expectsJobs: boolean },
): Promise<ReadinessResult> {
  try {
    // A short statement timeout keeps /readyz from waiting behind a busy pool or a slow check.
    await db.transaction().execute(async trx => {
      await sql`set local statement_timeout = '2s'`.execute(trx);
      await sql`select 1`.execute(trx);
      if (options.expectsJobs && !(await jobRunnerHoldsLease(trx))) {
        throw new ReadinessError('job-runner');
      }
    });
  } catch (error) {
    return { ok: false, reason: error instanceof ReadinessError ? error.reason : 'database' };
  }
  return { ok: true };
}

class ReadinessError extends Error {
  readonly reason: ReadinessReason;
  constructor(reason: ReadinessReason) { super(reason); this.reason = reason; }
}
