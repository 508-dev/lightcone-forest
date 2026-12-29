import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichmentRow } from './db.ts';
import { abortableSleep } from '../models/concurrency.ts';
import { parsePositiveInt } from '../config.ts';
import { withLegacyEnv } from '../env.ts';

/**
 * Shared-work claims are small lease rows in `work_claim`: a key, a holder id and an expiry. The
 * holder renews its lease while a long model call or fetch runs and deletes the row when done. No
 * transaction or connection is held across that work, so an idle-in-transaction timeout cannot
 * kill it and waiters do not pin connections. Waiters poll with an abortable sleep and adopt a
 * stored result, or take over when the lease is gone or expired.
 *
 * With job concurrency 1 (the default) the single runner already guarantees that only one job runs,
 * so claims are skipped entirely and the default path behaves as before.
 */
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_POLL_MS = 250;
export const NEGATIVE_CACHE_MS = 24 * 60 * 60 * 1000;

let jobConcurrency = 1;
let concurrencyLoaded = false;

function loadJobConcurrency(): void {
  if (concurrencyLoaded) return;
  jobConcurrency = parsePositiveInt(withLegacyEnv(process.env).LF_JOB_CONCURRENCY, 1);
  concurrencyLoaded = true;
}

/** Set the core's job concurrency (called by startJobs and tests). */
export function configureJobConcurrency(concurrency: number): void {
  jobConcurrency = Math.max(1, Math.trunc(concurrency));
  concurrencyLoaded = true;
}

export function claimsActive(): boolean {
  loadJobConcurrency();
  return jobConcurrency > 1;
}

export function enrichmentClaimKey(itemId: string, kind: string, hash: string, promptVersion: string, model: string): string {
  return JSON.stringify(['enrichment', itemId, kind, hash, promptVersion, model]);
}

export function themeDocumentClaimKey(model: string, norm: string): string {
  return JSON.stringify(['theme-document', model, norm]);
}

export function themeQueryClaimKey(model: string, template: string, norm: string): string {
  return JSON.stringify(['theme-query', model, template, norm]);
}

export function workspaceThemeClaimKey(workspaceId: string, modelKey: string, norm: string): string {
  return JSON.stringify(['workspace-theme', workspaceId, modelKey, norm]);
}

export function pairAnswerClaimKey(itemA: string, itemB: string, promptVersion: string): string {
  const [a, b] = itemA < itemB ? [itemA, itemB] : [itemB, itemA];
  return JSON.stringify(['story-pair', a, b, promptVersion]);
}

export interface ClaimAdoption<T> { value: T }
export interface WorkClaimOptions<T> {
  signal?: AbortSignal;
  pollMs?: number;
  leaseMs?: number;
  /** Return a stored result to adopt, or null to continue to claim/work. */
  check?: (db: Kysely<Database>) => Promise<ClaimAdoption<T> | null>;
}

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

async function tryAcquire(db: Kysely<Database>, key: string, holder: string, leaseMs: number): Promise<boolean> {
  const result = await sql<{ holder: string }>`
    insert into work_claim (key, holder, expires_at, updated_at)
    values (${key}, ${holder}, now() + (${leaseMs} * interval '1 millisecond'), now())
    on conflict (key) do update set
      holder = excluded.holder, expires_at = excluded.expires_at, updated_at = now()
    where work_claim.expires_at <= now()
    returning holder
  `.execute(db);
  return result.rows.length > 0;
}

async function releaseKeys(db: Kysely<Database>, keys: readonly string[], holder: string): Promise<void> {
  if (!keys.length) return;
  await sql`delete from work_claim where key = any(${keys}::text[]) and holder = ${holder}`.execute(db);
}

async function tryAcquireAll(db: Kysely<Database>, keys: readonly string[], holder: string, leaseMs: number): Promise<boolean> {
  const held: string[] = [];
  try {
    for (const key of keys) {
      if (await tryAcquire(db, key, holder, leaseMs)) held.push(key);
      else { await releaseKeys(db, held, holder); return false; }
    }
    return true;
  } catch (error) {
    await releaseKeys(db, held, holder).catch(() => {});
    throw error;
  }
}

function startRenewal(db: Kysely<Database>, keys: readonly string[], holder: string, leaseMs: number): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void sql`update work_claim set expires_at = now() + (${leaseMs} * interval '1 millisecond'), updated_at = now()
      where key = any(${keys}::text[]) and holder = ${holder}`.execute(db)
      .catch(() => { console.warn('Shared-work lease renewal failed; another caller may take over the work.'); })
      .finally(() => { running = false; });
  }, Math.max(50, Math.floor(leaseMs / 3)));
  return () => clearInterval(timer);
}

export class LeaseLostError extends Error {}
export function leaseLost(): never {
  console.warn('Shared-work lease was lost before the result was written; skipping the write.');
  throw new LeaseLostError('Shared-work lease lost');
}

export interface ClaimWorkInfo {
  waited: boolean;
  /** True while this caller still holds every key of its shared lease (always true without a claim). */
  stillOwns: () => Promise<boolean>;
}

/**
 * Run `work` under a shared lease for `keys`, or return null to run it without a claim when claims
 * do not apply (personal work, job concurrency 1, or inside an existing transaction).
 */
export async function withWorkClaim<T>(
  db: Kysely<Database>,
  shared: boolean,
  keys: readonly string[],
  opts: WorkClaimOptions<T>,
  work: (info: ClaimWorkInfo) => Promise<T>,
): Promise<T> {
  const check = async (): Promise<ClaimAdoption<T> | null> => opts.check ? opts.check(db) : null;
  const noClaim = async (): Promise<T> => {
    const adopted = await check();
    if (adopted) return adopted.value;
    return work({ waited: false, stillOwns: async () => true });
  };
  if (!shared || keys.length === 0 || !claimsActive() || db.isTransaction) return noClaim();
  const uniqueKeys = [...new Set(keys)].sort();
  const leaseMs = opts.leaseMs ?? DEFAULT_LEASE_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  let waited = false;
  let polls = 0;
  for (;;) {
    throwIfAborted(opts.signal);
    const adoptedBefore = await check();
    if (adoptedBefore) return adoptedBefore.value;
    const holder = `${process.pid}:${randomUUID()}`;
    if (await tryAcquireAll(db, uniqueKeys, holder, leaseMs)) {
      const stopRenewal = startRenewal(db, uniqueKeys, holder, leaseMs);
      let lostLease = false;
      try {
        const adoptedAfter = await check();
        if (adoptedAfter) return adoptedAfter.value;
        const stillOwns = async () => {
          const rows = (await sql<{ key: string }>`select key from work_claim
            where key = any(${uniqueKeys}::text[]) and holder = ${holder}`.execute(db)).rows;
          return rows.length === uniqueKeys.length;
        };
        return await work({ waited, stillOwns });
      } catch (error) {
        if (error instanceof LeaseLostError) lostLease = true;
        else throw error;
      } finally {
        stopRenewal();
        await releaseKeys(db, uniqueKeys, holder).catch(() => {});
      }
      if (lostLease) { waited = true; continue; }
    }
    waited = true;
    polls++;
    const backoff = Math.min(1000, pollMs * 2 ** Math.min(polls - 1, 2));
    const jitter = 0.75 + Math.random() * 0.5;
    await abortableSleep(Math.round(backoff * jitter), opts.signal);
  }
}

// Only item-specific failures are negatively cached. Configuration errors (400/401/403/404, no
// model), timeouts and server errors stay retryable so fixing the setting or endpoint recovers.
const NEGATIVE_CACHE_ERRORS = new Set(['model-invalid-json', 'model-no-vector', 'model-bad-vectors', 'model-truncated']);
export function isNegativeCacheableError(error: string | null | undefined): boolean {
  return typeof error === 'string' && NEGATIVE_CACHE_ERRORS.has(error);
}

export function isRecentFailure(row: Pick<EnrichmentRow, 'updated_at'>, now = Date.now()): boolean {
  if (!row.updated_at) return false;
  const updated = new Date(row.updated_at).getTime();
  return Number.isFinite(updated) && now - updated < NEGATIVE_CACHE_MS;
}

/**
 * What a caller does with a stored enrichment row. A waiter adopts `done` and `unsupported` rows;
 * with claims on, a recent deterministic failure is negatively cached for a day so later
 * workspaces do not retry it. Transient failures (429, 5xx, timeout, transport) and stale failures
 * return null, so the caller claims the work and tries once itself. With claims off (concurrency
 * 1), only a done row is reused, matching main's behaviour.
 */
export function adoptStoredStatus(row: EnrichmentRow | null, opts: { claims: boolean; negativeCache?: boolean; now?: number }): 'skipped' | 'unsupported' | 'failed' | null {
  if (!row) return null;
  if (row.status === 'done') return 'skipped';
  if (!opts.claims) return null;
  if (row.status === 'unsupported') return 'unsupported';
  if (row.status === 'failed' && opts.negativeCache && isNegativeCacheableError(row.error) && isRecentFailure(row, opts.now)) return 'failed';
  return null;
}
