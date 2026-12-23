import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { withLegacyEnv } from '../env.ts';

/**
 * Stripe configuration. Everything secret comes from the environment only:
 * LF_STRIPE_SECRET_KEY, LF_STRIPE_WEBHOOK_SECRET and the price ids
 * (LF_STRIPE_PRICE_MONTHLY, LF_STRIPE_PRICE_YEARLY). LF_STRIPE_API_BASE is the API base URL
 * (default https://api.stripe.com); it must be HTTPS except for a loopback test server.
 *
 * Billing is off unless the secret key and webhook secret are both set and the hosted `billing`
 * feature is on. When off, no billing UI appears and nothing calls Stripe.
 */
export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  priceMonthly: string | null;
  priceYearly: string | null;
  /** Normalised base URL without a trailing slash. */
  apiBase: string;
}

export const STRIPE_ENV = {
  secretKey: 'LF_STRIPE_SECRET_KEY',
  webhookSecret: 'LF_STRIPE_WEBHOOK_SECRET',
  priceMonthly: 'LF_STRIPE_PRICE_MONTHLY',
  priceYearly: 'LF_STRIPE_PRICE_YEARLY',
  apiBase: 'LF_STRIPE_API_BASE',
} as const;

export const DEFAULT_STRIPE_API_BASE = 'https://api.stripe.com';

export class StripeConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'StripeConfigError'; }
}

function isLoopbackHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** Accept only HTTPS, or plain HTTP on a loopback address for tests. No credentials, query or fragment. */
export function validateStripeApiBase(raw: string | undefined): string {
  const value = (raw ?? '').trim() || DEFAULT_STRIPE_API_BASE;
  let url: URL;
  try { url = new URL(value); }
  catch { throw new StripeConfigError('The Stripe API base URL is not a valid URL.'); }
  if (url.username || url.password) throw new StripeConfigError('The Stripe API base URL must not include credentials.');
  if (url.search || url.hash) throw new StripeConfigError('The Stripe API base URL must not include a query or fragment.');
  if (url.protocol === 'https:') {
    // HTTPS anywhere is allowed (production Stripe or an HTTPS tunnel).
  } else if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) {
    // Plain HTTP is allowed only on a loopback test server.
  } else {
    throw new StripeConfigError('The Stripe API base URL must use HTTPS (plain HTTP is allowed only on loopback).');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** The raw Stripe values set in the environment, trimmed; empty values count as unset. */
export function stripeEnvValues(env: NodeJS.ProcessEnv = process.env): Record<keyof typeof STRIPE_ENV, string> {
  const source = withLegacyEnv(env);
  return {
    secretKey: source.LF_STRIPE_SECRET_KEY?.trim() ?? '',
    webhookSecret: source.LF_STRIPE_WEBHOOK_SECRET?.trim() ?? '',
    priceMonthly: source.LF_STRIPE_PRICE_MONTHLY?.trim() ?? '',
    priceYearly: source.LF_STRIPE_PRICE_YEARLY?.trim() ?? '',
    apiBase: source.LF_STRIPE_API_BASE?.trim() ?? '',
  };
}

export interface StripeConfigResult { config: StripeConfig | null; problem: null | 'missing-keys' | 'invalid-api-base' }

/** Read the Stripe client configuration. Billing needs both the secret key and webhook secret. */
export function stripeConfig(env: NodeJS.ProcessEnv = process.env): StripeConfigResult {
  const values = stripeEnvValues(env);
  if (!values.secretKey || !values.webhookSecret) return { config: null, problem: 'missing-keys' };
  let apiBase: string;
  try { apiBase = validateStripeApiBase(values.apiBase || undefined); }
  catch { return { config: null, problem: 'invalid-api-base' }; }
  return {
    config: {
      secretKey: values.secretKey,
      webhookSecret: values.webhookSecret,
      priceMonthly: values.priceMonthly || null,
      priceYearly: values.priceYearly || null,
      apiBase,
    },
    problem: null,
  };
}

/** The URLs and prices are part of the client configuration only; keys stay out of the database. */
export function stripeSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values = stripeEnvValues(env);
  return [values.secretKey, values.webhookSecret].filter(value => value.length > 0);
}

/** Replace any configured Stripe secret in arbitrary text. Belt and braces for logs and errors. */
export function redactStripeSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const secret of stripeSecretValues(env)) {
    out = out.split(secret).join('[redacted]');
  }
  return out;
}

/** Feature flag value for billing from the saved setting and LF_BILLING override (invalid env fails closed). */
export function billingFeatureValue(saved: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.LF_BILLING;
  if (raw !== undefined) return raw === 'on' || raw === 'true' || raw === '1';
  return saved === true;
}

/** Pure check used by the session resolver: saved feature value, env override, and both keys present. */
export function billingEnabledFrom(savedFeature: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  return billingFeatureValue(savedFeature, env) && stripeConfig(env).config !== null;
}

/** Read only the billing feature setting, without importing the rest of the features module (avoids a cycle). */
export async function billingFeatureOn(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const raw = env.LF_BILLING;
  if (raw !== undefined) return raw === 'on' || raw === 'true' || raw === '1';
  const value = (await sql<{ value: unknown }>`select value from instance_setting where key = 'feature.billing'`.execute(db)).rows[0]?.value;
  return value === true;
}

/** Billing is on only when hosted billing is enabled and both Stripe keys are set (with a safe API base). */
export async function billingEnabled(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!stripeConfig(env).config) return false;
  return billingFeatureOn(db, env);
}

/** For the console and instance settings: no secret values, only whether each part is present. */
export async function billingConfigSummary(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<{
  featureOn: boolean;
  keysSet: boolean;
  apiBaseValid: boolean;
  configured: boolean;
}> {
  const featureOn = await billingFeatureOn(db, env);
  const values = stripeEnvValues(env);
  const keysSet = values.secretKey !== '' && values.webhookSecret !== '';
  let apiBaseValid = true;
  try { validateStripeApiBase(values.apiBase || undefined); } catch { apiBaseValid = false; }
  return { featureOn, keysSet, apiBaseValid, configured: featureOn && keysSet && apiBaseValid };
}

/** Query helper for login-auth's session resolver: the saved feature.billing value. */
export async function savedBillingFeature(db: Kysely<Database>): Promise<unknown> {
  return (await sql<{ value: unknown }>`select value from instance_setting where key = 'feature.billing'`.execute(db)).rows[0]?.value;
}
