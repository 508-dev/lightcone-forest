import { sql, type Kysely } from 'kysely';
import type { Database } from './types.ts';

/**
 * Run `fn` inside a transaction on the `lf_app` connection, with
 * `app.user_id` and `app.workspace_id` set as transaction-local settings
 * (is_local=true). Row-level security policies read these settings, so every
 * query inside `fn` is scoped to that user's workspace.
 *
 * This is the only handle HTTP request handlers receive.
 */
export async function withUserScope<T>(
  appDb: Kysely<Database>,
  userId: string,
  workspaceId: string,
  fn: (db: Kysely<Database>) => Promise<T>,
): Promise<T> {
  return appDb.transaction().execute(async (trx) => {
    await sql`select set_config('app.user_id', ${userId}, true)`.execute(trx);
    await sql`select set_config('app.workspace_id', ${workspaceId}, true)`.execute(trx);
    return fn(trx);
  });
}

/**
 * Run `fn` inside a transaction on the `lf_system` connection. `lf_system` has
 * BYPASSRLS, so this is used only by background workers and for writing to
 * shared sources.
 */
export async function withSystem<T>(
  systemDb: Kysely<Database>,
  fn: (db: Kysely<Database>) => Promise<T>,
): Promise<T> {
  return systemDb.transaction().execute(async (trx) => fn(trx));
}
