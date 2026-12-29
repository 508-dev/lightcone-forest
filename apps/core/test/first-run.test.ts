// First run in the browser: the one-time setup link, the first account as instance admin, and the
// checklist order. Scratch database; the models are a dead loopback port.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { firstRunMessage, firstRunState, issueFirstRunToken, sameHash, SETUP_KEY } from '../src/first-run.ts';
import { hashToken } from '../src/tokens.ts';
import { getSetting } from '../src/edition/settings.ts';
import { Browser, field } from './ui-helpers.ts';
import { deadUrl, enrichFor, signedIn } from './run-fixtures.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });
const password = 'a synthetic first-run password';
const config = readConfig();
const browser = () => new Browser(createApp({ config: { ...config, db: t.config }, appDb: t.appDb, systemDb: t.systemDb }), config.publicBaseUrl);
const form = (overrides: Record<string, string> = {}) =>
  ({ workspace: 'First Light', email: 'admin@example.test', password, timezone: 'Pacific/Auckland', ...overrides });

test('the setup link: printed while no account exists, refused when wrong, expired or replaced, CSRF-checked', async () => {
  const token = (await issueFirstRunToken(t.systemDb))!;
  assert.match(token, /^[\w-]{43}$/);
  assert.match(firstRunMessage('http://127.0.0.1:47801/', token), new RegExp(`http://127\\.0\\.0\\.1:47801/setup\\?token=${token}\\n`));
  const stored = JSON.stringify((await sql`select value from instance_setting where key=${SETUP_KEY}`.execute(t.systemDb)).rows);
  assert.doesNotMatch(stored, new RegExp(token), 'only the hash is stored');

  const b = browser();
  const login = await b.get('/login');
  assert.match(login, /No account exists yet\. Open the one-time setup link/);
  for (const path of ['/setup', '/setup?token=', `/setup?token=${token.slice(0, -1)}x`]) {
    const refused = await b.request(path);
    assert.equal(refused.status, 403, path);
    assert.match(await refused.text(), /wrong, expired, or already used/);
  }
  const page = await b.get(`/setup?token=${token}`);
  assert.match(page, /Set up Lightcone Forest/);
  assert.match(page, /<input id="timezone" name="timezone"[^>]*value="UTC"[^>]*data-local-timezone/, 'the browser fills in its own zone');
  assert.match(page, /<option value="Europe\/Berlin">/);
  const csrf = field(page, 'csrf');

  // CSRF: a missing or wrong token, or another origin, is refused and creates nothing.
  assert.equal((await b.post('/setup', { ...form(), token }, 'wrong')).status, 403);
  assert.equal((await b.request('/setup', { method: 'POST', headers: { origin: 'https://evil.example.test' },
    body: new URLSearchParams({ ...form(), token, csrf }) })).status, 403);
  assert.equal(await firstRunState(t.systemDb, token), 'open');

  // Invalid input comes back with the values kept, except the password, and creates nothing.
  const invalid = await b.post('/setup', { ...form({ password: 'short', timezone: 'Mars/Olympus' }), token }, csrf);
  assert.equal(invalid.status, 303);
  assert.equal(invalid.headers.get('location'), `/setup?token=${token}`);
  const again = await b.get(invalid.headers.get('location')!);
  assert.match(again, /Choose a time zone from the list/);
  assert.match(again, /id="password-error"/);
  assert.match(again, /value="First Light"/);
  assert.match(again, /value="Mars\/Olympus"/);
  assert.doesNotMatch(again, /data-local-timezone/, 'the reader\'s own choice is kept');
  assert.doesNotMatch(again, /value="short"/);
  assert.equal((await sql`select 1 from login_identity`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from workspace where name='First Light'`.execute(t.systemDb)).rows.length, 0);

  // Expired after 24 hours.
  const later = new Date(Date.now() + 24 * 3600_000 + 1000);
  assert.equal(await firstRunState(t.systemDb, token, later), 'invalid');
  assert.equal(await firstRunState(t.systemDb, token, new Date(Date.now() + 23 * 3600_000)), 'open');
  await sql`update instance_setting set value=jsonb_set(value,'{expiresAt}',to_jsonb(${new Date(Date.now() - 1000).toISOString()}::text)) where key=${SETUP_KEY}`.execute(t.systemDb);
  assert.equal((await b.request(`/setup?token=${token}`)).status, 403);
  assert.equal((await b.post('/setup', { ...form(), token }, csrf)).status, 403);

  // A new start prints a new link; the earlier one stops working.
  const next = (await issueFirstRunToken(t.systemDb))!;
  assert.notEqual(next, token);
  assert.equal(await firstRunState(t.systemDb, token), 'invalid');
  assert.equal(await firstRunState(t.systemDb, next), 'open');
});

test('setup creates the workspace and the instance admin, signs in, lands on Today; then /setup is gone', async () => {
  const token = (await issueFirstRunToken(t.systemDb))!;
  const b = browser();
  const csrf = field(await b.get(`/setup?token=${token}`), 'csrf');
  const done = await b.post('/setup', { ...form(), token }, csrf);
  assert.equal(done.status, 303);
  assert.equal(done.headers.get('location'), '/today');
  assert.match(done.headers.get('set-cookie')!, /lf_session=/);
  const today = await b.request('/today');
  assert.equal(today.status, 200);
  const todayHtml = await today.text();
  assert.match(todayHtml, /href="\/start\/models">Connect your models<\/a>/);
  assert.match(todayHtml, /href="\/settings\/models">Open model settings<\/a>/);

  const user = (await sql<{ id: string; is_admin: boolean; workspace_id: string; name: string; email: string; role: string }>`
    select u.id, u.is_admin, u.workspace_id, w.name, l.email, m.role from app_user u join workspace w on w.id=u.workspace_id
    join login_identity l on l.user_id=u.id join membership m on m.user_id=u.id`.execute(t.systemDb)).rows;
  assert.equal(user.length, 1);
  assert.deepEqual({ ...user[0], id: undefined, workspace_id: undefined },
    { id: undefined, workspace_id: undefined, is_admin: true, name: 'First Light', email: 'admin@example.test', role: 'owner' });
  assert.equal(await getSetting(t.systemDb, user[0]!.workspace_id, 'edition.timezone'), 'Pacific/Auckland');
  assert.equal((await b.request('/settings/models')).status, 200, 'the admin opens Settings → Models');

  // Reuse, and any later visit: 404. No new link is printed.
  assert.equal((await b.request(`/setup?token=${token}`)).status, 404);
  assert.equal((await b.post('/setup', { ...form({ workspace: 'Second', email: 'second@example.test' }), token }, csrf)).status, 404);
  assert.equal((await browser().request('/setup')).status, 404);
  assert.equal(await issueFirstRunToken(t.systemDb), null);
  assert.equal((await sql`select 1 from instance_setting where key=${SETUP_KEY}`.execute(t.systemDb)).rows.length, 0);
  assert.doesNotMatch(await browser().get('/login'), /No account exists yet/);
  // The password works for an ordinary sign-in.
  const fresh = browser();
  const signIn = await fresh.post('/login', { email: 'admin@example.test', password }, field(await fresh.get('/login'), 'csrf'));
  assert.equal(signIn.headers.get('location'), '/today');

  // The CLI path keeps working, and makes ordinary accounts once an admin exists.
  const ws = await createWorkspaceUser(t.systemDb, 'Scripted', 'reader');
  await withSystem(t.systemDb, db => inviteUser(db, ws.slug, 'scripted@example.test'));
  assert.deepEqual((await sql<{ is_admin: boolean }>`select u.is_admin from app_user u join login_identity l on l.user_id=u.id
    where l.email='scripted@example.test'`.execute(t.systemDb)).rows, [{ is_admin: false }]);
});

test('admin-only pages are refused to other accounts; non-admin first run skips models and leads with sources', async () => {
  const reader = await signedIn(t, 'Checklist reader', { enrich: enrichFor(await deadUrl()) });
  assert.deepEqual((await sql`select is_admin from app_user where id=${reader.session.userId}`.execute(t.systemDb)).rows, [{ is_admin: false }]);
  assert.equal((await reader.browser.request('/settings/models')).status, 403);
  assert.equal((await reader.browser.request('/start/models')).status, 403);
  const today = await reader.browser.get('/today');
  const words = today.replace(/<[^>]+>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const progress = today.slice(today.indexOf('class="flow-steps"'));
  const order = ['Password', 'Sources', 'First edition'].map((label) => progress.indexOf(label));
  assert.ok(order.every((at) => at >= 0), JSON.stringify(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'password, then sources, then the first edition');
  assert.doesNotMatch(today, /href="\/settings\/models"/, 'no admin model settings link for other accounts');
  assert.doesNotMatch(today, /href="\/start\/models"/, 'no models first-run step for other accounts');
  assert.doesNotMatch(words, /model settings|Settings → Models/i, 'non-admin readers never see model settings');
  assert.match(today, /href="\/start\/sources">Add your sources<\/a>/);
});

test('the setup token is compared in constant time, by its hash', () => {
  const hash = hashToken('a synthetic setup token');
  assert.equal(sameHash(hash, hashToken('a synthetic setup token')), true);
  assert.equal(sameHash(hash, hashToken('another token')), false);
  assert.equal(sameHash(hash, hash.slice(0, 10)), false, 'a different length is a mismatch, not an error');
  assert.equal(sameHash(hash, ''), false);
});
