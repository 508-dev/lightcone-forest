/**
 * First run in the browser. While no account exists, the core prints a one-time link to its log at
 * start: `/setup?token=…`. Whoever holds it names the workspace and creates the first account, the
 * instance admin. Only the token's hash is stored. A link expires when used or after 24 hours; each
 * start while there are still no accounts prints a new one and the earlier link stops working.
 * Once any account exists, `/setup` is gone. The CLI path (`lf admin create-workspace`,
 * `lf users invite`) keeps working for scripted installs.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from './db/types.ts';
import { hashToken } from './tokens.ts';
import { hashPassword, normalizeEmail, passwordError } from './passwords.ts';
import { slugify } from './admin.ts';
import { validateSetting } from './edition/settings.ts';
import { canonicalTimezone } from './edition/window.ts';
import { newSession, type NewSession } from './login-auth.ts';
import { initializeSchedule } from './instance/features.ts';
import { initializeBilling } from './billing/state.ts';
import { activeLegalDocuments, isConsentActive, loadLegalSettings } from './legal/settings.ts';
import { ACCEPT_MESSAGE, CONSENT_CHANGED_MESSAGE, recordConsents, shownVersionsMatch } from './legal/consent.ts';

export const SETUP_KEY = 'setup.first_run';
export const SETUP_HOURS = 24;
interface Stored { hash: string; expiresAt: string }
export interface FirstRunInput { workspace: string; email: string; password: string; timezone: string; accept?: boolean; termsVersion?: string; privacyVersion?: string }

export function firstRunMessage(publicBaseUrl: string, token: string): string {
  return `No account exists yet. To set up this instance, open this one-time link within ${SETUP_HOURS} hours:\n\n` +
    `  ${publicBaseUrl.replace(/\/+$/, '')}/setup?token=${token}\n\n` +
    'Any earlier setup link no longer works. Restarting the core prints a new one until the first account exists.';
}

export async function hasAccounts(db: Kysely<Database>): Promise<boolean> {
  return (await sql`select 1 from login_identity limit 1`.execute(db)).rows.length > 0;
}

/** A new one-time setup token while no account exists, replacing any earlier one; otherwise null. */
export async function issueFirstRunToken(db: Kysely<Database>, now = new Date()): Promise<string | null> {
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(5151, 4)`.execute(trx);
    if (await hasAccounts(trx)) {
      await sql`delete from instance_setting where key = ${SETUP_KEY}`.execute(trx);
      return null;
    }
    const token = randomBytes(32).toString('base64url');
    const value: Stored = { hash: hashToken(token), expiresAt: new Date(now.getTime() + SETUP_HOURS * 3600_000).toISOString() };
    await sql`insert into instance_setting (key, value) values (${SETUP_KEY}, ${JSON.stringify(value)}::jsonb)
      on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(trx);
    return token;
  });
}

/** Compare two hex SHA-256 digests in constant time. */
export function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 'open' with a valid token, 'invalid' for a wrong, expired or used one, 'closed' once an account exists. */
export async function firstRunState(db: Kysely<Database>, token: string | undefined, now = new Date()): Promise<'open' | 'invalid' | 'closed'> {
  if (await hasAccounts(db)) return 'closed';
  if (!token || token.length > 100) return 'invalid';
  const stored = (await sql<{ value: Stored }>`select value from instance_setting where key = ${SETUP_KEY}`.execute(db)).rows[0]?.value;
  return stored && sameHash(stored.hash, hashToken(token)) && new Date(stored.expiresAt).getTime() > now.getTime() ? 'open' : 'invalid';
}

/** Field errors, or nothing. The time zone and names are checked before any password work. */
export function firstRunErrors(input: FirstRunInput): Record<string, string> {
  const errors: Record<string, string> = {};
  const name = input.workspace.trim();
  if (!name) errors.workspace = 'Enter a name for the workspace.';
  else if (name.length > 100) errors.workspace = 'Use at most 100 characters.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim()) || input.email.length > 320) errors.email = 'Enter a valid email address.';
  const password = passwordError(input.password, input.email);
  if (password) errors.password = password;
  if (!validateSetting('edition.timezone', input.timezone.trim()).ok) errors.timezone = 'Choose a time zone from the list, such as Europe/Berlin or UTC.';
  return errors;
}

/**
 * Creates the workspace and the first account, which is the instance admin, signs it in and uses up
 * the link. Returns field errors instead when the input is invalid, or 'invalid'/'closed' when the
 * link no longer works.
 */
export async function createFirstAdmin(db: Kysely<Database>, token: string, input: FirstRunInput, now = new Date()):
  Promise<NewSession | Record<string, string> | 'invalid' | 'closed'> {
  const state = await firstRunState(db, token, now);
  if (state !== 'open') return state;
  const shown = { termsVersion: input.termsVersion, privacyVersion: input.privacyVersion };
  const legal = await loadLegalSettings(db);
  if (isConsentActive(legal)) {
    if (input.accept !== true) return { accept: ACCEPT_MESSAGE } as Record<string, string>;
    if (!shownVersionsMatch(legal, shown)) return { accept: CONSENT_CHANGED_MESSAGE } as Record<string, string>;
  }
  const errors = firstRunErrors(input);
  if (Object.keys(errors).length) return errors;
  const passwordHash = await hashPassword(input.password);
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(5151, 4)`.execute(trx);
    // Checked again under the lock: two people holding the same link can't both create an admin.
    const again = await firstRunState(trx, token, now);
    if (again !== 'open') return again;
    const txLegal = await loadLegalSettings(trx);
    if (isConsentActive(txLegal)) {
      if (input.accept !== true) return { accept: ACCEPT_MESSAGE } as Record<string, string>;
      if (!shownVersionsMatch(txLegal, shown)) return { accept: CONSENT_CHANGED_MESSAGE } as Record<string, string>;
    }
    const name = input.workspace.trim();
    const timezone = canonicalTimezone(input.timezone.trim()) ?? input.timezone.trim();
    if ((await sql`select 1 from workspace where slug = ${slugify(name)}`.execute(trx)).rows.length)
      return { workspace: 'A workspace with this name already exists. Choose another name.' };
    const ws = (await sql<{ id: string }>`insert into workspace (name, slug) values (${name}, ${slugify(name)}) returning id`.execute(trx)).rows[0]!;
    const user = (await sql<{ id: string }>`insert into app_user (workspace_id, handle, is_admin)
      values (${ws.id}, ${`reader-${randomUUID()}`}, true) returning id`.execute(trx)).rows[0]!;
    await sql`insert into membership (workspace_id, user_id, role) values (${ws.id}, ${user.id}, 'owner')`.execute(trx);
    const email = input.email.trim();
    await sql`insert into login_identity (user_id, email, normalized_email, password_hash, password_changed_at, email_verified_at)
      values (${user.id}, ${email}, ${normalizeEmail(email)}, ${passwordHash}, now(), now())`.execute(trx);
    if (isConsentActive(txLegal)) await recordConsents(trx, user.id, activeLegalDocuments(txLegal));
    await sql`delete from waitlist_entry where email = ${normalizeEmail(email)}`.execute(trx);
    await sql`insert into workspace_setting (workspace_id, key, value)
      values (${ws.id}, 'edition.timezone', ${JSON.stringify(timezone)}::jsonb)`.execute(trx);
    await initializeSchedule(trx, ws.id, now);
    await initializeBilling(trx, ws.id, now);
    await sql`delete from instance_setting where key = ${SETUP_KEY}`.execute(trx);
    return newSession(trx, user.id);
  });
}
