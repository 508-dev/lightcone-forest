import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Editions by email (#22).
 *
 * - `edition.data` stores the structured edition input (leads, briefs, social topics and feedback
 *   links) so mail renders from data instead of the web edition's HTML. Existing editions keep null.
 *   It has the same content as `edition.html` (including quotes and signed feedback links), lives as
 *   long as its edition row, goes when the edition or workspace goes, and follows the existing
 *   edition RLS/grants (readable by lf_app scoped to the workspace).
 * - `login_identity` carries the per-account opt-in flag (off by default) and the last permanent
 *   mail rejection, if any. These columns follow the account and are deleted with it.
 * - `mail_send.edition_id` records which edition a send was for and enforces at most one send per
 *   (account, edition), so a retried build cannot send a second copy. It cascades with its edition,
 *   matching the check constraint that only `edition` rows carry an edition id. Send records keep
 *   the same 30-day retention as other mail records.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table edition add column data jsonb`.execute(db);
  await sql`alter table login_identity
    add column edition_mail_enabled boolean not null default false,
    add column edition_mail_error_code text check (edition_mail_error_code is null or edition_mail_error_code ~ '^[a-z0-9-]{1,64}$'),
    add column edition_mail_error_at timestamptz`.execute(db);
  await sql`alter table mail_send add column edition_id uuid references edition(id) on delete cascade`.execute(db);
  await sql`alter table mail_send add constraint mail_send_edition_check
    check ((kind = 'edition') = (edition_id is not null))`.execute(db);
  await sql`create unique index mail_send_edition_once_idx on mail_send (user_id, edition_id)
    where kind = 'edition'`.execute(db);
  await sql`create index mail_send_edition_idx on mail_send (edition_id) where edition_id is not null`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The edition mail migration is forward-only');
}
