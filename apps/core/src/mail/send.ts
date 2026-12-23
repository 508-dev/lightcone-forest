import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import type { SendMailOptions } from 'nodemailer';
import { sql, type Kysely } from 'kysely';
import type { Database, MailSend } from '../db/types.ts';
import { recordErrorSafely, safeCode } from '../operations/errors.ts';
import { normalizeEmail } from '../passwords.ts';
import { mailCapHit, recordLimitHit } from '../instance/limit-hits.ts';
import { isLoopbackMailHost, MAIL_NOT_CONFIGURED, resolveMailSettings, validMailAddress, type MailConfig } from './settings.ts';
import { MAIL_KINDS, MailRenderError, mailPublicBaseUrl, renderMailContent, testContent, type MailJobPayload, type MailKind, type MailMessageContent, type RenderedMail } from './templates.ts';
import { disableEditionMailForFailure } from './edition-state.ts';

/**
 * Sending, queueing, recording and rate limiting outbound mail (#18).
 *
 * Mail is queued as a graphile-worker `mail_send` job whose payload holds only the kind and ids.
 * Before SMTP the row is committed as `sending`, so a retry can never send the same row twice: a
 * retry that finds a non-queued row stops. Failures before DATA can retry; failures after DATA
 * without a final reply become `unknown` and are never retried. Every send is recorded without its
 * content in mail_send. Temporary SMTP failures retry with graphile-worker's exponential backoff
 * up to MAIL_MAX_ATTEMPTS; permanent SMTP failures stop at once.
 */
export const MAIL_MAX_ATTEMPTS = 8;
export const MAIL_RATE_LIMIT = 5;
/** Account-state notices are exempt from the global per-kind cap (per-recipient limit still applies). */
export const MAIL_CRITICAL_KINDS: ReadonlySet<string> = new Set([
  'billing-grace', 'billing-paused', 'billing-deletion-warning',
]);
export const MAIL_RATE_WINDOW_MS = 3600_000;
export const MAIL_RETENTION_DAYS = 30;
export const MAIL_TEST_TIMEOUT_MS = 15_000;
export const MAIL_RATE_LIMITED = 'Too many messages to this address in the last hour. Try again in an hour.';
export const MAIL_GLOBAL_RATE_LIMITED = 'Too many messages of this kind in the last hour. Try again in an hour.';

export class MailNotConfiguredError extends Error {
  constructor(message = MAIL_NOT_CONFIGURED) { super(message); this.name = 'MailNotConfiguredError'; }
}
export class MailRateLimitError extends Error {
  readonly scope: 'recipient' | 'global';
  constructor(message = MAIL_RATE_LIMITED, scope: 'recipient' | 'global' = 'recipient') {
    super(message); this.name = 'MailRateLimitError'; this.scope = scope;
  }
}
export class MailInputError extends Error {
  constructor(message: string) { super(message); this.name = 'MailInputError'; }
}

export type MailRequest =
  | { kind: 'test'; to: string; userId?: string | null; workspaceId?: string | null }
  | { kind: 'one-time-link'; userId: string }
  | { kind: 'edition'; userId: string; editionId: string }
  | { kind: 'verification'; userId: string }
  | { kind: 'password-reset'; userId: string }
  | { kind: 'account-exists'; userId: string }
  | { kind: 'waitlist-confirm'; waitlistEntryId: string }
  | { kind: 'waitlist-invite'; waitlistEntryId: string }
  | { kind: 'waitlist-removal'; to: string }
  | { kind: 'billing-grace'; userId: string; workspaceId: string }
  | { kind: 'billing-paused'; userId: string; workspaceId: string }
  | { kind: 'billing-deletion-warning'; userId: string; workspaceId: string };

export interface QueueMailOptions { env?: NodeJS.ProcessEnv }
export interface MailJobOptions {
  env?: NodeJS.ProcessEnv;
  publicBaseUrl?: string;
  attempt?: number;
  maxAttempts?: number;
}

function mailPayload(request: MailRequest, sendId: string): MailJobPayload {
  const payload: MailJobPayload = { kind: request.kind, sendId };
  if ('waitlistEntryId' in request) payload.waitlistEntryId = request.waitlistEntryId;
  if ('userId' in request && typeof request.userId === 'string') payload.userId = request.userId;
  if ('editionId' in request && typeof request.editionId === 'string') payload.editionId = request.editionId;
  if ('workspaceId' in request && typeof request.workspaceId === 'string') payload.workspaceId = request.workspaceId;
  return payload;
}

/** The rate-limit key: lower-cased, surrounding spaces trimmed, +tag stripped, dots kept. */
export function mailRateKey(address: string): string {
  const normalized = normalizeEmail(address);
  const at = normalized.lastIndexOf('@');
  if (at < 0) return normalized;
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  const plus = local.indexOf('+');
  return `${plus > 0 ? local.slice(0, plus) : local}@${domain}`;
}

async function resolveRecipient(db: Kysely<Database>, request: MailRequest): Promise<{ to: string; rateKey: string; userId: string | null; workspaceId: string | null }> {
  if (request.kind === 'test' || request.kind === 'waitlist-removal') {
    if (typeof request.to !== 'string' || !validMailAddress(request.to)) throw new MailInputError('Enter a valid email address.');
    const to = normalizeEmail(request.to);
    return { to, rateKey: mailRateKey(to), userId: null, workspaceId: null };
  }
  if (request.kind === 'waitlist-confirm' || request.kind === 'waitlist-invite') {
    const row = (await sql<{ email: string }>`
      select email from waitlist_entry where id::text = ${request.waitlistEntryId}
    `.execute(db)).rows[0];
    if (!row) throw new MailInputError('Waitlist entry not found.');
    if (!validMailAddress(row.email)) throw new MailInputError('Enter a valid email address.');
    const to = normalizeEmail(row.email);
    return { to, rateKey: mailRateKey(to), userId: null, workspaceId: null };
  }
  if (request.kind === 'billing-grace' || request.kind === 'billing-paused' || request.kind === 'billing-deletion-warning') {
    const row = (await sql<{ email: string; workspace_id: string }>`
      select l.email, m.workspace_id from login_identity l
      join membership m on m.user_id = l.user_id
      where l.user_id::text = ${request.userId} and m.workspace_id::text = ${request.workspaceId} and l.disabled_at is null
    `.execute(db)).rows[0];
    if (!row) throw new MailInputError('Account is not active in this workspace.');
    if (!validMailAddress(row.email)) throw new MailInputError('Enter a valid email address.');
    const to = normalizeEmail(row.email);
    return { to, rateKey: mailRateKey(to), userId: request.userId, workspaceId: request.workspaceId };
  }
  if (request.kind === 'edition') {
    const row = (await sql<{ email: string; workspace_id: string }>`
      select l.email, e.workspace_id from edition e
      join membership m on m.workspace_id = e.workspace_id and m.user_id::text = ${request.userId}
      join login_identity l on l.user_id = m.user_id
      where e.id::text = ${request.editionId}
        and l.disabled_at is null and l.email_verified_at is not null
        and l.edition_mail_enabled and l.edition_mail_error_code is null
    `.execute(db)).rows[0];
    if (!row) throw new MailInputError('Account is not active or edition not found.');
    if (!validMailAddress(row.email)) throw new MailInputError('Enter a valid email address.');
    const to = normalizeEmail(row.email);
    return { to, rateKey: mailRateKey(to), userId: request.userId, workspaceId: row.workspace_id };
  }
  const row = (await sql<{ email: string; workspace_id: string }>`
    select l.email, u.workspace_id from login_identity l join app_user u on u.id = l.user_id
    where l.user_id::text = ${request.userId} and l.disabled_at is null
  `.execute(db)).rows[0];
  if (!row) throw new MailInputError('Account is not active.');
  if (!validMailAddress(row.email)) throw new MailInputError('Enter a valid email address.');
  const to = normalizeEmail(row.email);
  return { to, rateKey: mailRateKey(to), userId: request.userId, workspaceId: row.workspace_id };
}

async function countRecentRecipient(db: Kysely<Database>, rateKey: string, kind: string): Promise<number> {
  const row = (await sql<{ n: number }>`
    select count(*)::int as n from mail_send
    where rate_key = ${rateKey} and kind = ${kind} and created_at > now() - interval '1 hour'
  `.execute(db)).rows[0];
  return row?.n ?? 0;
}

async function countRecentKind(db: Kysely<Database>, kind: string): Promise<number> {
  const row = (await sql<{ n: number }>`
    select count(*)::int as n from mail_send
    where kind = ${kind} and created_at > now() - interval '1 hour'
  `.execute(db)).rows[0];
  return row?.n ?? 0;
}

async function lockMailRate(trx: Kysely<Database>, rateKey: string, kind: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`mail:global:${kind}`}, 58))`.execute(trx);
  await sql`select pg_advisory_xact_lock(hashtextextended(${`mail:rate:${kind}:${rateKey}`}, 57))`.execute(trx);
}

async function checkMailRate(trx: Kysely<Database>, rateKey: string, kind: string, globalLimit: number): Promise<void> {
  if (!MAIL_CRITICAL_KINDS.has(kind) && await countRecentKind(trx, kind) >= globalLimit) {
    throw new MailRateLimitError(MAIL_GLOBAL_RATE_LIMITED, 'global');
  }
  if (await countRecentRecipient(trx, rateKey, kind) >= MAIL_RATE_LIMIT) throw new MailRateLimitError(MAIL_RATE_LIMITED);
}

async function queueMailRow(trx: Kysely<Database>, request: MailRequest,
  recipient: { to: string; rateKey: string; userId: string | null; workspaceId: string | null },
  globalHourlyLimit: number): Promise<{ id: string; created: boolean }> {
  await lockMailRate(trx, recipient.rateKey, request.kind);
  const editionId = request.kind === 'edition' ? request.editionId : null;
  if (request.kind === 'edition' && editionId) {
    const existing = (await sql<{ id: string }>`
      select id from mail_send where kind = 'edition' and user_id::text = ${recipient.userId} and edition_id::text = ${editionId}
    `.execute(trx)).rows[0];
    if (existing) return { id: existing.id, created: false };
  }
  await checkMailRate(trx, recipient.rateKey, request.kind, globalHourlyLimit);
  const row = (await sql<{ id: string }>`
    insert into mail_send(workspace_id, user_id, edition_id, recipient, kind, status, attempts)
    values (${recipient.workspaceId}, ${recipient.userId}, ${editionId}, ${recipient.to}, ${request.kind}, 'queued', 0)
    returning id
  `.execute(trx)).rows[0]!;
  const payload = mailPayload(request, row.id);
  await sql`select graphile_worker.add_job('mail_send', ${JSON.stringify(payload)}::json,
    queue_name := 'mail', max_attempts := ${MAIL_MAX_ATTEMPTS}, job_key := ${`mail:${row.id}`})`.execute(trx);
  return { id: row.id, created: true };
}

/**
 * Queue one message. Throws a plain error when mail is not set up, the address is invalid or the
 * recipient/kind or global limit is reached; in those cases nothing is stored or queued.
 */
export async function queueMail(db: Kysely<Database>, request: MailRequest, opts: QueueMailOptions = {}): Promise<{ id: string; created: boolean }> {
  const env = opts.env ?? process.env;
  const resolved = await resolveMailSettings(db, env);
  if (!resolved.config) throw new MailNotConfiguredError(resolved.problem ?? MAIL_NOT_CONFIGURED);
  const recipient = await resolveRecipient(db, request);
  const globalLimit = request.kind === 'edition' ? resolved.config.editionHourlyLimit : resolved.config.globalHourlyLimit;
  try {
    return await db.transaction().execute(trx => queueMailRow(trx, request, recipient, globalLimit));
  } catch (error) {
    if (error instanceof MailRateLimitError && error.scope === 'global') {
      await recordLimitHit(db, mailCapHit(request.kind)).catch(() => {});
    }
    throw error;
  }
}

/** Queue a message inside a caller's transaction (for signup and waitlist account changes). */
export async function queueMailInTransaction(trx: Kysely<Database>, request: MailRequest, opts: QueueMailOptions = {}): Promise<{ id: string; created: boolean }> {
  const env = opts.env ?? process.env;
  const resolved = await resolveMailSettings(trx, env);
  if (!resolved.config) throw new MailNotConfiguredError(resolved.problem ?? MAIL_NOT_CONFIGURED);
  const recipient = await resolveRecipient(trx, request);
  const globalLimit = request.kind === 'edition' ? resolved.config.editionHourlyLimit : resolved.config.globalHourlyLimit;
  try {
    return await queueMailRow(trx, request, recipient, globalLimit);
  } catch (error) {
    if (error instanceof MailRateLimitError && error.scope === 'global') {
      await recordLimitHit(trx, mailCapHit(request.kind)).catch(() => {});
    }
    throw error;
  }
}

export interface MailFailureInfo { code: string; permanent: boolean; responseCode?: number; command?: string }

/** Turn an SMTP or connection error into a fixed code and whether retrying can help. */
export function mailErrorInfo(error: unknown): MailFailureInfo {
  const e = (error ?? {}) as { responseCode?: unknown; permanent?: unknown; code?: unknown; originalCode?: unknown; timeoutType?: unknown; command?: unknown };
  const responseCode = typeof e.responseCode === 'number' ? e.responseCode : undefined;
  const rawCommand = typeof e.command === 'string' ? e.command.trim().toUpperCase() : '';
  const command = rawCommand || undefined;
  const withCommand = (info: MailFailureInfo): MailFailureInfo => command ? { ...info, command } : info;
  const raw = String(e.originalCode ?? e.code ?? '').toUpperCase();
  const kind = String(e.code ?? '').toUpperCase();
  const certCodes = ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'HOSTNAME_MISMATCH', 'ERR_TLS_CERT_ALTNAME_INVALID'];
  if (raw.startsWith('ERR_TLS') || certCodes.includes(raw)) return withCommand({ code: 'smtp-tls', permanent: true });
  if (raw === 'ETLS' || kind === 'ETLS') {
    if (responseCode !== undefined) {
      return withCommand({ code: 'smtp-starttls', permanent: responseCode >= 500, responseCode });
    }
    return withCommand({ code: 'smtp-tls', permanent: true });
  }
  if (responseCode !== undefined) {
    return withCommand({ code: safeCode(`smtp-${responseCode}`, 'smtp-error'), permanent: responseCode >= 500 && responseCode < 600, responseCode });
  }
  if (raw === 'ETIMEDOUT' || typeof e.timeoutType === 'string' || raw.includes('TIMEOUT') || raw === 'EABORT') {
    return withCommand({ code: 'smtp-timeout', permanent: false });
  }
  if (raw === 'ECONNREFUSED') return withCommand({ code: 'smtp-connection-refused', permanent: false });
  if (raw === 'ENOTFOUND' || raw === 'EAI_AGAIN') return withCommand({ code: 'smtp-dns', permanent: false });
  if (raw === 'ECONNRESET' || raw === 'ECONNECTION' || raw === 'ESOCKET' || raw === 'EPIPE') return withCommand({ code: 'smtp-connection-closed', permanent: false });
  if (raw === 'EAUTH' || raw === 'ENOAUTH') return withCommand({ code: 'smtp-auth', permanent: true });
  if (e.permanent === true) return withCommand({ code: 'smtp-error', permanent: true });
  return withCommand({ code: 'smtp-error', permanent: false });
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
    case 'smtp-starttls': return 'The mail server does not offer STARTTLS.';
    case 'smtp-unknown-delivery': return 'The mail server did not confirm whether the message was accepted.';
    case 'smtp-auth': return 'The mail server refused the username or password.';
    case 'mail-not-configured': return MAIL_NOT_CONFIGURED;
    case 'mail-render-failed': return 'The message could not be built.';
    default: return 'The mail server could not be reached.';
  }
}

function createSmtpTransport(config: MailConfig, logger: Record<string, (...args: unknown[]) => void>) {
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
    logger,
    debug: false,
    transactionLog: true,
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

export function buildMailOptions(config: MailConfig, recipient: string, content: MailMessageContent, env: NodeJS.ProcessEnv = process.env, messageIdValue?: string): SendMailOptions {
  const headers: Record<string, string> = {};
  if (content.autoSubmitted !== false) headers['Auto-Submitted'] = 'auto-generated';
  Object.assign(headers, content.headers ?? {});
  return {
    envelope: { from: config.fromAddress, to: [recipient] },
    from: config.fromName ? { name: config.fromName, address: config.fromAddress } : config.fromAddress,
    to: recipient,
    ...(config.replyTo ? { replyTo: config.replyTo } : {}),
    subject: content.subject,
    text: content.text,
    html: content.html,
    messageId: `<${messageIdValue ?? randomUUID()}@${messageDomain(config, env)}>`,
    date: new Date(),
    headers,
    xMailer: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

interface SendAttempt { ok: boolean; error?: unknown; afterData: boolean }

async function attemptSend(config: MailConfig, recipient: string, content: MailMessageContent, env: NodeJS.ProcessEnv,
  messageIdValue: string, opts: { timeoutMs?: number } = {}): Promise<SendAttempt> {
  let afterData = false;
  // transactionLog gives us the server replies without printing anything; only 354 (DATA accepted) matters.
  const trackingLogger = {
    trace() {}, info() {}, warn() {}, error() {}, fatal() {}, log() {},
    debug(...args: unknown[]) {
      const message = args.length >= 2 ? args[1] : args[0];
      if (typeof message === 'string' && /^354[ -]/.test(message.trimStart())) afterData = true;
    },
  };
  const transport = createSmtpTransport(config, trackingLogger);
  const controller = new AbortController();
  let timedOut = false;
  const timer = opts.timeoutMs !== undefined
    ? setTimeout(() => { timedOut = true; controller.abort(); }, opts.timeoutMs)
    : undefined;
  try {
    const mail = buildMailOptions(config, recipient, content, env, messageIdValue);
    await transport.sendMail({ ...mail, ...(opts.timeoutMs !== undefined ? { signal: controller.signal } : {}) });
    return { ok: true, afterData };
  } catch (error) {
    if (timedOut) {
      return { ok: false, error: Object.assign(new Error('The mail server did not answer in time.'), { code: 'ETIMEDOUT' }), afterData };
    }
    return { ok: false, error, afterData };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    try { transport.close(); } catch { /* nothing to close */ }
  }
}

function delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }

async function recordSent(db: Kysely<Database>, id: string, attempt: number): Promise<void> {
  for (let i = 0; i < 3; i++) {
    try {
      await sql`update mail_send set status = 'sent', attempts = ${attempt}, error_code = null,
        sent_at = now(), updated_at = now() where id = ${id}`.execute(db);
      return;
    } catch {
      if (i < 2) await delay(50 * (i + 1));
    }
  }
  console.error('Mail: could not record a delivered message; it will not be retried.');
}

function parseMailPayload(raw: unknown): MailJobPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.kind !== 'string' || !(MAIL_KINDS as readonly string[]).includes(value.kind)) return null;
  if (typeof value.sendId !== 'string') return null;
  const payload: MailJobPayload = { kind: value.kind as MailKind, sendId: value.sendId };
  if (typeof value.userId === 'string') payload.userId = value.userId;
  if (typeof value.waitlistEntryId === 'string') payload.waitlistEntryId = value.waitlistEntryId;
  if (typeof value.editionId === 'string') payload.editionId = value.editionId;
  if (typeof value.workspaceId === 'string') payload.workspaceId = value.workspaceId;
  return payload;
}

async function markMailFailed(db: Kysely<Database>, id: string, attempts: number, code: string): Promise<void> {
  await sql`update mail_send set status = 'failed', attempts = ${attempts}, error_code = ${safeCode(code)},
    updated_at = now() where id = ${id}`.execute(db);
}

async function markMailUnknown(db: Kysely<Database>, id: string, attempts: number): Promise<void> {
  await sql`update mail_send set status = 'unknown', attempts = ${attempts}, error_code = 'smtp-unknown-delivery',
    updated_at = now() where id = ${id}`.execute(db);
}

/**
 * The `mail_send` graphile-worker task. Throws only a fixed error code for a temporary failure, so
 * graphile-worker retries with backoff; permanent failures, ambiguous deliveries and the last
 * attempt finish the job. A row that is not `queued` is never sent again.
 */
export async function runMailJob(db: Kysely<Database>, rawPayload: unknown, opts: MailJobOptions = {}): Promise<void> {
  const payload = parseMailPayload(rawPayload);
  if (!payload) return;
  const env = opts.env ?? process.env;
  const row = (await sql<MailSend>`select * from mail_send where id::text = ${payload.sendId}`.execute(db)).rows[0];
  if (!row || row.kind !== payload.kind) return;
  const attempt = opts.attempt ?? row.attempts + 1;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? MAIL_MAX_ATTEMPTS);
  if (row.status === 'sending') {
    await sql`update mail_send set status = 'unknown', attempts = greatest(attempts, ${attempt}),
      error_code = 'smtp-unknown-delivery', updated_at = now()
      where id = ${row.id} and status = 'sending'`.execute(db).catch(() => {});
    return;
  }
  if (row.status !== 'queued') return;
  let resolved;
  try { resolved = await resolveMailSettings(db, env); }
  catch {
    await sql`update mail_send set attempts = greatest(attempts, ${attempt}), error_code = 'mail-settings-error',
      updated_at = now() where id = ${row.id} and status = 'queued'`.execute(db).catch(() => {});
    if (attempt >= maxAttempts) {
      await markMailFailed(db, row.id, attempt, 'mail-settings-error').catch(() => {});
      return;
    }
    throw new Error('mail-settings-error');
  }
  if (!resolved.config) {
    await markMailFailed(db, row.id, attempt, 'mail-not-configured').catch(() => {});
    return;
  }
  let rendered: RenderedMail;
  try {
    rendered = await renderMailContent(payload.kind, {
      db, send: row, payload, publicBaseUrl: opts.publicBaseUrl ?? mailPublicBaseUrl(env), env,
      senderDomain: messageDomain(resolved.config, env),
    });
  } catch (error) {
    if (error instanceof MailRenderError) {
      await markMailFailed(db, row.id, attempt, 'mail-render-failed').catch(() => {});
      return;
    }
    await sql`update mail_send set attempts = greatest(attempts, ${attempt}), error_code = 'mail-render-error',
      updated_at = now() where id = ${row.id} and status = 'queued'`.execute(db).catch(() => {});
    if (attempt >= maxAttempts) {
      await markMailFailed(db, row.id, attempt, 'mail-render-error').catch(() => {});
      return;
    }
    throw new Error('mail-render-error');
  }
  let claimed: boolean;
  try {
    const updated = await sql<{ id: string }>`
      update mail_send set status = 'sending', attempts = ${attempt},
        token_id = coalesce(${rendered.tokenId ?? null}::uuid, token_id), updated_at = now()
      where id = ${row.id} and status = 'queued' returning id
    `.execute(db);
    claimed = updated.rows.length > 0;
  } catch {
    if (attempt >= maxAttempts) {
      await markMailFailed(db, row.id, attempt, 'mail-state-error').catch(() => {});
      return;
    }
    throw new Error('mail-state-error');
  }
  if (!claimed) return;
  const outcome = await attemptSend(resolved.config, row.recipient, rendered.content, env, row.message_id);
  if (outcome.ok) {
    await recordSent(db, row.id, attempt);
    return;
  }
  const info = mailErrorInfo(outcome.error);
  if (outcome.afterData && info.responseCode === undefined) {
    await markMailUnknown(db, row.id, attempt).catch(() => {});
    return;
  }
  if (info.permanent || attempt >= maxAttempts) {
    // Only a 5xx answer to RCPT TO is about this reader's address. Auth, MAIL FROM and DATA
    // rejections are operator problems: keep the reader's setting and record an operator-visible
    // error instead.
    const recipientRejection = info.permanent && info.command === 'RCPT TO'
      && info.responseCode !== undefined && info.responseCode >= 500 && info.responseCode < 600;
    if (row.kind === 'edition' && row.user_id && recipientRejection) {
      await disableEditionMailForFailure(db, row.user_id, info.code).catch(() => {});
    } else if (info.permanent && !recipientRejection) {
      await recordErrorSafely(db, { place: 'mail:send', code: info.code, error: outcome.error });
    }
    await markMailFailed(db, row.id, attempt, info.code).catch(() => {});
    return;
  }
  try {
    await sql`update mail_send set status = 'queued', attempts = ${attempt}, error_code = ${info.code},
      updated_at = now() where id = ${row.id} and status = 'sending'`.execute(db);
  } catch {
    throw new Error('mail-state-error');
  }
  throw new Error(info.code);
}

export interface SendTestInput { to: string; userId?: string | null; workspaceId?: string | null }
export interface SendTestOptions { env?: NodeJS.ProcessEnv; publicBaseUrl?: string; timeoutMs?: number }
export type SendTestResult = { ok: true } | { ok: false; message: string; code: string };

/** Send the Test button / `lf mail test` message now and return a plain result. */
export async function sendTestMessage(db: Kysely<Database>, input: SendTestInput, opts: SendTestOptions = {}): Promise<SendTestResult> {
  const env = opts.env ?? process.env;
  if (!validMailAddress(input.to)) return { ok: false, message: 'Enter a valid email address.', code: 'invalid-address' };
  const recipient = normalizeEmail(input.to);
  const rateKey = mailRateKey(recipient);
  let resolved;
  try { resolved = await resolveMailSettings(db, env); }
  catch { return { ok: false, message: 'Mail settings could not be read.', code: 'mail-settings-error' }; }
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
  let messageIdValue: string;
  try {
    const row = await db.transaction().execute(async trx => {
      await lockMailRate(trx, rateKey, 'test');
      await checkMailRate(trx, rateKey, 'test', resolved.config!.globalHourlyLimit);
      return (await sql<{ id: string; message_id: string }>`
        insert into mail_send(workspace_id, user_id, recipient, kind, status, attempts)
        values (${workspaceId}, ${userId}, ${recipient}, 'test', 'sending', 1)
        returning id, message_id
      `.execute(trx)).rows[0]!;
    });
    id = row.id;
    messageIdValue = row.message_id;
  } catch (error) {
    if (error instanceof MailRateLimitError) {
      if (error.scope === 'global') await recordLimitHit(db, mailCapHit('test')).catch(() => {});
      return { ok: false, message: error.message, code: 'rate-limited' };
    }
    throw error;
  }
  let content: MailMessageContent;
  try {
    content = testContent(opts.publicBaseUrl ?? mailPublicBaseUrl(env));
  } catch {
    await markMailFailed(db, id, 1, 'mail-render-failed').catch(() => {});
    return { ok: false, message: plainMailFailure('mail-render-failed'), code: 'mail-render-failed' };
  }
  const outcome = await attemptSend(resolved.config, recipient, content, env, messageIdValue, { timeoutMs: opts.timeoutMs ?? MAIL_TEST_TIMEOUT_MS });
  if (outcome.ok) {
    await recordSent(db, id, 1);
    return { ok: true };
  }
  const info = mailErrorInfo(outcome.error);
  if (outcome.afterData && info.responseCode === undefined) {
    await markMailUnknown(db, id, 1).catch(() => {});
    return { ok: false, message: plainMailFailure('smtp-unknown-delivery'), code: 'smtp-unknown-delivery' };
  }
  await markMailFailed(db, id, 1, info.code).catch(() => {});
  return { ok: false, message: plainMailFailure(info.code), code: info.code };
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

/** A sending row older than this is treated as an interrupted attempt, never sent again. */
export const MAIL_SENDING_STALE_MS = 15 * 60_000;

/** Turn interrupted `sending` rows into `unknown` without sending. Returns the number changed. */
export async function resolveStaleMailSends(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - MAIL_SENDING_STALE_MS);
  const result = await sql<{ id: string }>`
    update mail_send set status = 'unknown', error_code = 'smtp-unknown-delivery', updated_at = now()
    where status = 'sending' and updated_at < ${cutoff} returning id
  `.execute(db);
  return result.rows.length;
}

/** Delete send records older than 30 days. Returns the number removed. */
export async function purgeExpiredMailSends(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - MAIL_RETENTION_DAYS * 24 * 3600_000);
  const result = await sql<{ id: string }>`delete from mail_send where created_at < ${cutoff} returning id`.execute(db);
  return result.rows.length;
}
