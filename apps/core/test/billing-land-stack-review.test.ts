// Review of the land-stack integration: billing x Today, /start, scheduler, navigation. Loopback fakes only; invented data.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, fakeModels, enrichFor } from './run-fixtures.ts';
import { FakeStripe } from './fake-stripe.ts';
import { createPlan, assignPlan } from '../src/quotas.ts';
import { saveBillingSettings, DEFAULT_BILLING_SETTINGS } from '../src/billing/settings.ts';
import { saveSchedule, tick } from '../src/schedule.ts';

let t: TestDb;
let fake: FakeStripe;
let models: Awaited<ReturnType<typeof fakeModels>>;
const SECRET = 'FAKE-LAND-SECRET-MARKER-NOT-REAL';
const WEBHOOK = 'FAKE-LAND-WEBHOOK-MARKER-NOT-REAL';
const KEYS = ['LF_STRIPE_SECRET_KEY', 'LF_STRIPE_WEBHOOK_SECRET', 'LF_STRIPE_PRICE_MONTHLY', 'LF_STRIPE_API_BASE', 'LF_QUOTAS', 'LF_BILLING'];
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
const DAY = 86400_000;

before(async () => {
  for (const k of KEYS) delete process.env[k];
  t = await setupTestDb();
  models = await fakeModels();
  fake = new FakeStripe(); await fake.listen();
  process.env.LF_STRIPE_SECRET_KEY = SECRET;
  process.env.LF_STRIPE_WEBHOOK_SECRET = WEBHOOK;
  process.env.LF_STRIPE_PRICE_MONTHLY = 'price_fake_monthly_not_a_real_price';
  process.env.LF_STRIPE_API_BASE = fake.baseUrl;
});
after(async () => {
  if (fake) await fake.close();
  if (models) await models.close();
  if (t) await teardownTestDb(t);
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
const setFeature = (key: string, on: boolean) => sql`insert into instance_setting(key, value) values (${`feature.${key}`}, ${JSON.stringify(on)}::jsonb)
  on conflict (key) do update set value = excluded.value`.execute(t.systemDb);
beforeEach(async () => {
  await setFeature('billing', true);
  await setFeature('quotas', false);
  await sql`delete from instance_setting where key like 'billing.%' and key <> 'billing.started_at'`.execute(t.systemDb);
  await saveBillingSettings(t.systemDb, { ...DEFAULT_BILLING_SETTINGS }, null);
});

type S = 'not_subscribed' | 'grace' | 'paused' | 'deletion_warning' | 'trial' | 'free_beta';
const BLOCKED: S[] = ['not_subscribed', 'paused', 'deletion_warning'];
const ALL: S[] = ['not_subscribed', 'grace', 'paused', 'deletion_warning', 'trial', 'free_beta'];
const NOTICE: Record<S, RegExp> = {
  not_subscribed: /no active subscription yet/, grace: /Payment failed for this workspace/, paused: /paused because payment lapsed/,
  deletion_warning: /will be deleted on/, trial: /free trial until/, free_beta: /This workspace is free until/,
};

async function setBilling(ws: string, state: S) {
  await sql`delete from workspace_billing where workspace_id = ${ws}`.execute(t.systemDb);
  await sql`update workspace set plan = 'default' where id = ${ws}`.execute(t.systemDb);
  const now = Date.now();
  const d = (ms: number) => new Date(now + ms);
  await saveBillingSettings(t.systemDb, { ...DEFAULT_BILLING_SETTINGS, freeUntil: state === 'free_beta' ? '2099-01-01' : null }, null);
  if (state === 'free_beta') { await sql`insert into workspace_billing(workspace_id) values (${ws})`.execute(t.systemDb); return; }
  if (state === 'not_subscribed') await sql`insert into workspace_billing(workspace_id) values (${ws})`.execute(t.systemDb);
  if (state === 'trial') await sql`insert into workspace_billing(workspace_id, trial_ends_at) values (${ws}, ${d(5 * DAY)})`.execute(t.systemDb);
  if (state === 'grace') await sql`insert into workspace_billing(workspace_id, lapse_started_at, grace_ends_at, grace_notified_at, subscription_status)
    values (${ws}, ${d(-1 * DAY)}, ${d(13 * DAY)}, ${d(-1 * DAY)}, 'past_due')`.execute(t.systemDb);
  if (state === 'paused') await sql`insert into workspace_billing(workspace_id, lapse_started_at, grace_ends_at, grace_notified_at, paused_at, deletion_due_at, subscription_status)
    values (${ws}, ${d(-20 * DAY)}, ${d(-6 * DAY)}, ${d(-20 * DAY)}, ${d(-6 * DAY)}, ${d(54 * DAY)}, 'past_due')`.execute(t.systemDb);
  if (state === 'deletion_warning') await sql`insert into workspace_billing(workspace_id, lapse_started_at, grace_ends_at, grace_notified_at, paused_at, deletion_warned_at, deletion_due_at, subscription_status)
    values (${ws}, ${d(-70 * DAY)}, ${d(-56 * DAY)}, ${d(-70 * DAY)}, ${d(-56 * DAY)}, ${d(-1 * DAY)}, ${d(6 * DAY)}, 'past_due')`.execute(t.systemDb);
}
const runs = async (ws: string) => Number((await sql<{ n: number }>`select count(*)::int n from pipeline_run where workspace_id = ${ws}`.execute(t.systemDb)).rows[0]!.n);
async function reader(name: string) {
  const r = await signedIn(t, name, { enrich: enrichFor(models.url), jobsEnabled: true });
  await sql`update app_user set is_admin = false where id = ${r.userId}`.execute(t.systemDb);
  await r.browser.post('/start/sources', { hn: '1' }, r.csrf); // needs quotas on (hosted), set by caller
  return r;
}
function runButtons(html: string) {
  const doc = new JSDOM(html).window.document;
  return [...doc.querySelectorAll('form[action="/runs"] button, form[action="/start/first-edition"] button')]
    .map(b => ({ text: b.textContent!.replace(/\s+/g, ' ').trim(), disabled: b.hasAttribute('disabled') }));
}
const text = (html: string) => new JSDOM(html).window.document.body.textContent!.replace(/\s+/g, ' ');

test('Z1 Today: notice + disabled run buttons in never-run, failed, stopped and ready states for every billing state', { timeout: 120000 }, async () => {
  await setFeature('quotas', true);
  const r = await reader('Z1 reader');
  await setFeature('quotas', false); // self-hosted style Today (forms, not the /start link)
  const out: string[] = [];
  for (const state of ALL) {
    await setBilling(r.workspaceId, state);
    for (const stage of ['never', 'failed', 'stopped', 'ready'] as const) {
      await sql`delete from pipeline_run where workspace_id = ${r.workspaceId}`.execute(t.systemDb);
      await sql`delete from edition where workspace_id = ${r.workspaceId}`.execute(t.systemDb);
      if (stage === 'failed' || stage === 'stopped') await sql`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,started_at,finished_at)
        values(${r.workspaceId},${r.userId},'2026-12-17',array['hn','enrich','build']::text[],${stage === 'failed' ? 'failed' : 'cancelled'},now(),now(),now())`.execute(t.systemDb);
      if (stage === 'ready') await sql`insert into edition(workspace_id,kind,period,title,html,trace,created_at,updated_at)
        values(${r.workspaceId},'daily','2026-12-18','Daily edition','<p>x</p>','{}'::jsonb,now(),now())`.execute(t.systemDb);
      const html = await r.browser.get('/today');
      const buttons = runButtons(html);
      const label = `${state}/${stage}`;
      assert.match(text(html), NOTICE[state], `${label}: billing notice`);
      assert.ok(buttons.length > 0, `${label}: there is a run button to check`);
      const blocked = BLOCKED.includes(state);
      for (const b of buttons) assert.equal(b.disabled, blocked, `${label}: "${b.text}" disabled=${b.disabled}`);
      out.push(`${label}: ${buttons.length} buttons, disabled=${blocked}`);
    }
  }
  console.log('Z1', out.length, 'combinations checked');
});

test('Z2 POST /runs (Today) in blocked states starts nothing and says why; allowed states start a run', { timeout: 120000 }, async () => {
  await setFeature('quotas', true);
  const r = await reader('Z2 reader');
  await setFeature('quotas', false);
  for (const state of ALL) {
    await setBilling(r.workspaceId, state);
    await sql`delete from pipeline_run where workspace_id = ${r.workspaceId}`.execute(t.systemDb);
    const before = await runs(r.workspaceId);
    const res = await r.browser.post('/runs', { day: '2026-12-18' }, r.csrf);
    assert.equal(res.status, 303);
    const doc = new JSDOM(await r.browser.get('/today')).window.document;
    const flash = [...doc.querySelectorAll('.notice--ok[data-announce]')].map(el => el.textContent!.replace(/\s+/g, ' ').trim()).join(' | ');
    const created = (await runs(r.workspaceId)) - before;
    if (BLOCKED.includes(state)) {
      assert.equal(created, 0, `${state}: no run`);
      assert.match(flash, /subscription|payment|paused|deleted/i, `${state}: the flash message says why (got "${flash}")`);
      assert.doesNotMatch(flash, /Could not start/, `${state}: not the generic message`);
    } else assert.equal(created, 1, `${state}: run created`);
    await sql`delete from pipeline_run where workspace_id = ${r.workspaceId}`.execute(t.systemDb);
  }
});

test('Z3 hosted /start first edition (incl. the first-build quota exception): blocked states never start a build', { timeout: 120000 }, async () => {
  await setFeature('quotas', true);
  const zero = `land-zero-${process.pid}`;
  await createPlan(t.systemDb, zero, { manual_builds_per_day: 0, active_feeds: 50 });
  const r = await reader('Z3 reader');
  const report: string[] = [];
  for (const state of ALL) {
    await setBilling(r.workspaceId, state);
    await assignPlan(t.systemDb, r.workspaceId, zero);
    await sql`delete from pipeline_run where workspace_id = ${r.workspaceId}`.execute(t.systemDb);
    const getHtml = await r.browser.get('/start/first-edition');
    const buttons = runButtons(getHtml);
    const mentionsBilling = /billing|subscri|payment/i.test(text(getHtml));
    const res = await r.browser.post('/start/first-edition', { day: '2026-12-18' }, r.csrf);
    const created = await runs(r.workspaceId);
    const after = text(await r.browser.get('/start/first-edition'));
    const msg = (after.match(/(Could not start[^.]*\.|[^.]*subscri[^.]*\.|[^.]*payment[^.]*\.)/i) ?? [''])[0].trim();
    report.push(`${state}: status ${res.status} runs ${created} getMentionsBilling=${mentionsBilling} buttons=${JSON.stringify(buttons.map(b => b.disabled))} msg="${msg.slice(0, 90)}"`);
    if (BLOCKED.includes(state)) assert.equal(created, 0, `${state}: /start must not start a build`);
    else assert.equal(created, 1, `${state}: allowed state starts the first build`);
  }
  console.log('Z3\n' + report.join('\n'));
});

test('Z3b the first-build exception, step by step: a limit-0 plan never lets a paused workspace through, even with a source and no edition', { timeout: 120000 }, async () => {
  await setFeature('quotas', true);
  const zero = `land-zero-b-${process.pid}`;
  await createPlan(t.systemDb, zero, { manual_builds_per_day: 0, active_feeds: 50 });
  const r = await reader('Z3b reader');
  await assignPlan(t.systemDb, r.workspaceId, zero);
  await setBilling(r.workspaceId, 'paused');
  await assignPlan(t.systemDb, r.workspaceId, zero);
  for (let i = 0; i < 5; i++) await r.browser.post('/start/first-edition', { day: '2026-12-18' }, r.csrf);
  assert.equal(await runs(r.workspaceId), 0);
});

test('Z4 scheduler: blocked states record billing-paused and make no run; allowed states queue', { timeout: 120000 }, async () => {
  await setFeature('quotas', false);
  for (const state of ALL) {
    const r = await signedIn(t, `Z4 ${state}`, { jobsEnabled: false });
    await sql`update app_user set is_admin = false where id = ${r.userId}`.execute(t.systemDb);
    await setBilling(r.workspaceId, state);
    const start = new Date(Date.now() - 2 * 3600_000);
    await saveSchedule(t.systemDb, r.workspaceId, { enabled: true, time: '06:00' }, r.userId, start);
    const outcomes = (await tick(t.systemDb, new Date(start.getTime() + DAY))).filter(o => o.workspaceId === r.workspaceId).map(o => o.outcome);
    if (BLOCKED.includes(state)) {
      assert.ok(outcomes.includes('billing-paused'), `${state}: ${outcomes}`);
      assert.ok(!outcomes.includes('queued'));
      assert.equal(await runs(r.workspaceId), 0);
    } else assert.ok(outcomes.includes('queued') || outcomes.includes('missed'), `${state}: ${outcomes}`);
  }
});

test('Z5 a stored invalid time zone does not stop the scheduler from skipping a paused workspace', { timeout: 60000 }, async () => {
  await setFeature('quotas', false);
  const r = await signedIn(t, 'Z5 reader', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${r.userId}`.execute(t.systemDb);
  await setBilling(r.workspaceId, 'paused');
  const start = new Date(Date.now() - 2 * 3600_000);
  await saveSchedule(t.systemDb, r.workspaceId, { enabled: true, time: '06:00' }, r.userId, start);
  await sql`insert into workspace_setting(workspace_id, key, value) values (${r.workspaceId}, 'edition.timezone', '"Mars/Olympus"'::jsonb)
    on conflict (workspace_id, key) do update set value = excluded.value`.execute(t.systemDb);
  const outcomes = (await tick(t.systemDb, new Date(start.getTime() + DAY))).filter(o => o.workspaceId === r.workspaceId).map(o => o.outcome);
  assert.ok(outcomes.includes('billing-paused'), String(outcomes));
  assert.equal(await runs(r.workspaceId), 0);
});

test('Z6 navigation: Billing under Account only; Account current on /settings/billing; row only when billing is on', { timeout: 60000 }, async () => {
  await setFeature('quotas', false);
  const r = await signedIn(t, 'Z6 reader', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${r.userId}`.execute(t.systemDb);
  await setBilling(r.workspaceId, 'trial');
  const doc = (h: string) => new JSDOM(h).window.document;
  const bill = doc(await r.browser.get('/settings/billing'));
  assert.deepEqual([...bill.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(a => a.textContent), ['Account']);
  assert.doesNotMatch(bill.querySelector('nav[aria-label="Main"]')!.textContent!, /Billing/);
  assert.ok(doc(await r.browser.get('/account')).querySelector('a[href="/settings/billing"]'));
  const settings = doc(await r.browser.get('/settings'));
  assert.equal(settings.querySelector('a[href="/settings/billing"]'), null);
  await setFeature('billing', false);
  assert.equal(doc(await r.browser.get('/account')).querySelector('a[href="/settings/billing"]'), null);
  assert.equal((await r.browser.request('/settings/billing')).status, 404);
});

test('Z7 hosted first-edition step explains a billing block (page notice, and a message that says why)', { timeout: 120000 }, async () => {
  await setFeature('quotas', true);
  const r = await reader('Z7 reader');
  for (const state of BLOCKED) {
    await setBilling(r.workspaceId, state);
    const getHtml = await r.browser.get('/start/first-edition');
    await r.browser.post('/start/first-edition', { day: '2026-12-18' }, r.csrf);
    const after = text(await r.browser.get('/start/first-edition'));
    assert.match(text(getHtml), /subscri|billing|payment/i, `${state}: the step page says the workspace cannot build yet`);
    assert.match(after, /subscri|billing|payment|paused/i, `${state}: the failed start says why, not "Try again in a moment"`);
    assert.equal(runButtons(getHtml).some(b => !b.disabled), false, `${state}: the build button is disabled`);
  }
});

test('Z8 the progress fragment disables retry for a billing block like Today does', { timeout: 120000 }, async () => {
  await setFeature('quotas', true);
  const r = await reader('Z8 reader');
  await setFeature('quotas', false);
  await setBilling(r.workspaceId, 'paused');
  const id = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,started_at,finished_at)
    values(${r.workspaceId},${r.userId},'2026-12-17',array['hn','enrich','build']::text[],'failed',now(),now(),now()) returning id`.execute(t.systemDb)).rows[0]!.id;
  const today = runButtons(await r.browser.get('/today'));
  const frag = runButtons(await r.browser.get(`/runs/${id}/progress`));
  console.log('Z8 today', JSON.stringify(today), 'fragment', JSON.stringify(frag));
  assert.ok(today.length > 0 && today.every(b => b.disabled), 'Today disables every run action while billing blocks');
  assert.equal(frag.length, 1, 'the progress fragment keeps its Try again action');
  assert.ok(frag.every(b => b.disabled), 'the progress fragment disables Try again while billing blocks');
});

test('Z9 instance billing form: saves, rejects bad input, and the error summary + describedby ids point at real elements', { timeout: 120000 }, async () => {
  const admin = await signedIn(t, 'Z9 admin', { jobsEnabled: false });
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  const body = { paidPlan: 'hosted', graceDays: '10', pausedDays: '30', deletionWarningDays: '5', freeUntil: '', trialDays: '3' };
  assert.equal((await admin.browser.post('/settings/instance/billing', body, admin.csrf)).status, 303);
  assert.match(text(await admin.browser.get('/settings/instance')), /Billing settings saved/);
  const row = (await sql<{ value: unknown }>`select value from instance_setting where key = 'billing.grace_days'`.execute(t.systemDb)).rows[0];
  console.log('Z9 saved grace_days', JSON.stringify(row?.value));
  await admin.browser.post('/settings/instance/billing', { ...body, graceDays: '-4', freeUntil: 'not-a-date' }, admin.csrf);
  const doc = new JSDOM(await admin.browser.get('/settings/instance')).window.document;
  const links = [...doc.querySelectorAll('section.notice--err a')].map(a => a.getAttribute('href')!.slice(1));
  const dead = links.filter(id => !doc.getElementById(id));
  const describedby = [...doc.querySelectorAll('#billing-settings [aria-describedby]')].flatMap(el => el.getAttribute('aria-describedby')!.split(' '));
  const deadDesc = describedby.filter(id => !doc.getElementById(id));
  console.log('Z9 summary links', JSON.stringify(links), 'dead', JSON.stringify(dead), 'dead describedby', JSON.stringify(deadDesc));
  assert.deepEqual(dead, [], 'every error-summary link lands on an element');
  assert.deepEqual(deadDesc, [], 'every aria-describedby id exists');
});

test('Instance error-summary links point at controls for mail errors too', { timeout: 120000 }, async () => {
  const admin = await signedIn(t, 'Error summary links admin', { jobsEnabled: false });
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  const posted = await admin.browser.post('/settings/instance/mail', {
    host: '127.0.0.1', port: '587', security: 'none', username: '', password: '',
    fromAddress: 'not-an-email', fromName: '', replyTo: '', globalHourlyLimit: '100',
  }, admin.csrf);
  assert.equal(posted.status, 303);
  const doc = new JSDOM(await admin.browser.get('/settings/instance')).window.document;
  const links = [...doc.querySelectorAll('section.notice--err a')].map(a => a.getAttribute('href')!.slice(1));
  assert.ok(links.includes('mail-from-address'), `expected the from-address field link, got ${JSON.stringify(links)}`);
  assert.deepEqual(links.filter(id => !doc.getElementById(id)), []);
  const describedby = [...doc.querySelectorAll('#mail [aria-describedby]')].flatMap(el => el.getAttribute('aria-describedby')!.split(' '));
  assert.deepEqual(describedby.filter(id => !doc.getElementById(id)), []);
});
