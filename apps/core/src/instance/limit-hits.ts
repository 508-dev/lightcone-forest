import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';

export const LIMIT_HIT_RETENTION_DAYS = 30;
export const SIGNUP_CAP_HIT = 'signup-cap';
export function mailCapHit(kind: string): string { return `mail-cap:${kind}`; }

/** Record one hourly cap hit for the operator console; never stores addresses or content. */
export async function recordLimitHit(db: Kysely<Database>, kind: string, now: Date = new Date()): Promise<void> {
  await sql`insert into limit_hit(kind, hour, count, last_at)
    values (${kind}, date_trunc('hour', ${now}::timestamptz), 1, ${now}::timestamptz)
    on conflict (kind, hour) do update set count = limit_hit.count + 1,
      last_at = greatest(limit_hit.last_at, excluded.last_at)`.execute(db);
}

export async function purgeExpiredLimitHits(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - LIMIT_HIT_RETENTION_DAYS * 24 * 3600_000);
  const result = await sql<{ kind: string }>`delete from limit_hit where last_at < ${cutoff} returning kind`.execute(db);
  return result.rows.length;
}
