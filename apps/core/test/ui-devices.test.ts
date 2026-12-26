import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { hashToken } from '../src/tokens.ts';
import { resolveToken } from '../src/auth.ts';
import { Browser, field } from './ui-helpers.ts';
let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });
async function fixture(name: string) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const setup = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, `${ws.slug}@example.test`));
  const auth = createLoginAuth(t.systemDb);
  const login = await auth.finishSetup(setup, 'synthetic device test password');
  if (typeof login === 'string') throw new Error(login);
  const browser = new Browser(createApp({config: readConfig(), appDb:t.appDb, systemDb:t.systemDb}));
  browser.cookies.set('lf_session', login.token);
  return {...ws, browser};
}
test('devices create ingest-only hashed tokens, show once, confirm and revoke', async () => {
  const a = await fixture('Device A'); const b = await fixture('Device B');
  for (const old of ['/devices', '/sources/devices']) {
    const oldUrl = await a.browser.request(old);
    assert.equal(oldUrl.status, 303, old);
    assert.equal(oldUrl.headers.get('location'), '/account/devices', old);
  }
  assert.match(await a.browser.get('/account/devices'), /<h1 class="page-title">Devices<\/h1>/);
  assert.match(await a.browser.get('/account/devices'), /<nav aria-label="Account"><a href="\/account">Back to Account<\/a><\/nav>/);
  const csrf = field(await a.browser.get('/account/devices'), 'csrf');
  const response = await a.browser.post('/account/devices', {name:'Firefox <desktop>', scopes:'admin', user_id:b.userId, workspace_id:b.workspaceId}, csrf);
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text(); const token = /<code class="mono" id="device-token">(lf_[\w-]+)<\/code>/.exec(body)?.[1];
  assert.ok(token); assert.match(body, /Firefox &lt;desktop&gt;/);
  const rows = (await sql<{id:string;token_hash:string;scopes:string[];user_id:string;workspace_id:string}>`select * from api_token where user_id=${a.userId}`.execute(t.systemDb)).rows;
  assert.equal(rows.length, 1); const row = rows[0]!;
  assert.equal(row.token_hash, hashToken(token)); assert.deepEqual(row.scopes, ['ingest']);
  assert.equal(row.workspace_id, a.workspaceId); assert.equal(row.user_id, a.userId);
  assert.ok(await resolveToken(t.systemDb, token));
  assert.ok(!(await a.browser.get('/account/devices')).includes(token));
  assert.ok(!(await b.browser.get('/account/devices')).includes('Firefox &lt;desktop&gt;'));
  const oldRevoke = await a.browser.request(`/devices/${row.id}/revoke`);
  assert.equal(oldRevoke.status, 303);
  assert.equal(oldRevoke.headers.get('location'), `/account/devices/${row.id}/revoke`);
  const path = `/account/devices/${row.id}/revoke`;
  assert.equal((await b.browser.request(path)).status, 404);
  assert.equal((await b.browser.post(path, {}, field(await b.browser.get('/account/devices'), 'csrf'))).status, 404);
  assert.equal((await a.browser.post(path, {}, 'wrong')).status, 403);
  const confirm = await a.browser.get(path);
  assert.match(confirm, /<h1 class="page-title">Revoke this device\?<\/h1>/);
  assert.match(confirm, /<dt>Device<\/dt><dd>Firefox &lt;desktop&gt;<\/dd>/);
  assert.match(confirm, /Confirm revoke/); assert.ok(await resolveToken(t.systemDb, token));
  const revoked = await a.browser.post(path, {}, csrf);
  assert.equal(revoked.status, 303);
  assert.equal(revoked.headers.get('location'), '/account/devices');
  assert.equal(await resolveToken(t.systemDb, token), null);
  assert.equal((await sql`select id from api_token where id=${row.id}`.execute(t.systemDb)).rows.length, 1);
  const legacy = await a.browser.post('/account/devices', { name: 'Legacy revoke device' }, csrf);
  assert.equal(legacy.status, 200);
  const legacyToken = /<code class="mono" id="device-token">(lf_[\w-]+)<\/code>/.exec(await legacy.text())?.[1];
  assert.ok(legacyToken);
  const legacyId = (await sql<{ id: string }>`select id from api_token where workspace_id=${a.workspaceId} and name='Legacy revoke device'`.execute(t.systemDb)).rows[0]!.id;
  const legacyRevoked = await a.browser.post(`/devices/${legacyId}/revoke`, {}, csrf);
  assert.equal(legacyRevoked.status, 303);
  assert.equal(legacyRevoked.headers.get('location'), '/account/devices');
  assert.equal(await resolveToken(t.systemDb, legacyToken), null);
  assert.equal((await a.browser.post(`/devices/${legacyId}/revoke`, {}, 'wrong')).status, 403);
});
test('devices filter another user in the same workspace and the same user in another workspace', async () => {
  const a = await fixture('Device isolation'); const b = await fixture('Other device workspace');
  await sql`insert into membership(user_id,workspace_id,role) values (${a.userId},${b.workspaceId},'owner')`.execute(t.systemDb);
  await sql`insert into membership(user_id,workspace_id,role) values (${b.userId},${a.workspaceId},'owner')`.execute(t.systemDb);
  const rows = (await sql<{id:string}>`insert into api_token(user_id,workspace_id,name,scopes,token_hash) values
    (${a.userId},${b.workspaceId},'Other workspace secret',array['ingest'],'synthetic-other-workspace'),
    (${b.userId},${a.workspaceId},'Other user secret',array['ingest'],'synthetic-other-user') returning id`.execute(t.systemDb)).rows;
  const page = await a.browser.get('/account/devices'); assert.doesNotMatch(page, /Other workspace secret|Other user secret/);
  for (const {id} of rows) {
    assert.equal((await a.browser.request(`/account/devices/${id}/revoke`)).status, 404);
    assert.equal((await a.browser.post(`/account/devices/${id}/revoke`, {}, field(page,'csrf'))).status, 404);
  }
});
