import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table source_credential (
    id uuid primary key,
    workspace_id uuid not null references workspace(id),
    user_id uuid not null references app_user(id),
    network text not null check (network in ('bluesky','mastodon')),
    account_id text not null,
    handle text not null,
    server text not null,
    secret text,
    session_tokens text,
    created_at timestamptz not null default now(),
    last_used_at timestamptz,
    last_error text,
    disconnected_at timestamptz,
    unique(id,workspace_id)
  )`.execute(db);
  await sql`revoke all on source_credential from public,lf_app`.execute(db);
  await sql`grant select,insert,update on source_credential to lf_system`.execute(db);
  await sql`alter table source_credential enable row level security`.execute(db);
  await sql`alter table source_credential force row level security`.execute(db);
}
export async function down(): Promise<void> { throw new Error('Credentials migration is forward-only'); }
