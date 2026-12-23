import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { withLegacyEnv } from '../env.ts';
import { resolveMailSettings } from '../mail/settings.ts';
import { features } from '../instance/features.ts';

export const SIGNUP_GLOBAL_LIMIT_KEY = 'signup.global_hourly_limit';
export const SIGNUP_GLOBAL_LIMIT_ENV = 'LF_SIGNUP_GLOBAL_HOURLY_LIMIT';
export const DEFAULT_SIGNUP_GLOBAL_HOURLY_LIMIT = 100;
export const MAX_SIGNUP_GLOBAL_HOURLY_LIMIT = 1_000_000;

export const ADDRESS_LIMIT_ENV = {
  signup: 'LF_SIGNUP_ADDRESS_HOURLY_LIMIT',
  waitlist: 'LF_WAITLIST_ADDRESS_HOURLY_LIMIT',
  reset: 'LF_RESET_ADDRESS_HOURLY_LIMIT',
  resend: 'LF_RESEND_ADDRESS_HOURLY_LIMIT',
} as const;
export type AddressLimitKind = keyof typeof ADDRESS_LIMIT_ENV;
export const DEFAULT_ADDRESS_HOURLY_LIMIT = 10;

export const VERIFICATION_RESEND_COOLDOWN_MS = 60_000;
export const UNVERIFIED_ACCOUNT_PURGE_DAYS = 7;

export const TERMS_ENV = 'LF_TERMS_URL';
export const PRIVACY_ENV = 'LF_PRIVACY_URL';

function parseHourlyLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_SIGNUP_GLOBAL_HOURLY_LIMIT ? value : null;
}

/** The global hourly signup cap; LF_SIGNUP_GLOBAL_HOURLY_LIMIT wins. An invalid environment value fails closed. */
export async function signupGlobalHourlyLimit(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const merged = withLegacyEnv(env);
  if (merged[SIGNUP_GLOBAL_LIMIT_ENV] !== undefined) {
    const parsed = parseHourlyLimit(merged[SIGNUP_GLOBAL_LIMIT_ENV] ?? '');
    return parsed ?? 0;
  }
  const stored = (await sql<{ value: unknown }>`select value from instance_setting where key = ${SIGNUP_GLOBAL_LIMIT_KEY}`.execute(db)).rows[0]?.value;
  return typeof stored === 'number' && Number.isInteger(stored) && stored >= 0 && stored <= MAX_SIGNUP_GLOBAL_HOURLY_LIMIT
    ? stored : DEFAULT_SIGNUP_GLOBAL_HOURLY_LIMIT;
}

export interface SignupLimitView { value: number; source: 'saved' | 'environment' | 'default'; environment: boolean }

export async function describeSignupGlobalLimit(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<SignupLimitView> {
  const merged = withLegacyEnv(env);
  if (merged[SIGNUP_GLOBAL_LIMIT_ENV] !== undefined) {
    return { value: parseHourlyLimit(merged[SIGNUP_GLOBAL_LIMIT_ENV] ?? '') ?? 0, source: 'environment', environment: true };
  }
  const stored = (await sql<{ value: unknown }>`select value from instance_setting where key = ${SIGNUP_GLOBAL_LIMIT_KEY}`.execute(db)).rows[0]?.value;
  if (typeof stored === 'number' && Number.isInteger(stored) && stored >= 0 && stored <= MAX_SIGNUP_GLOBAL_HOURLY_LIMIT) {
    return { value: stored, source: 'saved', environment: false };
  }
  return { value: DEFAULT_SIGNUP_GLOBAL_HOURLY_LIMIT, source: 'default', environment: false };
}

export async function saveSignupGlobalLimit(
  db: Kysely<Database>, raw: unknown, actorUserId: string | null, env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const value = parseHourlyLimit(typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw : '');
  if (value === null) throw new Error(`Signups per hour must be a whole number from 0 to ${MAX_SIGNUP_GLOBAL_HOURLY_LIMIT}.`);
  if (withLegacyEnv(env)[SIGNUP_GLOBAL_LIMIT_ENV] !== undefined) return value;
  await db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 14)`.execute(trx);
    const old = (await sql<{ value: unknown }>`select value from instance_setting where key = ${SIGNUP_GLOBAL_LIMIT_KEY}`.execute(trx)).rows[0]?.value ?? null;
    if (old === value) return;
    await sql`insert into instance_setting(key, value) values (${SIGNUP_GLOBAL_LIMIT_KEY}, ${JSON.stringify(value)}::jsonb)
      on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(trx);
    await sql`insert into instance_setting_change(user_id, key, old_value, new_value)
      values (${actorUserId}, ${SIGNUP_GLOBAL_LIMIT_KEY}, ${JSON.stringify(old)}::jsonb, ${JSON.stringify(value)}::jsonb)`.execute(trx);
  });
  return value;
}

/** Per-address hourly limits for public signup forms, overridable from the environment. */
export function addressHourlyLimit(kind: AddressLimitKind, env: NodeJS.ProcessEnv = process.env): number {
  const raw = withLegacyEnv(env)[ADDRESS_LIMIT_ENV[kind]];
  if (raw === undefined) return DEFAULT_ADDRESS_HOURLY_LIMIT;
  const parsed = parseHourlyLimit(raw);
  return parsed === null || parsed === 0 ? 0 : parsed;
}

function httpUrl(raw: string | undefined): string {
  const value = raw?.trim() ?? '';
  if (!value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch { return ''; }
}

export interface SignupLegal { termsUrl: string; privacyUrl: string }

/** Operator-configured terms/privacy links (#32 will own the fuller configuration). */
export function signupLegal(env: NodeJS.ProcessEnv = process.env): SignupLegal {
  const merged = withLegacyEnv(env);
  return { termsUrl: httpUrl(merged[TERMS_ENV]), privacyUrl: httpUrl(merged[PRIVACY_ENV]) };
}

export class InstanceNotSetUpError extends Error {
  constructor() {
    super('This instance is not set up yet. Open the one-time setup link printed in the core log first.');
    this.name = 'InstanceNotSetUpError';
  }
}

/** Whether any instance admin exists. The first-run setup link and CLI create the first admin. */
export async function instanceHasAdmin(db: Kysely<Database>): Promise<boolean> {
  const row = (await sql<{ ok: boolean }>`select exists (select 1 from app_user where is_admin) as ok`.execute(db)).rows[0];
  return row?.ok === true;
}

export interface SignupAvailability {
  mode: 'closed' | 'waitlist' | 'open';
  mailConfigured: boolean;
  /** Closed by configuration, requested before setup, or requested without mail. */
  unavailableReason: 'closed' | 'setup' | 'mail' | null;
}

export async function signupAvailability(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<SignupAvailability> {
  const mode = (await features(db, env)).values.signup;
  if (mode === 'closed') return { mode, mailConfigured: false, unavailableReason: 'closed' };
  const mail = await resolveMailSettings(db, env);
  const configured = mail.config !== null;
  if (!await instanceHasAdmin(db)) return { mode, mailConfigured: configured, unavailableReason: 'setup' };
  return { mode, mailConfigured: configured, unavailableReason: configured ? null : 'mail' };
}
