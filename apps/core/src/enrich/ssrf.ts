import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { REDDIT_DOMAINS, USER_AGENT, isIpLiteralHost } from '@lightcone-forest/schema';
import { acquireSharedHost, noteHostRefusal, noteHostResponse, noteHostTimeout } from './host-limit.ts';
import { activeFetchPolicy, optedOut } from '../instance/fetch-policy.ts';

/**
 * SSRF guard for the article fetcher.
 *
 * Two layers:
 *  1. `assertPublicHostname` resolves a hostname and rejects it if any address
 *     is private/loopback/link-local/reserved, or if the hostname is on the
 *     blocklist. This is called before every hop (including redirects).
 *  2. A pinned undici `Agent` does the check again at *connection* time via a
 *     custom `connect.lookup` that resolves, rejects blocked addresses, and
 *     connects only to an address it validated — closing the DNS-rebinding
 *     (TOCTOU) gap between check and connect.
 */

export type UnsupportedReason = 'blocked: not a public address' | 'blocked by robots.txt' | 'site opted out' | 'too large' | 'too many redirects' | 'unsupported content type' | 'no article text found' | 'unsupported address';
export class UnsupportedContentError extends Error {
  readonly reason?: UnsupportedReason;
  constructor(message: string, reason?: UnsupportedReason) { super(message); this.reason = reason; }
}

/** A non-200 HTTP response from a guarded fetch (the status is preserved so the
 * caller can decide whether to fall back, e.g. to the Internet Archive). */
export class HttpStatusError extends UnsupportedContentError {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;

// Hosts never fetched by the article fetcher. HN itself is crawled only by the
// bridge (which respects the 30-second crawl delay); a text post's URL points
// at news.ycombinator.com and must not be fetched as an article.
// Reddit-owned hosts are never fetched either; the list is shared with ingest validation.
const BLOCKED_HOSTNAMES = ['news.ycombinator.com', ...REDDIT_DOMAINS];

export function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return BLOCKED_HOSTNAMES.some((blocked) => lower === blocked || lower.endsWith(`.${blocked}`));
}

export function isBlockedIp(ip: string): boolean {
  if (ip.includes(':')) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('::ffff:')) return isBlockedIp(lower.slice(7)); // IPv4-mapped
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA fc00::/7
    if (/^fe[89ab]/.test(lower)) return true; // link-local fe80::/10
    if (lower.startsWith('ff')) return true; // multicast
    if (lower.startsWith('2001:db8')) return true; // documentation
    return false;
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true;
  const [a, b, c] = parts as [number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16/12
  if (a === 192 && b === 168) return true; // private 192.168/16
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast/reserved
  return false;
}

export type ResolveFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultResolve: ResolveFn = (hostname) => lookup(hostname, { all: true });

export async function assertPublicHostname(
  hostname: string,
  resolve: ResolveFn = defaultResolve,
): Promise<void> {
  if (isBlockedHostname(hostname)) {
    throw new UnsupportedContentError(`blocked hostname ${hostname}`, 'blocked: not a public address');
  }
  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      throw new UnsupportedContentError(`blocked address ${hostname}`, 'blocked: not a public address');
    }
    return;
  }
  const records = await resolve(hostname);
  if (records.length === 0) {
    throw new Error(`could not resolve ${hostname}`);
  }
  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new UnsupportedContentError(`blocked address ${hostname} → ${record.address}`, 'blocked: not a public address');
    }
  }
}

export type NetLookupCallback = (
  error: Error | null,
  address?: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

/**
 * Build a connection-time lookup for undici's Agent: resolve the hostname,
 * keep only non-blocked addresses, and connect only to those. If every address
 * is blocked, the connection fails.
 */
export function makePinnedLookup(
  resolveFn: ResolveFn,
): (hostname: string, options: { all?: boolean; family?: number }, callback: NetLookupCallback) => void {
  return (hostname, options, callback) => {
    resolveFn(hostname)
      .then((records) => {
        const allowed = records.filter((record) => !isBlockedIp(record.address));
        if (allowed.length === 0) {
          callback(new UnsupportedContentError(`blocked address ${hostname}`, 'blocked: not a public address'));
          return;
        }
        if (options.all) {
          callback(null, allowed, allowed[0]!.family);
        } else {
          callback(null, allowed[0]!.address, allowed[0]!.family);
        }
      })
      .catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error))));
  };
}

const defaultAgent = new Agent({
  connect: { lookup: makePinnedLookup(defaultResolve) },
} as never);

export interface FetchedArticle {
  html: string;
  contentType: string;
  finalUrl: string;
}

export interface SsrfDeps {
  /** API requests may POST JSON; redirects must be refused for secret bodies. */
  method?: 'GET' | 'POST';
  body?: string;
  refuseRedirects?: boolean;
  /** Bounded API error parsing; callers must never expose an error body. */
  readErrorBody?: boolean;
  /** Response size cap, bounded above by the normal fetcher cap. */
  maxBytes?: number;
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
  resolveFn?: ResolveFn;
  /** Per-request timeout in milliseconds (default 15s). */
  timeoutMs?: number;
  /** Optional host slot, held through the response body, including redirect hops. */
  acquireHost?: (hostname: string, signal: AbortSignal) => Promise<() => void>;
  /** Extra headers merged over the defaults. */
  headers?: Record<string, string>;
  /** Refuse IP-literal hosts on every hop, including redirects (Reddit captures). */
  refuseIpLiterals?: boolean;
  /** Optional article policy check, repeated for every redirect destination. */
  beforeHop?: (url: URL) => Promise<void>;
  /** A robots.txt 403 means an unavailable robots file, not a blocked article host. */
  robotsRequest?: boolean;
  /** Only article page responses count towards host-wide refusal evidence. */
  articleRequest?: boolean;
  /** Stable source identity for independent host-refusal evidence. */
  articleSourceId?: string;
  /** Whether the evidence comes from a shared source, Hacker News, or a personal source. */
  articleSourceScope?: 'shared' | 'personal' | 'hn';
  /** Robots policy is parsed from the capped prefix rather than discarded. */
  truncateBody?: boolean;
}

const defaultFetchFn = (input: string, init?: RequestInit): Promise<Response> =>
  undiciFetch(input, { ...init, dispatcher: defaultAgent } as never) as unknown as Promise<Response>;

async function readCapped(res: Response, maxBytes = MAX_BYTES, truncate = false): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      if (truncate) {
        chunks.push(decoder.decode(value.subarray(0, value.byteLength - (total - maxBytes)), { stream: true }), decoder.decode());
        const prefix = chunks.join('');
        return prefix.slice(0, Math.max(0, Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r')) + 1));
      }
      throw new UnsupportedContentError(`body exceeds ${maxBytes} bytes`, 'too large');
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join('');
}

function isTimeout(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current: unknown = error; current && typeof current === 'object' && !seen.has(current); current = (current as {cause?:unknown}).cause) {
    seen.add(current);
    const { name, code } = current as {name?:unknown;code?:unknown};
    if (name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(String(code))) return true;
  }
  return false;
}

/** Bound preliminary DNS work as well as the network request to the same deadline. */
function withDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export interface GuardedFetchResult {
  body: string;
  contentType: string;
  finalUrl: string;
  status: number;
  headers: Headers;
}

/**
 * Fetch a URL with the SSRF guard, pinned-DNS connections, redirect re-checks,
 * a timeout and a size cap. Returns the body, content type, final URL and HTTP
 * status without throwing on non-200 statuses (so the feed poller can handle
 * 304 Not Modified) and without enforcing a content type. SSRF refusals,
 * unsupported protocols, redirect loops and oversized bodies still throw.
 */
export async function fetchGuardedRaw(url: string, deps: SsrfDeps = {}): Promise<GuardedFetchResult> {
  const fetchFn = deps.fetchFn ?? defaultFetchFn;
  const resolveFn = deps.resolveFn ?? defaultResolve;
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  let signal = AbortSignal.timeout(timeoutMs);
  let deadline = Date.now() + timeoutMs;

  let current = url;
  const initialOrigin = new URL(url).origin;
  for (let redirects = 0; ; redirects++) {
    const parsed = new URL(current);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new UnsupportedContentError(`unsupported protocol ${parsed.protocol}`, 'unsupported address');
    }
    if (deps.refuseIpLiterals && isIpLiteralHost(parsed.hostname)) {
      throw new UnsupportedContentError(`blocked IP-literal host ${parsed.hostname}`, 'blocked: not a public address');
    }
    const policy = await withDeadline(activeFetchPolicy(), signal);
    if (optedOut(parsed.hostname, policy.optOut)) throw new UnsupportedContentError('site opted out', 'site opted out');
    if (deps.beforeHop) await withDeadline(deps.beforeHop(parsed), signal);
    let release: (() => void) | undefined;
    let releaseShared: (() => void) | undefined;
    try {
    release = await deps.acquireHost?.(parsed.hostname, signal);
    await withDeadline(assertPublicHostname(parsed.hostname.replace(/^\[|\]$/g, ''), resolveFn), signal);
    const headers = new Headers({
      'User-Agent': `${USER_AGENT} (+${policy.infoUrl})`,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
      ...(deps.headers ?? {}),
    });
    if (parsed.origin !== initialOrigin) {
      for (const key of ['authorization', 'cookie', 'if-none-match', 'if-modified-since']) headers.delete(key);
      parsed.username = ''; parsed.password = '';
    } else if (parsed.username || parsed.password) {
      headers.set('Authorization', `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString('base64')}`);
      parsed.username = ''; parsed.password = '';
    }

    // Reserve the shared slot after DNS and caller-specific waiting, immediately before
    // starting the HTTP request, so those delays cannot bunch up request starts.
    releaseShared = await acquireSharedHost(parsed.hostname, signal, Math.max(0, deadline - Date.now()));
    // Host spacing is not part of the HTTP request's own network timeout.
    signal = AbortSignal.timeout(timeoutMs);
    deadline = Date.now() + timeoutMs;
    const res = await fetchFn(parsed.href, {
      method: deps.method ?? 'GET',
      body: deps.body,
      redirect: 'manual',
      signal,
      headers,
    });
    if (res.status !== 200) noteHostResponse(parsed.hostname, res.status, res.headers.get('retry-after'), Date.now(), deps.articleRequest && !deps.robotsRequest ? parsed.pathname + parsed.search : undefined, deps.articleSourceId, deps.articleSourceScope);

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      if (deps.refuseRedirects || deps.method === 'POST') throw new UnsupportedContentError('API redirect refused');
      const location = res.headers.get('location');
      if (!location) throw new UnsupportedContentError('redirect without Location header');
      if (redirects >= MAX_REDIRECTS) throw new UnsupportedContentError('too many redirects', 'too many redirects');
      current = new URL(location, current).toString();
      continue;
    }

    const contentType = res.headers.get('content-type') ?? '';
    const readBody = res.status === 200 || deps.readErrorBody;
    const body = readBody ? await readCapped(res, Math.min(deps.maxBytes ?? MAX_BYTES, MAX_BYTES), deps.truncateBody) : '';
    if (!readBody) await res.body?.cancel();
    if (deps.articleRequest && !deps.robotsRequest && res.status === 200 && /text\/html/i.test(contentType) &&
      res.headers.get('cf-mitigated') === 'challenge' && /<title>\s*just a moment\s*<\/title>/i.test(body.slice(0, 8192))) {
      noteHostRefusal(parsed.hostname, parsed.pathname + parsed.search, 'the site presented an access challenge', Date.now(), deps.articleSourceId, deps.articleSourceScope);
      return { body: '', contentType, finalUrl: current, status: 403, headers: res.headers };
    }
    if (res.status === 200 && !deps.robotsRequest) noteHostResponse(parsed.hostname, 200, null);
    return { body, contentType, finalUrl: current, status: res.status, headers: res.headers };
    } catch (error) {
      // Waiting for the slot is not a refusal by the remote host.
      if (releaseShared && deps.articleRequest && !deps.robotsRequest && isTimeout(error)) noteHostTimeout(parsed.hostname, parsed.pathname + parsed.search, Date.now(), deps.articleSourceId, deps.articleSourceScope);
      throw error;
    } finally { try { releaseShared?.(); } finally { release?.(); } }
  }
}

/**
 * Fetch a URL with the SSRF guard and throw `HttpStatusError` for any non-200
 * status so callers can react to 401/403/429 specifically.
 */
export async function fetchGuarded(url: string, deps: SsrfDeps = {}): Promise<GuardedFetchResult> {
  const result = await fetchGuardedRaw(url, deps);
  if (result.status !== 200) throw new HttpStatusError(result.status);
  return result;
}

/** Fetch an article URL with the SSRF guard, redirect re-checks, a timeout, a
 * size cap, and an HTML-only content-type check. */
export async function fetchArticleGuarded(url: string, deps: SsrfDeps = {}): Promise<FetchedArticle> {
  const result = await fetchGuarded(url, deps);
  if (!/text\/html|application\/xhtml\+xml/i.test(result.contentType)) {
    throw new UnsupportedContentError(`unsupported content type ${result.contentType || '(none)'}`, 'unsupported content type');
  }
  return { html: result.body, contentType: result.contentType, finalUrl: result.finalUrl };
}
