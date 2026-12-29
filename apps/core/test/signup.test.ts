// Self-serve signup, email verification, password reset and the waitlist (#19).
// Invented data only; mail goes only to the loopback fake SMTP server.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sql } from 'kysely';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { createLoginAuth, inviteUser, resetLink } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { FakeSmtp } from './fake-smtp.ts';
import { Browser, field } from './ui-helpers.ts';
import { saveMailSettings } from '../src/mail/settings.ts';
import { queueMail, runMailJob, MailRateLimitError } from '../src/mail/send.ts';
import { hashToken } from '../src/tokens.ts';
import { saveFeatures, features } from '../src/instance/features.ts';
import { saveSignupGlobalLimit, VERIFICATION_RESEND_COOLDOWN_MS } from '../src/signup/settings.ts';
import { saveLegalSettings } from '../src/legal/settings.ts';
import {
  purgeUnverifiedAccounts, requestPasswordReset, resendVerificationEmail,
  signUpAccount, SignupLimitError, RESET_RESPONSE,
} from '../src/signup/accounts.ts';
import {
  finishWaitlistConfirm, inviteWaitlist, inviteWaitlistAddress, joinWaitlist, listWaitlist, purgeWaitlist,
  removeWaitlistByOperator, WaitlistInputError, waitlistAddressMessage,
} from '../src/signup/waitlist.ts';
import { waitlistRemovalToken } from '../src/signup/tokens.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import { EmailNotVerifiedError } from '../src/signup/verification.ts';
import { tick } from '../src/schedule.ts';
import { runMaintenance } from '../src/operations/maintenance.ts';
import { assertCsrf } from './run-fixtures.ts';
import { enqueueSignupRequest, runSignupRequestJob } from '../src/signup/requests.ts';
import { AddressLimiter, addressKey, trustedProxyWarning } from '../src/server/ui/protection.ts';
import { instanceHasAdmin, InstanceNotSetUpError } from '../src/signup/settings.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { workspaceEmailVerified } from '../src/signup/verification.ts';
import { issueFirstRunToken } from '../src/first-run.ts';
import { limitHits24h } from '../src/console/queries.ts';

const PASSWORD = 'a synthetic signup password';
const NEW_PASSWORD = 'a synthetic new password 42';
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
let t: TestDb;
let smtp: FakeSmtp;
let seq = 0;
const EMAIL_ENV = [
  'LF_SIGNUP_GLOBAL_HOURLY_LIMIT', 'LF_SIGNUP_ADDRESS_HOURLY_LIMIT', 'LF_WAITLIST_ADDRESS_HOURLY_LIMIT',
  'LF_RESET_ADDRESS_HOURLY_LIMIT', 'LF_SIGNUP',
] as const;
const savedEnv = Object.fromEntries(EMAIL_ENV.map(key => [key, process.env[key]]));

before(async () => {
  t = await setupTestDb();
  smtp = new FakeSmtp();
  await smtp.listen();
});

after(async () => {
  if (smtp) await smtp.close();
  if (t) await teardownTestDb(t);
  for (const key of EMAIL_ENV) {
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

async function configureMail(): Promise<void> {
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: '', password: '',
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '', allowSelfSigned: false,
    globalHourlyLimit: '100',
  }, null, {});
}

async function clearMail(): Promise<void> {
  resetSmtp();
  await sql`delete from mail_send`.execute(t.systemDb);
  await sql`delete from graphile_worker._private_jobs`.execute(t.systemDb);
}

beforeEach(async () => {
  resetSmtp();
  await sql`delete from mail_send`.execute(t.systemDb);
  await sql`delete from graphile_worker._private_jobs`.execute(t.systemDb);
  await sql`delete from waitlist_entry`.execute(t.systemDb);
  await sql`delete from setup_token`.execute(t.systemDb);
  await sql`delete from edition_schedule`.execute(t.systemDb);
  await sql`delete from instance_setting where key in ('feature.signup', 'signup.global_hourly_limit')`.execute(t.systemDb);
  await sql`delete from instance_setting_change where key = 'signup.global_hourly_limit'`.execute(t.systemDb);
  await sql`update login_identity set created_at = created_at - interval '2 days' where self_registered`.execute(t.systemDb);
  for (const key of EMAIL_ENV) delete process.env[key];
  await configureMail();
  const hasAdmin = (await sql<{ ok: boolean }>`select exists (select 1 from app_user where is_admin) as ok`.execute(t.systemDb)).rows[0]!.ok;
  if (!hasAdmin) {
    const ws = await createWorkspaceUser(t.systemDb, `Base admin ${++seq}`, 'reader');
    const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, `base-admin-${seq}@example.test`));
    const session = await createLoginAuth(t.systemDb).finishSetup(token, PASSWORD);
    if (typeof session === 'string') throw new Error(session);
    await sql`update app_user set is_admin = true where id = ${ws.userId}`.execute(t.systemDb);
  }
});

function app() {
  const config = readConfig();
  return createApp({ config: { ...config, db: t.config }, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
}

async function setSignup(mode: 'closed' | 'waitlist' | 'open'): Promise<void> {
  await sql`insert into instance_setting(key, value) values ('feature.signup', ${JSON.stringify(mode)}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(t.systemDb);
}

async function makeAccount(name: string, opts: { email?: string; admin?: boolean } = {}) {
  const unique = `${name} ${++seq}`;
  const ws = await createWorkspaceUser(t.systemDb, unique, 'reader');
  const email = opts.email ?? `user-${seq}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const auth = createLoginAuth(t.systemDb);
  const result = await auth.finishSetup(token, PASSWORD);
  if (typeof result === 'string') throw new Error(result);
  if (opts.admin) await sql`update app_user set is_admin = true where id = ${ws.userId}`.execute(t.systemDb);
  return { ...ws, email, auth, session: result.session, sessionToken: result.token };
}

function newBrowser(application: ReturnType<typeof app>, address?: string): Browser {
  const browser = new Browser(application, readConfig().publicBaseUrl);
  if (address) browser.address = address;
  return browser;
}

async function drainRequests(): Promise<void> {
  for (;;) {
    const jobs = (await sql<{ payload: unknown }>`
      delete from graphile_worker._private_jobs where key like 'signup-request:%' returning payload
    `.execute(t.systemDb)).rows;
    if (!jobs.length) return;
    for (const job of jobs) await runSignupRequestJob(t.systemDb, job.payload);
  }
}

async function drainMailJobs(): Promise<void> {
  const jobs = (await sql<{ payload: unknown }>`
    select payload from graphile_worker._private_jobs where key like 'mail:%' order by id
  `.execute(t.systemDb)).rows;
  for (const job of jobs) await runMailJob(t.systemDb, job.payload, { attempt: 1, maxAttempts: 8 });
}

async function drainMail(): Promise<void> {
  await drainRequests();
  await drainMailJobs();
}

function mailTo(email: string) {
  const normalized = email.trim().toLowerCase();
  return smtp.messages.filter(message => message.rcptTo.map(value => value.toLowerCase()).includes(normalized));
}

async function signupUi(application: ReturnType<typeof app>, opts: {
  email: string; password?: string; address?: string; invite?: string; accept?: boolean; landing?: string;
}) {
  const browser = newBrowser(application, opts.address ?? '203.0.113.5');
  const path = opts.invite ? `/signup?invite=${encodeURIComponent(opts.invite)}` : '/signup';
  const page = await browser.get(path);
  const csrf = field(page, 'csrf');
  const values: Record<string, string> = { email: opts.email, password: opts.password ?? PASSWORD };
  if (opts.invite) values.invite = opts.invite;
  if (opts.accept !== false) values.accept = '1';
  const response = await browser.post('/signup', values, csrf);
  return { response, browser, page, csrf };
}

function tokenFrom(text: string, prefix: string): string {
  const match = new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([A-Za-z0-9_-]+)`).exec(text);
  assert.ok(match, `expected a link starting with ${prefix}`);
  return match[1]!;
}

async function verifyViaUi(application: ReturnType<typeof app>, token: string, address = '203.0.113.6') {
  const browser = newBrowser(application, address);
  const page = await browser.get(`/verify/${token}`);
  const csrf = field(page, 'csrf');
  return { browser, page, response: await browser.post(`/verify/${token}`, {}, csrf) };
}

async function signInViaUi(application: ReturnType<typeof app>, email: string, password = PASSWORD, address = '203.0.113.7') {
  const browser = newBrowser(application, address);
  const page = await browser.get('/login');
  const csrf = field(page, 'csrf');
  const response = await browser.post('/login', { email, password, next: '/today' }, csrf);
  return { browser, response };
}

async function insertWaitlist(email: string, opts: { confirmed?: boolean; createdAt?: string; confirmedAt?: string } = {}) {
  const nonce = randomUUID();
  const removalToken = waitlistRemovalToken(nonce, process.env);
  const row = (await sql<{ id: string }>`
    insert into waitlist_entry(id, email, removal_nonce, removal_token_hash, confirmed_at, created_at, updated_at)
    values (${randomUUID()}, ${email.toLowerCase()}, ${nonce}, ${hashToken(removalToken)},
      ${opts.confirmed ? (opts.confirmedAt ?? new Date().toISOString()) : null}::timestamptz,
      ${opts.createdAt ?? new Date().toISOString()}::timestamptz, now())
    returning id
  `.execute(t.systemDb)).rows[0]!;
  return { id: row.id, nonce, removalToken };
}

test('the full path: sign up, verify, sign in, reset the password and revoke old sessions', { timeout: 60000 }, async () => {
  await setSignup('open');
  const application = app();
  const email = 'full-path@example.test';
  const browser = newBrowser(application, '203.0.113.10');
  const landing = await browser.get('/signup');
  assert.match(landing, /name="email"/);
  assert.match(landing, /name="password"/);
  assert.doesNotMatch(landing, /name="name"|phone|date of birth/i);
  assert.match(landing, /<meta name="robots" content="noindex, nofollow">/);
  const landingResponse = await browser.request('/signup');
  assert.equal(landingResponse.headers.get('x-robots-tag'), 'noindex, nofollow');
  const csrf = field(landing, 'csrf');
  const signup = await browser.post('/signup', { email, password: PASSWORD }, csrf);
  assert.equal(signup.status, 303);
  assert.equal(signup.headers.get('location'), '/signup');
  const identity = (await sql<{ user_id: string; email_verified_at: Date | null; self_registered: boolean }>`
    select l.user_id, l.email_verified_at, l.self_registered from login_identity l where l.normalized_email = ${email}
  `.execute(t.systemDb)).rows[0]!;
  assert.ok(identity);
  assert.equal(identity.email_verified_at, null);
  assert.equal(identity.self_registered, true);
  const workspace = (await sql<{ id: string; plan: string }>`
    select w.id, w.plan from app_user u join workspace w on w.id = u.workspace_id where u.id = ${identity.user_id}
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(workspace.plan, 'default');
  const membership = (await sql<{ role: string }>`select role from membership where user_id = ${identity.user_id} and workspace_id = ${workspace.id}`.execute(t.systemDb)).rows[0]!;
  assert.equal(membership.role, 'owner');

  await drainMail();
  const verifyMail = mailTo(email)[0]!;
  assert.ok(verifyMail);
  assert.match(verifyMail.header('Subject') ?? '', /verify/i);
  assert.doesNotMatch(verifyMail.html, /<img\b/i);
  const verifyToken = tokenFrom(verifyMail.text, '/verify/');
  const tokenRow = (await sql<{ token_hash: string; purpose: string; expires_at: Date; used_at: Date | null }>`
    select token_hash, purpose, expires_at, used_at from setup_token where user_id = ${identity.user_id} and purpose = 'verify'
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(tokenRow.token_hash, hashToken(verifyToken));
  assert.notEqual(tokenRow.token_hash, verifyToken);
  assert.equal(tokenRow.purpose, 'verify');
  const hours = (tokenRow.expires_at.getTime() - Date.now()) / 3600_000;
  assert.ok(hours > 23.5 && hours <= 24.1, 'verification link lasts 24 hours');
  const storedMail = JSON.stringify((await sql`select * from mail_send`.execute(t.systemDb)).rows);
  assert.equal(storedMail.includes(verifyToken), false, 'the raw token is never stored');
  const jobText = JSON.stringify((await sql`select payload::text as payload_text from graphile_worker._private_jobs`.execute(t.systemDb)).rows);
  assert.equal(jobText.includes(verifyToken), false, 'the token never enters a job payload');
  assert.equal(jobText.includes(email), false, 'the job payload holds only kind and ids');

  const verified = await verifyViaUi(application, verifyToken);
  assert.equal(verified.page.includes('Verify your email address'), true);
  assert.equal(verified.response.status, 200);
  assert.match(await verified.response.text(), /Email verified/);
  const afterVerify = (await sql<{ email_verified_at: Date | null }>`select email_verified_at from login_identity where user_id = ${identity.user_id}`.execute(t.systemDb)).rows[0]!;
  assert.ok(afterVerify.email_verified_at);
  const reusePage = await newBrowser(application).get(`/verify/${verifyToken}`);
  assert.match(reusePage, /invalid, expired, or used/);
  const reuseResponse = await newBrowser(application).request(`/verify/${verifyToken}`);
  assert.equal(reuseResponse.status, 400);

  const signedIn = await signInViaUi(application, email);
  assert.equal(signedIn.response.status, 303);
  const oldToken = signedIn.browser.cookies.get('lf_session');
  assert.ok(oldToken);
  assert.equal((await signedIn.browser.request('/today')).status, 200);

  // Password reset, for a self-hosted-style account too, once mail is set up.
  const forgotBrowser = newBrowser(application, '203.0.113.11');
  const forgot = await forgotBrowser.get('/forgot-password');
  const forgotCsrf = field(forgot, 'csrf');
  await clearMail();
  const forgotPost = await forgotBrowser.post('/forgot-password', { email }, forgotCsrf);
  assert.equal(forgotPost.status, 303);
  assert.equal(forgotPost.headers.get('location'), '/forgot-password');
  const sentReset = await forgotBrowser.get('/forgot-password');
  assert.match(sentReset, /If that address has an account/);
  assert.match(sentReset, /sent a link/);
  await drainMail();
  const resetMail = mailTo(email)[0]!;
  assert.ok(resetMail);
  const resetToken = tokenFrom(resetMail.text, '/reset/');
  const resetRow = (await sql<{ purpose: string; expires_at: Date; token_hash: string }>`
    select purpose, expires_at, token_hash from setup_token where user_id = ${identity.user_id} and purpose = 'password_reset'
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(resetRow.token_hash, hashToken(resetToken));
  assert.equal(resetRow.purpose, 'password_reset');
  const resetHours = (resetRow.expires_at.getTime() - Date.now()) / 3600_000;
  assert.ok(resetHours > 0.9 && resetHours <= 1.05, 'reset link lasts 1 hour');

  const resetBrowser = newBrowser(application, '203.0.113.12');
  const resetPage = await resetBrowser.get(`/reset/${resetToken}`);
  assert.match(resetPage, /Reset your password/);
  const resetCsrf = field(resetPage, 'csrf');
  const resetPost = await resetBrowser.post(`/reset/${resetToken}`, { password: NEW_PASSWORD }, resetCsrf);
  assert.equal(resetPost.status, 303);
  assert.equal(resetPost.headers.get('location'), '/today');
  assert.ok(resetBrowser.cookies.get('lf_session'), 'submitting the new password signs the reader in');
  assert.equal((await resetBrowser.request('/today')).status, 200);
  const auth = createLoginAuth(t.systemDb);
  assert.equal(await auth.resolve(oldToken), null, 'every old session is revoked');
  assert.equal((await signedIn.browser.request('/today')).status, 303, 'the old browser session is signed out');
  const newLogin = await auth.login(email, NEW_PASSWORD);
  assert.ok(newLogin, 'the new password signs in');
  assert.equal(await auth.login(email, PASSWORD), null, 'the old password no longer works');
  const resetReuse = await newBrowser(application).request(`/reset/${resetToken}`);
  assert.equal(resetReuse.status, 400);
  assert.match(await resetReuse.text(), /invalid, expired, or used/);
});

test('no enumeration: signup, reset and resend answer identically for known and unknown addresses', { timeout: 60000 }, async () => {
  await setSignup('open');
  const known = await makeAccount('Known reader');
  const application = app();
  const unknown = `unknown-${++seq}@example.test`;
  await clearMail();

  const knownSignup = await signupUi(application, { email: known.email, address: '203.0.113.21' });
  const unknownSignup = await signupUi(application, { email: unknown, address: '203.0.113.22' });
  assert.equal(knownSignup.response.status, 303);
  assert.equal(unknownSignup.response.status, 303);
  assert.equal(knownSignup.response.headers.get('location'), unknownSignup.response.headers.get('location'));
  assert.equal(await knownSignup.response.text(), await unknownSignup.response.text());
  const existingCount = (await sql<{ n: number }>`select count(*)::int as n from login_identity where normalized_email = ${known.email}`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(existingCount, 1, 'signup for a known address creates no second account');
  assert.ok(await known.auth.login(known.email, PASSWORD), 'the existing password still works');
  await drainMail();
  const knownMail = mailTo(known.email)[0]!;
  const unknownMail = mailTo(unknown)[0]!;
  assert.ok(knownMail && unknownMail);
  assert.match(knownMail.text, /already have an account/);
  assert.match(knownMail.text, /Sign in or reset your password/i);
  assert.match(unknownMail.text, /Verify your email address/);
  assert.equal((await sql`select 1 from login_identity where normalized_email = ${unknown}`.execute(t.systemDb)).rows.length, 1, 'the unknown address becomes an unverified account');

  // Password reset for a known and an unknown address.
  await clearMail();
  const knownResetBrowser = newBrowser(application, '203.0.113.23');
  const knownResetCsrf = field(await knownResetBrowser.get('/forgot-password'), 'csrf');
  const knownReset = await knownResetBrowser.post('/forgot-password', { email: known.email }, knownResetCsrf);
  const resetUnknownEmail = `reset-missing-${++seq}@example.test`;
  const unknownResetBrowser = newBrowser(application, '203.0.113.24');
  const unknownResetCsrf = field(await unknownResetBrowser.get('/forgot-password'), 'csrf');
  const unknownReset = await unknownResetBrowser.post('/forgot-password', { email: resetUnknownEmail }, unknownResetCsrf);
  assert.equal(knownReset.status, 303);
  assert.equal(unknownReset.status, 303);
  assert.equal(knownReset.headers.get('location'), unknownReset.headers.get('location'));
  assert.equal(await knownReset.text(), await unknownReset.text());
  await drainMail();
  assert.equal(mailTo(known.email).length, 1, 'the known address gets a reset link');
  assert.match(mailTo(known.email)[0]!.text, /reset the password/i);
  assert.equal(mailTo(resetUnknownEmail).length, 0, 'the unknown address gets nothing');

  // Resend verification: a known unverified address gets a link, an unknown one gets nothing, same response.
  await clearMail();
  const unverified = `resend-${++seq}@example.test`;
  await signUpAccount(t.systemDb, { email: unverified, password: PASSWORD, env: {} });
  await clearMail();
  const resendBrowser = newBrowser(application, '203.0.113.25');
  const resendCsrf = field(await resendBrowser.get('/verify/resend'), 'csrf');
  const resendKnown = await resendBrowser.post('/verify/resend', { email: unverified }, resendCsrf);
  const resendOtherBrowser = newBrowser(application, '203.0.113.26');
  const resendOtherCsrf = field(await resendOtherBrowser.get('/verify/resend'), 'csrf');
  const missing = `missing-${++seq}@example.test`;
  const resendUnknown = await resendOtherBrowser.post('/verify/resend', { email: missing }, resendOtherCsrf);
  assert.equal(resendKnown.status, 303);
  assert.equal(resendUnknown.status, 303);
  assert.equal(resendKnown.headers.get('location'), resendUnknown.headers.get('location'));
  await drainMail();
  assert.equal(mailTo(unverified).length, 1);
  assert.match(mailTo(unverified)[0]!.text, /Verify your email address/);
  assert.equal(mailTo(missing).length, 0);
});

test('unverified accounts build no edition by schedule or by hand, and verifying lifts the gate', { timeout: 60000 }, async () => {
  await setSignup('open');
  const application = app();
  const email = `gate-${++seq}@example.test`;
  await signUpAccount(t.systemDb, { email, password: PASSWORD, env: {} });
  const identity = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${email}`.execute(t.systemDb)).rows[0]!;
  const workspaceId = (await sql<{ workspace_id: string }>`select workspace_id from app_user where id = ${identity.user_id}`.execute(t.systemDb)).rows[0]!.workspace_id;
  const source = (await sql<{ id: string }>`
    insert into source(kind, platform, key, scope, config)
    values ('rss', 'rss', ${`signup-gate-${seq}`}, 'shared', '{"url":"https://gate.example.test/feed","title":"Gate feed"}'::jsonb)
    returning id
  `.execute(t.systemDb)).rows[0]!;
  await sql`insert into subscription(workspace_id, source_id) values (${workspaceId}, ${source.id})`.execute(t.systemDb);
  await sql`insert into item(source_id, source_platform, source_item_id, type, title, url, published_at)
    values (${source.id}, 'rss', ${`gate-${seq}`}, 'article', 'A gate story', 'https://gate.example.test/story', '2026-12-09T12:00:00Z')`.execute(t.systemDb);
  await sql`insert into edition_schedule(workspace_id, enabled, local_time, last_day) values (${workspaceId}, true, '06:00', '2026-12-09')`.execute(t.systemDb);
  const now = new Date('2026-12-10T07:00:00Z');
  const buildOpts = {
    waitMs: 0, linkSecret: readConfig().linkSecret, publicBaseUrl: readConfig().publicBaseUrl,
    enrichConfig: readEnrichConfig({}),
  };

  const firstTick = await tick(t.systemDb, now);
  assert.equal(firstTick.find(o => o.workspaceId === workspaceId)?.outcome, 'unverified');
  assert.equal((await sql`select 1 from pipeline_run where workspace_id = ${workspaceId}`.execute(t.systemDb)).rows.length, 0);
  await assert.rejects(requestRun(t.systemDb, workspaceId, identity.user_id, '2026-12-09', ['build']), EmailNotVerifiedError);
  await assert.rejects(requestRun(t.systemDb, workspaceId, identity.user_id, '2026-12-09', ['enrich']), EmailNotVerifiedError);
  await assert.rejects(requestRun(t.systemDb, workspaceId, identity.user_id, '2026-12-09', ['feeds']), EmailNotVerifiedError);
  assert.equal(await buildEditionForWorkspace(t.systemDb, workspaceId, '2026-12-09', buildOpts), null);

  await drainMail();
  const token = tokenFrom(mailTo(email)[0]!.text, '/verify/');
  const verified = await verifyViaUi(application, token);
  assert.equal(verified.response.status, 200);
  const built = await buildEditionForWorkspace(t.systemDb, workspaceId, '2026-12-09', buildOpts);
  assert.ok(built?.editionId, 'verifying lifts the build gate');
  const run = await requestRun(t.systemDb, workspaceId, identity.user_id, '2026-12-09', ['build']);
  assert.ok(run.id, 'manual builds work after verification');
  await sql`update pipeline_run set status = 'cancelled' where id = ${run.id}`.execute(t.systemDb);
  const secondTick = await tick(t.systemDb, now);
  assert.equal(secondTick.find(o => o.workspaceId === workspaceId)?.outcome, 'queued');
});

test('tokens are single-use, expire, store only hashes, and give plain messages when unusable', { timeout: 60000 }, async () => {
  await setSignup('open');
  const application = app();
  const email = `tokens-${++seq}@example.test`;
  await signUpAccount(t.systemDb, { email, password: PASSWORD, env: {} });
  const identity = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${email}`.execute(t.systemDb)).rows[0]!;
  await drainMail();
  const token = tokenFrom(mailTo(email)[0]!.text, '/verify/');
  // Expired verification link gives a plain message.
  await sql`update setup_token set expires_at = now() - interval '1 second' where user_id = ${identity.user_id} and purpose = 'verify'`.execute(t.systemDb);
  const expired = await newBrowser(application).request(`/verify/${token}`);
  assert.equal(expired.status, 400);
  assert.match(await expired.text(), /invalid, expired, or used/);
  // A new mail creates a new token, and using it works once.
  await clearMail();
  assert.equal(await resendVerificationEmail(t.systemDb, identity.user_id, { now: new Date(Date.now() + 2 * 60_000) }), 'sent');
  await drainMail();
  const fresh = tokenFrom(mailTo(email)[0]!.text, '/verify/');
  assert.notEqual(fresh, token);
  const first = await verifyViaUi(application, fresh);
  assert.equal(first.response.status, 200);
  const second = await verifyViaUi(application, fresh);
  assert.equal(second.page.includes('invalid, expired, or used'), true);
  const secondPost = await first.browser.post(`/verify/${fresh}`, {}, field(first.page, 'csrf'));
  assert.equal(secondPost.status, 400);
  assert.match(await secondPost.text(), /invalid, expired, or used/);

  // Expired password reset link likewise.
  const account = await makeAccount('Expired reset reader');
  const resetQueued = await queueMail(t.systemDb, { kind: 'password-reset', userId: account.userId }, { env: {} });
  assert.ok(resetQueued.id);
  await drainMail();
  assert.equal(mailTo(account.email).length, 1);
  const resetToken = tokenFrom(mailTo(account.email)[0]!.text, '/reset/');
  const resetRow = (await sql<{ token_hash: string; purpose: string }>`
    select token_hash, purpose from setup_token where user_id = ${account.userId} and purpose = 'password_reset'
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(resetRow.token_hash, hashToken(resetToken));
  const jobText = JSON.stringify((await sql`select payload::text as payload_text from graphile_worker._private_jobs`.execute(t.systemDb)).rows);
  assert.equal(jobText.includes(resetToken), false);
  await sql`update setup_token set expires_at = now() - interval '1 second' where user_id = ${account.userId} and purpose = 'password_reset'`.execute(t.systemDb);
  const expiredReset = await newBrowser(application).request(`/reset/${resetToken}`);
  assert.equal(expiredReset.status, 400);
  assert.match(await expiredReset.text(), /invalid, expired, or used/);
});

test('waitlist: double opt-in, invitation while waitlist mode, deletion after use, and no enumeration', { timeout: 60000 }, async () => {
  await setSignup('waitlist');
  const application = app();
  const email = `waiting-${++seq}@example.test`;
  const browser = newBrowser(application, '203.0.113.31');
  const page = await browser.get('/waitlist');
  assert.match(page, /name="email"/);
  assert.doesNotMatch(page, /name="password"/);
  const csrf = field(page, 'csrf');
  const join = await browser.post('/waitlist', { email }, csrf);
  assert.equal(join.status, 303);
  assert.equal(join.headers.get('location'), '/waitlist');
  await drainRequests();
  const entry = (await sql<{ id: string; confirmed_at: Date | null }>`select id, confirmed_at from waitlist_entry where email = ${email}`.execute(t.systemDb)).rows[0]!;
  assert.ok(entry);
  assert.equal(entry.confirmed_at, null);
  const mailRow = (await sql<{ id: string; kind: string; recipient: string }>`select id, kind, recipient from mail_send where recipient = ${email}`.execute(t.systemDb)).rows[0]!;
  assert.equal(mailRow.kind, 'waitlist-confirm');
  const jobText = JSON.stringify((await sql`select payload::text as payload_text from graphile_worker._private_jobs`.execute(t.systemDb)).rows);
  await drainMail();
  const confirmMail = mailTo(email)[0]!;
  assert.ok(confirmMail);
  const confirmToken = tokenFrom(confirmMail.text, '/waitlist/confirm/');
  assert.match(confirmMail.text, /\/waitlist\/remove\/[A-Za-z0-9_-]+/);
  assert.equal(jobText.includes(confirmToken), false, 'the waitlist token never enters a job payload');
  const confirmRow = (await sql<{ token_hash: string; purpose: string; expires_at: Date }>`
    select token_hash, purpose, expires_at from setup_token where waitlist_entry_id = ${entry.id} and purpose = 'waitlist_confirm'
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(confirmRow.token_hash, hashToken(confirmToken));
  const days = (confirmRow.expires_at.getTime() - Date.now()) / 86_400_000;
  assert.ok(days > 6.9 && days <= 7.05);

  const confirmBrowser = newBrowser(application, '203.0.113.32');
  const confirmPage = await confirmBrowser.get(`/waitlist/confirm/${confirmToken}`);
  const confirmCsrf = field(confirmPage, 'csrf');
  const confirmPost = await confirmBrowser.post(`/waitlist/confirm/${confirmToken}`, {}, confirmCsrf);
  assert.equal(confirmPost.status, 200);
  assert.match(await confirmPost.text(), /Waitlist confirmed/);
  const confirmed = (await sql<{ confirmed_at: Date | null }>`select confirmed_at from waitlist_entry where id = ${entry.id}`.execute(t.systemDb)).rows[0]!;
  assert.ok(confirmed.confirmed_at);
  assert.equal((await newBrowser(application).request(`/waitlist/confirm/${confirmToken}`)).status, 400, 'confirmation token is single use');

  // Confirmed entry joining again answers the same and sends no extra mail.
  await clearMail();
  const again = await newBrowser(application, '203.0.113.33');
  const againCsrf = field(await again.get('/waitlist'), 'csrf');
  const againPost = await again.post('/waitlist', { email }, againCsrf);
  assert.equal(againPost.status, 303);
  assert.equal(againPost.headers.get('location'), join.headers.get('location'));
  await drainRequests();
  assert.equal((await sql`select 1 from mail_send where recipient = ${email}`.execute(t.systemDb)).rows.length, 0);

  // Admin invites from the console.
  const admin = await makeAccount('Waitlist admin', { admin: true });
  const adminBrowser = newBrowser(application);
  adminBrowser.cookies.set('lf_session', admin.sessionToken);
  const waitlistPage = await adminBrowser.get('/admin/waitlist');
  assert.match(waitlistPage, new RegExp(email.replace(/[.]/g, '\\.')));
  assert.match(waitlistPage, /Confirmed/);
  const adminCsrf = field(waitlistPage, 'csrf');
  const invitePost = await adminBrowser.post('/admin/waitlist/invite', { mode: 'oldest', oldest: '1' }, adminCsrf);
  assert.equal(invitePost.status, 303);
  assert.match(await adminBrowser.get('/admin/waitlist'), /Invited 1 waitlist entry/);
  const action = (await sql<{ action: string; source: string; actor_user_id: string | null; detail: Record<string, unknown> }>`
    select action, source, actor_user_id, detail from admin_action where action = 'waitlist_invite' order by created_at desc limit 1
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(action.source, 'console');
  assert.equal(action.actor_user_id, admin.userId);
  assert.equal(action.detail.invited, 1);
  assert.equal(JSON.stringify(action.detail).includes(email), false, 'the action log holds no waitlist email');
  await drainMail();
  const inviteMail = mailTo(email)[0]!;
  assert.ok(inviteMail);
  assert.match(inviteMail.text, /\/waitlist\/remove\/[A-Za-z0-9_-]+/);
  const inviteToken = tokenFrom(inviteMail.text, '/signup?invite=');
  const inviteRow = (await sql<{ purpose: string; expires_at: Date }>`
    select purpose, expires_at from setup_token where waitlist_entry_id = ${entry.id} and purpose = 'waitlist_invite'
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(inviteRow.purpose, 'waitlist_invite');
  const inviteDays = (inviteRow.expires_at.getTime() - Date.now()) / 86_400_000;
  assert.ok(inviteDays > 6.9 && inviteDays <= 7.05, 'invitation lasts 7 days');

  // Invitation signup works while signup is set to waitlist.
  const inviteBrowser = newBrowser(application, '203.0.113.34');
  const invitePage = await inviteBrowser.get(`/signup?invite=${inviteToken}`);
  assert.match(invitePage, /name="password"/);
  assert.match(invitePage, new RegExp(email.replace(/[.]/g, '\\.')));
  const inviteCsrf = field(invitePage, 'csrf');
  const inviteSignup = await inviteBrowser.post('/signup', { email, password: PASSWORD, invite: inviteToken }, inviteCsrf);
  assert.equal(inviteSignup.status, 303);
  const created = (await sql<{ user_id: string; email_verified_at: Date | null }>`
    select user_id, email_verified_at from login_identity where normalized_email = ${email}
  `.execute(t.systemDb)).rows[0]!;
  assert.ok(created);
  assert.ok(created.email_verified_at, 'a used invitation marks the address verified');
  assert.equal((await sql`select 1 from waitlist_entry where email = ${email}`.execute(t.systemDb)).rows.length, 0, 'the entry is deleted after the invitation is used');
  assert.equal((await newBrowser(application).request(`/signup?invite=${inviteToken}`)).status, 400, 'the invitation works once');
  resetSmtp();
  await drainRequests();
  await drainMailJobs();
  assert.equal(mailTo(email).length, 0, 'no redundant verification mail is sent');
});

test('waitlist cleanup, removal links, operator removal, CLI and console actions', { timeout: 60000 }, async () => {
  await setSignup('waitlist');
  const application = app();
  const now = new Date('2026-12-23T12:00:00Z');

  // Unconfirmed entries are purged after 7 days; confirmed entries after 12 months.
  const staleUnconfirmed = `stale-unconfirmed-${++seq}@example.test`;
  const staleConfirmed = `stale-confirmed-${++seq}@example.test`;
  const freshConfirmed = `fresh-confirmed-${++seq}@example.test`;
  await insertWaitlist(staleUnconfirmed, { createdAt: '2026-12-10T12:00:00Z' });
  await insertWaitlist(staleConfirmed, { confirmed: true, confirmedAt: '2025-11-01T12:00:00Z', createdAt: '2025-11-01T12:00:00Z' });
  const fresh = await insertWaitlist(freshConfirmed, { confirmed: true });
  const maintenance = await runMaintenance(t.systemDb, now);
  assert.ok(maintenance.waitlistPurged >= 2);
  const remaining = (await sql<{ email: string }>`select email from waitlist_entry order by email`.execute(t.systemDb)).rows.map(row => row.email);
  assert.equal(remaining.includes(staleUnconfirmed), false);
  assert.equal(remaining.includes(staleConfirmed), false);
  assert.equal(remaining.includes(freshConfirmed), true);

  // Removal by the link in a waitlist mail.
  await clearMail();
  await joinWaitlist(t.systemDb, `link-remove-${++seq}@example.test`, { env: {} });
  const removeEmail = (await sql<{ email: string }>`select email from waitlist_entry where confirmed_at is null order by created_at desc limit 1`.execute(t.systemDb)).rows[0]!.email;
  await drainMail();
  const confirmMail = mailTo(removeEmail)[0]!;
  const removalToken = tokenFrom(confirmMail.text, '/waitlist/remove/');
  const removeBrowser = newBrowser(application, '203.0.113.41');
  const removePage = await removeBrowser.get(`/waitlist/remove/${removalToken}`);
  assert.match(removePage, /<h1 class="page-title">Remove this address from the waitlist\?<\/h1>/);
  assert.match(removePage, new RegExp(`<dt>Email</dt><dd>${removeEmail}</dd>`));
  const removeCsrf = field(removePage, 'csrf');
  resetSmtp();
  const removed = await removeBrowser.post(`/waitlist/remove/${removalToken}`, {}, removeCsrf);
  assert.equal(removed.status, 200);
  assert.match(await removed.text(), /removed from the waitlist/);
  assert.equal((await sql`select 1 from waitlist_entry where email = ${removeEmail}`.execute(t.systemDb)).rows.length, 0);
  await drainMail();
  const confirmation = mailTo(removeEmail)[0]!;
  assert.ok(confirmation, 'a removal confirmation mail is sent');
  assert.match(confirmation.header('Subject') ?? '', /removed/i);
  assert.equal((await newBrowser(application).request(`/waitlist/remove/${removalToken}`)).status, 400);

  // Operator removal through the console logs the action.
  const admin = await makeAccount('Waitlist remover', { admin: true });
  const adminBrowser = newBrowser(application);
  adminBrowser.cookies.set('lf_session', admin.sessionToken);
  const consoleCsrf = field(await adminBrowser.get('/admin/waitlist'), 'csrf');
  const consoleRemove = await adminBrowser.post('/admin/waitlist/remove', { id: fresh.id }, consoleCsrf);
  assert.equal(consoleRemove.status, 303);
  assert.equal((await sql`select 1 from waitlist_entry where id = ${fresh.id}`.execute(t.systemDb)).rows.length, 0);
  const action = (await sql<{ action: string; source: string }>`
    select action, source from admin_action where action = 'waitlist_remove' order by created_at desc limit 1
  `.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(action, { action: 'waitlist_remove', source: 'console' });

  // CLI: list, invite oldest and remove, logging cli actions.
  const cliEmails = [`cli-one-${++seq}@example.test`, `cli-two-${++seq}@example.test`];
  for (const email of cliEmails) await insertWaitlist(email, { confirmed: true });
  const runCli = async (...args: string[]) => {
    const result = await promisify(execFile)(process.execPath, [CLI, ...args], {
      env: { ...process.env, LF_DB_NAME: t.name, LF_PUBLIC_BASE_URL: readConfig().publicBaseUrl },
    });
    return JSON.parse(result.stdout.trim()) as unknown;
  };
  const listed = await runCli('waitlist', 'list') as Array<{ email: string; created_at: string }>;
  assert.ok(Array.isArray(listed));
  assert.ok(listed.some(row => row.email === cliEmails[0]));
  assert.ok(listed.every(row => !('removal_token_hash' in row)));
  await clearMail();
  const invited = await runCli('waitlist', 'invite', '--oldest', '1') as { invited: number; failed: number };
  assert.equal(invited.invited, 1);
  const cliInviteAction = (await sql<{ source: string; action: string }>`
    select source, action from admin_action where action = 'waitlist_invite' order by created_at desc limit 1
  `.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(cliInviteAction, { source: 'cli', action: 'waitlist_invite' });
  const removedCli = await runCli('waitlist', 'remove', '--email', cliEmails[1]) as { removed: boolean };
  assert.equal(removedCli.removed, true);
  assert.equal((await sql`select 1 from waitlist_entry where email = ${cliEmails[1]}`.execute(t.systemDb)).rows.length, 0);
  const cliRemoveAction = (await sql<{ source: string; action: string }>`
    select source, action from admin_action where action = 'waitlist_remove' order by created_at desc limit 1
  `.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(cliRemoveAction, { source: 'cli', action: 'waitlist_remove' });

  // Unverified accounts are purged after 7 days; verified and newer unverified ones stay.
  const unverifiedEmail = `stale-account-${++seq}@example.test`;
  const freshUnverifiedEmail = `fresh-unverified-${++seq}@example.test`;
  const verified = await makeAccount('Old verified reader');
  await signUpAccount(t.systemDb, { email: unverifiedEmail, password: PASSWORD, env: {} });
  await signUpAccount(t.systemDb, { email: freshUnverifiedEmail, password: PASSWORD, env: {} });
  await sql`update login_identity set created_at = ${now}::timestamptz - interval '8 days' where normalized_email in (${unverifiedEmail}, ${verified.email})`.execute(t.systemDb);
  await sql`update login_identity set created_at = ${now}::timestamptz - interval '6 days' where normalized_email = ${freshUnverifiedEmail}`.execute(t.systemDb);
  const purged = await purgeUnverifiedAccounts(t.systemDb, now);
  assert.ok(purged >= 1);
  assert.equal((await sql`select 1 from login_identity where normalized_email = ${unverifiedEmail}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from login_identity where normalized_email = ${freshUnverifiedEmail}`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from login_identity where normalized_email = ${verified.email}`.execute(t.systemDb)).rows.length, 1);
});

test('invite by address: new, unconfirmed, already invited, invalid and existing account', { timeout: 60000 }, async () => {
  await setSignup('waitlist');
  const application = app();
  const admin = await makeAccount('Address invite admin', { admin: true });
  const adminBrowser = newBrowser(application, '203.0.113.45');
  adminBrowser.cookies.set('lf_session', admin.sessionToken);
  const page = await adminBrowser.get('/admin/waitlist');
  assert.match(page, /<h2 id="invite-address-heading">Invite by address<\/h2>/);
  assert.match(page, /<label for="waitlist-invite-email">Email<\/label>/);
  assert.match(page, /<button class="btn btn--primary">Send invitation<\/button>/);
  const csrf = field(page, 'csrf');

  // New address: confirmed entry, queued invite, invited_at, and an audit row saying the operator added it.
  const newEmail = `address-new-${++seq}@example.test`;
  const newPost = await adminBrowser.post('/admin/waitlist/invite-address', { email: ` ${newEmail.toUpperCase()} ` }, csrf);
  assert.equal(newPost.status, 303);
  assert.equal(newPost.headers.get('location'), '/admin/waitlist');
  assert.match(await adminBrowser.get('/admin/waitlist'), /Added the address and queued an invitation\./);
  const added = (await sql<{ id: string; confirmed_at: Date | null; invited_at: Date | null }>`
    select id, confirmed_at, invited_at from waitlist_entry where email = ${newEmail}
  `.execute(t.systemDb)).rows;
  assert.equal(added.length, 1);
  assert.ok(added[0]!.confirmed_at);
  assert.ok(added[0]!.invited_at);
  const newMail = (await sql<{ kind: string }>`select kind from mail_send where recipient = ${newEmail}`.execute(t.systemDb)).rows;
  assert.deepEqual(newMail.map(row => row.kind), ['waitlist-invite']);
  const newAction = (await sql<{ action: string; source: string; actor_user_id: string | null; detail: Record<string, unknown> }>`
    select action, source, actor_user_id, detail from admin_action where action = 'waitlist_invite' order by created_at desc limit 1
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(newAction.source, 'console');
  assert.equal(newAction.actor_user_id, admin.userId);
  assert.equal(newAction.detail.entryId, added[0]!.id);
  assert.equal(newAction.detail.addedByOperator, true);
  assert.equal(JSON.stringify(newAction.detail).includes(newEmail), false, 'the action log holds no address');
  await drainMail();
  assert.ok(mailTo(newEmail).some(message => message.text.includes('/signup?invite=')));

  // Existing unconfirmed entry: confirmed and invited in place, with no duplicate.
  await clearMail();
  const unconfirmedEmail = `address-unconfirmed-${++seq}@example.test`;
  const unconfirmed = await insertWaitlist(unconfirmedEmail);
  const confirmedPost = await adminBrowser.post('/admin/waitlist/invite-address', { email: unconfirmedEmail }, csrf);
  assert.equal(confirmedPost.status, 303);
  assert.match(await adminBrowser.get('/admin/waitlist'), /Confirmed the entry and queued an invitation\./);
  const confirmedRow = (await sql<{ id: string; confirmed_at: Date | null; invited_at: Date | null }>`
    select id, confirmed_at, invited_at from waitlist_entry where email = ${unconfirmedEmail}
  `.execute(t.systemDb)).rows;
  assert.equal(confirmedRow.length, 1);
  assert.equal(confirmedRow[0]!.id, unconfirmed.id);
  assert.ok(confirmedRow[0]!.confirmed_at);
  assert.ok(confirmedRow[0]!.invited_at);
  assert.deepEqual((await sql<{ kind: string }>`select kind from mail_send where recipient = ${unconfirmedEmail}`.execute(t.systemDb)).rows.map(row => row.kind), ['waitlist-invite']);
  const confirmedAction = (await sql<{ detail: Record<string, unknown> }>`
    select detail from admin_action where action = 'waitlist_invite' order by created_at desc limit 1
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(confirmedAction.detail.addedByOperator, undefined);

  // Already-invited entry: invited again as inviteWaitlist does for a chosen entry.
  await clearMail();
  const invitedEmail = `address-invited-${++seq}@example.test`;
  const invited = await insertWaitlist(invitedEmail, { confirmed: true });
  await sql`update waitlist_entry set invited_at = now() - interval '1 day' where id = ${invited.id}`.execute(t.systemDb);
  const beforeInvite = (await sql<{ invited_at: Date }>`select invited_at from waitlist_entry where id = ${invited.id}`.execute(t.systemDb)).rows[0]!.invited_at;
  const invitedPost = await adminBrowser.post('/admin/waitlist/invite-address', { email: invitedEmail }, csrf);
  assert.equal(invitedPost.status, 303);
  assert.match(await adminBrowser.get('/admin/waitlist'), /Queued another invitation for the already-invited entry\./);
  const afterInvite = (await sql<{ invited_at: Date }>`select invited_at from waitlist_entry where id = ${invited.id}`.execute(t.systemDb)).rows[0]!.invited_at;
  assert.ok(afterInvite.getTime() > beforeInvite.getTime());
  assert.deepEqual((await sql<{ kind: string }>`select kind from mail_send where recipient = ${invitedEmail}`.execute(t.systemDb)).rows.map(row => row.kind), ['waitlist-invite']);

  // Existing account: refused through a mixed-case address with surrounding spaces, and nothing
  // is created or queued.
  await clearMail();
  const actionsBefore = Number((await sql<{ n: number }>`select count(*)::int as n from admin_action where action = 'waitlist_invite'`.execute(t.systemDb)).rows[0]!.n);
  const entriesBefore = Number((await sql<{ n: number }>`select count(*)::int as n from waitlist_entry`.execute(t.systemDb)).rows[0]!.n);
  const accountAsTyped = `  ${admin.email.toUpperCase()}  `;
  const accountPost = await adminBrowser.post('/admin/waitlist/invite-address', { email: accountAsTyped }, csrf);
  assert.equal(accountPost.status, 303);
  const accountPage = await adminBrowser.get('/admin/waitlist');
  assert.match(accountPage, /That address already has an account\./);
  await assert.rejects(inviteWaitlistAddress(t.systemDb, accountAsTyped, { env: {} }), (error: unknown) =>
    error instanceof WaitlistInputError && error.message === 'That address already has an account.');
  assert.equal((await sql`select 1 from waitlist_entry where email = ${admin.email}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from mail_send where recipient = ${admin.email}`.execute(t.systemDb)).rows.length, 0);
  assert.equal(Number((await sql<{ n: number }>`select count(*)::int as n from admin_action where action = 'waitlist_invite'`.execute(t.systemDb)).rows[0]!.n), actionsBefore);
  assert.equal(Number((await sql<{ n: number }>`select count(*)::int as n from waitlist_entry`.execute(t.systemDb)).rows[0]!.n), entriesBefore);

  // Invalid address: a field error, and nothing created.
  await clearMail();
  const invalidPost = await adminBrowser.post('/admin/waitlist/invite-address', { email: 'not-an-address' }, csrf);
  assert.equal(invalidPost.status, 303);
  const invalidPage = await adminBrowser.get('/admin/waitlist');
  assert.match(invalidPage, /Enter a valid email address\./);
  assert.match(invalidPage, /id="waitlist-invite-email"[^>]*aria-invalid="true"/);
  assert.equal(Number((await sql<{ n: number }>`select count(*)::int as n from waitlist_entry`.execute(t.systemDb)).rows[0]!.n), entriesBefore);
  assert.equal((await sql`select 1 from mail_send where recipient = 'not-an-address'`.execute(t.systemDb)).rows.length, 0);
  assert.equal(await waitlistAddressMessage({ invited: 1, failed: 0, outcome: 'invited' }), 'Queued an invitation.');
  await assert.rejects(inviteWaitlistAddress(t.systemDb, 'bad', { env: {} }), (error: unknown) => error instanceof WaitlistInputError && /valid email/.test(error.message));
});

test('invite by address: console access, CSRF and mail cap rollback', { timeout: 60000 }, async () => {
  await setSignup('waitlist');
  const application = app();
  const admin = await makeAccount('Address cap admin', { admin: true });
  const adminBrowser = newBrowser(application, '203.0.113.46');
  adminBrowser.cookies.set('lf_session', admin.sessionToken);
  const adminCsrf = field(await adminBrowser.get('/admin/waitlist'), 'csrf');
  await assertCsrf(adminBrowser, adminCsrf, ['/admin/waitlist/invite-address'], { email: `csrf-address-${++seq}@example.test` });

  const reader = await makeAccount('Address invite reader');
  const readerBrowser = newBrowser(application, '203.0.113.47');
  readerBrowser.cookies.set('lf_session', reader.sessionToken);
  const readerGet = await readerBrowser.request('/admin/waitlist');
  assert.equal(readerGet.status, 403);
  assert.match(await readerGet.text(), /Only the instance admin can open this page\./);
  const todayCsrf = field(await readerBrowser.get('/today'), 'csrf');
  const readerPost = await readerBrowser.post('/admin/waitlist/invite-address', { email: `reader-attempt-${++seq}@example.test` }, todayCsrf);
  assert.equal(readerPost.status, 403);

  // Global mail cap: no new entry is left behind and the failure is logged and counted.
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: '', password: '',
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '', allowSelfSigned: false,
    globalHourlyLimit: '1',
  }, null, {});
  await sql`insert into mail_send(recipient, kind, status, attempts) values ('cap-blocker@example.test', 'waitlist-invite', 'sent', 1)`.execute(t.systemDb);
  const cappedEmail = `address-capped-${++seq}@example.test`;
  const failedNew = await inviteWaitlistAddress(t.systemDb, cappedEmail, { actorUserId: admin.userId, source: 'console', env: {} });
  assert.deepEqual(failedNew, { invited: 0, failed: 1, outcome: 'failed' });
  assert.equal(waitlistAddressMessage(failedNew), 'Could not queue the invitation.');
  assert.equal((await sql`select 1 from waitlist_entry where email = ${cappedEmail}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from mail_send where recipient = ${cappedEmail}`.execute(t.systemDb)).rows.length, 0);
  const failedAction = (await sql<{ detail: Record<string, unknown> }>`
    select detail from admin_action where action = 'waitlist_invite' order by created_at desc limit 1
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(failedAction.detail.failed, 1);
  assert.equal(failedAction.detail.addedByOperator, true);
  assert.equal(JSON.stringify(failedAction.detail).includes(cappedEmail), false);
  assert.ok((await limitHits24h(t.systemDb)).some(hit => hit.kind === 'mail-cap:waitlist-invite' && hit.count > 0));

  // The same cap on an existing unconfirmed entry leaves it unconfirmed and uninvited.
  const unconfirmedEmail = `address-capped-existing-${++seq}@example.test`;
  const unconfirmed = await insertWaitlist(unconfirmedEmail);
  const failedExisting = await inviteWaitlistAddress(t.systemDb, unconfirmedEmail, { actorUserId: admin.userId, source: 'console', env: {} });
  assert.deepEqual(failedExisting, { invited: 0, failed: 1, outcome: 'failed' });
  const row = (await sql<{ confirmed_at: Date | null; invited_at: Date | null }>`
    select confirmed_at, invited_at from waitlist_entry where id = ${unconfirmed.id}
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(row.confirmed_at, null);
  assert.equal(row.invited_at, null);
  assert.equal((await sql`select 1 from mail_send where recipient = ${unconfirmedEmail}`.execute(t.systemDb)).rows.length, 0);

  // The console reports the same failure in plain text.
  const consoleCapped = `address-capped-console-${++seq}@example.test`;
  const cappedPost = await adminBrowser.post('/admin/waitlist/invite-address', { email: consoleCapped }, adminCsrf);
  assert.equal(cappedPost.status, 303);
  assert.match(await adminBrowser.get('/admin/waitlist'), /Could not queue the invitation\./);
  assert.equal((await sql`select 1 from waitlist_entry where email = ${consoleCapped}`.execute(t.systemDb)).rows.length, 0);
});

test('invite by address: CLI --add, unchanged unknown address failure, and purge keeps the entry', { timeout: 60000 }, async () => {
  await setSignup('waitlist');
  const runCli = async (...args: string[]) => {
    const result = await promisify(execFile)(process.execPath, [CLI, ...args], {
      env: { ...process.env, LF_DB_NAME: t.name, LF_PUBLIC_BASE_URL: readConfig().publicBaseUrl },
    });
    return result.stdout.trim();
  };

  const email = `cli-add-${++seq}@example.test`;
  const output = await runCli('waitlist', 'invite', '--email', email, '--add');
  assert.equal(output, 'Added the address and queued an invitation.');
  const added = (await sql<{ id: string; confirmed_at: Date | null; invited_at: Date | null }>`
    select id, confirmed_at, invited_at from waitlist_entry where email = ${email}
  `.execute(t.systemDb)).rows[0]!;
  assert.ok(added.confirmed_at);
  assert.ok(added.invited_at);
  assert.deepEqual((await sql<{ kind: string }>`select kind from mail_send where recipient = ${email}`.execute(t.systemDb)).rows.map(row => row.kind), ['waitlist-invite']);
  const action = (await sql<{ action: string; source: string; detail: Record<string, unknown> }>`
    select action, source, detail from admin_action where action = 'waitlist_invite' order by created_at desc limit 1
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(action.source, 'cli');
  assert.equal(action.detail.addedByOperator, true);

  // --add is a boolean flag: a value, --add=false and mixed forms are refused clearly.
  const cliEmail = `cli-reject-${++seq}@example.test`;
  const addValueError = (error: unknown) => {
    const failed = error as { stderr?: string };
    return typeof failed.stderr === 'string' && /Use --add as a flag, with no value\./.test(failed.stderr);
  };
  await assert.rejects(runCli('waitlist', 'invite', '--email', cliEmail, '--add', `extra-${seq}@example.test`), addValueError);
  await assert.rejects(runCli('waitlist', 'invite', '--email', cliEmail, '--add=false'), addValueError);
  const addFormError = (error: unknown) => {
    const failed = error as { stderr?: string };
    return typeof failed.stderr === 'string' && /Use --add with one --email E address\./.test(failed.stderr);
  };
  await assert.rejects(runCli('waitlist', 'invite', '--email', cliEmail, '--oldest', '1', '--add'), addFormError);
  await assert.rejects(runCli('waitlist', 'invite', '--email', cliEmail, '--id', randomUUID(), '--add'), addFormError);
  await assert.rejects(runCli('waitlist', 'invite', '--email', cliEmail, '--email', `cli-two-${seq}@example.test`, '--add'), addFormError);
  await assert.rejects(runCli('waitlist', 'invite', '--add'), addFormError);
  assert.equal((await sql`select 1 from waitlist_entry where email = ${cliEmail}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from mail_send where recipient = ${cliEmail}`.execute(t.systemDb)).rows.length, 0);

  // Without --add, an unknown address still fails as before and creates nothing.
  const unknown = `cli-unknown-${++seq}@example.test`;
  await assert.rejects(runCli('waitlist', 'invite', '--email', unknown), (error: unknown) => {
    const failed = error as { stderr?: string };
    return typeof failed.stderr === 'string' && /Some selected waitlist entries were not found\./.test(failed.stderr);
  });
  assert.equal((await sql`select 1 from waitlist_entry where email = ${unknown}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from mail_send where recipient = ${unknown}`.execute(t.systemDb)).rows.length, 0);

  // The CLI exits non-zero when the mail cap refuses the invitation, leaving nothing created.
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: '', password: '',
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '', allowSelfSigned: false,
    globalHourlyLimit: '1',
  }, null, {});
  await sql`insert into mail_send(recipient, kind, status, attempts) values ('cli-cap-blocker@example.test', 'waitlist-invite', 'sent', 1)`.execute(t.systemDb);
  const cappedEmail = `cli-capped-${++seq}@example.test`;
  await assert.rejects(runCli('waitlist', 'invite', '--email', cappedEmail, '--add'), (error: unknown) => {
    const failed = error as { code?: number; stdout?: string };
    return failed.code === 1 && failed.stdout?.trim() === 'Could not queue the invitation.';
  });
  assert.equal((await sql`select 1 from waitlist_entry where email = ${cappedEmail}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from mail_send where recipient = ${cappedEmail}`.execute(t.systemDb)).rows.length, 0);
  await sql`delete from mail_send where recipient = 'cli-cap-blocker@example.test'`.execute(t.systemDb);

  // purgeWaitlist keeps an operator-added entry past the 7-day unconfirmed window, while purging
  // an unconfirmed entry older than 7 days in the same call.
  const staleEmail = `cli-stale-${++seq}@example.test`;
  await insertWaitlist(staleEmail, { createdAt: new Date(Date.now() - 8 * 86_400_000).toISOString() });
  const later = new Date(Date.now() + 8 * 86_400_000);
  assert.ok(await purgeWaitlist(t.systemDb, later) >= 1);
  assert.equal((await sql`select 1 from waitlist_entry where id = ${added.id}`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from waitlist_entry where email = ${staleEmail}`.execute(t.systemDb)).rows.length, 0);
});

test('abuse limits: per address, per email and global', { timeout: 60000 }, async () => {
  await setSignup('open');
  // Per-address signup limit.
  process.env.LF_SIGNUP_ADDRESS_HOURLY_LIMIT = '2';
  const signupApp = app();
  const first = await signupUi(signupApp, { email: `addr-a-${++seq}@example.test`, address: '203.0.113.51' });
  const second = await signupUi(signupApp, { email: `addr-b-${++seq}@example.test`, address: '203.0.113.51' });
  const thirdEmail = `addr-c-${++seq}@example.test`;
  const third = await signupUi(signupApp, { email: thirdEmail, address: '203.0.113.51' });
  assert.equal(first.response.status, 303);
  assert.equal(second.response.status, 303);
  assert.equal(third.response.status, 429);
  assert.ok(third.response.headers.get('retry-after'));
  const thirdBody = await third.response.text();
  assert.match(thirdBody, /Too many signup attempts/);
  assert.match(thirdBody, /Try again in/);
  assert.equal((await sql`select 1 from login_identity where normalized_email = ${thirdEmail}`.execute(t.systemDb)).rows.length, 0);
  delete process.env.LF_SIGNUP_ADDRESS_HOURLY_LIMIT;

  // Per-address waitlist limit.
  await setSignup('waitlist');
  process.env.LF_WAITLIST_ADDRESS_HOURLY_LIMIT = '1';
  const waitlistApp = app();
  const waitBrowser = newBrowser(waitlistApp, '203.0.113.52');
  const waitCsrf = field(await waitBrowser.get('/waitlist'), 'csrf');
  const joined = await waitBrowser.post('/waitlist', { email: `wait-addr-${++seq}@example.test` }, waitCsrf);
  assert.equal(joined.status, 303);
  const waitAgain = await waitBrowser.post('/waitlist', { email: `wait-addr-${++seq}@example.test` }, waitCsrf);
  assert.equal(waitAgain.status, 429);
  const waitBody = await waitAgain.text();
  assert.match(waitBody, /Too many waitlist requests/);
  assert.match(waitBody, /Try again in/);
  delete process.env.LF_WAITLIST_ADDRESS_HOURLY_LIMIT;

  // Per-address reset limit.
  process.env.LF_RESET_ADDRESS_HOURLY_LIMIT = '1';
  const resetApp = app();
  const resetBrowser = newBrowser(resetApp, '203.0.113.53');
  const resetCsrf = field(await resetBrowser.get('/forgot-password'), 'csrf');
  assert.equal((await resetBrowser.post('/forgot-password', { email: `reset-addr-${++seq}@example.test` }, resetCsrf)).status, 303);
  const resetAgain = await resetBrowser.post('/forgot-password', { email: `reset-addr-${++seq}@example.test` }, resetCsrf);
  assert.equal(resetAgain.status, 429);
  const resetBody = await resetAgain.text();
  assert.match(resetBody, /Too many password reset requests/);
  assert.match(resetBody, /Try again in/);
  delete process.env.LF_RESET_ADDRESS_HOURLY_LIMIT;

  // Per-email reset limit is stored, race-safe, and does not reveal or lock the password.
  await setSignup('open');
  const application = app();
  const victim = await makeAccount('Reset flood victim');
  await clearMail();
  const flood = await Promise.allSettled(Array.from({ length: 8 }, () =>
    queueMail(t.systemDb, { kind: 'password-reset', userId: victim.userId }, { env: {} })));
  assert.equal(flood.filter(result => result.status === 'fulfilled').length, 5);
  assert.equal(flood.filter(result => result.status === 'rejected' && result.reason instanceof MailRateLimitError).length, 3);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from mail_send where recipient = ${victim.email} and kind = 'password-reset'`.execute(t.systemDb)).rows[0]!.n, 5);
  await clearMail();
  const floodBrowser = newBrowser(application, '203.0.113.54');
  const floodCsrf = field(await floodBrowser.get('/forgot-password'), 'csrf');
  for (let i = 0; i < 6; i++) {
    const response = await floodBrowser.post('/forgot-password', { email: victim.email }, floodCsrf);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/forgot-password');
  }
  await drainRequests();
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from mail_send where recipient = ${victim.email} and kind = 'password-reset'`.execute(t.systemDb)).rows[0]!.n, 5);
  assert.ok(await victim.auth.login(victim.email, PASSWORD), 'a reset flood never locks password sign-in');

  // Per-email waitlist limit gives the same response every time.
  await setSignup('waitlist');
  await clearMail();
  const waitListEmail = `wait-email-${++seq}@example.test`;
  const waitlistFloodApp = app();
  let waitPost: Response | undefined;
  for (let i = 0; i < 6; i++) {
    const b = newBrowser(waitlistFloodApp, `203.0.113.${60 + i}`);
    const csrf = field(await b.get('/waitlist'), 'csrf');
    waitPost = await b.post('/waitlist', { email: waitListEmail }, csrf);
    assert.equal(waitPost.status, 303);
    assert.equal(waitPost.headers.get('location'), '/waitlist');
  }
  await drainRequests();
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from mail_send where recipient = ${waitListEmail} and kind = 'waitlist-confirm'`.execute(t.systemDb)).rows[0]!.n, 5);
  assert.ok(waitPost);

  // Verification resend: per-account cooldown plus #18's per-email limit.
  await setSignup('open');
  const resendEmail = `resend-limit-${++seq}@example.test`;
  await signUpAccount(t.systemDb, { email: resendEmail, password: PASSWORD, env: {} });
  const resendIdentity = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${resendEmail}`.execute(t.systemDb)).rows[0]!;
  await clearMail();
  const resendApp = app();
  const session = await createLoginAuth(t.systemDb).login(resendEmail, PASSWORD);
  assert.ok(session);
  const resendBrowser = newBrowser(resendApp, '203.0.113.71');
  resendBrowser.cookies.set('lf_session', session.token);
  const todayCsrf = field(await resendBrowser.get('/today'), 'csrf');
  const sentOnce = await resendBrowser.post('/verify/resend', {}, todayCsrf);
  assert.equal(sentOnce.status, 303);
  assert.match(await resendBrowser.get('/today'), /Verification email sent/);
  const cool = await resendBrowser.post('/verify/resend', {}, todayCsrf);
  assert.equal(cool.status, 303);
  assert.match(await resendBrowser.get('/today'), /wait a minute/i);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from mail_send where recipient = ${resendEmail} and kind = 'verification'`.execute(t.systemDb)).rows[0]!.n, 1);
  const step = VERIFICATION_RESEND_COOLDOWN_MS + 1000;
  const later = new Date(Date.now() + step);
  for (let i = 0; i < 4; i++) {
    assert.equal(await resendVerificationEmail(t.systemDb, resendIdentity.user_id, { now: new Date(later.getTime() + i * step) }), 'sent');
  }
  assert.equal(await resendVerificationEmail(t.systemDb, resendIdentity.user_id, { now: new Date(later.getTime() + 4 * step) }), 'rate-limited');
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from mail_send where recipient = ${resendEmail} and kind = 'verification'`.execute(t.systemDb)).rows[0]!.n, 5);

  // Global hourly signup cap, set by the operator, is race-safe.
  await sql`update login_identity set self_registered = false where self_registered`.execute(t.systemDb);
  const admin = await makeAccount('Signup cap admin', { admin: true });
  assert.equal(await saveSignupGlobalLimit(t.systemDb, '1', admin.userId, {}), 1);
  const original = process.env.LF_SIGNUP_GLOBAL_HOURLY_LIMIT;
  delete process.env.LF_SIGNUP_GLOBAL_HOURLY_LIMIT;
  try {
    const capApp = app();
    const capOne = await signupUi(capApp, { email: `cap-one-${++seq}@example.test`, address: '203.0.113.81' });
    assert.equal(capOne.response.status, 303);
    const capSecondEmail = `cap-two-${++seq}@example.test`;
    const capTwo = await signupUi(capApp, { email: capSecondEmail, address: '203.0.113.82' });
    assert.equal(capTwo.response.status, 429);
    const capBody = await capTwo.response.text();
    assert.match(capBody, /temporarily limited/);
    assert.match(capBody, /Try again in an hour/);
    assert.equal((await sql`select 1 from login_identity where normalized_email = ${capSecondEmail}`.execute(t.systemDb)).rows.length, 0);

    await sql`update login_identity set self_registered = false where self_registered`.execute(t.systemDb);
    const race = await Promise.allSettled([
      signUpAccount(t.systemDb, { email: `race-one-${++seq}@example.test`, password: PASSWORD, env: {} }),
      signUpAccount(t.systemDb, { email: `race-two-${++seq}@example.test`, password: PASSWORD, env: {} }),
    ]);
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(race.filter(result => result.status === 'rejected' && result.reason instanceof SignupLimitError).length, 1);
  } finally {
    if (original === undefined) delete process.env.LF_SIGNUP_GLOBAL_HOURLY_LIMIT; else process.env.LF_SIGNUP_GLOBAL_HOURLY_LIMIT = original;
  }
});

test('signup closed refuses pages and routes; mail not configured explains why; settings and terms render', { timeout: 60000 }, async () => {
  await setSignup('closed');
  const closedApp = app();
  for (const path of ['/signup', '/waitlist', '/signup?invite=anything']) {
    assert.equal((await newBrowser(closedApp).request(path)).status, 404, path);
  }
  const closedBrowser = newBrowser(closedApp, '203.0.113.91');
  const closedCsrf = field(await closedBrowser.get('/login'), 'csrf');
  assert.equal((await closedBrowser.post('/signup', { email: 'closed@example.test', password: PASSWORD }, closedCsrf)).status, 404);
  assert.equal((await closedBrowser.post('/waitlist', { email: 'closed@example.test' }, closedCsrf)).status, 404);

  // Settings: mail off means signup cannot be opened and both Settings and the page say why.
  const admin = await makeAccount('Signup settings admin', { admin: true });
  const settingsApp = app();
  const adminBrowser = newBrowser(settingsApp);
  adminBrowser.cookies.set('lf_session', admin.sessionToken);
  const settingsPage = await adminBrowser.get('/settings/instance');
  assert.match(settingsPage, /id="signup-global-limit"/);
  const settingsCsrf = field(settingsPage, 'csrf');
  const saveLimit = await adminBrowser.post('/settings/instance', {
    signup: 'closed', billing: 'off', quotas: 'off', reader_schedules: 'off', packs: 'on', shared_prefetch: 'off', search_indexing: 'off',
    signupGlobalHourlyLimit: '7',
  }, settingsCsrf);
  assert.equal(saveLimit.status, 303);
  const savedView = await features(t.systemDb, {});
  assert.equal(savedView.values.signup, 'closed');
  assert.equal((await sql<{ value: unknown }>`select value from instance_setting where key = 'signup.global_hourly_limit'`.execute(t.systemDb)).rows[0]!.value, 7);
  assert.match(await adminBrowser.get('/settings/instance'), /value="7"/);

  await sql`delete from instance_setting where key = 'mail.smtp'`.execute(t.systemDb);
  const noMailSettings = await adminBrowser.get('/settings/instance');
  assert.match(noMailSettings, /Mail is not set up, so signup and the waitlist can't be opened/);
  const refused = await adminBrowser.post('/settings/instance', {
    signup: 'open', billing: 'off', quotas: 'off', reader_schedules: 'off', packs: 'on', shared_prefetch: 'off', search_indexing: 'off',
    signupGlobalHourlyLimit: '7',
  }, settingsCsrf);
  assert.equal(refused.status, 303);
  const afterRefusal = await adminBrowser.get('/settings/instance');
  assert.match(afterRefusal, /Set up mail before opening signup or the waitlist/);
  assert.equal((await features(t.systemDb, {})).values.signup, 'closed', 'signup stays closed without mail');

  process.env.LF_SIGNUP = 'open';
  const pageResponse = await newBrowser(settingsApp).request('/signup');
  assert.equal(pageResponse.status, 200);
  const noMailPage = await pageResponse.text();
  assert.match(noMailPage, /mail is not set up/i);
  assert.doesNotMatch(noMailPage, /name="password"/);
  const noMailBrowser = newBrowser(settingsApp, '203.0.113.92');
  const csrf = field(await noMailBrowser.get('/login'), 'csrf');
  const noMailPost = await noMailBrowser.post('/signup', { email: 'nomail@example.test', password: PASSWORD }, csrf);
  assert.equal(noMailPost.status, 403);
  assert.equal((await sql`select 1 from login_identity where normalized_email = 'nomail@example.test'`.execute(t.systemDb)).rows.length, 0);
  // The CLI's one-time setup link keeps working with mail not configured.
  const ws = await createWorkspaceUser(t.systemDb, `No mail cli ${++seq}`, 'reader');
  const setupToken = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, `cli-link-${++seq}@example.test`));
  assert.ok(await createLoginAuth(t.systemDb).setupInfo(setupToken));
  delete process.env.LF_SIGNUP;
  await configureMail();

  // Terms and privacy: rendered only when configured in Settings -> Instance -> Legal, with a required checkbox.
  await setSignup('open');
  await saveLegalSettings(t.systemDb, {
    termsVersion: '2027-01-15', termsUrl: 'https://terms.example.test/',
    privacyVersion: '2027-01-15', privacyUrl: 'https://privacy.example.test/',
  }, admin.userId);
  try {
    const legalApp = app();
    const legalBrowser = newBrowser(legalApp, '203.0.113.93');
    const legalPage = await legalBrowser.get('/signup');
    assert.match(legalPage, /https:\/\/terms\.example\.test\//);
    assert.match(legalPage, /https:\/\/privacy\.example\.test\//);
    assert.match(legalPage, /name="accept"[^>]*required/);
    const legalCsrf = field(legalPage, 'csrf');
    const shown = { terms_version: field(legalPage, 'terms_version'), privacy_version: field(legalPage, 'privacy_version') };
    assert.equal(shown.terms_version, '2027-01-15');
    assert.equal(shown.privacy_version, '2027-01-15');
    const noAccept = await legalBrowser.post('/signup', { email: `legal-${++seq}@example.test`, password: PASSWORD, ...shown }, legalCsrf);
    assert.equal(noAccept.status, 200);
    assert.match(await noAccept.text(), /Please accept the terms and privacy policy/);
    const legalEmail = `legal-ok-${++seq}@example.test`;
    const accepted = await legalBrowser.post('/signup', { email: legalEmail, password: PASSWORD, accept: '1', ...shown }, legalCsrf);
    assert.equal(accepted.status, 303);
    assert.equal((await sql`select 1 from login_identity where normalized_email = ${legalEmail}`.execute(t.systemDb)).rows.length, 1);
  } finally {
    await sql`delete from instance_setting where key = 'legal'`.execute(t.systemDb);
  }
  const plainPage = await newBrowser(app(), '203.0.113.94').get('/signup');
  assert.doesNotMatch(plainPage, /id="legal"|name="accept"/);
});


test('fresh instance: no admin means signup and waitlist refuse and first-run setup still works', { timeout: 60000 }, async () => {
  const fresh = await setupTestDb();
  const savedSignup = process.env.LF_SIGNUP;
  try {
    await saveMailSettings(fresh.systemDb, {
      host: '127.0.0.1', port: String(smtp.port), security: 'none', username: '', password: '',
      fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '', allowSelfSigned: false,
    }, null, {});
    process.env.LF_SIGNUP = 'open';
    const config = readConfig();
    const freshApp = createApp({ config: { ...config, db: fresh.config }, appDb: fresh.appDb, systemDb: fresh.systemDb }, {}, {}, { expectsJobs: false });
    const token = (await issueFirstRunToken(fresh.systemDb))!;
    const signupRes = await newBrowser(freshApp, '203.0.113.201').request('/signup');
    assert.equal(signupRes.status, 403);
    const signupBody = await signupRes.text();
    assert.match(signupBody, /not set up yet/i);
    assert.doesNotMatch(signupBody, /name="password"/);
    const loginBrowser = newBrowser(freshApp, '203.0.113.202');
    const loginCsrf = field(await loginBrowser.get('/login'), 'csrf');
    const postRes = await loginBrowser.post('/signup', { email: 'stranger@example.test', password: PASSWORD }, loginCsrf);
    assert.equal(postRes.status, 403);
    assert.match(await postRes.text(), /not set up yet/i);
    assert.equal((await sql`select 1 from login_identity`.execute(fresh.systemDb)).rows.length, 0);
    assert.equal(await instanceHasAdmin(fresh.systemDb), false);
    await assert.rejects(signUpAccount(fresh.systemDb, { email: 'direct@example.test', password: PASSWORD, env: {} }), InstanceNotSetUpError);
    await assert.rejects(joinWaitlist(fresh.systemDb, 'direct-wait@example.test', { env: {} }), InstanceNotSetUpError);
    const setupRes = await newBrowser(freshApp, '203.0.113.203').request(`/setup?token=${encodeURIComponent(token)}`);
    assert.equal(setupRes.status, 200);
    assert.match(await setupRes.text(), /Set up Lightcone Forest/);
    process.env.LF_SIGNUP = 'waitlist';
    const waitRes = await newBrowser(freshApp, '203.0.113.204').request('/waitlist');
    assert.equal(waitRes.status, 403);
    assert.match(await waitRes.text(), /not set up yet/i);
    const waitPost = await newBrowser(freshApp, '203.0.113.205').post('/waitlist', { email: 'stranger@example.test' }, loginCsrf);
    assert.equal(waitPost.status, 403);
  } finally {
    if (savedSignup === undefined) delete process.env.LF_SIGNUP; else process.env.LF_SIGNUP = savedSignup;
    await teardownTestDb(fresh);
  }
});

test('per-address limiter: IPv6 /64 keys, map eviction, truthful retry text and proxy warning', { timeout: 60000 }, async () => {
  assert.equal(addressKey('2001:db8:1:2:aaaa::1'), addressKey('2001:db8:1:2:bbbb:cccc:dddd:eeee'));
  assert.notEqual(addressKey('2001:db8:1:2::1'), addressKey('2001:db8:1:3::1'));
  assert.equal(addressKey('203.0.113.5'), '203.0.113.5');
  const limiter = new AddressLimiter({ limit: 2, windowMs: 3600_000 });
  assert.equal(limiter.allow('2001:db8:1:2:aaaa::1', 1000), true);
  assert.equal(limiter.allow('2001:db8:1:2:bbbb::2', 1000), true);
  assert.equal(limiter.allow('2001:db8:1:2:cccc::3', 1000), false, 'two addresses in one /64 share a budget');
  assert.equal(limiter.allow('2001:db8:1:3::1', 1000), true);

  const full = new AddressLimiter({ limit: 1, windowMs: 3600_000, maxEntries: 2 });
  assert.equal(full.allow('198.51.100.1', 1000), true);
  assert.equal(full.allow('198.51.100.2', 1000), true);
  assert.equal(full.allow('198.51.100.3', 1000), true, 'a full map evicts the oldest and never blocks a new address');
  assert.equal(full.allow('198.51.100.2', 1000), false, 'existing key still limited');
  const expiry = new AddressLimiter({ limit: 1, windowMs: 1000, maxEntries: 2 });
  assert.equal(expiry.allow('198.51.100.1', 0), true);
  assert.equal(expiry.allow('198.51.100.2', 0), true);
  assert.equal(expiry.allow('198.51.100.3', 2000), true, 'expired entries are dropped before evicting');
  const big = new AddressLimiter({ limit: 1, windowMs: 3600_000 });
  for (let i = 0; i < 10_000; i++) assert.equal(big.allow(`10.0.${Math.floor(i / 256)}.${i % 256}`, 1000), true);
  assert.equal(big.allow('203.0.113.250', 1000), true, 'the default full map still accepts a new address');

  assert.match(trustedProxyWarning('https://forest.example.test', {}) ?? '', /LF_TRUSTED_PROXIES/);
  assert.equal(trustedProxyWarning('https://forest.example.test', { LF_TRUSTED_PROXIES: '10.0.0.0/8' }), null);
  assert.equal(trustedProxyWarning('http://127.0.0.1:47801', {}), null);

  await setSignup('open');
  process.env.LF_RESET_ADDRESS_HOURLY_LIMIT = '1';
  try {
    const application = app();
    const one = newBrowser(application, '2001:db8:1:2::1');
    const oneCsrf = field(await one.get('/forgot-password'), 'csrf');
    assert.equal((await one.post('/forgot-password', { email: `v6-a-${++seq}@example.test` }, oneCsrf)).status, 303);
    const two = newBrowser(application, '2001:db8:1:2:ffff::2');
    const twoCsrf = field(await two.get('/forgot-password'), 'csrf');
    const shared = await two.post('/forgot-password', { email: `v6-b-${++seq}@example.test` }, twoCsrf);
    assert.equal(shared.status, 429);
    assert.match(await shared.text(), /Try again in (?:[1-9]\d?) minutes?/);
    const three = newBrowser(application, '2001:db8:1:3::1');
    const threeCsrf = field(await three.get('/forgot-password'), 'csrf');
    assert.equal((await three.post('/forgot-password', { email: `v6-c-${++seq}@example.test` }, threeCsrf)).status, 303);
  } finally {
    delete process.env.LF_RESET_ADDRESS_HOURLY_LIMIT;
  }
});

test('CLI-issued setup and reset links revoke older operator links again', { timeout: 60000 }, async () => {
  const ws = await createWorkspaceUser(t.systemDb, `CLI revoke workspace ${++seq}`, 'reader');
  const email = `cli-revoke-${++seq}@example.test`;
  const setup = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const auth = createLoginAuth(t.systemDb);
  assert.ok(await auth.setupInfo(setup));
  const firstReset = await withSystem(t.systemDb, db => resetLink(db, email));
  assert.equal(await auth.setupInfo(setup), null, 'a CLI reset link revokes older setup/reset links');
  assert.ok(await auth.setupInfo(firstReset));
  const secondReset = await withSystem(t.systemDb, db => resetLink(db, email));
  assert.equal(await auth.setupInfo(firstReset), null);
  assert.ok(await auth.setupInfo(secondReset));
});

test('public request forms enqueue a job, signup hashes before lookup, and issued reset links do not revoke each other', { timeout: 60000 }, async () => {
  await setSignup('open');
  const application = app();
  const known = await makeAccount('Signup timing known');
  const unknown = `timing-unknown-${++seq}@example.test`;
  const knownBrowser = newBrowser(application, '203.0.113.211');
  const knownCsrf = field(await knownBrowser.get('/signup'), 'csrf');
  const unknownBrowser = newBrowser(application, '203.0.113.212');
  const unknownCsrf = field(await unknownBrowser.get('/signup'), 'csrf');
  const knownStart = Date.now();
  const knownPost = await knownBrowser.post('/signup', { email: known.email, password: PASSWORD }, knownCsrf);
  const knownMs = Date.now() - knownStart;
  const unknownStart = Date.now();
  const unknownPost = await unknownBrowser.post('/signup', { email: unknown, password: PASSWORD }, unknownCsrf);
  const unknownMs = Date.now() - unknownStart;
  assert.equal(knownPost.status, 303);
  assert.equal(unknownPost.status, 303);
  assert.ok(knownMs >= 30, `known signup hashes before lookup (${knownMs} ms)`);
  assert.ok(unknownMs >= 30, `unknown signup hashes before lookup (${unknownMs} ms)`);

  // Reset, resend and waitlist joins queue the lookup/send work instead of doing it in the request.
  await clearMail();
  const resetBrowser = newBrowser(application, '203.0.113.213');
  const resetCsrf = field(await resetBrowser.get('/forgot-password'), 'csrf');
  const resetPost = await resetBrowser.post('/forgot-password', { email: known.email }, resetCsrf);
  assert.equal(resetPost.status, 303);
  assert.equal((await sql`select 1 from mail_send where recipient = ${known.email} and kind = 'password-reset'`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from graphile_worker._private_jobs where key like 'signup-request:%'`.execute(t.systemDb)).rows.length, 1);
  await drainRequests();
  assert.equal((await sql`select 1 from mail_send where recipient = ${known.email} and kind = 'password-reset'`.execute(t.systemDb)).rows.length, 1);

  // Issuing a second reset mail leaves the first link working; using the second invalidates the first.
  await clearMail();
  await enqueueSignupRequest(t.systemDb, 'password-reset', known.email);
  await drainRequests();
  await drainMailJobs();
  const firstMail = mailTo(known.email).at(-1)!;
  const firstToken = tokenFrom(firstMail.text, '/reset/');
  await enqueueSignupRequest(t.systemDb, 'password-reset', known.email);
  await drainRequests();
  await drainMailJobs();
  const secondMail = mailTo(known.email).at(-1)!;
  const secondToken = tokenFrom(secondMail.text, '/reset/');
  assert.notEqual(firstToken, secondToken);
  const firstPage = await newBrowser(application).request(`/reset/${firstToken}`);
  assert.equal(firstPage.status, 200, 'the first link still works after the second mail is sent');
  assert.equal((await newBrowser(application).request(`/reset/${secondToken}`)).status, 200);
  const useBrowser = newBrowser(application, '203.0.113.214');
  const useCsrf = field(await useBrowser.get(`/reset/${secondToken}`), 'csrf');
  const used = await useBrowser.post(`/reset/${secondToken}`, { password: NEW_PASSWORD }, useCsrf);
  assert.equal(used.status, 303);
  assert.equal((await newBrowser(application).request(`/reset/${firstToken}`)).status, 400, 'using one invalidates other reset links');
});

test('parallel token submissions have exactly one winner, and expiry is checked at finish', { timeout: 60000 }, async () => {
  await setSignup('open');
  const application = app();
  const auth = createLoginAuth(t.systemDb);

  // Verify token: two parallel POSTs, one wins.
  const verifyEmail = `parallel-verify-${++seq}@example.test`;
  await signUpAccount(t.systemDb, { email: verifyEmail, password: PASSWORD, env: {} });
  resetSmtp();
  await drainMail();
  await drainRequests();
  const verifyToken = tokenFrom(mailTo(verifyEmail)[0]!.text, '/verify/');
  const verifyBrowsers = [newBrowser(application, '203.0.113.221'), newBrowser(application, '203.0.113.222')];
  const verifyCsrfs: string[] = [];
  for (const b of verifyBrowsers) verifyCsrfs.push(field(await b.get(`/verify/${verifyToken}`), 'csrf'));
  const verifyResults = await Promise.all(verifyBrowsers.map((b, i) => b.post(`/verify/${verifyToken}`, {}, verifyCsrfs[i]!)));
  assert.deepEqual(verifyResults.map(r => r.status).sort(), [200, 400]);
  assert.equal((await sql`select 1 from login_identity where normalized_email = ${verifyEmail} and email_verified_at is not null`.execute(t.systemDb)).rows.length, 1);

  // Reset token: two parallel POSTs, one wins and only its password works.
  const resetEmail = `parallel-reset-${++seq}@example.test`;
  const resetAccount = await makeAccount('Parallel reset', { email: resetEmail });
  await clearMail();
  await enqueueSignupRequest(t.systemDb, 'password-reset', resetEmail);
  await drainRequests();
  await drainMailJobs();
  const resetToken = tokenFrom(mailTo(resetEmail)[0]!.text, '/reset/');
  const resetBrowsers = [newBrowser(application, '203.0.113.223'), newBrowser(application, '203.0.113.224')];
  const resetCsrfs: string[] = [];
  for (const b of resetBrowsers) resetCsrfs.push(field(await b.get(`/reset/${resetToken}`), 'csrf'));
  const passwords = ['first parallel password', 'second parallel password'];
  const resetResults = await Promise.all(resetBrowsers.map((b, i) => b.post(`/reset/${resetToken}`, { password: passwords[i]! }, resetCsrfs[i]!)));
  assert.deepEqual(resetResults.map(r => r.status).sort(), [303, 400]);
  const winnerPassword = resetResults[0]!.status === 303 ? passwords[0]! : passwords[1]!;
  assert.ok(await auth.login(resetEmail, winnerPassword));
  assert.equal(await resetAccount.auth.login(resetEmail, PASSWORD), null);
  assert.equal(typeof await auth.finishPasswordReset(resetToken, 'third synthetic password'), 'string');

  // Direct finish checks reject expired tokens even without the GET page check.
  const expiredEmail = `expired-finish-${++seq}@example.test`;
  await signUpAccount(t.systemDb, { email: expiredEmail, password: PASSWORD, env: {} });
  const expiredIdentity = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${expiredEmail}`.execute(t.systemDb)).rows[0]!;
  await clearMail();
  await queueMail(t.systemDb, { kind: 'verification', userId: expiredIdentity.user_id }, { env: {} });
  await drainMail();
  const expiredVerifyToken = tokenFrom(mailTo(expiredEmail)[0]!.text, '/verify/');
  await sql`update setup_token set expires_at = now() - interval '1 second' where user_id = ${expiredIdentity.user_id} and purpose = 'verify'`.execute(t.systemDb);
  const expiredVerifyResult = await auth.finishEmailVerification(expiredVerifyToken);
  assert.notEqual(expiredVerifyResult, 'ok');
  assert.match(String(expiredVerifyResult), /invalid, expired, or already used/);
  await clearMail();
  const resetAccount2 = await makeAccount('Expired finish reset');
  await queueMail(t.systemDb, { kind: 'password-reset', userId: resetAccount2.userId }, { env: {} });
  await drainMail();
  const expiredResetToken = tokenFrom(mailTo(resetAccount2.email)[0]!.text, '/reset/');
  await sql`update setup_token set expires_at = now() - interval '1 second' where user_id = ${resetAccount2.userId} and purpose = 'password_reset'`.execute(t.systemDb);
  assert.equal(typeof await auth.finishPasswordReset(expiredResetToken, NEW_PASSWORD), 'string');
});

test('CSRF 403 on every new POST route', { timeout: 60000 }, async () => {
  const admin = await makeAccount('CSRF admin', { admin: true });
  await setSignup('open');
  const application = app();

  const signupBrowser = newBrowser(application, '203.0.113.231');
  const signupCsrf = field(await signupBrowser.get('/signup'), 'csrf');
  await assertCsrf(signupBrowser, signupCsrf, ['/signup'], { email: `csrf-signup-${++seq}@example.test`, password: PASSWORD });

  const forgotBrowser = newBrowser(application, '203.0.113.232');
  const forgotCsrf = field(await forgotBrowser.get('/forgot-password'), 'csrf');
  await assertCsrf(forgotBrowser, forgotCsrf, ['/forgot-password'], { email: `csrf-forgot-${++seq}@example.test` });

  const resendBrowser = newBrowser(application, '203.0.113.233');
  const resendCsrf = field(await resendBrowser.get('/verify/resend'), 'csrf');
  await assertCsrf(resendBrowser, resendCsrf, ['/verify/resend'], { email: `csrf-resend-${++seq}@example.test` });

  const verifyEmail = `csrf-verify-${++seq}@example.test`;
  await signUpAccount(t.systemDb, { email: verifyEmail, password: PASSWORD, env: {} });
  resetSmtp();
  await drainMail();
  await drainRequests();
  const verifyToken = tokenFrom(mailTo(verifyEmail)[0]!.text, '/verify/');
  const verifyBrowser = newBrowser(application, '203.0.113.234');
  const verifyCsrf = field(await verifyBrowser.get(`/verify/${verifyToken}`), 'csrf');
  await assertCsrf(verifyBrowser, verifyCsrf, [`/verify/${verifyToken}`], {});
  const verifySession = await createLoginAuth(t.systemDb).login(verifyEmail, PASSWORD);
  assert.ok(verifySession);
  const verifySessionBrowser = newBrowser(application, '203.0.113.235');
  verifySessionBrowser.cookies.set('lf_session', verifySession.token);
  const verifySessionCsrf = field(await verifySessionBrowser.get('/today'), 'csrf');
  await assertCsrf(verifySessionBrowser, verifySessionCsrf, ['/verify/resend'], {});

  const resetEmail = `csrf-reset-${++seq}@example.test`;
  const resetAccount = await makeAccount('CSRF reset', { email: resetEmail });
  assert.ok(resetAccount);
  await clearMail();
  await enqueueSignupRequest(t.systemDb, 'password-reset', resetEmail);
  await drainRequests();
  await drainMailJobs();
  const resetToken = tokenFrom(mailTo(resetEmail)[0]!.text, '/reset/');
  const resetBrowser = newBrowser(application, '203.0.113.236');
  const resetCsrf = field(await resetBrowser.get(`/reset/${resetToken}`), 'csrf');
  await assertCsrf(resetBrowser, resetCsrf, [`/reset/${resetToken}`], { password: NEW_PASSWORD });

  await setSignup('waitlist');
  const waitlistBrowser = newBrowser(application, '203.0.113.237');
  const waitlistCsrf = field(await waitlistBrowser.get('/waitlist'), 'csrf');
  await assertCsrf(waitlistBrowser, waitlistCsrf, ['/waitlist'], { email: `csrf-wait-${++seq}@example.test` });

  const confirmEmail = `csrf-confirm-${++seq}@example.test`;
  await clearMail();
  await enqueueSignupRequest(t.systemDb, 'waitlist-join', confirmEmail);
  await drainRequests();
  await drainMail();
  const confirmMail = mailTo(confirmEmail).at(-1)!;
  const confirmToken = tokenFrom(confirmMail.text, '/waitlist/confirm/');
  const confirmBrowser = newBrowser(application, '203.0.113.238');
  const confirmCsrf = field(await confirmBrowser.get(`/waitlist/confirm/${confirmToken}`), 'csrf');
  await assertCsrf(confirmBrowser, confirmCsrf, [`/waitlist/confirm/${confirmToken}`], {});
  const removeToken = tokenFrom(confirmMail.text, '/waitlist/remove/');
  const removeBrowser = newBrowser(application, '203.0.113.239');
  const removeCsrf = field(await removeBrowser.get(`/waitlist/remove/${removeToken}`), 'csrf');
  await assertCsrf(removeBrowser, removeCsrf, [`/waitlist/remove/${removeToken}`], {});

  const adminBrowser = newBrowser(application, '203.0.113.240');
  adminBrowser.cookies.set('lf_session', admin.sessionToken);
  const adminCsrf = field(await adminBrowser.get('/admin/waitlist'), 'csrf');
  const entry = await insertWaitlist(`csrf-console-${++seq}@example.test`, { confirmed: true });
  await assertCsrf(adminBrowser, adminCsrf, ['/admin/waitlist/invite', '/admin/waitlist/remove'], { mode: 'oldest', oldest: '1', id: entry.id });
});

test('invite is bound to its email, and waitlist entries are removed when an account is created', { timeout: 60000 }, async () => {
  await setSignup('waitlist');
  const application = app();
  const invitedEmail = `invite-bound-${++seq}@example.test`;
  const otherEmail = `other-email-${++seq}@example.test`;
  const entry = await insertWaitlist(invitedEmail, { confirmed: true });
  const admin = await makeAccount('Invite binding admin', { admin: true });
  const inviteResult = await inviteWaitlist(t.systemDb, { oldest: 1, actorUserId: admin.userId, source: 'console', env: {} });
  assert.equal(inviteResult.invited, 1);
  await drainMail();
  const inviteToken = tokenFrom(mailTo(invitedEmail).at(-1)!.text, '/signup?invite=');
  const inviteBrowser = newBrowser(application, '203.0.113.251');
  const invitePage = await inviteBrowser.get(`/signup?invite=${inviteToken}`);
  const csrf = field(invitePage, 'csrf');
  const wrong = await inviteBrowser.post('/signup', { email: otherEmail, password: PASSWORD, invite: inviteToken }, csrf);
  assert.equal(wrong.status, 200);
  assert.match(await wrong.text(), /Use the address this invitation was sent to/);
  assert.equal((await sql`select 1 from login_identity where normalized_email = ${otherEmail}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from waitlist_entry where id = ${entry.id}`.execute(t.systemDb)).rows.length, 1);
  assert.notEqual((await newBrowser(application).request(`/signup?invite=${inviteToken}`)).status, 400);

  // Open signup for an address already on the waitlist deletes that waitlist entry.
  await setSignup('open');
  const openEmail = `waitlist-open-${++seq}@example.test`;
  await insertWaitlist(openEmail, { confirmed: true });
  const open = await signupUi(application, { email: openEmail, address: '203.0.113.252' });
  assert.equal(open.response.status, 303);
  assert.equal((await sql`select 1 from waitlist_entry where email = ${openEmail}`.execute(t.systemDb)).rows.length, 0);
});

test('global cap is skipped by invites, the console shows cap hits, and waitlist entries survive suppressed mail', { timeout: 60000 }, async () => {
  await setSignup('open');
  await sql`update login_identity set self_registered = false where self_registered`.execute(t.systemDb);
  const admin = await makeAccount('Cap console admin', { admin: true });
  assert.equal(await saveSignupGlobalLimit(t.systemDb, '0', admin.userId, {}), 0);
  const application = app();
  const blockedEmail = `cap-blocked-${++seq}@example.test`;
  const blocked = await signupUi(application, { email: blockedEmail, address: '203.0.113.261' });
  assert.equal(blocked.response.status, 429);
  const hits = await limitHits24h(t.systemDb);
  assert.ok((hits.find(hit => hit.kind === 'signup-cap')?.count ?? 0) >= 1);
  const adminBrowser = newBrowser(application, '203.0.113.262');
  adminBrowser.cookies.set('lf_session', admin.sessionToken);
  const overview = await adminBrowser.get('/admin');
  assert.match(overview, /Signup cap/);
  assert.match(overview, /Sign up|Signup cap<\/th><td>[1-9]/);

  // A valid invitation skips the global cap.
  const invitedEmail = `cap-invited-${++seq}@example.test`;
  await insertWaitlist(invitedEmail, { confirmed: true });
  const inviteResult = await inviteWaitlist(t.systemDb, { oldest: 1, actorUserId: admin.userId, source: 'console', env: {} });
  assert.equal(inviteResult.invited, 1);
  await drainMail();
  const inviteToken = tokenFrom(mailTo(invitedEmail).at(-1)!.text, '/signup?invite=');
  const invited = await signupUi(application, { email: invitedEmail, invite: inviteToken, address: '203.0.113.263' });
  assert.equal(invited.response.status, 303);
  assert.equal((await sql`select 1 from login_identity where normalized_email = ${invitedEmail}`.execute(t.systemDb)).rows.length, 1);
  assert.equal(await saveSignupGlobalLimit(t.systemDb, '100', admin.userId, {}), 100);

  // Waitlist join keeps its unconfirmed entry when the global mail cap suppresses the confirmation.
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: '', password: '',
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '', allowSelfSigned: false,
    globalHourlyLimit: '1',
  }, null, {});
  await sql`insert into mail_send(recipient, kind, status, attempts) values ('cap-blocker@example.test', 'waitlist-confirm', 'sent', 1)`.execute(t.systemDb);
  await setSignup('waitlist');
  const suppressedEmail = `suppressed-${++seq}@example.test`;
  const suppressedBrowser = newBrowser(application, '203.0.113.264');
  const suppressedCsrf = field(await suppressedBrowser.get('/waitlist'), 'csrf');
  const suppressedPost = await suppressedBrowser.post('/waitlist', { email: suppressedEmail }, suppressedCsrf);
  assert.equal(suppressedPost.status, 303);
  await drainRequests();
  assert.equal((await sql`select 1 from waitlist_entry where email = ${suppressedEmail} and confirmed_at is null`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from mail_send where recipient = ${suppressedEmail} and kind = 'waitlist-confirm'`.execute(t.systemDb)).rows.length, 0);
  const mailHits = await limitHits24h(t.systemDb);
  assert.ok((mailHits.find(hit => hit.kind === 'mail-cap:waitlist-confirm')?.count ?? 0) >= 1);
  const mailOverview = await adminBrowser.get('/admin');
  assert.match(mailOverview, /Global mail cap: waitlist-confirm/);
  await sql`delete from mail_send where recipient = 'cap-blocker@example.test'`.execute(t.systemDb);
  await clearMail();
  const retryBrowser = newBrowser(application, '203.0.113.265');
  const retryCsrf = field(await retryBrowser.get('/waitlist'), 'csrf');
  assert.equal((await retryBrowser.post('/waitlist', { email: suppressedEmail }, retryCsrf)).status, 303);
  await drainRequests();
  assert.equal((await sql`select 1 from mail_send where recipient = ${suppressedEmail} and kind = 'waitlist-confirm'`.execute(t.systemDb)).rows.length, 1, 'the kept entry can be resent');
  assert.equal((await sql`select 1 from waitlist_entry where email = ${suppressedEmail} and confirmed_at is null`.execute(t.systemDb)).rows.length, 1);
});

test('remaining review fixes: reset verifies, suspended unverified gate, resend IP limit and cosmetic query messages', { timeout: 60000 }, async () => {
  await setSignup('open');
  const application = app();
  const email = `reset-verifies-${++seq}@example.test`;
  const result = await signUpAccount(t.systemDb, { email, password: PASSWORD, env: {} });
  assert.ok(result.userId);
  const identity = (await sql<{ user_id: string; email_verified_at: Date | null }>`
    select user_id, email_verified_at from login_identity where normalized_email = ${email}
  `.execute(t.systemDb)).rows[0]!;
  assert.equal(identity.email_verified_at, null);
  const workspaceId = (await sql<{ workspace_id: string }>`select workspace_id from app_user where id = ${identity.user_id}`.execute(t.systemDb)).rows[0]!.workspace_id;
  await sql`update login_identity set disabled_at = now() where user_id = ${identity.user_id}`.execute(t.systemDb);
  assert.equal(await workspaceEmailVerified(t.systemDb, workspaceId), false, 'suspended unverified members do not count as verified');
  await sql`update login_identity set disabled_at = null where user_id = ${identity.user_id}`.execute(t.systemDb);
  assert.equal(await workspaceEmailVerified(t.systemDb, workspaceId), false);
  await clearMail();
  await enqueueSignupRequest(t.systemDb, 'password-reset', email);
  await drainRequests();
  await drainMailJobs();
  const resetToken = tokenFrom(mailTo(email)[0]!.text, '/reset/');
  const resetBrowser = newBrowser(application, '203.0.113.271');
  const resetCsrf = field(await resetBrowser.get(`/reset/${resetToken}`), 'csrf');
  const resetPost = await resetBrowser.post(`/reset/${resetToken}`, { password: NEW_PASSWORD }, resetCsrf);
  assert.equal(resetPost.status, 303);
  const afterReset = (await sql<{ email_verified_at: Date | null }>`select email_verified_at from login_identity where user_id = ${identity.user_id}`.execute(t.systemDb)).rows[0]!;
  assert.ok(afterReset.email_verified_at, 'a completed reset proves mailbox ownership');

  // Signed-out resend has its own per-IP limit.
  process.env.LF_RESEND_ADDRESS_HOURLY_LIMIT = '1';
  try {
    const resendApp = app();
    const browser = newBrowser(resendApp, '203.0.113.272');
    const csrf = field(await browser.get('/verify/resend'), 'csrf');
    assert.equal((await browser.post('/verify/resend', { email: `resend-ip-a-${++seq}@example.test` }, csrf)).status, 303);
    const blocked = await browser.post('/verify/resend', { email: `resend-ip-b-${++seq}@example.test` }, csrf);
    assert.equal(blocked.status, 429);
    const body = await blocked.text();
    assert.match(body, /Too many verification resend requests/);
    assert.match(body, /Try again in/);
  } finally {
    delete process.env.LF_RESEND_ADDRESS_HOURLY_LIMIT;
  }

  // A bare ?sent= query no longer shows a message with no request behind it.
  for (const [path, needle] of [
    ['/signup?sent=account', /Check your inbox/],
    ['/verify/resend?sent=1', /If that address has an unverified account/],
    ['/forgot-password?sent=1', /If that address has an account/],
  ] as const) {
    const page = await newBrowser(application).get(path);
    assert.doesNotMatch(page, needle);
  }
});


test('R1: an invite for an existing unverified account sets the new password, verifies and revokes; a verified one changes nothing', { timeout: 60000 }, async () => {
  await setSignup('open');
  const application = app();
  const victimEmail = `pre-registered-${++seq}@example.test`;
  const attackerPassword = 'attacker synthetic password';
  const victimPassword = 'victim synthetic password';
  const attacker = await signUpAccount(t.systemDb, { email: victimEmail, password: attackerPassword, env: {} });
  assert.ok(attacker.userId);
  const oldSession = await createLoginAuth(t.systemDb).login(victimEmail, attackerPassword);
  assert.ok(oldSession);
  resetSmtp();
  await drainMail();
  const oldVerifyToken = tokenFrom(mailTo(victimEmail).at(-1)!.text, '/verify/');
  await sql`insert into waitlist_entry(id, email, removal_nonce, removal_token_hash, confirmed_at)
    values (${randomUUID()}, ${victimEmail}, ${randomUUID()}, ${'b'.repeat(64)}, now())`.execute(t.systemDb);

  await setSignup('waitlist');
  const admin = await makeAccount('R1 admin', { admin: true });
  assert.equal((await inviteWaitlist(t.systemDb, { oldest: 1, actorUserId: admin.userId, source: 'console', env: {} })).invited, 1);
  resetSmtp();
  await drainMail();
  const inviteToken = tokenFrom(mailTo(victimEmail).at(-1)!.text, '/signup?invite=');
  const inviteBrand = newBrowser(application, '203.0.113.281');
  const page = await inviteBrand.get(`/signup?invite=${inviteToken}`);
  const csrf = field(page, 'csrf');
  const consumed = await inviteBrand.post('/signup', { email: victimEmail, password: victimPassword, invite: inviteToken }, csrf);
  assert.equal(consumed.status, 303);
  const auth = createLoginAuth(t.systemDb);
  assert.ok(await auth.login(victimEmail, victimPassword), 'the invitee password works');
  assert.equal(await auth.login(victimEmail, attackerPassword), null, 'the attacker password stops working');
  assert.equal(await auth.resolve(oldSession.token), null, 'old sessions are revoked');
  const identity = (await sql<{ email_verified_at: Date | null }>`select email_verified_at from login_identity where normalized_email = ${victimEmail}`.execute(t.systemDb)).rows[0]!;
  assert.ok(identity.email_verified_at);
  assert.equal((await sql`select 1 from waitlist_entry where email = ${victimEmail}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await newBrowser(application).request(`/verify/${oldVerifyToken}`)).status, 400, 'old setup tokens are revoked');

  // Verified account + invite: nothing changes, and the account-exists mail is sent.
  const verifiedEmail = `verified-invite-${++seq}@example.test`;
  const verifiedAccount = await makeAccount('R1 verified', { email: verifiedEmail });
  const originalPassword = PASSWORD;
  await insertWaitlist(verifiedEmail, { confirmed: true });
  assert.equal((await inviteWaitlist(t.systemDb, { oldest: 1, actorUserId: admin.userId, source: 'console', env: {} })).invited, 1);
  resetSmtp();
  await drainMail();
  const verifiedInvite = tokenFrom(mailTo(verifiedEmail).at(-1)!.text, '/signup?invite=');
  const verifiedBrowser = newBrowser(application, '203.0.113.282');
  const verifiedPage = await verifiedBrowser.get(`/signup?invite=${verifiedInvite}`);
  const verifiedCsrf = field(verifiedPage, 'csrf');
  const changed = await verifiedBrowser.post('/signup', { email: verifiedEmail, password: victimPassword, invite: verifiedInvite }, verifiedCsrf);
  assert.equal(changed.status, 303);
  assert.ok(await verifiedAccount.auth.login(verifiedEmail, originalPassword), 'the existing verified password still works');
  assert.equal(await verifiedAccount.auth.login(verifiedEmail, victimPassword), null, 'the invite does not replace a verified password');
  await drainMail();
  assert.equal((await sql`select 1 from mail_send where recipient = ${verifiedEmail} and kind = 'account-exists'`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from waitlist_entry where email = ${verifiedEmail}`.execute(t.systemDb)).rows.length, 1, 'a verified existing account changes nothing');
});

test('R2: signup request payloads hold only an id, and housekeeping purges rows and exhausted/old jobs', { timeout: 60000 }, async () => {
  await setSignup('open');
  const application = app();
  const email = `r2-request-${++seq}@example.test`;
  const browser = newBrowser(application, '203.0.113.291');
  const csrf = field(await browser.get('/forgot-password'), 'csrf');
  assert.equal((await browser.post('/forgot-password', { email }, csrf)).status, 303);
  const job = (await sql<{ payload: Record<string, unknown>; payload_text: string }>`
    select payload, payload::text as payload_text from graphile_worker._private_jobs where key like 'signup-request:%'
  `.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(Object.keys(job.payload), ['requestId']);
  assert.equal(job.payload_text.includes(email), false, 'the job payload holds no email address');
  assert.equal((await sql`select 1 from signup_request where email = ${email}`.execute(t.systemDb)).rows.length, 1);
  await drainRequests();
  assert.equal((await sql`select 1 from signup_request where email = ${email}`.execute(t.systemDb)).rows.length, 0, 'the request row is deleted when the job finishes');

  const now = new Date();
  const addRequestJob = async (requestId: string, maxAttempts = 3) => {
    await sql`select graphile_worker.add_job('signup_request', ${JSON.stringify({ requestId })}::json,
      queue_name := 'mail', max_attempts := ${maxAttempts}, job_key := ${`r2-job:${requestId}`})`.execute(t.systemDb);
  };
  const exhaustedId = randomUUID();
  const oldQueuedId = randomUUID();
  const recentQueuedId = randomUUID();
  await addRequestJob(exhaustedId, 1);
  await sql`update graphile_worker._private_jobs set attempts = 1, last_error = 'failed'
    where payload->>'requestId' = ${exhaustedId}`.execute(t.systemDb);
  await addRequestJob(oldQueuedId, 3);
  await sql`update graphile_worker._private_jobs set updated_at = ${new Date(now.getTime() - 25 * 3600_000)}
    where payload->>'requestId' = ${oldQueuedId}`.execute(t.systemDb);
  await addRequestJob(recentQueuedId, 3);
  const oldRowId = randomUUID();
  const recentRowId = randomUUID();
  await sql`insert into signup_request(id, kind, email, created_at) values
    (${oldRowId}, 'password-reset', ${`r2-old-${++seq}@example.test`}, ${new Date(now.getTime() - 25 * 3600_000)}),
    (${recentRowId}, 'verify-resend', ${`r2-recent-${++seq}@example.test`}, ${now})`.execute(t.systemDb);
  const maintenance = await runMaintenance(t.systemDb, now);
  assert.ok(maintenance.signupJobsPurged >= 2);
  assert.ok(maintenance.signupRequestsPurged >= 1);
  const remainingJobs = (await sql<{ requestId: string }>`
    select payload->>'requestId' as "requestId" from graphile_worker._private_jobs where key like 'r2-job:%'
  `.execute(t.systemDb)).rows.map(row => row.requestId);
  assert.equal(remainingJobs.includes(exhaustedId), false, 'exhausted job purged');
  assert.equal(remainingJobs.includes(oldQueuedId), false, 'old job purged within 24 hours of last attempt');
  assert.equal(remainingJobs.includes(recentQueuedId), true, 'recent queued job kept');
  const remainingRows = (await sql<{ id: string }>`select id from signup_request where id in (${oldRowId}, ${recentRowId})`.execute(t.systemDb)).rows.map(row => row.id);
  assert.equal(remainingRows.includes(oldRowId), false);
  assert.equal(remainingRows.includes(recentRowId), true);

  // Account deletion removes a pending request row for that address.
  const deleted = await makeAccount('R2 delete account');
  await enqueueSignupRequest(t.systemDb, 'password-reset', deleted.email);
  assert.equal((await sql`select 1 from signup_request where email = ${deleted.email}`.execute(t.systemDb)).rows.length, 1);
  await deleteAccount(t.systemDb, deleted.userId);
  assert.equal((await sql`select 1 from signup_request where email = ${deleted.email}`.execute(t.systemDb)).rows.length, 0);
});
