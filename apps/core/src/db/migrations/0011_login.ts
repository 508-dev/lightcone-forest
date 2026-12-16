import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table login_identity (
    user_id uuid primary key references app_user(id),
    email text not null,
    normalized_email text not null unique,
    password_hash text,
    password_changed_at timestamptz,
    disabled_at timestamptz,
    failed_attempts integer not null default 0,
    next_allowed_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`.execute(db);
  await sql`create table user_session (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references login_identity(user_id),
    workspace_id uuid not null references workspace(id),
    token_hash text not null unique,
    csrf_secret text not null,
    created_at timestamptz not null default now(),
    last_seen_at timestamptz not null default now(),
    idle_expires_at timestamptz not null default now() + interval '14 days',
    absolute_expires_at timestamptz not null default now() + interval '30 days',
    revoked_at timestamptz,
    flash jsonb
  )`.execute(db);
  await sql`create index user_session_user_idx on user_session(user_id)`.execute(db);
  await sql`create table setup_token (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references login_identity(user_id),
    token_hash text not null unique,
    purpose text not null check (purpose in ('setup', 'reset')),
    expires_at timestamptz not null default now() + interval '24 hours',
    used_at timestamptz,
    created_at timestamptz not null default now()
  )`.execute(db);
  for (const table of ['login_identity', 'user_session', 'setup_token']) {
    await sql.raw(`revoke all on ${table} from public, lf_app`).execute(db);
    await sql.raw(`grant select, insert, update on ${table} to lf_system`).execute(db);
    await sql.raw(`alter table ${table} enable row level security`).execute(db);
    await sql.raw(`alter table ${table} force row level security`).execute(db);
  }
}

export async function down(): Promise<void> {
  throw new Error('Account migration is forward-only');
}
