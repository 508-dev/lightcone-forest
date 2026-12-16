import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table pipeline_run (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id), user_id uuid not null references app_user(id),
    day text not null, requested_steps text[] not null, refresh_hn boolean not null default false,
    status text not null default 'queued' check(status in ('queued','running','cancelling','done','failed','cancelled')),
    created_at timestamptz not null default now(), started_at timestamptz, finished_at timestamptz
  )`.execute(db);
  await sql`create unique index pipeline_one_active on pipeline_run(workspace_id)
    where status in ('queued','running','cancelling')`.execute(db);
  await sql`create table pipeline_step (
    run_id uuid not null references pipeline_run(id), workspace_id uuid not null references workspace(id),
    name text not null, position integer not null,
    status text not null default 'queued' check(status in ('queued','running','done','skipped','failed','cancelled')),
    counts jsonb not null default '{}', message text not null default 'Waiting.',
    started_at timestamptz, finished_at timestamptz, primary key(run_id,name)
  )`.execute(db);
  await sql`create table hn_fetch_claim (
    day text primary key, run_id uuid references pipeline_run(id), completed_at timestamptz
  )`.execute(db);
  for (const table of ['pipeline_run','pipeline_step','hn_fetch_claim']) {
    await sql.raw(`revoke all on ${table} from public,lf_app`).execute(db);
    await sql.raw(`grant select,insert,update on ${table} to lf_system`).execute(db);
    await sql.raw(`alter table ${table} enable row level security`).execute(db);
    await sql.raw(`alter table ${table} force row level security`).execute(db);
    if (table !== 'hn_fetch_claim') {
      await sql.raw(`grant select on ${table} to lf_app`).execute(db);
      await sql.raw(`create policy ${table}_select on ${table} for select to lf_app
        using(workspace_id=lf.current_workspace_id())`).execute(db);
    }
  }
  await sql`grant select on kysely_migration to lf_system`.execute(db);
}
export async function down(): Promise<void> { throw new Error('Pipeline migration is forward-only'); }
