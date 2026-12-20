import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Operator console (#29): the action log, plus scheduler outcome 'suspended'.
 *
 * Every console action (suspend, unsuspend, plan assignment, CSV export) writes one row: who acted,
 * what they did, which account it touched (when one account was the target), the operator's optional
 * note and when. Actor and target are foreign keys with `on delete set null`, so account deletion
 * anonymises them exactly as `instance_setting_change` does and the audit trail stays. Deleting an
 * account also clears the free-text note of every action that targeted it (trigger below), before
 * the foreign key clears the target link. Only lf_system reads or writes this instance-wide table;
 * no reader request handler can reach it.
 *
 * `edition_schedule.last_outcome` gains 'suspended' so a slot that elapsed while a sole member's
 * account was suspended is recorded as paused, not as a missed run because the core was down.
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
  await sql`grant select, insert, update on admin_action to lf_system`.execute(db);
  await sql`alter table admin_action enable row level security`.execute(db);
  await sql`alter table admin_action force row level security`.execute(db);

  // Notes may mention the account (or its email); clear them when that account is deleted, on
  // every deletion path, before the foreign key clears the target link.
  await sql`create function lf.admin_action_scrub_note() returns trigger language plpgsql as $$
    begin
      update admin_action set note = null where target_user_id = old.id;
      return old;
    end;
  $$`.execute(db);
  await sql`create trigger admin_action_scrub_note before delete on app_user
    for each row execute function lf.admin_action_scrub_note()`.execute(db);

  await sql`alter table edition_schedule drop constraint if exists edition_schedule_last_outcome_check`.execute(db);
  await sql`alter table edition_schedule add constraint edition_schedule_last_outcome_check
    check (last_outcome in ('queued','missed','already-running','no-account','suspended'))`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The console migration is forward-only');
}
