import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as admin from '../src/admin.ts';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { features, initializeSchedule, saveFeatures } from '../src/instance/features.ts';
import { saveMailSettings } from '../src/mail/settings.ts';
import { listSchedules, nextSlot, tick } from '../src/schedule.ts';
import { createFirstAdmin, issueFirstRunToken } from '../src/first-run.ts';
import { inviteUser } from '../src/login-auth.ts';
import { assertCsrf, deadUrl, enrichFor, signedIn } from './run-fixtures.ts';
import { JSDOM } from 'jsdom';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

test('features use stored values and environment overrides, and audit changes', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Feature audit', 'reader');
  await sql`update app_user set is_admin = true where id = ${ws.userId}`.execute(t.systemDb);
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: '2525', security: 'none', username: '', password: '',
    fromAddress: 'noreply@example.test', fromName: '', replyTo: '', allowSelfSigned: false,
  }, null, {});
  assert.deepEqual((await features(t.systemDb, {})).values, { signup: 'closed', billing: false, quotas: false, reader_schedules: false, packs: true, shared_prefetch: false, search_indexing: 'off', edition_mail: true });
  await saveFeatures(t.systemDb, { signup: 'waitlist', billing: true, quotas: true, reader_schedules: true, packs: false, shared_prefetch: true, search_indexing: 'all', edition_mail: true }, ws.userId);
  assert.deepEqual((await features(t.systemDb, {})).values, { signup: 'waitlist', billing: true, quotas: true, reader_schedules: true, packs: false, shared_prefetch: true, search_indexing: 'all', edition_mail: true });
  const overrides = await features(t.systemDb, { LF_SIGNUP: 'open', LF_BILLING: 'off', LF_QUOTAS: 'off', LF_READER_SCHEDULES: 'off', LF_PACKS: 'on', LF_SHARED_PREFETCH: 'off', LF_SEARCH_INDEXING: 'off' });
  assert.deepEqual(overrides.values, { signup: 'open', billing: false, quotas: false, reader_schedules: false, packs: true, shared_prefetch: false, search_indexing: 'off', edition_mail: true });
  assert.equal(overrides.environment.length, 7);
  await saveFeatures(t.systemDb, { signup: 'closed', billing: false, quotas: false, reader_schedules: false, packs: true, shared_prefetch: false, search_indexing: 'off', edition_mail: true }, ws.userId,
    { LF_SIGNUP: 'open', LF_BILLING: 'off', LF_QUOTAS: 'off', LF_READER_SCHEDULES: 'off', LF_PACKS: 'off', LF_SHARED_PREFETCH: 'off', LF_SEARCH_INDEXING: 'off' });
  assert.deepEqual((await features(t.systemDb, {})).values, { signup: 'waitlist', billing: true, quotas: true, reader_schedules: true, packs: false, shared_prefetch: true, search_indexing: 'all', edition_mail: true });
  assert.deepEqual((await features(t.systemDb, { LF_SIGNUP: 'invalid', LF_BILLING: 'invalid', LF_PACKS: 'invalid', LF_SHARED_PREFETCH: 'invalid', LF_SEARCH_INDEXING: 'invalid' })).values,
    { signup: 'closed', billing: false, quotas: true, reader_schedules: true, packs: false, shared_prefetch: false, search_indexing: 'off', edition_mail: true });
  const history = await sql<{ n: number }>`select count(*)::int as n from instance_setting_change where user_id=${ws.userId} and key like 'feature.%'`.execute(t.systemDb);
  assert.equal(history.rows[0]!.n, 8);
  await saveFeatures(t.systemDb, { signup: 'closed', billing: false, quotas: false, reader_schedules: false, packs: true, shared_prefetch: false, search_indexing: 'off', edition_mail: true }, ws.userId);
  await sql`update app_user set is_admin = false where id = ${ws.userId}`.execute(t.systemDb);
});

test('new workspace defaults, reader schedule isolation, and model privacy', async () => {
  const url = await deadUrl();
  const cfg = enrichFor(`${url}/private-endpoint`);
  cfg.articleSummary.model = 'private-model-name';
  cfg.articleSummary.apiKey = 'private-api-key';
  const admin = await signedIn(t, 'Feature admin', { enrich: cfg });
  const reader = await signedIn(t, 'Feature reader', { enrich: cfg });
  assert.equal((await listSchedules(t.systemDb, reader.workspaceId))[0]!.enabled, false);
  assert.equal((await reader.browser.request('/settings/instance')).status, 403);
  assert.equal((await reader.browser.post('/settings/instance/fetching', {infoUrl:'https://info.example.test/',optOut:'example.test'}, reader.csrf)).status, 403);
  await assertCsrf(admin.browser, admin.csrf, ['/settings/instance/fetching'], {infoUrl:'https://info.example.test/',optOut:'example.test'});
  assert.equal((await admin.browser.post('/settings/instance/fetching', {infoUrl:'https://info.example.test/owners',optOut:'example.test\nsub.example.org'}, admin.csrf)).status, 303);
  const fetching = await admin.browser.get('/settings/instance');
  assert.ok(fetching.includes('https://info.example.test/owners'));
  assert.ok(fetching.includes('example.test'));
  assert.equal((await reader.browser.request('/settings/my-schedule')).status, 403);
  assert.equal((await reader.browser.post('/settings/my-schedule', { enabled: '1', time: '06:00' }, reader.csrf)).status, 403);
  await assertCsrf(admin.browser, admin.csrf, ['/settings/instance'], { signup: 'open', billing: 'on', quotas: 'on', reader_schedules: 'on', packs: 'on', shared_prefetch: 'on', search_indexing: 'on' });
  await assertCsrf(admin.browser, admin.csrf, ['/settings/instance/prefetch'], { modelSharePercent: '50', chatRpm: '60', embeddingRpm: '60' });
  await assertCsrf(reader.browser, reader.csrf, ['/settings/my-schedule'], { time: '06:00', enabled: '1' });
  const page = await reader.browser.get('/today');
  for (const secret of ['private-endpoint', 'private-model-name', 'private-api-key']) assert.ok(!page.includes(secret));
  assert.equal((await reader.browser.request('/settings/models')).status, 403);
  assert.doesNotMatch(await reader.browser.get('/settings'), /href="\/settings\/models"/);
  assert.match(await admin.browser.get('/settings'), /href="\/settings\/models"/);
  const changed = await admin.browser.post('/settings/instance', { signup: 'closed', billing: 'off', quotas: 'off', reader_schedules: 'on', packs: 'on', shared_prefetch: 'off', search_indexing: 'off' }, admin.csrf);
  assert.equal(changed.status, 303);
  const newer = await createWorkspaceUser(t.systemDb, 'Hosted default', 'reader');
  const newSchedule = (await listSchedules(t.systemDb, newer.workspaceId))[0]!;
  assert.deepEqual([newSchedule.enabled, newSchedule.local_time], [true, '06:00']);
  assert.equal((await listSchedules(t.systemDb, reader.workspaceId))[0]!.enabled, false, 'existing schedule unchanged');
  assert.equal((await reader.browser.post('/settings/my-schedule', { enabled: '1', time: '07:30', workspace: newer.workspaceId }, reader.csrf)).status, 303);
  assert.equal((await listSchedules(t.systemDb, reader.workspaceId))[0]!.local_time, '07:30');
  assert.equal((await listSchedules(t.systemDb, newer.workspaceId))[0]!.local_time, '06:00');
  assert.equal((await reader.browser.post('/settings/schedule', { workspace: newer.workspaceId, time: '09:00' }, reader.csrf)).status, 403);
  const overrides = { LF_SIGNUP: 'open', LF_BILLING: 'on', LF_QUOTAS: 'on', LF_READER_SCHEDULES: 'off', LF_PACKS: 'off', LF_SHARED_PREFETCH: 'off', LF_SEARCH_INDEXING: 'off', LF_EDITION_MAIL: 'off' };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, overrides);
    const html = await admin.browser.get('/settings/instance');
    const dom = new JSDOM(html);
    try {
      for (const key of ['signup', 'billing', 'quotas', 'reader_schedules', 'packs', 'shared_prefetch', 'search_indexing', 'edition_mail']) {
        assert.equal((dom.window.document.querySelector(`#${key}`) as HTMLSelectElement).disabled, true);
      }
      for (const [key, expected] of Object.entries({ signup: 'open', billing: 'on', quotas: 'on', reader_schedules: 'off', packs: 'off', shared_prefetch: 'off', search_indexing: 'off', edition_mail: 'off' })) {
        assert.equal((dom.window.document.querySelector(`#${key}`) as HTMLSelectElement).value, expected);
      }
    }
    finally { dom.window.close(); }
    for (const key of Object.keys(overrides)) assert.ok(html.includes(`Set by the environment (${key}). Change it there and restart the core.`));
    await admin.browser.post('/settings/instance', { signup: 'closed', billing: 'off', quotas: 'off', reader_schedules: 'off', packs: 'on', shared_prefetch: 'off', search_indexing: 'off' }, admin.csrf);
    assert.deepEqual((await features(t.systemDb, {})).values, { signup: 'closed', billing: false, quotas: false, reader_schedules: true, packs: true, shared_prefetch: false, search_indexing: 'off', edition_mail: true });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('new schedules start at the next local slot, without a false missed run', async () => {
  for (const [i, time, zone] of [[0, '2026-06-10T03:00:00Z', 'UTC'], [1, '2026-06-10T09:00:00Z', 'UTC'],
    [2, '2026-06-10T20:00:00Z', 'UTC'], [3, '2026-06-10T17:00:00Z', 'Pacific/Auckland']] as const) {
    await sql`update edition_schedule set enabled=false`.execute(t.systemDb);
    const slug = `clock-${i}`;
    const row = (await sql<{id:string}>`insert into workspace(name,slug) values (${slug},${slug}) returning id`.execute(t.systemDb)).rows[0]!;
    await admin.createUser(t.systemDb, slug, 'reader');
    await sql`insert into workspace_setting(workspace_id,key,value) values (${row.id},'edition.timezone',${JSON.stringify(zone)}::jsonb)`.execute(t.systemDb);
    const now = new Date(time);
    await initializeSchedule(t.systemDb, row.id, now);
    const schedule = (await listSchedules(t.systemDb, row.id))[0]!;
    assert.equal(schedule.enabled, true);
    assert.deepEqual((await tick(t.systemDb, now)).filter(o => o.workspaceId === row.id), []);
    const unchanged = (await listSchedules(t.systemDb, row.id))[0]!;
    assert.equal(unchanged.last_outcome, null);
    const next = nextSlot(schedule, zone, now, 12)!;
    assert.ok(next.at.getTime() > now.getTime());
    assert.equal((await tick(t.systemDb, next.at)).find(o => o.workspaceId === row.id)?.outcome, 'queued');
  }
});

test('setup and CLI creation obey the default; invitations do not create workspaces', async () => {
  for (const enabled of [false, true]) {
    const scratch = await setupTestDb();
    try {
      if (enabled) await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb)`.execute(scratch.systemDb);
      const now = new Date('2026-06-10T09:00:00Z');
      const token = (await issueFirstRunToken(scratch.systemDb, now))!;
      const result = await createFirstAdmin(scratch.systemDb, token, { workspace: 'Setup workspace', email: 'setup@example.test',
        password: 'a strong synthetic password', timezone: 'Pacific/Auckland' }, now);
      assert.equal(typeof result, 'object');
      const setup = (await sql<{id:string}>`select id from workspace where slug='setup-workspace'`.execute(scratch.systemDb)).rows[0]!;
      const row = (await listSchedules(scratch.systemDb, setup.id))[0]!;
      assert.equal(row.enabled, enabled);
      if (enabled) {
        assert.equal(row.last_day, '2026-06-10');
        assert.deepEqual((await tick(scratch.systemDb, now)).filter(o => o.workspaceId === setup.id), []);
        assert.equal((await listSchedules(scratch.systemDb, setup.id))[0]!.last_outcome, null);
      }
      const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
      await promisify(execFile)(process.execPath, [cli, 'admin', 'create-workspace', '--name', 'CLI workspace'], { env: { ...process.env, LF_DB_NAME: scratch.name } });
      const cliWs = (await sql<{id:string}>`select id from workspace where slug='cli-workspace'`.execute(scratch.systemDb)).rows[0]!;
      assert.equal((await listSchedules(scratch.systemDb, cliWs.id))[0]!.enabled, enabled);
      await inviteUser(scratch.systemDb, 'cli-workspace', 'invite@example.test');
      assert.equal((await sql<{n:number}>`select count(*)::int as n from workspace`.execute(scratch.systemDb)).rows[0]!.n, 2);
      assert.equal((await listSchedules(scratch.systemDb, cliWs.id))[0]!.enabled, enabled);
    } finally { await teardownTestDb(scratch); }
  }
});

test('the Instance page explains all three search indexing choices and saves the demo-only value', async () => {
  const admin = await signedIn(t, 'Search indexing admin');
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  try {
    const page = await admin.browser.get('/settings/instance');
    const dom = new JSDOM(page);
    try {
      const select = dom.window.document.querySelector('#search_indexing') as HTMLSelectElement;
      assert.deepEqual([...select.options].map(o => [o.value, o.textContent]), [
        ['off', 'Off'], ['demo', 'Only the public demo edition'], ['all', 'Everything'],
      ]);
      assert.equal(select.value, 'off');
      const describedBy = select.getAttribute('aria-describedby') ?? '';
      const hint = dom.window.document.getElementById('search_indexing-hint');
      assert.ok(hint && describedBy.split(' ').includes('search_indexing-hint'), 'the control is tied to its explanation');
      assert.match(hint!.textContent!, /Off exposes nothing/i);
      assert.match(hint!.textContent!, /Only the public demo edition lets search engines index the clean \/demo pages/i);
      assert.match(hint!.textContent!, /Everything lets search engines index every public page/i);
    } finally { dom.window.close(); }
    const saved = await admin.browser.post('/settings/instance', {
      signup: 'closed', billing: 'off', quotas: 'off', reader_schedules: 'off', packs: 'on', shared_prefetch: 'off',
      search_indexing: 'demo', edition_mail: 'on',
    }, admin.csrf);
    assert.equal(saved.status, 303);
    assert.equal((await features(t.systemDb, {})).values.search_indexing, 'demo');
  } finally {
    await sql`update app_user set is_admin = false where id = ${admin.userId}`.execute(t.systemDb);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'off' }, admin.userId);
  }
});
