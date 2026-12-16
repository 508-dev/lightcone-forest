import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const STATEMENTS: string[] = [
  // Per-workspace, per-key JSON settings (edition word budget, lead counts,
  // style, theme-link visibility, and the lead-scoring weights).
  `create table workspace_setting (
    workspace_id uuid not null references workspace(id) on delete cascade,
    key text not null,
    value jsonb not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (workspace_id, key)
  )`,

  `alter table workspace_setting enable row level security`,
  `alter table workspace_setting force row level security`,
  `create policy workspace_setting_select on workspace_setting for select
     using (workspace_id = lf.current_workspace_id())`,
  `create policy workspace_setting_insert on workspace_setting for insert
     with check (workspace_id = lf.current_workspace_id())`,
  `create policy workspace_setting_update on workspace_setting for update
     using (workspace_id = lf.current_workspace_id())`,
  `create policy workspace_setting_delete on workspace_setting for delete
     using (workspace_id = lf.current_workspace_id())`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql.raw('drop table if exists workspace_setting cascade').execute(db);
}
