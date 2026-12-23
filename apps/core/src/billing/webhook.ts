import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { billingEnabled, stripeConfig } from './config.ts';
import { loadBillingSettings } from './settings.ts';
import { applySubscriptionState, subscriptionFromStripe } from './state.ts';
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

function subscriptionIdFor(event: StripeEventEnvelope): string | null {
  const object = event.data.object;
  if (event.type === 'checkout.session.completed' || event.type.startsWith('invoice.')) {
    return idFrom(object.subscription);
  }
  if (event.type.startsWith('customer.subscription.')) return idFrom(object.id);
  return null;
}

async function workspaceForSubscription(
  db: Kysely<Database>, subscriptionId: string, subscription: StripeSubscription, event: StripeEventEnvelope,
): Promise<string | null> {
  const customerId = idFrom(subscription.customer);
  const bySubscription = (await sql<{ workspace_id: string }>`select workspace_id from workspace_billing
    where subscription_id = ${subscriptionId} limit 1`.execute(db)).rows[0];
  if (bySubscription) return bySubscription.workspace_id;
  if (customerId) {
    const byCustomer = (await sql<{ workspace_id: string }>`select workspace_id from workspace_billing
      where customer_id = ${customerId} limit 1`.execute(db)).rows[0];
    if (byCustomer) return byCustomer.workspace_id;
  }
  const metadata = subscription.metadata && typeof subscription.metadata === 'object' ? subscription.metadata : {};
  const candidates = [
    workspaceIdFrom(metadata.workspace_id),
    workspaceIdFrom(event.data.object.metadata && typeof event.data.object.metadata === 'object'
      ? (event.data.object.metadata as Record<string, unknown>).workspace_id : undefined),
    workspaceIdFrom(event.data.object.client_reference_id),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const row = (await sql<{ workspace_id: string }>`select workspace_id from workspace_billing
      where workspace_id = ${candidate} limit 1`.execute(db)).rows[0];
    if (row) return row.workspace_id;
  }
  return null;
}

export interface StripeWebhookOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  fetchOptions?: StripeRequestOptions;
}

export interface StripeWebhookResult { status: number; body: Record<string, unknown> }

async function rememberEvent(db: Kysely<Database>, id: string): Promise<boolean> {
  const inserted = await sql<{ id: string }>`insert into stripe_event(id) values (${id})
    on conflict (id) do nothing returning id`.execute(db);
  return inserted.rows.length > 0;
}

/**
 * The webhook endpoint logic. Returns a plain status and small JSON body; never includes secrets.
 * A replay returns 200 before fetching anything; a handled event fetches the current subscription
 * from Stripe and stores what it finds, so out-of-order events cannot move state backwards.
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

  const workspaceId = await workspaceForSubscription(db, subscriptionId, subscription, event);
  if (!workspaceId) {
    await rememberEvent(db, event.id);
    return { status: 200, body: { received: true, ignored: true } };
  }

  const settings = await loadBillingSettings(db);
  const applied = await db.transaction().execute(async trx => {
    if (!await rememberEvent(trx, event.id)) return false;
    await applySubscriptionState(trx, workspaceId, subscriptionFromStripe(subscription), settings, now);
    return true;
  });
  return { status: 200, body: { received: true, ...(applied ? {} : { replay: true }) } };
}
