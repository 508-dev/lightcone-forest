// Outbound email (#18): SMTP settings, queueing, retries, records, rate limits and privacy.
// Invented data only. Mail goes only to the loopback fake SMTP server in fake-smtp.ts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { Client } from 'pg';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { FakeSmtp } from './fake-smtp.ts';
import { Browser, field } from './ui-helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, createSetupToken, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { normalizeEmail } from '../src/passwords.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { readConfig } from '../src/config.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { hashToken } from '../src/tokens.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { runMaintenance } from '../src/operations/maintenance.ts';
import {
  MAIL_TEST_TIMEOUT_MS, MailNotConfiguredError, MailRateLimitError, queueMail, runMailJob, sendTestMessage,
} from '../src/mail/send.ts';
import { MailSettingsError, resolveMailSettings, saveMailSettings } from '../src/mail/settings.ts';
import { PASSWORD } from './run-fixtures.ts';

let t: TestDb;
let smtp: FakeSmtp;
const savedKey = process.env.LF_SECRETS_KEY;
const SMTP_ENV_KEYS = [
  'LF_SMTP_HOST', 'LF_SMTP_PORT', 'LF_SMTP_SECURITY', 'LF_SMTP_USERNAME', 'LF_SMTP_PASSWORD',
  'LF_SMTP_FROM', 'LF_SMTP_FROM_NAME', 'LF_SMTP_REPLY_TO', 'LF_SMTP_ALLOW_SELF_SIGNED', 'LF_MAIL_GLOBAL_HOURLY_LIMIT',
];
const savedEnv = Object.fromEntries(SMTP_ENV_KEYS.map(key => [key, process.env[key]]));

before(async () => {
  t = await setupTestDb();
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  smtp = new FakeSmtp();
  await smtp.listen();
});

after(async () => {
  if (smtp) await smtp.close();
  if (t) await teardownTestDb(t);
  if (savedKey === undefined) delete process.env.LF_SECRETS_KEY; else process.env.LF_SECRETS_KEY = savedKey;
  for (const key of SMTP_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

function resetSmtp(): void {
  smtp.messages.length = 0;
  smtp.authAttempts.length = 0;
  smtp.commands.length = 0;
  smtp.connections = 0;
  smtp.rcptReplies = [];
  smtp.dataReplies = [];
  smtp.mailReplies = [];
  smtp.bodyReplies = [];
}

beforeEach(async () => {
  resetSmtp();
  for (const key of SMTP_ENV_KEYS) delete process.env[key];
  await sql`delete from mail_send`.execute(t.systemDb);
  await sql`delete from instance_setting where key = 'mail.smtp'`.execute(t.systemDb);
  await sql`delete from instance_setting_change where key like 'mail.smtp.%'`.execute(t.systemDb);
  await sql`delete from graphile_worker._private_jobs`.execute(t.systemDb);
});

async function configure(overrides: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}): Promise<void> {
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1',
    port: String(smtp.port),
    security: 'none',
    username: '',
    password: '',
    fromAddress: 'noreply@forest.example.test',
    fromName: 'Lightcone Forest',
    replyTo: '',
    allowSelfSigned: false,
    ...overrides,
  }, null, env);
}

async function makeAccount(name: string, opts: { admin?: boolean } = {}) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const email = `${ws.slug}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const auth = createLoginAuth(t.systemDb);
  const result = await auth.finishSetup(token, PASSWORD);
  if (typeof result === 'string') throw new Error(result);
  await sql`update app_user set is_admin = ${opts.admin === true} where id = ${ws.userId}`.execute(t.systemDb);
  return { ...ws, email, session: result.session, sessionToken: result.token };
}

async function waitUntil<T>(load: () => Promise<T>, done: (value: T) => boolean, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await load();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for mail job');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function mailRow(id: string) {
  return (await sql<{
    id: string; workspace_id: string | null; user_id: string | null; token_id: string | null;
    token_nonce: string; message_id: string; recipient: string; rate_key: string; kind: string;
    status: string; attempts: number; error_code: string | null; sent_at: Date | null; created_at: Date;
  }>`select * from mail_send where id::text = ${id}`.execute(t.systemDb)).rows[0]!;
}

async function jobForMail(id: string) {
  return (await sql<{ payload: unknown; payload_text: string; max_attempts: number }>`
    select payload, payload::text as payload_text, max_attempts from graphile_worker._private_jobs
    where key = ${`mail:${id}`}`.execute(t.systemDb)).rows[0];
}

async function payloadFor(id: string): Promise<Record<string, unknown>> {
  const job = await jobForMail(id);
  assert.ok(job, 'queued mail job exists');
  return job.payload as Record<string, unknown>;
}

async function adminSql(...statements: string[]): Promise<void> {
  const client = new Client({
    host: t.config.host, port: t.config.port, user: t.config.admin.user,
    password: t.config.admin.password, database: t.config.database,
  });
  await client.connect();
  try {
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

test('a test message arrives with both parts, the right headers and no tracking', async () => {
  const password = 'invented-smtp-password-42';
  await configure({ username: 'forest-smtp', password, replyTo: 'reply@forest.example.test' });
  const result = await sendTestMessage(t.systemDb, { to: 'Reader@Example.Test' }, { env: {}, publicBaseUrl: 'https://forest.example.test' });
  assert.deepEqual(result, { ok: true });
  assert.equal(smtp.messages.length, 1);
  const mail = smtp.messages[0]!;
  assert.equal(smtp.authAttempts.at(-1)?.user, 'forest-smtp');
  assert.equal(smtp.authAttempts.at(-1)?.pass, password);
  assert.match(mail.header('Message-ID') ?? '', /^<[0-9a-f-]+@forest\.example\.test>$/);
  assert.ok(mail.header('Date'));
  assert.equal(mail.header('Auto-Submitted'), 'auto-generated');
  assert.equal(mail.header('X-Mailer'), undefined);
  assert.doesNotMatch(mail.raw, /^X-Mailer:/im);
  assert.match(mail.header('From') ?? '', /Lightcone Forest.*<noreply@forest\.example\.test>/);
  assert.equal(mail.header('Reply-To'), 'reply@forest.example.test');
  assert.equal(mail.header('To'), 'reader@example.test');
  assert.match(mail.text, /This is a test message from Lightcone Forest\./);
  assert.match(mail.text, /https:\/\/forest\.example\.test\//);
  assert.match(mail.html, /<p /);
  assert.match(mail.html, /<a href="https:\/\/forest\.example\.test\/"/);
  assert.doesNotMatch(mail.html, /<img\b/i);
  assert.doesNotMatch(mail.html, /<iframe\b|<script\b|<style\b/i);
  assert.equal((mail.html.match(/https:\/\/forest\.example\.test\//g) ?? []).length, 2, 'the link is plain and unchanged in href and text');
  const row = await mailRow((await sql<{ id: string }>`select id from mail_send limit 1`.execute(t.systemDb)).rows[0]!.id);
  assert.equal(row.recipient, 'reader@example.test');
  assert.equal(row.kind, 'test');
  assert.equal(row.status, 'sent');
  assert.equal(row.attempts, 1);
  assert.equal(row.error_code, null);
  assert.ok(row.sent_at);
  const stored = JSON.stringify((await sql`select * from mail_send`.execute(t.systemDb)).rows);
  for (const content of ['test message', 'forest.example.test', 'noreply', 'invented-smtp-password', 'Lightcone Forest']) {
    assert.equal(stored.includes(content), false, `send record stored ${content}`);
  }
});

test('hostile template values are escaped in the HTML part', async () => {
  await configure({ fromName: 'Lightcone "><script>alert(1)</script>' });
  const hostile = 'https://forest.example.test/"><script>alert(2)</script>';
  const result = await sendTestMessage(t.systemDb, { to: 'escape@example.test' }, { env: {}, publicBaseUrl: hostile });
  assert.deepEqual(result, { ok: true });
  const mail = smtp.messages[0]!;
  assert.doesNotMatch(mail.html, /<script\b/i);
  assert.match(mail.html, /&lt;script&gt;/);
  assert.match(mail.html, /&quot;&gt;&lt;script&gt;/);
  assert.doesNotMatch(mail.raw, /\r?\n<script/i);
});

test('a failed test send says what went wrong in plain words', async () => {
  await configure();
  smtp.rcptReplies.push(550);
  const result = await sendTestMessage(t.systemDb, { to: 'refused@example.test' }, { env: {} });
  assert.equal(result.ok, false);
  assert.match(result.message, /refused the message \(550\)/);
  assert.equal(result.code, 'smtp-550');
  const row = (await sql<{ status: string; attempts: number; error_code: string }>`select status, attempts, error_code from mail_send`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(row, { status: 'failed', attempts: 1, error_code: 'smtp-550' });
});

test('temporary failures retry before DATA, and a dropped connection retries', { timeout: 15_000 }, async () => {
  await configure();
  // 4xx, then success: one delivered message after two attempts.
  smtp.rcptReplies = [450];
  const retried = await queueMail(t.systemDb, { kind: 'test', to: 'retry@example.test' }, { env: {} });
  const retryPayload = await payloadFor(retried.id);
  await assert.rejects(runMailJob(t.systemDb, retryPayload, { env: {}, attempt: 1, maxAttempts: 8 }), /smtp-450/);
  let retryRow = await mailRow(retried.id);
  assert.equal(retryRow.status, 'queued');
  assert.equal(retryRow.attempts, 1);
  assert.equal(retryRow.error_code, 'smtp-450');
  assert.equal(smtp.messages.length, 0);
  await runMailJob(t.systemDb, retryPayload, { env: {}, attempt: 2, maxAttempts: 8 });
  retryRow = await mailRow(retried.id);
  assert.equal(retryRow.status, 'sent');
  assert.equal(retryRow.attempts, 2);
  assert.equal(retryRow.error_code, null);
  assert.equal(smtp.messages.length, 1);
  assert.ok(smtp.connections >= 2);

  // Dropped connection at RCPT (before DATA): temporary, retried, then delivered.
  resetSmtp();
  smtp.rcptReplies = ['drop'];
  const dropped = await queueMail(t.systemDb, { kind: 'test', to: 'dropped@example.test' }, { env: {} });
  const dropPayload = await payloadFor(dropped.id);
  await assert.rejects(runMailJob(t.systemDb, dropPayload, { env: {}, attempt: 1, maxAttempts: 8 }), /smtp-connection-closed/);
  await runMailJob(t.systemDb, dropPayload, { env: {}, attempt: 2, maxAttempts: 8 });
  const droppedRow = await mailRow(dropped.id);
  assert.equal(droppedRow.status, 'sent');
  assert.equal(droppedRow.attempts, 2);
  assert.equal(smtp.messages.length, 1);
});

test('a drop after DATA is recorded unknown and never retried', { timeout: 15_000 }, async () => {
  await configure();
  smtp.bodyReplies = ['drop'];
  const queued = await queueMail(t.systemDb, { kind: 'test', to: 'after-data@example.test' }, { env: {} });
  const payload = await payloadFor(queued.id);
  await runMailJob(t.systemDb, payload, { env: {}, attempt: 1, maxAttempts: 8 });
  const row = await mailRow(queued.id);
  assert.equal(smtp.messages.length, 1, 'the server received the body before dropping');
  assert.equal(smtp.connections, 1);
  assert.equal(row.status, 'unknown');
  assert.equal(row.attempts, 1);
  assert.equal(row.error_code, 'smtp-unknown-delivery');
  await runMailJob(t.systemDb, payload, { env: {}, attempt: 2, maxAttempts: 8 });
  assert.equal(smtp.messages.length, 1, 'a second run of an unknown row sends nothing');
  assert.equal(smtp.connections, 1);
});

test('a 5xx fails at once and its job is gone', { timeout: 20_000 }, async () => {
  await configure();
  smtp.rcptReplies = [550];
  const jobs = await startJobs(t.systemPool, t.systemDb, {}, true, undefined, { pollIntervalMs: 25 });
  try {
    const permanent = await queueMail(t.systemDb, { kind: 'test', to: 'permanent@example.test' }, { env: {} });
    await waitUntil(async () => mailRow(permanent.id), row => row.status === 'failed', 5_000);
    await waitUntil(async () => jobForMail(permanent.id), job => job === undefined, 5_000);
    const row = await mailRow(permanent.id);
    assert.equal(row.attempts, 1);
    assert.equal(row.error_code, 'smtp-550');
    assert.equal(smtp.messages.length, 0);
    assert.equal(smtp.connections, 1, 'the server was contacted only once');
    assert.equal(await jobForMail(permanent.id), undefined);
  } finally {
    await jobs.stop();
  }
});

test('a failed sent-record write does not resend or throw, and a sent row never sends again', { timeout: 20_000 }, async () => {
  await configure();
  await adminSql(
    `create sequence public.lf_test_sent_fail_seq`,
    `create function public.lf_test_fail_sent() returns trigger language plpgsql security definer as $$
       begin
         if new.status = 'sent' and nextval('public.lf_test_sent_fail_seq') <= 100 then
           raise exception 'simulated sent record failure';
         end if;
         return new;
       end $$`,
    `create trigger lf_test_fail_sent before update on lf.mail_send for each row execute function public.lf_test_fail_sent()`,
  );
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    const queued = await queueMail(t.systemDb, { kind: 'test', to: 'record-fail@example.test' }, { env: {} });
    const payload = await payloadFor(queued.id);
    await runMailJob(t.systemDb, payload, { env: {}, attempt: 1, maxAttempts: 8 });
    assert.equal(smtp.messages.length, 1, 'the message was delivered once');
    const row = await mailRow(queued.id);
    assert.equal(row.status, 'sending', 'the failed sent-record write leaves the row in sending');
    assert.ok(errors.some(line => line.includes('could not record a delivered message; it will not be retried.')));
    // A retry that finds sending never sends again; it records unknown delivery.
    await runMailJob(t.systemDb, payload, { env: {}, attempt: 2, maxAttempts: 8 });
    assert.equal(smtp.messages.length, 1);
    assert.equal(smtp.connections, 1);
    const later = await mailRow(queued.id);
    assert.equal(later.status, 'unknown');
    assert.equal(later.error_code, 'smtp-unknown-delivery');
  } finally {
    console.error = originalError;
    await adminSql(
      `drop trigger if exists lf_test_fail_sent on lf.mail_send`,
      `drop function if exists public.lf_test_fail_sent()`,
      `drop sequence if exists public.lf_test_sent_fail_seq`,
    );
  }

  // A second runMailJob on a sent row sends nothing.
  resetSmtp();
  const sent = await queueMail(t.systemDb, { kind: 'test', to: 'sent-once@example.test' }, { env: {} });
  const sentPayload = await payloadFor(sent.id);
  await runMailJob(t.systemDb, sentPayload, { env: {}, attempt: 1, maxAttempts: 8 });
  assert.equal(smtp.messages.length, 1);
  const sentRow = await mailRow(sent.id);
  assert.equal(sentRow.status, 'sent');
  await runMailJob(t.systemDb, sentPayload, { env: {}, attempt: 2, maxAttempts: 8 });
  assert.equal(smtp.messages.length, 1, 'a sent row is never sent twice');
  assert.equal((await mailRow(sent.id)).attempts, 1);
});

test('a transient render error retries, while a deterministic one fails permanently', { timeout: 20_000 }, async () => {
  const account = await makeAccount('Render retry reader');
  await configure();
  await adminSql(
    `create sequence public.lf_test_token_fail_seq`,
    `create function public.lf_test_fail_token() returns trigger language plpgsql security definer as $$
       begin
         if nextval('public.lf_test_token_fail_seq') = 1 then
           raise exception 'simulated token insert failure';
         end if;
         return new;
       end $$`,
    `create trigger lf_test_fail_token before insert on lf.setup_token for each row execute function public.lf_test_fail_token()`,
  );
  try {
    const tokenRowsBefore = (await sql<{ n: number }>`select count(*)::int as n from setup_token where user_id = ${account.userId}`.execute(t.systemDb)).rows[0]!.n;
    const queued = await queueMail(t.systemDb, { kind: 'one-time-link', userId: account.userId }, { env: {} });
    const payload = await payloadFor(queued.id);
    await assert.rejects(runMailJob(t.systemDb, payload, { env: {}, attempt: 1, maxAttempts: 8, publicBaseUrl: 'https://forest.example.test' }), /mail-render-error/);
    const pending = await mailRow(queued.id);
    assert.equal(pending.status, 'queued');
    assert.equal(pending.error_code, 'mail-render-error');
    assert.equal(smtp.messages.length, 0);
    await runMailJob(t.systemDb, payload, { env: {}, attempt: 2, maxAttempts: 8, publicBaseUrl: 'https://forest.example.test' });
    const sent = await mailRow(queued.id);
    assert.equal(sent.status, 'sent');
    assert.equal(sent.attempts, 2);
    assert.equal(smtp.messages.length, 1);
    const tokenRowsAfter = (await sql<{ n: number }>`select count(*)::int as n from setup_token where user_id = ${account.userId}`.execute(t.systemDb)).rows[0]!.n;
    assert.equal(tokenRowsAfter, tokenRowsBefore + 1, 'the retry reuses one token row');
  } finally {
    await adminSql(
      `drop trigger if exists lf_test_fail_token on lf.setup_token`,
      `drop function if exists public.lf_test_fail_token()`,
      `drop sequence if exists public.lf_test_token_fail_seq`,
    );
  }
  // Deterministic render error: a disabled account fails permanently without sending.
  await sql`update login_identity set disabled_at = now() where user_id = ${account.userId}`.execute(t.systemDb);
  resetSmtp();
  await sql`insert into mail_send(workspace_id, user_id, recipient, kind, status, attempts)
    values (null, null, 'render-fail@example.test', 'one-time-link', 'queued', 0)`.execute(t.systemDb);
  const row = (await sql<{ id: string }>`select id from mail_send where recipient = 'render-fail@example.test'`.execute(t.systemDb)).rows[0]!;
  await runMailJob(t.systemDb, { kind: 'one-time-link', sendId: row.id, userId: account.userId }, { env: {}, attempt: 1, maxAttempts: 8 });
  const failed = await mailRow(row.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error_code, 'mail-render-failed');
  assert.equal(smtp.messages.length, 0);
});

test('the password is stored encrypted, never shown back, cleared explicitly, and environment overrides win', async () => {
  const password = 'SYNTHETIC_SMTP_PASSWORD_MARKER_77';
  await configure({ username: 'forest', password });
  const stored = (await sql<{ value: unknown }>`select value from instance_setting where key = 'mail.smtp'`.execute(t.systemDb)).rows[0]!.value as Record<string, unknown>;
  assert.match(String(stored.password), /^v1:/);
  assert.equal(JSON.stringify(stored).includes(password), false);
  const history = JSON.stringify((await sql`select * from instance_setting_change where key like 'mail.smtp.%'`.execute(t.systemDb)).rows);
  assert.equal(history.includes(password), false);
  assert.equal(history.includes('"forest"'), false, 'the SMTP username is not stored in setting history');
  assert.equal((await resolveMailSettings(t.systemDb, {})).config?.password, password);

  // Blank keeps the saved password; a new one replaces it; clearPassword removes it.
  await configure({ password: '' });
  assert.equal((await resolveMailSettings(t.systemDb, {})).config?.password, password);
  await configure({ password: 'another-invented-password-88' });
  assert.equal((await resolveMailSettings(t.systemDb, {})).config?.password, 'another-invented-password-88');
  await configure({ password: '', clearPassword: true });
  assert.equal((await resolveMailSettings(t.systemDb, {})).config?.password, undefined);
  const afterClear = (await sql<{ value: unknown }>`select value from instance_setting where key = 'mail.smtp'`.execute(t.systemDb)).rows[0]!.value as Record<string, unknown>;
  assert.equal(afterClear.password, undefined);
  await configure({ password });

  const admin = await makeAccount('Mail admin view', { admin: true });
  const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
  const browser = new Browser(app, readConfig().publicBaseUrl);
  browser.cookies.set('lf_session', admin.sessionToken);
  const page = await browser.get('/settings/instance');
  assert.match(page, /Set \(saved here\)/);
  assert.match(page, /name="clearPassword"/);
  assert.equal(page.includes(password), false, 'the saved password is never shown back');
  assert.match(page, /id="mail-password"[^>]*value=""/);

  const env = {
    LF_SMTP_HOST: 'mail.example.test', LF_SMTP_PORT: '2525', LF_SMTP_SECURITY: 'tls',
    LF_SMTP_USERNAME: 'env-user', LF_SMTP_PASSWORD: 'env-password-marker', LF_SMTP_FROM: 'override@example.test',
    LF_SMTP_FROM_NAME: 'Override', LF_SMTP_REPLY_TO: 'reply@example.test', LF_MAIL_GLOBAL_HOURLY_LIMIT: '7',
  };
  const resolved = await resolveMailSettings(t.systemDb, env);
  assert.deepEqual(resolved.config, {
    host: 'mail.example.test', port: 2525, security: 'tls', username: 'env-user', password: 'env-password-marker',
    fromAddress: 'override@example.test', fromName: 'Override', replyTo: 'reply@example.test', allowSelfSigned: false,
    globalHourlyLimit: 7, editionHourlyLimit: 1000, editionMaxAgeHours: 12,
  });
  assert.equal(resolved.view.environment.length, 9);
  assert.ok(resolved.view.environment.includes('host'));
  assert.ok(resolved.view.environment.includes('globalHourlyLimit'));
  assert.equal(resolved.view.host.source, 'environment');
  assert.equal(resolved.view.host.value, 'mail.example.test');
  try {
    Object.assign(process.env, env);
    const envPage = await browser.get('/settings/instance');
    assert.match(envPage, /Set by the environment \(LF_SMTP_HOST\)/);
    assert.match(envPage, /Set by the environment \(LF_SMTP_PASSWORD\)/);
    assert.match(envPage, /Set by the environment \(LF_MAIL_GLOBAL_HOURLY_LIMIT\)/);
    assert.match(envPage, /id="mail-host"[^>]*disabled|disabled[^>]*id="mail-host"/);
    assert.equal(envPage.includes('env-password-marker'), false);
    // Saving while the environment overrides fields does not overwrite the stored values.
    await saveMailSettings(t.systemDb, {
      host: 'ignored.example.test', port: '9999', security: 'none', username: 'ignored',
      password: 'ignored-password', fromAddress: 'ignored@example.test', fromName: '', replyTo: '', allowSelfSigned: false,
      globalHourlyLimit: '999',
    }, admin.userId, env);
  } finally {
    for (const key of SMTP_ENV_KEYS) delete process.env[key];
  }
  const saved = (await resolveMailSettings(t.systemDb, {})).config;
  assert.equal(saved?.host, '127.0.0.1');
  assert.equal(saved?.port, smtp.port);
  assert.equal(saved?.security, 'none');
  assert.equal(saved?.password, password);
  assert.equal(saved?.globalHourlyLimit, 100);
});

test('"None" security is refused for a non-loopback host, and self-signed is loopback-only', async () => {
  await assert.rejects(configure({ host: 'smtp.example.test', port: '587', security: 'none' }), (error: unknown) =>
    error instanceof MailSettingsError && error.field === 'security' && /loopback/.test(error.message));
  await assert.rejects(configure({ host: 'smtp.example.test', port: '587', security: 'starttls', allowSelfSigned: true }), (error: unknown) =>
    error instanceof MailSettingsError && error.field === 'allowSelfSigned' && /loopback/.test(error.message));
  await configure({ host: 'smtp.example.test', port: '587', security: 'starttls' });
  const resolved = await resolveMailSettings(t.systemDb, { LF_SMTP_HOST: 'smtp.example.test', LF_SMTP_SECURITY: 'none' });
  assert.equal(resolved.config, null);
  assert.match(resolved.problem ?? '', /loopback/);
  await assert.rejects(queueMail(t.systemDb, { kind: 'test', to: 'reader@example.test' }, { env: { LF_SMTP_HOST: 'smtp.example.test', LF_SMTP_SECURITY: 'none' } }), /loopback/);
  await configure({ host: '127.0.0.1', port: String(smtp.port), security: 'none', allowSelfSigned: false });
  assert.ok((await resolveMailSettings(t.systemDb, {})).config);
});

test('STARTTLS cannot be downgraded; certificates are verified; self-signed works only with the explicit loopback option', { timeout: 20_000 }, async () => {
  // A plain server with security starttls must fail before AUTH and before the message.
  await configure({ host: '127.0.0.1', port: String(smtp.port), security: 'starttls', allowSelfSigned: false });
  const downgrade = await sendTestMessage(t.systemDb, { to: 'downgrade@example.test' }, { env: {} });
  assert.equal(downgrade.ok, false);
  assert.equal(downgrade.code, 'smtp-starttls');
  assert.match(downgrade.message, /does not offer STARTTLS/);
  assert.equal(smtp.authAttempts.length, 0);
  assert.equal(smtp.messages.length, 0);

  const key = readFileSync(fileURLToPath(new URL('./fixtures/mail-key.pem', import.meta.url)));
  const cert = readFileSync(fileURLToPath(new URL('./fixtures/mail-cert.pem', import.meta.url)));
  const secure = new FakeSmtp({ mode: 'starttls', tlsKey: key, tlsCert: cert });
  await secure.listen();
  try {
    await configure({ host: '127.0.0.1', port: String(secure.port), security: 'starttls', allowSelfSigned: false });
    const refused = await sendTestMessage(t.systemDb, { to: 'tls@example.test' }, { env: {} });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /certificate could not be verified/i);
    assert.equal(secure.messages.length, 0);

    await configure({ host: '127.0.0.1', port: String(secure.port), security: 'starttls', allowSelfSigned: true });
    const accepted = await sendTestMessage(t.systemDb, { to: 'tls@example.test' }, { env: {} });
    assert.deepEqual(accepted, { ok: true });
    assert.equal(secure.messages.length, 1);
    assert.equal(secure.messages[0]!.encrypted, true);
  } finally {
    await secure.close();
  }

  const implicit = new FakeSmtp({ mode: 'implicit', tlsKey: key, tlsCert: cert });
  await implicit.listen();
  try {
    await configure({ host: '127.0.0.1', port: String(implicit.port), security: 'tls', allowSelfSigned: true });
    const accepted = await sendTestMessage(t.systemDb, { to: 'tls@example.test' }, { env: {} });
    assert.deepEqual(accepted, { ok: true });
    assert.equal(implicit.messages.length, 1);
    assert.equal(implicit.messages[0]!.encrypted, true);
  } finally {
    await implicit.close();
  }
});

test('strict address validation rejects smuggled or malformed addresses', async () => {
  await configure();
  for (const bad of [
    'x,victim@y.example', 'y<victim@y.example', '"victim"@y.example', 'victim@y.example>',
    'victim@@y.example', 'a@b', '.a@y.example', 'a..b@y.example', 'a.@y.example',
    'a b@y.example', 'a@y..example', 'a@-y.example', 'a@y-.example', 'a@y.example.',
    'a@bücher.example', 'a@y.example\n',
  ]) {
    await assert.rejects(queueMail(t.systemDb, { kind: 'test', to: bad }, { env: {} }), /Enter a valid email address/, bad);
    const direct = await sendTestMessage(t.systemDb, { to: bad }, { env: {} });
    assert.equal(direct.ok, false, bad);
    assert.equal(direct.code, 'invalid-address', bad);
  }
  const good = await queueMail(t.systemDb, { kind: 'test', to: '  good.address+tag@example.test  ' }, { env: {} });
  assert.ok(good.id);
  const row = await mailRow(good.id);
  assert.equal(row.recipient, 'good.address+tag@example.test');
  assert.equal(row.rate_key, 'good.address@example.test');
  assert.equal((await sql`select 1 from mail_send`.execute(t.systemDb)).rows.length, 1);
  assert.equal(smtp.messages.length, 0);
  assert.equal((await sql`select 1 from graphile_worker._private_jobs`.execute(t.systemDb)).rows.length, 1);
});

test('the rate limit refuses the sixth message of one kind to one address in an hour', async () => {
  await configure();
  for (let i = 0; i < 5; i++) {
    const queued = await queueMail(t.systemDb, { kind: 'test', to: 'limit@example.test' }, { env: {} });
    assert.ok(queued.id);
  }
  await assert.rejects(queueMail(t.systemDb, { kind: 'test', to: 'limit@example.test' }, { env: {} }), (error: unknown) =>
    error instanceof MailRateLimitError && /Too many messages/.test(error.message));
  const direct = await sendTestMessage(t.systemDb, { to: 'limit@example.test' }, { env: {} });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'rate-limited');
  assert.match(direct.message, /Too many messages/);
  const count = (await sql<{ n: number }>`select count(*)::int as n from mail_send where recipient = 'limit@example.test'`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(count, 5, 'refused sends are not queued or recorded');
  const other = await queueMail(t.systemDb, { kind: 'test', to: 'limit-other@example.test' }, { env: {} });
  assert.ok(other.id);
});

test('rate-limit keys ignore case and padding, collapse +tags, and keep dots', async () => {
  await configure();
  for (let i = 0; i < 5; i++) {
    const address = i === 0 ? '  LIMIT@Example.Test  ' : 'limit@example.test';
    await queueMail(t.systemDb, { kind: 'test', to: address }, { env: {} });
  }
  await assert.rejects(queueMail(t.systemDb, { kind: 'test', to: 'Limit@example.test' }, { env: {} }), /Too many messages/);

  for (let i = 0; i < 5; i++) {
    const queued = await queueMail(t.systemDb, { kind: 'test', to: `plus+${i}@example.test` }, { env: {} });
    assert.ok(queued.id);
  }
  await assert.rejects(queueMail(t.systemDb, { kind: 'test', to: 'plus+other@example.test' }, { env: {} }), /Too many messages/);
  const plusRows = (await sql<{ recipient: string; rate_key: string }>`
    select recipient, rate_key from mail_send where recipient like 'plus+%' order by recipient`.execute(t.systemDb)).rows;
  assert.equal(plusRows.length, 5);
  assert.ok(plusRows.every(row => row.rate_key === 'plus@example.test'), 'stored addresses stay real; the key strips +tag');
  assert.ok(plusRows.some(row => row.recipient === 'plus+3@example.test'));

  for (let i = 0; i < 5; i++) {
    await queueMail(t.systemDb, { kind: 'test', to: 'race@example.test' }, { env: {} });
  }
  await assert.rejects(queueMail(t.systemDb, { kind: 'test', to: 'race@example.test' }, { env: {} }), /Too many messages/);
  const dotted = await queueMail(t.systemDb, { kind: 'test', to: 'r.ace@example.test' }, { env: {} });
  assert.ok(dotted.id, 'dots are kept in the key');
});

test('the global hourly cap per kind is configurable, enforced and race-safe', async () => {
  await configure({ globalHourlyLimit: '2' });
  await queueMail(t.systemDb, { kind: 'test', to: 'one@example.test' }, { env: {} });
  await queueMail(t.systemDb, { kind: 'test', to: 'two@example.test' }, { env: {} });
  await assert.rejects(queueMail(t.systemDb, { kind: 'test', to: 'three@example.test' }, { env: {} }), (error: unknown) =>
    error instanceof MailRateLimitError && /Too many messages/.test(error.message));
  assert.equal((await sql`select 1 from mail_send`.execute(t.systemDb)).rows.length, 2);

  await sql`delete from mail_send`.execute(t.systemDb);
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) =>
    queueMail(t.systemDb, { kind: 'test', to: `global-${i}@example.test` }, { env: {} })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
  assert.equal(results.filter(result => result.status === 'rejected').length, 8);
  assert.equal((await sql`select 1 from mail_send`.execute(t.systemDb)).rows.length, 2);

  await sql`delete from mail_send`.execute(t.systemDb);
  const env = { LF_MAIL_GLOBAL_HOURLY_LIMIT: '1' };
  assert.equal((await resolveMailSettings(t.systemDb, env)).config?.globalHourlyLimit, 1);
  await queueMail(t.systemDb, { kind: 'test', to: 'one@example.test' }, { env });
  await assert.rejects(queueMail(t.systemDb, { kind: 'test', to: 'two@example.test' }, { env }), /Too many messages/);
  const badEnv = await resolveMailSettings(t.systemDb, { LF_MAIL_GLOBAL_HOURLY_LIMIT: 'not-a-number' });
  assert.equal(badEnv.config, null);
  assert.match(badEnv.problem ?? '', /LF_MAIL_GLOBAL_HOURLY_LIMIT must be a whole number/);
  await assert.rejects(configure({ globalHourlyLimit: '0' }), (error: unknown) =>
    error instanceof MailSettingsError && error.field === 'globalHourlyLimit');
});

test('parallel sends to one address are serialized to exactly five', async () => {
  await configure();
  const results = await Promise.allSettled(Array.from({ length: 10 }, () =>
    queueMail(t.systemDb, { kind: 'test', to: 'parallel@example.test' }, { env: {} })));
  const fulfilled = results.filter(result => result.status === 'fulfilled');
  const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  assert.equal(fulfilled.length, 5);
  assert.equal(rejected.length, 5);
  assert.ok(rejected.every(result => result.reason instanceof MailRateLimitError));
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from mail_send where recipient = 'parallel@example.test'`.execute(t.systemDb)).rows[0]!.n, 5);
});

test('the Test button path is capped at 15 s and returns a plain timeout message', { timeout: 10_000 }, async () => {
  assert.equal(MAIL_TEST_TIMEOUT_MS, 15_000);
  const hanging = new FakeSmtp({ hangGreeting: true });
  await hanging.listen();
  try {
    await configure({ host: '127.0.0.1', port: String(hanging.port), security: 'none' });
    const result = await sendTestMessage(t.systemDb, { to: 'slow@example.test' }, { env: {}, timeoutMs: 200 });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'smtp-timeout');
    assert.match(result.message, /did not answer in time/);
    const row = (await sql<{ status: string; error_code: string }>`select status, error_code from mail_send`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual(row, { status: 'failed', error_code: 'smtp-timeout' });
  } finally {
    await hanging.close();
  }
});

test('the one-time-link job payload holds only kind and ids, tokens are created once per row and revoke nothing else', async () => {
  const account = await makeAccount('One time link reader');
  await configure();
  // A live, unused token from another flow must keep working after the mail send.
  const live = await createSetupToken(t.systemDb, account.userId, 'setup', { revokeOthers: false });
  const auth = createLoginAuth(t.systemDb);
  assert.equal((await auth.setupInfo(live.token))?.email, account.email, 'the other token works before the send');
  const beforeTokens = (await sql<{ id: string; used_at: Date | null }>`
    select id, used_at from setup_token where user_id = ${account.userId} order by created_at`.execute(t.systemDb)).rows;
  assert.ok(beforeTokens.some(row => row.id === live.id && row.used_at === null), 'there is a live unused token before sending');
  const queued = await queueMail(t.systemDb, { kind: 'one-time-link', userId: account.userId }, { env: {} });
  const job = await jobForMail(queued.id);
  assert.ok(job);
  const payload = job.payload as Record<string, unknown>;
  assert.deepEqual(Object.keys(payload).sort(), ['kind', 'sendId', 'userId']);
  assert.equal(payload.kind, 'one-time-link');
  assert.equal(payload.sendId, queued.id);
  assert.equal(payload.userId, account.userId);
  for (const forbidden of [account.email, 'setup', 'token', 'password', 'This is a test', 'forest.example.test']) {
    assert.equal(job.payload_text.includes(forbidden), false, `job payload held ${forbidden}`);
  }
  const rowBefore = JSON.stringify((await sql`select * from mail_send where id = ${queued.id}`.execute(t.systemDb)).rows);
  assert.equal(rowBefore.includes('/setup/'), false);
  assert.equal(rowBefore.includes(hashToken('anything')), false);
  assert.equal(rowBefore.includes(account.email), true, 'the record has the recipient');

  // First attempt fails before DATA; the retry reuses the same token row and link.
  const tokenEnv = { LF_LINK_SECRET: 'synthetic-link-secret-for-mail-tests' };
  smtp.rcptReplies = [450];
  await assert.rejects(runMailJob(t.systemDb, payload, { env: tokenEnv, attempt: 1, maxAttempts: 8, publicBaseUrl: 'https://forest.example.test' }), /smtp-450/);
  const pending = await mailRow(queued.id);
  assert.equal(pending.status, 'queued');
  assert.ok(pending.token_id, 'the token row id is stored on the send row');
  const tokenRowsAfterFirst = (await sql<{ id: string; token_hash: string; purpose: string; used_at: Date | null }>`
    select id, token_hash, purpose, used_at from setup_token where user_id = ${account.userId} order by created_at`.execute(t.systemDb)).rows;
  assert.equal(tokenRowsAfterFirst.length, beforeTokens.length + 1, 'no extra token on the failed attempt');
  await runMailJob(t.systemDb, payload, { env: tokenEnv, attempt: 2, maxAttempts: 8, publicBaseUrl: 'https://forest.example.test' });
  assert.equal(smtp.messages.length, 1);
  const mail = smtp.messages[0]!;
  const link = /https:\/\/forest\.example\.test\/setup\/[A-Za-z0-9_-]+/.exec(mail.text)?.[0];
  assert.ok(link, 'the message carries a one-time link');
  const token = link.split('/').pop()!;
  assert.equal(mail.html.includes(link), true, 'the HTML link is not rewritten');
  assert.doesNotMatch(mail.html, /<img\b/i);
  const tokenRows = (await sql<{ id: string; token_hash: string; purpose: string; used_at: Date | null }>`
    select id, token_hash, purpose, used_at from setup_token where user_id = ${account.userId} order by created_at`.execute(t.systemDb)).rows;
  assert.equal(tokenRows.length, beforeTokens.length + 1, 'the retry reused the token row');
  const created = tokenRows.find(row => !beforeTokens.some(before => before.id === row.id))!;
  assert.equal(created.id, pending.token_id);
  assert.equal(created.purpose, 'reset');
  assert.equal(created.token_hash, hashToken(token));
  assert.notEqual(created.token_hash, token);
  assert.equal(JSON.stringify(tokenRows).includes(token), false, 'only the hash is stored');
  assert.equal(JSON.stringify(tokenRows).includes(account.email), false);
  // Existing unused tokens (such as an invitation link) were not revoked and still work.
  for (const before of beforeTokens) {
    const current = tokenRows.find(row => row.id === before.id)!;
    assert.equal(current.used_at?.getTime() ?? null, before.used_at?.getTime() ?? null);
  }
  assert.equal((await auth.setupInfo(live.token))?.email, account.email, 'the other live token still works after the send');
  const row = await mailRow(queued.id);
  assert.equal(row.status, 'sent');
  assert.equal(row.attempts, 2);
  assert.equal(JSON.stringify(row).includes(token), false);
  assert.equal(JSON.stringify(row).includes(account.email), true);
  assert.equal((await jobForMail(queued.id))?.payload_text.includes(token), false);

  // The token is keyed by the row's private nonce and a derived subkey, not anything in the headers.
  const messageId = mail.header('Message-ID')!;
  const messageIdLocal = /^<([^@]+)@/.exec(messageId)![1]!;
  assert.equal(messageIdLocal, row.message_id);
  assert.notEqual(messageIdLocal, queued.id);
  assert.notEqual(messageIdLocal, row.token_nonce);
  const headerBlock = mail.raw.split(/\r?\n\r?\n/)[0]!;
  assert.equal(headerBlock.includes(token), false);
  assert.equal(headerBlock.includes(row.token_nonce), false);
  assert.equal(headerBlock.includes(queued.id), false);
  const secret = tokenEnv.LF_LINK_SECRET;
  const subkey = createHmac('sha256', secret).update('lf-mail-token-v1').digest();
  const expected = createHmac('sha256', subkey).update(row.token_nonce).digest('base64url');
  assert.equal(token, expected, 'the token uses the env secret subkey and the private nonce');
  for (const candidate of [
    createHmac('sha256', secret).update(`mail-one-time-link:${messageIdLocal}`).digest('base64url'),
    createHmac('sha256', secret).update(messageIdLocal).digest('base64url'),
    createHmac('sha256', subkey).update(messageIdLocal).digest('base64url'),
    createHmac('sha256', secret).update(`mail-one-time-link:${queued.id}`).digest('base64url'),
    createHmac('sha256', secret).update(queued.id).digest('base64url'),
  ]) {
    assert.notEqual(token, candidate, 'the token must not be derivable from sent headers or the row id');
  }
});

test('the Message-ID is stable across a retry of one send row and reveals no row id', async () => {
  await configure();
  smtp.bodyReplies = [451];
  const queued = await queueMail(t.systemDb, { kind: 'test', to: 'message-id@example.test' }, { env: {} });
  const payload = await payloadFor(queued.id);
  await assert.rejects(runMailJob(t.systemDb, payload, { env: {}, attempt: 1, maxAttempts: 8, publicBaseUrl: 'https://forest.example.test' }), /smtp-451/);
  assert.equal(smtp.messages.length, 1);
  const row = await mailRow(queued.id);
  assert.equal(row.status, 'queued');
  assert.notEqual(row.message_id, row.id);
  assert.notEqual(row.message_id, row.token_nonce);
  await runMailJob(t.systemDb, payload, { env: {}, attempt: 2, maxAttempts: 8, publicBaseUrl: 'https://forest.example.test' });
  assert.equal(smtp.messages.length, 2);
  const first = smtp.messages[0]!.header('Message-ID');
  const second = smtp.messages[1]!.header('Message-ID');
  assert.equal(first, second, 'both attempts use the same Message-ID');
  assert.equal(first, `<${row.message_id}@forest.example.test>`);
  assert.equal((await mailRow(queued.id)).status, 'sent');
});

test('a queued row whose settings cannot be read retries, and the last attempt fails instead of stranding', { timeout: 20_000 }, async () => {
  await configure();
  const queued = await queueMail(t.systemDb, { kind: 'test', to: 'settings-retry@example.test' }, { env: {} });
  const payload = await payloadFor(queued.id);
  await adminSql(`revoke select, insert, update, delete on lf.instance_setting from lf_system`);
  try {
    await assert.rejects(runMailJob(t.systemDb, payload, { env: {}, attempt: 1, maxAttempts: 8, publicBaseUrl: 'https://forest.example.test' }), /mail-settings-error/);
    const row = await mailRow(queued.id);
    assert.equal(row.status, 'queued');
    assert.equal(row.error_code, 'mail-settings-error');
    assert.equal(row.attempts, 1);
  } finally {
    await adminSql(`grant select, insert, update, delete on lf.instance_setting to lf_system`);
  }
  await runMailJob(t.systemDb, payload, { env: {}, attempt: 2, maxAttempts: 8, publicBaseUrl: 'https://forest.example.test' });
  assert.equal((await mailRow(queued.id)).status, 'sent');
  assert.equal(smtp.messages.length, 1);

  // On the last attempt the row becomes failed rather than staying queued forever.
  const last = await queueMail(t.systemDb, { kind: 'test', to: 'settings-last@example.test' }, { env: {} });
  const lastPayload = await payloadFor(last.id);
  await adminSql(`revoke select, insert, update, delete on lf.instance_setting from lf_system`);
  try {
    await runMailJob(t.systemDb, lastPayload, { env: {}, attempt: 8, maxAttempts: 8, publicBaseUrl: 'https://forest.example.test' });
  } finally {
    await adminSql(`grant select, insert, update, delete on lf.instance_setting to lf_system`);
  }
  const lastRow = await mailRow(last.id);
  assert.equal(lastRow.status, 'failed');
  assert.equal(lastRow.error_code, 'mail-settings-error');
});

test('maintenance turns interrupted sending rows older than 15 minutes into unknown without sending', async () => {
  await configure();
  const now = new Date();
  const stale = (await sql<{ id: string }>`insert into mail_send(recipient, kind, status, attempts, updated_at)
    values ('stale@example.test', 'test', 'sending', 1, ${new Date(now.getTime() - 16 * 60_000)}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const recent = (await sql<{ id: string }>`insert into mail_send(recipient, kind, status, attempts, updated_at)
    values ('recent@example.test', 'test', 'sending', 1, ${new Date(now.getTime() - 5 * 60_000)}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const result = await runMaintenance(t.systemDb, now);
  assert.ok(result.mailResolved >= 1);
  const staleRow = await mailRow(stale);
  assert.equal(staleRow.status, 'unknown');
  assert.equal(staleRow.error_code, 'smtp-unknown-delivery');
  assert.equal((await mailRow(recent)).status, 'sending');
  assert.equal(smtp.messages.length, 0, 'no message is sent while resolving stale rows');
  assert.equal(smtp.connections, 0);
});

test('one-time-link mail is skipped for a disabled account', async () => {
  const account = await makeAccount('Disabled link reader');
  await sql`update login_identity set disabled_at = now() where user_id = ${account.userId}`.execute(t.systemDb);
  await configure();
  await assert.rejects(queueMail(t.systemDb, { kind: 'one-time-link', userId: account.userId }, { env: {} }), /not active/);
  assert.equal((await sql`select 1 from mail_send`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from graphile_worker._private_jobs`.execute(t.systemDb)).rows.length, 0);
});

test('send records hold no content, account deletion clears that account\'s records, and the 30-day purge works', async () => {
  const removed = await makeAccount('Mail records removed');
  const kept = await makeAccount('Mail records kept');
  await configure();
  const sent = await sendTestMessage(t.systemDb, { to: removed.email }, { env: {}, publicBaseUrl: 'https://forest.example.test' });
  assert.deepEqual(sent, { ok: true });
  const keptSent = await sendTestMessage(t.systemDb, { to: kept.email }, { env: {}, publicBaseUrl: 'https://forest.example.test' });
  assert.deepEqual(keptSent, { ok: true });
  // A record with no user link but the same recipient address is still that account's personal data.
  await sql`insert into mail_send(recipient, kind, status, attempts)
    values (${normalizeEmail(removed.email)}, 'test', 'failed', 1)`.execute(t.systemDb);
  const removedBefore = (await sql<{ n: number }>`select count(*)::int as n from mail_send where recipient = ${normalizeEmail(removed.email)}`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(removedBefore, 2);
  assert.equal((await sql`select 1 from mail_send where recipient = ${normalizeEmail(kept.email)}`.execute(t.systemDb)).rows.length, 1);

  const outcome = await deleteAccount(t.systemDb, removed.userId);
  assert.equal(outcome.ok, true);
  assert.equal((await sql`select 1 from mail_send where recipient = ${normalizeEmail(removed.email)}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from mail_send where user_id = ${removed.userId}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from mail_send where recipient = ${normalizeEmail(kept.email)}`.execute(t.systemDb)).rows.length, 1, 'other accounts keep their records');

  const now = new Date();
  const old = (await sql<{ id: string }>`insert into mail_send(recipient, kind, status, attempts, created_at)
    values ('old@example.test', 'test', 'sent', 1, ${new Date(now.getTime() - 31 * 86_400_000)}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const result = await runMaintenance(t.systemDb, now);
  assert.ok(result.mailPurged >= 1);
  assert.equal((await sql`select 1 from mail_send where id = ${old}`.execute(t.systemDb)).rows.length, 0, 'rows older than 30 days are purged');
  assert.ok((await sql`select 1 from mail_send where recipient = ${normalizeEmail(kept.email)}`.execute(t.systemDb)).rows.length === 1, 'recent rows stay');
});

test('with mail not configured nothing is queued and the plain message appears', async () => {
  await assert.rejects(queueMail(t.systemDb, { kind: 'test', to: 'reader@example.test' }, { env: {} }), (error: unknown) =>
    error instanceof MailNotConfiguredError && /not set up/i.test(error.message));
  assert.equal((await sql`select 1 from mail_send`.execute(t.systemDb)).rows.length, 0);
  const mailJobs = (await sql<{ n: number }>`select count(*)::int as n from graphile_worker._private_jobs j
    join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'mail_send'`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(mailJobs, 0);
  const result = await sendTestMessage(t.systemDb, { to: 'reader@example.test' }, { env: {} });
  assert.equal(result.ok, false);
  assert.match(result.message, /Mail is not set up/);
  assert.equal((await sql`select 1 from mail_send`.execute(t.systemDb)).rows.length, 0);

  const admin = await makeAccount('Unconfigured mail admin', { admin: true });
  const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
  const browser = new Browser(app, readConfig().publicBaseUrl);
  browser.cookies.set('lf_session', admin.sessionToken);
  const page = await browser.get('/settings/instance');
  assert.match(page, /Mail is <strong>not set up<\/strong>/);
  const csrf = field(page, 'csrf');
  const posted = await browser.post('/settings/instance/mail/test', {}, csrf);
  assert.equal(posted.status, 303);
  const after = await browser.get('/settings/instance');
  assert.match(after, /Test message not sent: Mail is not set up/);
});

test('Settings -> Instance edits mail, tests it, clears the password, shows overrides and counts without addresses', async () => {
  const admin = await makeAccount('Mail settings admin', { admin: true });
  const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
  const browser = new Browser(app, readConfig().publicBaseUrl);
  browser.cookies.set('lf_session', admin.sessionToken);
  const page = await browser.get('/settings/instance');
  const csrf = field(page, 'csrf');
  const secret = 'UI_SMTP_PASSWORD_MARKER_9';
  const usernameMarker = 'UI_USERNAME_MARKER_9';
  const saved = await browser.post('/settings/instance/mail', {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: usernameMarker, password: secret,
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '', globalHourlyLimit: '100',
  }, csrf);
  assert.equal(saved.status, 303);
  let current = await browser.get('/settings/instance');
  assert.match(current, /Mail settings saved/);
  assert.match(current, /Mail is <strong>set up<\/strong>/);
  assert.equal(current.includes(secret), false);
  assert.match(current, /mail\.smtp\.username/); assert.match(current, /mail\.smtp\.username<\/span>[\s\S]*?changed/);
  assert.doesNotMatch(current, new RegExp(`mail\\.smtp\\.username[^<]*${usernameMarker}`));
  const usernameHistory = JSON.stringify((await sql`select old_value, new_value from instance_setting_change
    where key = 'mail.smtp.username'`.execute(t.systemDb)).rows);
  assert.equal(usernameHistory.includes(usernameMarker), false, 'history stores only changed, not the username');
  const testPost = await browser.post('/settings/instance/mail/test', {}, csrf);
  assert.equal(testPost.status, 303);
  current = await browser.get('/settings/instance');
  assert.match(current, /Test message sent/);
  assert.equal(smtp.messages.length, 1);
  assert.match(current, /Recent mail sends/);
  assert.match(current, /server did not confirm whether the message arrived/);
  assert.match(current, /<th scope="row">test<\/th><td data-label="Status">sent<\/td><td class="num" data-label="Count">1<\/td>/);
  assert.equal(current.includes(admin.email), false, 'recent sends show no addresses');
  assert.equal(current.includes(normalizeEmail(admin.email)), false);
  // Remove the saved password from the form.
  const cleared = await browser.post('/settings/instance/mail', {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: usernameMarker, password: '',
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '', clearPassword: '1', globalHourlyLimit: '100',
  }, csrf);
  assert.equal(cleared.status, 303);
  current = await browser.get('/settings/instance');
  assert.match(current, /Password: Not set\./);
  assert.equal((await resolveMailSettings(t.systemDb, {})).config?.password, undefined);
  // Invalid saved settings give a plain field error.
  const bad = await browser.post('/settings/instance/mail', {
    host: 'smtp.example.test', port: '587', security: 'none', username: '', password: '',
    fromAddress: 'noreply@forest.example.test', fromName: '', replyTo: '', globalHourlyLimit: '100',
  }, csrf);
  assert.equal(bad.status, 303);
  current = await browser.get('/settings/instance');
  assert.match(current, /security is allowed only for a loopback host/);

  // Non-admins are refused.
  const reader = await makeAccount('Mail settings reader');
  const readerBrowser = new Browser(app, readConfig().publicBaseUrl);
  readerBrowser.cookies.set('lf_session', reader.sessionToken);
  assert.equal((await readerBrowser.request('/settings/instance')).status, 403);
  assert.equal((await readerBrowser.post('/settings/instance/mail', { host: '127.0.0.1' }, csrf)).status, 403);
  assert.equal((await readerBrowser.post('/settings/instance/mail/test', {}, csrf)).status, 403);
});

test('mail settings and sends write no markers to any log', async () => {
  const marker = 'LFMARK_SMTP';
  const email = `${marker}_EMAIL@example.test`;
  const password = `${marker}_PASSWORD_12345`;
  const baseUrl = `https://${marker}_URL.example.test`;
  await configure({ host: '127.0.0.1', port: String(smtp.port), security: 'none', username: `${marker}_USER`, password, fromAddress: `${marker}_FROM@example.test` });
  const account = await makeAccount(`${marker}_WORKSPACE`);
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const name of ['log', 'warn', 'error', 'info'] as const) {
    console[name] = (...args: unknown[]) => { lines.push(args.map(value => value instanceof Error ? `${value.stack ?? ''} ${inspect(value, { depth: 6 })}` : inspect(value, { depth: 6 })).join(' ')); };
  }
  let token = '';
  try {
    await configure({ host: '127.0.0.1', port: String(smtp.port), security: 'none', username: `${marker}_USER`, password, fromAddress: `${marker}_FROM@example.test` });
    const result = await sendTestMessage(t.systemDb, { to: email }, { env: {}, publicBaseUrl: baseUrl });
    assert.deepEqual(result, { ok: true });
    const queued = await queueMail(t.systemDb, { kind: 'one-time-link', userId: account.userId }, { env: {} });
    const job = await jobForMail(queued.id);
    await runMailJob(t.systemDb, job!.payload, { env: {}, attempt: 1, maxAttempts: 8, publicBaseUrl: baseUrl });
    token = /\/setup\/([A-Za-z0-9_-]+)/.exec(smtp.messages.at(-1)!.text)![1]!;
    smtp.rcptReplies.push(550);
    const failed = await sendTestMessage(t.systemDb, { to: email }, { env: {}, publicBaseUrl: baseUrl });
    assert.equal(failed.ok, false);
  } finally {
    Object.assign(console, original);
  }
  assert.ok(smtp.messages.length >= 2);
  const markers = [`${marker}_EMAIL`, `${marker}_PASSWORD`, `${marker}_URL`, `${marker}_USER`, `${marker}_FROM`, token,
    'This is a test message', 'one-time link', account.userId];
  for (const line of lines) {
    for (const value of markers) assert.equal(line.includes(value), false, `log leaked ${value}: ${line}`);
  }
});
