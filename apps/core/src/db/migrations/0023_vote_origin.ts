import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
/**
 * M8: where a vote came from. Votes on the "What was left out" page are `left_out`; everything else, and
 * every earlier event, is `edition`. Scoring reads both alike; M9 can tell them apart.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table preference_event add column origin text not null default 'edition'
    check (origin in ('edition','left_out'))`.execute(db);
}
export async function down(): Promise<void> { throw new Error('The vote origin migration is forward-only'); }
