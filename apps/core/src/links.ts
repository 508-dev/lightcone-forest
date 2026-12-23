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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const COMPACT_VERSION = 1;
const ACTION_BYTE_ORIGIN = 0x80;
const ACTION_BYTE_UUID_TARGET = 0x40;
const ACTION_BYTE_RESERVED = 0x38;

function uuidBytes(value: string): Buffer | null {
  if (!UUID_RE.test(value)) return null;
  return Buffer.from(value.replace(/-/g, ''), 'hex');
}

function bytesUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function dayNumber(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== day) return null;
  const days = Math.floor(ms / 86_400_000);
  return days >= 0 && days <= 0xffff ? days : null;
}

function legacyLinkToken(secret: string, payload: LinkPayload): string {
  const part = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(part).digest('base64url');
  return `${part}.${sig}`;
}

function compactLinkToken(secret: string, payload: LinkPayload): string | null {
  const actionIndex = FEEDBACK_ACTIONS.indexOf(payload.action);
  if (actionIndex < 0) return null;
  const workspace = uuidBytes(payload.workspace);
  const user = uuidBytes(payload.user);
  const days = dayNumber(payload.edition);
  if (!workspace || !user || days === null) return null;
  if (!Number.isInteger(payload.exp) || payload.exp < 0 || payload.exp > 0xffffffff) return null;
  if (!payload.target || payload.target.length > 1000) return null;
  if (payload.origin !== undefined && payload.origin !== 'left_out') return null;
  const targetUuid = uuidBytes(payload.target);
  let target: Buffer;
  if (targetUuid) target = targetUuid;
  else {
    const utf8 = Buffer.from(payload.target, 'utf8');
    if (utf8.length > 0xffff) return null;
    target = Buffer.alloc(2 + utf8.length);
    target.writeUInt16BE(utf8.length, 0);
    utf8.copy(target, 2);
  }
  const data = Buffer.alloc(1 + 16 + 16 + 1 + 2 + 4 + target.length);
  let offset = 0;
  data.writeUInt8(COMPACT_VERSION, offset); offset += 1;
  workspace.copy(data, offset); offset += 16;
  user.copy(data, offset); offset += 16;
  const actionByte = actionIndex
    | (payload.origin === 'left_out' ? ACTION_BYTE_ORIGIN : 0)
    | (targetUuid ? ACTION_BYTE_UUID_TARGET : 0);
  data.writeUInt8(actionByte, offset); offset += 1;
  data.writeUInt16BE(days, offset); offset += 2;
  data.writeUInt32BE(payload.exp, offset); offset += 4;
  target.copy(data, offset);
  const mac = createHmac('sha256', secret).update(data).digest();
  return Buffer.concat([data, mac]).toString('base64url');
}

/**
 * A signed, single-action feedback link. New links use a compact binary payload plus HMAC-SHA256
 * (base64url, about 118 characters); the older base64url JSON + "." + signature form is still
 * accepted by verifyLinkToken because it is in sent mail and feeds for 60 days.
 */
export function createLinkToken(secret: string, payload: LinkPayload): string {
  return compactLinkToken(secret, payload) ?? legacyLinkToken(secret, payload);
}

function verifyLegacyLinkToken(secret: string, token: string): LinkPayload | null {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  if (dot !== token.lastIndexOf('.')) return null;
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

function verifyCompactLinkToken(secret: string, token: string): LinkPayload | null {
  if (!BASE64URL_RE.test(token)) return null;
  const raw = Buffer.from(token, 'base64url');
  if (raw.toString('base64url') !== token) return null;
  const minimum = 1 + 16 + 16 + 1 + 2 + 4 + 1 + 32;
  if (raw.length < minimum) return null;
  const data = raw.subarray(0, raw.length - 32);
  const mac = raw.subarray(raw.length - 32);
  const expected = createHmac('sha256', secret).update(data).digest();
  if (expected.length !== mac.length || !timingSafeEqual(expected, mac)) return null;

  let offset = 0;
  if (data.readUInt8(offset) !== COMPACT_VERSION) return null;
  offset += 1;
  if (data.length < offset + 16 + 16 + 1 + 2 + 4) return null;
  const workspace = bytesUuid(data.subarray(offset, offset + 16)); offset += 16;
  const user = bytesUuid(data.subarray(offset, offset + 16)); offset += 16;
  const actionByte = data.readUInt8(offset); offset += 1;
  if (actionByte & ACTION_BYTE_RESERVED) return null;
  const actionIndex = actionByte & 0x07;
  const action = FEEDBACK_ACTIONS[actionIndex];
  if (!action) return null;
  const origin = actionByte & ACTION_BYTE_ORIGIN ? 'left_out' as const : undefined;
  const uuidTarget = Boolean(actionByte & ACTION_BYTE_UUID_TARGET);
  const days = data.readUInt16BE(offset); offset += 2;
  const edition = new Date(days * 86_400_000).toISOString().slice(0, 10);
  const exp = data.readUInt32BE(offset); offset += 4;
  if (exp <= Math.floor(Date.now() / 1000)) return null;

  let target: string;
  const remaining = data.length - offset;
  if (uuidTarget) {
    if (remaining !== 16) return null;
    target = bytesUuid(data.subarray(offset, offset + 16));
  } else {
    if (remaining < 3) return null;
    const length = data.readUInt16BE(offset); offset += 2;
    if (length === 0 || remaining - 2 !== length) return null;
    target = data.subarray(offset, offset + length).toString('utf8');
    if (Buffer.byteLength(target, 'utf8') !== length) return null;
  }
  return { workspace, user, action, target, edition, exp, ...(origin ? { origin } : {}) };
}

export function verifyLinkToken(secret: string, token: string): LinkPayload | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096) return null;
  return token.includes('.') ? verifyLegacyLinkToken(secret, token) : verifyCompactLinkToken(secret, token);
}

/** The absolute URL for a feedback link. `baseUrl` comes from LF_PUBLIC_BASE_URL. */
export function buildFeedbackUrl(baseUrl: string, secret: string, payload: LinkPayload): string {
  return `${baseUrl.replace(/\/+$/, '')}/f/${createLinkToken(secret, payload)}`;
}

/**
 * Re-sign an edition feedback link for one mail recipient. Links in the edition data are signed for
 * the workspace account that built it; mail must never carry another reader's vote link. A `/f/`
 * link that does not verify returns null so mail omits it instead of carrying someone else's link;
 * a string that is not a feedback link is returned unchanged.
 */
export function reissueFeedbackUrl(secret: string, baseUrl: string, href: string, userId: string): string | null {
  const match = /\/f\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)(?:[?#].*)?$/.exec(href);
  if (!match) return href;
  const payload = verifyLinkToken(secret, match[1]!);
  if (!payload) return null;
  return buildFeedbackUrl(baseUrl, secret, { ...payload, user: userId });
}
