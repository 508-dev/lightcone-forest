import { z } from 'zod';
import { sql, type Kysely } from 'kysely';
import { withUserScope } from '../db/scope.ts';
import { ingestItemSchema } from '@lightcone-forest/schema';
import type { Database } from '../db/types.ts';
import { ingestPersonal } from '../ingest.ts';
import { addressLockKey, resolveRecipient, type Recipient } from './address.ts';
import { looksLikeConfirmation, recordMessage, pruneMessages, CONFIRMATION_TEXT_CHARS } from './messages.ts';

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

/**
 * Test seams. `afterLock` runs while a delivery holds its lock on the address, before anything is written;
 * `beforeRecord` runs right before the message row is written. Both get the delivery's own connection, so a test
 * can check that the lock and the write are on the same backend.
 */
export interface DeliverHooks {
  afterLock?: (db: Kysely<Database>) => Promise<void>;
  beforeRecord?: (db: Kysely<Database>) => Promise<void>;
}

/**
 * Hand a received message to the workspace its recipient belongs to, and say whether it arrived (0 or 1).
 *
 * The owner always comes from the address, never from the payload. A message that looks like a
 * forwarding confirmation is recorded for the reader and is not ingested as a newsletter; every other
 * message is ingested exactly as an IMAP newsletter would be (same source, same quotas, same
 * deduplication), then recorded as sender, subject and time.
 *
 * The lookup by local part (across workspaces, as lf_system) is only a pre-check. The authoritative check,
 * the lock, the ingest and the record are one transaction on one connection (lf_app, scoped to the
 * workspace): it takes the shared advisory lock on the address, which a rotation or turning off takes
 * exclusively and holds until it commits, then re-reads the address under row-level security, and writes
 * only if it is still there. If the connection or the transaction fails at any point nothing is
 * committed: no lock held on another connection can be lost while a write goes on committing.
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

  const found = await resolveRecipient(dbs.systemDb, address, domain);   // a pre-check only
  if (!found || !found.userId) return { delivered: 0 };
  const recipient: Recipient = found;

  const guard = async (db: Kysely<Database>): Promise<boolean> => {
    await sql`select pg_advisory_xact_lock_shared(${addressLockKey(recipient.workspaceId)})`.execute(db);
    // After the lock: any rotation that was running has committed, so this sees its result. A plain select is
    // enough (rotate and disable hold the exclusive lock until they commit) and needs no more than lf_app has.
    const current = (await sql<{ id: string }>`select id from forwarding_address
      where id = ${recipient.addressId} and workspace_id = ${recipient.workspaceId}`.execute(db)).rows[0];
    if (!current) return false;
    await hooks.afterLock?.(db);
    return true;
  };
  const record = async (db: Kysely<Database>) => {
    await hooks.beforeRecord?.(db);
    await recordMessage(db, {
      addressId: recipient.addressId, workspaceId: recipient.workspaceId, key: item.sourceId, sender, subject,
      confirmationText: confirmation ? (confirmationText || item.content || '').slice(0, CONFIRMATION_TEXT_CHARS) : null,
    });
  };

  let delivered: boolean;
  if (confirmation) {
    delivered = await withUserScope(dbs.appDb, recipient.userId!, recipient.workspaceId, async db => {
      if (!(await guard(db))) return false;
      await record(db);
      return true;
    });
  } else {
    const outcome = await ingestPersonal({
      appDb: dbs.appDb, userId: recipient.userId!, workspaceId: recipient.workspaceId, sourceId: recipient.sourceId,
      items: [item], source: 'forwarding', guard,
      afterIngest: async (db, result) => {
        if (result.rejected > 0) throw new InboundRejected('the item was rejected');   // rolls the whole transaction back
        await record(db);
      },
    });
    delivered = !outcome.skipped;
  }
  if (!delivered) return { delivered: 0 };
  await pruneMessages(dbs.systemDb, recipient.addressId).catch(() => {});   // housekeeping; reads show ten at most
  return { delivered: 1 };
}
