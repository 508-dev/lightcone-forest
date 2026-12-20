import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Starter packs (#21): remember which pack added a subscription, so removing the pack
 * unsubscribes only feeds it added that the reader has not changed since. Nullable:
 * feeds the reader added themselves, or that were already followed before a pack, stay null.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table subscription add column pack_id text
    check (pack_id is null or pack_id ~ '^[a-z0-9][a-z0-9-]{0,49}$')`.execute(db);
  await sql`create index subscription_pack_idx on subscription (workspace_id, pack_id) where pack_id is not null`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The starter-packs migration is forward-only');
}
