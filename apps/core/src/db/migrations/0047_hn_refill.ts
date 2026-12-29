import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Retry bounds for Hacker News days left open by transient per-story failures (#108).
 * `refill_attempts` counts fetches of the day made after it was final that still had
 * transient skips; once it reaches three the day settles anyway.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table hn_fetch_claim add column refill_attempts integer not null default 0
    check (refill_attempts >= 0)`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`alter table hn_fetch_claim drop column refill_attempts`.execute(db);
}
