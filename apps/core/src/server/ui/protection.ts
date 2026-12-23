import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Config } from '../../config.ts';
import type { Session } from '../../login-auth.ts';

export const CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
export function assertUiOrigin(config: Config): void {
  const url = new URL(config.publicBaseUrl);
  if (url.username || url.password || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) {
    throw new Error('LF_PUBLIC_BASE_URL must use HTTPS or HTTP on loopback.');
  }
}
export function equal(a: string, b: string): boolean {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
// The 'gf-' MAC labels below predate the rename and stay, like other
// stored or signed formats; they are never shown.
const mac = (key: string, value: string) => createHmac('sha256', key).update(value).digest('base64url');
export function csrfToken(session: Session): string { return mac(session.csrfSecret, 'gf-ui-post'); }
export function cookieName(config: Config): string {
  return config.publicBaseUrl.startsWith('https://') ? '__Host-lf_session' : 'lf_session';
}
export function sessionCookie(c: Context, config: Config, token: string): void {
  setCookie(c, cookieName(config), token, { httpOnly: true, secure: config.publicBaseUrl.startsWith('https://'),
    sameSite: 'Lax', path: '/', maxAge: token ? 30 * 86400 : 0 });
}
export function sameOrigin(c: Context, config: Config): boolean {
  const origin = c.req.header('origin'); const referer = c.req.header('referer');
  try { return new URL(origin ?? referer ?? '').origin === new URL(config.publicBaseUrl).origin; }
  catch { return false; }
}
export function safeNext(value: string | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || /[\\\x00-\x20]/.test(value)) return '/today';
  try { return new URL(value, 'http://localhost').origin === 'http://localhost' ? value : '/today'; }
  catch { return '/today'; }
}

/** A key for UI form MACs only, derived from LF_LINK_SECRET so one secret
 * still configures the server, while feedback links (links.ts) keep signing
 * with LF_LINK_SECRET itself and published links keep working.
 */
export function uiCsrfKey(config: Config): string { return mac(config.linkSecret, 'gf-ui-csrf-v1'); }

/** Before login there is no user session. A signed, short-lived HttpOnly nonce
 * binds login/setup CSRF tokens to the browser without creating an account.
 */
export function anonymousCsrf(c: Context, config: Config, create: boolean): string {
  const secure = config.publicBaseUrl.startsWith('https://');
  const name = secure ? '__Host-lf_form' : 'lf_form';
  const key = uiCsrfKey(config);
  const cookie = getCookie(c, name) ?? '';
  const [nonce, expires, signature] = cookie.split('.');
  if (nonce && expires && signature && Number(expires) > Date.now() &&
      equal(signature, mac(key, `${nonce}.${expires}`))) return mac(key, cookie);
  if (!create) return '';
  const value = `${randomBytes(32).toString('base64url')}.${Date.now() + 1800_000}`;
  const signed = `${value}.${mac(key, value)}`;
  setCookie(c, name, signed, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 1800 });
  return mac(key, signed);
}

/** Normalise IPv4-mapped IPv6 addresses so trusted-proxy checks compare like IPv4. */
function normalizeAddress(value: string): string {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const mapped = trimmed.slice(7);
    if (isIP(mapped) === 4) return mapped;
  }
  return lower;
}

function addressType(value: string): 'ipv4' | 'ipv6' | null {
  const kind = isIP(value);
  return kind === 4 ? 'ipv4' : kind === 6 ? 'ipv6' : null;
}

const trustedCache = new Map<string, BlockList | null>();

/** LF_TRUSTED_PROXIES: comma/space-separated CIDRs whose X-Forwarded-For is trusted. Empty by default. */
export function trustedProxyList(raw = process.env.LF_TRUSTED_PROXIES ?? ''): BlockList | null {
  const key = raw.trim();
  if (key === '') return null;
  if (trustedCache.has(key)) return trustedCache.get(key)!;
  const list = new BlockList();
  let added = 0;
  for (const entry of key.split(/[,\s]+/).filter(Boolean)) {
    const [addressRaw, prefixRaw] = entry.split('/');
    const address = normalizeAddress(addressRaw ?? '');
    const type = addressType(address);
    if (!type) continue;
    const max = type === 'ipv4' ? 32 : 128;
    if (prefixRaw !== undefined && !/^\d+$/.test(prefixRaw)) continue;
    const prefix = prefixRaw === undefined ? max : Number(prefixRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) continue;
    try { list.addSubnet(address, prefix, type); added++; } catch { /* ignore malformed CIDR */ }
  }
  const result = added > 0 ? list : null;
  if (trustedCache.size > 32) trustedCache.clear();
  trustedCache.set(key, result);
  return result;
}

function rawSocketAddress(c: Context): string {
  try { return getConnInfo(c).remote.address ?? 'unknown'; } catch { return 'unknown'; }
}

/**
 * The client's address for in-memory rate limiting only. The socket peer is used unless it is in
 * LF_TRUSTED_PROXIES; only then is X-Forwarded-For consulted, taking the rightmost untrusted hop.
 * Forwarded headers from an untrusted peer are ignored. Never stored or logged.
 */
export function clientAddress(c: Context): string {
  const peer = normalizeAddress(rawSocketAddress(c));
  const trusted = trustedProxyList();
  if (!trusted) return peer;
  const peerType = addressType(peer);
  if (!peerType || !trusted.check(peer, peerType)) return peer;
  const forwarded = c.req.header('x-forwarded-for');
  if (!forwarded) return peer;
  const hops = forwarded.split(',').map(part => normalizeAddress(part));
  if (hops.length === 0) return peer;
  // If the rightmost hop is not a bare address (for example host:port from some balancers), do not
  // walk left into client-controlled entries: fail closed to the proxy peer.
  if (!addressType(hops[hops.length - 1]!)) return peer;
  for (let i = hops.length - 1; i >= 0; i--) {
    const candidate = hops[i]!;
    const type = addressType(candidate);
    if (!type) return peer;
    if (!trusted.check(candidate, type)) return candidate;
  }
  return hops[0] ?? peer;
}

export function isLoopbackAddress(address: string): boolean {
  const value = normalizeAddress(address);
  return value === 'localhost' || value === '::1' || /^127\./.test(value);
}

export interface AddressLimiterOptions {
  /** Most allowed requests per address in one window (default 10, the existing shared form budget). */
  limit?: number;
  /** Window in milliseconds (default one minute). */
  windowMs?: number;
}

/** Socket addresses only: forwarded headers are untrusted unless LF_TRUSTED_PROXIES names the peer. Bounded, no timer. */
export class AddressLimiter {
  private entries = new Map<string, { count: number; until: number }>();
  private readonly limit: number;
  private readonly windowMs: number;
  constructor(options: AddressLimiterOptions = {}) {
    this.limit = options.limit ?? 10;
    this.windowMs = options.windowMs ?? 60_000;
  }
  allow(address: string, now = Date.now()): boolean {
    for (const [key, value] of this.entries) if (value.until <= now) this.entries.delete(key);
    let row = this.entries.get(address);
    if (!row) {
      if (this.entries.size >= 10_000) return false;
      row = { count: 0, until: now + this.windowMs }; this.entries.set(address, row);
    }
    return ++row.count <= this.limit;
  }
  /** Milliseconds until this address's current window ends, or 0 when allowed. */
  retryAfterMs(address: string, now = Date.now()): number {
    const row = this.entries.get(address);
    if (!row || row.until <= now) return 0;
    return row.count > this.limit ? row.until - now : 0;
  }
}
