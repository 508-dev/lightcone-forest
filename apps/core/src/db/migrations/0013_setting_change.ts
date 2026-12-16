import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table setting_change (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id),
    user_id uuid not null references app_user(id),
    key text not null, old_value jsonb, new_value jsonb,
    created_at timestamptz not null default now()
  )`.execute(db);
  await sql`create index setting_change_recent_idx on setting_change(workspace_id,created_at desc)`.execute(db);
  await sql`alter table setting_change enable row level security`.execute(db);
  await sql`alter table setting_change force row level security`.execute(db);
  await sql`revoke update,delete on setting_change from lf_app`.execute(db);
  await sql`create policy setting_change_select on setting_change for select
    using(workspace_id=lf.current_workspace_id())`.execute(db);
  await sql`create policy setting_change_insert on setting_change for insert
    with check(workspace_id=lf.current_workspace_id() and user_id=lf.current_user_id())`.execute(db);
}
export async function down(): Promise<void> { throw new Error('Setting history migration is forward-only'); }
