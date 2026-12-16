import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
/**
 * M8: the model's yes/no answers for "are these two items the same news event?", so a rebuild asks nothing
 * new. Per workspace: a personal item (a newsletter, a Reddit capture) never shares a cache row with
 * another workspace's items. Written by the signals step and the build (lf_system); readable by the
 * workspace (lf_app) for the trace.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table story_pair_answer (
    workspace_id uuid not null references workspace(id) on delete cascade,
    item_a uuid not null references item(id) on delete cascade,
    item_b uuid not null references item(id) on delete cascade,
    prompt_version text not null check (length(prompt_version) between 1 and 100),
    answer boolean not null,
    similarity real,
    model text not null default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (workspace_id, item_a, item_b, prompt_version),
    check (item_a < item_b)
  )`.execute(db);
  // Deleting an item cascades here; without these each delete would scan the whole cache.
  await sql`create index story_pair_answer_item_a_idx on story_pair_answer (item_a)`.execute(db);
  await sql`create index story_pair_answer_item_b_idx on story_pair_answer (item_b)`.execute(db);
  await sql`revoke all on story_pair_answer from public,lf_app`.execute(db);
  await sql`grant select on story_pair_answer to lf_app`.execute(db);
  await sql`grant select,insert,update on story_pair_answer to lf_system`.execute(db);
  await sql`alter table story_pair_answer enable row level security`.execute(db);
  await sql`alter table story_pair_answer force row level security`.execute(db);
  await sql`create policy story_pair_answer_select on story_pair_answer for select to lf_app
    using (workspace_id = lf.current_workspace_id())`.execute(db);
}
export async function down(): Promise<void> { throw new Error('The story groups migration is forward-only'); }
