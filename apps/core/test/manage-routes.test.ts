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
    ['/devices', '/sources/devices'],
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
    ['/sources/devices', 'Devices'],
  ] as const) {
    const d = doc(await reader.browser.get(path));
    assert.deepEqual([...d.querySelectorAll('nav[aria-label="Sources"] [aria-current="page"]')].map(a => a.textContent), [label], path);
    assert.deepEqual([...d.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(a => a.textContent), ['Sources'], path);
  }
  for (const [path, label] of [
    ['/settings/edition', 'Edition'],
    ['/settings/interests', 'Interests'],
    ['/settings/delivery', 'Delivery'],
  ] as const) {
    const d = doc(await reader.browser.get(path));
    assert.deepEqual([...d.querySelectorAll('nav[aria-label="Settings"] [aria-current="page"]')].map(a => a.textContent), [label], path);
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
  const edition = doc(await reader.browser.get('/settings/edition'));
  assert.deepEqual([...edition.querySelectorAll('nav[aria-label="Settings"] a')].map(a => a.textContent), ['Edition', 'Interests', 'Delivery', 'Usage']);
  for (const path of ['/sources', '/sources/social', '/sources/newsletters', '/sources/devices', '/settings/delivery', '/today']) {
    assert.doesNotMatch(await reader.browser.get(path), /href="\/settings\/models"/, path);
  }
  assert.equal((await reader.browser.post('/settings/models', { endpoint: 'chat', base_url: 'https://example.test/v1', model: 'x', action: 'save' }, reader.csrf)).status, 403);
  assert.equal((await admin.browser.request('/settings/models')).status, 200);
  const adminSettings = await admin.browser.get('/settings');
  assert.match(adminSettings, /href="\/settings\/models"/);
  assert.match(adminSettings, /href="\/settings\/schedule"/);
  assert.match(adminSettings, /href="\/settings\/instance"/);
});

test('legacy POST endpoints keep working after the moves', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const reader = await account('Legacy POST reader');
  const device = await reader.browser.post('/devices', { name: 'Legacy device' }, reader.csrf);
  assert.equal(device.status, 200);
  assert.match(await device.text(), /id="device-token"/);
  for (const path of ['/feed-reader', '/sources/feed-reader']) {
    const created = await reader.browser.post(path, { name: `Legacy reader ${path}` }, reader.csrf);
    assert.equal(created.status, 200, path);
    assert.match(await created.text(), /id="atom-url"/, path);
  }
  const schedule = await reader.browser.post('/settings/my-schedule', { enabled: '1', time: '06:30' }, reader.csrf);
  assert.equal(schedule.status, 303);
  assert.equal(schedule.headers.get('location'), '/settings/delivery#my-schedule');
});
