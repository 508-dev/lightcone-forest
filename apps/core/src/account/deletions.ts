/**
 * Account deletion ledger (#30 restore support for #28).
 *
 * Account deletion removes rows from the live database, but a backup taken before the deletion
 * still contains them. This small append-only file lives outside the database in the state volume
 * (configurable with LF_DELETION_LEDGER_FILE) and records only a UTC time and the account id, never
 * an email or any other data. A restore re-applies deletions newer than the backup, and entries
 * older than the oldest retained backup (28 days) are pruned.
 */
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { deleteAccount } from './delete.ts';

export const DELETION_LEDGER_DEFAULT = 'var/deletions.log';
export const DELETION_RETENTION_DAYS = 28;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DeletionEntry { at: Date; userId: string }

export function deletionLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.LF_DELETION_LEDGER_FILE?.trim() || DELETION_LEDGER_DEFAULT;
}

export async function readDeletionLedger(path: string): Promise<DeletionEntry[]> {
  let text = '';
  try { text = await fs.readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const entries: DeletionEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [time, id, extra] = line.trim().split(/\s+/);
    if (!time || !id || extra !== undefined || !UUID.test(id)) continue;
    const at = new Date(time);
    if (!Number.isFinite(at.getTime())) continue;
    entries.push({ at, userId: id });
  }
  return entries;
}

/** Append one line after a successful deletion. Never fails the deletion over a missing directory. */
export async function appendDeletion(userId: string, opts: { at?: Date; path?: string; enabled?: boolean } = {}): Promise<void> {
  if (opts.enabled === false) return;
  if (!UUID.test(userId)) return;
  const path = opts.path ?? deletionLedgerPath();
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.appendFile(path, `${(opts.at ?? new Date()).toISOString()} ${userId}\n`, { mode: 0o600 });
  await fs.chmod(path, 0o600).catch(() => {});
}

/** Keep only entries from the last 28 days (the oldest retained backup). Returns removed count. */
export async function pruneDeletionLedger(path: string, now: Date = new Date(), keepDays = DELETION_RETENTION_DAYS): Promise<number> {
  const entries = await readDeletionLedger(path);
  const cutoff = now.getTime() - keepDays * 24 * 3600_000;
  const kept = entries.filter(entry => entry.at.getTime() >= cutoff);
  const removed = entries.length - kept.length;
  if (removed === 0) return 0;
  const temp = `${path}.${process.pid}.tmp`;
  await fs.mkdir(dirname(path), { recursive: true });
  try {
    await fs.writeFile(temp, kept.map(entry => `${entry.at.toISOString()} ${entry.userId}\n`).join(''), { mode: 0o600 });
    await fs.rename(temp, path);
    await fs.chmod(path, 0o600).catch(() => {});
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return removed;
}

/**
 * Re-apply ledger deletions with a time at or after the backup's time (time resolution is seconds,
 * so equal timestamps are re-applied; missing accounts are a no-op). Also prunes ledger entries
 * older than 28 days. Returns how many ledgers entries matched and were applied.
 */
export async function reapplyDeletions(
  db: Kysely<Database>,
  backupAt: Date,
  opts: { path?: string; now?: Date } = {},
): Promise<{ reapplied: number; pruned: number; entries: number }> {
  const path = opts.path ?? deletionLedgerPath();
  const now = opts.now ?? new Date();
  const entries = await readDeletionLedger(path);
  const pruned = await pruneDeletionLedger(path, now, DELETION_RETENTION_DAYS);
  let reapplied = 0;
  for (const entry of entries) {
    if (entry.at.getTime() < backupAt.getTime()) continue;
    const result = await deleteAccount(db, entry.userId, { recordDeletion: false });
    if (!result.ok && result.error !== 'not-found') {
      throw new Error(`Could not re-apply a deletion from the ledger (${result.error}).`);
    }
    if (result.ok) reapplied += 1;
  }
  return { reapplied, pruned, entries: entries.length };
}
