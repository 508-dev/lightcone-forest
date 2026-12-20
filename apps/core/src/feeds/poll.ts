import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { fetchGuardedRaw, UnsupportedContentError, type SsrfDeps } from '../enrich/ssrf.ts';
import { ingestSource } from '../ingest.ts';
import { parseFeed } from './parse.ts';
import type { FeedConfig } from './detect.ts';
import { HostDeferredError } from '../enrich/host-limit.ts';

interface FeedRow { id: string; config: FeedConfig }
export interface PollResult { sourceId: string; status: number | null; fetched: number; accepted: number; updated: number; rejected: number; error?: string; skipped?: boolean; deferred?: { reason: string; until: string } }
export function retryAfter(value: string | null, now: number): number {
  if (!value) return now + 60_000;
  const seconds = Number(value);
  const target = Number.isFinite(seconds) ? (seconds >= 0 ? now + seconds * 1000 : now + 60_000)
    : Math.max(now, Date.parse(value) || now + 60_000);
  return Math.min(target, now + 3_600_000);
}
/**
 * A feed failure in plain words, from the HTTP status or the error's class and code only. Never the
 * exception message: transport errors may quote a secret feed URL, and bodies are never read.
 */
export function feedErrorWords(status: number | null, error: unknown, stage: 'fetch' | 'parse' | 'store' = 'fetch'): string {
  if (stage === 'parse') return 'not a feed';
  if (stage === 'store') return "couldn't be saved";
  if (status != null && status !== 200) {
    if (status === 410) return 'gone (410)';
    if (status === 404) return 'not found (404)';
    if (status === 401 || status === 403) return `access denied (${status})`;
    if (status === 429) return 'rate limited (429)';
    if (status >= 500) return `server error (${status})`;
    return `HTTP ${status}`;
  }
  const seen = new Set<unknown>();
  for (let e: unknown = error; e && typeof e === 'object' && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    const { name, code } = e as { name?: unknown; code?: unknown };
    if (name === 'TimeoutError' || name === 'AbortError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT'
      || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') return 'timed out';
    if (code === 'ECONNREFUSED') return 'refused';
    if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'EPIPE') return 'connection dropped';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'address not found';
    if (typeof code === 'string' && /CERT|SSL|TLS/.test(code)) return 'certificate problem';
    if (e instanceof Error && e.message.startsWith('could not resolve')) return 'address not found';
    if (e instanceof UnsupportedContentError) {
      if (e.reason) return e.reason;
      if (e.message === 'IP-literal outbound link refused for a Reddit capture') return e.message;
      if (/^blocked /.test(e.message)) return 'blocked: not a public address';
      if (/exceeds/.test(e.message)) return 'too large';
      if (/redirect/.test(e.message)) return 'too many redirects';
      return 'unsupported address';
    }
  }
  return 'fetch failed';
}

export async function pollSource(db: Kysely<Database>, source: FeedRow, deps: SsrfDeps = {}, now = Date.now()): Promise<PollResult> {
  const config = { ...source.config };
  const out: PollResult = { sourceId: source.id, status: null, fetched: 0, accepted: 0, updated: 0, rejected: 0 };
  if (config.dead || Date.parse(config.nextPollAt ?? '') > now) return { ...out, skipped: true };
  const previousPollAt = config.lastPollAt;
  config.lastPollAt = new Date(now).toISOString();
  config.deferredReason = undefined;
  let stage: 'fetch' | 'parse' | 'store' = 'fetch';
  try {
    const headers: Record<string, string> = { Accept: 'application/atom+xml,application/rss+xml,application/feed+json,application/xml,text/xml,*/*;q=0.1' };
    if (config.etag) headers['If-None-Match'] = config.etag;
    if (config.lastModified) headers['If-Modified-Since'] = config.lastModified;
    const response = await fetchGuardedRaw(config.url, { ...deps, timeoutMs: deps.timeoutMs ?? 20_000, headers });
    out.status = response.status;
    config.lastStatus = response.status;
    if (response.status !== 200 && response.status !== 304) {
      if (response.status === 410) config.dead = true;
      if (response.status === 429) config.nextPollAt = new Date(retryAfter(response.headers.get('retry-after'), now)).toISOString();
      throw new Error(`HTTP ${response.status}`);
    }
    if (response.status === 200) {
      stage = 'parse';
      const feed = parseFeed(response.body, response.finalUrl);
      out.fetched = feed.items.length;
      stage = 'store';
      const counts = await ingestSource(db, source.id, feed.items);
      Object.assign(out, { accepted: counts.accepted, updated: counts.updated, rejected: counts.rejected });
      config.title = feed.title || config.title;
      config.siteUrl = feed.siteUrl;
      config.etag = response.headers.get('etag') ?? undefined;
      config.lastModified = response.headers.get('last-modified') ?? undefined;
    }
    config.consecutiveErrors = 0;
    config.lastError = undefined;
    config.lastSuccessAt = new Date(now).toISOString();
    config.nextPollAt = new Date(now + 3600_000).toISOString();
  } catch (error) {
    if (error instanceof HostDeferredError) {
      out.skipped = true;
      config.lastPollAt = previousPollAt;
      config.nextPollAt = new Date(error.until).toISOString();
      config.deferredReason = error.kind === 'busy' ? 'host is busy' : error.kind === 'gap' ? 'waiting between requests' : error.kind === 'blocked' ? 'host temporarily blocked' : 'host temporarily paused';
      out.deferred = { reason: config.deferredReason, until: config.nextPollAt };
      await sql`update source set config = ${JSON.stringify(config)}::jsonb, updated_at = now() where id = ${source.id}`.execute(db);
      return out;
    }
    config.lastStatus = out.status;
    out.error = feedErrorWords(out.status, error, stage);
    if (out.error === 'site opted out') {
      out.skipped = true;
      config.nextPollAt = new Date(now + 3600_000).toISOString();
      config.lastError = out.error;
      config.lastErrorAt = new Date(now).toISOString();
      await sql`update source set config = ${JSON.stringify(config)}::jsonb, updated_at = now() where id = ${source.id}`.execute(db);
      return out;
    }
    config.consecutiveErrors = (config.consecutiveErrors ?? 0) + 1;
    if (config.consecutiveErrors >= 10) config.dead = true;
    if (out.status !== 429) config.nextPollAt = new Date(now + Math.min(86400_000, 60_000 * 2 ** Math.min(config.consecutiveErrors, 10))).toISOString();
    // Persist no exception text: transport errors may contain a secret feed URL.
    config.lastError = out.error;
    config.lastErrorAt = new Date(now).toISOString();
  }
  await sql`update source set config = ${JSON.stringify(config)}::jsonb, updated_at = now() where id = ${source.id}`.execute(db);
  return out;
}

/** Share slots across initial hosts and redirect destinations within a poll run
 * (or, for the admin UI, across every UI-initiated fetch in the process). */
export function hostSlots(): NonNullable<SsrfDeps['acquireHost']> {
  const tails = new Map<string, Promise<void>>();
  return async (host, signal) => {
    const previous = tails.get(host) ?? Promise.resolve();
    let unlock!: () => void;
    const slot = new Promise<void>(resolve => { unlock = resolve; });
    const tail = previous.then(() => slot);
    tails.set(host, tail);
    const release = () => {
      unlock();
      if (tails.get(host) === tail) tails.delete(host);
    };
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        previous.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      });
      return release;
    } catch (error) {
      // Preserve the chain until the earlier holder finishes.
      void previous.then(release);
      throw error;
    }
  };
}

/** One-shot bounded queue: four in flight, one per hostname. */
export async function pollFeeds(db: Kysely<Database>, options: { workspaceId?: string; sourceId?: string } = {}, deps: SsrfDeps = {}): Promise<PollResult[]> {
  const rows = await sql<FeedRow>`select s.id, s.config from source s where s.kind = 'rss'
    and (${options.sourceId ?? null}::uuid is null or s.id = ${options.sourceId ?? null}::uuid)
    and exists (select 1 from subscription sub where sub.source_id = s.id and sub.ended_at is null
      and (${options.workspaceId ?? null}::uuid is null or sub.workspace_id = ${options.workspaceId ?? null}::uuid))
    order by s.id`.execute(db);
  const queues = new Map<string, FeedRow[]>();
  for (const row of rows.rows) {
    const host = new URL(row.config.url).hostname;
    queues.set(host, [...(queues.get(host) ?? []), row]);
  }
  const groups = [...queues.values()];
  const results: PollResult[] = [];
  const guardedDeps = deps;
  await Promise.all(Array.from({ length: Math.min(4, groups.length) }, async () => {
    while (groups.length) {
      const group = groups.shift()!;
      for (const source of group) results.push(await pollSource(db, source, guardedDeps));
    }
  }));
  return results;
}
