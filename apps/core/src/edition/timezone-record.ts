import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { recordError } from '../operations/errors.ts';

/**
 * Record one operator error event for a workspace whose stored time zone fell back to UTC.
 * The workspace id is part of the safe `place`, so repeated builds share one event; the app
 * role cannot read or write error_event, so that failure runs in a savepoint and is ignored.
 */
export async function recordTimezoneFallback(db: Kysely<Database>, workspaceId: string): Promise<void> {
  const place = `timezone:${workspaceId}`;
  const code = 'invalid-timezone';
  try {
    await db.transaction().execute(async trx => {
      const exists = (await sql<{ ok: boolean }>`select exists(select 1 from error_event
        where place=${place} and code=${code}) as ok`.execute(trx)).rows[0]?.ok === true;
      if (!exists) await recordError(trx, { place, code });
    });
  } catch { /* lf_app has no error_event access; system paths record it */ }
}
