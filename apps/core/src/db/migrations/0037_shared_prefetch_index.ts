import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * The shared-sources background job selects only recent shared items, newest first, by
 * `coalesce(published_at, fetched_at, created_at)`. This partial expression index supports that
 * 48-hour window and ordering without an anti-join scan over all historical shared items.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create index item_shared_recent_idx on item ((coalesce(published_at, fetched_at, created_at)) desc, id)
    include (source_id, source_platform)
    where owner_workspace_id is null and thread_parent is null`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`drop index if exists item_shared_recent_idx`.execute(db);
}
