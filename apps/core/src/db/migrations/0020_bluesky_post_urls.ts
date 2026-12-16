import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
/**
 * Bluesky post links were stored with the author's DID percent-encoded (`/profile/did%3Aplc%3A…/post/…`),
 * which bsky.app answers with an error page. This rewrites the DID's two method colons back to `:` and
 * leaves any other escape alone (a did:web port stays `%253A`, matching what the fetcher now writes).
 * Social digests and editions pick up the repaired links when the day's edition is made again.
 *
 * `item` forces row-level security on its owner too, so the repair lifts that for this one statement;
 * the migration runs in a transaction, so a failure leaves it forced.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table item no force row level security`.execute(db);
  await sql`update item set url=regexp_replace(url,'^(https://bsky\\.app/profile/)did%3A([a-z]+)%3A','\\1did:\\2:','i')
    where source_platform='bluesky' and url ~* '^https://bsky\\.app/profile/did%3A[a-z]+%3A'`.execute(db);
  await sql`alter table item force row level security`.execute(db);
}
export async function down(): Promise<void> { throw new Error('Bluesky post URL repair is forward-only'); }
