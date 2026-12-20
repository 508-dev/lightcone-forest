import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Per-workspace quotas and plans (#26).
 *
 * `quota_plan` holds named sets of limits (unset means unlimited); every workspace has a plan name
 * (`default` unless assigned). `quota_exclusion` marks stored personal items that arrived over a
 * daily newsletter, capture or model-token limit so enrich and build leave them out for that day
 * and the edition's "What was left out" can name them. Feed additions record `added_at` so the
 * daily new-feed limit survives unsubscribe and resubscribe; manual pipeline runs record `origin`
 * so scheduled editions are not counted against the manual-build limit.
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
  await sql`create table quota_plan (
    name text primary key check (name ~ '^[a-z0-9][a-z0-9_-]{0,49}$'),
    limits jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`.execute(db);
  await sql`insert into quota_plan(name,limits) values ('default', ${JSON.stringify(DEFAULT_LIMITS)}::jsonb)`.execute(db);
  await sql`revoke all on quota_plan from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on quota_plan to lf_system`.execute(db);
  await sql`grant select on quota_plan to lf_app`.execute(db);
  await sql`alter table quota_plan enable row level security`.execute(db);
  await sql`alter table quota_plan force row level security`.execute(db);

  await sql`alter table workspace add column plan text not null default 'default'
    references quota_plan(name)`.execute(db);
  await sql`create policy quota_plan_select on quota_plan for select to lf_app
    using (exists (select 1 from workspace w
      where w.id = lf.current_workspace_id() and w.plan = quota_plan.name))`.execute(db);

  // Existing subscriptions are counted as added when they were created.
  await sql`alter table subscription add column added_at timestamptz`.execute(db);
  await sql`alter table subscription no force row level security`.execute(db);
  await sql`update subscription set added_at = created_at where added_at is null`.execute(db);
  await sql`alter table subscription force row level security`.execute(db);
  await sql`alter table subscription alter column added_at set default now(), alter column added_at set not null`.execute(db);
  await sql`create index subscription_added_idx on subscription (workspace_id, added_at)`.execute(db);

  // Runs created before quotas existed never counted against a manual daily limit. pipeline_run
  // has forced RLS, so lift it for the backfill exactly as for subscription above.
  await sql`alter table pipeline_run add column origin text
    check (origin in ('manual','schedule'))`.execute(db);
  await sql`alter table pipeline_run no force row level security`.execute(db);
  await sql`update pipeline_run set origin = 'schedule' where origin is null`.execute(db);
  await sql`alter table pipeline_run force row level security`.execute(db);
  await sql`alter table pipeline_run alter column origin set default 'manual', alter column origin set not null`.execute(db);

  await sql`alter table llm_usage add column estimated boolean not null default false`.execute(db);

  await sql`create table quota_exclusion (
    item_id uuid primary key references item(id) on delete cascade,
    workspace_id uuid not null references workspace(id) on delete cascade,
    day date not null,
    reason text not null check (reason in ('newsletters','captures','model_tokens')),
    created_at timestamptz not null default now()
  )`.execute(db);
  await sql`create index quota_exclusion_workspace_day_idx on quota_exclusion (workspace_id, day)`.execute(db);
  await sql`revoke all on quota_exclusion from public, lf_app`.execute(db);
  await sql`grant select, insert, update on quota_exclusion to lf_app`.execute(db);
  await sql`grant select, insert, update, delete on quota_exclusion to lf_system`.execute(db);
  await sql`alter table quota_exclusion enable row level security`.execute(db);
  await sql`alter table quota_exclusion force row level security`.execute(db);
  await sql`create policy quota_exclusion_select on quota_exclusion for select to lf_app
    using (workspace_id = lf.current_workspace_id())`.execute(db);
  await sql`create policy quota_exclusion_insert on quota_exclusion for insert to lf_app
    with check (workspace_id = lf.current_workspace_id())`.execute(db);
  // Re-marking the same item on a later day updates its hold inside the same workspace.
  await sql`create policy quota_exclusion_update on quota_exclusion for update to lf_app
    using (workspace_id = lf.current_workspace_id())
    with check (workspace_id = lf.current_workspace_id())`.execute(db);

  // Readers may learn whether quotas are on (only this feature flag; models and other flags stay private).
  await sql`grant select (key, value) on instance_setting to lf_app`.execute(db);
  await sql`create policy instance_setting_feature_select on instance_setting for select to lf_app
    using (key = 'feature.quotas')`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('Quotas migration is forward-only');
}
