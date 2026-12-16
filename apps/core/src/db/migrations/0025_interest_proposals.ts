import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table interest add column revision integer not null default 0`.execute(db);
  await sql`grant update(revision) on interest to lf_app`.execute(db);
  await sql`create table interest_proposal (
    id uuid primary key default gen_random_uuid(),workspace_id uuid not null references workspace(id),
    user_id uuid not null references app_user(id),text text not null check(length(text) between 1 and 120),
    note text, direction text not null check(direction in ('more','less')),weight real not null check(weight between 0.1 and 5),
    kind text not null check(kind in ('new','support','conflict')),status text not null default 'proposed' check(status in ('proposed','accepted','rejected')),
    support jsonb not null,centroid real[] not null,flags text[] not null default '{}',
    target_id uuid,target_revision integer,interest_id uuid,prompt_version text not null,
    created_at timestamptz not null default now(),updated_at timestamptz not null default now(),
    foreign key(workspace_id,target_id) references interest(workspace_id,id),
    foreign key(workspace_id,interest_id) references interest(workspace_id,id)
  )`.execute(db);
  await sql`create index interest_proposal_workspace_idx on interest_proposal(workspace_id,status)`.execute(db);
  await sql`create table interest_job (
    id uuid primary key default gen_random_uuid(),workspace_id uuid not null references workspace(id),user_id uuid not null references app_user(id),
    status text not null default 'queued' check(status in ('queued','running','done','failed')),
    message text not null default 'Waiting to start.',created_at timestamptz not null default now(),finished_at timestamptz
  )`.execute(db);
  await sql`create unique index interest_job_active_idx on interest_job(workspace_id) where status in ('queued','running')`.execute(db);
  for(const table of ['interest_proposal','interest_job']) {
    await sql.raw(`revoke all on ${table} from public,lf_app`).execute(db);
    await sql.raw(`grant select on ${table} to lf_app`).execute(db);
    await sql.raw(`grant select,insert,update on ${table} to lf_system`).execute(db);
    await sql.raw(`alter table ${table} enable row level security`).execute(db);
    await sql.raw(`alter table ${table} force row level security`).execute(db);
    await sql.raw(`create policy own_select on ${table} for select to lf_app using(workspace_id=lf.current_workspace_id())`).execute(db);
  }
}
export async function down(): Promise<void> { throw new Error('The interest proposals migration is forward-only'); }
