import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { stripeConfig } from './config.ts';
import {
  cancelStripeSubscription, cancelStripeSubscriptionAtPeriodEnd, deleteStripeCustomer, StripeError,
  type StripeRequestOptions,
} from './stripe.ts';

/**
 * Deleting a workspace or comping a subscriber enqueues this job with the Stripe ids only. For a
 * deletion it cancels the subscription immediately (asking Stripe to invoice any final charges
 * now) and then deletes the customer. For a comp it schedules cancellation at period end and keeps
 * the Stripe customer (invoice and tax history stay at Stripe). If Stripe cannot be reached or is
 * not configured the job throws a fixed error code and graphile-worker retries; deletion itself
 * never waits on Stripe.
 */
export interface BillingCleanupPayload {
  workspaceId?: string | null;
  customerId?: string | null;
  subscriptionId?: string | null;
  action?: 'delete' | 'comp';
}

export const BILLING_CLEANUP_MAX_ATTEMPTS = 48;
export const STRIPE_EVENT_RETENTION_DAYS = 30;

function cleanId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 ? value : null;
}

export function parseBillingCleanupPayload(raw: unknown): BillingCleanupPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const payload: BillingCleanupPayload = {
    workspaceId: cleanId(value.workspaceId),
    customerId: cleanId(value.customerId),
    subscriptionId: cleanId(value.subscriptionId),
    action: value.action === 'comp' ? 'comp' : 'delete',
  };
  if (!payload.customerId && !payload.subscriptionId) return null;
  return payload;
}

export async function enqueueBillingCleanup(
  db: Kysely<Database>, entries: readonly BillingCleanupPayload[],
): Promise<number> {
  let queued = 0;
  for (const entry of entries) {
    const payload: BillingCleanupPayload = {
      ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
      ...(entry.customerId ? { customerId: entry.customerId } : {}),
      ...(entry.subscriptionId ? { subscriptionId: entry.subscriptionId } : {}),
      ...(entry.action === 'comp' ? { action: 'comp' as const } : {}),
    };
    if (!payload.customerId && !payload.subscriptionId) continue;
    const key = `billing-cleanup:${payload.workspaceId ?? 'none'}:${payload.customerId ?? 'none'}:${payload.subscriptionId ?? 'none'}:${payload.action ?? 'delete'}`;
    await sql`select graphile_worker.add_job('billing_cleanup', ${JSON.stringify(payload)}::json,
      max_attempts := ${BILLING_CLEANUP_MAX_ATTEMPTS}, job_key := ${key})`.execute(db);
    queued++;
  }
  return queued;
}

/** Collect the Stripe ids for workspaces inside a transaction (call before deletion cascades rows). */
export async function billingCleanupEntriesForWorkspaces(
  db: Kysely<Database>, workspaceIds: readonly string[],
): Promise<BillingCleanupPayload[]> {
  if (!workspaceIds.length) return [];
  const rows = (await sql<{ workspace_id: string; customer_id: string | null; subscription_id: string | null }>`
    select workspace_id, customer_id, subscription_id from workspace_billing
    where workspace_id = any(${workspaceIds}::uuid[])
      and (customer_id is not null or subscription_id is not null)
  `.execute(db)).rows;
  return rows.map(row => ({
    workspaceId: row.workspace_id,
    action: 'delete' as const,
    ...(row.customer_id ? { customerId: row.customer_id } : {}),
    ...(row.subscription_id ? { subscriptionId: row.subscription_id } : {}),
  }));
}

export async function runBillingCleanupJob(
  db: Kysely<Database>, rawPayload: unknown,
  opts: { env?: NodeJS.ProcessEnv; fetchOptions?: StripeRequestOptions } = {},
): Promise<void> {
  const payload = parseBillingCleanupPayload(rawPayload);
  if (!payload) return;
  const env = opts.env ?? process.env;
  const config = stripeConfig(env).config;
  if (!config) throw new StripeError('stripe-not-configured');
  if (payload.action === 'comp') {
    if (payload.subscriptionId) await cancelStripeSubscriptionAtPeriodEnd(config, payload.subscriptionId, opts.fetchOptions);
    return; // keep the Stripe customer so invoice and tax history remain
  }
  if (payload.subscriptionId) await cancelStripeSubscription(config, payload.subscriptionId, opts.fetchOptions);
  if (payload.customerId) await deleteStripeCustomer(config, payload.customerId, opts.fetchOptions);
}

export async function runBillingCleanupTask(db: Kysely<Database>, rawPayload: unknown): Promise<void> {
  try {
    await runBillingCleanupJob(db, rawPayload);
  } catch (error) {
    const code = error instanceof StripeError ? error.code : 'billing-cleanup-error';
    const { recordErrorSafely, safeCode } = await import('../operations/errors.ts');
    await recordErrorSafely(db, { place: 'task:billing_cleanup', code: safeCode(code) });
    throw new Error(safeCode(code));
  }
}

/** Delete processed webhook event ids older than 30 days. */
export async function purgeExpiredStripeEvents(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - STRIPE_EVENT_RETENTION_DAYS * 24 * 3600_000);
  const result = await sql<{ id: string }>`delete from stripe_event where received_at < ${cutoff} returning id`.execute(db);
  return result.rows.length;
}
