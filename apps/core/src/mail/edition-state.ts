import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { features } from '../instance/features.ts';
import { safeCode } from '../operations/errors.ts';
import { resolveMailSettings } from './settings.ts';

export interface EditionMailAccount {
  user_id: string;
  email: string;
  email_verified_at: Date | null;
  disabled_at: Date | null;
  edition_mail_enabled: boolean;
  edition_mail_error_code: string | null;
  edition_mail_error_at: Date | null;
}

export interface EditionMailView {
  email: string;
  enabled: boolean;
  canEnable: boolean;
  reason: string | null;
  errorCode: string | null;
  errorAt: Date | null;
  verified: boolean;
  mailConfigured: boolean;
  operatorEnabled: boolean;
}

export async function editionMailAccount(db: Kysely<Database>, userId: string): Promise<EditionMailAccount | null> {
  return (await sql<EditionMailAccount>`
    select user_id, email, email_verified_at, disabled_at, edition_mail_enabled,
      edition_mail_error_code, edition_mail_error_at
    from login_identity where user_id::text = ${userId}
  `.execute(db)).rows[0] ?? null;
}

export async function editionMailView(
  db: Kysely<Database>, userId: string, env: NodeJS.ProcessEnv = process.env,
): Promise<EditionMailView | null> {
  const account = await editionMailAccount(db, userId);
  if (!account) return null;
  const [mail, instance] = await Promise.all([resolveMailSettings(db, env), features(db, env)]);
  const verified = account.email_verified_at !== null;
  const mailConfigured = mail.config !== null;
  const operatorEnabled = instance.values.edition_mail;
  const reasons: string[] = [];
  if (!verified) reasons.push('Verify your email address before editions can be sent to it.');
  if (!mailConfigured) reasons.push('Mail is not set up on this instance, so editions can’t be sent by email.');
  if (!operatorEnabled) reasons.push('The operator has turned off editions by email.');
  return {
    email: account.email,
    enabled: account.edition_mail_enabled,
    canEnable: reasons.length === 0,
    reason: reasons.length ? reasons.join(' ') : null,
    errorCode: account.edition_mail_error_code,
    errorAt: account.edition_mail_error_at,
    verified,
    mailConfigured,
    operatorEnabled,
  };
}

/** Turn the per-account setting on or off. Enabling needs a verified address, mail and the operator switch. */
export async function setEditionMailEnabled(
  db: Kysely<Database>, userId: string, enabled: boolean, env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const view = await editionMailView(db, userId, env);
  if (!view) return { ok: false, error: 'Account not found.' };
  if (enabled && !view.canEnable) return { ok: false, error: view.reason ?? 'Editions by email are not available.' };
  await sql`update login_identity
    set edition_mail_enabled = ${enabled}, edition_mail_error_code = null, edition_mail_error_at = null, updated_at = now()
    where user_id::text = ${userId}`.execute(db);
  return { ok: true };
}

/** Turn edition mail off for the account without clearing anything else (unsubscribe link). */
export async function unsubscribeEditionMail(db: Kysely<Database>, userId: string): Promise<boolean> {
  const result = await sql<{ user_id: string }>`
    update login_identity
    set edition_mail_enabled = false, edition_mail_error_code = null, edition_mail_error_at = null, updated_at = now()
    where user_id::text = ${userId} returning user_id
  `.execute(db);
  return result.rows.length > 0;
}

/** A permanent 5xx rejection for one address turns edition mail off and records why. */
export async function disableEditionMailForFailure(db: Kysely<Database>, userId: string, code: string): Promise<void> {
  await sql`update login_identity
    set edition_mail_enabled = false, edition_mail_error_code = ${safeCode(code, 'smtp-error')},
      edition_mail_error_at = now(), updated_at = now()
    where user_id::text = ${userId}`.execute(db);
}

/** Active, verified accounts in this workspace that asked for editions by email. */
export async function editionMailRecipients(db: Kysely<Database>, workspaceId: string): Promise<Array<{ user_id: string; email: string }>> {
  return (await sql<{ user_id: string; email: string }>`
    select distinct l.user_id, l.email
    from membership m join login_identity l on l.user_id = m.user_id
    where m.workspace_id::text = ${workspaceId}
      and l.edition_mail_enabled
      and l.edition_mail_error_code is null
      and l.email_verified_at is not null
      and l.disabled_at is null
    order by l.user_id
  `.execute(db)).rows;
}
