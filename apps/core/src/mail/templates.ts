import type { Kysely } from 'kysely';
import type { Database, MailSend } from '../db/types.ts';
import { withLegacyEnv } from '../env.ts';
import { issueSetupToken } from '../login-auth.ts';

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

export interface MailRenderContext {
  db: Kysely<Database>;
  send: MailSend;
  payload: MailJobPayload;
  publicBaseUrl: string;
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
  const url = new URL('/', publicBaseUrl).href;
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

/** Render one kind. One-time tokens are created here, at send time, and only their hash is stored. */
export async function renderMailContent(kind: MailKind, context: MailRenderContext): Promise<MailMessageContent> {
  switch (kind) {
    case 'test':
      return testContent(context.publicBaseUrl);
    case 'one-time-link': {
      const userId = typeof context.payload.userId === 'string' ? context.payload.userId : context.send.user_id;
      if (!userId) throw new Error('One-time link mail needs an account id.');
      const token = await issueSetupToken(context.db, userId, 'reset');
      try {
        return oneTimeLinkContent(new URL(`/setup/${token}`, `${context.publicBaseUrl}/`).href);
      } catch {
        throw new Error('Could not build the one-time link.');
      }
    }
    default: {
      const never: never = kind;
      throw new Error(`Unknown mail kind: ${String(never)}`);
    }
  }
}
