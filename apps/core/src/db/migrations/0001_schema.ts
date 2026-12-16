import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const STATEMENTS: string[] = [
  `create table workspace (
    id uuid primary key default gen_random_uuid(),
    name text not null,
    slug text not null unique,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create table app_user (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id) on delete cascade,
    handle text not null,
    display_name text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (workspace_id, handle)
  )`,
  `create table membership (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id) on delete cascade,
    user_id uuid not null references app_user(id) on delete cascade,
    role text not null default 'member',
    created_at timestamptz not null default now(),
    unique (workspace_id, user_id)
  )`,
  `create table source (
    id uuid primary key default gen_random_uuid(),
    kind text not null,
    platform text not null,
    key text not null,
    scope text not null check (scope in ('shared', 'personal')),
    owner_workspace_id uuid references workspace(id) on delete cascade,
    config jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    check (
      (scope = 'shared' and owner_workspace_id is null)
      or (scope = 'personal' and owner_workspace_id is not null)
    )
  )`,
  `create unique index source_shared_key_uq on source (key) where scope = 'shared'`,
  `create unique index source_personal_key_uq on source (owner_workspace_id, key) where scope = 'personal'`,
  `create table subscription (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id) on delete cascade,
    source_id uuid not null references source(id) on delete cascade,
    created_at timestamptz not null default now(),
    unique (workspace_id, source_id)
  )`,
  `create table item (
    id uuid primary key default gen_random_uuid(),
    source_id uuid not null references source(id) on delete cascade,
    source_platform text not null,
    source_item_id text not null,
    type text not null,
    url text,
    title text,
    content_text text,
    content_html text,
    actor jsonb,
    published_at timestamptz,
    fetched_at timestamptz,
    thread_root text,
    thread_parent text,
    engagement jsonb,
    provenance jsonb,
    raw jsonb,
    owner_workspace_id uuid references workspace(id) on delete cascade,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (source_id, source_item_id)
  )`,
  `create index item_published_at_idx on item (published_at desc)`,
  `create index item_thread_root_idx on item (thread_root) where thread_root is not null`,
  `create table listing (
    id uuid primary key default gen_random_uuid(),
    key text not null unique,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create table listing_entry (
    id uuid primary key default gen_random_uuid(),
    listing_id uuid not null references listing(id) on delete cascade,
    item_id uuid not null references item(id) on delete cascade,
    rank integer not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (listing_id, item_id)
  )`,
  `create index listing_entry_listing_idx on listing_entry (listing_id)`,
  `create table enrichment (
    id uuid primary key default gen_random_uuid(),
    item_id uuid not null references item(id) on delete cascade,
    kind text not null,
    input_hash text not null,
    prompt_version text not null,
    model text not null,
    status text not null check (status in ('pending', 'done', 'failed', 'unsupported')),
    output jsonb,
    error text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (item_id, kind, input_hash, prompt_version)
  )`,
  `create index enrichment_item_idx on enrichment (item_id)`,
  `create index enrichment_pending_idx on enrichment (status) where status = 'pending'`,
  `create table edition (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id) on delete cascade,
    kind text not null,
    period text not null,
    title text,
    html text,
    trace jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (workspace_id, kind, period)
  )`,
  `create table api_token (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app_user(id) on delete cascade,
    workspace_id uuid not null references workspace(id) on delete cascade,
    name text not null,
    scopes text[] not null,
    token_hash text not null unique,
    source_id uuid references source(id) on delete set null,
    last_used_at timestamptz,
    revoked_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    check (scopes <@ array['ingest', 'read', 'admin', 'feed']::text[])
  )`,
  `create table llm_usage (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid references workspace(id) on delete set null,
    feature text not null,
    model text not null,
    input_tokens integer not null default 0,
    output_tokens integer not null default 0,
    cost_usd numeric not null default 0,
    created_at timestamptz not null default now()
  )`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql.raw(
    'drop table if exists llm_usage, api_token, edition, enrichment, listing_entry, listing, item, subscription, source, membership, app_user, workspace cascade',
  ).execute(db);
}
