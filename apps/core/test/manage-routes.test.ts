import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { Browser } from './ui-helpers.ts';
import { csrfToken } from '../src/server/ui/protection.ts';
import { features } from '../src/instance/features.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { SCREENSHOT_TARGETS } from '../src/screenshots/plan.ts';
import { DEMO_ACCOUNTS, DEMO_DEFAULT_TODAY, DEMO_PASSWORD, seedDemoDatabase } from '../src/demo/seed.ts';
import { demoUuid } from '../src/demo/vectors.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

async function account(name: string, admin = false) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, `${ws.slug}@example.test`));
  const result = await createLoginAuth(t.systemDb).finishSetup(token, 'synthetic manage routes password');
  if (typeof result === 'string') throw new Error(result);
  await sql`update app_user set is_admin=${admin} where id=${ws.userId}`.execute(t.systemDb);
  const config = readConfig();
  const browser = new Browser(createApp({ config: { ...config, db: t.config }, appDb: t.appDb, systemDb: t.systemDb }), config.publicBaseUrl);
  browser.cookies.set('lf_session', result.token);
  return { ...ws, browser, csrf: csrfToken(result.session) };
}
const doc = (body: string) => new JSDOM(body).window.document;

test('old Sources URLs redirect to their new homes and the second-level navigation marks the current page', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const reader = await account('Manage routes reader');
  for (const [from, to] of [
    ['/devices', '/account/devices'],
    ['/sources/devices', '/account/devices'],
    ['/social', '/sources/social'],
    ['/newsletters', '/sources/newsletters'],
    ['/feed-reader', '/settings/delivery#feed-reader'],
    ['/sources/feed-reader', '/settings/delivery#feed-reader'],
    ['/settings/my-schedule', '/settings/delivery#my-schedule'],
  ] as const) {
    const response = await reader.browser.request(from);
    assert.equal(response.status, 303, from);
    assert.equal(response.headers.get('location'), to, from);
  }
  for (const [path, label] of [
    ['/sources', 'Feeds'],
    ['/sources/social', 'Social'],
    ['/sources/newsletters', 'Newsletters'],
  ] as const) {
    const d = doc(await reader.browser.get(path));
    assert.deepEqual([...d.querySelectorAll('nav[aria-label="Sources"] [aria-current="page"]')].map(a => a.textContent), [label], path);
    assert.deepEqual([...d.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(a => a.textContent), ['Sources'], path);
  }
  const devices = doc(await reader.browser.get('/account/devices'));
  assert.deepEqual([...devices.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(a => a.textContent), ['Account']);
  assert.match(devices.body.innerHTML, /<nav aria-label="Account"><a href="\/account">Back to Account<\/a><\/nav>/);
  for (const [path, label] of [
    ['/settings/edition', 'Edition'],
    ['/settings/interests', 'Interests'],
    ['/settings/delivery', 'Delivery'],
  ] as const) {
    const d = doc(await reader.browser.get(path));
    assert.deepEqual([...d.querySelectorAll('nav.subnav--inline [aria-current="page"]')].map(a => a.textContent), [label], path);
    assert.equal(d.querySelector('.subnav-menu'), null, `${path}: readers keep one row of tabs`);
    assert.deepEqual([...d.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(a => a.textContent), ['Settings'], path);
  }
});

test('hosted mode hides model settings from readers and keeps them for the instance admin', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.billing','true'::jsonb), ('feature.quotas','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  assert.deepEqual(await features(t.systemDb).then(f => ({ billing: f.values.billing, quotas: f.values.quotas })), { billing: true, quotas: true });
  const reader = await account('Hosted reader');
  const admin = await account('Hosted admin', true);
  assert.equal((await reader.browser.request('/settings/models')).status, 403);
  assert.equal((await reader.browser.request('/settings/schedule')).status, 403);
  assert.equal((await reader.browser.request('/settings/instance')).status, 403);
  const settings = await reader.browser.get('/settings');
  assert.doesNotMatch(settings, /href="\/settings\/models"/);
  assert.doesNotMatch(settings, /Model endpoints/);
  const main = doc(settings);
  assert.equal(main.querySelector('nav[aria-label="Settings"]'), null, 'the Settings index does not repeat the sub-navigation');
  assert.deepEqual([...main.querySelectorAll('.manage-settings a')].map(a => a.textContent), ['Edition', 'Interests', 'Delivery', 'Usage']);
  assert.deepEqual([...main.querySelectorAll('.section > h2')].map(h => h.textContent), ['Your edition']);
  assert.doesNotMatch(settings, /This instance|Operator console|\/admin"/);
  const edition = doc(await reader.browser.get('/settings/edition'));
  assert.deepEqual([...edition.querySelectorAll('nav[aria-label="Settings"] a')].map(a => a.textContent), ['Edition', 'Interests', 'Delivery', 'Usage']);
  assert.equal(edition.querySelector('.subnav-menu'), null);
  assert.equal(edition.querySelector('.subnav__group-label'), null);
  assert.doesNotMatch(await reader.browser.get('/settings/edition'), /This instance|Operator console/);
  for (const path of ['/sources', '/sources/social', '/sources/newsletters', '/account/devices', '/settings/delivery', '/today']) {
    assert.doesNotMatch(await reader.browser.get(path), /href="\/settings\/models"/, path);
  }
  assert.equal((await reader.browser.post('/settings/models', { endpoint: 'chat', base_url: 'https://example.test/v1', model: 'x', action: 'save' }, reader.csrf)).status, 403);
  assert.equal((await admin.browser.request('/settings/models')).status, 200);
  const adminSettings = await admin.browser.get('/settings');
  assert.match(adminSettings, /href="\/settings\/models"/);
  assert.match(adminSettings, /href="\/settings\/schedule"/);
  assert.match(adminSettings, /href="\/settings\/instance"/);
  assert.match(adminSettings, /href="\/admin"/);
  const adminDoc = doc(adminSettings);
  assert.deepEqual([...adminDoc.querySelectorAll('.section > h2')].map(h => h.textContent), ['Your edition', 'This instance']);
  assert.ok(adminDoc.querySelector('#this-instance'), 'the instance settings are a separate section');
  const adminEdition = doc(await admin.browser.get('/settings/edition'));
  assert.deepEqual([...adminEdition.querySelectorAll('.subnav--tabs .subnav__group-label')].map(p => p.textContent), ['Your edition', 'This instance']);
  assert.deepEqual([...adminEdition.querySelectorAll('.subnav--menu .subnav__group-label')].map(p => p.textContent), ['Your edition', 'This instance']);
  assert.ok(adminEdition.querySelector('.subnav--tabs .subnav__group--instance'), 'the admin sub-navigation marks the instance group separately');
  assert.match(adminSettings, /href="\/settings\/schedule"[^>]*>Instance schedule</);
});

test('legacy POST endpoints keep working after the moves', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const reader = await account('Legacy POST reader');
  const device = await reader.browser.post('/devices', { name: 'Legacy device' }, reader.csrf);
  assert.equal(device.status, 200);
  assert.match(await device.text(), /id="device-token"/);
  const modern = await reader.browser.post('/account/devices', { name: 'Legacy revoke device' }, reader.csrf);
  assert.equal(modern.status, 200);
  const revokeId = (await sql<{ id: string }>`select id from api_token where workspace_id=${reader.workspaceId} and name='Legacy revoke device'`.execute(t.systemDb)).rows[0]!.id;
  const legacyRevoke = await reader.browser.post(`/devices/${revokeId}/revoke`, {}, reader.csrf);
  assert.equal(legacyRevoke.status, 303);
  assert.equal(legacyRevoke.headers.get('location'), '/account/devices');
  assert.ok((await sql<{ revoked_at: Date | null }>`select revoked_at from api_token where id=${revokeId}`.execute(t.systemDb)).rows[0]!.revoked_at, 'the token is revoked through the legacy path');
  const wrongCsrf = await reader.browser.post(`/devices/${revokeId}/revoke`, {}, 'wrong');
  assert.equal(wrongCsrf.status, 403);
  for (const path of ['/feed-reader', '/sources/feed-reader']) {
    const created = await reader.browser.post(path, { name: `Legacy reader ${path}` }, reader.csrf);
    assert.equal(created.status, 200, path);
    assert.match(await created.text(), /id="atom-url"/, path);
  }
  const schedule = await reader.browser.post('/settings/my-schedule', { enabled: '1', time: '06:30' }, reader.csrf);
  assert.equal(schedule.status, 303);
  assert.equal(schedule.headers.get('location'), '/settings/delivery#my-schedule');
});

test('every reachable sub-page and confirmation marks its top destination and sub-page', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb), ('feature.quotas','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const reader = await account('Nav walk reader');
  const sourceId = await addFeed(t.systemDb, reader.workspaceId, 'https://nav.example.test/feed', { title: 'Walk feed' });
  const feedId = (await sql<{ id: string }>`select id from subscription where workspace_id=${reader.workspaceId} and source_id=${sourceId}`.execute(t.systemDb)).rows[0]!.id;
  const devicePage = await reader.browser.post('/sources/devices', { name: 'Walk device' }, reader.csrf);
  assert.equal(devicePage.status, 200);
  const deviceId = (await sql<{ id: string }>`select id from api_token where workspace_id=${reader.workspaceId} and name='Walk device'`.execute(t.systemDb)).rows[0]!.id;
  const readerPage = await reader.browser.post('/settings/delivery/feed-reader', { name: 'Walk reader' }, reader.csrf);
  assert.equal(readerPage.status, 200);
  const readerId = (await sql<{ id: string }>`select id from api_token where workspace_id=${reader.workspaceId} and name='Walk reader'`.execute(t.systemDb)).rows[0]!.id;
  const cases: Array<[string, string, string | null]> = [
    ['/sources', 'Sources', 'Feeds'],
    ['/sources/social', 'Sources', 'Social'],
    ['/sources/newsletters', 'Sources', 'Newsletters'],
    [`/sources/${feedId}/unsubscribe`, 'Sources', null],
    ['/account', 'Account', null],
    ['/account/devices', 'Account', null],
    [`/account/devices/${deviceId}/revoke`, 'Account', null],
    [`/feed-reader/${readerId}/revoke`, 'Settings', null],
    ['/settings', 'Settings', null],
    ['/settings/edition', 'Settings', 'Edition'],
    ['/settings/interests', 'Settings', 'Interests'],
    ['/settings/delivery', 'Settings', 'Delivery'],
    ['/settings/usage', 'Settings', 'Usage'],
    ['/settings/account/delete', 'Account', null],
  ];
  for (const [path, destination, subPage] of cases) {
    const response = await reader.browser.request(path);
    assert.equal(response.status, 200, path);
    const d = doc(await response.text());
    assert.deepEqual([...d.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(a => a.textContent), [destination], path);
    assert.equal(d.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]').length, 1, path);
    if (subPage) assert.deepEqual([...d.querySelectorAll('nav.subnav--inline [aria-current="page"], nav[aria-label="Sources"] [aria-current="page"]')].map(a => a.textContent), [subPage], path);
  }
  const admin = await account('Nav walk admin', true);
  for (const [path, subPage] of [
    ['/settings/models', 'Models'],
    ['/settings/schedule', 'Instance schedule'],
    ['/settings/instance', 'Instance'],
    ['/admin', null],
    ['/admin/accounts', null],
    ['/admin/waitlist', null],
    ['/admin/components', null],
  ] as const) {
    const response = await admin.browser.request(path);
    assert.equal(response.status, 200, path);
    const d = doc(await response.text());
    assert.deepEqual([...d.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(a => a.textContent), ['Settings'], path);
    if (subPage) {
      assert.deepEqual([...d.querySelectorAll('.subnav--tabs .subnav__group-list [aria-current="page"]')].map(a => a.textContent), [subPage], path);
      assert.deepEqual([...d.querySelectorAll('.subnav--menu .subnav__group-list [aria-current="page"]')].map(a => a.textContent), [subPage], path);
      const summary = d.querySelector('.subnav--menu summary.subnav-menu__summary');
      assert.equal(summary?.getAttribute('aria-current'), null, path);
      assert.equal(summary?.textContent?.replace(/\s+/g, ' ').trim(), `Settings: ${subPage}`, path);
      assert.deepEqual([...d.querySelectorAll('.subnav--tabs .subnav__group-label')].map(p => p.textContent), ['Your edition', 'This instance'], path);
    }
  }
});

test('Today, first-run and edition pages link to new paths and not redirects', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const reader = await account('Link check reader');
  const admin = await account('Link check admin', true);
  const editionId = (await sql<{ id: string }>`insert into edition(workspace_id,kind,period,title,html,trace,created_at,updated_at)
    values (${reader.workspaceId},'daily','2026-12-18','Daily edition','<p>Test edition</p>',
      ${JSON.stringify({ minutes: 2, leftOutCount: 0, stories: [] })}::jsonb, now(), now()) returning id`.execute(t.systemDb)).rows[0]!.id;
  const pages: Array<[string, string]> = [
    ['Today (reader)', await reader.browser.get('/today')],
    ['Today (admin)', await admin.browser.get('/today')],
    ['Start models', await admin.browser.get('/start/models')],
    ['Start sources', await admin.browser.get('/start/sources')],
    ['Start schedule', await admin.browser.get('/start/schedule')],
    ['Start first edition', await admin.browser.get('/start/first-edition')],
    ['Editions', await reader.browser.get('/editions')],
    ['Edition', await reader.browser.get(`/editions/${editionId}`)],
    ['Left out', await reader.browser.get(`/editions/${editionId}/left-out`)],
  ];
  const redirecting = new Set(['/devices', '/sources/devices', '/social', '/newsletters', '/feed-reader', '/sources/feed-reader', '/settings/my-schedule']);
  const oldSourceAnchors = new Set(['#newsletters', '#social', '#devices']);
  for (const [label, html] of pages) {
    const d = doc(html);
    for (const anchor of d.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href') ?? '';
      const url = new URL(href, 'https://example.test');
      if (url.origin !== 'https://example.test') continue;
      assert.ok(!redirecting.has(url.pathname), `${label}: links to redirect ${href}`);
      if (url.pathname === '/sources') assert.ok(!oldSourceAnchors.has(url.hash), `${label}: uses old Sources anchor ${href}`);
    }
    const text = d.body.textContent ?? '';
    assert.doesNotMatch(text, /Sources & feeds|Edition settings|Email newsletters|Connected devices/, `${label}: old page name`);
  }
});

test('Today in every state, run progress and first-run pages link to no redirects', async () => {
  const scratch = await setupTestDb();
  try {
    const origin = 'http://127.0.0.1:47811';
    const config = { ...readConfig(), db: scratch.config, port: 47811, publicBaseUrl: origin };
    await seedDemoDatabase(scratch.systemDb, { databaseName: scratch.name, publicBaseUrl: origin, linkSecret: config.linkSecret });
    const app = createApp({ config, appDb: scratch.appDb, systemDb: scratch.systemDb }, {}, {
      jobsEnabled: true, now: () => new Date(`${DEMO_DEFAULT_TODAY}T22:00:00.000Z`),
    });
    const auth = createLoginAuth(scratch.systemDb);
    const tokens = new Map<string, string>();
    const cookieFor = async (account: string) => {
      if (account === 'anon') return '';
      if (!tokens.has(account)) {
        const email = DEMO_ACCOUNTS[account as keyof typeof DEMO_ACCOUNTS].email;
        const outcome = await auth.loginAttempt(email, DEMO_PASSWORD);
        assert.equal(outcome.ok, true, `login ${account}`);
        if (outcome.ok) tokens.set(account, outcome.session.token);
      }
      return `lf_session=${tokens.get(account)}`;
    };
    const get = async (path: string, account: string) => {
      const cookie = await cookieFor(account);
      const response = await app.request(origin + path, { headers: cookie ? { cookie } : {} });
      assert.equal(response.status, 200, `${account} ${path}`);
      return response.text();
    };
    const todayAccounts = [...new Set(SCREENSHOT_TARGETS.filter(t => t.page === 'today').map(t => t.account))];
    assert.ok(todayAccounts.includes('running') && todayAccounts.includes('failed') && todayAccounts.includes('unverified'));
    const pages: Array<[string, string]> = [];
    for (const account of todayAccounts) pages.push([`Today (${account})`, await get('/today', account)]);
    const editions = await get('/editions', 'reader');
    pages.push(['Editions populated', editions], ['Editions empty', await get('/editions', 'fresh')]);
    const latest = /href="\/editions\/([0-9a-f-]{36})"/.exec(editions)?.[1];
    assert.ok(latest, 'a latest edition link');
    pages.push(['Edition', await get(`/editions/${latest}`, 'reader')], ['Left out', await get(`/editions/${latest}/left-out`, 'reader')]);
    const runningToday = pages.find(([label]) => label === 'Today (running)')?.[1] ?? '';
    const runningProgress = /data-poll="(\/runs\/[0-9a-f-]{36}\/progress)"/.exec(runningToday)?.[1];
    assert.ok(runningProgress, 'a running progress path');
    pages.push(['Run progress running', await get(runningProgress, 'running')]);
    pages.push(['Run progress done', await get(`/runs/${demoUuid('run', `reader:${DEMO_DEFAULT_TODAY}`)}/progress`, 'reader')]);
    pages.push(['Run progress failed', await get(`/runs/${demoUuid('run', `failed:${DEMO_DEFAULT_TODAY}`)}/progress`, 'failed')]);
    for (const [path, account] of [
      ['/start/models', 'admin'], ['/start/sources', 'admin'], ['/start/sources', 'fresh'],
      ['/start/schedule', 'admin'], ['/start/schedule', 'fresh'], ['/start/first-edition', 'sourced'],
    ] as const) pages.push([`First run ${path} (${account})`, await get(path, account)]);
    const redirecting = new Set(['/devices', '/sources/devices', '/social', '/newsletters', '/feed-reader', '/sources/feed-reader', '/settings/my-schedule']);
    const oldSourceAnchors = new Set(['#newsletters', '#social', '#devices']);
    for (const [label, html] of pages) {
      const d = doc(html);
      for (const anchor of d.querySelectorAll('a[href]')) {
        const href = anchor.getAttribute('href') ?? '';
        const url = new URL(href, 'https://example.test');
        if (url.origin !== 'https://example.test') continue;
        assert.ok(!redirecting.has(url.pathname), `${label}: links to redirect ${href}`);
        if (url.pathname === '/sources') assert.ok(!oldSourceAnchors.has(url.hash), `${label}: uses old Sources anchor ${href}`);
      }
    }
  } finally {
    await teardownTestDb(scratch);
  }
});
