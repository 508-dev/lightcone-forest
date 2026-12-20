import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Shared-work leases and shared story-pair answers.
 *
 * `work_claim` is a short keyed lease: holder id and expiry. Long shared work (a model call or a
 * fetch) renews its lease, and no database transaction or connection is held while it runs. A
 * crashed holder's lease expires and the next caller takes over; waiting callers poll instead of
 * blocking a connection on an advisory lock.
 *
 * `story_pair_answer_shared` caches grouping answers for pairs where both items are shared. Pairs
 * with any personal item stay in the existing per-workspace `story_pair_answer` table.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table work_claim (
    key text primary key,
    holder text not null,
    expires_at timestamptz not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`.execute(db);
  await sql`create index work_claim_expires_idx on work_claim (expires_at)`.execute(db);
  await sql`revoke all on work_claim from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on work_claim to lf_system`.execute(db);
  await sql`alter table work_claim enable row level security`.execute(db);
  await sql`alter table work_claim force row level security`.execute(db);

  await sql`create table story_pair_answer_shared (
    item_a uuid not null references item(id) on delete cascade,
    item_b uuid not null references item(id) on delete cascade,
    prompt_version text not null check (length(prompt_version) between 1 and 100),
    answer boolean not null,
    similarity real,
    model text not null default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (item_a, item_b, prompt_version),
    check (item_a < item_b)
  )`.execute(db);
  await sql`create index story_pair_answer_shared_item_b_idx on story_pair_answer_shared (item_b)`.execute(db);
  await sql`revoke all on story_pair_answer_shared from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on story_pair_answer_shared to lf_system`.execute(db);
  await sql`alter table story_pair_answer_shared enable row level security`.execute(db);
  await sql`alter table story_pair_answer_shared force row level security`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`drop table story_pair_answer_shared`.execute(db);
  await sql`drop table work_claim`.execute(db);
}
