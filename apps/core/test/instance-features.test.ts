import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { features, saveFeatures } from '../src/instance/features.ts';
import { listSchedules } from '../src/schedule.ts';
import { deadUrl, enrichFor, signedIn } from './run-fixtures.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

test('features use stored values and environment overrides, and audit changes', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Feature audit', 'reader');
  assert.deepEqual((await features(t.systemDb, {})).values, { signup: 'closed', billing: false, quotas: false, reader_schedules: false });
  await saveFeatures(t.systemDb, { signup: 'waitlist', billing: true, quotas: true, reader_schedules: true }, ws.userId);
  assert.deepEqual((await features(t.systemDb, {})).values, { signup: 'waitlist', billing: true, quotas: true, reader_schedules: true });
  const overrides = await features(t.systemDb, { LF_SIGNUP: 'open', LF_BILLING: 'off', LF_QUOTAS: 'off', LF_READER_SCHEDULES: 'off' });
  assert.deepEqual(overrides.values, { signup: 'open', billing: false, quotas: false, reader_schedules: false });
  assert.equal(overrides.environment.length, 4);
  const history = await sql<{ n: number }>`select count(*)::int as n from instance_setting_change where user_id=${ws.userId} and key like 'feature.%'`.execute(t.systemDb);
  assert.equal(history.rows[0]!.n, 4);
  await saveFeatures(t.systemDb, { signup: 'closed', billing: false, quotas: false, reader_schedules: false }, ws.userId);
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
  assert.equal((await reader.browser.request('/settings/my-schedule')).status, 403);
  const page = await reader.browser.get('/today');
  for (const secret of ['private-endpoint', 'private-model-name', 'private-api-key']) assert.ok(!page.includes(secret));
  assert.equal((await reader.browser.request('/settings/models')).status, 403);
  const changed = await admin.browser.post('/settings/instance', { signup: 'closed', billing: 'off', quotas: 'off', reader_schedules: 'on' }, admin.csrf);
  assert.equal(changed.status, 303);
  const newer = await createWorkspaceUser(t.systemDb, 'Hosted default', 'reader');
  const newSchedule = (await listSchedules(t.systemDb, newer.workspaceId))[0]!;
  assert.deepEqual([newSchedule.enabled, newSchedule.local_time], [true, '06:00']);
  assert.equal((await listSchedules(t.systemDb, reader.workspaceId))[0]!.enabled, false, 'existing schedule unchanged');
  assert.equal((await reader.browser.post('/settings/my-schedule', { enabled: '1', time: '07:30', workspace: newer.workspaceId }, reader.csrf)).status, 303);
  assert.equal((await listSchedules(t.systemDb, reader.workspaceId))[0]!.local_time, '07:30');
  assert.equal((await listSchedules(t.systemDb, newer.workspaceId))[0]!.local_time, '06:00');
  assert.equal((await reader.browser.post('/settings/schedule', { workspace: newer.workspaceId, time: '09:00' }, reader.csrf)).status, 403);
});
