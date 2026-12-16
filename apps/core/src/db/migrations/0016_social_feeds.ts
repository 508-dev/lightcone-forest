import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table source_credential add column next_allowed_at timestamptz,
    add column last_fetch_at timestamptz`.execute(db);
  await sql`create table social_feed (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id),
    credential_id uuid not null,
    source_id uuid not null references source(id),
    kind text not null check (kind in ('following','custom','list','home','hashtag')),
    external_id text not null,
    title text not null,
    enabled boolean not null default true,
    cursor_state jsonb not null default '{}',
    last_fetch_at timestamptz,
    last_claim_at timestamptz,
    next_allowed_at timestamptz,
    last_error text,
    unique (credential_id,kind,external_id),
    unique (id,workspace_id),
    foreign key (credential_id,workspace_id) references source_credential(id,workspace_id)
  )`.execute(db);
  await sql`create table item_appearance (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id),
    item_id uuid not null references item(id),
    social_feed_id uuid not null,
    appearance_key text not null,
    seen_at timestamptz not null default now(),
    first_seen_at timestamptz not null default now(),
    reposted_by jsonb,
    position integer not null check (position>=0),
    unique (social_feed_id,item_id,appearance_key),
    foreign key (social_feed_id,workspace_id) references social_feed(id,workspace_id)
  )`.execute(db);
  await sql`create index item_appearance_item_idx on item_appearance(item_id)`.execute(db);
  for (const table of ['social_feed','item_appearance']) {
    await sql.raw(`revoke all on ${table} from public,lf_app`).execute(db);
    await sql.raw(`grant select on ${table} to lf_app`).execute(db);
    await sql.raw(`grant select,insert,update on ${table} to lf_system`).execute(db);
    await sql.raw(`alter table ${table} enable row level security`).execute(db);
    await sql.raw(`alter table ${table} force row level security`).execute(db);
    await sql.raw(`create policy ${table}_select on ${table} for select to lf_app
      using (workspace_id=lf.current_workspace_id())`).execute(db);
  }
}
export async function down(): Promise<void> { throw new Error('Social migration is forward-only'); }
