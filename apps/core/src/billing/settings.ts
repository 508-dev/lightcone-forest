import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { validatePlanName } from '../quotas.ts';

/**
 * Operator billing settings, stored in instance_setting under `billing.*`:
 * - paidPlan: plan assigned while a workspace has an active subscription (default 'hosted');
 * - graceDays: grace period after payment lapses (default 14);
 * - pausedDays: paused period before deletion (default 60);
 * - deletionWarningDays: warning sent this many days before deletion (default 7);
 * - freeUntil: 'YYYY-MM-DD' free beta date, or empty for off (default off);
 * - trialDays: trial length for new workspaces, 0 for off (default 0).
 * Either a free beta date or a trial may be configured, not both.
 */
export interface BillingSettings {
  paidPlan: string;
  graceDays: number;
  pausedDays: number;
  deletionWarningDays: number;
  freeUntil: string | null;
  trialDays: number;
}

export const BILLING_SETTING_KEYS = {
  paidPlan: 'billing.paid_plan',
  graceDays: 'billing.grace_days',
  pausedDays: 'billing.paused_days',
  deletionWarningDays: 'billing.deletion_warning_days',
  freeUntil: 'billing.free_until',
  trialDays: 'billing.trial_days',
} as const;

export const DEFAULT_BILLING_SETTINGS: BillingSettings = {
  paidPlan: 'hosted',
  graceDays: 14,
  pausedDays: 60,
  deletionWarningDays: 7,
  freeUntil: null,
  trialDays: 0,
};

export const MAX_BILLING_PERIOD_DAYS = 3650;
export const MAX_TRIAL_DAYS = 3650;

export class BillingSettingsError extends Error {
  readonly field: keyof BillingSettings;
  constructor(field: keyof BillingSettings, message: string) {
    super(message);
    this.name = 'BillingSettingsError';
    this.field = field;
  }
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function validBillingDate(raw: string): boolean {
  const match = DATE_RE.exec(raw);
  if (!match) return false;
  const date = new Date(`${raw}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === raw;
}

/** The UTC instant a free-beta date ends: midnight at the start of that date. */
export function freeBetaEnd(freeUntil: string | null): Date | null {
  if (!freeUntil || !validBillingDate(freeUntil)) return null;
  return new Date(`${freeUntil}T00:00:00.000Z`);
}

function daysValue(value: unknown, fallback: number, field: keyof BillingSettings, label: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_BILLING_PERIOD_DAYS) {
    throw new BillingSettingsError(field, `${label} must be a whole number of days from 0 to ${MAX_BILLING_PERIOD_DAYS}.`);
  }
  return value;
}

export function validateBillingSettings(input: Partial<Record<keyof BillingSettings, unknown>>, base: BillingSettings = DEFAULT_BILLING_SETTINGS): BillingSettings {
  let plan = base.paidPlan;
  if (input.paidPlan !== undefined) {
    try { plan = validatePlanName(typeof input.paidPlan === 'string' ? input.paidPlan : ''); }
    catch { throw new BillingSettingsError('paidPlan', 'Paid plan must be 1 to 50 lowercase letters, digits, hyphens, or underscores.'); }
  }
  const graceDays = input.graceDays === undefined ? base.graceDays : daysValue(input.graceDays, base.graceDays, 'graceDays', 'Grace period');
  const pausedDays = input.pausedDays === undefined ? base.pausedDays : daysValue(input.pausedDays, base.pausedDays, 'pausedDays', 'Paused period');
  const deletionWarningDays = input.deletionWarningDays === undefined
    ? base.deletionWarningDays : daysValue(input.deletionWarningDays, base.deletionWarningDays, 'deletionWarningDays', 'Deletion warning');
  if (deletionWarningDays > 0 && pausedDays > 0 && deletionWarningDays > pausedDays) {
    throw new BillingSettingsError('deletionWarningDays', 'Deletion warning cannot be longer than the paused period.');
  }
  let freeUntil = base.freeUntil;
  if (input.freeUntil !== undefined) {
    if (input.freeUntil === null || input.freeUntil === '') freeUntil = null;
    else if (typeof input.freeUntil !== 'string' || !validBillingDate(input.freeUntil.trim())) {
      throw new BillingSettingsError('freeUntil', 'Free beta end date must be a real date like 2027-03-01, or left blank for off.');
    } else freeUntil = input.freeUntil.trim();
  }
  let trialDays = base.trialDays;
  if (input.trialDays !== undefined) {
    const raw = typeof input.trialDays === 'string' && input.trialDays.trim() === '' ? 0 : input.trialDays;
    if (raw === null) trialDays = 0;
    else if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > MAX_TRIAL_DAYS) {
      throw new BillingSettingsError('trialDays', `Trial days must be a whole number from 0 to ${MAX_TRIAL_DAYS}.`);
    } else trialDays = raw;
  }
  if (freeUntil && trialDays > 0) {
    throw new BillingSettingsError('freeUntil', 'Choose either a free beta end date or trial days for new workspaces, not both.');
  }
  return { paidPlan: plan, graceDays, pausedDays, deletionWarningDays, freeUntil, trialDays };
}

export async function loadBillingSettings(db: Kysely<Database>): Promise<BillingSettings> {
  const rows = (await sql<{ key: string; value: unknown }>`
    select key, value from instance_setting where key = any(${Object.values(BILLING_SETTING_KEYS)}::text[])
  `.execute(db)).rows;
  const saved = new Map(rows.map(row => [row.key, row.value]));
  const input: Partial<Record<keyof BillingSettings, unknown>> = {};
  if (saved.has(BILLING_SETTING_KEYS.paidPlan)) input.paidPlan = saved.get(BILLING_SETTING_KEYS.paidPlan);
  if (saved.has(BILLING_SETTING_KEYS.graceDays)) input.graceDays = saved.get(BILLING_SETTING_KEYS.graceDays);
  if (saved.has(BILLING_SETTING_KEYS.pausedDays)) input.pausedDays = saved.get(BILLING_SETTING_KEYS.pausedDays);
  if (saved.has(BILLING_SETTING_KEYS.deletionWarningDays)) input.deletionWarningDays = saved.get(BILLING_SETTING_KEYS.deletionWarningDays);
  if (saved.has(BILLING_SETTING_KEYS.freeUntil)) input.freeUntil = saved.get(BILLING_SETTING_KEYS.freeUntil);
  if (saved.has(BILLING_SETTING_KEYS.trialDays)) input.trialDays = saved.get(BILLING_SETTING_KEYS.trialDays);
  try {
    return validateBillingSettings(input, DEFAULT_BILLING_SETTINGS);
  } catch {
    // A bad saved value falls back to defaults rather than breaking billing reads, with a fixed log line.
    console.warn('Billing: saved settings are invalid; using defaults.');
    return { ...DEFAULT_BILLING_SETTINGS };
  }
}

export async function saveBillingSettings(
  db: Kysely<Database>, input: Partial<Record<keyof BillingSettings, unknown>>, actorUserId: string | null,
): Promise<BillingSettings> {
  const current = await loadBillingSettings(db);
  const next = validateBillingSettings(input, current);
  const plan = (await sql<{ name: string }>`select name from quota_plan where name = ${next.paidPlan}`.execute(db)).rows[0];
  if (!plan) throw new BillingSettingsError('paidPlan', `Create the quota plan "${next.paidPlan}" first, or choose another plan.`);
  const entries: Array<[keyof BillingSettings, string, unknown, unknown]> = [
    ['paidPlan', BILLING_SETTING_KEYS.paidPlan, current.paidPlan, next.paidPlan],
    ['graceDays', BILLING_SETTING_KEYS.graceDays, current.graceDays, next.graceDays],
    ['pausedDays', BILLING_SETTING_KEYS.pausedDays, current.pausedDays, next.pausedDays],
    ['deletionWarningDays', BILLING_SETTING_KEYS.deletionWarningDays, current.deletionWarningDays, next.deletionWarningDays],
    ['freeUntil', BILLING_SETTING_KEYS.freeUntil, current.freeUntil, next.freeUntil],
    ['trialDays', BILLING_SETTING_KEYS.trialDays, current.trialDays, next.trialDays],
  ];
  await db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 14)`.execute(trx);
    for (const [, key, oldValue, newValue] of entries) {
      if (JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
      await sql`insert into instance_setting(key, value) values (${key}, ${JSON.stringify(newValue)}::jsonb)
        on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(trx);
      await sql`insert into instance_setting_change(user_id, key, old_value, new_value)
        values (${actorUserId}, ${key}, ${JSON.stringify(oldValue)}::jsonb, ${JSON.stringify(newValue)}::jsonb)`.execute(trx);
    }
  });
  return next;
}

/** Plain words for the settings and console. */
export function formatBillingDate(date: Date | null | undefined): string {
  if (!date) return '—';
  return new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone: 'UTC' }).format(date);
}

export function formatBillingDay(date: Date | null | undefined): string {
  if (!date) return '—';
  return date.toISOString().slice(0, 10);
}
