import { parsePositiveInt } from '../config.ts';
import { withLegacyEnv } from '../env.ts';

export type ModelEndpointKind = 'chat' | 'embedding';
export interface ModelConcurrencyLimits { chat: number; embedding: number }

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** A FIFO counting semaphore whose waiters can be aborted (for Stop). */
class Semaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];
  readonly limit: number;
  constructor(limit: number) { this.limit = limit; }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(signal.reason ?? abortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private deliver(waiter: Waiter): void {
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(this.releaser());
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) this.deliver(next);
      else this.active--;
    };
  }
}

function abortError(): Error {
  return new DOMException('This operation was aborted', 'AbortError');
}

let limits: ModelConcurrencyLimits = { chat: 1, embedding: 1 };
let sems: Record<ModelEndpointKind, Semaphore> = { chat: new Semaphore(1), embedding: new Semaphore(1) };
// One reserved slot per endpoint for interactive calls (Settings → Models Test, model checks) so
// they never wait behind a full pipeline queue.
let interactiveSems: Record<ModelEndpointKind, Semaphore> = { chat: new Semaphore(1), embedding: new Semaphore(1) };
let loaded = false;

function loadFromEnv(): void {
  if (loaded) return;
  const env = withLegacyEnv(process.env);
  configureModelConcurrency({
    chat: parsePositiveInt(env.LF_MODEL_CONCURRENCY_CHAT, 1),
    embedding: parsePositiveInt(env.LF_MODEL_CONCURRENCY_EMBEDDING, 1),
  });
}

/**
 * Set the process-wide model request limits. Called once at core start from the environment, and
 * by tests and the load test before any work starts. A changed limit gets a fresh semaphore.
 */
export function configureModelConcurrency(next: Partial<ModelConcurrencyLimits>): void {
  const merged: ModelConcurrencyLimits = {
    chat: Math.max(1, Math.trunc(next.chat ?? limits.chat)),
    embedding: Math.max(1, Math.trunc(next.embedding ?? limits.embedding)),
  };
  for (const kind of ['chat', 'embedding'] as const) {
    if (!loaded || merged[kind] !== limits[kind]) sems[kind] = new Semaphore(merged[kind]);
  }
  limits = merged;
  loaded = true;
}

export function modelConcurrencyLimits(): ModelConcurrencyLimits {
  loadFromEnv();
  return { ...limits };
}

/** Acquire one slot for a model request; the returned function releases it. */
export async function acquireModelSlot(kind: ModelEndpointKind, signal?: AbortSignal, interactive = false): Promise<() => void> {
  loadFromEnv();
  return (interactive ? interactiveSems[kind] : sems[kind]).acquire(signal);
}

/** Sleep that rejects as soon as the signal aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
