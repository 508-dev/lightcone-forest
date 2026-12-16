import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { createSystemActions } from '../src/server/ui/system-actions.ts';
import { CSP } from '../src/server/ui/protection.ts';
import type { SsrfDeps } from '../src/enrich/ssrf.ts';
import { Browser, field } from './ui-helpers.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const password = 'a synthetic limits password';
const feed = '<rss><channel><title>Limit feed</title><item><guid>one</guid><title>Item</title></item></channel></rss>';
let upstream = 0;
const deps: SsrfDeps = {
  resolveFn: async () => [{address: '93.184.216.34', family: 4}],
  fetchFn: async () => { upstream++; return new Response(feed, {headers: {'content-type': 'application/rss+xml'}}); },
};
const mac = (key: string, value: string) => createHmac('sha256', key).update(value).digest('base64url');

async function user(name: string) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const email = `${ws.slug}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  return {...ws, email, token};
}
async function session(app: ReturnType<typeof createApp>, email: string, address: string) {
  const result = await createLoginAuth(t.systemDb).login(email, password);
  assert.ok(result);
  const browser = new Browser(app); browser.address = address; browser.cookies.set('lf_session', result.token);
  return {browser, csrf: field(await browser.get('/sources'), 'csrf'), session: result.session};
}

test('discovery, add and fetch-now share a per-user and per-address budget', async () => {
  const app = createApp({config: readConfig(), appDb: t.appDb, systemDb: t.systemDb}, deps);
  const a = await user('Limit A'); const b = await user('Limit B');
  for (const u of [a, b]) await createLoginAuth(t.systemDb).finishSetup(u.token, password);
  const a1 = await session(app, a.email, '192.0.2.1');
  // Eight discoveries, one add (with its inline fetch), one fetch-now: ten in the minute.
  for (let i = 0; i < 8; i++) {
    const response = await a1.browser.post('/sources/discover', {url: `https://example.test/feed-${i}`}, a1.csrf);
    assert.equal(response.headers.get('location'), '/sources/add', `discovery ${i}`);
  }
  assert.equal((await a1.browser.post('/sources/add', {choice: '0', folder: ''}, a1.csrf)).status, 303);
  const id = await createSystemActions(t.appDb, t.systemDb, deps).add(a1.session, 'https://example.test/other');
  assert.equal((await a1.browser.post(`/sources/${id}/fetch`, {}, a1.csrf)).status, 303);
  const before = upstream;
  for (const [path, values] of [['/sources/discover', {url: 'https://example.test/again'}], ['/sources/add', {choice: '0'}], [`/sources/${id}/fetch`, {}]] as Array<[string, Record<string,string>]>) {
    const refused = await a1.browser.post(path, values, a1.csrf);
    assert.equal(refused.status, 429, path);
    assert.equal(refused.headers.get('retry-after'), '60');
    assert.equal(refused.headers.get('content-security-policy'), CSP);
    assert.match(await refused.text(), /Too many requests, try again in a minute\./);
  }
  assert.equal(upstream, before, 'refused requests fetch nothing');
  // Keyed on the user: a second session from another address is still refused.
  const a2 = await session(app, a.email, '192.0.2.2');
  assert.equal((await a2.browser.post('/sources/discover', {url: 'https://example.test/x'}, a2.csrf)).status, 429);
  // And on the address: another user from the first address is refused too.
  const b1 = await session(app, b.email, '192.0.2.1');
  assert.equal((await b1.browser.post('/sources/discover', {url: 'https://example.test/x'}, b1.csrf)).status, 429);
  const b2 = await session(app, b.email, '192.0.2.3');
  assert.equal((await b2.browser.post('/sources/discover', {url: 'https://example.test/x'}, b2.csrf)).status, 303);
  // Other signed-in pages are unaffected.
  assert.equal((await a1.browser.request('/settings/edition')).status, 200);
});

test('UI fetches take one slot per host, including across discovery and fetch-now', async () => {
  const a = await user('Host slot');
  const created = await createLoginAuth(t.systemDb).finishSetup(a.token, password);
  if (typeof created === 'string') throw new Error(created);
  let active = 0; let peak = 0; const seen: string[] = [];
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const actions = createSystemActions(t.appDb, t.systemDb, {...deps, fetchFn: async input => {
    seen.push(new URL(input).hostname); active++; peak = Math.max(peak, active);
    if (seen.length === 1) await gate;
    active--; return new Response(feed, {headers: {'content-type': 'application/rss+xml'}});
  }});
  const id = await actions.add(created.session, 'https://slow.example.test/feed');
  const first = actions.discover('https://slow.example.test/a');
  while (!seen.length) await new Promise(resolve => setImmediate(resolve));
  const sameHost = [actions.discover('https://slow.example.test/b'), actions.fetch(created.session, id)];
  const otherHost = await actions.discover('https://fast.example.test/feed');
  assert.equal(otherHost.length, 1);
  assert.deepEqual(seen, ['slow.example.test', 'fast.example.test'], 'same-host requests wait for the slot');
  release();
  await Promise.all([first, ...sameHost]);
  assert.equal(seen.filter(h => h === 'slow.example.test').length, 3);
  assert.equal(peak, 2, 'only the other host ran alongside the held request');
});

test('setup POSTs share the per-address sign-in limiter and keep the link usable', async () => {
  const app = createApp({config: readConfig(), appDb: t.appDb, systemDb: t.systemDb}, deps);
  const u = await user('Setup limit');
  const browser = new Browser(app); browser.address = '198.51.100.7';
  const path = `/setup/${u.token}`; const csrf = field(await browser.get(path), 'csrf');
  for (let i = 0; i < 9; i++) assert.equal((await browser.post(path, {password: 'short'}, csrf)).status, 303);
  // The sign-in form draws on the same budget.
  const login = await browser.post('/login', {email: u.email, password: 'wrong'}, field(await browser.get('/login'), 'csrf'));
  assert.equal(login.status, 303);
  const refused = await browser.post(path, {password}, csrf);
  assert.equal(refused.status, 429); assert.equal(refused.headers.get('retry-after'), '60');
  assert.match(await refused.text(), /Too many requests, try again in a minute\./);
  assert.ok(await createLoginAuth(t.systemDb).setupInfo(u.token), 'a refused attempt does not consume the link');
  const elsewhere = new Browser(app); elsewhere.address = '198.51.100.8';
  const done = await elsewhere.post(path, {password}, field(await elsewhere.get(path), 'csrf'));
  assert.equal(done.status, 303); assert.equal(done.headers.get('location'), '/today');
});

test('pre-sign-in CSRF tokens use a key derived from, not equal to, LF_LINK_SECRET', async () => {
  const config = readConfig();
  const app = createApp({config, appDb: t.appDb, systemDb: t.systemDb}, deps);
  const browser = new Browser(app);
  const token = field(await browser.get('/login'), 'csrf');
  const cookie = browser.cookies.get('lf_form')!;
  const [nonce, expires, signature] = cookie.split('.');
  const uiKey = mac(config.linkSecret, 'gf-ui-csrf-v1');
  assert.equal(signature, mac(uiKey, `${nonce}.${expires}`));
  assert.equal(token, mac(uiKey, cookie));
  assert.notEqual(token, mac(config.linkSecret, cookie));
  // A form cookie signed directly with the link secret is not accepted.
  const forged = `${nonce}.${expires}.${mac(config.linkSecret, `${nonce}.${expires}`)}`;
  browser.cookies.set('lf_form', forged);
  const response = await browser.post('/login', {email: 'nobody@example.test', password}, mac(config.linkSecret, forged));
  assert.equal(response.status, 403);
});
