import { z } from 'zod';
import type { Kysely } from 'kysely';
import { ingestItemSchema } from '@lightcone-forest/schema';
import type { Database } from '../db/types.ts';
import { ingestPersonal } from '../ingest.ts';
import { resolveRecipient, type Recipient } from './address.ts';
import { looksLikeConfirmation, recordMessage, CONFIRMATION_TEXT_CHARS } from './messages.ts';

/** The body of POST /api/v1/inbound/message. `item` is checked by the ingest schema afterwards. */
export const inboundMessageSchema = z.object({
  recipients: z.array(z.string().min(3).max(254)).min(1).max(20),
  item: z.unknown(),
});

/** The core refused this message for good: the bridge answers 5xx and the sender gives up. */
export class InboundRejected extends Error {}

/**
 * Hand a received message to the workspaces its recipients belong to, and say how many it reached.
 *
 * The owner always comes from the address, never from the payload. A message that looks like a
 * forwarding confirmation is recorded for the reader and is not ingested as a newsletter; every other
 * message is ingested exactly as an IMAP newsletter would be (same source, same quotas, same
 * deduplication), then recorded as sender, subject and time.
 */
export async function deliverInbound(
  dbs: { appDb: Kysely<Database>; systemDb: Kysely<Database> },
  domain: string,
  recipients: readonly string[],
  rawItem: unknown,
): Promise<{ delivered: number }> {
  const parsed = ingestItemSchema.safeParse(rawItem);
  if (!parsed.success || parsed.data.sourcePlatform !== 'email') throw new InboundRejected('not a newsletter item');
  const item = parsed.data;
  const found = new Map<string, Recipient>();
  for (const address of recipients) {
    const recipient = await resolveRecipient(dbs.systemDb, address, domain);
    if (recipient && recipient.userId) found.set(recipient.addressId, recipient);
  }
  const sender = item.actor?.handle ?? '';
  const subject = item.title ?? '';
  const confirmation = looksLikeConfirmation(sender, subject);
  for (const recipient of found.values()) {
    if (!confirmation) {
      const outcome = await ingestPersonal({
        appDb: dbs.appDb, userId: recipient.userId!, workspaceId: recipient.workspaceId, sourceId: recipient.sourceId,
        items: [item], source: 'forwarding',
      });
      if (outcome.rejected > 0) throw new InboundRejected('the item was rejected');
    }
    await recordMessage(dbs.systemDb, {
      addressId: recipient.addressId, workspaceId: recipient.workspaceId, key: item.sourceId,
      sender, subject, confirmationText: confirmation ? (item.content ?? '').slice(0, CONFIRMATION_TEXT_CHARS) : null,
    });
  }
  return { delivered: found.size };
}
