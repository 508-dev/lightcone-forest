import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Billing with Stripe (#34).
 *
 * `workspace_billing` holds one row per workspace that has a Stripe customer or subscription, a
 * comp, or a trial: the Stripe customer and subscription ids, subscription status, current period
 * end, cancel-at-period-end, subscription created/ended times, sync/applied sequence and
 * customer-creation counters, the lapse dates and a trial/comp date.
 * No names, postal addresses or card data are stored; nothing comes from the database for Stripe
 * credentials (those live only in the environment). The row goes with its workspace.
 *
 * `stripe_event` records each processed webhook event id so a replay is a no-op. Only the event id
 * and received time are kept, for 30 days, and only `lf_system` can read or write it.
 *
 * A hosted paid plan (`hosted`, same initial limits as `default`) is created so an active
 * subscription can map a workspace to it. Operators can edit or replace it and point the
 * `billing.paid_plan` setting elsewhere.
 */
const DEFAULT_LIMITS = {
  active_feeds: 200,
  new_feeds_per_day: 50,
  social_accounts: 5,
  newsletters_per_day: 50,
  captures_per_day: 100,
  model_tokens_per_day: 200000,
  manual_builds_per_day: 3,
};

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table workspace_billing (
    workspace_id uuid primary key references workspace(id) on delete cascade,
    customer_id text check (customer_id is null or length(customer_id) <= 255),
    subscription_id text check (subscription_id is null or length(subscription_id) <= 255),
    subscription_status text check (subscription_status is null or subscription_status in
      ('active','trialing','past_due','unpaid','canceled','incomplete','incomplete_expired','paused')),
    current_period_end timestamptz,
    cancel_at_period_end boolean not null default false,
    subscription_created_at timestamptz,
    subscription_ended_at timestamptz,
    sync_seq integer not null default 0,
    applied_seq integer not null default 0,
    customer_creation_seq integer not null default 0,
    lapse_started_at timestamptz,
    grace_ends_at timestamptz,
    grace_notified_at timestamptz,
    paused_at timestamptz,
    deletion_warned_at timestamptz,
    deletion_due_at timestamptz,
    comped_at timestamptz,
    trial_ends_at timestamptz,
    updated_at timestamptz not null default now()
  )`.execute(db);
  await sql`create unique index workspace_billing_customer_uq on workspace_billing (customer_id)
    where customer_id is not null`.execute(db);
  await sql`create unique index workspace_billing_subscription_uq on workspace_billing (subscription_id)
    where subscription_id is not null`.execute(db);
  await sql`create index workspace_billing_lapse_idx on workspace_billing (lapse_started_at)
    where lapse_started_at is not null`.execute(db);
  await sql`revoke all on workspace_billing from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on workspace_billing to lf_system`.execute(db);
  await sql`alter table workspace_billing enable row level security`.execute(db);
  await sql`alter table workspace_billing force row level security`.execute(db);

  await sql`create table stripe_event (
    id text primary key check (length(id) between 1 and 255),
    received_at timestamptz not null default now()
  )`.execute(db);
  await sql`create index stripe_event_received_idx on stripe_event (received_at)`.execute(db);
  await sql`revoke all on stripe_event from public, lf_app`.execute(db);
  await sql`grant select, insert, delete on stripe_event to lf_system`.execute(db);
  await sql`alter table stripe_event enable row level security`.execute(db);
  await sql`alter table stripe_event force row level security`.execute(db);

  // quota_plan has forced RLS from 0034; lift it inside this migration's transaction for the insert.
  await sql`alter table quota_plan no force row level security`.execute(db);
  await sql`insert into quota_plan(name, limits) values ('hosted', ${JSON.stringify(DEFAULT_LIMITS)}::jsonb)
    on conflict (name) do nothing`.execute(db);
  await sql`alter table quota_plan force row level security`.execute(db);

  await sql`alter table admin_action drop constraint if exists admin_action_action_check`.execute(db);
  await sql`alter table admin_action add constraint admin_action_action_check
    check (action in ('suspend','unsuspend','plan_assign','export','waitlist_invite','waitlist_remove','billing_comp','billing_uncomp'))`.execute(db);

  await sql`alter table edition_schedule drop constraint if exists edition_schedule_last_outcome_check`.execute(db);
  await sql`alter table edition_schedule add constraint edition_schedule_last_outcome_check
    check (last_outcome in ('queued','missed','already-running','no-account','suspended','billing-paused'))`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The billing migration is forward-only');
}
