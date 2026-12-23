import { createHmac } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database, MailSend } from '../db/types.ts';
import { withLegacyEnv } from '../env.ts';
import { createSetupToken } from '../login-auth.ts';
import { hashToken } from '../tokens.ts';

/** Every kind of mail the module can send. Adding a kind means adding it here and in the dispatcher. */
export const MAIL_KINDS = ['test', 'one-time-link'] as const;
export type MailKind = typeof MAIL_KINDS[number];

export interface MailJobPayload {
  kind: MailKind;
  sendId: string;
  /** Ids only; never a token, password or reader content. */
  userId?: string;
}

export interface MailMessageContent {
  subject: string;
  text: string;
  html: string;
  /** Per-kind headers, merged after the shared automatic-mail headers. */
  headers?: Record<string, string>;
  autoSubmitted?: boolean;
}

export interface RenderedMail {
  content: MailMessageContent;
  /** The setup_token row created for this send row, stored on mail_send.token_id. */
  tokenId?: string;
}

export interface MailRenderContext {
  db: Kysely<Database>;
  send: MailSend;
  payload: MailJobPayload;
  publicBaseUrl: string;
  env: NodeJS.ProcessEnv;
}

/** A known, deterministic rendering problem; anything else from rendering is treated as transient. */
export class MailRenderError extends Error {
  constructor(message: string) { super(message); this.name = 'MailRenderError'; }
}

export function mailPublicBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const base = withLegacyEnv(env).LF_PUBLIC_BASE_URL?.trim() || 'http://127.0.0.1:47801';
  return base.replace(/\/+$/, '');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

const TEXT_STYLE = 'font-family: system-ui, -apple-system, sans-serif; line-height: 1.5; color: #1a1a1a;';
const LINK_STYLE = 'color: #1d4ed8; text-decoration: underline;';

function wrapHtml(paragraphs: string[]): string {
  return `<div style="${TEXT_STYLE}">${paragraphs.map(part => `<p style="margin: 0 0 12px 0;">${part}</p>`).join('')}</div>`;
}

export function testContent(publicBaseUrl: string): MailMessageContent {
  const base = publicBaseUrl.trim() || 'http://127.0.0.1:47801';
  const url = base.endsWith('/') ? base : `${base}/`;
  const escaped = escapeHtml(url);
  const text = `This is a test message from Lightcone Forest.\n\nIf you received it, mail is set up correctly.\n\n${url}\n`;
  const html = wrapHtml([
    'This is a test message from Lightcone Forest.',
    'If you received it, mail is set up correctly.',
    `<a href="${escaped}" style="${LINK_STYLE}">${escaped}</a>`,
  ]);
  return { subject: 'Lightcone Forest test message', text, html, autoSubmitted: true };
}

export function oneTimeLinkContent(url: string): MailMessageContent {
  const escaped = escapeHtml(url);
  const text = `Here is your one-time link:\n\n${url}\n\nIt expires in 24 hours and works once. If you did not ask for it, ignore this message.\n`;
  const html = wrapHtml([
    'Here is your one-time link:',
    `<a href="${escaped}" style="${LINK_STYLE}">${escaped}</a>`,
    'It expires in 24 hours and works once. If you did not ask for it, ignore this message.',
  ]);
  return { subject: 'Your Lightcone Forest link', text, html, autoSubmitted: true };
}

/**
 * One token per send row. Its input is the row's private random nonce (never in headers), keyed by
 * a subkey derived from LF_LINK_SECRET, so the token is not derivable from anything sent by mail.
 */
function oneTimeTokenForSend(send: MailSend, env: NodeJS.ProcessEnv): string {
  const secret = withLegacyEnv(env).LF_LINK_SECRET ?? 'lf_link_secret_dev';
  const subkey = createHmac('sha256', secret).update('lf-mail-token-v1').digest();
  return createHmac('sha256', subkey).update(send.token_nonce).digest('base64url');
}

/** Render one kind. One-time tokens are created here, at send time, and only their hash is stored. */
export async function renderMailContent(kind: MailKind, context: MailRenderContext): Promise<RenderedMail> {
  switch (kind) {
    case 'test':
      return { content: testContent(context.publicBaseUrl) };
    case 'one-time-link': {
      const userId = typeof context.payload.userId === 'string' ? context.payload.userId : context.send.user_id;
      if (!userId) throw new MailRenderError('One-time link mail needs an account id.');
      const account = (await sql<{ disabled_at: Date | null }>`
        select l.disabled_at from login_identity l where l.user_id::text = ${userId}
      `.execute(context.db)).rows[0];
      if (!account || account.disabled_at) throw new MailRenderError('The account is not active.');
      const token = oneTimeTokenForSend(context.send, context.env);
      let tokenId = context.send.token_id;
      if (tokenId) {
        const existing = (await sql<{ token_hash: string; used_at: Date | null }>`
          select token_hash, used_at from setup_token where id = ${tokenId}
        `.execute(context.db)).rows[0];
        if (!existing || existing.token_hash !== hashToken(token)) throw new MailRenderError('The one-time link could not be built.');
        if (existing.used_at) throw new MailRenderError('The one-time link was already used.');
      } else {
        const created = await createSetupToken(context.db, userId, 'reset', { revokeOthers: false, token });
        tokenId = created.id;
      }
      try {
        return { content: oneTimeLinkContent(new URL(`/setup/${token}`, `${context.publicBaseUrl}/`).href), tokenId };
      } catch {
        throw new MailRenderError('The one-time link could not be built.');
      }
    }
    default: {
      const never: never = kind;
      throw new MailRenderError(`Unknown mail kind: ${String(never)}`);
    }
  }
}
