import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceBilling } from '../db/types.ts';
import { billingEnabled, stripeConfig } from './config.ts';
import { loadBillingSettings } from './settings.ts';
import { applySubscriptionState, lockBillingWorkspace, subscriptionFromStripe } from './state.ts';
import { fetchStripeSubscription, StripeError, type StripeRequestOptions, type StripeSubscription } from './stripe.ts';

export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;
export const STRIPE_WEBHOOK_MAX_BYTES = 256 * 1024;

export const HANDLED_STRIPE_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
] as const;

export interface ParsedSignature { timestamp: number; signatures: string[] }

/** Parse a Stripe-Signature header into its timestamp and every v1 value. */
export function parseStripeSignature(header: string | undefined): ParsedSignature | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(value)) return null;
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) return null;
      if (timestamp === null) timestamp = parsed;
      else if (timestamp !== parsed) return null;
    } else if (key === 'v1' && value) {
      signatures.push(value);
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/**
 * Verify Stripe-Signature against the raw body: HMAC-SHA256 of "t.payload", a 5 minute tolerance,
 * a constant-time comparison and every v1 value tried (so key rotation works).
 */
export function verifyStripeSignature(
  rawBody: string | Buffer,
  header: string | undefined,
  secret: string,
  opts: { now?: Date; toleranceSeconds?: number } = {},
): boolean {
  if (!secret) return false;
  const parsed = parseStripeSignature(header);
  if (!parsed) return false;
  const nowSeconds = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const tolerance = opts.toleranceSeconds ?? STRIPE_SIGNATURE_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) return false;
  const expected = createHmac('sha256', secret)
    .update(`${parsed.timestamp}.`)
    .update(rawBody)
    .digest();
  let matched = false;
  for (const signature of parsed.signatures) {
    const candidate = Buffer.alloc(expected.length);
    if (/^[0-9a-f]{64}$/i.test(signature)) Buffer.from(signature, 'hex').copy(candidate);
    // Compare every value with timingSafeEqual; never short-circuit.
    if (timingSafeEqual(candidate, expected)) matched = true;
  }
  return matched;
}

export function signStripePayload(rawBody: string, timestampSeconds: number, secret: string): string {
  const signature = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
  return `t=${timestampSeconds},v1=${signature}`;
}

interface StripeEventEnvelope {
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
}

function parseEvent(rawBody: string): StripeEventEnvelope | null {
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const event = parsed as Record<string, unknown>;
  if (typeof event.id !== 'string' || event.id.length < 1 || event.id.length > 255) return null;
  if (typeof event.type !== 'string' || event.type.length > 200) return null;
  const data = event.data;
  if (!data || typeof data !== 'object') return null;
  const object = (data as { object?: unknown }).object;
  if (!object || typeof object !== 'object' || Array.isArray(object)) return null;
  return { id: event.id, type: event.type, data: { object: object as Record<string, unknown> } };
}

function idFrom(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') {
    return (value as { id: string }).id;
  }
  return null;
}

function workspaceIdFrom(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : null;
}

/** Accept both the old top-level invoice.subscription and the 2025-03-31.basil parent path. */
function invoiceSubscriptionId(object: Record<string, unknown>): string | null {
  const direct = idFrom(object.subscription);
  if (direct) return direct;
  const parent = object.parent;
  if (!parent || typeof parent !== 'object') return null;
  const type = (parent as { type?: unknown }).type;
  if (typeof type === 'string' && type !== 'subscription_details') return null;
  const details = (parent as { subscription_details?: unknown }).subscription_details;
  if (!details || typeof details !== 'object') return null;
  return idFrom((details as { subscription?: unknown }).subscription);
}

function subscriptionIdFor(event: StripeEventEnvelope): string | null {
  const object = event.data.object;
  if (event.type === 'checkout.session.completed') return idFrom(object.subscription);
  if (event.type.startsWith('invoice.')) return invoiceSubscriptionId(object);
  if (event.type.startsWith('customer.subscription.')) return idFrom(object.id);
  return null;
}

function metadataWorkspaceId(object: Record<string, unknown>): string | null {
  const metadata = object.metadata;
  if (metadata && typeof metadata === 'object') {
    const id = workspaceIdFrom((metadata as Record<string, unknown>).workspace_id);
    if (id) return id;
  }
  const parent = object.parent;
  if (parent && typeof parent === 'object') {
    const details = (parent as { subscription_details?: unknown }).subscription_details;
    if (details && typeof details === 'object') {
      const nested = (details as { metadata?: unknown }).metadata;
      if (nested && typeof nested === 'object') {
        const id = workspaceIdFrom((nested as Record<string, unknown>).workspace_id);
        if (id) return id;
      }
    }
  }
  return null;
}

async function workspaceForIds(
  db: Kysely<Database>, subscriptionId: string, customerId: string | null, workspaceCandidates: Array<string | null>,
): Promise<string | null> {
  const bySubscription = (await sql<{ workspace_id: string }>`select workspace_id from workspace_billing
    where subscription_id = ${subscriptionId} limit 1`.execute(db)).rows[0];
  if (bySubscription) return bySubscription.workspace_id;
  if (customerId) {
    const byCustomer = (await sql<{ workspace_id: string }>`select workspace_id from workspace_billing
      where customer_id = ${customerId} limit 1`.execute(db)).rows[0];
    if (byCustomer) return byCustomer.workspace_id;
  }
  for (const candidate of workspaceCandidates) {
    if (!candidate) continue;
    const row = (await sql<{ workspace_id: string }>`select workspace_id from workspace_billing
      where workspace_id = ${candidate} limit 1`.execute(db)).rows[0];
    if (row) return row.workspace_id;
  }
  return null;
}

async function workspaceForEvent(db: Kysely<Database>, event: StripeEventEnvelope, subscriptionId: string): Promise<string | null> {
  const object = event.data.object;
  const candidates = [metadataWorkspaceId(object), workspaceIdFrom(object.client_reference_id)];
  const workspaceId = await workspaceForIds(db, subscriptionId, idFrom(object.customer), candidates);
  if (workspaceId) return workspaceId;
  // Some events carry no customer or metadata (for example a new-shape invoice); the subscription
  // id is handled above, so only a brand-new subscription with no stored links falls back to fetch.
  return null;
}

async function workspaceForFetched(db: Kysely<Database>, subscription: StripeSubscription): Promise<string | null> {
  const metadata = subscription.metadata && typeof subscription.metadata === 'object'
    ? workspaceIdFrom((subscription.metadata as Record<string, unknown>).workspace_id) : null;
  return workspaceForIds(db, subscription.id, idFrom(subscription.customer), [metadata]);
}

async function rememberEvent(db: Kysely<Database>, id: string): Promise<void> {
  await sql`insert into stripe_event(id) values (${id}) on conflict (id) do nothing`.execute(db);
}

/** Reserve a per-workspace sync sequence under the workspace advisory lock, without holding it over HTTP. */
async function reserveBillingSync(db: Kysely<Database>, workspaceId: string): Promise<number | null> {
  return db.transaction().execute(async trx => {
    await lockBillingWorkspace(trx, workspaceId);
    const workspace = (await sql<{ id: string; is_demo: boolean }>`select id, is_demo from workspace where id = ${workspaceId}`.execute(trx)).rows[0];
    if (!workspace || workspace.is_demo) return null;
    await sql`insert into workspace_billing(workspace_id) values (${workspaceId})
      on conflict (workspace_id) do nothing`.execute(trx);
    const row = (await sql<{ sync_seq: number }>`update workspace_billing set sync_seq = sync_seq + 1
      where workspace_id = ${workspaceId} returning sync_seq`.execute(trx)).rows[0]!;
    return Number(row.sync_seq);
  });
}

export interface StripeWebhookOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  fetchOptions?: StripeRequestOptions;
}

export interface StripeWebhookResult { status: number; body: Record<string, unknown> }

/**
 * The webhook endpoint logic. Returns a plain status and small JSON body; never includes secrets.
 * A replay returns 200 before fetching anything. For handled events, a per-workspace `sync_seq` is
 * reserved under the workspace advisory lock, the current subscription is fetched from Stripe
 * outside any database transaction (bounded by the HTTP timeout), and the write applies only if
 * `syncSeq > applied_seq`, setting `applied_seq = syncSeq`. Ignored or failed reservations do not
 * advance `applied_seq`; the event id is inserted with `on conflict do nothing` only after the
 * sync has applied, been superseded (`applied_seq` already at or above its sequence), or been
 * ignored for a definite reason. Out-of-order events therefore cannot move state backwards, while
 * a stalled fetch cannot block another event for long. The remaining swapped-serving edge case
 * (Stripe serves an older snapshot to a newer reservation) is documented in ARCHITECTURE.md §8.
 */
export async function handleStripeWebhook(
  db: Kysely<Database>,
  input: { rawBody: string; signature: string | undefined } & StripeWebhookOptions = { rawBody: '', signature: undefined },
): Promise<StripeWebhookResult> {
  const env = input.env ?? process.env;
  const now = input.now ?? new Date();
  if (!await billingEnabled(db, env)) return { status: 404, body: { error: 'not found' } };
  const configResult = stripeConfig(env);
  if (!configResult.config) return { status: 404, body: { error: 'not found' } };
  const config = configResult.config;
  if (!verifyStripeSignature(input.rawBody, input.signature, config.webhookSecret, { now })) {
    return { status: 400, body: { error: 'invalid signature' } };
  }
  const event = parseEvent(input.rawBody);
  if (!event) return { status: 400, body: { error: 'invalid event' } };

  const seen = (await sql`select 1 from stripe_event where id = ${event.id}`.execute(db)).rows.length > 0;
  if (seen) return { status: 200, body: { received: true, replay: true } };

  if (!(HANDLED_STRIPE_EVENTS as readonly string[]).includes(event.type)) {
    await rememberEvent(db, event.id);
    return { status: 200, body: { received: true, ignored: true } };
  }

  const subscriptionId = subscriptionIdFor(event);
  if (!subscriptionId) {
    await rememberEvent(db, event.id);
    return { status: 200, body: { received: true, ignored: true } };
  }

  let workspaceId = await workspaceForEvent(db, event, subscriptionId);
  if (!workspaceId) {
    try {
      const fetched = await fetchStripeSubscription(config, subscriptionId, input.fetchOptions);
      workspaceId = await workspaceForFetched(db, fetched);
    } catch (error) {
      if (error instanceof StripeError && (error.status === 404 || error.apiCode === 'resource_missing')) {
        await rememberEvent(db, event.id);
        return { status: 200, body: { received: true, ignored: true } };
      }
      throw error;
    }
    if (!workspaceId) {
      await rememberEvent(db, event.id);
      return { status: 200, body: { received: true, ignored: true } };
    }
  }

  const syncSeq = await reserveBillingSync(db, workspaceId);
  if (syncSeq === null) {
    await rememberEvent(db, event.id);
    return { status: 200, body: { received: true, ignored: true } };
  }

  let subscription: StripeSubscription;
  try {
    subscription = await fetchStripeSubscription(config, subscriptionId, input.fetchOptions);
  } catch (error) {
    if (error instanceof StripeError && (error.status === 404 || error.apiCode === 'resource_missing')) {
      await rememberEvent(db, event.id);
      return { status: 200, body: { received: true, ignored: true } };
    }
    throw error;
  }

  const settings = await loadBillingSettings(db);
  const outcome = await db.transaction().execute(async trx => {
    await lockBillingWorkspace(trx, workspaceId);
    const workspace = (await sql<{ id: string }>`select id from workspace where id = ${workspaceId}`.execute(trx)).rows[0];
    if (!workspace) {
      await sql`insert into stripe_event(id) values (${event.id}) on conflict (id) do nothing`.execute(trx);
      return 'ignored' as const;
    }
    const row = (await sql<WorkspaceBilling>`select * from workspace_billing where workspace_id = ${workspaceId} for update`.execute(trx)).rows[0];
    // A later-reserved snapshot was already applied: this older fetch is superseded. Record the
    // event id so a replay is a no-op, but do not apply the stale snapshot. If Stripe itself served
    // a newer reservation an older snapshot, the stale snapshot stays until the change's own
    // webhook arrives and corrects it (see ARCHITECTURE.md §8).
    if (!row || syncSeq <= Number(row.applied_seq)) {
      await sql`insert into stripe_event(id) values (${event.id}) on conflict (id) do nothing`.execute(trx);
      return 'superseded' as const;
    }
    const applied = await applySubscriptionState(trx, workspaceId, subscriptionFromStripe(subscription), settings, now);
    if (!applied.accepted) {
      // Definite ignore (comped or older subscription): record the event, leave applied_seq alone
      // so an older in-flight valid sync is not blocked by this ignored reservation.
      await sql`insert into stripe_event(id) values (${event.id}) on conflict (id) do nothing`.execute(trx);
      return 'ignored' as const;
    }
    await sql`update workspace_billing set applied_seq = ${syncSeq}, updated_at = now()
      where workspace_id = ${workspaceId}`.execute(trx);
    // Insert with on conflict do nothing and never let an event-id conflict skip the apply above.
    await sql`insert into stripe_event(id) values (${event.id}) on conflict (id) do nothing`.execute(trx);
    return 'applied' as const;
  });
  if (outcome === 'applied') return { status: 200, body: { received: true } };
  return { status: 200, body: { received: true, ignored: true } };
}
