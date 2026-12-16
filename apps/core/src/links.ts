import { createHmac, timingSafeEqual } from 'node:crypto';

export type FeedbackAction = 'like_story' | 'less_story' | 'like_theme' | 'less_theme' | 'like_topic' | 'less_topic' | 'mute_topic';

export const FEEDBACK_ACTIONS: FeedbackAction[] = [
  'like_story',
  'less_story',
  'like_theme',
  'less_theme',
  'like_topic',
  'less_topic',
  'mute_topic',
];

/** Feedback links expire after 60 days. */
export const LINK_TTL_SECONDS = 60 * 24 * 3600;

export interface LinkPayload {
  workspace: string;
  user: string;
  action: FeedbackAction;
  /** The item id (story kinds), the theme text (theme kinds), or for topic kinds an edition_topic id (M7) or, in older links, the digest topic id. */
  target: string;
  /** The edition period (e.g. "2026-12-09") the link came from. */
  edition: string;
  /** Expiry, seconds since the Unix epoch. */
  exp: number;
  /** M8: set on votes minted for the "What was left out" page; absent means the edition. */
  origin?: 'left_out';
}

/**
 * A signed, single-action feedback link. The token is
 * `base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, payload part))`.
 * The HMAC is compared in constant time; the token is the only authority and is
 * scoped to exactly one action on one target.
 */
export function createLinkToken(secret: string, payload: LinkPayload): string {
  const part = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(part).digest('base64url');
  return `${part}.${sig}`;
}

export function verifyLinkToken(secret: string, token: string): LinkPayload | null {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const part = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!part || !sig) return null;

  const expected = createHmac('sha256', secret).update(part).digest();
  let got: Buffer;
  try {
    got = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  if (got.toString('base64url') !== sig) return null;
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  const p = decoded as Partial<LinkPayload>;
  if (typeof p.workspace !== 'string' || typeof p.user !== 'string') return null;
  if (typeof p.action !== 'string' || !FEEDBACK_ACTIONS.includes(p.action as FeedbackAction)) return null;
  if (typeof p.target !== 'string' || p.target.length === 0) return null;
  if (typeof p.edition !== 'string' || typeof p.exp !== 'number' || !Number.isFinite(p.exp)) return null;
  if (p.exp <= Math.floor(Date.now() / 1000)) return null;
  if (p.origin !== undefined && p.origin !== 'left_out') return null;

  return {
    workspace: p.workspace,
    user: p.user,
    action: p.action as FeedbackAction,
    target: p.target,
    edition: p.edition,
    exp: p.exp,
    ...(p.origin ? { origin: p.origin } : {}),
  };
}

/** The absolute URL for a feedback link. `baseUrl` comes from LF_PUBLIC_BASE_URL. */
export function buildFeedbackUrl(baseUrl: string, secret: string, payload: LinkPayload): string {
  return `${baseUrl.replace(/\/+$/, '')}/f/${createLinkToken(secret, payload)}`;
}
