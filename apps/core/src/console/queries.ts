/**
 * Every read query behind the operator console (#29) lives here, so a reviewer can check them in one
 * place. They return counts, dates, statuses, plan names and accounts' own email addresses only:
 * never editions, items, titles, URLs, votes, interests, mutes, newsletters, captures or social
 * handles. A test seeds marker strings into every content table and renders every console page and
 * CSV to prove none of it can leak through these queries.
 */
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { normalizeEmail } from '../passwords.ts';
import { workspaceUsage, type WorkspaceUsage } from '../quotas.ts';
import { billingEnabled } from '../billing/config.ts';
import { loadBillingSettings } from '../billing/settings.ts';
import { computeBillingSummary, loadWorkspaceBilling, type BillingRowForState, type WorkspaceBillingContext } from '../billing/state.ts';
import { activeLegalDocuments, isConsentActive, type LegalSettings } from '../legal/settings.ts';

export const ACCOUNT_SORTS = ['email', 'created', 'plan', 'last_edition', 'workspaces', 'suspended', 'last_sign_in'] as const;
export type AccountSort = typeof ACCOUNT_SORTS[number];

export interface AccountRow {
  id: string;
  email: string;
  created_at: Date;
  verified_at: Date | null;
  plan: string;
  /** Billing state in plain words when billing is on; null when billing is off. */
  billing_status: string | null;
  last_edition_at: Date | null;
  workspaces: number;
  suspended_at: Date | null;
  last_sign_in_at: Date | null;
}

interface RawAccountBilling {
  workspace_plan: string;
  workspace_created_at: Date;
  wb_customer_id: string | null;
  wb_subscription_id: string | null;
  wb_subscription_status: BillingRowForState['subscription_status'];
  wb_current_period_end: Date | null;
  wb_lapse_started_at: Date | null;
  wb_grace_ends_at: Date | null;
  wb_grace_notified_at: Date | null;
  wb_paused_at: Date | null;
  wb_deletion_warned_at: Date | null;
  wb_deletion_due_at: Date | null;
  wb_comped_at: Date | null;
  wb_trial_ends_at: Date | null;
}

function billingRowFromRaw(row: RawAccountBilling): BillingRowForState {
  return {
    customer_id: row.wb_customer_id,
    subscription_id: row.wb_subscription_id,
    subscription_status: row.wb_subscription_status,
    current_period_end: row.wb_current_period_end,
    lapse_started_at: row.wb_lapse_started_at,
    grace_ends_at: row.wb_grace_ends_at,
    grace_notified_at: row.wb_grace_notified_at,
    paused_at: row.wb_paused_at,
    deletion_warned_at: row.wb_deletion_warned_at,
    deletion_due_at: row.wb_deletion_due_at,
    comped_at: row.wb_comped_at,
    trial_ends_at: row.wb_trial_ends_at,
  };
}

const BILLING_SELECT = sql`
  w.created_at as workspace_created_at,
  wb.customer_id as wb_customer_id, wb.subscription_id as wb_subscription_id,
  wb.subscription_status as wb_subscription_status, wb.current_period_end as wb_current_period_end,
  wb.lapse_started_at as wb_lapse_started_at, wb.grace_ends_at as wb_grace_ends_at,
  wb.grace_notified_at as wb_grace_notified_at, wb.paused_at as wb_paused_at,
  wb.deletion_warned_at as wb_deletion_warned_at, wb.deletion_due_at as wb_deletion_due_at,
  wb.comped_at as wb_comped_at, wb.trial_ends_at as wb_trial_ends_at
`;

async function attachBillingStatus<T extends AccountRow & RawAccountBilling>(db: Kysely<Database>, rows: T[], now = new Date()): Promise<AccountRow[]> {
  const on = await billingEnabled(db);
  if (!on) return rows.map(row => ({
    id: row.id, email: row.email, created_at: row.created_at, verified_at: row.verified_at,
    plan: row.workspace_plan, billing_status: null, last_edition_at: row.last_edition_at,
    workspaces: row.workspaces, suspended_at: row.suspended_at, last_sign_in_at: row.last_sign_in_at,
  }));
  const settings = await loadBillingSettings(db);
  return rows.map(row => {
    const summary = computeBillingSummary(billingRowFromRaw(row), settings,
      { plan: row.workspace_plan, created_at: row.workspace_created_at }, now);
    return {
      id: row.id, email: row.email, created_at: row.created_at, verified_at: row.verified_at,
      plan: row.workspace_plan, billing_status: summary.word, last_edition_at: row.last_edition_at,
      workspaces: row.workspaces, suspended_at: row.suspended_at, last_sign_in_at: row.last_sign_in_at,
    };
  });
}

export interface AccountDetailRow extends AccountRow {
  workspace_id: string;
  is_admin: boolean;
}

export interface RunSummary {
  id: string;
  status: string;
  created_at: Date;
  steps: string[];
}

export interface ActionRow {
  id: string;
  created_at: Date;
  source: 'console' | 'cli';
  action: string;
  note: string | null;
  detail: unknown;
  actor_email: string | null;
  target_email: string | null;
}

export interface AccountListOptions {
  search?: string;
  sort?: AccountSort;
  dir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  now?: Date;
}

function cleanSearch(value: string | undefined): string | null {
  const text = value?.trim().toLowerCase() ?? '';
  return text ? text : null;
}

/** One row per account that has a sign-in identity (email). */
export async function listAccounts(
  db: Kysely<Database>,
  opts: AccountListOptions = {},
): Promise<{ rows: AccountRow[]; total: number }> {
  const search = cleanSearch(opts.search);
  const sort = opts.sort && (ACCOUNT_SORTS as readonly string[]).includes(opts.sort) ? opts.sort : 'email';
  const dir = opts.dir === 'desc' ? 'desc' : 'asc';
  const limit = Math.min(1000, Math.max(1, Math.floor(opts.limit ?? 25)));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const columns = {
    email: sql`l.normalized_email`,
    created: sql`l.created_at`,
    plan: sql`w.plan`,
    last_edition: sql`last_edition_at`,
    workspaces: sql`workspaces`,
    suspended: sql`(l.disabled_at is not null)`,
    last_sign_in: sql`last_sign_in_at`,
  } as const;
  const order = columns[sort as AccountSort];
  const direction = dir === 'desc' ? sql`desc` : sql`asc`;
  const rawRows = (await sql<AccountRow & RawAccountBilling>`
    select u.id, l.email, l.created_at, l.email_verified_at as verified_at, w.plan as workspace_plan,
      null::text as billing_status,
      (select max(e.created_at) from edition e where e.workspace_id = u.workspace_id) as last_edition_at,
      (select count(*)::int from membership m where m.user_id = u.id) as workspaces,
      l.disabled_at as suspended_at,
      (select max(s.created_at) from user_session s where s.user_id = u.id) as last_sign_in_at,
      ${BILLING_SELECT}
    from app_user u
    join login_identity l on l.user_id = u.id
    join workspace w on w.id = u.workspace_id
    left join workspace_billing wb on wb.workspace_id = w.id
    where not w.is_demo
      and (${search}::text is null or position(${search} in l.normalized_email) > 0)
    order by ${order} ${direction} nulls last, l.user_id asc
    limit ${limit} offset ${offset}
  `.execute(db)).rows;
  const rows = await attachBillingStatus(db, rawRows, opts.now);
  const total = Number((await sql<{ n: number }>`
    select count(*)::int as n
    from app_user u join login_identity l on l.user_id = u.id
    join workspace w on w.id = u.workspace_id
    where not w.is_demo
      and (${search}::text is null or position(${search} in l.normalized_email) > 0)
  `.execute(db)).rows[0]?.n ?? 0);
  return { rows, total };
}

/** Resolve an account by id or email, for the CLI. */
export async function findAccountId(db: Kysely<Database>, identifier: string): Promise<string | null> {
  const email = normalizeEmail(identifier);
  const row = (await sql<{ user_id: string }>`
    select l.user_id from login_identity l
    where l.normalized_email = ${email} or l.user_id::text = ${identifier}
    limit 1
  `.execute(db)).rows[0];
  return row?.user_id ?? null;
}

/** The account facts shown on its detail page; no workspace content. */
export async function getAccount(db: Kysely<Database>, userId: string, now = new Date()): Promise<AccountDetailRow | null> {
  const raw = (await sql<AccountDetailRow & RawAccountBilling>`
    select u.id, l.email, l.created_at, l.email_verified_at as verified_at, w.plan as workspace_plan,
      null::text as billing_status,
      (select max(e.created_at) from edition e where e.workspace_id = u.workspace_id) as last_edition_at,
      (select count(*)::int from membership m where m.user_id = u.id) as workspaces,
      l.disabled_at as suspended_at,
      (select max(s.created_at) from user_session s where s.user_id = u.id) as last_sign_in_at,
      u.workspace_id, u.is_admin,
      ${BILLING_SELECT}
    from app_user u
    join login_identity l on l.user_id = u.id
    join workspace w on w.id = u.workspace_id
    left join workspace_billing wb on wb.workspace_id = w.id
    where u.id::text = ${userId} and not w.is_demo
  `.execute(db)).rows[0];
  if (!raw) return null;
  const [mapped] = await attachBillingStatus(db, [raw], now);
  return mapped ? { ...mapped, workspace_id: raw.workspace_id, is_admin: raw.is_admin } as AccountDetailRow : null;
}

/** Recent pipeline runs for the account's home workspace: status, date and step names only. */
export async function recentRuns(db: Kysely<Database>, workspaceId: string, limit = 20): Promise<RunSummary[]> {
  return (await sql<RunSummary>`
    select r.id, r.status, r.created_at,
      coalesce(array_agg(s.name order by s.position)
        filter (where s.name in ('hn','feeds','social','newsletters','enrich','signals','build')), array[]::text[]) as steps
    from pipeline_run r
    left join pipeline_step s on s.run_id = r.id
    where r.workspace_id = ${workspaceId}
    group by r.id, r.status, r.created_at
    order by r.created_at desc, r.id desc
    limit ${Math.min(100, Math.max(1, limit))}
  `.execute(db)).rows;
}

export interface AccountView {
  account: AccountDetailRow;
  usage: WorkspaceUsage;
  runs: RunSummary[];
  /** Full billing state for the account's home workspace when billing is on. */
  billing: WorkspaceBillingContext | null;
}

/** Account detail plus the same usage numbers Settings -> Usage shows for the home workspace. */
export async function accountView(db: Kysely<Database>, userId: string, now = new Date()): Promise<AccountView | null> {
  const account = await getAccount(db, userId, now);
  if (!account) return null;
  const [usage, runs, billing] = await Promise.all([
    workspaceUsage(db, account.workspace_id, { now }),
    recentRuns(db, account.workspace_id),
    billingEnabled(db).then(on => on ? loadWorkspaceBilling(db, account.workspace_id, { now }) : null),
  ]);
  return { account, usage, runs, billing };
}

export interface QueueRow { task: string; waiting: number; oldest_at: Date | null }

/** Waiting graphile-worker jobs by task, and the oldest waiting job overall. */
export async function queueDepth(db: Kysely<Database>): Promise<{ rows: QueueRow[]; oldest: { task: string; at: Date } | null }> {
  const rows = (await sql<QueueRow>`
    select t.identifier as task, count(*)::int as waiting, min(j.run_at) as oldest_at
    from graphile_worker._private_jobs j
    join graphile_worker._private_tasks t on t.id = j.task_id
    where j.locked_at is null and j.attempts < j.max_attempts and j.run_at <= now()
    group by t.identifier
    order by waiting desc, t.identifier
  `.execute(db)).rows;
  let oldest: { task: string; at: Date } | null = null;
  for (const row of rows) {
    if (!row.oldest_at) continue;
    if (!oldest || row.oldest_at.getTime() < oldest.at.getTime()) oldest = { task: row.task, at: row.oldest_at };
  }
  return { rows, oldest };
}

/** Pipeline runs created in the last 24 hours, counted by status. */
export async function runsLast24h(db: Kysely<Database>): Promise<Array<{ status: string; count: number }>> {
  return (await sql<{ status: string; count: number }>`
    select status, count(*)::int as count
    from pipeline_run
    where created_at >= now() - interval '24 hours'
    group by status
    order by status
  `.execute(db)).rows;
}

/** Failing and paused RSS feed counts; counts only cover feeds that are currently subscribed to. */
export async function feedHealthCounts(db: Kysely<Database>): Promise<{ failing: number; paused: number }> {
  const row = (await sql<{ failing: number; paused: number }>`
    select
      count(*) filter (where coalesce(s.config->>'dead', 'false') = 'true'
        or (case when (s.config->>'consecutiveErrors') ~ '^[0-9]+$' then (s.config->>'consecutiveErrors')::int else 0 end) > 0)::int as failing,
      count(*) filter (where coalesce(s.config->>'deferredReason', '') <> '')::int as paused
    from source s
    where s.kind = 'rss'
      and exists (select 1 from subscription sub where sub.source_id = s.id and sub.ended_at is null)
  `.execute(db)).rows[0];
  return { failing: Number(row?.failing ?? 0), paused: Number(row?.paused ?? 0) };
}

/**
 * Hosts of active shared RSS sources only, with the number of distinct workspaces following a
 * source on each host. Personal feed URLs and hosts are never selected. The console names a host
 * only at the k-anonymity threshold (at least 3 workspaces) or when reached through Hacker News.
 */
export async function sharedFeedHosts(db: Kysely<Database>): Promise<Array<{ host: string; workspaces: number }>> {
  const rows = (await sql<{ host: string | null; workspaces: number }>`
    select host, count(distinct workspace_id)::int as workspaces
    from (
      select lower(split_part(
        regexp_replace(
          split_part(regexp_replace(s.config->>'url', '^[A-Za-z][A-Za-z0-9+.-]*://', ''), '/', 1),
          '^.*@', ''),
        ':', 1)) as host, sub.workspace_id
      from source s
      join subscription sub on sub.source_id = s.id and sub.ended_at is null
      where s.kind = 'rss' and s.scope = 'shared' and s.config->>'url' is not null
    ) hosts
    where host is not null and host <> ''
    group by host
    order by host
  `.execute(db)).rows;
  return rows.map(row => ({ host: row.host!, workspaces: Number(row.workspaces) }));
}

/** Model error codes recorded on enrichment rows in the last 24 hours (fixed codes only). */
export async function modelErrors24h(db: Kysely<Database>): Promise<Array<{ code: string; count: number }>> {
  return (await sql<{ code: string; count: number }>`
    select error as code, count(*)::int as count
    from enrichment
    where updated_at >= now() - interval '24 hours'
      and (error in ('model-error','model-timeout','model-invalid-json','model-not-set','model-no-vector','model-bad-vectors','model-truncated')
        or error ~ '^model-http-[1-5][0-9][0-9]$')
    group by error
    order by count desc, code asc
  `.execute(db)).rows;
}

/** The current database's on-disk size in bytes. */
export async function databaseSize(db: Kysely<Database>): Promise<number> {
  const row = (await sql<{ bytes: string }>`select pg_database_size(current_database())::text as bytes`.execute(db)).rows[0];
  return Number(row?.bytes ?? 0);
}

/** Failed billing cleanup jobs recorded in the last 24 hours (fixed task code, no secrets). */
export async function billingCleanupFailures(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const since = new Date(now.getTime() - 24 * 3600_000);
  return Number((await sql<{ n: number }>`select coalesce(sum(count), 0)::int as n from error_event
    where place = 'task:billing_cleanup' and created_at >= ${since} and created_at <= ${now}`.execute(db)).rows[0]?.n ?? 0);
}

export interface ErrorSummaryRow { code: string; count: number; last_at: Date }


/** Unexpected errors recorded in the last 24 hours, grouped by sanitised code. */
export async function errorSummary24h(db: Kysely<Database>, now: Date = new Date()): Promise<ErrorSummaryRow[]> {
  const since = new Date(now.getTime() - 24 * 3600_000);
  return (await sql<ErrorSummaryRow>`
    select code, sum(count)::int as count, max(last_seen_at) as last_at
    from error_event
    where created_at >= ${since} and created_at <= ${now}
    group by code
    order by count desc, code asc
  `.execute(db)).rows;
}

/** Waitlist entries for the operator console: email and dates only, never any other data. */
export interface WaitlistConsoleRow {
  id: string;
  email: string;
  created_at: Date;
  confirmed_at: Date | null;
  invited_at: Date | null;
}

export async function listWaitlistEntries(db: Kysely<Database>): Promise<WaitlistConsoleRow[]> {
  return (await sql<WaitlistConsoleRow>`
    select id, email, created_at, confirmed_at, invited_at from waitlist_entry
    order by created_at, id
  `.execute(db)).rows;
}

/** Hourly signup and global mail cap hits in the last 24 hours, with no addresses. */
export interface LimitHitRow { kind: string; count: number; last_at: Date }

export async function limitHits24h(db: Kysely<Database>, now: Date = new Date()): Promise<LimitHitRow[]> {
  const since = new Date(now.getTime() - 24 * 3600_000);
  return (await sql<LimitHitRow>`
    select kind, sum(count)::int as count, max(last_at) as last_at
    from limit_hit where last_at >= ${since}
    group by kind order by kind
  `.execute(db)).rows;
}

export interface AccountConsentRow { document: 'terms' | 'privacy'; version: string; accepted_at: Date }

/** Accepted versions and dates for one account, newest first. No content, IP or user agent exists. */
export async function accountConsentRecords(db: Kysely<Database>, userId: string): Promise<AccountConsentRow[]> {
  return (await sql<AccountConsentRow>`
    select document, version, accepted_at
    from consent_record where user_id = ${userId}
    order by accepted_at desc, document asc, version asc
  `.execute(db)).rows;
}

export interface ConsentCounts {
  configured: boolean;
  total: number;
  pending: number;
  documents: Array<{ document: 'terms' | 'privacy'; version: string }>;
}

/** How many active non-admin readers have not yet accepted every current legal version. */
export async function consentCounts(db: Kysely<Database>, settings: LegalSettings): Promise<ConsentCounts> {
  if (!isConsentActive(settings)) return { configured: false, total: 0, pending: 0, documents: [] };
  const documents = activeLegalDocuments(settings).map(document => ({ document: document.document, version: document.version }));
  const terms = settings.terms.version;
  const privacy = settings.privacy.version;
  const row = (await sql<{ total: number; pending: number }>`
    select count(*)::int as total,
      count(*) filter (where not (
        exists (select 1 from consent_record c where c.user_id = u.id and c.document = 'terms' and c.version = ${terms})
        and exists (select 1 from consent_record c where c.user_id = u.id and c.document = 'privacy' and c.version = ${privacy})
      ))::int as pending
    from app_user u
    join login_identity l on l.user_id = u.id
    join workspace w on w.id = u.workspace_id
    where l.disabled_at is null and not u.is_admin and not w.is_demo
  `.execute(db)).rows[0];
  return { configured: true, total: Number(row?.total ?? 0), pending: Number(row?.pending ?? 0), documents };
}

export interface DemoConsoleStatus {
  id: string;
  name: string;
  slug: string;
  latest_period: string | null;
  latest_edition_at: Date | null;
}

/** The marked demo workspace, shown separately from accounts and never counted as a reader. */
export async function demoConsoleStatus(db: Kysely<Database>): Promise<DemoConsoleStatus | null> {
  const row = (await sql<DemoConsoleStatus>`
    select w.id, w.name, w.slug,
      (select max(e.period) from edition e where e.workspace_id = w.id) as latest_period,
      (select max(e.updated_at) from edition e where e.workspace_id = w.id) as latest_edition_at
    from workspace w where w.is_demo order by w.created_at, w.id limit 1
  `.execute(db)).rows[0];
  return row ?? null;
}

/** Recent operator actions with actor and target emails when those accounts still exist. */
export async function actionLog(db: Kysely<Database>, opts: { limit?: number; offset?: number } = {}): Promise<ActionRow[]> {
  const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  return (await sql<ActionRow>`
    select a.id, a.created_at, a.source, a.action, a.note, a.detail,
      al.email as actor_email, tl.email as target_email
    from admin_action a
    left join app_user au on au.id = a.actor_user_id
    left join login_identity al on al.user_id = au.id
    left join app_user tu on tu.id = a.target_user_id
    left join login_identity tl on tl.user_id = tu.id
    order by a.created_at desc, a.id desc
    limit ${limit} offset ${offset}
  `.execute(db)).rows;
}
