import { fetchGuardedRaw, UnsupportedContentError, type SsrfDeps } from './ssrf.ts';
import { setHostCrawlDelay } from './host-limit.ts';

const TTL = 24 * 60 * 60 * 1000;
const MAX_BYTES = 512 * 1024;
interface Rule { path: string; allow: boolean }
interface Policy { rules: Rule[]; delay: number; expires: number }
const cache = new Map<string, Promise<Policy>>();

/** Robots groups for the product token and wildcard both apply; a longer allow wins. */
export function parseRobots(body: string, now = Date.now()): Policy {
  let agents: string[] = [];
  let directives = false;
  const rules: Rule[] = [];
  let delay = 0;
  for (const line of body.split(/\r?\n/)) {
    const text = line.replace(/#.*$/, '').trim();
    const colon = text.indexOf(':');
    if (colon < 0) continue;
    const name = text.slice(0, colon).trim().toLowerCase();
    const value = text.slice(colon + 1).trim();
    if (name === 'user-agent') {
      if (directives) { agents = []; directives = false; }
      agents.push(value.toLowerCase());
      continue;
    }
    directives = true;
    if (!agents.some(agent => agent === '*' || agent === 'lightconeforest')) continue;
    if ((name === 'allow' || name === 'disallow') && value.startsWith('/')) rules.push({ path: value, allow: name === 'allow' });
    if (name === 'crawl-delay' && /^\d+(?:\.\d+)?$/.test(value)) delay = Math.max(delay, Math.min(Number(value) * 1000, 86_400_000));
  }
  return { rules, delay, expires: now + TTL };
}

function matches(path: string, pattern: string): boolean {
  const anchored = pattern.endsWith('$');
  const value = anchored ? pattern.slice(0, -1) : pattern;
  const parts = value.split('*');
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

export async function checkRobots(url: URL, deps: SsrfDeps = {}): Promise<void> {
  const origin = url.origin;
  let entry = cache.get(origin);
  if (entry && (await entry).expires <= Date.now()) { cache.delete(origin); entry = undefined; }
  if (!entry) {
    // A busy instance may see unbounded distinct domains. Evict the oldest
    // cached origin rather than retaining every publisher for the process life.
    if (cache.size >= 10_000) cache.delete(cache.keys().next().value!);
    entry = (async () => {
      try {
        const response = await fetchGuardedRaw(`${origin}/robots.txt`, { ...deps, beforeHop: undefined, robotsRequest: true, maxBytes: MAX_BYTES, timeoutMs: Math.min(deps.timeoutMs ?? 15_000, 15_000) });
        return parseRobots(response.status === 200 ? response.body : '');
      } catch { return parseRobots(''); }
    })();
    cache.set(origin, entry);
  }
  const policy = await entry;
  setHostCrawlDelay(url.hostname, policy.delay, policy.expires);
  const path = `${url.pathname}${url.search}`;
  const applicable = policy.rules.filter(rule => matches(path, rule.path))
    .sort((a, b) => b.path.replace(/\*/g, '').length - a.path.replace(/\*/g, '').length || Number(b.allow) - Number(a.allow));
  if (applicable[0] && !applicable[0].allow) throw new RobotsDeniedError();
}
