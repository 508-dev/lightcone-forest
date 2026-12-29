import { createHmac } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database, MailSend } from '../db/types.ts';
import { withLegacyEnv } from '../env.ts';
import { createLinkToken } from '../login-auth.ts';
import { hashToken } from '../tokens.ts';
import { PASSWORD_RESET_TOKEN_HOURS, WAITLIST_TOKEN_HOURS, VERIFY_TOKEN_HOURS, waitlistRemovalUrl } from '../signup/tokens.ts';
import { features } from '../instance/features.ts';
import type { EditionRenderInput } from '../edition/render.ts';
import { editionDataHasContent, renderEditionEmail } from './edition-render.ts';
import { editionUnsubscribeUrl, linkSecretFromEnv } from './edition-tokens.ts';
import { formatBillingDate } from '../billing/settings.ts';

/** Every kind of mail the module can send. Adding a kind means adding it here and in the dispatcher. */
export const MAIL_KINDS = [
  'test', 'one-time-link', 'verification', 'password-reset', 'account-exists',
  'waitlist-confirm', 'waitlist-invite', 'waitlist-removal', 'edition',
  'billing-grace', 'billing-paused', 'billing-deletion-warning',
] as const;
export type MailKind = typeof MAIL_KINDS[number];

export interface MailJobPayload {
  kind: MailKind;
  sendId: string;
  /** Ids only; never a token, password or reader content. */
  userId?: string;
  waitlistEntryId?: string;
  editionId?: string;
  workspaceId?: string;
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
  /** Sender domain for List-Id (from the configured from address). */
  senderDomain?: string;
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

function linkHtml(url: string, label = url): string {
  const escaped = escapeHtml(url);
  return `<a href="${escaped}" style="${LINK_STYLE}">${escapeHtml(label)}</a>`;
}

function pageUrl(publicBaseUrl: string, path: string): string {
  try { return new URL(path, `${publicBaseUrl.replace(/\/+$/, '')}/`).href; }
  catch { throw new MailRenderError('The link could not be built.'); }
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

export function verificationContent(url: string): MailMessageContent {
  const text = `Verify your email address for Lightcone Forest:\n\n${url}\n\nThis link expires in 24 hours and works once. If you did not create an account, ignore this message.\n`;
  const html = wrapHtml([
    'Verify your email address for Lightcone Forest:',
    linkHtml(url),
    'This link expires in 24 hours and works once. If you did not create an account, ignore this message.',
  ]);
  return { subject: 'Verify your email address', text, html, autoSubmitted: true };
}

export function passwordResetContent(url: string): MailMessageContent {
  const text = `Someone asked to reset the password for your Lightcone Forest account.\n\n${url}\n\nThis link expires in 1 hour and works once. If you did not ask for this, ignore this message; your password has not changed.\n`;
  const html = wrapHtml([
    'Someone asked to reset the password for your Lightcone Forest account.',
    linkHtml(url),
    'This link expires in 1 hour and works once. If you did not ask for this, ignore this message; your password has not changed.',
  ]);
  return { subject: 'Reset your Lightcone Forest password', text, html, autoSubmitted: true };
}

export function accountExistsContent(loginUrl: string, resetUrl: string): MailMessageContent {
  const text = `Someone tried to sign up with this address; you already have an account. Sign in or reset your password.\n\nSign in: ${loginUrl}\nReset your password: ${resetUrl}\n\nIf that was not you, you can ignore this message.\n`;
  const html = wrapHtml([
    'Someone tried to sign up with this address; you already have an account. Sign in or reset your password.',
    `Sign in: ${linkHtml(loginUrl)}`,
    `Reset your password: ${linkHtml(resetUrl)}`,
    'If that was not you, you can ignore this message.',
  ]);
  return { subject: 'Someone tried to sign up with your address', text, html, autoSubmitted: true };
}

export function waitlistConfirmContent(confirmUrl: string, removeUrl: string): MailMessageContent {
  const text = `Confirm that you want to join the Lightcone Forest waitlist:\n\n${confirmUrl}\n\nThis link expires in 7 days and works once. If you did not ask to join, ignore this message or remove this address:\n\n${removeUrl}\n`;
  const html = wrapHtml([
    'Confirm that you want to join the Lightcone Forest waitlist:',
    linkHtml(confirmUrl),
    'This link expires in 7 days and works once.',
    `If you did not ask to join, ignore this message or <a href="${escapeHtml(removeUrl)}" style="${LINK_STYLE}">remove this address</a>.`,
  ]);
  return { subject: 'Confirm your Lightcone Forest waitlist email', text, html, autoSubmitted: true };
}

export function waitlistInviteContent(signupUrl: string, removeUrl: string): MailMessageContent {
  const text = `You're invited to join Lightcone Forest. Create your account here:\n\n${signupUrl}\n\nThis invitation link expires in 7 days and works once. To leave the waitlist instead, use:\n\n${removeUrl}\n`;
  const html = wrapHtml([
    'You’re invited to join Lightcone Forest. Create your account here:',
    linkHtml(signupUrl),
    'This invitation link expires in 7 days and works once.',
    `To leave the waitlist instead, <a href="${escapeHtml(removeUrl)}" style="${LINK_STYLE}">remove this address</a>.`,
  ]);
  return { subject: 'Your Lightcone Forest invitation', text, html, autoSubmitted: true };
}

export function waitlistRemovalContent(): MailMessageContent {
  const text = 'This address has been removed from the Lightcone Forest waitlist. You will not receive any more waitlist messages.\n';
  const html = wrapHtml(['This address has been removed from the Lightcone Forest waitlist.', 'You will not receive any more waitlist messages.']);
  return { subject: 'You have been removed from the waitlist', text, html, autoSubmitted: true };
}

export function billingGraceContent(
  graceEndsAt: Date, billingUrl: string, reason: 'free_period' | 'payment' = 'free_period',
): MailMessageContent {
  const date = formatBillingDate(graceEndsAt);
  if (reason === 'payment') {
    const text = `We could not collect the latest payment for your Lightcone Forest workspace.\n\nYour editions will keep being made until ${date} while you update your payment details.\n\nManage billing: ${billingUrl}\n\nIf payment is not updated by then, new editions will pause. You will still be able to sign in, read old editions, and export your data.\n`;
    const html = wrapHtml([
      'We could not collect the latest payment for your Lightcone Forest workspace.',
      `Your editions will keep being made until <strong>${escapeHtml(date)}</strong> while you update your payment details.`,
      `Manage billing: ${linkHtml(billingUrl)}`,
      'If payment is not updated by then, new editions will pause. You will still be able to sign in, read old editions, and export your data.',
    ]);
    return { subject: 'Payment failed for your Lightcone Forest workspace', text, html, autoSubmitted: true };
  }
  const text = `The free period for your Lightcone Forest workspace has ended.\n\nYour editions will keep being made until ${date} while you subscribe.\n\nSubscribe: ${billingUrl}\n\nIf you do not subscribe by then, new editions will pause. You will still be able to sign in, read old editions, and export your data.\n`;
  const html = wrapHtml([
    'The free period for your Lightcone Forest workspace has ended.',
    `Your editions will keep being made until <strong>${escapeHtml(date)}</strong> while you subscribe.`,
    `Subscribe: ${linkHtml(billingUrl)}`,
    'If you do not subscribe by then, new editions will pause. You will still be able to sign in, read old editions, and export your data.',
  ]);
  return { subject: 'Your Lightcone Forest free period has ended', text, html, autoSubmitted: true };
}

export function billingPausedContent(pausedAt: Date, deletionDueAt: Date | null, billingUrl: string): MailMessageContent {
  const pausedText = formatBillingDate(pausedAt);
  const deletionText = deletionDueAt ? formatBillingDate(deletionDueAt) : null;
  const deletionSentence = deletionText
    ? `Your workspace and its data will be deleted on ${deletionText} unless payment is resumed.`
    : 'Your workspace and its data will be deleted if payment is not resumed.';
  const text = `The grace period for your Lightcone Forest workspace ended on ${pausedText}.\n\nNew editions will not start until you update your payment details.\n\nManage billing: ${billingUrl}\n\nYou can still sign in, read old editions, and export your data. ${deletionSentence}\n`;
  const html = wrapHtml([
    `The grace period for your Lightcone Forest workspace ended on <strong>${escapeHtml(pausedText)}</strong>.`,
    'New editions will not start until you update your payment details.',
    `Manage billing: ${linkHtml(billingUrl)}`,
    `You can still sign in, read old editions, and export your data. ${escapeHtml(deletionSentence)}`,
  ]);
  return { subject: 'Your Lightcone Forest editions are paused', text, html, autoSubmitted: true };
}

export function billingDeletionWarningContent(deletionDueAt: Date, billingUrl: string, exportUrl: string): MailMessageContent {
  const date = formatBillingDate(deletionDueAt);
  const text = `Your Lightcone Forest workspace and its data will be deleted on ${date} unless payment is resumed.\n\nExport your data now: ${exportUrl}\n\nManage billing: ${billingUrl}\n`;
  const html = wrapHtml([
    `Your Lightcone Forest workspace and its data will be deleted on <strong>${escapeHtml(date)}</strong> unless payment is resumed.`,
    `Export your data now: ${linkHtml(exportUrl)}`,
    `Manage billing: ${linkHtml(billingUrl)}`,
  ]);
  return { subject: 'Your Lightcone Forest workspace will be deleted soon', text, html, autoSubmitted: true };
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

/** Create or reuse the token row for this send, always reusing it across retries. */
async function ensureLinkToken(
  context: MailRenderContext,
  subject: { userId: string } | { waitlistEntryId: string },
  purpose: 'verify' | 'password_reset' | 'waitlist_confirm' | 'waitlist_invite' | 'reset',
  expiresInHours: number,
): Promise<{ token: string; tokenId: string }> {
  const token = oneTimeTokenForSend(context.send, context.env);
  const tokenId = context.send.token_id;
  if (tokenId) {
    const existing = (await sql<{ token_hash: string; purpose: string; used_at: Date | null }>`
      select token_hash, purpose, used_at from setup_token where id = ${tokenId}
    `.execute(context.db)).rows[0];
    if (!existing || existing.token_hash !== hashToken(token) || existing.purpose !== purpose) {
      throw new MailRenderError('The one-time link could not be built.');
    }
    if (existing.used_at) throw new MailRenderError('The one-time link was already used.');
    return { token, tokenId };
  }
  const expiresAt = new Date(Date.now() + expiresInHours * 3600_000);
  const created = await createLinkToken(context.db, subject, purpose, { revokeOthers: false, token, expiresAt });
  return { token, tokenId: created.id };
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
      const { token, tokenId } = await ensureLinkToken(context, { userId }, 'reset', 24);
      return { content: oneTimeLinkContent(pageUrl(context.publicBaseUrl, `/setup/${token}`)), tokenId };
    }
    case 'verification': {
      const userId = typeof context.payload.userId === 'string' ? context.payload.userId : context.send.user_id;
      if (!userId) throw new MailRenderError('Verification mail needs an account id.');
      const account = (await sql<{ disabled_at: Date | null; email_verified_at: Date | null }>`
        select disabled_at, email_verified_at from login_identity where user_id::text = ${userId}
      `.execute(context.db)).rows[0];
      if (!account || account.disabled_at || account.email_verified_at) throw new MailRenderError('The account cannot be verified.');
      const { token, tokenId } = await ensureLinkToken(context, { userId }, 'verify', VERIFY_TOKEN_HOURS);
      return { content: verificationContent(pageUrl(context.publicBaseUrl, `/verify/${token}`)), tokenId };
    }
    case 'password-reset': {
      const userId = typeof context.payload.userId === 'string' ? context.payload.userId : context.send.user_id;
      if (!userId) throw new MailRenderError('Password reset mail needs an account id.');
      const account = (await sql<{ disabled_at: Date | null }>`
        select disabled_at from login_identity where user_id::text = ${userId}
      `.execute(context.db)).rows[0];
      if (!account || account.disabled_at) throw new MailRenderError('The account is not active.');
      const { token, tokenId } = await ensureLinkToken(context, { userId }, 'password_reset', PASSWORD_RESET_TOKEN_HOURS);
      return { content: passwordResetContent(pageUrl(context.publicBaseUrl, `/reset/${token}`)), tokenId };
    }
    case 'account-exists': {
      const userId = typeof context.payload.userId === 'string' ? context.payload.userId : context.send.user_id;
      if (!userId) throw new MailRenderError('Account mail needs an account id.');
      const account = (await sql<{ disabled_at: Date | null }>`
        select disabled_at from login_identity where user_id::text = ${userId}
      `.execute(context.db)).rows[0];
      if (!account || account.disabled_at) throw new MailRenderError('The account is not active.');
      return { content: accountExistsContent(
        pageUrl(context.publicBaseUrl, '/login'), pageUrl(context.publicBaseUrl, '/forgot-password')) };
    }
    case 'waitlist-confirm': {
      const entryId = typeof context.payload.waitlistEntryId === 'string' ? context.payload.waitlistEntryId : null;
      if (!entryId) throw new MailRenderError('Waitlist mail needs an entry id.');
      const entry = (await sql<{ confirmed_at: Date | null; removal_nonce: string }>`
        select confirmed_at, removal_nonce from waitlist_entry where id::text = ${entryId}
      `.execute(context.db)).rows[0];
      if (!entry) throw new MailRenderError('The waitlist entry is gone.');
      if (entry.confirmed_at) throw new MailRenderError('The waitlist entry is already confirmed.');
      const { token, tokenId } = await ensureLinkToken(context, { waitlistEntryId: entryId }, 'waitlist_confirm', WAITLIST_TOKEN_HOURS);
      const confirmUrl = pageUrl(context.publicBaseUrl, `/waitlist/confirm/${token}`);
      const removeUrl = waitlistRemovalUrl(entry.removal_nonce, context.publicBaseUrl, context.env);
      return { content: waitlistConfirmContent(confirmUrl, removeUrl), tokenId };
    }
    case 'waitlist-invite': {
      const entryId = typeof context.payload.waitlistEntryId === 'string' ? context.payload.waitlistEntryId : null;
      if (!entryId) throw new MailRenderError('Waitlist mail needs an entry id.');
      const entry = (await sql<{ confirmed_at: Date | null; removal_nonce: string }>`
        select confirmed_at, removal_nonce from waitlist_entry where id::text = ${entryId}
      `.execute(context.db)).rows[0];
      if (!entry) throw new MailRenderError('The waitlist entry is gone.');
      if (!entry.confirmed_at) throw new MailRenderError('The waitlist entry is not confirmed.');
      const { token, tokenId } = await ensureLinkToken(context, { waitlistEntryId: entryId }, 'waitlist_invite', WAITLIST_TOKEN_HOURS);
      const signupUrl = pageUrl(context.publicBaseUrl, `/signup?invite=${encodeURIComponent(token)}`);
      const removeUrl = waitlistRemovalUrl(entry.removal_nonce, context.publicBaseUrl, context.env);
      return { content: waitlistInviteContent(signupUrl, removeUrl), tokenId };
    }
    case 'waitlist-removal':
      return { content: waitlistRemovalContent() };
    case 'billing-grace':
    case 'billing-paused':
    case 'billing-deletion-warning': {
      const workspaceId = (typeof context.payload.workspaceId === 'string' && context.payload.workspaceId) || context.send.workspace_id;
      if (!workspaceId) throw new MailRenderError('Billing mail needs a workspace id.');
      const row = (await sql<{
        grace_ends_at: Date | null; paused_at: Date | null; deletion_due_at: Date | null; lapse_started_at: Date | null;
        subscription_status: string | null;
      }>`select grace_ends_at, paused_at, deletion_due_at, lapse_started_at, subscription_status
        from workspace_billing where workspace_id::text = ${workspaceId}`.execute(context.db)).rows[0];
      if (!row) throw new MailRenderError('Billing mail cannot be built.');
      const billingUrl = pageUrl(context.publicBaseUrl, '/settings/billing');
      if (kind === 'billing-grace') {
        const graceEnds = row.grace_ends_at ?? row.lapse_started_at;
        if (!graceEnds) throw new MailRenderError('Billing mail cannot be built.');
        return { content: billingGraceContent(graceEnds, billingUrl, row.subscription_status ? 'payment' : 'free_period') };
      }
      if (kind === 'billing-paused') {
        const pausedAt = row.paused_at ?? row.grace_ends_at ?? row.lapse_started_at;
        if (!pausedAt) throw new MailRenderError('Billing mail cannot be built.');
        return { content: billingPausedContent(pausedAt, row.deletion_due_at, billingUrl) };
      }
      if (!row.deletion_due_at) throw new MailRenderError('Billing mail cannot be built.');
      return { content: billingDeletionWarningContent(row.deletion_due_at, billingUrl, pageUrl(context.publicBaseUrl, '/settings/export')) };
    }
    case 'edition': {
      const editionId = typeof context.payload.editionId === 'string' ? context.payload.editionId : context.send.edition_id;
      const userId = typeof context.payload.userId === 'string' ? context.payload.userId : context.send.user_id;
      if (!editionId || !userId) throw new MailRenderError('Edition mail needs an edition and an account id.');
      if (!(await features(context.db, context.env)).values.edition_mail) throw new MailRenderError('Edition mail is turned off.');
      const row = (await sql<{
        id: string; period: string; title: string | null; data: EditionRenderInput | null;
        email: string; verified: Date | null; disabled: Date | null; enabled: boolean; error_code: string | null;
      }>`
        select e.id, e.period, e.title, e.data, l.email, l.email_verified_at as verified,
          l.disabled_at as disabled, l.edition_mail_enabled as enabled, l.edition_mail_error_code as error_code
        from edition e join login_identity l on l.user_id::text = ${userId}
        where e.id::text = ${editionId}
      `.execute(context.db)).rows[0];
      if (!row || row.disabled || !row.verified || !row.enabled || row.error_code) {
        throw new MailRenderError('The account is not set up for edition mail.');
      }
      const data = row.data;
      if (!data || typeof data !== 'object' || !Array.isArray(data.leads)) throw new MailRenderError('The edition cannot be emailed.');
      if (!editionDataHasContent(data)) throw new MailRenderError('The edition is empty.');
      const editionUrl = pageUrl(context.publicBaseUrl, `/editions/${row.id}`);
      const unsubscribeUrl = editionUnsubscribeUrl(context.publicBaseUrl, linkSecretFromEnv(context.env), userId);
      const settingsUrl = pageUrl(context.publicBaseUrl, '/settings/delivery#edition-mail');
      const rendered = renderEditionEmail({
        editionId: row.id, day: row.period, title: row.title, data,
        editionUrl, unsubscribeUrl, settingsUrl,
        feedbackBaseUrl: context.publicBaseUrl, linkSecret: linkSecretFromEnv(context.env), recipientUserId: userId,
      });
      let domain = context.senderDomain;
      if (!domain) {
        try { domain = new URL(context.publicBaseUrl).hostname; } catch { domain = 'localhost'; }
      }
      const headers = {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        'List-Id': `Lightcone Forest <editions.${domain}>`,
      };
      return { content: { subject: rendered.subject, text: rendered.text, html: rendered.html, headers, autoSubmitted: true } };
    }
    default: {
      const never: never = kind;
      throw new MailRenderError(`Unknown mail kind: ${String(never)}`);
    }
  }
}
