import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table newsletter_connection (
    id uuid primary key, workspace_id uuid not null unique references workspace(id),
    user_id uuid not null references app_user(id), source_id uuid not null references source(id),
    settings jsonb not null, secret text not null, updated_at timestamptz not null default now()
  )`.execute(db);
  await sql`revoke all on newsletter_connection from public,lf_app`.execute(db);
  await sql`grant select,insert,update on newsletter_connection to lf_system`.execute(db);
  await sql`alter table newsletter_connection enable row level security`.execute(db);
  await sql`alter table newsletter_connection force row level security`.execute(db);
  await sql`alter table api_token add column pipeline_run_id uuid references pipeline_run(id)`.execute(db);
}
export async function down(): Promise<void> { throw new Error('Newsletters migration is forward-only'); }
