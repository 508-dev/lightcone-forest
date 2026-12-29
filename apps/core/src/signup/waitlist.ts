import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database, WaitlistEntry } from '../db/types.ts';
import { normalizeEmail } from '../passwords.ts';
import { hashToken } from '../tokens.ts';
import { MAIL_NOT_CONFIGURED, resolveMailSettings, validMailAddress } from '../mail/settings.ts';
import {
  MailInputError, MailNotConfiguredError, MailRateLimitError, queueMailInTransaction,
} from '../mail/send.ts';
import { logAdminAction, type ConsoleSource } from '../console/actions.ts';
import { mailCapHit, recordLimitHit } from '../instance/limit-hits.ts';
import { instanceHasAdmin, InstanceNotSetUpError } from './settings.ts';
import { waitlistRemovalToken } from './tokens.ts';

export const WAITLIST_UNCONFIRMED_DAYS = 7;
export const WAITLIST_CONFIRMED_MONTHS = 12;
export const WAITLIST_INVITE_HOURS = 7 * 24;

export interface WaitlistRow {
  id: string;
  email: string;
  created_at: Date;
  confirmed_at: Date | null;
  invited_at: Date | null;
}

export class WaitlistInviteError extends Error {
  readonly reason: 'invalid' | 'email';
  constructor(reason: 'invalid' | 'email') {
    super(reason === 'email' ? 'Use the address this invitation was sent to.' : 'This invitation link is invalid, expired, or already used.');
    this.name = 'WaitlistInviteError';
    this.reason = reason;
  }
}

export class WaitlistInputError extends Error {
  constructor(message: string) { super(message); this.name = 'WaitlistInputError'; }
}

/** Add an unconfirmed waitlist entry and send the double opt-in mail. Same answer for a known address. */
export async function joinWaitlist(db: Kysely<Database>, rawEmail: string, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<'sent' | 'confirmed' | 'rate-limited'> {
  const raw = rawEmail.trim();
  if (!validMailAddress(raw)) throw new WaitlistInputError('Enter a valid email address.');
  const email = normalizeEmail(raw);
  const env = opts.env ?? process.env;
  const mail = await resolveMailSettings(db, env);
  if (!mail.config) throw new MailNotConfiguredError(mail.problem ?? MAIL_NOT_CONFIGURED);
  if (!await instanceHasAdmin(db)) throw new InstanceNotSetUpError();
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`waitlist:${email}`}, 43))`.execute(trx);
    const existing = (await sql<{ id: string; confirmed_at: Date | null }>`
      select id, confirmed_at from waitlist_entry where email = ${email} for update
    `.execute(trx)).rows[0];
    if (existing?.confirmed_at) return 'confirmed';
    let id = existing?.id;
    if (!id) {
      id = randomUUID();
      const nonce = randomUUID();
      const removalToken = waitlistRemovalToken(nonce, env);
      await sql`insert into waitlist_entry(id, email, removal_nonce, removal_token_hash)
        values (${id}, ${email}, ${nonce}, ${hashToken(removalToken)})`.execute(trx);
    }
    // Keep the unconfirmed entry even when a mail cap suppresses the confirmation, so it can be resent.
    try {
      await queueMailInTransaction(trx, { kind: 'waitlist-confirm', waitlistEntryId: id }, { env });
      return 'sent';
    } catch (error) {
      if (error instanceof MailRateLimitError) return 'rate-limited';
      throw error;
    }
  });
}

export async function waitlistConfirmInfo(db: Kysely<Database>, token: string): Promise<{ email: string } | null> {
  return (await sql<{ email: string }>`
    select w.email from setup_token t join waitlist_entry w on w.id = t.waitlist_entry_id
    where t.token_hash = ${hashToken(token)} and t.purpose = 'waitlist_confirm'
      and t.used_at is null and t.expires_at > now()
  `.execute(db)).rows[0] ?? null;
}

export async function finishWaitlistConfirm(db: Kysely<Database>, token: string): Promise<boolean> {
  return db.transaction().execute(async trx => {
    const row = (await sql<{ id: string; waitlist_entry_id: string | null }>`
      select id, waitlist_entry_id from setup_token where token_hash = ${hashToken(token)}
        and purpose = 'waitlist_confirm' for update
    `.execute(trx)).rows[0];
    if (!row?.waitlist_entry_id) return false;
    const active = (await sql<{ id: string }>`
      select id from setup_token where id = ${row.id} and used_at is null and expires_at > now()
    `.execute(trx)).rows[0];
    if (!active) return false;
    const entry = (await sql<{ id: string }>`
      select id from waitlist_entry where id = ${row.waitlist_entry_id} for update
    `.execute(trx)).rows[0];
    if (!entry) return false;
    await sql`update waitlist_entry set confirmed_at = coalesce(confirmed_at, now()), updated_at = now()
      where id = ${entry.id}`.execute(trx);
    await sql`update setup_token set used_at = now() where waitlist_entry_id = ${entry.id}
      and used_at is null and purpose = 'waitlist_confirm'`.execute(trx);
    return true;
  });
}

export async function waitlistRemovalInfo(db: Kysely<Database>, token: string): Promise<{ email: string } | null> {
  const hash = hashToken(token);
  const row = (await sql<{ email: string }>`select email from waitlist_entry where removal_token_hash = ${hash}`.execute(db)).rows[0];
  return row ?? null;
}

export async function removeWaitlistByToken(db: Kysely<Database>, token: string, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<boolean> {
  const env = opts.env ?? process.env;
  const hash = hashToken(token);
  return db.transaction().execute(async trx => {
    const entry = (await sql<WaitlistEntry>`select * from waitlist_entry where removal_token_hash = ${hash} for update`.execute(trx)).rows[0];
    if (!entry) return false;
    await sql`delete from waitlist_entry where id = ${entry.id}`.execute(trx);
    try { await queueMailInTransaction(trx, { kind: 'waitlist-removal', to: entry.email }, { env }); }
    catch (error) { if (!(error instanceof MailRateLimitError || error instanceof MailNotConfiguredError || error instanceof MailInputError)) throw error; }
    return true;
  });
}

export async function listWaitlist(db: Kysely<Database>): Promise<WaitlistRow[]> {
  return (await sql<WaitlistRow>`
    select id, email, created_at, confirmed_at, invited_at from waitlist_entry
    order by created_at, id
  `.execute(db)).rows;
}

export async function waitlistInviteInfo(db: Kysely<Database>, token: string): Promise<{ entryId: string; email: string } | null> {
  const row = (await sql<{ waitlist_entry_id: string; email: string }>`
    select t.waitlist_entry_id, w.email from setup_token t join waitlist_entry w on w.id = t.waitlist_entry_id
    where t.token_hash = ${hashToken(token)} and t.purpose = 'waitlist_invite'
      and t.used_at is null and t.expires_at > now() and w.confirmed_at is not null
  `.execute(db)).rows[0];
  return row ? { entryId: row.waitlist_entry_id, email: row.email } : null;
}

export async function lockValidInvite(trx: Kysely<Database>, token: string, email: string): Promise<{ entryId: string; email: string }> {
  const row = (await sql<{ waitlist_entry_id: string; email: string }>`
    select t.waitlist_entry_id, w.email from setup_token t join waitlist_entry w on w.id = t.waitlist_entry_id
    where t.token_hash = ${hashToken(token)} and t.purpose = 'waitlist_invite'
      and t.used_at is null and t.expires_at > now() and w.confirmed_at is not null
    for update of t, w
  `.execute(trx)).rows[0];
  if (!row) throw new WaitlistInviteError('invalid');
  if (row.email !== normalizeEmail(email)) throw new WaitlistInviteError('email');
  return { entryId: row.waitlist_entry_id, email: row.email };
}

export interface WaitlistSelect { oldest?: number; ids?: string[]; emails?: string[] }

async function selectInviteTargets(db: Kysely<Database>, opts: WaitlistSelect): Promise<WaitlistRow[]> {
  const ids = (opts.ids ?? []).map(id => id.trim()).filter(Boolean);
  const emails = (opts.emails ?? []).map(email => normalizeEmail(email)).filter(Boolean);
  if (opts.oldest !== undefined) {
    if (!Number.isInteger(opts.oldest) || opts.oldest < 1 || opts.oldest > 1000) throw new WaitlistInputError('Choose between 1 and 1000 entries to invite.');
    const rows = (await sql<WaitlistRow>`
      select id, email, created_at, confirmed_at, invited_at from waitlist_entry
      where confirmed_at is not null and invited_at is null order by created_at, id limit ${opts.oldest}
    `.execute(db)).rows;
    if (!rows.length) throw new WaitlistInputError('No confirmed waitlist entries to invite.');
    return rows;
  }
  if (!ids.length && !emails.length) throw new WaitlistInputError('Choose entries to invite or a number of oldest entries.');
  const rows = (await sql<WaitlistRow>`
    select id, email, created_at, confirmed_at, invited_at from waitlist_entry
    where id::text = any(${ids}::text[]) or email = any(${emails}::text[])
    order by created_at, id
  `.execute(db)).rows;
  if (rows.length !== new Set([...ids, ...emails]).size) throw new WaitlistInputError('Some selected waitlist entries were not found.');
  if (rows.some(row => !row.confirmed_at)) throw new WaitlistInputError('Only confirmed waitlist entries can be invited.');
  return rows;
}

export interface WaitlistOperatorOptions extends WaitlistSelect {
  actorUserId?: string | null;
  source?: ConsoleSource;
  env?: NodeJS.ProcessEnv;
}

export interface WaitlistInviteResult { invited: number; failed: number }

/** Invite confirmed waitlist entries by mail and log one operator action. No addresses in the log. */
export async function inviteWaitlist(db: Kysely<Database>, opts: WaitlistOperatorOptions): Promise<WaitlistInviteResult> {
  const env = opts.env ?? process.env;
  const mail = await resolveMailSettings(db, env);
  if (!mail.config) throw new MailNotConfiguredError(mail.problem ?? MAIL_NOT_CONFIGURED);
  const targets = await selectInviteTargets(db, opts);
  let invited = 0, failed = 0;
  for (const target of targets) {
    try {
      await db.transaction().execute(async trx => {
        const row = (await sql<{ id: string }>`select id from waitlist_entry where id = ${target.id} and confirmed_at is not null for update`.execute(trx)).rows[0];
        if (!row) throw new WaitlistInputError('The entry is no longer on the waitlist.');
        await queueMailInTransaction(trx, { kind: 'waitlist-invite', waitlistEntryId: row.id }, { env });
        await sql`update waitlist_entry set invited_at = now(), updated_at = now() where id = ${row.id}`.execute(trx);
        await logAdminAction(trx, {
          actorUserId: opts.actorUserId ?? null, targetUserId: null, source: opts.source ?? 'console',
          action: 'waitlist_invite', detail: { invited: 1, entryId: row.id, ...(opts.oldest !== undefined ? { oldest: opts.oldest } : {}) },
        });
      });
      invited++;
    } catch (error) {
      if (error instanceof MailRateLimitError || error instanceof WaitlistInputError) {
        if (error instanceof MailRateLimitError && error.scope === 'global') {
          await recordLimitHit(db, mailCapHit('waitlist-invite')).catch(() => {});
        }
        failed++;
        await logAdminAction(db, {
          actorUserId: opts.actorUserId ?? null, targetUserId: null, source: opts.source ?? 'console',
          action: 'waitlist_invite', detail: { failed: 1, entryId: target.id, ...(opts.oldest !== undefined ? { oldest: opts.oldest } : {}) },
        }).catch(() => {});
        continue;
      }
      throw error;
    }
  }
  return { invited, failed };
}

/** Remove one waitlist entry by id or email, send the removal confirmation and log the action. */
export async function removeWaitlistByOperator(db: Kysely<Database>,
  selector: { id?: string; email?: string }, opts: WaitlistOperatorOptions = {}): Promise<{ id: string; email: string }> {
  const env = opts.env ?? process.env;
  const id = selector.id?.trim() ?? '';
  const email = normalizeEmail(selector.email ?? '');
  if (!id && !email) throw new WaitlistInputError('Choose a waitlist entry to remove.');
  return db.transaction().execute(async trx => {
    const entry = (await sql<WaitlistEntry>`
      select * from waitlist_entry
      where (${id}::text <> '' and id::text = ${id}) or (${email}::text <> '' and email = ${email})
      limit 1 for update
    `.execute(trx)).rows[0];
    if (!entry) throw new WaitlistInputError('Waitlist entry not found.');
    await sql`delete from waitlist_entry where id = ${entry.id}`.execute(trx);
    try { await queueMailInTransaction(trx, { kind: 'waitlist-removal', to: entry.email }, { env }); }
    catch (error) { if (!(error instanceof MailRateLimitError || error instanceof MailNotConfiguredError || error instanceof MailInputError)) throw error; }
    await logAdminAction(trx, {
      actorUserId: opts.actorUserId ?? null, targetUserId: null, source: opts.source ?? 'console',
      action: 'waitlist_remove', detail: { removed: 1 },
    });
    return { id: entry.id, email: entry.email };
  });
}

/** Delete unconfirmed entries after 7 days and confirmed entries after 12 months. */
export async function purgeWaitlist(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const result = await sql<{ id: string }>`
    delete from waitlist_entry
    where (confirmed_at is null and created_at < ${now}::timestamptz - interval '7 days')
       or (confirmed_at is not null and confirmed_at < ${now}::timestamptz - interval '12 months')
    returning id
  `.execute(db);
  return result.rows.length;
}
