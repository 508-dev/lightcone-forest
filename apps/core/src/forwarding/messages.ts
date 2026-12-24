import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';

/**
 * The last few messages received at a forwarding address (#23), kept so the reader can find the
 * confirmation code or link a mail service sends to a new forwarding address.
 *
 * Stored per message: sender, subject, time and, only for a message that looks like a forwarding
 * confirmation, its text (cut to 4000 characters). Nothing else about the message is kept here. Rows
 * expire after 7 days (reads ignore older rows at once; housekeeping deletes them), only the newest 10
 * per address are kept, and they go with the address when it is rotated or turned off.
 */
export const MESSAGE_RETENTION_DAYS = 7;
export const MESSAGES_KEPT = 10;
export const CONFIRMATION_TEXT_CHARS = 4000;

// Senders that send forwarding confirmations. A confirmation needs one of these and a subject below.
const CONFIRMATION_SENDER_DOMAINS = [
  'google.com', 'gmail.com', 'googlemail.com',
  'microsoft.com', 'outlook.com', 'office365.com', 'live.com', 'hotmail.com',
  'fastmail.com', 'fastmail.fm', 'messagingengine.com',
  'proton.me', 'protonmail.com', 'proton.ch', 'protonmail.ch',
  'yahoo.com', 'icloud.com', 'apple.com', 'zoho.com', 'gmx.com', 'gmx.net', 'mail.com',
];
const CONFIRMATION_SUBJECTS = [
  /\bforwarding\b.*\b(confirm|confirmation|verif|verify|verification|request)/i,
  /\b(confirm|confirmation|verify|verification|approve|authori[sz]e)\b.*\bforwarding\b/i,
  /\bforward(?:ing)? (?:address|email|mail)\b.*\b(confirm|verif|add)/i,
  /\b(confirm|verify)\b.*\bforward(?:ing)? (?:address|email|mail|rule|filter)\b/i,
];

/** Conservative on purpose: a known service as the sender AND a subject about forwarding and confirming. */
export function looksLikeConfirmation(sender: string | null | undefined, subject: string | null | undefined): boolean {
  const address = (sender ?? '').trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at < 1) return false;
  const host = address.slice(at + 1);
  if (!CONFIRMATION_SENDER_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`))) return false;
  const text = subject ?? '';
  return CONFIRMATION_SUBJECTS.some(pattern => pattern.test(text));
}

const clean = (value: string, max: number) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);

export interface ReceivedMessage {
  addressId: string;
  workspaceId: string;
  /** Stable per message (the item's source id), so a retried delivery is recorded once. */
  key: string;
  sender: string;
  subject: string;
  /** Only for a message that looks like a confirmation. */
  confirmationText?: string | null;
}

/**
 * Record a message, as lf_app inside the delivery's own transaction (the insert policy allows only the
 * scoped workspace's own address). Repeating it for a retried delivery changes nothing.
 */
export async function recordMessage(db: Kysely<Database>, message: ReceivedMessage): Promise<void> {
  await sql`insert into forwarding_message(address_id, workspace_id, message_key, sender, subject, confirmation_text)
    values (${message.addressId}, ${message.workspaceId}, ${clean(message.key, 128)}, ${clean(message.sender, 320)}, ${clean(message.subject, 500)},
      ${message.confirmationText == null ? null : clean(message.confirmationText, CONFIRMATION_TEXT_CHARS)})
    on conflict (address_id, message_key) do nothing`.execute(db);
}

/**
 * Keep only the newest MESSAGES_KEPT rows of an address, and none past retention. Run by lf_system after
 * a delivery has committed (reads already show only the newest ten, so a failure here costs nothing) and
 * by the hourly purge.
 */
export async function pruneMessages(db: Kysely<Database>, addressId: string): Promise<void> {
  await sql`delete from forwarding_message where address_id = ${addressId}
    and (received_at < now() - ${MESSAGE_RETENTION_DAYS} * interval '1 day'
      or id not in (select id from forwarding_message where address_id = ${addressId}
        order by received_at desc, id desc limit ${MESSAGES_KEPT}))`.execute(db);
}

export interface RecentMessage {
  id: string;
  receivedAt: Date;
  sender: string;
  subject: string;
  confirmationText: string | null;
}

/** The workspace's recent messages, newest first. Run under `withUserScope` so row-level security does the scoping too. */
export async function recentMessages(db: Kysely<Database>, workspaceId: string, now: Date = new Date()): Promise<RecentMessage[]> {
  const cutoff = new Date(now.getTime() - MESSAGE_RETENTION_DAYS * 24 * 3600_000);
  return (await sql<{ id: string; received_at: Date; sender: string; subject: string; confirmation_text: string | null }>`
    select id, received_at, sender, subject, confirmation_text from forwarding_message
    where workspace_id = ${workspaceId} and received_at >= ${cutoff}
    order by received_at desc, id desc limit ${MESSAGES_KEPT}`.execute(db)).rows
    .map(row => ({ id: row.id, receivedAt: row.received_at, sender: row.sender, subject: row.subject, confirmationText: row.confirmation_text }));
}

export async function purgeExpiredForwardingMessages(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - MESSAGE_RETENTION_DAYS * 24 * 3600_000);
  const expired = (await sql<{ id: string }>`delete from forwarding_message where received_at < ${cutoff} returning id`.execute(db)).rows.length;
  const extra = (await sql<{ id: string }>`delete from forwarding_message m using (
      select id, row_number() over (partition by address_id order by received_at desc, id desc) as place from forwarding_message) ranked
    where m.id = ranked.id and ranked.place > ${MESSAGES_KEPT} returning m.id`.execute(db)).rows.length;
  return expired + extra;
}
