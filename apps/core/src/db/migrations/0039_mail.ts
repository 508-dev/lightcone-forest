import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Outbound email (#18).
 *
 * `mail_send` records delivery metadata only: the recipient address, kind, status, attempts,
 * timestamps and a sanitised error code. It never holds a subject, body, link or token. The
 * recipient is personal data, so only `lf_system` can read or write the table, account deletion
 * clears that account's rows, and housekeeping purges rows after 30 days.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table mail_send (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid references workspace(id) on delete cascade,
    user_id uuid references app_user(id) on delete cascade,
    token_id uuid references setup_token(id) on delete set null,
    token_nonce uuid not null default gen_random_uuid(),
    message_id uuid not null default gen_random_uuid(),
    recipient text not null check (length(recipient) between 3 and 320 and recipient = lower(recipient)),
    rate_key text generated always as (regexp_replace(recipient, '^([^@+]+)\\+[^@]*@', '\\1@')) stored,
    kind text not null check (kind ~ '^[a-z][a-z0-9_-]{0,39}$'),
    status text not null default 'queued' check (status in ('queued', 'sending', 'sent', 'failed', 'unknown')),
    attempts integer not null default 0 check (attempts >= 0),
    error_code text check (error_code is null or error_code ~ '^[a-z0-9-]{1,64}$'),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    sent_at timestamptz
  )`.execute(db);
  await sql`create index mail_send_created_idx on mail_send (created_at desc)`.execute(db);
  await sql`create index mail_send_rate_idx on mail_send (rate_key, kind, created_at desc)`.execute(db);
  await sql`create index mail_send_kind_rate_idx on mail_send (kind, created_at desc)`.execute(db);
  await sql`create index mail_send_user_idx on mail_send (user_id) where user_id is not null`.execute(db);
  await sql`create index mail_send_workspace_idx on mail_send (workspace_id) where workspace_id is not null`.execute(db);
  await sql`revoke all on mail_send from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on mail_send to lf_system`.execute(db);
  await sql`alter table mail_send enable row level security`.execute(db);
  await sql`alter table mail_send force row level security`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The mail migration is forward-only');
}
