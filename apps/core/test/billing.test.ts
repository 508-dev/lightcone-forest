// Stripe billing (#34): off by default, Checkout, Portal, webhooks, signature/replay/ordering,
// comp, deletion cleanup and no secret leakage. All networks calls go to FakeStripe on loopback.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn } from './run-fixtures.ts';
import { field } from './ui-helpers.ts';
import { FakeStripe } from './fake-stripe.ts';
import {
  DEFAULT_STRIPE_API_BASE, redactStripeSecrets, stripeConfig, validateStripeApiBase,
} from '../src/billing/config.ts';
import {
  handleStripeWebhook, signStripePayload, verifyStripeSignature, STRIPE_WEBHOOK_MAX_BYTES,
} from '../src/billing/webhook.ts';
import { runBillingCleanupJob, runBillingCleanupTask } from '../src/billing/cleanup.ts';
import { startCheckout, setWorkspaceComp } from '../src/billing/actions.ts';
import { loadWorkspaceBilling } from '../src/billing/state.ts';
import {
  createStripeCustomer, StripeError, STRIPE_API_VERSION,
} from '../src/billing/stripe.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { exportAccount } from '../src/account/export.ts';
import { readZip } from '../src/archive/zip.ts';

let t: TestDb;
let fake: FakeStripe;

const SECRET = 'FAKE-STRIPE-SECRET-MARKER-NOT-REAL';
const WEBHOOK = 'FAKE-STRIPE-WEBHOOK-MARKER-NOT-REAL';
const MONTHLY = 'price_fake_monthly_not_a_real_price';
const YEARLY = 'price_fake_yearly_not_a_real_price';
const STRIPE_ENV_KEYS = [
  'LF_STRIPE_SECRET_KEY', 'LF_STRIPE_WEBHOOK_SECRET', 'LF_STRIPE_PRICE_MONTHLY',
  'LF_STRIPE_PRICE_YEARLY', 'LF_STRIPE_API_BASE', 'LF_BILLING', 'LF_DELETION_LEDGER_FILE',
];
const savedEnv = Object.fromEntries(STRIPE_ENV_KEYS.map(key => [key, process.env[key]]));

before(async () => {
  t = await setupTestDb();
  fake = new FakeStripe();
  await fake.listen();
});
after(async () => {
  if (fake) await fake.close();
  if (t) await teardownTestDb(t);
  for (const key of STRIPE_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

beforeEach(async () => {
  fake.reset();
  for (const key of STRIPE_ENV_KEYS) delete process.env[key];
  await sql`delete from instance_setting where key = 'feature.billing' or key like 'billing.%'`.execute(t.systemDb);
  await sql`delete from mail_send`.execute(t.systemDb);
  await sql`delete from stripe_event`.execute(t.systemDb);
  await sql`delete from graphile_worker._private_jobs`.execute(t.systemDb);
  await sql`delete from workspace`.execute(t.systemDb);
});

async function enableBilling(): Promise<void> {
  await sql`insert into instance_setting(key, value) values ('feature.billing', 'true'::jsonb)
    on conflict (key) do update set value = 'true'::jsonb`.execute(t.systemDb);
  process.env.LF_STRIPE_SECRET_KEY = SECRET;
  process.env.LF_STRIPE_WEBHOOK_SECRET = WEBHOOK;
  process.env.LF_STRIPE_PRICE_MONTHLY = MONTHLY;
  process.env.LF_STRIPE_PRICE_YEARLY = YEARLY;
  process.env.LF_STRIPE_API_BASE = fake.baseUrl;
}

let eventCounter = 0;
function eventFor(type: string, object: Record<string, unknown>, id?: string) {
  return { id: id ?? `evt_fake_${++eventCounter}`, object: 'event', type, data: { object } };
}

async function postWebhook(app: { request: (path: string, init?: RequestInit) => Promise<Response> | Response }, event: unknown,
  opts: { secret?: string; now?: Date; id?: string } = {}) {
  const raw = JSON.stringify(event);
  const now = opts.now ?? new Date();
  const signature = signStripePayload(raw, Math.floor(now.getTime() / 1000), opts.secret ?? WEBHOOK);
  return app.request('/api/v1/stripe/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: raw,
  });
}

async function activeWorkspace(name: string, status: 'active' | 'past_due' = 'active') {
  const reader = await signedIn(t, name, { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${reader.userId}`.execute(t.systemDb);
  const checkout = await reader.browser.post('/settings/billing/subscribe', { price: 'monthly' }, reader.csrf);
  assert.equal(checkout.status, 303);
  const billingRow = (await sql<{ customer_id: string }>`select customer_id from workspace_billing
    where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0];
  if (!billingRow) {
    const page = await reader.browser.get('/settings/billing');
    throw new Error(`No billing row after subscribe: location=${checkout.headers.get('location')} page=${page.slice(0, 800)}`);
  }
  const customerId = billingRow.customer_id;
  const periodEnd = new Date(Date.now() + 30 * 86400_000);
  const subscription = fake.addSubscription({
    customer: customerId, status, currentPeriodEnd: periodEnd,
    metadata: { workspace_id: reader.workspaceId },
  });
  const session = fake.checkoutSessions.at(-1)!;
  const completed = await postWebhook(reader.app, eventFor('checkout.session.completed', {
    id: session.id, subscription: subscription.id, customer: customerId,
    metadata: { workspace_id: reader.workspaceId },
  }));
  assert.equal(completed.status, 200);
  return { reader, customerId, subscription, periodEnd };
}

test('billing API base accepts HTTPS or loopback HTTP only and secrets can be redacted', () => {
  assert.equal(validateStripeApiBase(undefined), DEFAULT_STRIPE_API_BASE);
  assert.equal(validateStripeApiBase('https://api.stripe.com/'), 'https://api.stripe.com');
  assert.equal(validateStripeApiBase('http://127.0.0.1:47819/'), 'http://127.0.0.1:47819');
  assert.equal(validateStripeApiBase('http://localhost:12111'), 'http://localhost:12111');
  assert.equal(validateStripeApiBase('http://[::1]:12111'), 'http://[::1]:12111');
  for (const bad of ['http://api.stripe.com', 'http://example.test', 'ftp://127.0.0.1', 'https://user:pass@api.stripe.com',
    'https://api.stripe.com?x=1', 'https://api.stripe.com#frag', 'not a url']) {
    assert.throws(() => validateStripeApiBase(bad), /Stripe API base URL/, bad);
  }
  process.env.LF_STRIPE_SECRET_KEY = SECRET;
  process.env.LF_STRIPE_WEBHOOK_SECRET = WEBHOOK;
  try {
    assert.equal(redactStripeSecrets(`oops ${SECRET} and ${WEBHOOK}`, process.env), 'oops [redacted] and [redacted]');
  } finally {
    delete process.env.LF_STRIPE_SECRET_KEY;
    delete process.env.LF_STRIPE_WEBHOOK_SECRET;
  }
});

test('billing is off with no keys or with hosted mode off: nothing shows and nothing calls out', async () => {
  const reader = await signedIn(t, 'Billing off reader', { jobsEnabled: false });
  // Keys set but hosted billing feature off.
  process.env.LF_STRIPE_SECRET_KEY = SECRET;
  process.env.LF_STRIPE_WEBHOOK_SECRET = WEBHOOK;
  process.env.LF_STRIPE_PRICE_MONTHLY = MONTHLY;
  process.env.LF_STRIPE_API_BASE = fake.baseUrl;
  // No keys at all, with the feature on.
  for (const mode of ['keys-only', 'feature-only', 'neither'] as const) {
    if (mode === 'feature-only' || mode === 'neither') {
      delete process.env.LF_STRIPE_SECRET_KEY;
      delete process.env.LF_STRIPE_WEBHOOK_SECRET;
    }
    if (mode === 'feature-only') {
      await sql`insert into instance_setting(key, value) values ('feature.billing', 'true'::jsonb)
        on conflict (key) do update set value = 'true'::jsonb`.execute(t.systemDb);
    } else {
      await sql`delete from instance_setting where key = 'feature.billing'`.execute(t.systemDb);
    }
    assert.equal((await reader.browser.request('/settings/billing')).status, 404, `${mode}: route hidden`);
    const today = await reader.browser.get('/today');
    assert.doesNotMatch(today, /Billing|Payment failed|no active subscription/i, `${mode}: Today has no billing notice`);
    const nav = new JSDOM(today).window.document.querySelector('nav[aria-label="Main"]')?.textContent ?? '';
    assert.doesNotMatch(nav, /Billing/, `${mode}: no Billing nav link`);
    const account = new JSDOM(await reader.browser.get('/account')).window.document;
    assert.equal(account.querySelector('a[href="/settings/billing"]'), null, `${mode}: no Billing link on Account`);
    const webhook = await handleStripeWebhook(t.systemDb, { rawBody: '{}', signature: 't=1,v1=x', env: process.env });
    assert.equal(webhook.status, 404, `${mode}: webhook off`);
    assert.equal((await reader.browser.post('/settings/billing/subscribe', { price: 'monthly' }, reader.csrf)).status, 404);
    assert.equal(fake.requests.length, 0, `${mode}: Stripe never called`);
  }
});

test('subscribe creates one reusable customer, opens Checkout with the minimum and activates the workspace and quota plan', async () => {
  await enableBilling();
  const reader = await signedIn(t, 'Billing subscriber', { jobsEnabled: false });
  const page = await reader.browser.get('/settings/billing');
  assert.equal((await reader.browser.request('/settings/billing')).status, 200);
  assert.match(page, /Not subscribed/);
  assert.match(page, /<button class="btn btn--primary">Subscribe<\/button>/);
  assert.match(page, /href="\/account"[^>]*>Back to Account</);
  const billingDoc = new JSDOM(page).window.document;
  assert.deepEqual([...billingDoc.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(a => a.textContent), ['Account']);
  assert.doesNotMatch(billingDoc.querySelector('nav[aria-label="Main"]')?.textContent ?? '', /Billing/);
  const account = await reader.browser.get('/account');
  assert.match(account, /href="\/settings\/billing"[^>]*>Manage billing</);

  // Add a name/address marker to the account/profile rows to ensure none is sent to Stripe.
  await sql`update app_user set display_name = 'Private Name Marker' where id = ${reader.userId}`.execute(t.systemDb);
  const first = await reader.browser.post('/settings/billing/subscribe', { price: 'monthly' }, reader.csrf);
  assert.equal(first.status, 303);
  const checkout = fake.checkoutSessions[0]!;
  assert.equal(first.headers.get('location'), checkout.url);
  const customerCreate = fake.requests.find(r => r.method === 'POST' && r.path === '/v1/customers')!;
  assert.equal(customerCreate.headers['idempotency-key'], `lf-customer-${reader.workspaceId}-1`,
    'customer POST has a deterministic per-workspace creation key');
  assert.equal(customerCreate.headers['stripe-version'], STRIPE_API_VERSION, 'every request pins Stripe-Version');
  assert.equal(customerCreate.form.email, reader.email);
  assert.equal(customerCreate.form['metadata[workspace_id]'], reader.workspaceId);
  assert.deepEqual(Object.keys(customerCreate.form).sort(), ['email', 'metadata[workspace_id]']);
  assert.ok(!JSON.stringify(customerCreate.form).includes('Private Name Marker'));
  const checkoutRequest = fake.requests.find(r => r.method === 'POST' && r.path === '/v1/checkout/sessions')!;
  assert.ok(checkoutRequest.headers['idempotency-key'], 'checkout POST has an idempotency key');
  assert.equal(checkoutRequest.headers['stripe-version'], STRIPE_API_VERSION);
  assert.equal(checkoutRequest.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(checkoutRequest.headers.authorization, `Bearer ${SECRET}`);
  const createdCustomer = [...fake.customers.values()][0]!;
  assert.equal(checkoutRequest.form.mode, 'subscription');
  assert.equal(checkoutRequest.form.customer, createdCustomer.id);
  assert.equal(checkoutRequest.form['line_items[0][price]'], MONTHLY);
  assert.equal(checkoutRequest.form['line_items[0][quantity]'], '1');
  assert.equal(checkoutRequest.form['automatic_tax[enabled]'], 'true');
  assert.equal(checkoutRequest.form.billing_address_collection, 'auto');
  assert.equal(checkoutRequest.form.client_reference_id, reader.workspaceId);
  assert.equal(checkoutRequest.form['metadata[workspace_id]'], reader.workspaceId);
  assert.equal(checkoutRequest.form['subscription_data[metadata][workspace_id]'], reader.workspaceId);
  assert.match(checkoutRequest.form.success_url!, /\/settings\/billing\?checkout=success$/);
  assert.match(checkoutRequest.form.cancel_url!, /\/settings\/billing\?checkout=cancelled$/);
  for (const key of Object.keys(checkoutRequest.form)) {
    if (key === 'billing_address_collection' || key === 'customer_update[address]') continue;
    assert.doesNotMatch(key, /address|name\b|card|cvc|postal/i, `unexpected field ${key}`);
  }
  assert.ok(!JSON.stringify(checkoutRequest.form).includes('Private Name Marker'));

  // A second subscribe before the webhook reuses the stored customer and does not create another.
  const second = await reader.browser.post('/settings/billing/subscribe', { price: 'monthly' }, reader.csrf);
  assert.equal(second.status, 303);
  assert.equal(fake.calls.filter(call => call === 'customer.create').length, 1);
  const customerId = checkoutRequest.form.customer;

  // The redirect message is plain and never changes state on its own.
  const success = await reader.browser.get('/settings/billing?checkout=success');
  assert.match(success, /Thanks\. Waiting for Stripe to confirm/);
  assert.match(success, /Not subscribed/);
  const cancelled = await reader.browser.get('/settings/billing?checkout=cancelled');
  assert.match(cancelled, /Checkout cancelled\. Nothing was changed\./);

  const periodEnd = new Date(Math.floor(Date.now() / 1000) * 1000 + 30 * 86400_000);
  const subscription = fake.addSubscription({
    customer: customerId!, status: 'active', currentPeriodEnd: periodEnd,
    metadata: { workspace_id: reader.workspaceId },
  });
  const webhookResponse = await postWebhook(reader.app, eventFor('checkout.session.completed', {
    id: checkout.id, subscription: subscription.id, customer: customerId,
    metadata: { workspace_id: reader.workspaceId },
  }));
  assert.equal(webhookResponse.status, 200);
  const row = (await sql<{
    subscription_id: string; subscription_status: string; current_period_end: Date; customer_id: string;
  }>`select subscription_id, subscription_status, current_period_end, customer_id from workspace_billing
    where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.customer_id, customerId);
  assert.equal(row.subscription_id, subscription.id);
  assert.equal(row.subscription_status, 'active');
  assert.equal(row.current_period_end.toISOString(), periodEnd.toISOString());
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'hosted');

  const activePage = await reader.browser.get('/settings/billing');
  assert.match(activePage, /Active/);
  assert.match(activePage, /Plan<\/dt><dd>Hosted/);
  assert.doesNotMatch(activePage, /Plan<\/dt><dd>hosted/);
  assert.ok(!activePage.includes(createdCustomer.id), 'reader billing page hides the Stripe customer id');
  assert.ok(!activePage.includes(subscription.id), 'reader billing page hides the Stripe subscription id');
  assert.ok(!activePage.includes('Billing account'));
  assert.match(activePage, /Renews on/);
  assert.match(activePage, /Manage billing/);
  assert.doesNotMatch(activePage, />Subscribe</);
  for (const request of fake.requests) assert.equal(request.headers['stripe-version'], STRIPE_API_VERSION);
});

test('Manage billing opens the Customer Portal; cancellation at period end stays active until the period ends', async () => {
  await enableBilling();
  const { reader, customerId, subscription, periodEnd } = await activeWorkspace('Billing portal reader');
  const portal = await reader.browser.post('/settings/billing/portal', {}, reader.csrf);
  assert.equal(portal.status, 303);
  const session = fake.portalSessions[0]!;
  assert.equal(portal.headers.get('location'), session.url);
  const request = fake.requests.find(r => r.method === 'POST' && r.path === '/v1/billing_portal/sessions')!;
  assert.ok(request.headers['idempotency-key']);
  assert.equal(request.form.customer, customerId);
  assert.match(request.form.return_url!, /\/settings\/billing$/);

  // Cancel at period end: Stripe keeps status active with a future current_period_end.
  fake.setSubscription(subscription.id, { status: 'active', cancel_at_period_end: true, current_period_end: Math.floor(periodEnd.getTime() / 1000) });
  const updated = await postWebhook(reader.app, eventFor('customer.subscription.updated', { ...subscription, status: 'active' }));
  assert.equal(updated.status, 200);
  const activeRow = (await sql<{ subscription_status: string; lapse_started_at: Date | null; cancel_at_period_end: boolean }>`
    select subscription_status, lapse_started_at, cancel_at_period_end from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(activeRow.subscription_status, 'active');
  assert.equal(activeRow.cancel_at_period_end, true, 'cancel_at_period_end stored from Stripe');
  assert.equal(activeRow.lapse_started_at, null);
  const endingPage = await reader.browser.get('/settings/billing');
  assert.match(endingPage, /Active/);
  assert.match(endingPage, /Ends on/);
  assert.doesNotMatch(endingPage, /Renews on/);
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'hosted');

  // At the end of the period Stripe sends deleted; the workspace starts grace rather than losing data.
  fake.setSubscription(subscription.id, { status: 'canceled', cancel_at_period_end: true });
  const deleted = await postWebhook(reader.app, eventFor('customer.subscription.deleted', { ...subscription, status: 'canceled' }));
  assert.equal(deleted.status, 200);
  const lapsed = (await sql<{ subscription_status: string; lapse_started_at: Date | null; grace_ends_at: Date | null }>`
    select subscription_status, lapse_started_at, grace_ends_at from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(lapsed.subscription_status, 'canceled');
  assert.ok(lapsed.lapse_started_at && lapsed.grace_ends_at);
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'default');
  const gracePage = await reader.browser.get('/settings/billing');
  assert.match(gracePage, /Grace period/);
  assert.match(gracePage, /Plan<\/dt><dd>Free</, 'default plan key maps to its display name');
  assert.doesNotMatch(gracePage, /Plan<\/dt><dd>default/);
  assert.doesNotMatch(gracePage, /cus_fake|sub_fake|Billing account/);
});

test('webhook signatures: good, bad, stale and tampered bodies, multiple v1 values, POST only and body limit', async () => {
  await enableBilling();
  const { reader } = await activeWorkspace('Signature reader');
  const raw = JSON.stringify(eventFor('customer.subscription.updated', { id: 'sub_fake_none', status: 'active' }));
  const nowSeconds = Math.floor(Date.now() / 1000);
  const goodSig = signStripePayload(raw, nowSeconds, WEBHOOK);
  assert.equal(verifyStripeSignature(raw, goodSig, WEBHOOK, { now: new Date(nowSeconds * 1000) }), true);
  assert.equal(verifyStripeSignature(raw, goodSig, 'wrong-secret', { now: new Date(nowSeconds * 1000) }), false);
  assert.equal(verifyStripeSignature(raw + ' ', goodSig, WEBHOOK, { now: new Date(nowSeconds * 1000) }), false, 'tampered body');
  assert.equal(verifyStripeSignature(raw, goodSig, WEBHOOK, { now: new Date((nowSeconds + 301) * 1000) }), false, 'stale timestamp');
  assert.equal(verifyStripeSignature(raw, `t=${nowSeconds},v1=${'0'.repeat(64)},v1=${goodSig.split('v1=')[1]}`, WEBHOOK,
    { now: new Date(nowSeconds * 1000) }), true, 'every v1 value is tried');
  assert.equal(verifyStripeSignature(raw, undefined, WEBHOOK, { now: new Date(nowSeconds * 1000) }), false);

  const post = (body: string, signature: string | undefined) => reader.app.request('/api/v1/stripe/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(signature ? { 'stripe-signature': signature } : {}) }, body,
  });
  assert.equal((await post(raw, undefined)).status, 400);
  assert.equal((await post(raw, signStripePayload(raw, nowSeconds, 'wrong'))).status, 400);
  assert.equal((await post(raw, signStripePayload(raw, nowSeconds - 301, WEBHOOK))).status, 400);
  assert.equal((await post(raw + 'x', goodSig)).status, 400);
  const accepted = await post(raw, `t=${nowSeconds},v1=${'a'.repeat(64)},v1=${goodSig.split('v1=')[1]}`);
  assert.equal(accepted.status, 200);
  assert.equal((await reader.app.request('/api/v1/stripe/webhook')).status, 405);
  const huge = JSON.stringify({ id: 'evt_huge', type: 'customer.subscription.updated', data: { object: {} }, pad: 'x'.repeat(STRIPE_WEBHOOK_MAX_BYTES + 100) });
  assert.equal((await post(huge, signStripePayload(huge, nowSeconds, WEBHOOK))).status, 413);
  const unknown = await postWebhook(reader.app, eventFor('some.unknown.event', { id: 'x' }));
  assert.equal(unknown.status, 200);
  assert.deepEqual(await unknown.json(), { received: true, ignored: true });
});

test('replays are no-ops and out-of-order events never move state backwards', async () => {
  await enableBilling();
  const { reader, subscription } = await activeWorkspace('Replay reader');
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from stripe_event`.execute(t.systemDb)).rows[0]!.n, 1);

  const getCount = () => fake.requests.filter(r => r.method === 'GET' && r.path.startsWith('/v1/subscriptions/')).length;
  // Change Stripe's current state without delivering its webhook, then resend an already-stored event.
  fake.setSubscription(subscription.id, { status: 'past_due' });
  const replayBody = eventFor('checkout.session.completed', {
    id: 'cs_replay', subscription: subscription.id, customer: (await sql<{ customer_id: string }>`
      select customer_id from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.customer_id,
  }, 'evt_fake_replay');
  // Store a first copy of an event; that delivery fetches past_due and starts grace.
  const first = await postWebhook(reader.app, replayBody);
  assert.equal(first.status, 200);
  // Reset the stored state to active, then replay exactly that event id with Stripe now past_due.
  await sql`update workspace_billing set subscription_status = 'active', lapse_started_at = null, grace_ends_at = null
    where workspace_id = ${reader.workspaceId}`.execute(t.systemDb);
  const getsBefore = getCount();
  const replay = await postWebhook(reader.app, replayBody);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { received: true, replay: true });
  assert.equal(getCount(), getsBefore, 'no Stripe fetch on replay');
  const state = (await sql<{ subscription_status: string; lapse_started_at: Date | null }>`
    select subscription_status, lapse_started_at from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(state.subscription_status, 'active', 'replay did not apply the changed subscription');
  assert.equal(state.lapse_started_at, null);

  // Event body says active, but Stripe's current subscription is canceled: fetched state wins.
  fake.setSubscription(subscription.id, { status: 'canceled' });
  const lying = await postWebhook(reader.app, eventFor('customer.subscription.updated', {
    id: subscription.id, customer: subscription.customer, status: 'active',
    current_period_end: Math.floor(Date.now() / 1000) + 999999, metadata: { workspace_id: reader.workspaceId },
  }));
  assert.equal(lying.status, 200);
  const lapsed = (await sql<{ subscription_status: string; lapse_started_at: Date | null }>`
    select subscription_status, lapse_started_at from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(lapsed.subscription_status, 'canceled', 'fetched subscription is the source of truth');
  assert.ok(lapsed.lapse_started_at);
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'default');

  // A stale active event arriving late also cannot move it back: still canceled, and grace is not extended.
  const graceEnds = (await sql<{ grace_ends_at: Date }>`select grace_ends_at from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.grace_ends_at;
  await postWebhook(reader.app, eventFor('customer.subscription.updated', { id: subscription.id, status: 'active' }));
  const still = (await sql<{ subscription_status: string; grace_ends_at: Date }>`
    select subscription_status, grace_ends_at from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(still.subscription_status, 'canceled');
  assert.equal(still.grace_ends_at.toISOString(), graceEnds.toISOString());

  // Recovery: Stripe is active again; even an old canceled event body cannot undo it.
  fake.setSubscription(subscription.id, { status: 'active' });
  await postWebhook(reader.app, eventFor('invoice.paid', { id: 'in_fake', subscription: subscription.id, status: 'paid' }));
  const recovered = (await sql<{ subscription_status: string; lapse_started_at: Date | null; grace_ends_at: Date | null; paused_at: Date | null }>`
    select subscription_status, lapse_started_at, grace_ends_at, paused_at from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(recovered, { subscription_status: 'active', lapse_started_at: null, grace_ends_at: null, paused_at: null });
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'hosted');
});

test('comp and uncomp through the console are logged and change the workspace billing state', async () => {
  await enableBilling();
  const admin = await signedIn(t, 'Billing comp admin', { jobsEnabled: false });
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  const { reader, customerId, subscription } = await activeWorkspace('Billing comp target');
  const detail = await admin.browser.get(`/admin/accounts/${reader.userId}`);
  assert.match(detail, /Active/);
  assert.match(detail, /Comp workspace/);
  assert.ok(detail.includes(customerId), 'operator console keeps the Stripe customer id');
  assert.ok(detail.includes(subscription.id), 'operator console keeps the Stripe subscription id');

  const csrf = field(await admin.browser.get(`/admin/accounts/${reader.userId}`), 'csrf');
  const comped = await admin.browser.post(`/admin/accounts/${reader.userId}/billing`, {
    action: 'comp', note: 'Synthetic hardship comp',
  }, csrf);
  assert.equal(comped.status, 303);
  const row = (await sql<{ comped_at: Date | null; customer_id: string | null; subscription_id: string | null }>`
    select comped_at, customer_id, subscription_id from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.ok(row.comped_at, 'workspace is comped');
  assert.equal(row.customer_id, customerId, 'comp keeps the Stripe customer id');
  assert.equal(row.subscription_id, null);
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'hosted');
  assert.match(await reader.browser.get('/settings/billing'), /Comped/);
  assert.doesNotMatch(await reader.browser.get('/settings/billing'), />Subscribe<|Manage billing/);
  const job = (await sql<{ payload: { customerId?: string; subscriptionId?: string; workspaceId?: string; action?: string } }>`
    select payload from graphile_worker._private_jobs j join graphile_worker._private_tasks k on k.id = j.task_id
    where k.identifier = 'billing_cleanup'` .execute(t.systemDb)).rows[0]!;
  assert.deepEqual(job.payload, {
    workspaceId: reader.workspaceId, customerId, subscriptionId: subscription.id, action: 'comp',
  });

  const afterComp = await admin.browser.get(`/admin/accounts/${reader.userId}`);
  assert.match(afterComp, /Workspace comped\./);
  assert.match(afterComp, /Remove comp/);
  const overviewAfterComp = await admin.browser.get('/admin');
  assert.match(overviewAfterComp, /Comped workspace/);
  assert.match(overviewAfterComp, /Synthetic hardship comp/);

  const uncomp = await admin.browser.post(`/admin/accounts/${reader.userId}/billing`, { action: 'uncomp' }, csrf);
  assert.equal(uncomp.status, 303);
  const after = (await sql<{ comped_at: Date | null }>`select comped_at from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(after.comped_at, null);
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'default');
  assert.match(await reader.browser.get('/settings/billing'), /Not subscribed/);
  const actions = (await sql<{ action: string; actor_user_id: string; target_user_id: string; note: string | null }>`
    select action, actor_user_id, target_user_id, note from admin_action where target_user_id = ${reader.userId}
    order by created_at, id` .execute(t.systemDb)).rows;
  assert.deepEqual(actions.map(a => [a.action, a.actor_user_id, a.note]), [
    ['billing_comp', admin.userId, 'Synthetic hardship comp'],
    ['billing_uncomp', admin.userId, null],
  ]);
});

test('workspace deletion queues cleanup without waiting on Stripe and retries when Stripe is down', async () => {
  await enableBilling();
  const { reader, customerId, subscription } = await activeWorkspace('Billing deletion');
  fake.delayMs = 1500;
  const requestsBeforeDelete = fake.requests.length;
  const started = Date.now();
  const outcome = await deleteAccount(t.systemDb, reader.userId);
  const elapsed = Date.now() - started;
  assert.equal(outcome.ok, true);
  assert.ok(elapsed < 1000, `deleteAccount took ${elapsed}ms and should not wait for Stripe`);
  assert.equal((await sql`select 1 from workspace where id = ${reader.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from workspace_billing where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  const job = (await sql<{ payload: unknown; payload_text: string }>`
    select j.payload, j.payload::text as payload_text from graphile_worker._private_jobs j
    join graphile_worker._private_tasks k on k.id = j.task_id where k.identifier = 'billing_cleanup'`
    .execute(t.systemDb)).rows[0]!;
  assert.deepEqual(job.payload, { workspaceId: reader.workspaceId, customerId, subscriptionId: subscription.id });
  for (const secret of [SECRET, WEBHOOK]) assert.ok(!job.payload_text.includes(secret), 'job payload holds only ids');
  assert.equal(fake.requests.length, requestsBeforeDelete, 'deletion did not call Stripe');
  fake.calls.length = 0;

  fake.delayMs = 0;
  fake.down = true;
  await assert.rejects(runBillingCleanupTask(t.systemDb, job.payload), /stripe-http-503/);
  const error = (await sql<{ code: string; stack: string }>`select code, stack from error_event where place = 'task:billing_cleanup'`.execute(t.systemDb)).rows[0]!;
  assert.equal(error.code, 'stripe-http-503');
  assert.equal(error.stack, '', 'cleanup error records the fixed code without an exception stack');
  for (const secret of [SECRET, WEBHOOK]) assert.ok(!JSON.stringify(error).includes(secret));

  fake.down = false;
  await runBillingCleanupTask(t.systemDb, job.payload);
  assert.deepEqual(fake.calls, ['subscription.cancel', 'customer.delete']);
  assert.ok(fake.invoices.some(invoice => invoice.customer === customerId && invoice.subscription === subscription.id && invoice.status === 'finalized'));
  assert.equal(fake.customers.get(customerId)!.deleted, true);
  // Retrying again after success is harmless.
  await runBillingCleanupTask(t.systemDb, job.payload);
  await runBillingCleanupJob(t.systemDb, job.payload);
});

test('comp cleanup schedules cancellation at period end, keeps the customer, and late events stay ignored', async () => {
  await enableBilling();
  const { reader, customerId, subscription } = await activeWorkspace('Comp cleanup');
  const comped = await setWorkspaceComp(t.systemDb, reader.workspaceId, true, { note: 'Keep customer comp' });
  assert.equal(comped.ok, true);
  const job = (await sql<{ payload: { customerId?: string; subscriptionId?: string; workspaceId?: string; action?: string } }>`
    select payload from graphile_worker._private_jobs j join graphile_worker._private_tasks k on k.id = j.task_id
    where k.identifier = 'billing_cleanup'`.execute(t.systemDb)).rows[0]!;
  assert.equal(job.payload.action, 'comp');
  fake.calls.length = 0;
  await runBillingCleanupJob(t.systemDb, job.payload);
  assert.deepEqual(fake.calls, ['subscription.cancel_at_period_end']);
  assert.equal(fake.customers.get(customerId)!.deleted, undefined, 'Stripe customer is kept for invoice history');
  assert.equal(fake.subscriptions.get(subscription.id)!.cancel_at_period_end, true);
  assert.equal(fake.invoices.length, 0, 'comp does not cancel immediately or invoice now');

  fake.setSubscription(subscription.id, { status: 'canceled' });
  const late = await postWebhook(reader.app, eventFor('customer.subscription.deleted', {
    id: subscription.id, customer: customerId, metadata: { workspace_id: reader.workspaceId },
  }, 'evt_fake_comp_late'));
  assert.equal(late.status, 200);
  const row = (await sql<{
    comped_at: Date | null; customer_id: string | null; subscription_id: string | null; subscription_status: string | null; plan: string;
  }>`select b.comped_at, b.customer_id, b.subscription_id, b.subscription_status, w.plan
    from workspace_billing b join workspace w on w.id = b.workspace_id where b.workspace_id = ${reader.workspaceId}`
    .execute(t.systemDb)).rows[0]!;
  assert.ok(row.comped_at);
  assert.equal(row.customer_id, customerId, 'comp keeps the customer id; late event does not overwrite it');
  assert.equal(row.subscription_id, null, 'late event does not write a subscription id onto a comped workspace');
  assert.equal(row.subscription_status, null);
  assert.equal(row.plan, 'hosted');
  assert.equal((await sql`select 1 from stripe_event where id = 'evt_fake_comp_late'`.execute(t.systemDb)).rows.length, 1,
    'late event is recorded');
  assert.equal((await loadWorkspaceBillingSummary(reader.workspaceId)).state, 'comped');

  // Removing the comp and subscribing again reuses the retained Stripe customer.
  await setWorkspaceComp(t.systemDb, reader.workspaceId, false, {});
  fake.calls.length = 0;
  const subscribeAgain = await reader.browser.post('/settings/billing/subscribe', { price: 'monthly' }, reader.csrf);
  assert.equal(subscribeAgain.status, 303);
  assert.ok(!fake.calls.includes('customer.create'), 'resubscribe reuses the retained customer');
  assert.equal((await sql<{ customer_id: string }>`select customer_id from workspace_billing
    where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.customer_id, customerId);
});

async function loadWorkspaceBillingSummary(workspaceId: string) {
  return (await loadWorkspaceBilling(t.systemDb, workspaceId))!.summary;
}

test('a comped workspace cannot start Checkout', async () => {
  await enableBilling();
  const { reader } = await activeWorkspace('Comped checkout');
  await setWorkspaceComp(t.systemDb, reader.workspaceId, true, {});
  fake.requests.length = 0;
  fake.calls.length = 0;
  const response = await reader.browser.post('/settings/billing/subscribe', { price: 'monthly' }, reader.csrf);
  assert.equal(response.status, 303);
  assert.equal(fake.requests.length, 0, 'no Stripe calls for a comped workspace');
  assert.match(await reader.browser.get('/settings/billing'), /comped/i);
});

test('cleanup reports not configured, console shows failed cleanup jobs, and Stripe errors never contain keys', async () => {
  await enableBilling();
  await assert.rejects(
    runBillingCleanupJob(t.systemDb, { workspaceId: 'ws', customerId: 'cus_fake_x', subscriptionId: 'sub_fake_x' }, { env: {} }),
    error => error instanceof StripeError && error.code === 'stripe-not-configured',
  );
  const admin = await signedIn(t, 'Cleanup fail admin', { jobsEnabled: false });
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  const { reader, customerId, subscription } = await activeWorkspace('Cleanup fail target');
  await sql`delete from error_event`.execute(t.systemDb);
  fake.down = true;
  await assert.rejects(runBillingCleanupTask(t.systemDb, {
    workspaceId: reader.workspaceId, customerId, subscriptionId: subscription.id,
  }), /stripe-http-503/);
  const config = stripeConfig(process.env).config!;
  let caught: unknown;
  try {
    await createStripeCustomer(config, { email: reader.email, workspaceId: reader.workspaceId });
  } catch (error) {
    caught = error;
  }
  fake.down = false;
  assert.ok(caught instanceof StripeError);
  assert.ok(!caught.message.includes(SECRET), 'Stripe error message has no secret key');
  assert.ok(!caught.message.includes(WEBHOOK), 'Stripe error message has no webhook secret');
  const overview = await admin.browser.get('/admin');
  assert.match(overview, /Failed cleanup jobs \(24 hours\)<\/dt><dd>1<\/dd>/);
});

test('concurrent checkout starts create one Stripe customer', async () => {
  await enableBilling();
  const reader = await signedIn(t, 'Concurrent customer', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${reader.userId}`.execute(t.systemDb);
  fake.delayMs = 100;
  const start = () => startCheckout(t.systemDb, {
    workspaceId: reader.workspaceId, userId: reader.userId, email: reader.email,
    priceKey: 'monthly', publicBaseUrl: 'https://forest.example.test',
  });
  const [first, second] = await Promise.all([start(), start()]);
  fake.delayMs = 0;
  assert.match(first.url, /^https:\/\//);
  assert.match(second.url, /^https:\/\//);
  assert.equal(fake.calls.filter(call => call === 'customer.create').length, 1);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from workspace_billing where workspace_id = ${reader.workspaceId}`
    .execute(t.systemDb)).rows[0]!.n, 1);
});

test('incomplete and incomplete_expired subscriptions count as not subscribed without starting grace', async () => {
  await enableBilling();
  for (const status of ['incomplete', 'incomplete_expired'] as const) {
    const reader = await signedIn(t, `Incomplete ${status}`, { jobsEnabled: false });
    await sql`update app_user set is_admin = false where id = ${reader.userId}`.execute(t.systemDb);
    const order = await reader.browser.post('/settings/billing/subscribe', { price: 'monthly' }, reader.csrf);
    assert.equal(order.status, 303);
    const customerId = (await sql<{ customer_id: string }>`select customer_id from workspace_billing
      where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.customer_id;
    const subscription = fake.addSubscription({
      customer: customerId, status, currentPeriodEnd: new Date(Date.now() + 30 * 86400_000),
      metadata: { workspace_id: reader.workspaceId },
    });
    const event = eventFor('customer.subscription.created', {
      id: subscription.id, customer: customerId, metadata: { workspace_id: reader.workspaceId },
    });
    assert.equal((await postWebhook(reader.app, event)).status, 200);
    const summary = (await loadWorkspaceBilling(t.systemDb, reader.workspaceId))!.summary;
    assert.equal(summary.state, 'not_subscribed', `${status}: no grace for a never-paid workspace`);
    assert.equal(summary.canRun, false);
    assert.equal(summary.lapseStartedAt, null);
  }
});

test('the export includes billing state and no Stripe secret appears in logs, errors, payloads or pages', async () => {
  await enableBilling();
  const { reader, customerId, subscription } = await activeWorkspace('Billing export');
  const archive = await exportAccount(t.systemDb, reader.workspaceId, reader.userId);
  const chunks: Buffer[] = [];
  for await (const chunk of archive.chunks) chunks.push(chunk);
  const files = readZip(Buffer.concat(chunks), {
    maxZipBytes: 64 * 1024 * 1024, maxEntries: 5000, maxEntryBytes: 32 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024,
  });
  const billing = JSON.parse(files.get('billing.json')!.toString('utf8')).billing;
  assert.equal(billing.state, 'active');
  assert.equal(billing.plan, 'hosted');
  assert.equal(billing.customerId, customerId);
  assert.equal(billing.subscriptionId, subscription.id);
  assert.equal(billing.cancelAtPeriodEnd, false);
  assert.ok(!files.get('billing.json')!.toString('utf8').includes(SECRET));

  // Capture console output while forcing failures in subscribe, webhook fetch and cleanup.
  const logs: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const name of ['log', 'warn', 'error', 'info'] as const) {
    console[name] = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  }
  try {
    fake.failNext.push({ status: 500 });
    const failedPortal = await reader.browser.post('/settings/billing/portal', {}, reader.csrf);
    assert.equal(failedPortal.status, 303);
    const page = await reader.browser.get('/settings/billing');
    assert.match(page, /Billing is temporarily unavailable/);
    fake.failNext = [];
    fake.failNext.push({ status: 500 });
    const failedWebhook = await postWebhook(reader.app, eventFor('customer.subscription.updated', { id: subscription.id, status: 'active' }));
    assert.equal(failedWebhook.status, 500);
    fake.failNext = [];
    fake.down = true;
    await assert.rejects(runBillingCleanupTask(t.systemDb, { workspaceId: reader.workspaceId, customerId, subscriptionId: subscription.id }));
    fake.down = false;
  } finally {
    Object.assign(console, original);
  }
  const stored = JSON.stringify({
    errors: (await sql`select * from error_event`.execute(t.systemDb)).rows,
    jobs: (await sql`select j.payload from graphile_worker._private_jobs j`.execute(t.systemDb)).rows,
    mails: (await sql`select * from mail_send`.execute(t.systemDb)).rows,
    events: (await sql`select * from stripe_event`.execute(t.systemDb)).rows,
    billing: (await sql`select * from workspace_billing`.execute(t.systemDb)).rows,
    logs,
    page: await reader.browser.get('/settings/billing'),
  });
  for (const secret of [SECRET, WEBHOOK]) {
    assert.ok(!stored.includes(secret), 'a Stripe secret leaked into stored state, logs or a page');
  }
  assert.ok(fake.requests.some(r => r.headers.authorization === `Bearer ${SECRET}`), 'the key is used only in the Stripe request header');
});
