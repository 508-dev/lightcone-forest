/**
 * Account deletion ledger (#30 restore support for #28).
 *
 * Opt-in: disabled unless LF_DELETION_LEDGER_FILE is set (the hosted env example sets it; self-hosted
 * installs leave it unset). The file lives outside the database in the state volume and records only
 * a UTC time and the account id, never an email or any other data. Appends and prunes take an
 * exclusive `.lock` file. A restore re-applies deletions newer than the backup; ledger entries are
 * kept for 35 days, longer than the 28-day backup retention, so a retained backup can never outlive
 * the record of a deletion made after it.
 */
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { deleteAccount } from './delete.ts';

export const DELETION_RETENTION_DAYS = 35;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCK_STALE_MS = 30_000;

export interface DeletionEntry { at: Date; userId: string }

/** The configured ledger path, or null when the ledger is off (the default for self-hosters). */
export function deletionLedgerPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.LF_DELETION_LEDGER_FILE?.trim();
  return configured ? configured : null;
}

async function readLedgerFile(path: string): Promise<DeletionEntry[]> {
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

export async function readDeletionLedger(path: string | null): Promise<DeletionEntry[]> {
  if (!path) return [];
  return readLedgerFile(path);
}

/** Exclusive lock file next to the ledger; stale locks older than 30 seconds are cleared. */
async function withLedgerLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await fs.mkdir(dirname(path), { recursive: true });
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const handle = await fs.open(lock, 'wx', 0o600);
      try { await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`); }
      finally { await handle.close(); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const info = await fs.stat(lock);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await fs.rm(lock, { force: true });
          continue;
        }
      } catch { /* raced with unlock */ }
      if (Date.now() > deadline) throw new Error('Deletion ledger is locked.');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  try { return await fn(); }
  finally { await fs.rm(lock, { force: true }).catch(() => {}); }
}

/**
 * Append one line after a successful deletion. Disabled when no ledger path is configured or when
 * `enabled` is false (restore re-application). Throws on write failure; the caller records a fixed
 * error code and still lets the deletion succeed for the reader.
 */
export async function appendDeletion(userId: string, opts: { at?: Date; path?: string | null; enabled?: boolean } = {}): Promise<void> {
  if (opts.enabled === false) return;
  const path = opts.path !== undefined ? opts.path : deletionLedgerPath();
  if (!path || !UUID.test(userId)) return;
  await withLedgerLock(path, async () => {
    await fs.appendFile(path, `${(opts.at ?? new Date()).toISOString()} ${userId}\n`, { mode: 0o600 });
    await fs.chmod(path, 0o600).catch(() => {});
  });
}

/** Keep only entries from the last 35 days. Returns the number removed. */
export async function pruneDeletionLedger(
  path: string | null,
  now: Date = new Date(),
  keepDays = DELETION_RETENTION_DAYS,
): Promise<number> {
  if (!path) return 0;
  return withLedgerLock(path, async () => {
    const entries = await readLedgerFile(path);
    if (entries.length === 0) return 0;
    const cutoff = now.getTime() - keepDays * 24 * 3600_000;
    const kept = entries.filter(entry => entry.at.getTime() >= cutoff);
    const removed = entries.length - kept.length;
    if (removed === 0) return 0;
    const temp = `${path}.${process.pid}.tmp`;
    try {
      await fs.writeFile(temp, kept.map(entry => `${entry.at.toISOString()} ${entry.userId}\n`).join(''), { mode: 0o600 });
      await fs.rename(temp, path);
      await fs.chmod(path, 0o600).catch(() => {});
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    return removed;
  });
}

export interface ReapplyResult {
  reapplied: number;
  pruned: number;
  entries: number;
  /** Ledger ids that could not be deleted because they are the last active admin in the restore. */
  lastAdmin: string[];
}

/**
 * Re-apply ledger deletions with a time at or after the backup's time. Missing accounts are a
 * no-op; a deletion refused by the last-admin rule is reported in `lastAdmin` instead of aborting
 * the restore. Prunes entries older than 35 days. With `requireLedger`, a missing or unconfigured
 * ledger is an error so a restore cannot silently resurrect deleted accounts.
 */
export async function reapplyDeletions(
  db: Kysely<Database>,
  backupAt: Date,
  opts: { path?: string | null; now?: Date; requireLedger?: boolean } = {},
): Promise<ReapplyResult> {
  const path = opts.path !== undefined ? opts.path : deletionLedgerPath();
  if (opts.requireLedger) {
    if (!path) throw new Error('No deletion ledger is configured; pass --ledger <file> or --no-ledger.');
    try { await fs.access(path); }
    catch { throw new Error(`Deletion ledger not found: ${path}. Pass --ledger <file> or --no-ledger.`); }
  }
  const now = opts.now ?? new Date();
  const entries = await readDeletionLedger(path);
  const pruned = await pruneDeletionLedger(path, now, DELETION_RETENTION_DAYS);
  let reapplied = 0;
  const lastAdmin: string[] = [];
  for (const entry of entries) {
    if (entry.at.getTime() < backupAt.getTime()) continue;
    const result = await deleteAccount(db, entry.userId, { recordDeletion: false });
    if (result.ok) reapplied += 1;
    else if (result.error === 'last-admin') lastAdmin.push(entry.userId);
    else if (result.error !== 'not-found') {
      throw new Error(`Could not re-apply a deletion from the ledger (${result.error}).`);
    }
  }
  return { reapplied, pruned, entries: entries.length, lastAdmin };
}
