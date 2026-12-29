import { randomBytes, randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { normalizeEmail, passwordError, hashPassword } from '../passwords.ts';
import { validMailAddress, MAIL_NOT_CONFIGURED, resolveMailSettings } from '../mail/settings.ts';
import {
  MailInputError, MailNotConfiguredError, MailRateLimitError, queueMail, queueMailInTransaction,
} from '../mail/send.ts';
import { initializeSchedule } from '../instance/features.ts';
import { initializeBilling } from '../billing/state.ts';
import { instanceHasAdmin, InstanceNotSetUpError, signupGlobalHourlyLimit, UNVERIFIED_ACCOUNT_PURGE_DAYS, VERIFICATION_RESEND_COOLDOWN_MS } from './settings.ts';
import { recordLimitHit, SIGNUP_CAP_HIT } from '../instance/limit-hits.ts';
import { deleteAccount } from '../account/delete.ts';
import { lockValidInvite, waitlistInviteInfo, WaitlistInviteError } from './waitlist.ts';
import { activeLegalDocuments, isConsentActive, loadLegalSettings } from '../legal/settings.ts';
import { ACCEPT_MESSAGE, CONSENT_CHANGED_MESSAGE, recordConsents, shownVersionsMatch } from '../legal/consent.ts';

export const SIGNUP_RESPONSE = 'Check your inbox. We’ve sent a message to that address.';
export const RESET_RESPONSE = "If that address has an account, we've sent a link.";
export const WAITLIST_RESPONSE = 'Check your inbox to confirm your address.';

export class SignupLimitError extends Error {
  constructor() {
    super('Signup is temporarily limited. Try again in an hour.');
    this.name = 'SignupLimitError';
  }
}

export class SignupFieldError extends Error {
  readonly field: 'email' | 'password' | 'accept' | 'invite';
  constructor(field: 'email' | 'password' | 'accept' | 'invite', message: string) {
    super(message);
    this.name = 'SignupFieldError';
    this.field = field;
  }
}

export interface SignupInput {
  email: string;
  password: string;
  inviteToken?: string;
  accept?: boolean;
  termsVersion?: string;
  privacyVersion?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SignupResult { created: boolean; userId?: string }

/**
 * Create a self-serve account with its own personal workspace. Existing addresses are never
 * revealed: the response is the same and the address gets the "already have an account" mail.
 */
export async function signUpAccount(db: Kysely<Database>, input: SignupInput): Promise<SignupResult> {
  const env = input.env ?? process.env;
  const rawEmail = input.email.trim();
  if (!validMailAddress(rawEmail)) throw new SignupFieldError('email', 'Enter a valid email address.');
  const shown = { termsVersion: input.termsVersion, privacyVersion: input.privacyVersion };
  const legal = await loadLegalSettings(db);
  if (isConsentActive(legal)) {
    if (input.accept !== true) throw new SignupFieldError('accept', ACCEPT_MESSAGE);
    if (!shownVersionsMatch(legal, shown)) throw new SignupFieldError('accept', CONSENT_CHANGED_MESSAGE);
  }
  const passwordProblem = passwordError(input.password, rawEmail);
  if (passwordProblem) throw new SignupFieldError('password', passwordProblem);
  const mail = await resolveMailSettings(db, env);
  if (!mail.config) throw new MailNotConfiguredError(mail.problem ?? MAIL_NOT_CONFIGURED);
  if (!await instanceHasAdmin(db)) throw new InstanceNotSetUpError();
  const email = normalizeEmail(rawEmail);
  const inviteToken = input.inviteToken?.trim() ?? '';
  if (inviteToken) {
    const info = await waitlistInviteInfo(db, inviteToken);
    if (!info) throw new SignupFieldError('invite', 'This invitation link is invalid, expired, or already used.');
    if (info.email !== email) throw new SignupFieldError('email', 'Use the address this invitation was sent to.');
  }
  // Hash before looking the address up, so a known and an unknown address take about the same time.
  const passwordHash = await hashPassword(input.password);
  let result: SignupResult;
  try {
    result = await db.transaction().execute(async trx => {
      await sql`select pg_advisory_xact_lock(5151, 13)`.execute(trx);
      // Snapshot the published versions inside the creating transaction, so the record matches
      // the acceptance even if the operator publishes a new version at the same time.
      const txLegal = await loadLegalSettings(trx);
      if (isConsentActive(txLegal)) {
        if (input.accept !== true) throw new SignupFieldError('accept', ACCEPT_MESSAGE);
        if (!shownVersionsMatch(txLegal, shown)) throw new SignupFieldError('accept', CONSENT_CHANGED_MESSAGE);
      }
      let invite: { entryId: string; email: string } | null = null;
      if (inviteToken) {
        try { invite = await lockValidInvite(trx, inviteToken, email); }
        catch (error) {
          if (error instanceof WaitlistInviteError) {
            throw new SignupFieldError(error.reason === 'email' ? 'email' : 'invite', error.message);
          }
          throw error;
        }
      }
      // A valid invitation is single-use, email-bound and operator-issued, so it skips the flood brake.
      if (!invite) {
        const limit = await signupGlobalHourlyLimit(trx, env);
        const recent = Number((await sql<{ n: number }>`
          select count(*)::int as n
          from login_identity l
          join app_user u on u.id = l.user_id
          join workspace w on w.id = u.workspace_id
          where l.self_registered and l.created_at > now() - interval '1 hour' and not w.is_demo
        `.execute(trx)).rows[0]?.n ?? 0);
        if (recent >= limit) throw new SignupLimitError();
      }
      const existing = (await sql<{ user_id: string; disabled_at: Date | null; email_verified_at: Date | null }>`
        select user_id, disabled_at, email_verified_at from login_identity where normalized_email = ${email}
      `.execute(trx)).rows[0];
      if (existing) {
        if (!existing.disabled_at) {
          if (invite && !existing.email_verified_at) {
            // A consumed invite proves mailbox control, like a password reset: set the new password,
            // verify the address and revoke every session and setup token for the account.
            await sql`update login_identity set password_hash = ${passwordHash}, password_changed_at = now(),
              failed_attempts = 0, next_allowed_at = null, updated_at = now(),
              email_verified_at = coalesce(email_verified_at, now()) where user_id = ${existing.user_id}`.execute(trx);
            await sql`update user_session set revoked_at = now() where user_id = ${existing.user_id} and revoked_at is null`.execute(trx);
            await sql`update setup_token set used_at = now() where user_id = ${existing.user_id} and used_at is null`.execute(trx);
            await sql`delete from waitlist_entry where email = ${email}`.execute(trx);
            if (isConsentActive(txLegal)) await recordConsents(trx, existing.user_id, activeLegalDocuments(txLegal));
          } else {
            try { await queueMailInTransaction(trx, { kind: 'account-exists', userId: existing.user_id }, { env }); }
            catch (error) { if (!(error instanceof MailRateLimitError || error instanceof MailInputError)) throw error; }
          }
        }
        return { created: false };
      }
      const short = randomBytes(6).toString('hex');
      const workspace = (await sql<{ id: string }>`
        insert into workspace(name, slug) values ('My workspace', ${`reader-${short}`}) returning id
      `.execute(trx)).rows[0]!;
      const user = (await sql<{ id: string }>`
        insert into app_user(workspace_id, handle, is_admin) values (${workspace.id}, ${`reader-${randomUUID()}`}, false) returning id
      `.execute(trx)).rows[0]!;
      await sql`insert into membership(workspace_id, user_id, role) values (${workspace.id}, ${user.id}, 'owner')`.execute(trx);
      await sql`insert into login_identity(user_id, email, normalized_email, password_hash, password_changed_at, email_verified_at, self_registered)
        values (${user.id}, ${rawEmail}, ${email}, ${passwordHash}, now(),
          ${invite ? new Date() : null}::timestamptz, true)`.execute(trx);
      if (isConsentActive(txLegal)) await recordConsents(trx, user.id, activeLegalDocuments(txLegal));
      await initializeSchedule(trx, workspace.id);
      await initializeBilling(trx, workspace.id);
      // An account for this address replaces any waitlist entry for it (and an invitation being used).
      await sql`delete from waitlist_entry where email = ${email}`.execute(trx);
      if (!invite) {
        try { await queueMailInTransaction(trx, { kind: 'verification', userId: user.id }, { env }); }
        catch (error) { if (!(error instanceof MailRateLimitError)) throw error; }
      }
      return { created: true, userId: user.id };
    });
  } catch (error) {
    if (error instanceof SignupLimitError) await recordLimitHit(db, SIGNUP_CAP_HIT).catch(() => {});
    throw error;
  }
  return result;
}

export type ResendOutcome = 'sent' | 'already-verified' | 'cooldown' | 'rate-limited' | 'inactive' | 'not-configured';

/** Resend the verification mail for a signed-in account. Enforces the per-account cooldown and #18's mail limit. */
export async function resendVerificationEmail(db: Kysely<Database>, userId: string, opts: { env?: NodeJS.ProcessEnv; now?: Date } = {}): Promise<ResendOutcome> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const mail = await resolveMailSettings(db, env);
  if (!mail.config) return 'not-configured';
  return db.transaction().execute(async trx => {
    const row = (await sql<{ disabled_at: Date | null; email_verified_at: Date | null; last_verification_mail_at: Date | null }>`
      select disabled_at, email_verified_at, last_verification_mail_at from login_identity where user_id = ${userId} for update
    `.execute(trx)).rows[0];
    if (!row || row.disabled_at) return 'inactive';
    if (row.email_verified_at) return 'already-verified';
    if (row.last_verification_mail_at && now.getTime() - row.last_verification_mail_at.getTime() < VERIFICATION_RESEND_COOLDOWN_MS) {
      return 'cooldown';
    }
    try {
      await queueMailInTransaction(trx, { kind: 'verification', userId }, { env });
    } catch (error) {
      if (error instanceof MailRateLimitError) return 'rate-limited';
      if (error instanceof MailNotConfiguredError) return 'not-configured';
      if (error instanceof MailInputError) return 'inactive';
      throw error;
    }
    await sql`update login_identity set last_verification_mail_at = ${now}, updated_at = now() where user_id = ${userId}`.execute(trx);
    return 'sent';
  });
}

/** Public resend request: queue a verification link for a known unverified address, never reveal which. */
export async function requestVerificationByEmail(db: Kysely<Database>, rawEmail: string, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const mail = await resolveMailSettings(db, env);
  if (!mail.config) throw new MailNotConfiguredError(mail.problem ?? MAIL_NOT_CONFIGURED);
  const email = normalizeEmail(rawEmail);
  const row = (await sql<{ user_id: string }>`
    select user_id from login_identity where normalized_email = ${email} and disabled_at is null
  `.execute(db)).rows[0];
  if (!row) return;
  await resendVerificationEmail(db, row.user_id, { env });
}

/** Ask for a password reset link. Always answers the same; only a known active address receives mail. */
export async function requestPasswordReset(db: Kysely<Database>, rawEmail: string, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const mail = await resolveMailSettings(db, env);
  if (!mail.config) throw new MailNotConfiguredError(mail.problem ?? MAIL_NOT_CONFIGURED);
  const email = normalizeEmail(rawEmail);
  const row = (await sql<{ user_id: string }>`
    select user_id from login_identity where normalized_email = ${email} and disabled_at is null
  `.execute(db)).rows[0];
  if (!row) return;
  try { await queueMail(db, { kind: 'password-reset', userId: row.user_id }, { env }); }
  catch (error) {
    if (error instanceof MailRateLimitError || error instanceof MailInputError) return;
    throw error;
  }
}

/** Delete self-serve accounts that never verified their address after the retention window. */
export async function purgeUnverifiedAccounts(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const rows = (await sql<{ user_id: string }>`
    select l.user_id from login_identity l join app_user u on u.id = l.user_id
    join workspace w on w.id = u.workspace_id
    where l.self_registered and l.email_verified_at is null
      and l.created_at < ${now}::timestamptz - make_interval(days => ${UNVERIFIED_ACCOUNT_PURGE_DAYS})
      and not u.is_admin and not w.is_demo
    order by l.created_at, l.user_id limit 1000
  `.execute(db)).rows;
  let purged = 0;
  for (const row of rows) {
    const result = await deleteAccount(db, row.user_id, { now });
    if (result.ok) purged++;
  }
  return purged;
}
