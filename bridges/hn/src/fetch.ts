import { USER_AGENT } from '@lightcone-forest/schema';
export { USER_AGENT };

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class HttpError extends Error {
  readonly status: number;
  /** Retried by `withRetry` unless a caller that treats this status as final clears it. */
  retryable = true;
  constructor(url: string, status: number) {
    super(`GET ${url} → HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** A request that ran past its time limit; unlike a caller's abort, it is worth retrying. */
export class TimeoutError extends Error {
  constructor(url: string, timeoutMs: number) {
    super(`GET ${url} timed out after ${timeoutMs} ms`);
    this.name = 'TimeoutError';
  }
}

interface FetchOptions { timeoutMs?: number; signal?: AbortSignal; userAgent?: string; checkUrl?: (url: URL) => Promise<void> }
async function fetchTextOnce(url: string, timeoutMs: number, signal?: AbortSignal, userAgent = USER_AGENT, checkUrl?: (url: URL) => Promise<void>): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = url;
    for (let redirects = 0; ; redirects++) {
      await checkUrl?.(new URL(current));
      const res = await fetch(current, {
        headers: { 'User-Agent': userAgent, Accept: '*/*' }, redirect: 'manual',
        signal: signal ? AbortSignal.any([signal,controller.signal]) : controller.signal,
      });
      if ([301,302,303,307,308].includes(res.status)) {
        await res.body?.cancel();
        const location = res.headers.get('location');
        if (!location || redirects >= 5) throw new Error('Invalid or excessive redirect');
        current = new URL(location, current).href;
        continue;
      }
      if (!res.ok) throw new HttpError(current, res.status);
      return await res.text();
    }
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) throw new TimeoutError(url, timeoutMs);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchText(url: string, opts: FetchOptions = {}): Promise<string> {
  return fetchTextOnce(url, opts.timeoutMs ?? 15000, opts.signal, opts.userAgent, opts.checkUrl);
}

export async function fetchJson<T>(url: string, opts: FetchOptions = {}): Promise<T> {
  const text = await fetchText(url, opts);
  return JSON.parse(text) as T;
}

/** Retry `fn` with exponential backoff (1s, 2s, 4s, … capped at 30s). */
export async function withRetry<T>(fn: () => Promise<T>, retries = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (error instanceof Error && error.name === 'AbortError') throw error;
      if (typeof error === 'object' && error !== null && 'retryable' in error && error.retryable === false) throw error;
      if (attempt < retries) {
        await sleep(Math.min(30000, 1000 * 2 ** attempt));
      }
    }
  }
  throw lastError;
}

/**
 * Run `fn` over `items` with at most `concurrency` in flight, preserving order.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  }
  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}
