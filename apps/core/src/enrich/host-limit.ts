import { abortableSleep } from '../models/concurrency.ts';

interface HostState {
  tail: Promise<void>;
  waiting: number;
  blockedUntil: number;
}

// One core owns the worker for a database. Keep this state shared across its callers, including
// redirect hops. No URLs, paths, credentials or response bodies are retained here.
const hosts = new Map<string, HostState>();
let lookups = 0;

function key(host: string): string { return host.toLowerCase().replace(/\.+$/, ''); }

function stateFor(host: string): HostState {
  const now = Date.now();
  if (++lookups % 256 === 0) {
    for (const [name, state] of hosts) {
      if (state.waiting === 0 && state.blockedUntil <= now) hosts.delete(name);
    }
  }
  const name = key(host);
  let state = hosts.get(name);
  if (!state) {
    state = { tail: Promise.resolve(), waiting: 0, blockedUntil: 0 };
    hosts.set(name, state);
  }
  return state;
}

/** One request at a time per host across the process. Waiting honours the request deadline. */
export async function acquireSharedHost(host: string, signal: AbortSignal): Promise<() => void> {
  const state = stateFor(host);
  const previous = state.tail;
  let unlock!: () => void;
  const slot = new Promise<void>(resolve => { unlock = resolve; });
  state.tail = previous.then(() => slot);
  state.waiting++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.waiting--;
    unlock();
    if (state.waiting === 0 && state.blockedUntil <= Date.now() && hosts.get(key(host)) === state) hosts.delete(key(host));
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      previous.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
    while (state.blockedUntil > Date.now()) await abortableSleep(Math.min(state.blockedUntil - Date.now(), 2_147_483_647), signal);
    signal.throwIfAborted();
    return release;
  } catch (error) {
    // Do not let an aborted waiter release the next caller ahead of its predecessor.
    void previous.then(release);
    throw error;
  }
}

/** A 429 or 503 tells all callers to give the host time to recover. */
export function noteHostResponse(host: string, status: number, retryAfter: string | null, now = Date.now()): void {
  if (status !== 429 && status !== 503) return;
  const seconds = retryAfter === null || retryAfter.trim() === '' ? NaN : Number(retryAfter);
  const date = retryAfter === null ? NaN : Date.parse(retryAfter);
  const until = Number.isFinite(seconds) ? now + Math.max(0, seconds) * 1000
    : Number.isFinite(date) ? Math.max(now, date) : now + 60_000;
  const state = stateFor(host);
  state.blockedUntil = Math.max(state.blockedUntil, until);
}
