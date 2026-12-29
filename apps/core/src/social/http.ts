import { fetchGuardedRaw, type SsrfDeps } from '../enrich/ssrf.ts';
import { HostDeferredError } from '../enrich/host-limit.ts';
import { retryAfter } from '../feeds/poll.ts';

export interface SocialDeps extends SsrfDeps {
  /** Dependency injection for local fixtures; never read from request input. */
  check?: () => Promise<void>;
  identityOrigin?: string;
  plcOrigin?: string;
}
export class SocialError extends Error {
  status: number;
  retryAt: Date;
  constructor(status = 0, retryAt = new Date(Date.now()+60_000)) {
    super(status === 429 ? 'Rate limited; try again after the server backoff.' :
      status === 401 || status === 403 ? 'Account authorization failed; reconnect the account.' :
      'The social server could not complete the request. Check the account and try again later.');
    this.status = status; this.retryAt = retryAt;
  }
}
/** The reader's input (a feed link, list link or hashtag) is malformed. Nothing was sent, and
 * the account is fine, so callers must not record this as the account's last error. */
export class SocialInputError extends SocialError {}
/** The shared host limiter paused this server; the poll skips without an account error. */
export class SocialDeferredError extends Error {
  retryAt: Date;
  constructor(until: number) {
    super('The social server asked us to wait; this will be tried again later.');
    this.retryAt = new Date(until);
  }
}
export function serverUrl(input: string): string {
  const url = new URL(input);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new SocialError();
  const loopback = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new SocialError();
  return url.origin;
}
/** Accept a server, handle, or profile without ever treating credentials as a handle. */
export function mastodonServerUrl(input: string): string {
  const value = input.trim();
  const handle = /^@?([A-Za-z0-9_]+)@([A-Za-z0-9.-]+(?::\d+)?)$/.exec(value);
  const address = handle ? handle[2]! : value;
  let url: URL;
  try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`); }
  catch { throw new SocialInputError(); }
  if (url.username || url.password || url.search || url.hash || !url.hostname ||
      !(url.pathname === '/' || /^\/@[A-Za-z0-9_]+\/?$/.test(url.pathname))) throw new SocialInputError();
  const loopback = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new SocialInputError();
  return url.origin;
}
/** The server answered and refused the access token (401 or 403); malformed input never gets this far. */
export function mastodonTokenRefused(error: unknown): boolean {
  return error instanceof SocialError && !(error instanceof SocialInputError) && (error.status === 401 || error.status === 403);
}
/** One of four fixed messages; nothing from the token, a response body, or the underlying error is included. */
export function mastodonConnectError(error: unknown): string {
  if (error instanceof SocialInputError) return "Enter your server's address, like mastodon.social.";
  if (error instanceof SocialError && !(error instanceof SocialInputError) && error.status === 401)
    return "That server didn't accept the access token. Copy “Your access token”, not the client key or client secret.";
  if (error instanceof SocialError && !(error instanceof SocialInputError) && error.status === 403)
    return "That token can't read your account. Create the application again with read:statuses, read:lists, and read:accounts ticked, and copy its access token.";
  return "We couldn't reach that server.";
}
export function rateReset(headers: Headers): Date | undefined {
  const remaining = headers.get('ratelimit-remaining') ?? headers.get('x-ratelimit-remaining');
  if (remaining === null || Number(remaining) > 0) return;
  const raw = headers.get('ratelimit-reset') ?? headers.get('x-ratelimit-reset');
  const time = raw && /^\d+(\.\d+)?$/.test(raw) ? Number(raw)*1000 : Date.parse(raw ?? '');
  return new Date(Number.isFinite(time) ? Math.max(Date.now(),time) : Date.now()+60_000);
}
/** No response bodies, URLs or transport exceptions escape this boundary. */
export class SocialHttp {
  deps: SocialDeps;
  nextAllowed?: Date;
  constructor(deps: SocialDeps = {}) { this.deps = deps; }
  async request<T>(url: string, token?: string, body?: unknown): Promise<T> {
    await this.deps.check?.();
    if (this.nextAllowed && this.nextAllowed.getTime()>Date.now()) throw new SocialError(429,this.nextAllowed);
    try {
      const res = await fetchGuardedRaw(url, {...this.deps,
        refuseRedirects:true, readErrorBody:true, maxBytes:2*1024*1024, timeoutMs:20_000,
        method:body === undefined ? 'GET' : 'POST', body:body === undefined ? undefined : JSON.stringify(body),
        headers:{Accept:'application/json',...(token?{Authorization:`Bearer ${token}`} : {}),
          ...(body === undefined ? {} : {'Content-Type':'application/json'})}});
      this.nextAllowed = rateReset(res.headers);
      if (res.status !== 200) {
        let status=res.status;
        // XRPC can report expired access JWTs as a 400. Only inspect known codes;
        // never include the response's text (which may echo credentials).
        if(status===400) {
          try { if(['ExpiredToken','InvalidToken'].includes(JSON.parse(res.body).error)) status=401; } catch { /* generic error */ }
        }
        const at = res.status===429 ? new Date(Math.max(retryAfter(res.headers.get('retry-after'),Date.now()),this.nextAllowed?.getTime()??0)) : undefined;
        throw new SocialError(status,at);
      }
      return JSON.parse(res.body) as T;
    } catch (error) {
      if (error instanceof SocialError) throw error;
      if (error instanceof HostDeferredError) {
        const deferred = new SocialDeferredError(error.until);
        this.nextAllowed = deferred.retryAt;
        throw deferred;
      }
      throw new SocialError();
    }
  }
}
export function endpoint(origin: string, path: string, query: Record<string,string|undefined> = {}): string {
  const url = new URL(path, origin);
  for (const [key,value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key,value);
  return url.href;
}
