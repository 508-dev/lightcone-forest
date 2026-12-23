// Lapsed payment steps, recovery, free beta/trial settings and lapse mail (#34).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { Client } from 'pg';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn } from './run-fixtures.ts';
import { field } from './ui-helpers.ts';
import { FakeStripe } from './fake-stripe.ts';
import { FakeSmtp } from './fake-smtp.ts';
import { signStripePayload } from '../src/billing/webhook.ts';
import { BillingRunError, loadWorkspaceBilling } from '../src/billing/state.ts';
import { BillingSettingsError, DEFAULT_BILLING_SETTINGS, loadBillingSettings, saveBillingSettings } from '../src/billing/settings.ts';
import { runMaintenance } from '../src/operations/maintenance.ts';
import { runBillingMaintenance } from '../src/billing/maintenance.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { saveSchedule, tick } from '../src/schedule.ts';
import { saveMailSettings } from '../src/mail/settings.ts';
import { runMailJob } from '../src/mail/send.ts';

let t: TestDb;
let fake: FakeStripe;
let smtp: FakeSmtp;
let ledgerDir: string;

const SECRET = 'FAKE-LAPSE-SECRET-MARKER-NOT-REAL';
const WEBHOOK = 'FAKE-LAPSE-WEBHOOK-MARKER-NOT-REAL';
const MONTHLY = 'price_fake_monthly_not_a_real_price';
const STRIPE_ENV_KEYS = [
  'LF_STRIPE_SECRET_KEY', 'LF_STRIPE_WEBHOOK_SECRET', 'LF_STRIPE_PRICE_MONTHLY',
  'LF_STRIPE_PRICE_YEARLY', 'LF_STRIPE_API_BASE', 'LF_DELETION_LEDGER_FILE',
];
const savedEnv = Object.fromEntries(STRIPE_ENV_KEYS.map(key => [key, process.env[key]]));
const DAY = 86400_000;

before(async () => {
  t = await setupTestDb();
  fake = new FakeStripe();
  await fake.listen();
  smtp = new FakeSmtp();
  await smtp.listen();
  ledgerDir = await mkdtemp(join(tmpdir(), 'lf-billing-lapse-'));
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: '', password: '',
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '', allowSelfSigned: false,
  }, null, {});
});
after(async () => {
  if (smtp) await smtp.close();
  if (fake) await fake.close();
  if (t) await teardownTestDb(t);
  await rm(ledgerDir, { recursive: true, force: true }).catch(() => {});
  for (const key of STRIPE_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

beforeEach(async () => {
  fake.reset();
  smtp.messages.length = 0;
  for (const key of STRIPE_ENV_KEYS) delete process.env[key];
  process.env.LF_STRIPE_SECRET_KEY = SECRET;
  process.env.LF_STRIPE_WEBHOOK_SECRET = WEBHOOK;
  process.env.LF_STRIPE_PRICE_MONTHLY = MONTHLY;
  process.env.LF_STRIPE_API_BASE = fake.baseUrl;
  process.env.LF_DELETION_LEDGER_FILE = join(ledgerDir, 'ledger.log');
  await sql`delete from instance_setting where key = 'feature.billing' or key like 'billing.%'`.execute(t.systemDb);
  await sql`insert into instance_setting(key, value) values ('feature.billing', 'true'::jsonb)
    on conflict (key) do update set value = 'true'::jsonb`.execute(t.systemDb);
  await sql`delete from mail_send`.execute(t.systemDb);
  await sql`delete from stripe_event`.execute(t.systemDb);
  await sql`delete from graphile_worker._private_jobs`.execute(t.systemDb);
  await sql`delete from error_event`.execute(t.systemDb);
  await sql`delete from workspace`.execute(t.systemDb);
});


let eventCounter = 0;
async function postWebhook(app: { request: (path: string, init?: RequestInit) => Promise<Response> | Response }, event: unknown) {
  const raw = JSON.stringify(event);
  const signature = signStripePayload(raw, Math.floor(Date.now() / 1000), WEBHOOK);
  return app.request('/api/v1/stripe/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: raw,
  });
}

async function activeWorkspace(name: string) {
  const reader = await signedIn(t, name, { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${reader.userId}`.execute(t.systemDb);
  const checkout = await reader.browser.post('/settings/billing/subscribe', { price: 'monthly' }, reader.csrf);
  assert.equal(checkout.status, 303);
  const customerId = (await sql<{ customer_id: string }>`select customer_id from workspace_billing
    where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.customer_id;
  const subscription = fake.addSubscription({
    customer: customerId, status: 'active', currentPeriodEnd: new Date(Date.now() + 30 * DAY),
    metadata: { workspace_id: reader.workspaceId },
  });
  const session = fake.checkoutSessions.at(-1)!;
  const response = await postWebhook(reader.app, {
    id: `evt_fake_active_${++eventCounter}`, type: 'checkout.session.completed',
    data: { object: { id: session.id, subscription: subscription.id, customer: customerId, metadata: { workspace_id: reader.workspaceId } } },
  });
  assert.equal(response.status, 200);
  return { reader, customerId, subscription };
}

async function lapse(reader: Awaited<ReturnType<typeof signedIn>>, subscriptionId: string, eventId?: string) {
  fake.setSubscription(subscriptionId, { status: 'past_due' });
  const response = await postWebhook(reader.app, {
    id: eventId ?? `evt_fake_lapse_${++eventCounter}`, type: 'invoice.payment_failed',
    data: { object: { id: `in_fake_${eventCounter}`, subscription: subscriptionId, status: 'open' } },
  });
  assert.equal(response.status, 200);
}

async function recover(reader: Awaited<ReturnType<typeof signedIn>>, subscriptionId: string) {
  fake.setSubscription(subscriptionId, { status: 'active' });
  const response = await postWebhook(reader.app, {
    id: `evt_fake_recover_${++eventCounter}`, type: 'invoice.paid',
    data: { object: { id: `in_fake_recover_${eventCounter}`, subscription: subscriptionId, status: 'paid' } },
  });
  assert.equal(response.status, 200);
}

async function billingRows(workspaceId: string) {
  return (await sql<{
    subscription_status: string | null; lapse_started_at: Date | null; grace_ends_at: Date | null;
    grace_notified_at: Date | null; paused_at: Date | null; deletion_warned_at: Date | null; deletion_due_at: Date | null;
  }>`select subscription_status, lapse_started_at, grace_ends_at, grace_notified_at, paused_at, deletion_warned_at, deletion_due_at
    from workspace_billing where workspace_id = ${workspaceId}`.execute(t.systemDb)).rows[0]!;
}

async function mailRows(workspaceId: string) {
  return (await sql<{ id: string; kind: string; status: string; user_id: string | null; workspace_id: string | null }>`
    select id, kind, status, user_id, workspace_id from mail_send where workspace_id = ${workspaceId} order by created_at, id`
    .execute(t.systemDb)).rows;
}

async function drainMail() {
  const rows = (await sql<{ id: string; kind: string; status: string; user_id: string | null; workspace_id: string | null }>`
    select id, kind, status, user_id, workspace_id from mail_send where kind like 'billing-%' and status = 'queued' order by created_at, id`
    .execute(t.systemDb)).rows;
  const before = smtp.messages.length;
  for (const row of rows) {
    await runMailJob(t.systemDb, {
      kind: row.kind, sendId: row.id,
      ...(row.user_id ? { userId: row.user_id } : {}),
      ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
    }, { env: {}, publicBaseUrl: 'https://forest.example.test', attempt: 1, maxAttempts: 8 });
  }
  return { rows, messages: smtp.messages.slice(before) };
}

async function waitRunDone(id: string): Promise<string> {
  for (let i = 0; i < 300; i++) {
    const status = (await sql<{ status: string }>`select status from pipeline_run where id = ${id}`.execute(t.systemDb)).rows[0]!.status;
    if (!['queued', 'running', 'cancelling'].includes(status)) return status;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('run did not finish');
}

test('the full lapse path: grace with editions, paused with read/export only, warning mail, deletion with its record', { timeout: 60000 }, async () => {
  // The defaults are 14 / 60 / 7 days (asserted here); the step test uses short periods so fake
  // clock jumps stay inside mail_send's 30-day retention while running the real maintenance job.
  assert.equal(DEFAULT_BILLING_SETTINGS.graceDays, 14);
  assert.equal(DEFAULT_BILLING_SETTINGS.pausedDays, 60);
  assert.equal(DEFAULT_BILLING_SETTINGS.deletionWarningDays, 7);
  assert.deepEqual(await loadBillingSettings(t.systemDb), DEFAULT_BILLING_SETTINGS);
  await saveBillingSettings(t.systemDb, { graceDays: 2, pausedDays: 3, deletionWarningDays: 1 }, null);
  const { reader, subscription } = await activeWorkspace('Lapse path reader');
  const edition = (await sql<{ id: string }>`insert into edition(workspace_id, kind, period, title, html, trace)
    values (${reader.workspaceId}, 'daily', '2026-12-18', 'Old edition', '<p>Old edition</p>', '{}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;

  await lapse(reader, subscription.id);
  let row = await billingRows(reader.workspaceId);
  assert.equal(row.subscription_status, 'past_due');
  assert.ok(row.lapse_started_at && row.grace_ends_at);
  assert.equal(row.grace_ends_at!.getTime() - row.lapse_started_at!.getTime(), 2 * DAY, 'grace uses the operator setting');
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'default');
  assert.equal((await loadWorkspaceBilling(t.systemDb, reader.workspaceId))!.summary.state, 'grace');

  // Grace: editions are still made (a manual build run starts and finishes).
  const jobs = await startJobs(t.systemPool, t.systemDb, {
    build: async () => ({ status: 'done', message: 'Built in grace.', counts: { stories: 1 } }),
  });
  try {
    const run = await requestRun(t.systemDb, reader.workspaceId, reader.userId, '2026-12-18', ['build']);
    assert.equal(await waitRunDone(run.id), 'done');
  } finally { await jobs.stop(); }

  // Grace mail once; running maintenance again at the same time sends nothing more.
  const t0 = row.lapse_started_at!;
  const graceTime = new Date(t0.getTime() + 3600_000);
  await runMaintenance(t.systemDb, graceTime, process.env);
  assert.deepEqual((await mailRows(reader.workspaceId)).map(m => m.kind), ['billing-grace']);
  await runMaintenance(t.systemDb, graceTime, process.env);
  assert.deepEqual((await mailRows(reader.workspaceId)).map(m => m.kind), ['billing-grace'], 'grace mail once');
  const graceMail = await drainMail();
  assert.equal(graceMail.messages.length, 1);
  assert.match(graceMail.messages[0]!.header('Subject') ?? '', /Payment failed/);
  assert.match(graceMail.messages[0]!.text, /editions will keep being made until/);
  assert.match(graceMail.messages[0]!.text, /https:\/\/forest\.example\.test\/settings\/billing/);
  assert.equal(graceMail.messages[0]!.rcptTo[0], reader.email);
  assert.match(graceMail.messages[0]!.html, /<strong>/);
  assert.doesNotMatch(graceMail.messages[0]!.raw, /\$\d|price_fake|FAKE-LAPSE/);

  // Paused at grace end for the configured paused period.
  const pausedTime = new Date(row.grace_ends_at!.getTime() + 3600_000);
  await runMaintenance(t.systemDb, pausedTime, process.env);
  row = await billingRows(reader.workspaceId);
  assert.equal(row.paused_at!.toISOString(), row.grace_ends_at!.toISOString());
  assert.equal(row.deletion_due_at!.getTime() - row.paused_at!.getTime(), 3 * DAY, 'paused period uses the operator setting');
  assert.equal((await loadWorkspaceBilling(t.systemDb, reader.workspaceId, { now: pausedTime }))!.summary.state, 'paused');
  assert.deepEqual((await mailRows(reader.workspaceId)).map(m => m.kind), ['billing-grace', 'billing-paused']);
  await runMaintenance(t.systemDb, pausedTime, process.env);
  assert.deepEqual((await mailRows(reader.workspaceId)).map(m => m.kind), ['billing-grace', 'billing-paused'], 'paused mail once');
  const pausedMail = await drainMail();
  assert.equal(pausedMail.messages.length, 1);
  assert.match(pausedMail.messages[0]!.header('Subject') ?? '', /paused/);
  assert.match(pausedMail.messages[0]!.text, /will be deleted on/);

  // Paused: can sign in, read old editions and export; no manual or scheduled run starts.
  const today = await reader.browser.get('/today');
  assert.match(today, /paused/i);
  assert.match(today, /\/settings\/export/);
  assert.equal((await reader.browser.request(`/editions/${edition}`)).status, 200);
  const exported = await reader.browser.request('/settings/export');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type') ?? '', /application\/zip/);
  await assert.rejects(requestRun(t.systemDb, reader.workspaceId, reader.userId, '2026-12-19', ['build']),
    error => error instanceof BillingRunError && error.state === 'paused' && /paused/i.test(error.message));
  await saveSchedule(t.systemDb, reader.workspaceId, { enabled: true, time: '06:00' }, reader.userId, pausedTime);
  const outcomes = (await tick(t.systemDb, new Date(pausedTime.getTime() + DAY))).filter(o => o.workspaceId === reader.workspaceId);
  assert.ok(outcomes.some(o => o.outcome === 'billing-paused'), 'scheduled run does not start');
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from pipeline_run where workspace_id = ${reader.workspaceId}
    and status in ('queued','running','cancelling')`.execute(t.systemDb)).rows[0]!.n, 0);

  // Deletion warning the configured number of days before deletion.
  const warningTime = new Date(row.deletion_due_at!.getTime() - 1 * DAY + 3600_000);
  await runMaintenance(t.systemDb, warningTime, process.env);
  row = await billingRows(reader.workspaceId);
  assert.ok(row.deletion_warned_at);
  assert.equal((await loadWorkspaceBilling(t.systemDb, reader.workspaceId, { now: warningTime }))!.summary.state, 'deletion_warning');
  assert.deepEqual((await mailRows(reader.workspaceId)).map(m => m.kind), ['billing-grace', 'billing-paused', 'billing-deletion-warning']);
  await runMaintenance(t.systemDb, warningTime, process.env);
  assert.equal((await mailRows(reader.workspaceId)).filter(m => m.kind === 'billing-deletion-warning').length, 1, 'warning mail once');
  const warningMail = await drainMail();
  assert.equal(warningMail.messages.length, 1);
  assert.match(warningMail.messages[0]!.header('Subject') ?? '', /deleted soon/);
  assert.match(warningMail.messages[0]!.text, /Export your data now: https:\/\/forest\.example\.test\/settings\/export/);
  const warningPage = await reader.browser.get('/settings/billing');
  assert.match(warningPage, /will be deleted/);
  assert.match(await reader.browser.get('/today'), /will be deleted/);
  await assert.rejects(requestRun(t.systemDb, reader.workspaceId, reader.userId, '2026-12-20', ['build']),
    error => error instanceof BillingRunError && error.state === 'deletion_warning' && /scheduled for deletion/i.test(error.message));

  // Deletion through #28's deleteAccount, with its ledger record.
  const deletionTime = new Date(row.deletion_due_at!.getTime() + 3600_000);
  await runMaintenance(t.systemDb, deletionTime, process.env);
  assert.equal((await sql`select 1 from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from app_user where id = ${reader.userId}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  const ledger = await readFile(join(ledgerDir, 'ledger.log'), 'utf8');
  assert.ok(ledger.includes(reader.userId), 'deletion ledger records the account id');
  assert.ok(!ledger.includes(reader.email), 'ledger has no email');
  // No further lapse mail after deletion (account deletion clears mail records).
  assert.equal(await drainMail().then(r => r.messages.length), 0);
});

test('recovering by paying in the Portal returns the workspace to active at each step before deletion', async () => {
  const { reader, subscription } = await activeWorkspace('Recovery reader');

  const recoverAndCheck = async (step: string) => {
    await recover(reader, subscription.id);
    const row = await billingRows(reader.workspaceId);
    assert.equal(row.subscription_status, 'active', `${step}: active again`);
    assert.equal(row.lapse_started_at, null, `${step}: no lapse date`);
    assert.equal(row.grace_ends_at, null, `${step}: no grace date`);
    assert.equal(row.paused_at, null, `${step}: no paused date`);
    assert.equal(row.deletion_warned_at, null, `${step}: no warning date`);
    assert.equal(row.deletion_due_at, null, `${step}: no deletion date`);
    assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'hosted');
    const summary = (await loadWorkspaceBilling(t.systemDb, reader.workspaceId))!.summary;
    assert.equal(summary.state, 'active');
    assert.equal(summary.canRun, true);
    await requestRun(t.systemDb, reader.workspaceId, reader.userId, '2026-12-20', ['build']);
    // Clear the test run so the next cycle can start another.
    await sql`update pipeline_run set status='failed', finished_at=now() where workspace_id = ${reader.workspaceId}
      and status in ('queued','running','cancelling')`.execute(t.systemDb);
    assert.match(await reader.browser.get('/settings/billing'), /Active/);
  };

  // Recover in grace.
  await lapse(reader, subscription.id);
  await runMaintenance(t.systemDb, new Date(Date.now() + 3600_000), process.env);
  await recoverAndCheck('grace');

  // Recover while paused.
  await lapse(reader, subscription.id);
  let row = await billingRows(reader.workspaceId);
  await runMaintenance(t.systemDb, new Date(row.grace_ends_at!.getTime() + 3600_000), process.env);
  row = await billingRows(reader.workspaceId);
  assert.ok(row.paused_at);
  assert.equal((await loadWorkspaceBilling(t.systemDb, reader.workspaceId))!.summary.state, 'paused');
  await recoverAndCheck('paused');

  // Recover after the deletion warning.
  await lapse(reader, subscription.id);
  row = await billingRows(reader.workspaceId);
  await runMaintenance(t.systemDb, new Date(row.grace_ends_at!.getTime() + 3600_000), process.env);
  row = await billingRows(reader.workspaceId);
  await runMaintenance(t.systemDb, new Date(row.deletion_due_at!.getTime() - 7 * DAY + 3600_000 + 2000), process.env);
  row = await billingRows(reader.workspaceId);
  assert.ok(row.deletion_warned_at);
  await recoverAndCheck('deletion warning');
});

test('trial days for new workspaces and the free beta date behave as subscribed, show end dates, and then lapse', { timeout: 60000 }, async () => {
  await saveBillingSettings(t.systemDb, { trialDays: 14, freeUntil: null }, null);
  assert.equal((await loadBillingSettings(t.systemDb)).trialDays, 14);
  const admin = await signedIn(t, 'Trial admin', { jobsEnabled: false });
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  const reader = await signedIn(t, 'Trial reader', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${reader.userId}`.execute(t.systemDb);
  const createdAt = (await sql<{ created_at: Date }>`select created_at from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.created_at;
  const row = await billingRows(reader.workspaceId);
  const trialEnd = (await sql<{ trial_ends_at: Date }>`select trial_ends_at from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.trial_ends_at;
  assert.ok(row);
  assert.ok(Math.abs(trialEnd.getTime() - (createdAt.getTime() + 14 * DAY)) < 2000, 'trial end is 14 days after creation');
  let summary = (await loadWorkspaceBilling(t.systemDb, reader.workspaceId))!.summary;
  assert.equal(summary.state, 'trial');
  assert.equal(summary.canRun, true);
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'hosted');
  const trialPage = await reader.browser.get('/settings/billing');
  assert.match(trialPage, /Trial/);
  assert.match(trialPage, /Free period ends/);
  assert.match(trialPage, /Manage billing|Subscribe/);
  assert.match(await reader.browser.get('/today'), /free trial until/);
  await requestRun(t.systemDb, reader.workspaceId, reader.userId, '2026-12-21', ['build']);
  await sql`update pipeline_run set status='failed', finished_at=now() where workspace_id = ${reader.workspaceId}`.execute(t.systemDb);

  // Console shows the trial setting and the account's end date; no secrets.
  const consoleOverview = await admin.browser.get('/admin');
  assert.match(consoleOverview, /14 days for new workspaces/);
  const detail = await admin.browser.get(`/admin/accounts/${reader.userId}`);
  assert.match(detail, /Trial/);
  assert.match(detail, /Free period ends/);

  // After the trial ends, maintenance starts grace at the trial end.
  const afterTrial = new Date(trialEnd.getTime() + 3600_000);
  await runMaintenance(t.systemDb, afterTrial, process.env);
  const lapsed = await billingRows(reader.workspaceId);
  assert.equal(lapsed.lapse_started_at!.toISOString(), trialEnd.toISOString());
  assert.equal(lapsed.grace_ends_at!.getTime(), trialEnd.getTime() + 14 * DAY);
  assert.equal((await loadWorkspaceBilling(t.systemDb, reader.workspaceId, { now: afterTrial }))!.summary.state, 'grace');
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'default');

  // Free beta date: everyone free until the start of that UTC date.
  await assert.rejects(saveBillingSettings(t.systemDb, { freeUntil: '2027-05-01', trialDays: 10 }, null), (error: unknown) =>
    error instanceof BillingSettingsError && error.field === 'freeUntil');
  const freeDate = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
  await saveBillingSettings(t.systemDb, { freeUntil: freeDate, trialDays: 0 }, null);
  const betaReader = await signedIn(t, 'Free beta reader', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${betaReader.userId}`.execute(t.systemDb);
  summary = (await loadWorkspaceBilling(t.systemDb, betaReader.workspaceId))!.summary;
  assert.equal(summary.state, 'free_beta');
  assert.equal(summary.canRun, true);
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${betaReader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'hosted');
  const betaPage = await betaReader.browser.get('/settings/billing');
  assert.match(betaPage, /Free beta/);
  assert.match(betaPage, /Free period ends/);
  assert.match(await betaReader.browser.get('/today'), /free until/);
  const consoleBeta = await admin.browser.get('/admin');
  assert.match(consoleBeta, /Free beta/);
  assert.match(consoleBeta, new RegExp(freeDate));

  const freeEnd = new Date(`${freeDate}T00:00:00.000Z`);
  await runMaintenance(t.systemDb, new Date(freeEnd.getTime() + 3600_000), process.env);
  const betaLapsed = await billingRows(betaReader.workspaceId);
  assert.equal(betaLapsed.lapse_started_at!.toISOString(), freeEnd.toISOString());
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${betaReader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'default');

  // The admin settings page has the billing controls and refuses both beta and trial at once.
  const csrf = field(await admin.browser.get('/settings/instance'), 'csrf');
  const saved = await admin.browser.post('/settings/instance/billing', {
    paidPlan: 'hosted', graceDays: '7', pausedDays: '30', deletionWarningDays: '5', freeUntil: '', trialDays: '0',
  }, csrf);
  assert.equal(saved.status, 303);
  assert.deepEqual(await loadBillingSettings(t.systemDb), {
    paidPlan: 'hosted', graceDays: 7, pausedDays: 30, deletionWarningDays: 5, freeUntil: null, trialDays: 0,
  });
  const bad = await admin.browser.post('/settings/instance/billing', {
    paidPlan: 'hosted', graceDays: '7', pausedDays: '30', deletionWarningDays: '5', freeUntil: freeDate, trialDays: '3',
  }, csrf);
  assert.equal(bad.status, 303);
  assert.match(await admin.browser.get('/settings/instance'), /not both/);
  const instancePage = await admin.browser.get('/settings/instance');
  assert.match(instancePage, /Save billing settings/);
  assert.match(instancePage, /Stripe billing is/);
});

test('deletion is postponed while Stripe is unreachable and retried on the next run', { timeout: 60000 }, async () => {
  await saveBillingSettings(t.systemDb, { graceDays: 1, pausedDays: 2, deletionWarningDays: 1 }, null);
  const { reader, subscription } = await activeWorkspace('Deletion stripe down');
  await lapse(reader, subscription.id);
  let row = await billingRows(reader.workspaceId);
  await runMaintenance(t.systemDb, new Date(row.grace_ends_at!.getTime() + 3600_000), process.env);
  row = await billingRows(reader.workspaceId);
  assert.ok(row.paused_at);
  assert.equal(row.deletion_warned_at, null, 'warning is not due until one day before deletion');
  await runMaintenance(t.systemDb, new Date(row.deletion_due_at!.getTime() - DAY + 3600_000), process.env);
  row = await billingRows(reader.workspaceId);
  assert.ok(row.deletion_warned_at);
  const deletionTime = new Date(row.deletion_due_at!.getTime() + 3600_000);

  fake.down = true;
  const postponed = await runMaintenance(t.systemDb, deletionTime, process.env);
  assert.equal(postponed.billingDeletions, 0);
  assert.equal((await sql`select 1 from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows.length, 1,
    'workspace is not deleted on an unknown Stripe answer');
  const error = (await sql<{ code: string }>`select code from error_event where place = 'billing:deletion'`.execute(t.systemDb)).rows[0];
  assert.equal(error?.code, 'stripe-http-503');

  fake.down = false;
  const retried = await runMaintenance(t.systemDb, deletionTime, process.env);
  assert.equal(retried.billingDeletions, 1);
  assert.equal((await sql`select 1 from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  const ledger = await readFile(join(ledgerDir, 'ledger.log'), 'utf8');
  assert.ok(ledger.includes(reader.userId), 'deletion ledger records the account id');
});

test('a failed lapse mail queue leaves the step unnotified and retries on the next run', async () => {
  const savedMail = (await sql<{ value: unknown }>`select value from instance_setting where key = 'mail.smtp'`.execute(t.systemDb)).rows[0]?.value;
  assert.ok(savedMail, 'test mail settings are saved');
  await sql`delete from instance_setting where key = 'mail.smtp'`.execute(t.systemDb);
  try {
    const { reader, subscription } = await activeWorkspace('Mail retry');
    await lapse(reader, subscription.id);
    const row = await billingRows(reader.workspaceId);
    const time = new Date(row.lapse_started_at!.getTime() + 3600_000);
    await runMaintenance(t.systemDb, time, process.env);
    assert.equal((await billingRows(reader.workspaceId)).grace_notified_at, null, 'failed queue does not mark notified');
    assert.deepEqual(await mailRows(reader.workspaceId), []);
    assert.equal((await sql<{ code: string }>`select code from error_event where place = 'billing:mail'`.execute(t.systemDb)).rows[0]?.code,
      'billing-mail-not-configured');
  } finally {
    await sql`insert into instance_setting(key, value) values ('mail.smtp', ${JSON.stringify(savedMail)}::jsonb)
      on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(t.systemDb);
  }
  const { reader, subscription } = await activeWorkspace('Mail retry success');
  await lapse(reader, subscription.id);
  const row = await billingRows(reader.workspaceId);
  const time = new Date(row.lapse_started_at!.getTime() + 3600_000);
  await runMaintenance(t.systemDb, time, process.env);
  assert.ok((await billingRows(reader.workspaceId)).grace_notified_at);
  assert.deepEqual((await mailRows(reader.workspaceId)).map(m => m.kind), ['billing-grace']);
});

test('a very late maintenance run skips the grace mail and sends only the paused notice', async () => {
  const { reader, subscription } = await activeWorkspace('Late run reader');
  await lapse(reader, subscription.id);
  const row = await billingRows(reader.workspaceId);
  await runMaintenance(t.systemDb, new Date(row.grace_ends_at!.getTime() + 3600_000), process.env);
  const after = await billingRows(reader.workspaceId);
  assert.ok(after.paused_at);
  assert.ok(after.grace_notified_at);
  assert.deepEqual((await mailRows(reader.workspaceId)).map(m => m.kind), ['billing-paused']);
});

test('turning billing on records the moment, comps admin workspaces, and gives existing workspaces a trial', async () => {
  await sql`delete from instance_setting where key = 'feature.billing' or key like 'billing.%'`.execute(t.systemDb);
  await saveBillingSettings(t.systemDb, { trialDays: 14, freeUntil: null }, null);
  const admin = await signedIn(t, 'Enable billing admin', { jobsEnabled: false });
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  const existing = await signedIn(t, 'Existing before billing', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${existing.userId}`.execute(t.systemDb);
  assert.equal((await sql`select 1 from workspace_billing where workspace_id = ${existing.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from instance_setting where key = 'billing.started_at'`.execute(t.systemDb)).rows.length, 0);

  const csrf = field(await admin.browser.get('/settings/instance'), 'csrf');
  const before = Date.now();
  const response = await admin.browser.post('/settings/instance', {
    signup: 'closed', billing: 'on', quotas: 'off', reader_schedules: 'off', packs: 'on',
    shared_prefetch: 'off', search_indexing: 'off', edition_mail: 'on',
  }, csrf);
  assert.equal(response.status, 303);
  const after = Date.now();
  const startedRaw = (await sql<{ value: string }>`select value #>> '{}' as value from instance_setting
    where key = 'billing.started_at'`.execute(t.systemDb)).rows[0]?.value;
  assert.ok(startedRaw, 'billing start moment recorded');
  const startedAt = new Date(startedRaw);
  assert.ok(startedAt.getTime() >= before - 1000 && startedAt.getTime() <= after + 1000);

  const adminSummary = (await loadWorkspaceBilling(t.systemDb, admin.workspaceId))!.summary;
  assert.equal(adminSummary.state, 'comped');
  assert.equal(adminSummary.canRun, true);
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${admin.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'hosted');
  const trialEnd = (await sql<{ trial_ends_at: Date }>`select trial_ends_at from workspace_billing
    where workspace_id = ${existing.workspaceId}`.execute(t.systemDb)).rows[0]!.trial_ends_at;
  assert.ok(Math.abs(trialEnd.getTime() - (startedAt.getTime() + 14 * DAY)) < 2000, 'existing workspace trial starts when billing is enabled');
  const existingSummary = (await loadWorkspaceBilling(t.systemDb, existing.workspaceId))!.summary;
  assert.equal(existingSummary.state, 'trial');
  assert.equal(existingSummary.canRun, true);
});

test('turning billing on during a free beta gives existing workspaces the free beta and comps admins', async () => {
  await sql`delete from instance_setting where key = 'feature.billing' or key like 'billing.%'`.execute(t.systemDb);
  const freeDate = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
  await saveBillingSettings(t.systemDb, { trialDays: 0, freeUntil: freeDate }, null);
  const admin = await signedIn(t, 'Free enable admin', { jobsEnabled: false });
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  const existing = await signedIn(t, 'Existing free beta', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${existing.userId}`.execute(t.systemDb);
  const csrf = field(await admin.browser.get('/settings/instance'), 'csrf');
  assert.equal((await admin.browser.post('/settings/instance', {
    signup: 'closed', billing: 'on', quotas: 'off', reader_schedules: 'off', packs: 'on',
    shared_prefetch: 'off', search_indexing: 'off', edition_mail: 'on',
  }, csrf)).status, 303);
  const existingSummary = (await loadWorkspaceBilling(t.systemDb, existing.workspaceId))!.summary;
  assert.equal(existingSummary.state, 'free_beta');
  assert.equal(existingSummary.canRun, true);
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${existing.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'hosted');
  const adminSummary = (await loadWorkspaceBilling(t.systemDb, admin.workspaceId))!.summary;
  assert.equal(adminSummary.state, 'comped');
  assert.equal(adminSummary.canRun, true);
});


test('turning billing on with no trial starts existing workspaces in grace, logs automatic admin comp, and sends free-period wording', async () => {
  await sql`delete from instance_setting where key = 'feature.billing' or key like 'billing.%'`.execute(t.systemDb);
  const admin = await signedIn(t, 'Fallback admin', { jobsEnabled: false });
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  const existing = await signedIn(t, 'Fallback existing', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${existing.userId}`.execute(t.systemDb);
  const csrf = field(await admin.browser.get('/settings/instance'), 'csrf');
  assert.equal((await admin.browser.post('/settings/instance', {
    signup: 'closed', billing: 'on', quotas: 'off', reader_schedules: 'off', packs: 'on',
    shared_prefetch: 'off', search_indexing: 'off', edition_mail: 'on',
  }, csrf)).status, 303);

  const existingSummary = (await loadWorkspaceBilling(t.systemDb, existing.workspaceId))!.summary;
  assert.equal(existingSummary.state, 'grace');
  assert.equal(existingSummary.canRun, true);
  const adminSummary = (await loadWorkspaceBilling(t.systemDb, admin.workspaceId))!.summary;
  assert.equal(adminSummary.state, 'comped');
  assert.equal(adminSummary.canRun, true);
  const actions = (await sql<{ action: string; source: string; note: string | null; actor_user_id: string | null }>`
    select action, source, note, actor_user_id from admin_action
    where target_user_id = ${admin.userId} and action = 'billing_comp'`.execute(t.systemDb)).rows;
  assert.equal(actions.length, 1, 'automatic admin comp is logged once');
  assert.ok(actions[0]!.source === 'cli' || actions[0]!.source === 'console');
  assert.match(actions[0]!.note ?? '', /automatic: instance admin/i);
  assert.equal(actions[0]!.actor_user_id, null);
  assert.match(await admin.browser.get('/admin'), /automatic: instance admin/i);

  await runMaintenance(t.systemDb, new Date(Date.now() + 3600_000), process.env);
  const mails = await drainMail();
  assert.equal(mails.messages.length, 1);
  assert.match(mails.messages[0]!.header('Subject') ?? '', /free period has ended/i);
  assert.match(mails.messages[0]!.text, /The free period for your Lightcone Forest workspace has ended/);
  assert.match(mails.messages[0]!.text, /Subscribe: https:\/\/forest\.example\.test\/settings\/billing/);
  assert.doesNotMatch(mails.messages[0]!.text, /could not collect|Payment failed/i);
  assert.match(mails.messages[0]!.html, /<strong>/);

  // Later maintenance/ensure passes must not log the automatic comp again.
  await runMaintenance(t.systemDb, new Date(Date.now() + 7200_000), process.env);
  const again = (await sql<{ n: number }>`select count(*)::int as n from admin_action
    where target_user_id = ${admin.userId} and action = 'billing_comp'`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(again, 1);
});

test('a workspace with no verified recipient records one error and advances; non-mail errors count separately', async () => {
  const { reader, subscription } = await activeWorkspace('No recipient reader');
  await sql`update login_identity set email_verified_at = null where user_id = ${reader.userId}`.execute(t.systemDb);
  await lapse(reader, subscription.id);
  const row = await billingRows(reader.workspaceId);
  const time = new Date(row.lapse_started_at!.getTime() + 3600_000);
  const first = await runBillingMaintenance(t.systemDb, time, process.env);
  assert.equal(first.mailFailures, 0);
  assert.equal(first.otherErrors, 0);
  assert.ok((await billingRows(reader.workspaceId)).grace_notified_at, 'step advances with no recipient');
  assert.deepEqual(await mailRows(reader.workspaceId), []);
  const noRecipientErrors = (await sql<{ n: number }>`select count(*)::int as n from error_event
    where place = 'billing:mail' and code = 'billing-mail-no-recipient'`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(noRecipientErrors, 1, 'recorded once, not thrown every hour');
  await runBillingMaintenance(t.systemDb, time, process.env);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from error_event
    where place = 'billing:mail' and code = 'billing-mail-no-recipient'`.execute(t.systemDb)).rows[0]!.n, 1,
    'running again at the same point records nothing more');

  const dbError = await activeWorkspace('DB error reader');
  await lapse(dbError.reader, dbError.subscription.id);
  const dbRow = await billingRows(dbError.reader.workspaceId);
  const admin = new Client({
    host: t.config.host, port: t.config.port, user: t.config.admin.user,
    password: t.config.admin.password, database: t.name,
  });
  await admin.connect();
  try {
    await admin.query(`create or replace function lf.test_fail_mail_insert() returns trigger language plpgsql as $$
      begin raise exception 'simulated mail insert failure'; end $$`);
    await admin.query(`create trigger test_fail_mail_insert before insert on lf.mail_send
      for each row execute function lf.test_fail_mail_insert()`);
    const failed = await runBillingMaintenance(t.systemDb, new Date(dbRow.lapse_started_at!.getTime() + 3600_000), process.env);
    assert.equal(failed.otherErrors, 1, 'database failure counted separately from mail failures');
    assert.equal(failed.mailFailures, 0);
    assert.equal((await billingRows(dbError.reader.workspaceId)).grace_notified_at, null, 'transaction rolled back');
    assert.equal((await sql<{ code: string }>`select code from error_event
      where place = 'billing:maintenance'`.execute(t.systemDb)).rows[0]?.code, 'billing-maintenance-error');
  } finally {
    await admin.query(`drop trigger if exists test_fail_mail_insert on lf.mail_send`).catch(() => {});
    await admin.query(`drop function if exists lf.test_fail_mail_insert()`).catch(() => {});
    await admin.end().catch(() => {});
  }
  const retried = await runBillingMaintenance(t.systemDb, new Date(dbRow.lapse_started_at!.getTime() + 3600_000), process.env);
  assert.equal(retried.otherErrors, 0);
  assert.equal(retried.mailFailures, 0);
  assert.ok((await billingRows(dbError.reader.workspaceId)).grace_notified_at);
});

test('deletion-time Stripe check rescues a newer active subscription found by customer id', { timeout: 60000 }, async () => {
  const { reader, customerId, subscription: stored } = await activeWorkspace('Customer rescue reader');
  await sql`update workspace_billing set subscription_status = 'canceled',
    subscription_ended_at = now() - interval '1 hour',
    lapse_started_at = now() - interval '10 days', grace_ends_at = now() - interval '9 days',
    grace_notified_at = now() - interval '10 days', paused_at = now() - interval '9 days',
    deletion_warned_at = now() - interval '2 days', deletion_due_at = now() - interval '1 hour'
    where workspace_id = ${reader.workspaceId}`.execute(t.systemDb);
  fake.setSubscription(stored.id, { status: 'canceled' });
  const newer = fake.addSubscription({ customer: customerId, status: 'active', metadata: { workspace_id: reader.workspaceId } });
  assert.notEqual(newer.id, stored.id);
  const result = await runBillingMaintenance(t.systemDb, new Date(), process.env);
  assert.equal(result.deletions, 0);
  assert.equal((await sql`select 1 from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows.length, 1,
    'workspace rescued by the unlinked newer subscription');
  const row = await billingRows(reader.workspaceId);
  assert.equal(row.subscription_status, 'active');
  const live = (await sql<{ subscription_id: string }>`select subscription_id from workspace_billing
    where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(live.subscription_id, newer.id);
});
