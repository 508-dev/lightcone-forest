import { z } from 'zod';
import { sql, type Kysely } from 'kysely';
import { ingestItemSchema } from '@lightcone-forest/schema';
import type { Database } from '../db/types.ts';
import { ingestPersonal } from '../ingest.ts';
import { addressLockKey, resolveRecipient, type Recipient } from './address.ts';
import { looksLikeConfirmation, recordMessage, CONFIRMATION_TEXT_CHARS } from './messages.ts';

/**
 * The body of POST /api/v1/inbound/message. `item` is checked by the ingest schema afterwards.
 * One recipient: the bridge accepts one per SMTP transaction, so a final "250" speaks for exactly the
 * address that got the message. `confirmationText` is the reader-facing text of the message, kept only
 * when the message is recognised as a mail service's forwarding confirmation.
 */
export const inboundMessageSchema = z.object({
  recipients: z.array(z.string().min(3).max(254)).min(1).max(1),
  item: z.unknown(),
  confirmationText: z.string().max(20_000).optional(),
});

/** The core refused this message for good: the bridge answers 5xx and the sender gives up. */
export class InboundRejected extends Error {}

/** Test seam: runs while a delivery holds its lock on the address, before anything is written. */
export interface DeliverHooks { afterLock?: () => Promise<void> }

/**
 * Hand a received message to the workspace its recipient belongs to, and say whether it arrived (0 or 1).
 *
 * The owner always comes from the address, never from the payload. A message that looks like a
 * forwarding confirmation is recorded for the reader and is not ingested as a newsletter; every other
 * message is ingested exactly as an IMAP newsletter would be (same source, same quotas, same
 * deduplication), then recorded as sender, subject and time.
 *
 * The address is looked up again here, not trusted from the bridge's earlier answer, and the lookup,
 * the ingest and the record all happen while this delivery holds a shared lock on the address (the
 * same advisory lock a rotation or turning off takes exclusively, and a lock on the address row in the
 * transaction that records the message). A rotation therefore either finishes first, and nothing is
 * delivered, or waits until the delivery has committed. Nothing can be delivered to an address after
 * the rotation that replaced it has returned.
 */
export async function deliverInbound(
  dbs: { appDb: Kysely<Database>; systemDb: Kysely<Database> },
  domain: string,
  recipients: readonly string[],
  rawItem: unknown,
  confirmationText?: string,
  hooks: DeliverHooks = {},
): Promise<{ delivered: number }> {
  const parsed = ingestItemSchema.safeParse(rawItem);
  if (!parsed.success || parsed.data.sourcePlatform !== 'email') throw new InboundRejected('not a newsletter item');
  const item = parsed.data;
  const address = recipients[0];
  if (address === undefined || recipients.length !== 1) throw new InboundRejected('one recipient per message');
  const sender = item.actor?.handle ?? '';
  const subject = item.title ?? '';
  const confirmation = looksLikeConfirmation(sender, subject);

  // The lock lives in a system transaction that stays open until the delivery is recorded. The ingest runs
  // on the row-level-security connection (lf_app) inside it, and the record is written in the same
  // transaction that holds the lock, after the ingest has succeeded.
  return dbs.systemDb.transaction().execute(async trx => {
    const found = await resolveRecipient(trx, address, domain);
    if (!found || !found.userId) return { delivered: 0 };
    // Wait for any rotation in progress, then look again: this sees the rotation's result.
    await sql`select pg_advisory_xact_lock_shared(${addressLockKey(found.workspaceId)})`.execute(trx);
    const current = (await sql<{ id: string }>`select id from forwarding_address where id = ${found.addressId} for share`.execute(trx)).rows[0];
    if (!current) return { delivered: 0 };
    await hooks.afterLock?.();
    const recipient: Recipient = found;
    if (!confirmation) {
      const outcome = await ingestPersonal({
        appDb: dbs.appDb, userId: recipient.userId!, workspaceId: recipient.workspaceId, sourceId: recipient.sourceId,
        items: [item], source: 'forwarding',
      });
      if (outcome.rejected > 0) throw new InboundRejected('the item was rejected');
    }
    await recordMessage(trx, {
      addressId: recipient.addressId, workspaceId: recipient.workspaceId, key: item.sourceId,
      sender, subject,
      confirmationText: confirmation ? (confirmationText || item.content || '').slice(0, CONFIRMATION_TEXT_CHARS) : null,
    });
    return { delivered: 1 };
  });
}
