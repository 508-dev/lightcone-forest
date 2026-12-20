import { parsePositiveInt } from '../config.ts';

interface Waiter {
  signal: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  abort: () => void;
}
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
  timeouts: number;
  lastTimeout: number;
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
      if (!state.active && !state.waiters.length && Math.max(state.blockedUntil, state.nextStart, state.crawlUntil, state.refusedUntil) <= now) hosts.delete(name);
    }
  }
  const name = key(host);
  let state = hosts.get(name);
  if (!state) {
    state = { active: 0, waiters: [], blockedUntil: 0, nextStart: 0, lastStart: 0, crawlDelay: 0, crawlUntil: 0, refusedUntil: 0, timeouts: 0, lastTimeout: 0 };
    hosts.set(name, state);
  }
  return state;
}

function pump(host: string, state: HostState): void {
  if (state.timer) { clearTimeout(state.timer); state.timer = undefined; }
  while (state.waiters.length && state.active < concurrency()) {
    const wait = Math.max(state.blockedUntil, state.nextStart) - Date.now();
    if (wait > 0) {
      state.timer = setTimeout(() => { state.timer = undefined; pump(host, state); }, Math.min(wait, 2_147_483_647));
      return;
    }
    const waiter = state.waiters.shift()!;
    waiter.signal.removeEventListener('abort', waiter.abort);
    if (waiter.signal.aborted) { waiter.reject(waiter.signal.reason); continue; }
    state.active++;
    state.lastStart = Date.now();
    state.nextStart = state.lastStart + Math.max(minimumGap(), state.crawlUntil > Date.now() ? state.crawlDelay : 0);
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      state.active--;
      pump(host, state);
      if (!state.active && !state.waiters.length && Math.max(state.blockedUntil, state.nextStart, state.crawlUntil, state.refusedUntil) <= Date.now() && hosts.get(key(host)) === state) hosts.delete(key(host));
    });
  }
}

/** Keep a robots crawl delay no longer than the robots cache entry that supplied it. */
export function setHostCrawlDelay(host: string, delayMs: number, expiresAt: number): void {
  const state = stateFor(host);
  const newPolicy = state.crawlUntil !== expiresAt;
  const previous = state.crawlUntil > Date.now() ? state.crawlDelay : 0;
  state.crawlDelay = Math.max(previous, delayMs, 0);
  state.crawlUntil = Math.max(state.crawlUntil, expiresAt);
  // The robots request may already have released its slot and been discarded.
  // Waiting from policy receipt is conservative and also covers that case.
  if (newPolicy && state.crawlDelay) state.nextStart = Math.max(state.nextStart, Date.now() + state.crawlDelay);
  pump(host, state);
}

/** A process-wide host slot; queueing and rate-limit waits count towards the request deadline. */
export function acquireSharedHost(host: string, signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const state = stateFor(host);
  return new Promise((resolve, reject) => {
    const waiter: Waiter = { signal, resolve, reject, abort: () => {
      const index = state.waiters.indexOf(waiter);
      if (index >= 0) state.waiters.splice(index, 1);
      reject(signal.reason);
      pump(host, state);
    } };
    signal.addEventListener('abort', waiter.abort, { once: true });
    state.waiters.push(waiter);
    pump(host, state);
  });
}

/** A 429 or 503 tells all callers to give the host time to recover. */
export function noteHostResponse(host: string, status: number, retryAfter: string | null, now = Date.now()): void {
  if (status === 403) { noteHostRefusal(host, 'access was denied', now); return; }
  if (status !== 429 && status !== 503) {
    if (status === 200) {
      const state = hosts.get(key(host));
      if (state) { state.timeouts = 0; if (state.blockedUntil <= now) { state.refusedUntil = 0; state.refusedReason = undefined; } }
    }
    return;
  }
  const seconds = retryAfter === null || retryAfter.trim() === '' ? NaN : Number(retryAfter);
  const date = retryAfter === null ? NaN : Date.parse(retryAfter);
  const until = Number.isFinite(seconds) ? (seconds >= 0 ? now + seconds * 1000 : now + 60_000)
    : Number.isFinite(date) ? Math.max(now, date) : now + 60_000;
  const state = stateFor(host);
  state.blockedUntil = Math.max(state.blockedUntil, until);
  if (status === 429) { state.refusedUntil = Math.max(state.refusedUntil, now + 3_600_000); state.refusedReason = 'requests were rate limited'; }
  pump(host, state);
}

export function noteHostRefusal(host: string, reason: string, now = Date.now()): void {
  const state = stateFor(host);
  state.refusedReason = reason;
  state.refusedUntil = now + 3_600_000;
  state.blockedUntil = Math.max(state.blockedUntil, now + 300_000);
  pump(host, state);
}

export function noteHostTimeout(host: string, now = Date.now()): void {
  const state = stateFor(host);
  if (state.refusedUntil <= now) state.refusedReason = undefined;
  state.timeouts = now - state.lastTimeout < 3_600_000 ? state.timeouts + 1 : 1;
  state.lastTimeout = now;
  if (state.timeouts >= 2) noteHostRefusal(host, 'requests repeatedly timed out', now);
  else state.refusedUntil = Math.max(state.refusedUntil, now + 3_600_000);
}

export function hostRefusal(host: string, now = Date.now()): { reason: string; backedOff: boolean } | null {
  const state = hosts.get(key(host));
  if (!state?.refusedReason || state.refusedUntil <= now) return null;
  return { reason: state.refusedReason, backedOff: state.blockedUntil > now };
}
