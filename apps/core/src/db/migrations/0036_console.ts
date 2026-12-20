import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Operator console (#29): the action log.
 *
 * Every console action (suspend, unsuspend, plan assignment, CSV export) writes one row: who acted,
 * what they did, which account it touched (when one account was the target), the operator's optional
 * note and when. Actor and target are foreign keys with `on delete set null`, so account deletion
 * anonymises them exactly as `instance_setting_change` does and the audit trail stays. Only lf_system
 * reads or writes this instance-wide table; no reader request handler can reach it.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table admin_action (
    id uuid primary key default gen_random_uuid(),
    actor_user_id uuid references app_user(id) on delete set null,
    target_user_id uuid references app_user(id) on delete set null,
    source text not null default 'console' check (source in ('console','cli')),
    action text not null check (action in ('suspend','unsuspend','plan_assign','export')),
    note text check (note is null or (length(note) <= 1000 and note <> '')),
    detail jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
  )`.execute(db);
  await sql`create index admin_action_created_idx on admin_action (created_at desc, id desc)`.execute(db);
  await sql`create index admin_action_target_idx on admin_action (target_user_id, created_at desc)`.execute(db);
  await sql`revoke all on admin_action from public, lf_app`.execute(db);
  await sql`grant select, insert on admin_action to lf_system`.execute(db);
  await sql`alter table admin_action enable row level security`.execute(db);
  await sql`alter table admin_action force row level security`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The console action log migration is forward-only');
}
