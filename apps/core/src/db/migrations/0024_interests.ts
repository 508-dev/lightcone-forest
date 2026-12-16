import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table interest (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id),
    user_id uuid not null references app_user(id),
    text text not null check (length(text) between 1 and 120),
    note text check (length(note) <= 1000),
    direction text not null check (direction in ('more','less')),
    weight real not null check (weight between 0.1 and 5),
    examples jsonb not null default '[]' check (jsonb_typeof(examples)='array'),
    origin text not null check (origin in ('clicks','manual','imported')),
    status text not null check (status in ('proposed','accepted','rejected','retired')),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (workspace_id,id)
  )`.execute(db);
  await sql`alter table preference_event add column interest_id uuid,
    add constraint preference_interest_fk foreign key (workspace_id,interest_id) references interest(workspace_id,id)`.execute(db);
  await sql`grant update (interest_id) on preference_event to lf_app`.execute(db);
  await sql`create index preference_event_interest_idx on preference_event(interest_id) where interest_id is not null`.execute(db);
  // Free text may be private. Never put it into the shared theme cache.
  await sql`create table workspace_theme_embedding (
    workspace_id uuid not null references workspace(id),
    theme_norm text not null, model text not null, query_embedding real[] not null,
    created_at timestamptz not null default now(), primary key(workspace_id,theme_norm,model)
  )`.execute(db);
  for (const table of ['interest','workspace_theme_embedding']) {
    await sql.raw(`revoke all on ${table} from public,lf_app`).execute(db);
    await sql.raw(`grant select,insert,update on ${table} to lf_system`).execute(db);
    await sql.raw(`grant select on ${table} to lf_app`).execute(db);
    await sql.raw(`alter table ${table} enable row level security`).execute(db);
    await sql.raw(`alter table ${table} force row level security`).execute(db);
    await sql.raw(`create policy own_select on ${table} for select to lf_app using (workspace_id=lf.current_workspace_id())`).execute(db);
  }
  await sql`grant insert on interest to lf_app`.execute(db);
  await sql`grant update(text,note,direction,weight,status,updated_at) on interest to lf_app`.execute(db);
  await sql`create policy own_insert on interest for insert to lf_app
    with check(workspace_id=lf.current_workspace_id() and user_id=lf.current_user_id())`.execute(db);
  await sql`create policy own_update on interest for update to lf_app
    using(workspace_id=lf.current_workspace_id()) with check(workspace_id=lf.current_workspace_id())`.execute(db);
}
export async function down(): Promise<void> { throw new Error('The interests migration is forward-only'); }
