// Lapsed payment steps, recovery, free beta/trial settings and lapse mail (#34).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn } from './run-fixtures.ts';
import { field } from './ui-helpers.ts';
import { FakeStripe } from './fake-stripe.ts';
import { FakeSmtp } from './fake-smtp.ts';
import { signStripePayload, handleStripeWebhook } from '../src/billing/webhook.ts';
import { runBillingMaintenance } from '../src/billing/maintenance.ts';
import { setWorkspaceComp } from '../src/billing/actions.ts';
import { runBillingCleanupJob } from '../src/billing/cleanup.ts';
import { fetchStripeSubscription } from '../src/billing/stripe.ts';
import { stripeConfig } from '../src/billing/config.ts';
import { createServer } from 'node:http';
import { BillingRunError, loadWorkspaceBilling } from '../src/billing/state.ts';
import { BillingSettingsError, DEFAULT_BILLING_SETTINGS, loadBillingSettings, saveBillingSettings } from '../src/billing/settings.ts';
import { runMaintenance } from '../src/operations/maintenance.ts';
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


function row(workspaceId: string) {
  return sql<any>`select * from workspace_billing where workspace_id = ${workspaceId}`.execute(t.systemDb).then(r => r.rows[0]);
}
const planOf = async (workspaceId: string) => (await sql<{ plan: string }>`select plan from workspace where id = ${workspaceId}`.execute(t.systemDb)).rows[0]?.plan;


const gated = (gate: Promise<void>) => ({ fetchFn: async (...args: Parameters<typeof fetch>) => { const res = await fetch(...args); await gate; return res; } });
const signed = (obj: unknown) => { const raw = JSON.stringify(obj); return { rawBody: raw, signature: signStripePayload(raw, Math.floor(Date.now() / 1000), WEBHOOK) }; };

test('H1 an ignored newer reservation (late event for an older subscription) discards an in-flight valid sync', async () => {
  const { reader, customerId, subscription: sub1 } = await activeWorkspace('H1 reader');
  const sub2 = fake.addSubscription({ customer: customerId, status: 'active', metadata: { workspace_id: reader.workspaceId } });
  const r0 = await postWebhook(reader.app, { id: 'evt_fake_h1_new', type: 'customer.subscription.created', data: { object: { id: sub2.id, customer: customerId } } });
  assert.equal(r0.status, 200);
  assert.equal((await row(reader.workspaceId)).subscription_id, sub2.id);
  fake.setSubscription(sub1.id, { status: 'canceled' });
  // X: payment failed on the CURRENT subscription; its fetch (past_due) is held open.
  fake.setSubscription(sub2.id, { status: 'past_due' });
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const x = handleStripeWebhook(t.systemDb, { ...signed({ id: 'evt_fake_h1_x', type: 'invoice.payment_failed', data: { object: { subscription: sub2.id } } }), fetchOptions: gated(gate) });
  await new Promise(r => setTimeout(r, 300));
  // Y: a late deleted event for the OLD subscription: reserves a newer sequence, then is ignored.
  const y = await handleStripeWebhook(t.systemDb, signed({ id: 'evt_fake_h1_y', type: 'customer.subscription.deleted', data: { object: { id: sub1.id, customer: customerId } } }));
  assert.equal(y.status, 200);
  release();
  const xr = await x;
  const final = await row(reader.workspaceId);
  console.log('H1 X result', JSON.stringify(xr.body), 'final status', final.subscription_status, 'sub', final.subscription_id === sub2.id ? 'sub2' : 'other', 'lapse', final.lapse_started_at);
  assert.equal(final.subscription_status, 'past_due', 'H1 FINDING: valid sync for the current subscription was dropped');
});

test('H2 concurrent duplicate deliveries of ONE event: is the state actually applied?', async () => {
  const { reader, subscription } = await activeWorkspace('H2 reader');
  fake.setSubscription(subscription.id, { status: 'past_due' });
  fake.delayMs = 150;
  const ev = signed({ id: 'evt_fake_h2', type: 'invoice.payment_failed', data: { object: { subscription: subscription.id } } });
  const results = await Promise.all(Array.from({ length: 6 }, () => handleStripeWebhook(t.systemDb, ev)));
  fake.delayMs = 0;
  const final = await row(reader.workspaceId);
  console.log('H2 results', JSON.stringify(results.map(r => r.body)), 'final status', final.subscription_status);
  assert.equal(final.subscription_status, 'past_due', 'H2 FINDING: duplicate concurrent delivery applied nothing');
});

test('H3 newer reservation whose fetch fails: handler returns 500 (retry) and the stale sync is dropped; retry recovers', async () => {
  const { reader, subscription } = await activeWorkspace('H3 reader');
  fake.setSubscription(subscription.id, { status: 'past_due' });
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const x = handleStripeWebhook(t.systemDb, { ...signed({ id: 'evt_fake_h3_x', type: 'invoice.payment_failed', data: { object: { subscription: subscription.id } } }), fetchOptions: gated(gate) });
  await new Promise(r => setTimeout(r, 300));
  fake.failNext.push({ status: 503, code: 'api_error' });
  const yEvent = { id: 'evt_fake_h3_y', type: 'customer.subscription.updated', data: { object: { id: subscription.id } } };
  const yRes = await postWebhook(reader.app, yEvent);
  console.log('H3 Y http status', yRes.status);
  release(); const xr = await x;
  console.log('H3 X', JSON.stringify(xr.body), 'status after', (await row(reader.workspaceId)).subscription_status);
  assert.equal(yRes.status, 500, 'failed fetch must be non-2xx so Stripe retries');
  const retry = await postWebhook(reader.app, yEvent);
  assert.equal(retry.status, 200);
  assert.equal((await row(reader.workspaceId)).subscription_status, 'past_due', 'retry applies');
});

test('H4 comp keeps the Stripe customer but drops its id: later deletion cannot delete the customer', async () => {
  const { reader, customerId, subscription } = await activeWorkspace('H4 reader');
  await setWorkspaceComp(t.systemDb, reader.workspaceId, true, { actorUserId: reader.userId });
  await runBillingCleanupJob(t.systemDb, { workspaceId: reader.workspaceId, customerId, subscriptionId: subscription.id, action: 'comp' });
  assert.equal(fake.customers.get(customerId)?.deleted, undefined, 'customer kept by comp');
  console.log('H4 db customer_id after comp:', (await row(reader.workspaceId)).customer_id);
  await sql`delete from graphile_worker._private_jobs`.execute(t.systemDb);
  const { deleteAccount } = await import('../src/account/delete.ts');
  const out = await deleteAccount(t.systemDb, reader.userId, {});
  console.log('H4 delete outcome', JSON.stringify(out));
  const jobs = (await sql<{ payload: any }>`select payload from graphile_worker._private_jobs j join graphile_worker._private_tasks k on k.id = j.task_id where k.identifier = 'billing_cleanup'`.execute(t.systemDb)).rows;
  console.log('H4 cleanup jobs after delete', JSON.stringify(jobs.map(j => j.payload)));
  assert.ok(jobs.some(j => j.payload.customerId === customerId), 'H4 FINDING: no job will delete the retained Stripe customer');
});

test('H5 billing re-enabled after an off period: workspace created while off is blocked with no grace/trial', async () => {
  await activeWorkspace('H5 seed'); // starts billing (billing.started_at set)
  const off = process.env.LF_BILLING; process.env.LF_BILLING = 'off';
  const late = await signedIn(t, 'H5 late', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${late.userId}`.execute(t.systemDb);
  if (off === undefined) delete process.env.LF_BILLING; else process.env.LF_BILLING = off;
  const view = await loadWorkspaceBilling(t.systemDb, late.workspaceId);
  console.log('H5 state', view!.summary.state, view!.summary.canRun);
  assert.notEqual(view!.summary.state, 'not_subscribed', 'H5 FINDING: blocked immediately');
});

test('H6 grace mail wording for a workspace that never paid (first enable / expired beta)', async () => {
  const { billingGraceContent } = await import('../src/mail/templates.ts');
  const c = billingGraceContent(new Date(Date.now() + 14 * DAY), 'https://forest.example.test/settings/billing');
  console.log('H6 grace mail:', c.text.split('\n')[0]);
  assert.doesNotMatch(c.text, /could not collect/i, 'H6 FINDING: says a payment failed');
});

test('H7 burst of 25 distinct concurrent events: finishes, final state matches Stripe, no 5xx', { timeout: 60000 }, async () => {
  const { reader, subscription } = await activeWorkspace('H7 reader');
  fake.setSubscription(subscription.id, { status: 'past_due' });
  fake.delayMs = 100;
  const t0 = Date.now();
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => handleStripeWebhook(t.systemDb, signed({ id: `evt_fake_h7_${i}`, type: i % 2 ? 'invoice.payment_failed' : 'customer.subscription.updated', data: { object: i % 2 ? { subscription: subscription.id } : { id: subscription.id } } }))));
  fake.delayMs = 0;
  const bodies = results.map(r => JSON.stringify(r.body));
  const counts = bodies.reduce((m: any, b) => (m[b] = (m[b] ?? 0) + 1, m), {});
  console.log('H7', Date.now() - t0, 'ms', JSON.stringify(counts), 'final', (await row(reader.workspaceId)).subscription_status);
  assert.ok(results.every(r => r.status === 200));
  assert.equal((await row(reader.workspaceId)).subscription_status, 'past_due');
});

test('H8 operator comp between the deletion decision and the deletion stops the deletion (state recheck, no Stripe involved)', { timeout: 60000 }, async () => {
  const A = await activeWorkspace('H8 A');
  const B = await activeWorkspace('H8 B');
  await sql`update workspace_billing set subscription_status='past_due', lapse_started_at = now() - interval '10 days',
    grace_ends_at = now() - interval '9 days', grace_notified_at = now() - interval '10 days', paused_at = now() - interval '9 days',
    deletion_warned_at = now() - interval '2 days', deletion_due_at = now() - interval '1 hour' where workspace_id = ${A.reader.workspaceId}`.execute(t.systemDb);
  await lapse(B.reader, B.subscription.id);
  const lock = await t.systemPool.connect();
  await lock.query(`select pg_advisory_lock(hashtextextended('mail:global:billing-grace', 58))`);
  const maintenance = runBillingMaintenance(t.systemDb, new Date(), { ...process.env });
  await new Promise(r => setTimeout(r, 1500));
  const comp = await setWorkspaceComp(t.systemDb, A.reader.workspaceId, true, { actorUserId: A.reader.userId });
  assert.ok(comp.ok);
  await lock.query(`select pg_advisory_unlock(hashtextextended('mail:global:billing-grace', 58))`);
  lock.release();
  const result = await maintenance;
  const stillThere = (await sql`select 1 from workspace where id = ${A.reader.workspaceId}`.execute(t.systemDb)).rows.length;
  console.log('H8 result', JSON.stringify(result), 'A exists', stillThere);
  assert.equal(stillThere, 1);
});

test('M29 global cap 2 does not drop lapse mails: one run queues all four', async () => {
  const readers = [];
  for (let i = 0; i < 4; i++) {
    const { reader, subscription } = await activeWorkspace(`M29 reader ${i}`);
    readers.push({ reader, subscription });
  }
  for (const { reader, subscription } of readers) await lapse(reader, subscription.id);
  const env = { ...process.env, LF_MAIL_GLOBAL_HOURLY_LIMIT: '2' };
  const result = await runBillingMaintenance(t.systemDb, new Date(), env);
  const mails = (await sql<{ n: number }>`select count(*)::int as n from mail_send where kind = 'billing-grace'`.execute(t.systemDb)).rows[0]!.n;
  const notified = (await sql<{ n: number }>`select count(*)::int as n from workspace_billing where grace_notified_at is not null`.execute(t.systemDb)).rows[0]!.n;
  console.log('M29 result', JSON.stringify(result), 'mails', mails, 'notified', notified);
  assert.equal(mails, 4, 'all four lapse mails queued in one run');
  assert.equal(notified, 4, 'all four steps notified in one run');
  assert.equal(result.mailFailures, 0);
  assert.equal(result.otherErrors, 0);
});
