import { createHmac, timingSafeEqual } from 'node:crypto';
import { withLegacyEnv } from '../env.ts';

/**
 * Signed, sign-in-free unsubscribe links for edition mail (#22). The token names an account for
 * the `edition-mail` purpose and is signed with a subkey derived from LF_LINK_SECRET under its own
 * label, so it is not a feedback link and stays valid while the account exists. Rotating
 * LF_LINK_SECRET invalidates it.
 */
const SUBKEY_LABEL = 'lf-edition-mail-unsubscribe-v1';
const PURPOSE = 'edition-mail';

function subkey(secret: string): Buffer {
  return createHmac('sha256', secret).update(SUBKEY_LABEL).digest();
}

export function linkSecretFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return withLegacyEnv(env).LF_LINK_SECRET ?? 'lf_link_secret_dev';
}

export function createEditionMailToken(secret: string, userId: string): string {
  const part = Buffer.from(JSON.stringify({ u: userId, k: PURPOSE }), 'utf8').toString('base64url');
  const sig = createHmac('sha256', subkey(secret)).update(part).digest('base64url');
  return `${part}.${sig}`;
}

export function verifyEditionMailToken(secret: string, token: string): string | null {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const part = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!part || !sig) return null;
  const expected = createHmac('sha256', subkey(secret)).update(part).digest();
  let got: Buffer;
  try { got = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (got.toString('base64url') !== sig) return null;
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
  if (!decoded || typeof decoded !== 'object') return null;
  const payload = decoded as { u?: unknown; k?: unknown };
  if (payload.k !== PURPOSE || typeof payload.u !== 'string' || payload.u.length < 8 || payload.u.length > 100) return null;
  return payload.u;
}

export function editionUnsubscribeUrl(baseUrl: string, secret: string, userId: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}/unsubscribe/edition/${createEditionMailToken(secret, userId)}`;
}
