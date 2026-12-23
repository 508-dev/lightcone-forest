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

test('R1 concurrent events: stale fetch committed last overwrites newer state', async () => {
  const { reader, subscription } = await activeWorkspace('R1 reader');
  const config = stripeConfig(process.env).config!;
  fake.setSubscription(subscription.id, { status: 'past_due' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const stale = (async () => {
    const raw = JSON.stringify({ id: 'evt_fake_r1_a', type: 'invoice.payment_failed', data: { object: { subscription: subscription.id } } });
    return handleStripeWebhook(t.systemDb, {
      rawBody: raw, signature: signStripePayload(raw, Math.floor(Date.now() / 1000), WEBHOOK),
      fetchOptions: { fetchFn: async (...args: Parameters<typeof fetch>) => { const res = await fetch(...args); await gate; return res; } },
    });
  })();
  await new Promise(r => setTimeout(r, 300)); // A has fetched 'past_due'
  fake.setSubscription(subscription.id, { status: 'active' });
  const raw = JSON.stringify({ id: 'evt_fake_r1_b', type: 'invoice.paid', data: { object: { subscription: subscription.id } } });
  const b = await handleStripeWebhook(t.systemDb, { rawBody: raw, signature: signStripePayload(raw, Math.floor(Date.now() / 1000), WEBHOOK) });
  assert.equal(b.status, 200);
  assert.equal((await row(reader.workspaceId)).subscription_status, 'active');
  release();
  await stale;
  const final = await row(reader.workspaceId);
  console.log('R1 final status (Stripe says active):', final.subscription_status, 'lapse_started_at:', final.lapse_started_at, 'plan', await planOf(reader.workspaceId));
  assert.equal(final.subscription_status, 'active', 'R1 FINDING: stale event moved state backwards');
});

test('R2 late event for an OLD subscription of the same customer moves state backwards', async () => {
  const { reader, customerId, subscription: sub1 } = await activeWorkspace('R2 reader');
  const sub2 = fake.addSubscription({ customer: customerId, status: 'active', metadata: { workspace_id: reader.workspaceId } });
  await postWebhook(reader.app, { id: 'evt_fake_r2_new', type: 'customer.subscription.created', data: { object: { id: sub2.id, customer: customerId } } });
  assert.equal((await row(reader.workspaceId)).subscription_id, sub2.id);
  fake.setSubscription(sub1.id, { status: 'canceled' });
  const r = await postWebhook(reader.app, { id: 'evt_fake_r2_old', type: 'customer.subscription.deleted', data: { object: { id: sub1.id, customer: customerId } } });
  assert.equal(r.status, 200);
  const final = await row(reader.workspaceId);
  console.log('R2 final:', final.subscription_id, final.subscription_status, final.lapse_started_at, await planOf(reader.workspaceId));
  assert.equal(final.subscription_id, sub2.id, 'R2 FINDING: old subscription replaced the current one');
  assert.equal(final.subscription_status, 'active');
});

test('R3 comp then Stripe cancel event re-writes ids/lapse on a comped workspace', async () => {
  const { reader, customerId, subscription } = await activeWorkspace('R3 reader');
  const res = await setWorkspaceComp(t.systemDb, reader.workspaceId, true, { actorUserId: reader.userId });
  assert.ok(res.ok);
  assert.equal((await row(reader.workspaceId)).subscription_id, null);
  const job = (await sql<{ payload: { action?: string } }>`select j.payload from graphile_worker._private_jobs j
    join graphile_worker._private_tasks k on k.id = j.task_id where k.identifier = 'billing_cleanup'`.execute(t.systemDb)).rows[0]!;
  assert.equal(job.payload.action, 'comp');
  await runBillingCleanupJob(t.systemDb, job.payload);
  assert.equal(fake.customers.get(customerId)?.deleted, undefined, 'comp keeps the customer');
  // Stripe then sends the deleted event for the cancelled subscription
  const r = await postWebhook(reader.app, { id: 'evt_fake_r3', type: 'customer.subscription.deleted', data: { object: { id: subscription.id, customer: customerId, metadata: { workspace_id: reader.workspaceId } } } });
  assert.equal(r.status, 200);
  const final = await row(reader.workspaceId);
  console.log('R3 final:', { cust: final.customer_id, sub: final.subscription_id, status: final.subscription_status, lapse: final.lapse_started_at, comped: final.comped_at, plan: await planOf(reader.workspaceId) });
  assert.equal(final.customer_id, customerId, 'comp keeps the customer id; late event does not overwrite it');
  assert.equal(final.subscription_id, null, 'late event does not write a subscription id back onto a comped workspace');
  assert.equal(final.subscription_status, null);
  assert.equal(final.lapse_started_at, null);
  assert.equal(await planOf(reader.workspaceId), 'hosted', 'R3 FINDING: comped plan reset to default');
});

test('R4 incomplete subscription (abandoned 3DS) starts grace for a never-paid workspace', async () => {
  const reader = await signedIn(t, 'R4 reader', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${reader.userId}`.execute(t.systemDb);
  await reader.browser.post('/settings/billing/subscribe', { price: 'monthly' }, reader.csrf);
  const customerId = (await row(reader.workspaceId)).customer_id;
  const sub = fake.addSubscription({ customer: customerId, status: 'incomplete', metadata: { workspace_id: reader.workspaceId } });
  await postWebhook(reader.app, { id: 'evt_fake_r4', type: 'customer.subscription.created', data: { object: { id: sub.id, customer: customerId } } });
  const final = await row(reader.workspaceId);
  const view = await loadWorkspaceBilling(t.systemDb, reader.workspaceId);
  console.log('R4:', final.subscription_status, final.lapse_started_at, view!.summary.state, view!.summary.canRun);
  assert.notEqual(view!.summary.state, 'grace', 'R4 FINDING: never-paid workspace entered grace (editions allowed)');
});

test('R5 mail cap drops lapse mails permanently while the step marker is still set', async () => {
  const readers = [];
  for (let i = 0; i < 4; i++) { const { reader, subscription } = await activeWorkspace(`R5 reader ${i}`); readers.push({ reader, subscription }); }
  for (const { reader, subscription } of readers) await lapse(reader, subscription.id);
  const env = { ...process.env, LF_MAIL_GLOBAL_HOURLY_LIMIT: '2' };
  const result = await runBillingMaintenance(t.systemDb, new Date(), env);
  const mails = (await sql<{ n: number }>`select count(*)::int as n from mail_send where kind = 'billing-grace'`.execute(t.systemDb)).rows[0]!.n;
  const notified = (await sql<{ n: number }>`select count(*)::int as n from workspace_billing where grace_notified_at is not null`.execute(t.systemDb)).rows[0]!.n;
  // second run: does it retry?
  await runBillingMaintenance(t.systemDb, new Date(Date.now() + 1000), env);
  const mails2 = (await sql<{ n: number }>`select count(*)::int as n from mail_send where kind = 'billing-grace'`.execute(t.systemDb)).rows[0]!.n;
  console.log('R5 result', result, 'mails queued', mails, 'workspaces marked notified', notified, 'after rerun', mails2);
  assert.equal(mails2, notified, 'R5 FINDING: some workspaces marked notified but never mailed');
});

test('R6 recovery between the deletion decision and the deletion is ignored (workspace deleted although paid)', { timeout: 60000 }, async () => {
  const A = await activeWorkspace('R6 A');
  const B = await activeWorkspace('R6 B');
  // A: due for deletion now.
  await sql`update workspace_billing set subscription_status='past_due', lapse_started_at = now() - interval '10 days',
    grace_ends_at = now() - interval '9 days', grace_notified_at = now() - interval '10 days', paused_at = now() - interval '9 days',
    deletion_warned_at = now() - interval '2 days', deletion_due_at = now() - interval '1 hour' where workspace_id = ${A.reader.workspaceId}`.execute(t.systemDb);
  await lapse(B.reader, B.subscription.id); // B needs a grace mail in the same run
  const lock = await t.systemPool.connect();
  await lock.query(`select pg_advisory_lock(hashtextextended('mail:global:billing-grace', 58))`);
  const maintenance = runBillingMaintenance(t.systemDb, new Date(), { ...process.env });
  await new Promise(r => setTimeout(r, 1500)); // decision for A taken; mail for B blocked
  // payment arrives for A
  fake.setSubscription(A.subscription.id, { status: 'active' });
  const raw = JSON.stringify({ id: 'evt_fake_r6', type: 'invoice.paid', data: { object: { subscription: A.subscription.id } } });
  const rec = await handleStripeWebhook(t.systemDb, { rawBody: raw, signature: signStripePayload(raw, Math.floor(Date.now() / 1000), WEBHOOK) });
  assert.equal(rec.status, 200);
  assert.equal((await row(A.reader.workspaceId)).subscription_status, 'active');
  await lock.query(`select pg_advisory_unlock(hashtextextended('mail:global:billing-grace', 58))`);
  lock.release();
  const result = await maintenance;
  const stillThere = (await sql`select 1 from workspace where id = ${A.reader.workspaceId}`.execute(t.systemDb)).rows.length;
  console.log('R6 result', result, 'workspace A still exists:', stillThere);
  assert.equal(stillThere, 1, 'R6 FINDING: a recovered (paid) workspace was deleted');
});

test('R7 newer Stripe API shapes: invoice without top-level subscription; subscription without current_period_end', async () => {
  const { reader, subscription } = await activeWorkspace('R7 reader');
  fake.setSubscription(subscription.id, { status: 'past_due' });
  const r = await postWebhook(reader.app, { id: 'evt_fake_r7', type: 'invoice.payment_failed',
    data: { object: { id: 'in_fake_r7', parent: { subscription_details: { subscription: subscription.id } } } } });
  console.log('R7 status', r.status, await r.json(), 'db status', (await row(reader.workspaceId)).subscription_status);
  assert.equal((await row(reader.workspaceId)).subscription_status, 'past_due', 'R7 FINDING: invoice event in new API shape ignored');
});

test('R8 a stalled response body is not covered by the timeout', { timeout: 20000 }, async () => {
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"id":"sub_x","sta'); /* never ends */ });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  const config = { ...stripeConfig(process.env).config!, apiBase: `http://127.0.0.1:${port}` };
  const started = Date.now();
  const outcome = await Promise.race([
    fetchStripeSubscription(config, 'sub_x', { timeoutMs: 300 }).then(() => 'resolved', e => `rejected:${e.code}`),
    new Promise(r => setTimeout(() => r('HUNG past 3s'), 3000)),
  ]);
  console.log('R8 outcome', outcome, Date.now() - started, 'ms');
  server.closeAllConnections(); server.close();
  assert.match(String(outcome), /^rejected:stripe-timeout/, 'R8 FINDING: body stall not covered by timeout');
});

test('R9 concurrent duplicate deliveries of one event apply once', async () => {
  const { reader, subscription } = await activeWorkspace('R9 reader');
  fake.setSubscription(subscription.id, { status: 'past_due' });
  fake.delayMs = 150;
  const raw = JSON.stringify({ id: 'evt_fake_r9', type: 'invoice.payment_failed', data: { object: { subscription: subscription.id } } });
  const sig = signStripePayload(raw, Math.floor(Date.now() / 1000), WEBHOOK);
  const results = await Promise.all(Array.from({ length: 6 }, () => handleStripeWebhook(t.systemDb, { rawBody: raw, signature: sig })));
  fake.delayMs = 0;
  const final = await row(reader.workspaceId);
  const stored = (await sql`select 1 from stripe_event where id='evt_fake_r9'`.execute(t.systemDb)).rows.length;
  console.log('R9 results', JSON.stringify(results.map(r => r.body)), 'final status', final.subscription_status, 'events stored', stored);
  assert.ok(results.every(r => r.status === 200));
  assert.equal(final.subscription_status, 'past_due', 'R9 FINDING: concurrent duplicate deliveries applied nothing');
  assert.equal(stored, 1);
});

test('R10 webhook edge cases', async () => {
  const { reader } = await activeWorkspace('R10 reader');
  const post = (raw: string, sig: string | undefined, extra: Record<string,string> = {}) => reader.app.request('/api/v1/stripe/webhook', { method: 'POST', headers: { ...(sig ? { 'stripe-signature': sig } : {}), ...extra }, body: raw });
  const raw = JSON.stringify({ id: 'evt_fake_r10', type: 'ping.something', data: { object: {} } });
  const t0 = Math.floor(Date.now() / 1000);
  const good = signStripePayload(raw, t0, WEBHOOK);
  const out: Record<string, number> = {};
  out.good_unknown_type = (await post(raw, good)).status;
  out.no_header = (await post(raw, undefined)).status;
  out.garbage_header = (await post(raw, 'garbage')).status;
  out.empty_v1 = (await post(raw, `t=${t0},v1=`)).status;
  out.odd_hex = (await post(raw, `t=${t0},v1=zz`)).status;
  out.two_t = (await post(raw, good + `,t=${t0 + 1}`)).status;
  out.future_ts = (await post(raw, signStripePayload(raw, t0 + 400, WEBHOOK))).status;
  out.old_ts = (await post(raw, signStripePayload(raw, t0 - 400, WEBHOOK))).status;
  out.within_ts = (await post(raw, signStripePayload(raw, t0 - 250, WEBHOOK))).status;
  out.v0_only = (await post(raw, `t=${t0},v0=${good.split('v1=')[1]}`)).status;
  out.sig_uppercase_hex = (await post(raw, `t=${t0},v1=${good.split('v1=')[1]!.toUpperCase()}`)).status;
  out.sig_bad_then_good = (await post(raw, `t=${t0},v1=${'0'.repeat(64)},v1=${good.split('v1=')[1]}`)).status;
  out.get = (await reader.app.request('/api/v1/stripe/webhook')).status;
  out.put = (await reader.app.request('/api/v1/stripe/webhook', { method: 'PUT', body: raw })).status;
  out.huge = (await post('x'.repeat(300 * 1024), good)).status;
  out.no_cookie_no_csrf_ok = out.good_unknown_type;
  const invalidJsonSigned = 'not json';
  out.signed_non_json = (await post(invalidJsonSigned, signStripePayload(invalidJsonSigned, t0, WEBHOOK))).status;
  // billing off -> 404
  await sql`delete from instance_setting where key='feature.billing'`.execute(t.systemDb);
  out.billing_off = (await post(raw, good)).status;
  console.log('R10', JSON.stringify(out));
});
