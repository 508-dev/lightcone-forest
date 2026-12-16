import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser, LOGIN_ERROR } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { AddressLimiter, safeNext } from '../src/server/ui/protection.ts';
import { Browser, field } from './ui-helpers.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });
const password = 'a synthetic test password';
async function fixture(name: string, https = false) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const email = `${ws.slug}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const config = readConfig(); if (https) config.publicBaseUrl = 'https://example.test';
  const app = createApp({config, appDb: t.appDb, systemDb: t.systemDb});
  return { ws, email, token, app, browser: new Browser(app, config.publicBaseUrl) };
}

test('setup GET is inert; POST signs in with HTTP cookie and replay is rejected', async () => {
  const {browser, token} = await fixture('HTTP setup');
  const path = `/setup/${token}`;
  const page = await browser.get(path);
  assert.match(await browser.get(path), /Set your password/);
  const response = await browser.post(path, {password}, field(page,'csrf'));
  assert.equal(response.status, 303);
  const cookie = response.headers.get('set-cookie')!;
  assert.match(cookie, /lf_session=/); assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/); assert.match(cookie, /Path=\//); assert.doesNotMatch(cookie, /Secure/);
  assert.equal((await browser.request(path)).status, 400);
  const account = await browser.request('/account');
  assert.equal(account.status, 200); assert.match(account.headers.get('content-security-policy')!, /default-src 'none'/);
  assert.equal(account.headers.get('cache-control'), 'no-store');
});

test('HTTPS cookie, CSRF token, Origin and Referer checks, POST sign-out', async () => {
  const {browser, token} = await fixture('HTTPS setup', true);
  const path = `/setup/${token}`; const setup = await browser.get(path);
  const response = await browser.post(path, {password}, field(setup,'csrf'));
  assert.match(response.headers.get('set-cookie')!, /__Host-lf_session=.*Secure/);
  const account = await browser.get('/account'); const csrf = field(account,'csrf');
  assert.equal((await browser.post('/logout', {}, '')).status, 403);
  assert.equal((await browser.post('/logout', {}, 'wrong')).status, 403);
  assert.equal((await browser.request('/logout', {method:'POST',headers:{origin:'https://evil.example'},body:new URLSearchParams({csrf})})).status,403);
  assert.equal((await browser.request('/logout', {method:'POST',headers:{referer:'https://evil.example/'},body:new URLSearchParams({csrf})})).status,403);
  const signedOut = await browser.request('/logout', {method:'POST',headers:{referer:browser.origin+'/account'},body:new URLSearchParams({csrf})});
  assert.equal(signedOut.status,303);
  assert.match(signedOut.headers.get('set-cookie')!, /Max-Age=0/);
  assert.equal((await browser.request('/account')).status,303);
});

test('login errors are generic; successful logins rotate tokens and ignore unsafe next', async () => {
  const {browser, token, email} = await fixture('Login pages');
  await browser.post(`/setup/${token}`, {password}, field(await browser.get(`/setup/${token}`),'csrf'));
  for (const candidate of [email,'unknown@example.test']) {
    const result = await browser.post('/login', {email:candidate,password:'wrong'}, field(await browser.get('/login'),'csrf'));
    assert.equal(result.status,303); assert.match(await browser.get('/login'),new RegExp(LOGIN_ERROR.replace('.','\\.')));
  }
  await sql`update login_identity set next_allowed_at=null where normalized_email=${email}`.execute(t.systemDb);
  let previous = browser.cookies.get('lf_session');
  for (const next of ['//evil.example','https://evil.example']) {
    const result = await browser.post('/login', {email,password,next}, field(await browser.get('/login'),'csrf'));
    assert.equal(result.headers.get('location'),'/today');
    assert.notEqual(browser.cookies.get('lf_session'),previous); previous=browser.cookies.get('lf_session');
  }
  assert.equal((await browser.request('/api/v1/ingest',{method:'POST',body:'{}'})).status,401);
});

test('idle and absolute expiry and revocation reject sessions', async () => {
  const {token} = await fixture('Session expiry'); const auth = createLoginAuth(t.systemDb);
  const first = await auth.finishSetup(token,password); if (typeof first === 'string') throw new Error(first);
  await sql`update user_session set idle_expires_at=now()-interval '1 second' where id=${first.session.id}`.execute(t.systemDb);
  assert.equal(await auth.resolve(first.token),null);
  await sql`update user_session set idle_expires_at=now()+interval '14 days',absolute_expires_at=now()-interval '1 second' where id=${first.session.id}`.execute(t.systemDb);
  assert.equal(await auth.resolve(first.token),null);
  await sql`update user_session set absolute_expires_at=now()+interval '1 day' where id=${first.session.id}`.execute(t.systemDb);
  assert.ok(await auth.resolve(first.token)); await auth.revoke(first.session); assert.equal(await auth.resolve(first.token),null);
});

test('address limiter and relative redirects', () => {
  const limiter = new AddressLimiter();
  for (let i=0;i<10;i++) assert.equal(limiter.allow('client',0),true);
  assert.equal(limiter.allow('client',0),false); assert.equal(limiter.allow('client',60001),true);
  for (const bad of ['//evil.example','/\\evil.example','https://evil.example','/\n/evil']) assert.equal(safeNext(bad),'/today');
  assert.equal(safeNext('/settings/edition'),'/settings/edition');
});
