import { createHmac } from 'node:crypto';
import { withLegacyEnv } from '../env.ts';

/** Expiry of each one-time link kind, in hours. */
export const VERIFY_TOKEN_HOURS = 24;
export const PASSWORD_RESET_TOKEN_HOURS = 1;
export const WAITLIST_TOKEN_HOURS = 7 * 24;

/**
 * The stable removal link token for a waitlist entry, derived from the entry's random nonce and a
 * subkey of LF_LINK_SECRET. Only its hash is stored, and every waitlist mail can carry the same
 * link without keeping the raw token.
 */
export function waitlistRemovalToken(nonce: string, env: NodeJS.ProcessEnv = process.env): string {
  const secret = withLegacyEnv(env).LF_LINK_SECRET ?? 'lf_link_secret_dev';
  const subkey = createHmac('sha256', secret).update('lf-waitlist-removal-v1').digest();
  return createHmac('sha256', subkey).update(nonce).digest('base64url');
}

export function waitlistRemovalUrl(nonce: string, publicBaseUrl: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = publicBaseUrl.replace(/\/+$/, '');
  return `${base}/waitlist/remove/${waitlistRemovalToken(nonce, env)}`;
}
