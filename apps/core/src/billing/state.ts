import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceBilling } from '../db/types.ts';
import {
  freeBetaEnd, loadBillingSettings, type BillingSettings,
} from './settings.ts';
import type { StripeSubscription } from './stripe.ts';
import { isDemoWorkspace } from '../instance/demo.ts';

export const DAY_MS = 24 * 3600_000;
export const BILLING_STARTED_KEY = 'billing.started_at';

export type BillingState =
  | 'active' | 'comped' | 'free_beta' | 'trial'
  | 'grace' | 'paused' | 'deletion_warning' | 'deletion_due' | 'not_subscribed';

export type BillingBadge = 'done' | 'run' | 'warn' | 'fail' | 'wait' | 'skip';

export interface BillingDates {
  rawLapseStart: Date | null;
  lapseStartedAt: Date | null;
  graceEndsAt: Date | null;
  pausedAt: Date | null;
  deletionWarnedAt: Date | null;
  deletionDueAt: Date | null;
  warningDueAt: Date | null;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  freeUntil: string | null;
  freeUntilEnd: Date | null;
}

export interface BillingSummary extends BillingDates {
  state: BillingState;
  word: string;
  badge: BillingBadge;
  plan: string;
  comped: boolean;
  customerId: string | null;
  subscriptionId: string | null;
  subscriptionStatus: WorkspaceBilling['subscription_status'];
  isEntitled: boolean;
  canRun: boolean;
  hasStripeCustomer: boolean;
  hasStripeSubscription: boolean;
}

export interface BillingRowForState {
  workspace_id?: string;
  customer_id: string | null;
  subscription_id: string | null;
  subscription_status: WorkspaceBilling['subscription_status'];
  current_period_end: Date | null;
  cancel_at_period_end?: boolean;
  subscription_created_at?: Date | null;
  subscription_ended_at?: Date | null;
  lapse_started_at: Date | null;
  grace_ends_at: Date | null;
  grace_notified_at: Date | null;
  paused_at: Date | null;
  deletion_warned_at: Date | null;
  deletion_due_at: Date | null;
  comped_at: Date | null;
  trial_ends_at: Date | null;
}

export function addDaysFrom(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

function subscriptionActive(row: BillingRowForState | null): boolean {
  return row?.subscription_status === 'active' || row?.subscription_status === 'trialing';
}

/** One per-workspace advisory lock key for all billing state changes. */
export async function lockBillingWorkspace(db: Kysely<Database>, workspaceId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`billing:workspace:${workspaceId}`}, 0))`.execute(db);
}

/**
 * Work out which billing state a workspace is in from its stored row, the operator settings,
 * when the workspace was created and the current time. This is pure: the caller persists lapse
 * dates elsewhere. A late maintenance run still sees the dates that should have applied.
 */
export function computeBillingSummary(
  row: BillingRowForState | null,
  settings: BillingSettings,
  workspace: { plan: string; created_at: Date },
  now: Date,
): BillingSummary {
  const freeUntilEnd = freeBetaEnd(settings.freeUntil);
  const trialEndsAt = row?.trial_ends_at ?? null;
  const currentPeriodEnd = row?.current_period_end ?? null;
  const cancelAtPeriodEnd = row?.cancel_at_period_end === true;
  const comped = Boolean(row?.comped_at);
  let rawLapseStart: Date | null = row?.lapse_started_at ?? null;
  if (!rawLapseStart && !comped && !subscriptionActive(row)) {
    if (trialEndsAt && now.getTime() >= trialEndsAt.getTime()) rawLapseStart = trialEndsAt;
    else if (freeUntilEnd && now.getTime() >= freeUntilEnd.getTime() && workspace.created_at.getTime() < freeUntilEnd.getTime()) {
      rawLapseStart = freeUntilEnd;
    }
  }

  let state: BillingState;
  if (comped) state = 'comped';
  else if (subscriptionActive(row)) state = 'active';
  else if (freeUntilEnd && now.getTime() < freeUntilEnd.getTime()) state = 'free_beta';
  else if (trialEndsAt && now.getTime() < trialEndsAt.getTime()) state = 'trial';
  else if (rawLapseStart) {
    const graceEnds = row?.grace_ends_at ?? addDaysFrom(rawLapseStart, settings.graceDays);
    // Stored step markers are authoritative once maintenance has advanced the state; the dates
    // also decide what is due if maintenance has not run yet.
    const paused = row?.paused_at ?? (now.getTime() >= graceEnds.getTime() ? graceEnds : null);
    const deletionDue = row?.deletion_due_at ?? (paused ? addDaysFrom(paused, settings.pausedDays) : null);
    const warningDue = paused && deletionDue
      ? new Date(Math.max(paused.getTime(), deletionDue.getTime() - settings.deletionWarningDays * DAY_MS))
      : null;
    if (!paused) state = 'grace';
    else if (row?.deletion_warned_at) {
      state = deletionDue && now.getTime() >= deletionDue.getTime() ? 'deletion_due' : 'deletion_warning';
    } else if (warningDue && now.getTime() >= warningDue.getTime()) state = 'deletion_warning';
    else if (now.getTime() < graceEnds.getTime() && !row?.paused_at) state = 'grace';
    else state = 'paused';
  } else state = 'not_subscribed';

  const lapseStartedAt = rawLapseStart;
  const graceEndsAt = lapseStartedAt ? (row?.grace_ends_at ?? addDaysFrom(lapseStartedAt, settings.graceDays)) : null;
  const pausedAt = lapseStartedAt
    ? (row?.paused_at ?? (graceEndsAt && now.getTime() >= graceEndsAt.getTime() ? graceEndsAt : null))
    : null;
  const deletionDueAt = pausedAt ? (row?.deletion_due_at ?? addDaysFrom(pausedAt, settings.pausedDays)) : null;
  const warningDueAt = pausedAt && deletionDueAt
    ? new Date(Math.max(pausedAt.getTime(), deletionDueAt.getTime() - settings.deletionWarningDays * DAY_MS))
    : null;

  const word = billingWord(state, row);
  const badge = billingBadge(state);
  const isEntitled = state === 'active' || state === 'comped' || state === 'free_beta' || state === 'trial' || state === 'grace';
  const canRun = state !== 'paused' && state !== 'deletion_warning' && state !== 'deletion_due' && state !== 'not_subscribed';
  return {
    state, word, badge, plan: workspace.plan, comped,
    customerId: row?.customer_id ?? null,
    subscriptionId: row?.subscription_id ?? null,
    subscriptionStatus: row?.subscription_status ?? null,
    isEntitled, canRun,
    hasStripeCustomer: Boolean(row?.customer_id),
    hasStripeSubscription: Boolean(row?.subscription_id),
    rawLapseStart, lapseStartedAt, graceEndsAt, pausedAt,
    deletionWarnedAt: row?.deletion_warned_at ?? null,
    deletionDueAt, warningDueAt, trialEndsAt, currentPeriodEnd, cancelAtPeriodEnd,
    freeUntil: settings.freeUntil, freeUntilEnd,
  };
}

export function billingWord(state: BillingState, row?: BillingRowForState | null): string {
  switch (state) {
    case 'active': return row?.subscription_status === 'trialing' ? 'Trialing' : 'Active';
    case 'comped': return 'Comped';
    case 'free_beta': return 'Free beta';
    case 'trial': return 'Trial';
    case 'grace': return 'Grace period';
    case 'paused': return 'Paused';
    case 'deletion_warning': return 'Deletion warning';
    case 'deletion_due': return 'Deletion due';
    case 'not_subscribed': return 'Not subscribed';
  }
}

export function billingBadge(state: BillingState): BillingBadge {
  switch (state) {
    case 'active': case 'comped': return 'done';
    case 'free_beta': case 'trial': return 'run';
    case 'grace': return 'warn';
    case 'paused': return 'warn';
    case 'deletion_warning': case 'deletion_due': return 'fail';
    case 'not_subscribed': return 'wait';
  }
}

export async function getWorkspaceBillingRow(db: Kysely<Database>, workspaceId: string): Promise<WorkspaceBilling | null> {
  return (await sql<WorkspaceBilling>`select * from workspace_billing where workspace_id = ${workspaceId}`.execute(db)).rows[0] ?? null;
}

export interface WorkspaceBillingContext {
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  plan: string;
  createdAt: Date;
  row: WorkspaceBilling | null;
  settings: BillingSettings;
  summary: BillingSummary;
}

export async function loadWorkspaceBilling(
  db: Kysely<Database>, workspaceId: string, opts: { now?: Date; settings?: BillingSettings } = {},
): Promise<WorkspaceBillingContext | null> {
  let workspace = (await sql<{ id: string; name: string; slug: string; plan: string; created_at: Date; is_demo: boolean }>`
    select id, name, slug, plan, created_at, is_demo from workspace where id = ${workspaceId}
  `.execute(db)).rows[0];
  if (!workspace) return null;
  const settings = opts.settings ?? await loadBillingSettings(db);
  const now = opts.now ?? new Date();
  let row = await getWorkspaceBillingRow(db, workspaceId);
  if (!row && !workspace.is_demo) {
    // A workspace created while billing was off (or before any hook saw it) still gets the
    // no-billing-state fallback as soon as billing is found enabled again. New workspaces created
    // while billing is on have a marker row, so they stay not_subscribed unless given a trial.
    const { billingEnabled } = await import('./config.ts');
    if (await billingEnabled(db)) {
      const changed = await withBillingTransaction(db, trx => ensureWorkspaceFallbackInTrx(trx, workspaceId, now));
      if (changed) {
        const refreshed = (await sql<{ id: string; name: string; slug: string; plan: string; created_at: Date; is_demo: boolean }>`
          select id, name, slug, plan, created_at, is_demo from workspace where id = ${workspaceId}
        `.execute(db)).rows[0];
        if (refreshed) workspace = refreshed;
        row = await getWorkspaceBillingRow(db, workspaceId);
      }
    }
  }
  const summary = computeBillingSummary(row, settings, { plan: workspace.plan, created_at: workspace.created_at }, now);
  return {
    workspaceId,
    workspaceName: workspace.name,
    workspaceSlug: workspace.slug,
    plan: workspace.plan,
    createdAt: workspace.created_at,
    row,
    settings,
    summary: workspace.is_demo
      ? { ...summary, state: 'comped', word: 'Demo', badge: 'done', comped: false, isEntitled: true, canRun: true,
          rawLapseStart: null, lapseStartedAt: null, graceEndsAt: null, pausedAt: null,
          deletionWarnedAt: null, deletionDueAt: null, warningDueAt: null }
      : summary,
  };
}

export interface BillingRunBlock { blocked: boolean; state: BillingState; message: string | null }

/** What stops a run starting: paused workspaces and workspaces with no subscription/trial/beta. */
export function billingRunBlock(summary: BillingSummary): BillingRunBlock {
  if (summary.canRun) return { blocked: false, state: summary.state, message: null };
  if (summary.state === 'not_subscribed') {
    return { blocked: true, state: summary.state, message: 'This workspace has no active subscription. Subscribe in Billing to make new editions.' };
  }
  if (summary.state === 'paused') {
    return { blocked: true, state: summary.state, message: 'This workspace is paused because its subscription payment lapsed. Update payment in Billing to make new editions. You can still read old editions and export your data.' };
  }
  return { blocked: true, state: summary.state, message: 'This workspace is scheduled for deletion because its subscription payment lapsed. Update payment in Billing to make new editions, or export your data now.' };
}

export class BillingRunError extends Error {
  readonly state: BillingState;
  constructor(state: BillingState, message: string) {
    super(message);
    this.name = 'BillingRunError';
    this.state = state;
  }
}

/** Checked by requestRun and the scheduler before a run starts. Does not call Stripe. */
export async function billingRunCheck(
  db: Kysely<Database>, workspaceId: string, now: Date = new Date(),
): Promise<BillingRunBlock> {
  const { billingEnabled } = await import('./config.ts');
  if (!await billingEnabled(db)) return { blocked: false, state: 'active', message: null };
  if (await isDemoWorkspace(db, workspaceId)) return { blocked: false, state: 'active', message: null };
  await ensureBillingStarted(db, now, process.env);
  const view = await loadWorkspaceBilling(db, workspaceId, { now });
  if (!view) return { blocked: false, state: 'active', message: null };
  return billingRunBlock(view.summary);
}

function inTransaction(db: Kysely<Database>): boolean {
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

async function withBillingTransaction<T>(db: Kysely<Database>, fn: (trx: Kysely<Database>) => Promise<T>): Promise<T> {
  return inTransaction(db) ? fn(db) : db.transaction().execute(fn);
}

async function logAutomaticAdminComp(trx: Kysely<Database>, workspaceId: string, adminUserId: string): Promise<void> {
  await sql`insert into admin_action (actor_user_id, target_user_id, source, action, note, detail)
    values (null, ${adminUserId}, 'cli', 'billing_comp', 'automatic: instance admin',
      ${JSON.stringify({ workspaceId, automatic: true })}::jsonb)`.execute(trx);
}

/** Fallback for a workspace with no billing row; the caller holds the workspace billing lock. */
async function applyNoRowFallbackLocked(
  trx: Kysely<Database>, workspace: { id: string; plan: string }, settings: BillingSettings, now: Date,
): Promise<boolean> {
  if (await isDemoWorkspace(trx, workspace.id)) return false;
  const existing = await getWorkspaceBillingRow(trx, workspace.id);
  if (existing) return false;
  const admin = (await sql<{ id: string }>`
    select id from app_user where workspace_id = ${workspace.id} and is_admin order by created_at, id limit 1
  `.execute(trx)).rows[0];
  const planExists = (await sql`select 1 from quota_plan where name = ${settings.paidPlan}`.execute(trx)).rows.length > 0;
  if (admin) {
    await sql`insert into workspace_billing(workspace_id, comped_at) values (${workspace.id}, ${now})
      on conflict (workspace_id) do nothing`.execute(trx);
    if (planExists && workspace.plan === 'default') {
      await sql`update workspace set plan = ${settings.paidPlan}, updated_at = now() where id = ${workspace.id}`.execute(trx);
    }
    await logAutomaticAdminComp(trx, workspace.id, admin.id);
    return true;
  }
  const freeEnd = freeBetaEnd(settings.freeUntil);
  const freeActive = Boolean(freeEnd && now.getTime() < freeEnd.getTime());
  if (freeActive) {
    await sql`insert into workspace_billing(workspace_id) values (${workspace.id}) on conflict (workspace_id) do nothing`.execute(trx);
    if (planExists && workspace.plan === 'default') {
      await sql`update workspace set plan = ${settings.paidPlan}, updated_at = now() where id = ${workspace.id}`.execute(trx);
    }
  } else if (settings.trialDays > 0) {
    const trialEnd = addDaysFrom(now, settings.trialDays);
    await sql`insert into workspace_billing(workspace_id, trial_ends_at) values (${workspace.id}, ${trialEnd})
      on conflict (workspace_id) do nothing`.execute(trx);
    if (planExists && workspace.plan === 'default') {
      await sql`update workspace set plan = ${settings.paidPlan}, updated_at = now() where id = ${workspace.id}`.execute(trx);
    }
  } else {
    // Never block a workspace with no billing state at once: start grace from this moment. The
    // next maintenance run sends the free-period-ended grace notice.
    await sql`insert into workspace_billing(workspace_id, lapse_started_at, grace_ends_at)
      values (${workspace.id}, ${now}, ${addDaysFrom(now, settings.graceDays)})
      on conflict (workspace_id) do nothing`.execute(trx);
    if (planExists) {
      await sql`update workspace set plan = 'default', updated_at = now()
        where id = ${workspace.id} and plan = ${settings.paidPlan}`.execute(trx);
    }
  }
  return true;
}

async function ensureWorkspaceFallbackInTrx(trx: Kysely<Database>, workspaceId: string, now: Date): Promise<boolean> {
  await lockBillingWorkspace(trx, workspaceId);
  const workspace = (await sql<{ id: string; plan: string }>`
    select id, plan from workspace where id = ${workspaceId}
  `.execute(trx)).rows[0];
  if (!workspace) return false;
  const settings = await loadBillingSettings(trx);
  return applyNoRowFallbackLocked(trx, workspace, settings, now);
}

async function ensureBillingStartedInTrx(
  trx: Kysely<Database>, now: Date, env: NodeJS.ProcessEnv, excludeWorkspaceId?: string,
): Promise<boolean> {
  await sql`select pg_advisory_xact_lock(5151, 15)`.execute(trx);
  const existing = (await sql<{ value: unknown }>`select value from instance_setting where key = ${BILLING_STARTED_KEY}`.execute(trx)).rows[0]?.value;
  let newlyStarted = false;
  if (!(typeof existing === 'string' && existing.length > 0)) {
    await sql`insert into instance_setting(key, value) values (${BILLING_STARTED_KEY}, ${JSON.stringify(now.toISOString())}::jsonb)
      on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(trx);
    newlyStarted = true;
  }
  const settings = await loadBillingSettings(trx);
  const workspaces = (await sql<{ id: string; plan: string }>`
    select id, plan from workspace where not is_demo order by created_at, id
  `.execute(trx)).rows;
  for (const workspace of workspaces) {
    if (excludeWorkspaceId && workspace.id === excludeWorkspaceId) continue;
    const row = await getWorkspaceBillingRow(trx, workspace.id);
    if (row) continue;
    await lockBillingWorkspace(trx, workspace.id);
    await applyNoRowFallbackLocked(trx, workspace, settings, now);
  }
  return newlyStarted;
}

/**
 * Record the moment billing is first enabled and give workspaces with no billing state a starting
 * entitlement (admin workspaces comped, trial/free beta when configured, otherwise grace).
 * Normally this returns immediately once `billing.started_at` is set, so run checks and other hot
 * paths do not take the instance-wide lock or sweep workspaces. `sweep: true` is for the hourly
 * maintenance job, which catches any workspace left without billing state after the first start;
 * `loadWorkspaceBilling` also has a per-workspace fallback. Idempotent: rows with state are left
 * alone.
 */
export async function ensureBillingStarted(
  db: Kysely<Database>, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env,
  options: { excludeWorkspaceId?: string; sweep?: boolean } = {},
): Promise<boolean> {
  const { billingEnabled } = await import('./config.ts');
  if (!await billingEnabled(db, env)) return false;
  if (!options.sweep) {
    const existing = (await sql<{ value: unknown }>`select value from instance_setting where key = ${BILLING_STARTED_KEY}`.execute(db)).rows[0]?.value;
    if (typeof existing === 'string' && existing.length > 0) return false;
  }
  return withBillingTransaction(db, trx => ensureBillingStartedInTrx(trx, now, env, options.excludeWorkspaceId));
}

/** New workspaces get a trial when the operator enabled trial days; free-beta workspaces get the paid plan. */
export async function initializeBilling(db: Kysely<Database>, workspaceId: string, now: Date = new Date()): Promise<void> {
  if (await isDemoWorkspace(db, workspaceId)) return;
  const { billingEnabled } = await import('./config.ts');
  if (!await billingEnabled(db, process.env)) return;
  await ensureBillingStarted(db, now, process.env, { excludeWorkspaceId: workspaceId });
  const settings = await loadBillingSettings(db);
  const workspace = (await sql<{ plan: string; created_at: Date }>`
    select plan, created_at from workspace where id = ${workspaceId}
  `.execute(db)).rows[0];
  if (!workspace) return;
  const existing = await getWorkspaceBillingRow(db, workspaceId);
  const admin = (await sql<{ id: string }>`
    select id from app_user where workspace_id = ${workspaceId} and is_admin order by created_at, id limit 1
  `.execute(db)).rows[0];
  if (admin) {
    if (!existing?.comped_at) {
      await sql`insert into workspace_billing(workspace_id, comped_at) values (${workspaceId}, ${now})
        on conflict (workspace_id) do update set comped_at = coalesce(workspace_billing.comped_at, excluded.comped_at), updated_at = now()`.execute(db);
      await logAutomaticAdminComp(db, workspaceId, admin.id);
    }
    const planExists = (await sql`select 1 from quota_plan where name = ${settings.paidPlan}`.execute(db)).rows.length > 0;
    if (planExists) await sql`update workspace set plan = ${settings.paidPlan}, updated_at = now() where id = ${workspaceId}`.execute(db);
    return;
  }
  const freeEnd = freeBetaEnd(settings.freeUntil);
  const freeActive = Boolean(freeEnd && now.getTime() < freeEnd.getTime());
  const trialEnd = settings.trialDays > 0 ? addDaysFrom(workspace.created_at, settings.trialDays) : null;
  if (trialEnd) {
    await sql`insert into workspace_billing(workspace_id, trial_ends_at)
      values (${workspaceId}, ${trialEnd})
      on conflict (workspace_id) do update set trial_ends_at = coalesce(workspace_billing.trial_ends_at, excluded.trial_ends_at),
        updated_at = now()`.execute(db);
  } else if (!existing) {
    // Marker row: this workspace was created while billing was on, so it stays not_subscribed
    // unless a trial/free beta applies; it must not be treated as a pre-billing workspace later.
    await sql`insert into workspace_billing(workspace_id) values (${workspaceId})
      on conflict (workspace_id) do nothing`.execute(db);
  }
  const trialActive = Boolean(existing?.trial_ends_at ? existing.trial_ends_at.getTime() > now.getTime() : trialEnd && trialEnd.getTime() > now.getTime());
  if ((freeActive || trialActive) && workspace.plan === 'default') {
    const planExists = (await sql`select 1 from quota_plan where name = ${settings.paidPlan}`.execute(db)).rows.length > 0;
    if (planExists) await sql`update workspace set plan = ${settings.paidPlan}, updated_at = now() where id = ${workspaceId}`.execute(db);
  }
}

export interface StripeSubscriptionInput {
  status: WorkspaceBilling['subscription_status'];
  current_period_end: Date | null;
  customer_id: string | null;
  subscription_id: string;
  created_at: Date | null;
  ended_at: Date | null;
  cancel_at_period_end: boolean;
}

const STRIPE_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused']);

function unixDate(value: unknown): Date | null {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value * 1000) : null;
}

export function subscriptionFromStripe(subscription: StripeSubscription): StripeSubscriptionInput {
  const status = String(subscription.status ?? '');
  if (!STRIPE_STATUSES.has(status)) throw new Error('stripe-invalid-subscription');
  const items = Array.isArray(subscription.items?.data) ? subscription.items!.data! : [];
  const itemPeriod = items.find(item => typeof item.current_period_end === 'number')?.current_period_end;
  const period = itemPeriod ?? subscription.current_period_end;
  const customerId = typeof subscription.customer === 'string'
    ? subscription.customer
    : subscription.customer && typeof subscription.customer === 'object' && typeof subscription.customer.id === 'string'
      ? subscription.customer.id : null;
  return {
    status: status as WorkspaceBilling['subscription_status'],
    current_period_end: unixDate(period),
    customer_id: customerId,
    subscription_id: subscription.id,
    created_at: unixDate(subscription.created),
    ended_at: unixDate(subscription.ended_at) ?? unixDate(subscription.canceled_at),
    cancel_at_period_end: subscription.cancel_at_period_end === true,
  };
}

const ENDED_STATUSES = new Set(['canceled', 'incomplete_expired']);

/**
 * Accept a fetched subscription as the workspace's current one only when it is the stored current
 * subscription, or when it is a newer replacement: an active/trialing newer subscription, or any
 * subscription created after the stored one ended. A late event for an older subscription is ignored.
 */
export function acceptsFetchedSubscription(row: WorkspaceBilling | BillingRowForState | null, fetched: StripeSubscriptionInput): boolean {
  if (!row?.subscription_id || row.subscription_id === fetched.subscription_id) return true;
  const storedEnded = Boolean(row.subscription_ended_at) || (row.subscription_status !== null && ENDED_STATUSES.has(row.subscription_status));
  const fetchedActive = fetched.status === 'active' || fetched.status === 'trialing';
  const storedCreated = row.subscription_created_at ?? null;
  if (storedEnded) {
    if (row.subscription_ended_at && fetched.created_at && fetched.created_at.getTime() < row.subscription_ended_at.getTime()) return false;
    if (storedCreated && fetched.created_at && fetched.created_at.getTime() <= storedCreated.getTime()) return false;
    return true;
  }
  if (!fetchedActive) return false;
  if (storedCreated && fetched.created_at && fetched.created_at.getTime() <= storedCreated.getTime()) return false;
  return true;
}

/** Apply the fetched current subscription to the workspace row and quota plan. */
export async function applySubscriptionState(
  trx: Kysely<Database>, workspaceId: string, subscription: StripeSubscriptionInput, settings: BillingSettings, now: Date,
): Promise<{ accepted: boolean; reason?: string }> {
  if (await isDemoWorkspace(trx, workspaceId)) return { accepted: false, reason: 'demo' };
  const existing = await getWorkspaceBillingRow(trx, workspaceId);
  if (existing?.comped_at) return { accepted: false, reason: 'comped' };
  if (!acceptsFetchedSubscription(existing, subscription)) return { accepted: false, reason: 'older-subscription' };
  const active = subscription.status === 'active' || subscription.status === 'trialing';
  const previouslyActiveOrLapsed = Boolean(
    existing && ((existing.subscription_status === 'active' || existing.subscription_status === 'trialing') || existing.lapse_started_at),
  );
  const neverPaidIncomplete = !active && (subscription.status === 'incomplete' || subscription.status === 'incomplete_expired')
    && !previouslyActiveOrLapsed;
  const endedAt = subscription.status && ENDED_STATUSES.has(subscription.status)
    ? (subscription.ended_at ?? now) : null;
  await sql`insert into workspace_billing(workspace_id, customer_id, subscription_id, subscription_status, current_period_end,
      cancel_at_period_end, subscription_created_at, subscription_ended_at)
    values (${workspaceId}, ${subscription.customer_id}, ${subscription.subscription_id}, ${subscription.status},
      ${subscription.current_period_end}, ${subscription.cancel_at_period_end},
      ${subscription.created_at}, ${endedAt})
    on conflict (workspace_id) do update set
      customer_id = coalesce(excluded.customer_id, workspace_billing.customer_id),
      subscription_id = excluded.subscription_id,
      subscription_status = excluded.subscription_status,
      current_period_end = excluded.current_period_end,
      cancel_at_period_end = excluded.cancel_at_period_end,
      subscription_created_at = coalesce(excluded.subscription_created_at, workspace_billing.subscription_created_at),
      subscription_ended_at = excluded.subscription_ended_at,
      updated_at = now()`.execute(trx);
  if (active) {
    await sql`update workspace_billing set
      lapse_started_at = null, grace_ends_at = null, grace_notified_at = null,
      paused_at = null, deletion_warned_at = null, deletion_due_at = null, updated_at = now()
      where workspace_id = ${workspaceId}`.execute(trx);
    const planExists = (await sql`select 1 from quota_plan where name = ${settings.paidPlan}`.execute(trx)).rows.length > 0;
    if (planExists) {
      await sql`update workspace set plan = ${settings.paidPlan}, updated_at = now() where id = ${workspaceId}`.execute(trx);
    }
    return { accepted: true };
  }
  if (neverPaidIncomplete) {
    // A checkout that was never completed counts as not subscribed and does not start grace.
    return { accepted: true };
  }
  const row = await getWorkspaceBillingRow(trx, workspaceId);
  if (!row?.lapse_started_at) {
    await sql`update workspace_billing set
      lapse_started_at = ${now}, grace_ends_at = ${addDaysFrom(now, settings.graceDays)},
      grace_notified_at = null, paused_at = null, deletion_warned_at = null, deletion_due_at = null,
      updated_at = now()
      where workspace_id = ${workspaceId}`.execute(trx);
    // Move a lapsed paid workspace back to the default plan; leave an operator-assigned custom plan alone.
    await sql`update workspace set plan = 'default', updated_at = now()
      where id = ${workspaceId} and plan = ${settings.paidPlan}`.execute(trx);
  } else {
    // Keep the original lapse dates so repeated out-of-order events cannot extend grace.
    await sql`update workspace_billing set
      grace_ends_at = coalesce(grace_ends_at, ${addDaysFrom(row.lapse_started_at, settings.graceDays)}),
      updated_at = now() where workspace_id = ${workspaceId}`.execute(trx);
  }
  return { accepted: true };
}
