import { randomInt } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';

/**
 * A workspace's private forwarding address (#23).
 *
 * The local part is 20 random characters from 31 (digits 2-9 and the lowercase letters without
 * `i`, `l` and `o`): about 99 bits, so it cannot be guessed or derived from anything about the
 * workspace. The address is the workspace's only link to the bridge, so rotating it (delete the row,
 * make a new one) stops the old one at once, and turning it off deletes the row.
 */
export const LOCAL_PART_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
export const LOCAL_PART_LENGTH = 20;
const LOCAL_PART = /^[2-9a-hjkmnp-z]{16,64}$/;

export interface ForwardingAddress {
  id: string;
  workspaceId: string;
  sourceId: string;
  localPart: string;
  createdAt: Date;
}

export function generateLocalPart(): string {
  let out = '';
  for (let i = 0; i < LOCAL_PART_LENGTH; i++) out += LOCAL_PART_ALPHABET[randomInt(LOCAL_PART_ALPHABET.length)];
  return out;
}

export function formatAddress(localPart: string, domain: string): string {
  return `${localPart}@${domain}`;
}

/** The local part of an address on `domain`, or null for any other address or an impossible local part. */
export function parseAddress(address: string, domain: string): string | null {
  if (address.length > 254) return null;
  const at = address.lastIndexOf('@');
  if (at < 1 || address.slice(at + 1).toLowerCase() !== domain) return null;
  const local = address.slice(0, at).toLowerCase();
  return LOCAL_PART.test(local) ? local : null;
}

interface Row { id: string; workspace_id: string; source_id: string; local_part: string; created_at: Date }
const toAddress = (row: Row): ForwardingAddress => ({
  id: row.id, workspaceId: row.workspace_id, sourceId: row.source_id, localPart: row.local_part, createdAt: row.created_at,
});

export async function currentAddress(db: Kysely<Database>, workspaceId: string): Promise<ForwardingAddress | null> {
  const row = (await sql<Row>`select id, workspace_id, source_id, local_part, created_at from forwarding_address
    where workspace_id = ${workspaceId}`.execute(db)).rows[0];
  return row ? toAddress(row) : null;
}

/** The workspace's personal newsletter source: the one the IMAP connection uses, so nothing downstream differs. */
async function newsletterSource(db: Kysely<Database>, workspaceId: string): Promise<string> {
  return (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id)
    values ('imap', 'email', 'newsletters', 'personal', ${workspaceId})
    on conflict (owner_workspace_id, key) where scope = 'personal' do update set updated_at = now()
    returning id`.execute(db)).rows[0]!.id;
}

async function insertAddress(db: Kysely<Database>, workspaceId: string, userId: string): Promise<ForwardingAddress> {
  const sourceId = await newsletterSource(db, workspaceId);
  for (let attempt = 0; ; attempt++) {
    const inserted = (await sql<Row>`insert into forwarding_address(workspace_id, user_id, source_id, local_part)
      values (${workspaceId}, ${userId}, ${sourceId}, ${generateLocalPart()})
      on conflict (local_part) do nothing
      returning id, workspace_id, source_id, local_part, created_at`.execute(db)).rows[0];
    if (inserted) return toAddress(inserted);
    if (attempt >= 5) throw new Error('could not make a forwarding address');
  }
}

/** Make the workspace's address, or return the one it has. Two clicks make one address. */
export async function createAddress(db: Kysely<Database>, workspaceId: string, userId: string): Promise<ForwardingAddress> {
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${workspaceId}, 23))`.execute(trx);
    return (await currentAddress(trx, workspaceId)) ?? insertAddress(trx, workspaceId, userId);
  });
}

/** Replace the address with a new one. The old one stops at once, and its recent messages go with it. */
export async function rotateAddress(db: Kysely<Database>, workspaceId: string, userId: string): Promise<ForwardingAddress> {
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${workspaceId}, 23))`.execute(trx);
    await sql`delete from forwarding_address where workspace_id = ${workspaceId}`.execute(trx);
    return insertAddress(trx, workspaceId, userId);
  });
}

/** Turn the address off: it stops at once and its recent messages are deleted. */
export async function disableAddress(db: Kysely<Database>, workspaceId: string): Promise<boolean> {
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${workspaceId}, 23))`.execute(trx);
    return (await sql`delete from forwarding_address where workspace_id = ${workspaceId} returning id`.execute(trx)).rows.length > 0;
  });
}

/** The advisory lock a delivery holds (shared) and a rotation or turning off holds (exclusive). */
export const addressLockKey = (workspaceId: string) => sql`hashtextextended(${workspaceId}, 23)`;

export interface Recipient {
  addressId: string;
  workspaceId: string;
  sourceId: string;
  /** Someone in the workspace to scope the write to; the row-level policies need a workspace, not a person. */
  userId: string | null;
}

/** The active address behind `address`, or null. Only an exact match on the current local part counts. */
export async function resolveRecipient(db: Kysely<Database>, address: string, domain: string): Promise<Recipient | null> {
  const local = parseAddress(address, domain);
  if (local === null) return null;
  const row = (await sql<{ id: string; workspace_id: string; source_id: string; user_id: string | null }>`
    select a.id, a.workspace_id, a.source_id,
      coalesce(a.user_id, (select m.user_id from membership m where m.workspace_id = a.workspace_id order by m.created_at limit 1)) as user_id
    from forwarding_address a where a.local_part = ${local}`.execute(db)).rows[0];
  return row ? { addressId: row.id, workspaceId: row.workspace_id, sourceId: row.source_id, userId: row.user_id } : null;
}
