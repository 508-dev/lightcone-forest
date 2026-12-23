import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { features } from '../instance/features.ts';
import { recordErrorSafely } from '../operations/errors.ts';
import { editionDataHasContent } from './edition-render.ts';
import { editionMailRecipients } from './edition-state.ts';
import { MAIL_MAX_ATTEMPTS, MailInputError, MailNotConfiguredError, MailRateLimitError, queueMail } from './send.ts';
import { resolveMailSettings } from './settings.ts';

export const EDITION_DEFERRED_TASK = 'edition_mail_deferred';
export const EDITION_MAIL_SKIPPED_CODE = 'edition-mail-expired';
const HOUR_MS = 3600_000;

export interface EditionMailDeferredPayload { editionId: string; userId: string }

/** The first hourly boundary at or after one hour from now; rate windows are rolling hours. */
export function nextEditionMailWindow(now: Date = new Date()): Date {
  return new Date(Math.ceil((now.getTime() + HOUR_MS) / HOUR_MS) * HOUR_MS);
}

/** Queue a deferred attempt as a graphile-worker job in the mail queue. */
export async function scheduleDeferredEditionMail(
  db: Kysely<Database>, editionId: string, userId: string, runAt: Date,
): Promise<void> {
  const payload: EditionMailDeferredPayload = { editionId, userId };
  const windowKey = Math.floor(runAt.getTime() / HOUR_MS);
  await sql`select graphile_worker.add_job(${EDITION_DEFERRED_TASK}, ${JSON.stringify(payload)}::json,
    queue_name := 'mail', max_attempts := ${MAIL_MAX_ATTEMPTS},
    job_key := ${`edition-mail:${editionId}:${userId}:${windowKey}`},
    run_at := ${runAt}, job_key_mode := 'preserve_run_at')`.execute(db);
}

function parseDeferredPayload(raw: unknown): EditionMailDeferredPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.editionId !== 'string' || typeof value.userId !== 'string') return null;
  return { editionId: value.editionId, userId: value.userId };
}

async function recordSkippedEditionMail(
  db: Kysely<Database>, row: { workspaceId: string; userId: string; editionId: string; recipient: string },
): Promise<void> {
  const inserted = await sql<{ id: string }>`
    insert into mail_send(workspace_id, user_id, edition_id, recipient, kind, status, attempts, error_code)
    values (${row.workspaceId}, ${row.userId}, ${row.editionId}, ${row.recipient}, 'edition', 'failed', 0, ${EDITION_MAIL_SKIPPED_CODE})
    on conflict (user_id, edition_id) where kind = 'edition' do nothing
    returning id
  `.execute(db);
  if (inserted.rows.length) {
    await recordErrorSafely(db, { place: 'mail:edition', code: EDITION_MAIL_SKIPPED_CODE });
  }
}

/**
 * Queue one edition mail per opted-in account in the workspace when a scheduled edition finishes.
 * Nothing is sent for manual builds, empty editions, unverified accounts, accounts with the setting
 * off, when the operator switch is off, or when mail is not configured. Each (account, edition) is
 * queued at most once, so a retried build never sends a second copy. Accounts over the edition
 * hourly cap are deferred to later hourly windows until sent or until the edition is older than the
 * retry window (`mail.edition_max_age_hours`, default 12), when the skipped send is recorded.
 */
export async function enqueueEditionMail(
  db: Kysely<Database>, editionId: string, opts: { env?: NodeJS.ProcessEnv; now?: Date } = {},
): Promise<number> {
  const env = opts.env ?? process.env;
  if (!(await features(db, env)).values.edition_mail) return 0;
  const mail = await resolveMailSettings(db, env);
  if (!mail.config) return 0;
  const edition = (await sql<{ id: string; workspace_id: string; data: unknown }>`
    select id, workspace_id, data from edition where id::text = ${editionId}
  `.execute(db)).rows[0];
  if (!edition || !editionDataHasContent(edition.data)) return 0;
  const now = opts.now ?? new Date();
  let queued = 0;
  for (const account of await editionMailRecipients(db, edition.workspace_id)) {
    try {
      const result = await queueMail(db, { kind: 'edition', userId: account.user_id, editionId: edition.id }, { env });
      if (result.created) queued++;
    } catch (error) {
      if (error instanceof MailRateLimitError && error.scope === 'global') {
        await scheduleDeferredEditionMail(db, edition.id, account.user_id, nextEditionMailWindow(now));
        continue;
      }
      if (error instanceof MailRateLimitError || error instanceof MailInputError || error instanceof MailNotConfiguredError) continue;
      throw error;
    }
  }
  return queued;
}

/**
 * The `edition_mail_deferred` task: try again for one account and edition. Sends if the cap allows,
 * defers to another window if it does not, or records a skipped send once the edition is older than
 * the configured retry window. Unsubscribed, unverified, disabled or already-sent accounts are
 * ignored.
 */
export async function runDeferredEditionMail(
  db: Kysely<Database>, rawPayload: unknown, opts: { env?: NodeJS.ProcessEnv; now?: Date } = {},
): Promise<void> {
  const payload = parseDeferredPayload(rawPayload);
  if (!payload) return;
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  if (!(await features(db, env)).values.edition_mail) return;
  const mail = await resolveMailSettings(db, env);
  if (!mail.config) return;
  const edition = (await sql<{ id: string; workspace_id: string; updated_at: Date }>`
    select id, workspace_id, updated_at from edition where id::text = ${payload.editionId}
  `.execute(db)).rows[0];
  if (!edition) return;
  const account = (await sql<{
    user_id: string; email: string; verified: Date | null; disabled: Date | null; enabled: boolean; error_code: string | null;
  }>`
    select l.user_id, l.email, l.email_verified_at as verified, l.disabled_at as disabled,
      l.edition_mail_enabled as enabled, l.edition_mail_error_code as error_code
    from membership m join login_identity l on l.user_id = m.user_id
    where m.workspace_id = ${edition.workspace_id} and l.user_id::text = ${payload.userId}
  `.execute(db)).rows[0];
  if (!account || account.disabled || !account.verified || !account.enabled || account.error_code) return;
  const existing = (await sql<{ id: string }>`
    select id from mail_send where kind = 'edition' and user_id::text = ${account.user_id} and edition_id::text = ${edition.id}
  `.execute(db)).rows[0];
  if (existing) return;

  const ageMs = now.getTime() - new Date(edition.updated_at).getTime();
  if (ageMs > mail.config.editionMaxAgeHours * HOUR_MS) {
    await recordSkippedEditionMail(db, {
      workspaceId: edition.workspace_id, userId: account.user_id, editionId: edition.id, recipient: account.email,
    });
    return;
  }
  try {
    await queueMail(db, { kind: 'edition', userId: account.user_id, editionId: edition.id }, { env });
  } catch (error) {
    if (error instanceof MailRateLimitError && error.scope === 'global') {
      await scheduleDeferredEditionMail(db, edition.id, account.user_id, nextEditionMailWindow(now));
      return;
    }
    if (error instanceof MailRateLimitError || error instanceof MailInputError || error instanceof MailNotConfiguredError) return;
    throw error;
  }
}
