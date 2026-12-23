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


const gatedBefore = (gate: Promise<void>) => ({ fetchFn: async (...args: Parameters<typeof fetch>) => { await gate; return fetch(...args); } });
async function waitSeq(workspaceId: string, n: number) {
  for (let i = 0; i < 200; i++) { if (Number((await row(workspaceId)).sync_seq) >= n) return; await new Promise(r => setTimeout(r, 25)); }
  throw new Error('seq not reached');
}
const events = async () => (await sql<{ id: string }>`select id from stripe_event`.execute(t.systemDb)).rows.map(r => r.id);

// V1 (swapped snapshot order: Stripe serves a later reservation an older state than an earlier
// one) is intentionally not a failing test. The stale snapshot stays until the change's own webhook
// arrives and corrects it; see ARCHITECTURE.md §8. V2 below tests that convergence.
test('V2 same swap, but the recovery emits its own event (as Stripe does): converges', async () => {
  const { reader, subscription } = await activeWorkspace('V2 reader');
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const base = (await row(reader.workspaceId)).sync_seq;
  fake.setSubscription(subscription.id, { status: 'past_due' });
  const a = handleStripeWebhook(t.systemDb, { ...signed({ id: 'evt_fake_v2_a', type: 'customer.subscription.updated', data: { object: { id: subscription.id } } }), fetchOptions: gatedBefore(gate) });
  await waitSeq(reader.workspaceId, Number(base) + 1);
  await handleStripeWebhook(t.systemDb, signed({ id: 'evt_fake_v2_b', type: 'customer.subscription.updated', data: { object: { id: subscription.id } } }));
  fake.setSubscription(subscription.id, { status: 'active' });
  const c = await handleStripeWebhook(t.systemDb, signed({ id: 'evt_fake_v2_c', type: 'invoice.paid', data: { object: { subscription: subscription.id } } }));
  release(); await a;
  const fin = await row(reader.workspaceId);
  console.log('V2 C', JSON.stringify(c.body), 'final', fin.subscription_status);
  assert.equal(fin.subscription_status, 'active');
});

test('V3 event ids: failed fetch not recorded; superseded and ignored recorded; replay of each is a no-op', async () => {
  const { reader, customerId, subscription: sub1 } = await activeWorkspace('V3 reader');
  // failed fetch
  fake.failNext.push({ status: 503, code: 'api_error' });
  const f = await postWebhook(reader.app, { id: 'evt_fake_v3_fail', type: 'customer.subscription.updated', data: { object: { id: sub1.id } } });
  assert.equal(f.status, 500);
  assert.ok(!(await events()).includes('evt_fake_v3_fail'));
  // superseded
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const base = (await row(reader.workspaceId)).sync_seq;
  const a = handleStripeWebhook(t.systemDb, { ...signed({ id: 'evt_fake_v3_a', type: 'customer.subscription.updated', data: { object: { id: sub1.id } } }), fetchOptions: gatedBefore(gate) });
  await waitSeq(reader.workspaceId, Number(base) + 1);
  const b = await handleStripeWebhook(t.systemDb, signed({ id: 'evt_fake_v3_b', type: 'customer.subscription.updated', data: { object: { id: sub1.id } } }));
  release(); const ar = await a;
  console.log('V3 a', JSON.stringify(ar.body), 'b', JSON.stringify(b.body));
  assert.ok((await events()).includes('evt_fake_v3_a'));
  // retry of failed event now applies and records
  const retry = await handleStripeWebhook(t.systemDb, signed({ id: 'evt_fake_v3_fail', type: 'customer.subscription.updated', data: { object: { id: sub1.id } } }));
  assert.equal(retry.status, 200);
  assert.ok((await events()).includes('evt_fake_v3_fail'));
  // ignored: late event for an old subscription
  const sub2 = fake.addSubscription({ customer: customerId, status: 'active', metadata: { workspace_id: reader.workspaceId } });
  await postWebhook(reader.app, { id: 'evt_fake_v3_new', type: 'customer.subscription.created', data: { object: { id: sub2.id, customer: customerId } } });
  fake.setSubscription(sub1.id, { status: 'canceled' });
  const old = await handleStripeWebhook(t.systemDb, signed({ id: 'evt_fake_v3_old', type: 'customer.subscription.deleted', data: { object: { id: sub1.id, customer: customerId } } }));
  console.log('V3 old', JSON.stringify(old.body));
  assert.ok((await events()).includes('evt_fake_v3_old'));
  assert.equal((await row(reader.workspaceId)).subscription_id, sub2.id);
  // replay no-ops
  fake.setSubscription(sub2.id, { status: 'past_due' });
  const rp = await handleStripeWebhook(t.systemDb, signed({ id: 'evt_fake_v3_a', type: 'customer.subscription.updated', data: { object: { id: sub2.id } } }));
  assert.equal((rp.body as any).replay, true);
  assert.equal((await row(reader.workspaceId)).subscription_status, 'active');
});

test('V4 duplicate of an in-flight event while a different event applies in between: final = latest Stripe state', async () => {
  const { reader, subscription } = await activeWorkspace('V4 reader');
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const base = (await row(reader.workspaceId)).sync_seq;
  fake.setSubscription(subscription.id, { status: 'past_due' });
  const ev = { id: 'evt_fake_v4', type: 'invoice.payment_failed', data: { object: { subscription: subscription.id } } };
  const d1 = handleStripeWebhook(t.systemDb, { ...signed(ev), fetchOptions: gatedBefore(gate) });
  await waitSeq(reader.workspaceId, Number(base) + 1);
  fake.setSubscription(subscription.id, { status: 'active' });
  await handleStripeWebhook(t.systemDb, signed({ id: 'evt_fake_v4_paid', type: 'invoice.paid', data: { object: { subscription: subscription.id } } }));
  const d2 = await handleStripeWebhook(t.systemDb, signed(ev)); // duplicate of in-flight d1, not yet recorded
  release(); const r1 = await d1;
  const fin = await row(reader.workspaceId);
  console.log('V4 d1', JSON.stringify(r1.body), 'd2', JSON.stringify(d2.body), 'final', fin.subscription_status);
  assert.equal(fin.subscription_status, 'active');
});
import { billingRunCheck } from '../src/billing/state.ts';
test('P1 a run check on a started instance does not take the global billing-start lock or sweep every workspace', { timeout: 60000 }, async () => {
  const { reader } = await activeWorkspace('P1 reader');
  await billingRunCheck(t.systemDb, reader.workspaceId); // billing.started_at is now recorded
  const lock = await t.systemPool.connect();
  await lock.query('begin');
  await lock.query('select pg_advisory_xact_lock(5151, 15)'); // the instance-wide billing-start lock
  try {
    const started = Date.now();
    const result = await Promise.race([
      billingRunCheck(t.systemDb, reader.workspaceId).then(() => 'done'),
      new Promise<string>(resolve => setTimeout(() => resolve('blocked'), 2000)),
    ]);
    console.log('P1 run check', result, 'after', Date.now() - started, 'ms');
    assert.equal(result, 'done', 'P1 FINDING: every run check queues behind the instance-wide lock and re-sweeps all workspaces');
  } finally {
    await lock.query('rollback'); lock.release();
  }
});
