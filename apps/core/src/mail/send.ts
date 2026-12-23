import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import type { SendMailOptions } from 'nodemailer';
import { sql, type Kysely } from 'kysely';
import type { Database, MailSend } from '../db/types.ts';
import { safeCode } from '../operations/errors.ts';
import { normalizeEmail } from '../passwords.ts';
import { isLoopbackMailHost, MAIL_NOT_CONFIGURED, resolveMailSettings, validMailAddress, type MailConfig } from './settings.ts';
import { MAIL_KINDS, mailPublicBaseUrl, renderMailContent, testContent, type MailJobPayload, type MailKind, type MailMessageContent } from './templates.ts';

/**
 * Sending, queueing, recording and rate limiting outbound mail (#18).
 *
 * Mail is queued as a graphile-worker `mail_send` job whose payload holds only the kind and ids.
 * The job looks up its record and recipient, renders the message (creating any one-time token at
 * send time), and sends through nodemailer's SMTP transport. Every send is recorded without its
 * content in mail_send. Temporary failures retry with graphile-worker's exponential backoff up to
 * MAIL_MAX_ATTEMPTS; permanent SMTP failures stop at once.
 */
export const MAIL_MAX_ATTEMPTS = 5;
export const MAIL_RATE_LIMIT = 5;
export const MAIL_RATE_WINDOW_MS = 3600_000;
export const MAIL_RETENTION_DAYS = 30;
export const MAIL_RATE_LIMITED = 'Too many messages to this address in the last hour. Try again later.';

export class MailNotConfiguredError extends Error {
  constructor(message = MAIL_NOT_CONFIGURED) { super(message); this.name = 'MailNotConfiguredError'; }
}
export class MailRateLimitError extends Error {
  constructor() { super(MAIL_RATE_LIMITED); this.name = 'MailRateLimitError'; }
}
export class MailInputError extends Error {
  constructor(message: string) { super(message); this.name = 'MailInputError'; }
}

export type MailRequest =
  | { kind: 'test'; to: string; userId?: string | null; workspaceId?: string | null }
  | { kind: 'one-time-link'; userId: string };

export interface QueueMailOptions { env?: NodeJS.ProcessEnv }
export interface MailJobOptions { env?: NodeJS.ProcessEnv; publicBaseUrl?: string; maxAttempts?: number }

function mailPayload(request: MailRequest, sendId: string): MailJobPayload {
  if (request.kind === 'one-time-link') return { kind: 'one-time-link', sendId, userId: request.userId };
  return { kind: 'test', sendId };
}

async function resolveRecipient(db: Kysely<Database>, request: MailRequest): Promise<{ to: string; userId: string | null; workspaceId: string | null }> {
  if (request.kind === 'test') {
    if (typeof request.to !== 'string' || !validMailAddress(request.to)) throw new MailInputError('Enter a valid email address.');
    return { to: normalizeEmail(request.to), userId: request.userId ?? null, workspaceId: request.workspaceId ?? null };
  }
  const row = (await sql<{ email: string; workspace_id: string }>`
    select l.email, u.workspace_id from login_identity l join app_user u on u.id = l.user_id
    where l.user_id::text = ${request.userId}
  `.execute(db)).rows[0];
  if (!row) throw new MailInputError('Account not found.');
  return { to: normalizeEmail(row.email), userId: request.userId, workspaceId: row.workspace_id };
}

async function countRecentRecipientKind(db: Kysely<Database>, recipient: string, kind: string): Promise<number> {
  const row = (await sql<{ n: number }>`
    select count(*)::int as n from mail_send
    where recipient = ${recipient} and kind = ${kind} and created_at > now() - interval '1 hour'
  `.execute(db)).rows[0];
  return row?.n ?? 0;
}

/**
 * Queue one message. Throws a plain error when mail is not set up, the address is invalid or the
 * recipient and kind are over the hourly limit; in those cases nothing is stored or queued.
 */
export async function queueMail(db: Kysely<Database>, request: MailRequest, opts: QueueMailOptions = {}): Promise<{ id: string }> {
  const env = opts.env ?? process.env;
  const resolved = await resolveMailSettings(db, env);
  if (!resolved.config) throw new MailNotConfiguredError(resolved.problem ?? MAIL_NOT_CONFIGURED);
  const recipient = await resolveRecipient(db, request);
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`mail:${recipient.to}:${request.kind}`}, 57))`.execute(trx);
    if (await countRecentRecipientKind(trx, recipient.to, request.kind) >= MAIL_RATE_LIMIT) throw new MailRateLimitError();
    const row = (await sql<{ id: string }>`
      insert into mail_send(workspace_id, user_id, recipient, kind, status, attempts)
      values (${recipient.workspaceId}, ${recipient.userId}, ${recipient.to}, ${request.kind}, 'queued', 0)
      returning id
    `.execute(trx)).rows[0]!;
    const payload = mailPayload(request, row.id);
    await sql`select graphile_worker.add_job('mail_send', ${JSON.stringify(payload)}::json,
      queue_name := 'mail', max_attempts := ${MAIL_MAX_ATTEMPTS}, job_key := ${`mail:${row.id}`})`.execute(trx);
    return { id: row.id };
  });
}

export interface MailFailureInfo { code: string; permanent: boolean }

/** Turn an SMTP or connection error into a fixed code and whether retrying can help. */
export function mailErrorInfo(error: unknown): MailFailureInfo {
  const e = (error ?? {}) as { responseCode?: unknown; permanent?: unknown; code?: unknown; originalCode?: unknown; timeoutType?: unknown };
  const responseCode = typeof e.responseCode === 'number' ? e.responseCode : undefined;
  if (responseCode !== undefined) {
    return { code: safeCode(`smtp-${responseCode}`, 'smtp-error'), permanent: responseCode >= 500 && responseCode < 600 };
  }
  const raw = String(e.originalCode ?? e.code ?? '').toUpperCase();
  if (raw === 'ETIMEDOUT' || typeof e.timeoutType === 'string' || raw.includes('TIMEOUT')) return { code: 'smtp-timeout', permanent: false };
  if (raw === 'ECONNREFUSED') return { code: 'smtp-connection-refused', permanent: false };
  if (raw === 'ENOTFOUND' || raw === 'EAI_AGAIN') return { code: 'smtp-dns', permanent: false };
  if (raw === 'ECONNRESET' || raw === 'ECONNECTION' || raw === 'ESOCKET' || raw === 'EPIPE') return { code: 'smtp-connection-closed', permanent: false };
  if (raw === 'ETLS' || raw.startsWith('ERR_TLS') || raw === 'DEPTH_ZERO_SELF_SIGNED_CERT' || raw === 'SELF_SIGNED_CERT_IN_CHAIN'
    || raw === 'CERT_HAS_EXPIRED' || raw === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || raw === 'HOSTNAME_MISMATCH') {
    return { code: 'smtp-tls', permanent: true };
  }
  if (raw === 'EAUTH' || raw === 'ENOAUTH') return { code: 'smtp-auth', permanent: true };
  if (e.permanent === true) return { code: 'smtp-error', permanent: true };
  return { code: 'smtp-error', permanent: false };
}

/** A short explanation for a failed send, in plain words. */
export function plainMailFailure(code: string): string {
  const smtp = /^smtp-(\d{3})$/.exec(code);
  if (smtp) {
    const status = Number(smtp[1]);
    if (status === 530 || status === 534 || status === 535) return `The mail server refused the username or password (${status}).`;
    if (status === 421 || status === 450 || status === 451 || status === 452) return `The mail server is not accepting mail right now (${status}). Try again later.`;
    if (status >= 500) return `The mail server refused the message (${status}).`;
    return `The mail server answered ${status}.`;
  }
  switch (code) {
    case 'smtp-connection-refused': return 'Could not connect to the mail server.';
    case 'smtp-dns': return 'The mail server name could not be found.';
    case 'smtp-timeout': return 'The mail server did not answer in time.';
    case 'smtp-connection-closed': return 'The mail server closed the connection.';
    case 'smtp-tls': return 'The mail server’s certificate could not be verified.';
    case 'smtp-auth': return 'The mail server refused the username or password.';
    case 'mail-not-configured': return MAIL_NOT_CONFIGURED;
    case 'mail-render-failed': return 'The message could not be built.';
    default: return 'The mail server could not be reached.';
  }
}

function createSmtpTransport(config: MailConfig) {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.security === 'tls',
    requireTLS: config.security === 'starttls',
    ignoreTLS: config.security === 'none',
    auth: config.username ? { user: config.username, pass: config.password ?? '' } : undefined,
    tls: config.allowSelfSigned && isLoopbackMailHost(config.host) ? { rejectUnauthorized: false } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    logger: false,
    debug: false,
    transactionLog: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

function messageDomain(config: MailConfig, env: NodeJS.ProcessEnv): string {
  const at = config.fromAddress.lastIndexOf('@');
  const domain = at >= 0 ? config.fromAddress.slice(at + 1).toLowerCase() : '';
  if (/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain) && domain.includes('.')) return domain;
  try { return new URL(mailPublicBaseUrl(env)).hostname || 'localhost'; } catch { return 'localhost'; }
}

export function buildMailOptions(config: MailConfig, recipient: string, content: MailMessageContent, env: NodeJS.ProcessEnv = process.env): SendMailOptions {
  const headers: Record<string, string> = {};
  if (content.autoSubmitted !== false) headers['Auto-Submitted'] = 'auto-generated';
  Object.assign(headers, content.headers ?? {});
  return {
    envelope: { from: config.fromAddress, to: recipient },
    from: config.fromName ? { name: config.fromName, address: config.fromAddress } : config.fromAddress,
    to: recipient,
    ...(config.replyTo ? { replyTo: config.replyTo } : {}),
    subject: content.subject,
    text: content.text,
    html: content.html,
    messageId: `<${randomUUID()}@${messageDomain(config, env)}>`,
    date: new Date(),
    headers,
    xMailer: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

async function sendRenderedMail(config: MailConfig, recipient: string, content: MailMessageContent, env: NodeJS.ProcessEnv): Promise<void> {
  const transport = createSmtpTransport(config);
  try {
    await transport.sendMail(buildMailOptions(config, recipient, content, env));
  } finally {
    try { transport.close(); } catch { /* nothing to close */ }
  }
}

function parseMailPayload(raw: unknown): MailJobPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.kind !== 'string' || !(MAIL_KINDS as readonly string[]).includes(value.kind)) return null;
  if (typeof value.sendId !== 'string') return null;
  const payload: MailJobPayload = { kind: value.kind as MailKind, sendId: value.sendId };
  if (typeof value.userId === 'string') payload.userId = value.userId;
  return payload;
}

async function markMailFailed(db: Kysely<Database>, id: string, attempts: number, code: string): Promise<void> {
  await sql`update mail_send set status = 'failed', attempts = ${attempts}, error_code = ${safeCode(code)},
    updated_at = now() where id::text = ${id}`.execute(db);
}

/**
 * The `mail_send` graphile-worker task. Throws only a fixed error code for a temporary failure, so
 * graphile-worker retries with backoff; permanent failures and the last attempt finish the job.
 */
export async function runMailJob(db: Kysely<Database>, rawPayload: unknown, opts: MailJobOptions = {}): Promise<void> {
  const payload = parseMailPayload(rawPayload);
  if (!payload) return;
  const env = opts.env ?? process.env;
  const row = (await sql<MailSend>`select * from mail_send where id::text = ${payload.sendId}`.execute(db)).rows[0];
  if (!row || row.kind !== payload.kind || row.status !== 'queued') return;
  const attempt = row.attempts + 1;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? MAIL_MAX_ATTEMPTS);
  const resolved = await resolveMailSettings(db, env);
  if (!resolved.config) {
    await markMailFailed(db, row.id, attempt, 'mail-not-configured');
    return;
  }
  let content: MailMessageContent;
  try {
    content = await renderMailContent(payload.kind, {
      db, send: row, payload, publicBaseUrl: opts.publicBaseUrl ?? mailPublicBaseUrl(env),
    });
  } catch {
    await markMailFailed(db, row.id, attempt, 'mail-render-failed');
    return;
  }
  await sql`update mail_send set attempts = ${attempt}, updated_at = now() where id = ${row.id}`.execute(db);
  try {
    await sendRenderedMail(resolved.config, row.recipient, content, env);
    await sql`update mail_send set status = 'sent', attempts = ${attempt}, error_code = null,
      sent_at = now(), updated_at = now() where id = ${row.id}`.execute(db);
  } catch (error) {
    const info = mailErrorInfo(error);
    if (info.permanent || attempt >= maxAttempts) {
      await sql`update mail_send set status = 'failed', attempts = ${attempt}, error_code = ${info.code},
        updated_at = now() where id = ${row.id}`.execute(db);
      return;
    }
    await sql`update mail_send set error_code = ${info.code}, updated_at = now() where id = ${row.id}`.execute(db);
    throw new Error(info.code);
  }
}

export interface SendTestInput { to: string; userId?: string | null; workspaceId?: string | null }
export interface SendTestOptions { env?: NodeJS.ProcessEnv; publicBaseUrl?: string }
export type SendTestResult = { ok: true } | { ok: false; message: string; code: string };

/** Send the Test button / `lf mail test` message now and return a plain result. */
export async function sendTestMessage(db: Kysely<Database>, input: SendTestInput, opts: SendTestOptions = {}): Promise<SendTestResult> {
  const env = opts.env ?? process.env;
  if (!validMailAddress(input.to)) return { ok: false, message: 'Enter a valid email address.', code: 'invalid-address' };
  const recipient = normalizeEmail(input.to);
  const resolved = await resolveMailSettings(db, env);
  if (!resolved.config) return { ok: false, message: resolved.problem ?? MAIL_NOT_CONFIGURED, code: 'mail-not-configured' };
  let userId = input.userId ?? null;
  let workspaceId = input.workspaceId ?? null;
  if (!userId) {
    const account = (await sql<{ user_id: string; workspace_id: string }>`
      select l.user_id, u.workspace_id from login_identity l join app_user u on u.id = l.user_id
      where l.normalized_email = ${recipient}
    `.execute(db)).rows[0];
    if (account) { userId = account.user_id; workspaceId = workspaceId ?? account.workspace_id; }
  }
  let id: string;
  try {
    id = await db.transaction().execute(async trx => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`mail:${recipient}:test`}, 57))`.execute(trx);
      if (await countRecentRecipientKind(trx, recipient, 'test') >= MAIL_RATE_LIMIT) throw new MailRateLimitError();
      const row = (await sql<{ id: string }>`
        insert into mail_send(workspace_id, user_id, recipient, kind, status, attempts)
        values (${workspaceId}, ${userId}, ${recipient}, 'test', 'queued', 1)
        returning id
      `.execute(trx)).rows[0]!;
      return row.id;
    });
  } catch (error) {
    if (error instanceof MailRateLimitError) return { ok: false, message: error.message, code: 'rate-limited' };
    throw error;
  }
  let content: MailMessageContent;
  try {
    content = testContent(opts.publicBaseUrl ?? mailPublicBaseUrl(env));
  } catch {
    await markMailFailed(db, id, 1, 'mail-render-failed');
    return { ok: false, message: plainMailFailure('mail-render-failed'), code: 'mail-render-failed' };
  }
  try {
    await sendRenderedMail(resolved.config, recipient, content, env);
    await sql`update mail_send set status = 'sent', attempts = 1, error_code = null, sent_at = now(),
      updated_at = now() where id = ${id}`.execute(db);
    return { ok: true };
  } catch (error) {
    const info = mailErrorInfo(error);
    await sql`update mail_send set status = 'failed', attempts = 1, error_code = ${info.code},
      updated_at = now() where id = ${id}`.execute(db);
    return { ok: false, message: plainMailFailure(info.code), code: info.code };
  }
}

export interface MailCountRow { kind: string; status: string; count: number }

/** Counts by kind and status for Settings → Instance, never addresses. */
export async function recentMailCounts(db: Kysely<Database>, days = MAIL_RETENTION_DAYS): Promise<MailCountRow[]> {
  return (await sql<MailCountRow>`
    select kind, status, count(*)::int as count from mail_send
    where created_at >= now() - make_interval(days => ${days}::int)
    group by kind, status order by kind, status
  `.execute(db)).rows;
}

/** Delete send records older than 30 days. Returns the number removed. */
export async function purgeExpiredMailSends(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - MAIL_RETENTION_DAYS * 24 * 3600_000);
  const result = await sql<{ id: string }>`delete from mail_send where created_at < ${cutoff} returning id`.execute(db);
  return result.rows.length;
}
