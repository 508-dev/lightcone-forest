import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceBilling } from '../db/types.ts';
import { billingEnabled, stripeConfig, type StripeConfig } from './config.ts';
import { loadBillingSettings } from './settings.ts';
import {
  createCheckoutSession, createPortalSession, createStripeCustomer, StripeError, type StripeRequestOptions,
} from './stripe.ts';
import { enqueueBillingCleanup } from './cleanup.ts';
import { logAdminAction, type ConsoleSource } from '../console/actions.ts';

export class BillingActionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = 'BillingActionError'; this.code = code; }
}

function stripeFailure(error: unknown): BillingActionError {
  if (error instanceof BillingActionError) return error;
  if (error instanceof StripeError) return new BillingActionError(error.code, 'Billing is temporarily unavailable. Try again in a moment.');
  return new BillingActionError('billing-unavailable', 'Billing is temporarily unavailable. Try again in a moment.');
}

export function availablePriceKeys(config: StripeConfig): Array<'monthly' | 'yearly'> {
  const keys: Array<'monthly' | 'yearly'> = [];
  if (config.priceMonthly) keys.push('monthly');
  if (config.priceYearly) keys.push('yearly');
  return keys;
}

function priceFor(config: StripeConfig, requested: string | undefined): { key: 'monthly' | 'yearly'; priceId: string } {
  const keys = availablePriceKeys(config);
  if (!keys.length) throw new BillingActionError('no-price', 'Subscriptions are not available right now.');
  if (requested === 'monthly' || requested === 'yearly') {
    const id = requested === 'monthly' ? config.priceMonthly : config.priceYearly;
    if (!id) throw new BillingActionError('no-price', 'That billing option is not available right now.');
    return { key: requested, priceId: id };
  }
  if (requested) throw new BillingActionError('no-price', 'Choose a billing option.');
  const key = keys[0]!;
  return { key, priceId: key === 'monthly' ? config.priceMonthly! : config.priceYearly! };
}

export interface StartCheckoutOptions {
  workspaceId: string;
  userId: string;
  email: string;
  priceKey?: string;
  publicBaseUrl: string;
  env?: NodeJS.ProcessEnv;
  fetchOptions?: StripeRequestOptions;
}

/** Create (once) or reuse the workspace's Stripe customer, then open Checkout for one subscription. */
export async function startCheckout(
  db: Kysely<Database>, opts: StartCheckoutOptions,
): Promise<{ url: string; customerId: string; priceKey: 'monthly' | 'yearly' }> {
  const env = opts.env ?? process.env;
  if (!await billingEnabled(db, env)) throw new BillingActionError('billing-off', 'Billing is not available.');
  const config = stripeConfig(env).config;
  if (!config) throw new BillingActionError('billing-off', 'Billing is not available.');
  const existing = (await sql<WorkspaceBilling>`select * from workspace_billing where workspace_id = ${opts.workspaceId}`.execute(db)).rows[0];
  if (existing?.comped_at) throw new BillingActionError('comped', 'This workspace is comped and does not need a subscription.');
  if (existing?.subscription_id && (existing.subscription_status === 'active' || existing.subscription_status === 'trialing')) {
    throw new BillingActionError('already-subscribed', 'This workspace already has a subscription. Use Manage billing to change it.');
  }
  const price = priceFor(config, opts.priceKey);
  let customerId = existing?.customer_id ?? null;
  try {
    if (!customerId) {
      const customer = await createStripeCustomer(config, { email: opts.email, workspaceId: opts.workspaceId }, opts.fetchOptions);
      customerId = customer.id;
      await sql`insert into workspace_billing(workspace_id, customer_id)
        values (${opts.workspaceId}, ${customerId})
        on conflict (workspace_id) do update set
          customer_id = coalesce(workspace_billing.customer_id, excluded.customer_id), updated_at = now()`.execute(db);
    }
    const base = opts.publicBaseUrl.replace(/\/+$/, '');
    const session = await createCheckoutSession(config, {
      workspaceId: opts.workspaceId,
      customerId,
      priceId: price.priceId,
      successUrl: `${base}/settings/billing?checkout=success`,
      cancelUrl: `${base}/settings/billing?checkout=cancelled`,
    }, opts.fetchOptions);
    return { url: session.url, customerId, priceKey: price.key };
  } catch (error) {
    throw stripeFailure(error);
  }
}

export interface StartPortalOptions {
  workspaceId: string;
  publicBaseUrl: string;
  env?: NodeJS.ProcessEnv;
  fetchOptions?: StripeRequestOptions;
}

export async function startPortal(
  db: Kysely<Database>, opts: StartPortalOptions,
): Promise<{ url: string }> {
  const env = opts.env ?? process.env;
  if (!await billingEnabled(db, env)) throw new BillingActionError('billing-off', 'Billing is not available.');
  const config = stripeConfig(env).config;
  if (!config) throw new BillingActionError('billing-off', 'Billing is not available.');
  const row = (await sql<{ customer_id: string | null }>`select customer_id from workspace_billing where workspace_id = ${opts.workspaceId}`.execute(db)).rows[0];
  if (!row?.customer_id) throw new BillingActionError('no-customer', 'There is no billing account for this workspace yet.');
  try {
    const base = opts.publicBaseUrl.replace(/\/+$/, '');
    const session = await createPortalSession(config, {
      customerId: row.customer_id,
      workspaceId: opts.workspaceId,
      returnUrl: `${base}/settings/billing`,
    }, opts.fetchOptions);
    return { url: session.url };
  } catch (error) {
    throw stripeFailure(error);
  }
}

export interface CompOptions {
  actorUserId?: string | null;
  source?: ConsoleSource;
  note?: string | null;
  env?: NodeJS.ProcessEnv;
}

export interface CompOutcome {
  ok: boolean;
  error?: 'not-found';
  changed?: boolean;
  comped?: boolean;
  workspaceId?: string;
}

/**
 * Mark a workspace comped (free, no Stripe) or remove the comp. Comping clears any Stripe ids and
 * enqueues the cleanup job so an existing subscription stops charging; un-comping returns it to
 * the default plan with no subscription. Both actions are written to admin_action.
 */
export async function setWorkspaceComp(
  db: Kysely<Database>, workspaceId: string, comped: boolean, opts: CompOptions = {},
): Promise<CompOutcome> {
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`billing:comp:${workspaceId}`}, 0))`.execute(trx);
    const workspace = (await sql<{ id: string; plan: string }>`
      select id, plan from workspace where id::text = ${workspaceId} for update
    `.execute(trx)).rows[0];
    if (!workspace) return { ok: false, error: 'not-found' };
    const settings = await loadBillingSettings(trx);
    const owner = (await sql<{ user_id: string }>`
      select m.user_id from membership m join app_user u on u.id = m.user_id
      join login_identity l on l.user_id = u.id
      where m.workspace_id = ${workspace.id}
      order by (m.role = 'owner') desc, m.created_at, m.user_id limit 1
    `.execute(trx)).rows[0];
    const row = (await sql<WorkspaceBilling>`select * from workspace_billing where workspace_id = ${workspace.id} for update`.execute(trx)).rows[0] ?? null;
    const already = comped ? Boolean(row?.comped_at) : !row?.comped_at;
    if (comped) {
      const cleanup: Array<{ workspaceId: string; customerId: string | null; subscriptionId: string | null }> = [];
      if (row?.customer_id || row?.subscription_id) cleanup.push({ workspaceId: workspace.id, customerId: row.customer_id, subscriptionId: row.subscription_id });
      await sql`insert into workspace_billing(workspace_id, comped_at, customer_id, subscription_id, subscription_status,
          current_period_end, lapse_started_at, grace_ends_at, grace_notified_at, paused_at,
          deletion_warned_at, deletion_due_at)
        values (${workspace.id}, now(), null, null, null, null, null, null, null, null, null, null)
        on conflict (workspace_id) do update set comped_at = now(), customer_id = null, subscription_id = null,
          subscription_status = null, current_period_end = null, lapse_started_at = null, grace_ends_at = null,
          grace_notified_at = null, paused_at = null, deletion_warned_at = null, deletion_due_at = null,
          updated_at = now()`.execute(trx);
      if (cleanup.length) await enqueueBillingCleanup(trx, cleanup);
      const planExists = (await sql`select 1 from quota_plan where name = ${settings.paidPlan}`.execute(trx)).rows.length > 0;
      if (planExists) await sql`update workspace set plan = ${settings.paidPlan}, updated_at = now() where id = ${workspace.id}`.execute(trx);
    } else {
      await sql`update workspace_billing set comped_at = null, updated_at = now() where workspace_id = ${workspace.id}`.execute(trx);
      await sql`update workspace set plan = 'default', updated_at = now()
        where id = ${workspace.id} and plan = ${settings.paidPlan}`.execute(trx);
    }
    await logAdminAction(trx, {
      actorUserId: opts.actorUserId ?? null,
      targetUserId: owner?.user_id ?? null,
      source: opts.source ?? 'console',
      action: comped ? 'billing_comp' : 'billing_uncomp',
      note: opts.note ?? null,
      detail: { workspaceId: workspace.id, plan: workspace.plan, comped },
    });
    return { ok: true, changed: !already, comped, workspaceId: workspace.id };
  });
}
