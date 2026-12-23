import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Self-serve signup, email verification and password reset (#19).
 *
 * - `login_identity.email_verified_at` marks a verified address. Existing accounts and accounts
 *   made by the CLI count as verified, so the migration backfills them; self-serve accounts start
 *   unverified. `self_registered` is true only for self-serve accounts and feeds the global hourly
 *   signup cap. The per-account verification cooldown is `last_verification_mail_at`.
 * - `waitlist_entry` holds one row per waitlist address: the email, a hash of the removal token's
 *   derived value (its nonce stays so later mails can carry the same removal link), and the join,
 *   confirmation and invitation dates. Unconfirmed rows are deleted after 7 days, confirmed rows
 *   after 12 months or when the invitation is used or the entry is removed.
 * - `setup_token` becomes the one-time link table for user and waitlist tokens: verification (24 hours),
 *   password reset (1 hour), waitlist confirmation and invitation (7 days), and the existing setup/reset
 *   links. A token belongs to exactly one user or waitlist entry.
 * - `admin_action` records waitlist invitation and removal actions too.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table login_identity add column email_verified_at timestamptz`.execute(db);
  await sql`alter table login_identity add column self_registered boolean not null default false`.execute(db);
  await sql`alter table login_identity add column last_verification_mail_at timestamptz`.execute(db);
  await sql`create index login_identity_signup_rate_idx on login_identity (created_at desc) where self_registered`.execute(db);
  // Existing accounts (CLI, first run, invited readers) count as verified.
  await sql`alter table login_identity no force row level security`.execute(db);
  await sql`update login_identity set email_verified_at = created_at where email_verified_at is null`.execute(db);
  await sql`alter table login_identity force row level security`.execute(db);

  await sql`create table waitlist_entry (
    id uuid primary key default gen_random_uuid(),
    email text not null unique check (length(email) between 3 and 320 and email = lower(email)),
    removal_nonce uuid not null default gen_random_uuid(),
    removal_token_hash text not null unique check (removal_token_hash ~ '^[0-9a-f]{64}$'),
    confirmed_at timestamptz,
    invited_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`.execute(db);
  await sql`create index waitlist_entry_created_idx on waitlist_entry (created_at, id)`.execute(db);
  await sql`create index waitlist_entry_confirmed_idx on waitlist_entry (confirmed_at) where confirmed_at is not null`.execute(db);
  await sql`revoke all on waitlist_entry from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on waitlist_entry to lf_system`.execute(db);
  await sql`alter table waitlist_entry enable row level security`.execute(db);
  await sql`alter table waitlist_entry force row level security`.execute(db);

  await sql`alter table setup_token drop constraint if exists setup_token_purpose_check`.execute(db);
  await sql`alter table setup_token add constraint setup_token_purpose_check
    check (purpose in ('setup','reset','verify','password_reset','waitlist_confirm','waitlist_invite'))`.execute(db);
  await sql`alter table setup_token alter column user_id drop not null`.execute(db);
  await sql`alter table setup_token add column waitlist_entry_id uuid references waitlist_entry(id) on delete cascade`.execute(db);
  await sql`alter table setup_token add constraint setup_token_subject_check
    check ((user_id is not null) <> (waitlist_entry_id is not null))`.execute(db);
  await sql`create index setup_token_waitlist_idx on setup_token (waitlist_entry_id) where waitlist_entry_id is not null`.execute(db);

  await sql`alter table admin_action drop constraint if exists admin_action_action_check`.execute(db);
  await sql`alter table admin_action add constraint admin_action_action_check
    check (action in ('suspend','unsuspend','plan_assign','export','waitlist_invite','waitlist_remove'))`.execute(db);

  // Hourly cap-hit counters shown on the operator console (no addresses or reader data).
  await sql`create table limit_hit (
    kind text not null check (kind ~ '^[a-z0-9:-]{1,64}$'),
    hour timestamptz not null default date_trunc('hour', now()),
    count integer not null default 1 check (count > 0),
    last_at timestamptz not null default now(),
    primary key (kind, hour)
  )`.execute(db);
  await sql`create index limit_hit_last_idx on limit_hit (last_at desc)`.execute(db);
  await sql`revoke all on limit_hit from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on limit_hit to lf_system`.execute(db);
  await sql`alter table limit_hit enable row level security`.execute(db);
  await sql`alter table limit_hit force row level security`.execute(db);

  // Short-lived public request rows: the job payload holds only the request id.
  await sql`create table signup_request (
    id uuid primary key default gen_random_uuid(),
    kind text not null check (kind in ('password-reset','verify-resend','waitlist-join')),
    email text not null check (length(email) between 3 and 320 and email = lower(email)),
    created_at timestamptz not null default now()
  )`.execute(db);
  await sql`create index signup_request_created_idx on signup_request (created_at)`.execute(db);
  await sql`revoke all on signup_request from public, lf_app`.execute(db);
  await sql`grant select, insert, delete on signup_request to lf_system`.execute(db);
  await sql`alter table signup_request enable row level security`.execute(db);
  await sql`alter table signup_request force row level security`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The signup migration is forward-only');
}
