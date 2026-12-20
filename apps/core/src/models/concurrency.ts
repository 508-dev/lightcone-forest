import { parsePositiveInt } from '../config.ts';
import { withLegacyEnv } from '../env.ts';

export type ModelEndpointKind = 'chat' | 'embedding';
export interface ModelConcurrencyLimits { chat: number; embedding: number }
export interface BackgroundModelLimits { sharePercent: number; rpmChat: number; rpmEmbedding: number }
export const DEFAULT_BACKGROUND_MODEL_LIMITS: BackgroundModelLimits = { sharePercent: 50, rpmChat: 60, rpmEmbedding: 60 };

/** Why a background model request did not start. The background job stops its batch and retries later. */
export class BackgroundDeferredError extends Error {
  readonly kind: 'slot' | 'share' | 'budget';
  readonly until?: number;
  constructor(kind: 'slot' | 'share' | 'budget', until?: number) {
    super(`background model request deferred (${kind})`);
    this.name = 'BackgroundDeferredError';
    this.kind = kind;
    this.until = until;
  }
}

/** One background operation (for example one summary request and its retry) may wait briefly for
 * budget or a slot after its first request has been sent, instead of throwing away the completed
 * call. The wait is capped so a batch stays near its time box. */
export interface BackgroundOperation { started: boolean }
export const MAX_BACKGROUND_OPERATION_WAIT_MS = 5_000;

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** A FIFO counting semaphore whose waiters can be aborted (for Stop). Background callers never wait:
 * they either take a free slot under their share and request budget, or defer immediately so runs win. */
class Semaphore {
  private active = 0;
  private activeBackground = 0;
  private readonly waiters: Waiter[] = [];
  readonly limit: number;
  constructor(limit: number) { this.limit = limit; }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.releaser(false));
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

  async acquireBackground(kind: ModelEndpointKind, signal?: AbortSignal, operation?: BackgroundOperation): Promise<() => void> {
    if (signal?.aborted) throw signal.reason ?? abortError();
    loadBackgroundFromEnv();
    const deadline = Date.now() + MAX_BACKGROUND_OPERATION_WAIT_MS;
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? abortError();
      const now = Date.now();
      const timestamps = requestWindows[kind];
      pruneWindow(timestamps, now);
      const shareLimit = backgroundSlotLimitForKind(kind, this.limit);
      const budget = kind === 'chat' ? backgroundLimits.rpmChat : backgroundLimits.rpmEmbedding;
      let blocked: BackgroundDeferredError | null = null;
      if (shareLimit <= 0) blocked = new BackgroundDeferredError('share');
      else if (this.active >= this.limit) blocked = new BackgroundDeferredError('slot');
      else if (this.activeBackground >= shareLimit) blocked = new BackgroundDeferredError('share');
      else if (budget <= 0) blocked = new BackgroundDeferredError('budget', now + 60_000);
      else if (timestamps.length >= budget) blocked = new BackgroundDeferredError('budget', (timestamps[0] ?? now) + 60_050);
      if (blocked) {
        if (!operation?.started) throw blocked;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw blocked;
        let waitMs = Math.min(remaining, 50);
        if (blocked.kind === 'budget' && blocked.until) waitMs = Math.min(remaining, Math.max(1, blocked.until - Date.now()));
        await abortableSleep(Math.max(1, waitMs), signal);
        continue;
      }
      timestamps.push(now);
      backgroundCounts[kind]++;
      if (timestamps.length > backgroundPeaks[kind]) backgroundPeaks[kind] = timestamps.length;
      this.active++;
      this.activeBackground++;
      if (operation) operation.started = true;
      return this.releaser(true);
    }
  }

  private deliver(waiter: Waiter): void {
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(this.releaser(false));
  }

  private releaser(background: boolean): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (background) this.activeBackground--;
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

let backgroundLimits: BackgroundModelLimits = { ...DEFAULT_BACKGROUND_MODEL_LIMITS };
let backgroundLoaded = false;
let backgroundWindowsWereSeeded = false;
const requestWindows: Record<ModelEndpointKind, number[]> = { chat: [], embedding: [] };
const backgroundCounts: Record<ModelEndpointKind, number> = { chat: 0, embedding: 0 };
const backgroundPeaks: Record<ModelEndpointKind, number> = { chat: 0, embedding: 0 };
const WINDOW_MS = 60_000;

function loadFromEnv(): void {
  if (loaded) return;
  const env = withLegacyEnv(process.env);
  configureModelConcurrency({
    chat: parsePositiveInt(env.LF_MODEL_CONCURRENCY_CHAT, 1),
    embedding: parsePositiveInt(env.LF_MODEL_CONCURRENCY_EMBEDDING, 1),
  });
}

function boundedInt(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= max ? n : fallback;
}

function loadBackgroundFromEnv(): void {
  if (backgroundLoaded) return;
  const env = withLegacyEnv(process.env);
  configureBackgroundModelLimits({
    sharePercent: boundedInt(env.LF_PREFETCH_MODEL_SHARE, DEFAULT_BACKGROUND_MODEL_LIMITS.sharePercent, 100),
    rpmChat: boundedInt(env.LF_PREFETCH_CHAT_RPM, DEFAULT_BACKGROUND_MODEL_LIMITS.rpmChat, 1_000_000),
    rpmEmbedding: boundedInt(env.LF_PREFETCH_EMBEDDING_RPM, DEFAULT_BACKGROUND_MODEL_LIMITS.rpmEmbedding, 1_000_000),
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

/** Set the background job's share of model slots and its rolling-minute request budgets. */
export function configureBackgroundModelLimits(next: Partial<BackgroundModelLimits>): void {
  const sharePercent = Math.min(100, Math.max(0, Math.trunc(next.sharePercent ?? backgroundLimits.sharePercent)));
  const rpmChat = Math.min(1_000_000, Math.max(0, Math.trunc(next.rpmChat ?? backgroundLimits.rpmChat)));
  const rpmEmbedding = Math.min(1_000_000, Math.max(0, Math.trunc(next.rpmEmbedding ?? backgroundLimits.rpmEmbedding)));
  backgroundLimits = { sharePercent, rpmChat, rpmEmbedding };
  backgroundLoaded = true;
}

export function backgroundModelLimits(): BackgroundModelLimits {
  loadBackgroundFromEnv();
  return { ...backgroundLimits };
}

function backgroundSlotLimitForKind(_kind: ModelEndpointKind, limit: number): number {
  const { sharePercent } = backgroundLimits;
  if (sharePercent <= 0) return 0;
  // With one slot, any positive share still lets background work run while no run is waiting.
  return Math.max(1, Math.floor((limit * sharePercent) / 100));
}

export function backgroundSlotLimit(kind: ModelEndpointKind): number {
  loadFromEnv();
  loadBackgroundFromEnv();
  return backgroundSlotLimitForKind(kind, limits[kind]);
}

function pruneWindow(timestamps: number[], now = Date.now()): void {
  const cutoff = now - WINDOW_MS;
  let drop = 0;
  while (drop < timestamps.length && timestamps[drop]! <= cutoff) drop++;
  if (drop > 0) timestamps.splice(0, drop);
}

/** Background requests started during the last minute, per endpoint. */
export function backgroundRequestRate(kind: ModelEndpointKind): number {
  loadBackgroundFromEnv();
  pruneWindow(requestWindows[kind]);
  return requestWindows[kind].length;
}

/** Cumulative background HTTP request starts since process start (or the last reset), for tests and load tests. */
export function backgroundRequestCount(kind: ModelEndpointKind): number {
  return backgroundCounts[kind];
}

/** The most background requests started in any rolling minute since process start (or the last reset). */
export function backgroundPeakRate(kind: ModelEndpointKind): number {
  return backgroundPeaks[kind];
}

/** Seed the rolling windows from recent no-workspace usage rows at process start. */
export function seedBackgroundRequestWindows(entries: ReadonlyArray<{ kind: ModelEndpointKind; at: number }>, now = Date.now()): void {
  const cutoff = now - WINDOW_MS;
  for (const kind of ['chat', 'embedding'] as const) {
    const times = entries.filter(entry => entry.kind === kind && entry.at > cutoff && entry.at <= now)
      .map(entry => entry.at).sort((a, b) => a - b);
    requestWindows[kind] = times;
    if (times.length > backgroundPeaks[kind]) backgroundPeaks[kind] = times.length;
  }
  backgroundWindowsWereSeeded = true;
}

export function backgroundWindowsSeeded(): boolean {
  return backgroundWindowsWereSeeded;
}

/** Tests only: pretend every timestamp in the rolling windows is this much older. */
export function ageBackgroundRequestWindows(ms: number): void {
  for (const kind of ['chat', 'embedding'] as const) {
    requestWindows[kind] = requestWindows[kind].map(at => at - Math.max(0, ms));
  }
}

/** Tests and the load test only: clear the rolling request windows and counters. */
export function resetBackgroundModelState(): void {
  requestWindows.chat = [];
  requestWindows.embedding = [];
  backgroundCounts.chat = 0;
  backgroundCounts.embedding = 0;
  backgroundPeaks.chat = 0;
  backgroundPeaks.embedding = 0;
  backgroundWindowsWereSeeded = false;
}

/**
 * Acquire one slot for a model request; the returned function releases it. A background request
 * throws BackgroundDeferredError instead of waiting when a run is in the way, the background share
 * is full, or its requests-per-minute budget is used up before the operation has started. Later
 * requests of a started operation wait (abortably, up to one budget window) for budget instead.
 */
export async function acquireModelSlot(kind: ModelEndpointKind, signal?: AbortSignal,
  options: { interactive?: boolean; background?: boolean; operation?: BackgroundOperation } | boolean = {}): Promise<() => void> {
  loadFromEnv();
  const opts = typeof options === 'boolean' ? { interactive: options } : options;
  if (opts.background) return sems[kind].acquireBackground(kind, signal, opts.operation);
  return (opts.interactive ? interactiveSems[kind] : sems[kind]).acquire(signal);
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
