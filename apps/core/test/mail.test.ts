// Outbound email (#18): SMTP settings, queueing, retries, records, rate limits and privacy.
// Invented data only. Mail goes only to the loopback fake SMTP server in fake-smtp.ts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { FakeSmtp } from './fake-smtp.ts';
import { Browser, field } from './ui-helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { normalizeEmail } from '../src/passwords.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { readConfig } from '../src/config.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { hashToken } from '../src/tokens.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { runMaintenance } from '../src/operations/maintenance.ts';
import { MailNotConfiguredError, MailRateLimitError, queueMail, runMailJob, sendTestMessage } from '../src/mail/send.ts';
import { MailSettingsError, describeMailSettings, resolveMailSettings, saveMailSettings } from '../src/mail/settings.ts';
import { PASSWORD } from './run-fixtures.ts';

let t: TestDb;
let smtp: FakeSmtp;
const savedKey = process.env.LF_SECRETS_KEY;
const SMTP_ENV_KEYS = [
  'LF_SMTP_HOST', 'LF_SMTP_PORT', 'LF_SMTP_SECURITY', 'LF_SMTP_USERNAME', 'LF_SMTP_PASSWORD',
  'LF_SMTP_FROM', 'LF_SMTP_FROM_NAME', 'LF_SMTP_REPLY_TO', 'LF_SMTP_ALLOW_SELF_SIGNED',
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
    id: string; workspace_id: string | null; user_id: string | null; recipient: string; kind: string;
    status: string; attempts: number; error_code: string | null; sent_at: Date | null; created_at: Date;
  }>`select * from mail_send where id::text = ${id}`.execute(t.systemDb)).rows[0]!;
}

async function jobForMail(id: string) {
  return (await sql<{ payload: unknown; payload_text: string; max_attempts: number }>`
    select payload, payload::text as payload_text, max_attempts from graphile_worker._private_jobs
    where key = ${`mail:${id}`}`.execute(t.systemDb)).rows[0];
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

test('temporary failures retry, permanent 5xx fails at once, and a dropped connection retries', { timeout: 45_000 }, async () => {
  await configure();
  const jobs = await startJobs(t.systemPool, t.systemDb, {}, true, undefined, { pollIntervalMs: 25 });
  try {
    // 4xx, then success: one delivered message after two attempts.
    smtp.rcptReplies = [450];
    const retried = await queueMail(t.systemDb, { kind: 'test', to: 'retry@example.test' }, { env: {} });
    await waitUntil(async () => mailRow(retried.id), row => row.status === 'sent', 12_000);
    assert.equal(smtp.messages.length, 1, 'delivered once');
    const retryRow = await mailRow(retried.id);
    assert.equal(retryRow.attempts, 2);
    assert.equal(retryRow.error_code, null);
    assert.ok(smtp.connections >= 2);

    // 5xx: failed at once, no retry.
    resetSmtp();
    smtp.rcptReplies = [550];
    const permanent = await queueMail(t.systemDb, { kind: 'test', to: 'permanent@example.test' }, { env: {} });
    await waitUntil(async () => mailRow(permanent.id), row => row.status === 'failed', 5_000);
    await new Promise(resolve => setTimeout(resolve, 800));
    const permanentRow = await mailRow(permanent.id);
    assert.equal(permanentRow.attempts, 1);
    assert.equal(permanentRow.error_code, 'smtp-550');
    assert.equal(smtp.messages.length, 0);
    assert.equal(smtp.connections, 1, 'the server was contacted only once');

    // Dropped connection: temporary, retried, then delivered.
    resetSmtp();
    smtp.rcptReplies = ['drop'];
    const dropped = await queueMail(t.systemDb, { kind: 'test', to: 'dropped@example.test' }, { env: {} });
    await waitUntil(async () => mailRow(dropped.id), row => row.status === 'sent', 12_000);
    const droppedRow = await mailRow(dropped.id);
    assert.equal(droppedRow.attempts, 2);
    assert.equal(droppedRow.error_code, null);
    assert.equal(smtp.messages.length, 1);
    assert.ok(smtp.connections >= 2);

    assert.equal((await jobForMail(retried.id)), undefined, 'finished jobs are removed from the queue');
  } finally {
    await jobs.stop();
  }
});

test('the password is stored encrypted, never shown back, and environment overrides win', async () => {
  const password = 'SYNTHETIC_SMTP_PASSWORD_MARKER_77';
  await configure({ username: 'forest', password });
  const stored = (await sql<{ value: unknown }>`select value from instance_setting where key = 'mail.smtp'`.execute(t.systemDb)).rows[0]!.value as Record<string, unknown>;
  assert.match(String(stored.password), /^v1:/);
  assert.equal(JSON.stringify(stored).includes(password), false);
  const history = JSON.stringify((await sql`select * from instance_setting_change where key like 'mail.smtp.%'`.execute(t.systemDb)).rows);
  assert.equal(history.includes(password), false);
  assert.equal((await resolveMailSettings(t.systemDb, {})).config?.password, password);

  // Blank keeps the saved password; a new one replaces it.
  await configure({ password: '' });
  assert.equal((await resolveMailSettings(t.systemDb, {})).config?.password, password);
  await configure({ password: 'another-invented-password-88' });
  assert.equal((await resolveMailSettings(t.systemDb, {})).config?.password, 'another-invented-password-88');
  await configure({ password });

  const admin = await makeAccount('Mail admin view', { admin: true });
  const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
  const browser = new Browser(app, readConfig().publicBaseUrl);
  browser.cookies.set('lf_session', admin.sessionToken);
  const page = await browser.get('/settings/instance');
  assert.match(page, /Set \(saved here\)/);
  assert.equal(page.includes(password), false, 'the saved password is never shown back');
  assert.match(page, /id="mail-password"[^>]*value=""/);

  const env = {
    LF_SMTP_HOST: 'mail.example.test', LF_SMTP_PORT: '2525', LF_SMTP_SECURITY: 'tls',
    LF_SMTP_USERNAME: 'env-user', LF_SMTP_PASSWORD: 'env-password-marker', LF_SMTP_FROM: 'override@example.test',
    LF_SMTP_FROM_NAME: 'Override', LF_SMTP_REPLY_TO: 'reply@example.test',
  };
  const resolved = await resolveMailSettings(t.systemDb, env);
  assert.deepEqual(resolved.config, {
    host: 'mail.example.test', port: 2525, security: 'tls', username: 'env-user', password: 'env-password-marker',
    fromAddress: 'override@example.test', fromName: 'Override', replyTo: 'reply@example.test', allowSelfSigned: false,
  });
  assert.equal(resolved.view.environment.length, 8);
  assert.ok(resolved.view.environment.includes('host'));
  assert.equal(resolved.view.host.source, 'environment');
  assert.equal(resolved.view.host.value, 'mail.example.test');
  try {
    Object.assign(process.env, env);
    const envPage = await browser.get('/settings/instance');
    assert.match(envPage, /Set by the environment \(LF_SMTP_HOST\)/);
    assert.match(envPage, /Set by the environment \(LF_SMTP_PASSWORD\)/);
    assert.match(envPage, /id="mail-host"[^>]*disabled|disabled[^>]*id="mail-host"/);
    assert.equal(envPage.includes('env-password-marker'), false);
    // Saving while the environment overrides fields does not overwrite the stored values.
    await saveMailSettings(t.systemDb, {
      host: 'ignored.example.test', port: '9999', security: 'none', username: 'ignored',
      password: 'ignored-password', fromAddress: 'ignored@example.test', fromName: '', replyTo: '', allowSelfSigned: false,
    }, admin.userId, env);
  } finally {
    for (const key of SMTP_ENV_KEYS) delete process.env[key];
  }
  const saved = (await resolveMailSettings(t.systemDb, {})).config;
  assert.equal(saved?.host, '127.0.0.1');
  assert.equal(saved?.port, smtp.port);
  assert.equal(saved?.security, 'none');
  assert.equal(saved?.password, password);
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

test('certificates are verified, STARTTLS works, and the explicit self-signed option works for loopback', { timeout: 20_000 }, async () => {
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

test('the one-time-link job payload holds only kind and ids, and the token is created at send time as a hash', async () => {
  const account = await makeAccount('One time link reader');
  await configure();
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
  const beforeTokens = (await sql<{ id: string }>`select id from setup_token where user_id = ${account.userId}`.execute(t.systemDb)).rows.map(row => row.id);
  const rowBefore = JSON.stringify((await sql`select * from mail_send where id = ${queued.id}`.execute(t.systemDb)).rows);
  assert.equal(rowBefore.includes('token'), false);
  assert.equal(rowBefore.includes(account.email), true, 'the record has the recipient');

  await runMailJob(t.systemDb, payload, { env: {}, publicBaseUrl: 'https://forest.example.test' });
  assert.equal(smtp.messages.length, 1);
  const mail = smtp.messages[0]!;
  const link = /https:\/\/forest\.example\.test\/setup\/[A-Za-z0-9_-]+/.exec(mail.text)?.[0];
  assert.ok(link, 'the message carries a one-time link');
  const token = link.split('/').pop()!;
  assert.equal(mail.html.includes(link), true, 'the HTML link is not rewritten');
  assert.doesNotMatch(mail.html, /<img\b/i);
  const tokenRows = (await sql<{ id: string; token_hash: string; purpose: string; used_at: Date | null }>`
    select id, token_hash, purpose, used_at from setup_token where user_id = ${account.userId} order by created_at`.execute(t.systemDb)).rows;
  assert.equal(tokenRows.length, beforeTokens.length + 1, 'the job created one token at send time');
  const created = tokenRows.find(row => !beforeTokens.includes(row.id))!;
  assert.equal(created.purpose, 'reset');
  assert.equal(created.token_hash, hashToken(token));
  assert.notEqual(created.token_hash, token);
  assert.equal(JSON.stringify(tokenRows).includes(token), false, 'only the hash is stored');
  const row = await mailRow(queued.id);
  assert.equal(row.status, 'sent');
  assert.equal(JSON.stringify(row).includes(token), false);
  assert.equal(JSON.stringify(row).includes(account.email), true);
  assert.equal((await jobForMail(queued.id))?.payload_text.includes(token), false);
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

test('Settings -> Instance edits mail, tests it, shows environment overrides and counts without addresses', async () => {
  const admin = await makeAccount('Mail settings admin', { admin: true });
  const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
  const browser = new Browser(app, readConfig().publicBaseUrl);
  browser.cookies.set('lf_session', admin.sessionToken);
  const page = await browser.get('/settings/instance');
  const csrf = field(page, 'csrf');
  const secret = 'UI_SMTP_PASSWORD_MARKER_9';
  const saved = await browser.post('/settings/instance/mail', {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: 'ui-user', password: secret,
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '',
  }, csrf);
  assert.equal(saved.status, 303);
  let current = await browser.get('/settings/instance');
  assert.match(current, /Mail settings saved/);
  assert.match(current, /Mail is <strong>set up<\/strong>/);
  assert.equal(current.includes(secret), false);
  const testPost = await browser.post('/settings/instance/mail/test', {}, csrf);
  assert.equal(testPost.status, 303);
  current = await browser.get('/settings/instance');
  assert.match(current, /Test message sent/);
  assert.equal(smtp.messages.length, 1);
  assert.match(current, /Recent mail sends/);
  assert.match(current, /<th scope="row">test<\/th><td>sent<\/td><td>1<\/td>/);
  assert.equal(current.includes(admin.email), false, 'recent sends show no addresses');
  assert.equal(current.includes(normalizeEmail(admin.email)), false);
  // Invalid saved settings give a plain field error.
  const bad = await browser.post('/settings/instance/mail', {
    host: 'smtp.example.test', port: '587', security: 'none', username: '', password: '',
    fromAddress: 'noreply@forest.example.test', fromName: '', replyTo: '',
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
    await runMailJob(t.systemDb, job!.payload, { env: {}, publicBaseUrl: baseUrl });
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
