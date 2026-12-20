import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Production operations (#30).
 *
 * `error_event` holds sanitised records of unexpected errors, grouped per minute by place, code
 * and stack hash with a count. Each row has a minute bucket, a place (a route pattern or a task
 * name), a fixed code, a stack trace hash, a stack trace with no message text, a count and the last
 * time it was seen. It is instance-wide operational state, holds no account data, is readable and
 * writable only by lf_system, and is purged after 14 days. The orchestrator renumbers this migration
 * at merge (#51 takes 0036, #21 takes 0037).
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table error_event (
    id uuid primary key default gen_random_uuid(),
    created_at timestamptz not null default date_trunc('minute', now()),
    last_seen_at timestamptz not null default now(),
    place text not null check (place ~ '^[a-z0-9:_.\\/-]{1,100}$'),
    code text not null check (code ~ '^[a-z0-9-]{1,64}$'),
    stack_hash text not null check (stack_hash ~ '^[0-9a-f]{64}$'),
    stack text not null default '' check (length(stack) <= 8000),
    count integer not null default 1 check (count > 0),
    unique (created_at, place, code, stack_hash)
  )`.execute(db);
  await sql`create index error_event_created_idx on error_event (created_at desc)`.execute(db);
  await sql`create index error_event_code_idx on error_event (code, created_at desc)`.execute(db);
  await sql`revoke all on error_event from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on error_event to lf_system`.execute(db);
  await sql`alter table error_event enable row level security`.execute(db);
  await sql`alter table error_event force row level security`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The operations migration is forward-only');
}
