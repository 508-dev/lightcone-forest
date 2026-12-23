import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Newsletter forwarding settings (#23), read from the environment each time they are needed, so a
 * restart is the only thing that changes them and tests can set them freely.
 *
 * - `LF_INBOUND_DOMAIN` is the domain forwarding addresses live on (for example `in.example.net`).
 *   While it is unset or not a host name, forwarding does not exist: no page section, no endpoints.
 * - `LF_INBOUND_TOKEN` is the one instance-level secret the inbound SMTP bridge sends. It is not a
 *   row in `api_token`, belongs to no workspace and unlocks the two inbound endpoints and nothing else.
 */
export const MIN_INBOUND_TOKEN_CHARS = 32;

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function inboundDomain(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = (env.LF_INBOUND_DOMAIN ?? '').trim().toLowerCase().replace(/\.$/, '');
  return HOST.test(value) ? value : null;
}

export function inboundToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.LF_INBOUND_TOKEN ?? '';
  return value.length >= MIN_INBOUND_TOKEN_CHARS ? value : null;
}

/** Whether a request's `Authorization` header carries the inbound token. Compared as digests, in constant time. */
export function inboundTokenMatches(header: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const expected = inboundToken(env);
  if (expected === null || header === undefined || !header.startsWith('Bearer ')) return false;
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(header.slice('Bearer '.length).trim()), digest(expected));
}

/** Forwarding exists only with a domain and a token. */
export function forwardingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return inboundDomain(env) !== null && inboundToken(env) !== null;
}
