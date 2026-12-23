import { randomUUID } from 'node:crypto';
import type { StripeConfig } from './config.ts';

/**
 * A small Stripe REST client using fetch and form-encoded bodies. No SDK dependency.
 * Every request pins Stripe-Version and has a timeout covering the response body too. Every POST
 * carries an Idempotency-Key header. Errors carry a fixed code and HTTP status only: never a key,
 * response body or message text that might echo one.
 */
export const STRIPE_TIMEOUT_MS = 10_000;
/** Pinned so object shapes are stable: item-level period ends and invoice parent links (Basil). */
export const STRIPE_API_VERSION = '2025-03-31.basil';

export class StripeError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly apiCode: string | null;
  constructor(code: string, status: number | null = null, apiCode: string | null = null) {
    super(`Stripe request failed (${code}).`);
    this.name = 'StripeError';
    this.code = code;
    this.status = status;
    this.apiCode = apiCode;
  }
}

export interface StripeRequestOptions {
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export interface StripeCustomer {
  id: string;
  email?: string;
  metadata?: Record<string, string>;
}

export interface StripeCheckoutSession {
  id: string;
  url: string;
}

export interface StripePortalSession {
  id: string;
  url: string;
}

export interface StripeSubscriptionItem {
  id?: string;
  current_period_end?: number;
  current_period_start?: number;
}

export interface StripeSubscription {
  id: string;
  status: string;
  customer?: string | { id: string };
  /** Older API versions only; Basil moved this to items.data[].current_period_end. */
  current_period_end?: number;
  /** API 2025-03-31.basil shape: billing periods live on the subscription items. */
  items?: { data?: StripeSubscriptionItem[] };
  created?: number;
  ended_at?: number | null;
  canceled_at?: number | null;
  cancel_at_period_end?: boolean;
  metadata?: Record<string, string>;
}

export interface StripeFormValues {
  [key: string]: string | number | boolean | undefined | null;
}

function encodeForm(values: StripeFormValues | undefined): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values ?? {})) {
    if (value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  return params.toString();
}

function safeApiCode(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const error = (raw as { error?: unknown }).error;
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown; type?: unknown }).code ?? (error as { type?: unknown }).type;
  if (typeof code !== 'string') return null;
  return /^[a-z0-9_-]{1,64}$/i.test(code) ? code : null;
}

/**
 * One Stripe REST call. `body` is form-encoded; POST requests require an idempotency key.
 * The timeout aborts both waiting for headers and reading/parsing the response body.
 */
export async function stripeRequest<T>(
  config: StripeConfig,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options: {
    body?: StripeFormValues;
    query?: Record<string, string>;
    idempotencyKey?: string;
  } & StripeRequestOptions = {},
): Promise<T> {
  if (method === 'POST' && !options.idempotencyKey) throw new StripeError('stripe-missing-idempotency-key');
  const url = new URL(`${config.apiBase}${path.startsWith('/') ? path : `/${path}`}`);
  for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.secretKey}`,
    'Stripe-Version': STRIPE_API_VERSION,
  };
  if (method !== 'GET') headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (method === 'POST' && options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
  const fetchImpl = options.fetchFn ?? fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs = Math.max(1, options.timeoutMs ?? STRIPE_TIMEOUT_MS);
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  timer.unref?.();
  let response: Response | null = null;
  let parsed: unknown = null;
  let bodyError: unknown = null;
  try {
    response = await fetchImpl(url.toString(), {
      method,
      headers,
      body: method === 'GET' ? undefined : encodeForm(options.body),
      signal: controller.signal,
    });
    try {
      parsed = await response.json();
    } catch (error) {
      bodyError = error;
    }
  } catch (error) {
    if (timedOut || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))) {
      throw new StripeError('stripe-timeout');
    }
    throw new StripeError('stripe-network');
  } finally {
    clearTimeout(timer);
  }
  if (timedOut || (bodyError instanceof Error && (bodyError.name === 'AbortError' || bodyError.name === 'TimeoutError'))) {
    throw new StripeError('stripe-timeout');
  }
  if (!response.ok) {
    throw new StripeError(`stripe-http-${response.status}`, response.status, safeApiCode(parsed));
  }
  if (bodyError || !parsed || typeof parsed !== 'object') throw new StripeError('stripe-invalid-response', response.status);
  return parsed as T;
}

export async function createStripeCustomer(
  config: StripeConfig, input: { email: string; workspaceId: string; creationSeq?: number }, options: StripeRequestOptions = {},
): Promise<StripeCustomer> {
  const result = await stripeRequest<StripeCustomer>(config, 'POST', '/v1/customers', {
    ...options,
    // Deterministic per workspace and creation attempt: if the transaction that records the
    // created customer rolls back, the retry uses the same key and Stripe returns that customer
    // instead of orphaning a second one. Callers hold the workspace advisory lock around it.
    idempotencyKey: `lf-customer-${input.workspaceId}-${input.creationSeq ?? 0}`,
    body: {
      email: input.email,
      'metadata[workspace_id]': input.workspaceId,
    },
  });
  if (typeof result.id !== 'string' || !result.id) throw new StripeError('stripe-invalid-response');
  return result;
}

export interface CheckoutInput {
  workspaceId: string;
  customerId: string;
  priceId: string;
  successUrl: string;
  cancelUrl: string;
}

export async function createCheckoutSession(
  config: StripeConfig, input: CheckoutInput, options: StripeRequestOptions = {},
): Promise<StripeCheckoutSession> {
  const result = await stripeRequest<StripeCheckoutSession>(config, 'POST', '/v1/checkout/sessions', {
    ...options,
    idempotencyKey: `lf-checkout-${input.workspaceId}-${randomUUID()}`,
    body: {
      mode: 'subscription',
      customer: input.customerId,
      'line_items[0][price]': input.priceId,
      'line_items[0][quantity]': 1,
      'automatic_tax[enabled]': true,
      billing_address_collection: 'auto',
      'customer_update[address]': 'auto',
      client_reference_id: input.workspaceId,
      'metadata[workspace_id]': input.workspaceId,
      'subscription_data[metadata][workspace_id]': input.workspaceId,
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
    },
  });
  if (typeof result.id !== 'string' || typeof result.url !== 'string' || !result.url) {
    throw new StripeError('stripe-invalid-response');
  }
  return result;
}

export async function createPortalSession(
  config: StripeConfig, input: { customerId: string; workspaceId: string; returnUrl: string }, options: StripeRequestOptions = {},
): Promise<StripePortalSession> {
  const result = await stripeRequest<StripePortalSession>(config, 'POST', '/v1/billing_portal/sessions', {
    ...options,
    idempotencyKey: `lf-portal-${input.workspaceId}-${randomUUID()}`,
    body: {
      customer: input.customerId,
      return_url: input.returnUrl,
    },
  });
  if (typeof result.id !== 'string' || typeof result.url !== 'string' || !result.url) {
    throw new StripeError('stripe-invalid-response');
  }
  return result;
}

export async function fetchStripeSubscription(
  config: StripeConfig, subscriptionId: string, options: StripeRequestOptions = {},
): Promise<StripeSubscription> {
  const result = await stripeRequest<StripeSubscription>(
    config, 'GET', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, { ...options },
  );
  if (typeof result.id !== 'string' || typeof result.status !== 'string') throw new StripeError('stripe-invalid-response');
  return result;
}

/** Read-only: list a customer's subscriptions (used by the deletion-time rescue check). */
export async function listStripeSubscriptions(
  config: StripeConfig, customerId: string, options: StripeRequestOptions = {},
): Promise<StripeSubscription[]> {
  const result = await stripeRequest<{ data?: StripeSubscription[] }>(
    config, 'GET', '/v1/subscriptions', { ...options, query: { customer: customerId, limit: '100' } },
  );
  if (!Array.isArray(result.data)) throw new StripeError('stripe-invalid-response');
  return result.data.filter(subscription =>
    subscription && typeof subscription.id === 'string' && typeof subscription.status === 'string');
}

/**
 * Cancel immediately, asking Stripe to invoice any unbilled usage now so the final invoice is
 * created before the customer is deleted. A missing or already-canceled subscription is success.
 */
export async function cancelStripeSubscription(
  config: StripeConfig, subscriptionId: string, options: StripeRequestOptions = {},
): Promise<void> {
  try {
    await stripeRequest<unknown>(config, 'DELETE', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      ...options,
      body: { invoice_now: true, prorate: false },
    });
  } catch (error) {
    if (error instanceof StripeError && (error.status === 404 || error.apiCode === 'resource_missing')) return;
    throw error;
  }
}

/** Schedule cancellation at period end (comped workspaces keep their Stripe customer and history). */
export async function cancelStripeSubscriptionAtPeriodEnd(
  config: StripeConfig, subscriptionId: string, options: StripeRequestOptions = {},
): Promise<void> {
  try {
    await stripeRequest<unknown>(config, 'POST', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      ...options,
      idempotencyKey: `lf-comp-cancel-${subscriptionId}`,
      body: { cancel_at_period_end: true },
    });
  } catch (error) {
    if (error instanceof StripeError && (error.status === 404 || error.apiCode === 'resource_missing')) return;
    throw error;
  }
}

export async function deleteStripeCustomer(
  config: StripeConfig, customerId: string, options: StripeRequestOptions = {},
): Promise<void> {
  try {
    await stripeRequest<unknown>(config, 'DELETE', `/v1/customers/${encodeURIComponent(customerId)}`, { ...options });
  } catch (error) {
    if (error instanceof StripeError && (error.status === 404 || error.apiCode === 'resource_missing')) return;
    throw error;
  }
}
