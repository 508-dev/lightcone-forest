import { fetchGuardedRaw, UnsupportedContentError, type SsrfDeps } from './ssrf.ts';
import { forgetHostCrawlDelay, HostDeferredError, setHostCrawlDelay } from './host-limit.ts';

const TTL = 24 * 60 * 60 * 1000;
const FAILURE_TTL = 60 * 60 * 1000;
const MAX_BYTES = 512 * 1024;
const MAX_RULE_BYTES = 64 * 1024;
const MAX_RULES = 5000;
const MAX_ORIGINS = 2000;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
// Each rule has an A or D prefix. No original robots body is retained.
interface Policy { rules: string[]; delay: number; expires: number; unavailable?: boolean }
const cache = new Map<string, Promise<Policy>>();
const sizes = new Map<string, number>();
let cacheBytes = 0;
function evict(origin: string): void {
  const entry = cache.get(origin);
  cache.delete(origin);
  cacheBytes -= sizes.get(origin) ?? 0;
  sizes.delete(origin);
  if (entry) void entry.then(policy => {
    if (!policy.delay) return;
    const host = new URL(origin).hostname;
    if (![...cache.keys()].some(other => new URL(other).hostname === host)) forgetHostCrawlDelay(host, policy.expires);
  }, () => {});
}

function normalise(value: string): string {
  return [...value].map(char => char.codePointAt(0)! > 127 ? encodeURIComponent(char) : char).join('')
    .replace(/%([0-9a-f]{2})/gi, (_match, hex: string) => {
      const c = String.fromCharCode(parseInt(hex, 16));
      return /[a-z0-9._~-]/i.test(c) ? c : `%${hex.toUpperCase()}`;
    });
}

/** RFC 9309 uses the most specific matching product-token group, or * as fallback. */
export function parseRobots(body: string, now = Date.now()): Policy {
  const groups: Array<{ agents: string[]; rules: string[]; delay: number; overflow: boolean; bytes: number }> = [];
  let group: typeof groups[number] | undefined;
  let directives = false;
  for (const line of body.split(/\r\n|\r|\n/)) {
    const text = line.replace(/#.*$/, '').trim();
    const colon = text.indexOf(':');
    if (colon < 0) continue;
    const name = text.slice(0, colon).trim().toLowerCase();
    const value = text.slice(colon + 1).trim();
    if (name === 'user-agent') {
      if (!group || directives) { group = { agents: [], rules: [], delay: 0, overflow: false, bytes: 0 }; groups.push(group); directives = false; }
      group.agents.push(value.toLowerCase());
      continue;
    }
    if (!group || !['allow', 'disallow', 'crawl-delay'].includes(name)) continue;
    directives = true;
    if ((name === 'allow' || name === 'disallow') && value.startsWith('/')) {
      const rule = (name === 'allow' ? 'A' : 'D') + normalise(value);
      group.bytes += Buffer.byteLength(rule);
      if (group.rules.length >= MAX_RULES || group.bytes > MAX_RULE_BYTES) group.overflow = true;
      else group.rules.push(rule);
    }
    if (name === 'crawl-delay' && /^\d+(?:\.\d+)?$/.test(value)) group.delay = Math.max(group.delay, Math.min(Number(value) * 1000, 60_000));
  }
  const specificity = (agent: string) => agent === '*' ? 0 : agent && 'lightconeforest'.includes(agent) ? agent.length : -1;
  let best = -1;
  for (const g of groups) for (const agent of g.agents) best = Math.max(best, specificity(agent));
  const chosen = groups.filter(g => g.agents.some(a => specificity(a) === best && best >= 0));
  const rules = [...new Set(chosen.flatMap(g => g.rules))];
  // If the compact representation would overflow, deny rather than silently drop rules.
  const overflow = chosen.some(g => g.overflow) || rules.length > MAX_RULES || rules.reduce((n, r) => n + Buffer.byteLength(r), 0) > MAX_RULE_BYTES;
  return { rules: overflow ? ['D/'] : rules, delay: Math.max(0, ...chosen.map(g => g.delay)), expires: now + TTL };
}

function matches(path: string, pattern: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0]!)) return false;
  let position = parts[0]!.length;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    const index = anchored && i === parts.length - 1 ? path.length - part.length : path.indexOf(part, position);
    if (index < position || !path.startsWith(part, index)) return false;
    position = index + part.length;
  }
  return !anchored || position === path.length || (parts.length > 1 && parts.at(-1) === '');
}

export class RobotsDeniedError extends UnsupportedContentError {
  constructor() { super('blocked by robots.txt', 'blocked by robots.txt'); }
}
/** A temporary robots failure must not be stored as a permanent refusal. */
export class RobotsUnavailableError extends Error {
  constructor() { super('robots.txt temporarily unavailable'); }
}

export async function checkRobots(url: URL, deps: SsrfDeps = {}): Promise<void> {
  const origin = url.origin;
  let entry = cache.get(origin);
  if (entry && (await entry).expires <= Date.now()) { evict(origin); entry = undefined; }
  if (entry) { cache.delete(origin); cache.set(origin, entry); }
  if (!entry) {
    if (cache.size >= MAX_ORIGINS) evict(cache.keys().next().value!);
    entry = (async () => {
      try {
        const response = await fetchGuardedRaw(`${origin}/robots.txt`, { ...deps, beforeHop: undefined,
          articleRequest: false, robotsRequest: true, truncateBody: true, maxBytes: MAX_BYTES,
          timeoutMs: Math.min(deps.timeoutMs ?? 15_000, 15_000) });
        if (response.status === 200) return parseRobots(response.body);
        if (response.status >= 400 && response.status < 500) return parseRobots('');
        return { rules: [], delay: 0, expires: Date.now() + FAILURE_TTL, unavailable: true };
      } catch (error) {
        if (error instanceof HostDeferredError || error instanceof UnsupportedContentError && error.reason !== 'too large') throw error;
        return { rules: [], delay: 0, expires: Date.now() + FAILURE_TTL, unavailable: true };
      }
    })();
    cache.set(origin, entry);
    // A transient deferral or security refusal is not a robots cache entry.
    void entry.then(policy => {
      if (cache.get(origin) !== entry) return;
      const size = 256 + policy.rules.reduce((n, rule) => n + Buffer.byteLength(rule) + 80, 0);
      sizes.set(origin, size);
      cacheBytes += size;
      while (cacheBytes > MAX_CACHE_BYTES && cache.size) evict(cache.keys().next().value!);
    }, () => { if (cache.get(origin) === entry) evict(origin); });
  }
  const policy = await entry;
  if (policy.unavailable) throw new RobotsUnavailableError();
  setHostCrawlDelay(url.hostname, policy.delay, policy.expires);
  const path = normalise(`${url.pathname}${url.search}`);
  const applicable = policy.rules.filter(rule => matches(path, rule.slice(1)))
    .sort((a, b) => b.length - a.length || Number(b[0] === 'A') - Number(a[0] === 'A'));
  if (applicable[0]?.startsWith('D')) throw new RobotsDeniedError();
}
