/** Narrow lf_system boundary for identities, one-time links and web sessions.
 * Session ownership is always resolved here, never accepted from a form.
 * API tokens deliberately use the separate auth.ts module.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from './db/types.ts';
import { hashToken } from './tokens.ts';
import { DUMMY_HASH, hashPassword, needsRehash, normalizeEmail, passwordError, verifyPassword } from './passwords.ts';
import { quotasFeatureValue } from './quotas.ts';
import { billingEnabledFrom } from './billing/config.ts';
import { suspendAccount } from './console/actions.ts';
import { activeLegalDocuments, isConsentActive, loadLegalSettings } from './legal/settings.ts';
import { ACCEPT_MESSAGE, CONSENT_CHANGED_MESSAGE, recordConsents, shownVersionsMatch } from './legal/consent.ts';

export const LOGIN_ERROR = 'Email or password is incorrect.';
export const SUSPENDED_ERROR = 'This account is suspended. Contact the operator.';
export type LoginOutcome = { ok: true; session: NewSession } | { ok: false; reason: 'invalid' | 'suspended' };
export interface Session {
  id: string; userId: string; workspaceId: string; csrfSecret: string;
  /** For showing admin links only; admin actions check the database again. */
  isAdmin?: boolean;
  /** Whether quotas are on, resolved with the session so pages need no extra feature read. */
  quotas?: boolean;
  /** Whether billing is on (hosted feature and both Stripe keys), for showing the Billing link. */
  billing?: boolean;
  /** Whether the account's email address is verified. */
  emailVerified?: boolean;
}
export interface NewSession { token: string; session: Session }
interface Identity {
  user_id: string; email: string; password_hash: string | null;
  disabled_at: Date | null; failed_attempts: number; next_allowed_at: Date | null;
}
export interface Flash {
  message?: string;
  errors?: Record<string, string>;
  values?: Record<string, string>;
  results?: Array<{ title: string; status: string }>;
  previewDay?: string;
  /** When a reload lands on an anchor, render the visible notice inside this section id. */
  section?: string;
}
export interface FeedDraft { choices: Array<{url: string; title: string}>; expires: number }

const randomToken = () => randomBytes(32).toString('base64url');

export async function newSession(db: Kysely<Database>, userId: string): Promise<NewSession> {
  const member = (await sql<{ workspace_id: string; email_verified: boolean }>`select m.workspace_id,
      (l.email_verified_at is not null) as email_verified
    from membership m join app_user u on u.id=m.user_id and u.workspace_id=m.workspace_id
    join login_identity l on l.user_id=m.user_id
    where m.user_id=${userId} order by m.created_at limit 1`.execute(db)).rows[0];
  if (!member) throw new Error('Account has no workspace.');
  const token = randomToken(); const csrfSecret = randomToken();
  const row = (await sql<{id: string}>`insert into user_session(user_id,workspace_id,token_hash,csrf_secret)
    values (${userId},${member.workspace_id},${hashToken(token)},${csrfSecret}) returning id`.execute(db)).rows[0]!;
  return { token, session: { id: row.id, userId, workspaceId: member.workspace_id, csrfSecret, emailVerified: member.email_verified } };
}

export function createLoginAuth(systemDb: Kysely<Database>, verify = verifyPassword) {
  const attempt = async (email: string, password: string): Promise<LoginOutcome> =>
    systemDb.transaction().execute(async db => {
      const row = (await sql<Identity>`select * from login_identity
        where normalized_email=${normalizeEmail(email)} for update`.execute(db)).rows[0];
      const valid = await verify(password, row?.password_hash ?? DUMMY_HASH);
      if (!row || (row.next_allowed_at && row.next_allowed_at.getTime() > Date.now())) {
        return { ok: false as const, reason: 'invalid' as const };
      }
      if (row.disabled_at) {
        return valid && row.password_hash
          ? { ok: false as const, reason: 'suspended' as const }
          : { ok: false as const, reason: 'invalid' as const };
      }
      if (!valid || !row.password_hash) {
        const seconds = Math.min(900, 2 ** Math.min(row.failed_attempts, 10));
        await sql`update login_identity set failed_attempts=failed_attempts+1,
          next_allowed_at=now()+${seconds}*interval '1 second',updated_at=now()
          where user_id=${row.user_id}`.execute(db);
        return { ok: false as const, reason: 'invalid' as const };
      }
      const updated = needsRehash(row.password_hash) ? await hashPassword(password) : row.password_hash;
      await sql`update login_identity set failed_attempts=0,next_allowed_at=null,
        password_hash=${updated},updated_at=now() where user_id=${row.user_id}`.execute(db);
      return { ok: true as const, session: await newSession(db, row.user_id) };
    });
  return {
    async setDraft(session: Session, draft: FeedDraft): Promise<void> {
      await sql`update user_session set draft=${JSON.stringify(draft)}::jsonb where id=${session.id}`.execute(systemDb);
    },
    async getDraft(session: Session): Promise<FeedDraft | null> {
      const row = (await sql<{draft: FeedDraft | null}>`select draft from user_session where id=${session.id}`.execute(systemDb)).rows[0];
      return row?.draft && row.draft.expires > Date.now() ? row.draft : null;
    },
    /** Sign-in with the reason kept for the web page: a suspended account gets a plain message. */
    loginAttempt: attempt,
    async login(email: string, password: string): Promise<NewSession | null> {
      const outcome = await attempt(email, password);
      return outcome.ok ? outcome.session : null;
    },
    /** Whether a session cookie belongs to an account that is currently suspended (for console 403s). */
    async isSuspendedSession(token: string | undefined): Promise<boolean> {
      if (!token || !/^[\w-]{43}$/.test(token)) return false;
      const row = (await sql<{ one: number }>`select 1 as one from user_session s
        join login_identity l on l.user_id = s.user_id
        where s.token_hash = ${hashToken(token)} and l.disabled_at is not null limit 1`.execute(systemDb)).rows[0];
      return Boolean(row);
    },
    async setupInfo(token: string): Promise<{email: string} | null> {
      return (await sql<{email: string}>`select l.email from setup_token t
        join login_identity l on l.user_id=t.user_id
        where t.token_hash=${hashToken(token)} and t.purpose in ('setup','reset')
        and t.used_at is null and t.expires_at>now()
        and l.disabled_at is null`.execute(systemDb)).rows[0] ?? null;
    },
    async verifyEmailInfo(token: string): Promise<{email: string} | null> {
      return (await sql<{email: string}>`select l.email from setup_token t
        join login_identity l on l.user_id=t.user_id
        where t.token_hash=${hashToken(token)} and t.purpose='verify'
        and t.used_at is null and t.expires_at>now() and l.disabled_at is null`.execute(systemDb)).rows[0] ?? null;
    },
    async passwordResetInfo(token: string): Promise<{email: string} | null> {
      return (await sql<{email: string}>`select l.email from setup_token t
        join login_identity l on l.user_id=t.user_id
        where t.token_hash=${hashToken(token)} and t.purpose='password_reset'
        and t.used_at is null and t.expires_at>now() and l.disabled_at is null`.execute(systemDb)).rows[0] ?? null;
    },
    async finishSetup(token: string, password: string, opts: { accept?: boolean; termsVersion?: string; privacyVersion?: string; now?: Date } = {}): Promise<NewSession | string> {
      return systemDb.transaction().execute(async db => {
        // All password/session operations lock identity first to serialize reset,
        // login and disable without letting a concurrent login escape revocation.
        const row = (await sql<Identity>`select l.* from login_identity l join setup_token t on t.user_id=l.user_id
          where t.token_hash=${hashToken(token)} and t.purpose in ('setup','reset') for update of l`.execute(db)).rows[0];
        if (!row || row.disabled_at) return 'This link is invalid, expired, or already used.';
        const active = (await sql`select id from setup_token where token_hash=${hashToken(token)}
          and purpose in ('setup','reset') and used_at is null and expires_at>now() for update`.execute(db)).rows[0];
        if (!active) return 'This link is invalid, expired, or already used.';
        const legal = await loadLegalSettings(db);
        if (isConsentActive(legal)) {
          if (opts.accept !== true) return ACCEPT_MESSAGE;
          if (!shownVersionsMatch(legal, { termsVersion: opts.termsVersion, privacyVersion: opts.privacyVersion })) return CONSENT_CHANGED_MESSAGE;
        }
        const error = passwordError(password, row.email);
        if (error) return error;
        await sql`update login_identity set password_hash=${await hashPassword(password)},password_changed_at=now(),
          failed_attempts=0,next_allowed_at=null,updated_at=now() where user_id=${row.user_id}`.execute(db);
        await sql`update setup_token set used_at=now() where user_id=${row.user_id} and used_at is null
          and purpose in ('setup','reset','password_reset')`.execute(db);
        await sql`update user_session set revoked_at=now() where user_id=${row.user_id} and revoked_at is null`.execute(db);
        if (isConsentActive(legal)) await recordConsents(db, row.user_id, activeLegalDocuments(legal), opts.now);
        return newSession(db, row.user_id);
      });
    },
    async finishEmailVerification(token: string): Promise<'ok' | string> {
      return systemDb.transaction().execute(async db => {
        const row = (await sql<Identity>`select l.* from login_identity l join setup_token t on t.user_id=l.user_id
          where t.token_hash=${hashToken(token)} and t.purpose='verify' for update of l`.execute(db)).rows[0];
        if (!row || row.disabled_at) return 'This link is invalid, expired, or already used.';
        const active = (await sql`select id from setup_token where token_hash=${hashToken(token)}
          and purpose='verify' and used_at is null and expires_at>now() for update`.execute(db)).rows[0];
        if (!active) return 'This link is invalid, expired, or already used.';
        await sql`update login_identity set email_verified_at=coalesce(email_verified_at,now()),updated_at=now()
          where user_id=${row.user_id}`.execute(db);
        await sql`update setup_token set used_at=now() where user_id=${row.user_id} and used_at is null
          and purpose='verify'`.execute(db);
        return 'ok';
      });
    },
    async finishPasswordReset(token: string, password: string): Promise<NewSession | string> {
      return systemDb.transaction().execute(async db => {
        const row = (await sql<Identity>`select l.* from login_identity l join setup_token t on t.user_id=l.user_id
          where t.token_hash=${hashToken(token)} and t.purpose='password_reset' for update of l`.execute(db)).rows[0];
        if (!row || row.disabled_at) return 'This link is invalid, expired, or already used.';
        const active = (await sql`select id from setup_token where token_hash=${hashToken(token)}
          and purpose='password_reset' and used_at is null and expires_at>now() for update`.execute(db)).rows[0];
        if (!active) return 'This link is invalid, expired, or already used.';
        const error = passwordError(password, row.email);
        if (error) return error;
        await sql`update login_identity set password_hash=${await hashPassword(password)},password_changed_at=now(),
          failed_attempts=0,next_allowed_at=null,updated_at=now(),
          email_verified_at=coalesce(email_verified_at,now()) where user_id=${row.user_id}`.execute(db);
        await sql`update setup_token set used_at=now() where user_id=${row.user_id} and used_at is null
          and purpose in ('setup','reset','password_reset')`.execute(db);
        await sql`update user_session set revoked_at=now() where user_id=${row.user_id} and revoked_at is null`.execute(db);
        // The link does not sign the reader in; submitting the new password does.
        return newSession(db, row.user_id);
      });
    },
    async resolve(token: string | undefined): Promise<Session | null> {
      if (!token || !/^[\w-]{43}$/.test(token)) return null;
      const row = (await sql<{id: string; user_id: string; workspace_id: string; csrf_secret: string; is_admin: boolean; quotas_setting: unknown; billing_setting: unknown; email_verified: boolean}>`
        update user_session s set last_seen_at=now(),idle_expires_at=least(now()+interval '14 days',absolute_expires_at)
        from login_identity l, app_user u left join instance_setting qs on qs.key='feature.quotas'
          left join instance_setting bs on bs.key='feature.billing'
        where s.token_hash=${hashToken(token)} and s.user_id=l.user_id and u.id=s.user_id
          and l.disabled_at is null and s.revoked_at is null
          and s.idle_expires_at>now() and s.absolute_expires_at>now()
          and exists(select 1 from membership m where m.user_id=s.user_id and m.workspace_id=s.workspace_id)
        returning s.id,s.user_id,s.workspace_id,s.csrf_secret,u.is_admin,qs.value as quotas_setting,
          bs.value as billing_setting,(l.email_verified_at is not null) as email_verified`.execute(systemDb)).rows[0];
      if (!row) return null;
      const quotas = quotasFeatureValue(row.quotas_setting);
      const billing = billingEnabledFrom(row.billing_setting);
      return { id: row.id, userId: row.user_id, workspaceId: row.workspace_id, csrfSecret: row.csrf_secret,
        isAdmin: row.is_admin, quotas, billing, emailVerified: row.email_verified };
    },
    async revoke(session: Session): Promise<void> {
      await sql`update user_session set revoked_at=now() where id=${session.id}`.execute(systemDb);
    },
    async changePassword(session: Session, current: string, password: string): Promise<NewSession | string> {
      return systemDb.transaction().execute(async db => {
        const row = (await sql<Identity>`select * from login_identity where user_id=${session.userId} for update`.execute(db)).rows[0];
        const active = (await sql`select id from user_session where id=${session.id} and user_id=${session.userId}
          and revoked_at is null and idle_expires_at>now() and absolute_expires_at>now()`.execute(db)).rows[0];
        if (!active) return LOGIN_ERROR;
        if (!row || row.disabled_at || !await verify(current, row.password_hash ?? DUMMY_HASH)) return LOGIN_ERROR;
        const error = passwordError(password, row.email);
        if (error) return error;
        await sql`update login_identity set password_hash=${await hashPassword(password)},password_changed_at=now(),
          updated_at=now() where user_id=${session.userId}`.execute(db);
        await sql`update user_session set revoked_at=now() where user_id=${session.userId} and revoked_at is null`.execute(db);
        await sql`update setup_token set used_at=now() where user_id=${session.userId} and used_at is null
          and purpose in ('setup','reset','password_reset')`.execute(db);
        return newSession(db, session.userId);
      });
    },
    async flash(session: Session, value: Flash): Promise<void> {
      await sql`update user_session set flash=${JSON.stringify(value)}::jsonb where id=${session.id}`.execute(systemDb);
    },
    async takeFlash(session: Session): Promise<Flash> {
      return systemDb.transaction().execute(async db => {
        const row = (await sql<{flash: Flash | null}>`select flash from user_session where id=${session.id} for update`.execute(db)).rows[0];
        await sql`update user_session set flash=null where id=${session.id}`.execute(db);
        return row?.flash ?? {};
      });
    },
  };
}
export type LoginAuth = ReturnType<typeof createLoginAuth>;

export async function inviteUser(db: Kysely<Database>, workspace: string, email: string): Promise<string> {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.length > 320) throw new Error('Enter a valid email address.');
  const ws = (await sql<{id: string; is_demo: boolean}>`select id, is_demo from workspace where slug=${workspace} or id::text=${workspace} for update`.execute(db)).rows[0];
  if (!ws) throw new Error('Workspace not found.');
  if (ws.is_demo) throw new Error('That is the demo workspace. It has no sign-in.');
  const existing = (await sql`select user_id from login_identity where normalized_email=${normalizeEmail(email)}`.execute(db)).rows[0];
  if (existing) throw new Error('Login already exists. Use users reset-link.');
  const users = (await sql<{id: string}>`select u.id from app_user u
    where u.workspace_id=${ws.id} and not exists(select 1 from login_identity l where l.user_id=u.id)`.execute(db)).rows;
  let userId = users.length === 1 ? users[0]!.id : undefined;
  if (!userId) {
    userId = (await sql<{id: string}>`insert into app_user(workspace_id,handle) values (${ws.id},${`reader-${randomUUID()}`}) returning id`.execute(db)).rows[0]!.id;
    await sql`insert into membership(workspace_id,user_id,role) values (${ws.id},${userId},'owner')`.execute(db);
  }
  await sql`insert into login_identity(user_id,email,normalized_email,email_verified_at) values (${userId},${email},${normalizeEmail(email)},now())`.execute(db);
  await sql`delete from waitlist_entry where email = ${normalizeEmail(email)}`.execute(db);
  // An instance without an admin gets one: the first account created, from the CLI or the setup page.
  await sql`select pg_advisory_xact_lock(5151, 4)`.execute(db);
  await sql`update app_user set is_admin=true where id=${userId} and not exists(select 1 from app_user where is_admin)`.execute(db);
  return issueSetupToken(db, userId, 'setup');
}

export type TokenPurpose = 'setup' | 'reset' | 'verify' | 'password_reset' | 'waitlist_confirm' | 'waitlist_invite';
export interface LinkTokenOptions { revokeOthers?: boolean; token?: string; expiresAt?: Date }

/**
 * Store a one-time link token. Only its hash is kept. Operator-issued links (CLI setup/reset)
 * revoke older setup/reset links by default; mail-issued links pass `revokeOthers: false`. Using
 * a token invalidates the others of its kind.
 */
export async function createLinkToken(db: Kysely<Database>,
  subject: { userId: string } | { waitlistEntryId: string }, purpose: TokenPurpose,
  options: LinkTokenOptions = {}): Promise<{ id: string; token: string }> {
  const token = options.token ?? randomToken();
  const existing = (await sql<{ id: string }>`select id from setup_token where token_hash=${hashToken(token)}`.execute(db)).rows[0];
  if (existing) return { id: existing.id, token };
  const userId = 'userId' in subject ? subject.userId : null;
  const waitlistEntryId = 'waitlistEntryId' in subject ? subject.waitlistEntryId : null;
  if (options.revokeOthers !== false) {
    // Operator-issued setup/reset links revoke each other; any other purpose revokes its own kind.
    const revokePurposes = purpose === 'setup' || purpose === 'reset' ? ['setup', 'reset'] : [purpose];
    if (userId) await sql`update setup_token set used_at=now() where user_id=${userId} and used_at is null
      and purpose = any(${revokePurposes}::text[])`.execute(db);
    if (waitlistEntryId) await sql`update setup_token set used_at=now() where waitlist_entry_id=${waitlistEntryId} and used_at is null
      and purpose = any(${revokePurposes}::text[])`.execute(db);
  }
  const expiresAt = options.expiresAt ?? null;
  const row = (await sql<{ id: string }>`insert into setup_token(user_id,waitlist_entry_id,token_hash,purpose,expires_at)
    values (${userId},${waitlistEntryId},${hashToken(token)},${purpose},
      coalesce(${expiresAt}::timestamptz, now()+interval '24 hours')) returning id`.execute(db)).rows[0]!;
  return { id: row.id, token };
}
export async function createSetupToken(db: Kysely<Database>, userId: string, purpose: 'setup' | 'reset',
  options: LinkTokenOptions = {}): Promise<{ id: string; token: string }> {
  return createLinkToken(db, { userId }, purpose, options);
}
export async function issueSetupToken(db: Kysely<Database>, userId: string, purpose: 'setup' | 'reset',
  options: LinkTokenOptions = {}): Promise<string> {
  return (await createSetupToken(db, userId, purpose, options)).token;
}
export async function resetLink(db: Kysely<Database>, email: string): Promise<string> {
  const row = (await sql<{user_id: string}>`select user_id from login_identity
    where normalized_email=${normalizeEmail(email)} and disabled_at is null for update`.execute(db)).rows[0];
  if (!row) throw new Error('Active login not found.');
  return issueSetupToken(db, row.user_id, 'reset');
}
export async function promoteAdmin(db: Kysely<Database>, email: string): Promise<void> {
  const row = (await sql<{ user_id: string }>`update app_user set is_admin = true, updated_at = now()
    where id = (select user_id from login_identity where normalized_email = ${normalizeEmail(email)} and disabled_at is null)
    returning id as user_id`.execute(db)).rows[0];
  if (!row) throw new Error('Active login not found.');
}
/**
 * `lf users disable` stays as the shell name for suspending an account: it calls the same mechanism
 * as the operator console (`disabled_at` on the sign-in identity, sessions revoked, tokens and
 * schedules refused while disabled), so there is only one suspension state.
 */
export async function disableLogin(db: Kysely<Database>, email: string): Promise<void> {
  const existing = (await sql<{ user_id: string }>`
    select user_id from login_identity where normalized_email=${normalizeEmail(email)}
  `.execute(db)).rows[0];
  if (!existing) throw new Error('Login not found.');
  const result = await suspendAccount(db, existing.user_id, { source: 'cli' });
  if (!result.ok) {
    if (result.error === 'last-admin') {
      throw new Error('This is the last active instance admin and cannot be disabled. Make another account the instance admin first.');
    }
    throw new Error('Login not found.');
  }
}
export async function listLogins(db: Kysely<Database>, workspace: string) {
  return (await sql`select u.handle,l.email,l.password_changed_at,l.disabled_at from workspace w
    join app_user u on u.workspace_id=w.id left join login_identity l on l.user_id=u.id
    where w.slug=${workspace} or w.id::text=${workspace} order by u.created_at`.execute(db)).rows;
}
