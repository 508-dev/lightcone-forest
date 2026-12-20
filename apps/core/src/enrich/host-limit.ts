import { parsePositiveInt } from '../config.ts';
import { createHash } from 'node:crypto';

/** No request was sent. The caller can retry after this time. */
export class HostDeferredError extends Error {
  readonly until: number;
  readonly kind: 'blocked' | 'paused' | 'gap' | 'busy';
  constructor(until: number, kind: 'blocked' | 'paused' | 'gap' | 'busy') {
    super(kind === 'blocked' ? 'host temporarily blocked' : kind === 'paused' ? 'host temporarily paused' : 'host request deferred');
    this.until = until;
    this.kind = kind;
  }
}

interface Waiter {
  signal: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  abort: () => void;
  deadline: number;
}
/** Where refusal evidence came from: shared sources, Hacker News (public), or personal sources. */
export type HostEvidenceScope = 'shared' | 'personal' | 'hn';
type Refusal = { path: string; source: string; at: number; scope: HostEvidenceScope };
interface HostState {
  active: number;
  waiters: Waiter[];
  blockedUntil: number;
  nextStart: number;
  lastStart: number;
  crawlDelay: number;
  crawlUntil: number;
  refusedUntil: number;
  refusedReason?: string;
  lastEvidenceAt: number;
  refusals: Refusal[];
  timer?: ReturnType<typeof setTimeout>;
}

// One core owns the worker for a database. No paths, credentials or bodies are retained.
const hosts = new Map<string, HostState>();
let lookups = 0;
const key = (host: string) => host.toLowerCase().replace(/\.+$/, '');
const nonnegative = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return value !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
};
const concurrency = () => parsePositiveInt(process.env.LF_FETCH_HOST_CONCURRENCY, 1);
const minimumGap = () => nonnegative(process.env.LF_FETCH_HOST_GAP_MS, 0);

function stateFor(host: string): HostState {
  const now = Date.now();
  if (++lookups % 256 === 0) {
    for (const [name, state] of hosts) {
      if (!state.active && !state.waiters.length && Math.max(state.blockedUntil, state.nextStart, state.crawlUntil, state.refusedUntil, state.lastEvidenceAt + 600_000) <= now) hosts.delete(name);
    }
  }
  const name = key(host);
  let state = hosts.get(name);
  if (!state) {
    state = { active: 0, waiters: [], blockedUntil: 0, nextStart: 0, lastStart: 0, crawlDelay: 0, crawlUntil: 0, refusedUntil: 0, lastEvidenceAt: 0, refusals: [] };
    hosts.set(name, state);
  }
  return state;
}

function pump(host: string, state: HostState): void {
  if (state.timer) { clearTimeout(state.timer); state.timer = undefined; }
  while (state.waiters.length) {
    const now = Date.now();
    const waiter = state.waiters[0]!;
    const pause = state.blockedUntil - now;
    const gap = state.nextStart - now;
    if (pause > 0 || gap > waiter.deadline - now) {
      state.waiters.shift();
      waiter.signal.removeEventListener('abort', waiter.abort);
      waiter.reject(new HostDeferredError(pause > 0 ? state.blockedUntil : state.nextStart,
        pause > 0 ? (state.refusedReason && state.refusedUntil > now ? 'blocked' : 'paused') : 'gap'));
      continue;
    }
    if (state.active >= concurrency()) return;
    const wait = Math.max(pause, gap);
    if (wait > 0) {
      state.timer = setTimeout(() => { state.timer = undefined; pump(host, state); }, Math.min(wait, 2_147_483_647));
      return;
    }
    state.waiters.shift();
    waiter.signal.removeEventListener('abort', waiter.abort);
    if (waiter.signal.aborted) { waiter.reject(signalError(waiter.signal)); continue; }
    state.active++;
    state.lastStart = Date.now();
    state.nextStart = state.lastStart + Math.max(minimumGap(), state.crawlUntil > Date.now() ? state.crawlDelay : 0);
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      state.active--;
      pump(host, state);
      if (!state.active && !state.waiters.length && Math.max(state.blockedUntil, state.nextStart, state.crawlUntil, state.refusedUntil, state.lastEvidenceAt + 600_000) <= Date.now() && hosts.get(key(host)) === state) hosts.delete(key(host));
    });
  }
}

/** Keep a robots crawl delay no longer than the robots cache entry that supplied it. */
export function setHostCrawlDelay(host: string, delayMs: number, expiresAt: number): void {
  if (delayMs <= 0 && !hosts.has(key(host))) return;
  const state = stateFor(host);
  const newPolicy = state.crawlUntil !== expiresAt;
  const previous = state.crawlUntil > Date.now() ? state.crawlDelay : 0;
  state.crawlDelay = Math.min(60_000, Math.max(previous, delayMs, 0));
  state.crawlUntil = state.crawlDelay ? Math.max(state.crawlUntil, expiresAt) : 0;
  // The robots request may already have released its slot and been discarded.
  // Waiting from policy receipt is conservative and also covers that case.
  if (newPolicy && state.crawlDelay) state.nextStart = Math.max(state.nextStart, Date.now() + state.crawlDelay);
  pump(host, state);
}

/** Drop a cached robots delay when its origin is evicted; preserve any gap already due. */
export function forgetHostCrawlDelay(host: string, expiresAt: number): void {
  const state = hosts.get(key(host));
  if (!state || state.crawlUntil !== expiresAt) return;
  state.crawlDelay = 0;
  state.crawlUntil = 0;
  if (!state.active && !state.waiters.length && Math.max(state.blockedUntil, state.nextStart, state.refusedUntil, state.lastEvidenceAt + 600_000) <= Date.now()) hosts.delete(key(host));
}

function signalError(signal: AbortSignal): unknown {
  return (signal.reason as { name?: unknown } | undefined)?.name === 'TimeoutError'
    ? new HostDeferredError(Date.now() + 5000, 'busy') : signal.reason;
}

/** A process-wide host slot; queueing and rate-limit waits count towards the request deadline. */
export function acquireSharedHost(host: string, signal: AbortSignal, maxGap = Infinity): Promise<() => void> {
  if (signal.aborted) return Promise.reject(signalError(signal));
  const state = stateFor(host);
  return new Promise((resolve, reject) => {
    const waiter: Waiter = { signal, resolve, reject, deadline: Date.now() + maxGap, abort: () => {
      const index = state.waiters.indexOf(waiter);
      if (index >= 0) state.waiters.splice(index, 1);
      reject(signalError(signal));
      pump(host, state);
    } };
    signal.addEventListener('abort', waiter.abort, { once: true });
    state.waiters.push(waiter);
    pump(host, state);
  });
}

/** A 408, 429 or 503 tells all callers to give the host time to recover. */
export function noteHostResponse(host: string, status: number, retryAfter: string | null, now = Date.now(), articlePath?: string, source?: string, scope: HostEvidenceScope = 'personal'): void {
  if (status === 403 && articlePath !== undefined && source !== undefined) { noteHostRefusal(host, articlePath, 'access was denied', now, source, scope); return; }
  if (status !== 408 && status !== 429 && status !== 503) {
    if (status === 200) {
      const state = hosts.get(key(host));
      if (state) { state.refusals = []; if (state.blockedUntil <= now) { state.refusedUntil = 0; state.refusedReason = undefined; } }
    }
    return;
  }
  const seconds = retryAfter === null || retryAfter.trim() === '' ? NaN : Number(retryAfter);
  const date = retryAfter === null ? NaN : Date.parse(retryAfter);
  const until = Number.isFinite(seconds) ? (seconds >= 0 ? now + seconds * 1000 : now + 60_000)
    : Number.isFinite(date) ? Math.max(now, date) : now + 60_000;
  const state = stateFor(host);
  state.blockedUntil = Math.max(state.blockedUntil, Math.min(until, now + 3_600_000));
  pump(host, state);
}

/** Evidence crosses the refusal threshold: 3 events across at least 2 paths and 2 sources. */
function crossesThreshold(evidence: readonly Refusal[]): boolean {
  return evidence.length >= 3 && new Set(evidence.map(entry => entry.path)).size >= 2
    && new Set(evidence.map(entry => entry.source)).size >= 2;
}

export function noteHostRefusal(host: string, path: string, reason: string, now = Date.now(), source?: string, scope: HostEvidenceScope = 'personal'): void {
  if (!source) return;
  const state = stateFor(host);
  // Keep only short opaque path identifiers, never URLs or credentials.
  const id = createHash('sha256').update(path).digest('hex').slice(0, 16);
  const sourceId = createHash('sha256').update(source).digest('hex').slice(0, 16);
  state.refusals = [...state.refusals.filter(entry => now - entry.at < 600_000), { path: id, source: sourceId, at: now, scope }].slice(-100);
  state.lastEvidenceAt = now;
  // Politeness counts all evidence, including personal sources.
  if (!crossesThreshold(state.refusals)) return;
  state.refusedReason = reason;
  state.refusedUntil = now + 300_000;
  state.blockedUntil = Math.max(state.blockedUntil, now + 300_000);
  pump(host, state);
}

export function noteHostTimeout(host: string, path: string, now = Date.now(), source?: string, scope: HostEvidenceScope = 'personal'): void {
  const state = stateFor(host);
  if (state.refusedUntil <= now) state.refusedReason = undefined;
  noteHostRefusal(host, path, 'requests repeatedly timed out', now, source, scope);
}

export function hostRefusal(host: string, now = Date.now()): { reason: string; backedOff: boolean; until: number } | null {
  const state = hosts.get(key(host));
  if (!state?.refusedReason || state.refusedUntil <= now) return null;
  return { reason: state.refusedReason, backedOff: state.blockedUntil > now, until: state.blockedUntil };
}

/**
 * Hosts currently marked blocked or refused by #25's process-local evidence; hosts and reasons only.
 * `shared` says the shared-source/Hacker News evidence alone crosses the refusal threshold; `hn`
 * says the host was reached through Hacker News (public). The console decides whether a host can be
 * named from these flags and the k-anonymity threshold.
 */
export function blockedHosts(now = Date.now()): Array<{ host: string; reason: string; until: number; shared: boolean; hn: boolean }> {
  const out: Array<{ host: string; reason: string; until: number; shared: boolean; hn: boolean }> = [];
  for (const [host, state] of hosts) {
    const refusal = hostRefusal(host, now);
    if (!refusal) continue;
    const sharedEvidence = state.refusals.filter(entry => entry.scope === 'shared' || entry.scope === 'hn');
    out.push({
      host, reason: refusal.reason, until: refusal.until,
      shared: crossesThreshold(sharedEvidence),
      hn: sharedEvidence.some(entry => entry.scope === 'hn'),
    });
  }
  return out.sort((a, b) => a.host.localeCompare(b.host));
}
