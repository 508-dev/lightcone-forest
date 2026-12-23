import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { features } from '../instance/features.ts';
import { editionDataHasContent } from './edition-render.ts';
import { editionMailRecipients } from './edition-state.ts';
import { MailInputError, MailNotConfiguredError, MailRateLimitError, queueMail } from './send.ts';
import { resolveMailSettings } from './settings.ts';

/**
 * Queue one edition mail per opted-in account in the workspace when a scheduled edition finishes.
 * Nothing is sent for manual builds, empty editions, unverified accounts, accounts with the setting
 * off, when the operator switch is off, or when mail is not configured. Each (account, edition) is
 * queued at most once, so a retried build never sends a second copy.
 */
export async function enqueueEditionMail(
  db: Kysely<Database>, editionId: string, opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const env = opts.env ?? process.env;
  if (!(await features(db, env)).values.edition_mail) return 0;
  const mail = await resolveMailSettings(db, env);
  if (!mail.config) return 0;
  const edition = (await sql<{ id: string; workspace_id: string; data: unknown }>`
    select id, workspace_id, data from edition where id::text = ${editionId}
  `.execute(db)).rows[0];
  if (!edition || !editionDataHasContent(edition.data)) return 0;
  let queued = 0;
  for (const account of await editionMailRecipients(db, edition.workspace_id)) {
    try {
      const result = await queueMail(db, { kind: 'edition', userId: account.user_id, editionId: edition.id }, { env });
      if (result.created) queued++;
    } catch (error) {
      if (error instanceof MailRateLimitError || error instanceof MailInputError || error instanceof MailNotConfiguredError) continue;
      throw error;
    }
  }
  return queued;
}
