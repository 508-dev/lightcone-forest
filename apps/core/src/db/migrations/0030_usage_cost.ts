import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table llm_usage alter column cost_usd drop not null, alter column cost_usd drop default`.execute(db);
  await sql`alter table llm_usage no force row level security`.execute(db);
  await sql`update llm_usage set cost_usd = null`.execute(db);
  await sql`alter table llm_usage force row level security`.execute(db);
  await sql`create table instance_setting_change (
    id uuid primary key default gen_random_uuid(), user_id uuid references app_user(id),
    key text not null, old_value jsonb, new_value jsonb, created_at timestamptz not null default now()
  )`.execute(db);
  await sql`revoke all on instance_setting_change from public, lf_app`.execute(db);
  await sql`grant select, insert on instance_setting_change to lf_system`.execute(db);
  await sql`alter table instance_setting_change enable row level security`.execute(db);
  await sql`alter table instance_setting_change force row level security`.execute(db);
}

export async function down(): Promise<void> { throw new Error('Usage cost migration is forward-only'); }
