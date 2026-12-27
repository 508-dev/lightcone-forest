import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, createWorkspaceUser, makeToken, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser, LOGIN_ERROR } from '../src/login-auth.ts';
import { withSystem, withUserScope } from '../src/db/scope.ts';
import { checkBindAddress, readConfig } from '../src/config.ts';
import { createSystemActions } from '../src/server/ui/system-actions.ts';
import { assertUiOrigin, CSP } from '../src/server/ui/protection.ts';
import { DEFAULT_SOURCE_URL } from '../src/server/ui/source-url.ts';
import { getSetting } from '../src/edition/settings.ts';
import type { SsrfDeps } from '../src/enrich/ssrf.ts';
import { Browser, field, formData, formValues } from './ui-helpers.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const password = 'a synthetic security password';
test('createApp uses the configured source URL on signed-out pages', async () => {
  const previous = process.env.LF_SOURCE_URL;
  try {
    process.env.LF_SOURCE_URL = 'https://example.test/our-source';
    const app = createApp({config: readConfig(), appDb: t.appDb, systemDb: t.systemDb});
    const response = await app.request('/login');
    assert.equal(response.status, 200);
    const doc = new JSDOM(await response.text()).window.document;
    assert.equal(doc.querySelector('footer a[href="https://example.test/our-source"]')?.textContent, 'Source code');
  } finally {
    if (previous === undefined) delete process.env.LF_SOURCE_URL;
    else process.env.LF_SOURCE_URL = previous;
  }
});
const deps: SsrfDeps = {
  resolveFn: async () => [{address: '93.184.216.34', family: 4}],
  fetchFn: async input => {
    const path = new URL(input).pathname;
    if (path === '/website') return new Response('<link rel="alternate" type="application/rss+xml" title="Public" href="/feed"><link rel="alternate" type="application/atom+xml" title="Private" href="/private?token=synthetic-secret">', {headers: {'content-type': 'text/html'}});
    return new Response('<rss><channel><title>Fixture feed</title><link>https://site.example.test/</link><item><guid>one</guid><title>Fixture item</title></item></channel></rss>', {headers: {'content-type': 'application/rss+xml'}});
  },
};

async function fixture(name: string, opts: {https?: boolean; signIn?: boolean} = {}) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const email = `${ws.slug}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const config = readConfig(); if (opts.https) config.publicBaseUrl = 'https://example.test';
  const app = createApp({config, appDb: t.appDb, systemDb: t.systemDb}, deps);
  const browser = new Browser(app, config.publicBaseUrl);
  const auth = createLoginAuth(t.systemDb);
  const actions = createSystemActions(t.appDb, t.systemDb, deps);
  if (opts.signIn === false) return {...ws, email, token, app, browser, auth, actions, session: null, cookie: cookieFor(opts.https)};
  const result = await auth.finishSetup(token, password);
  if (typeof result === 'string') throw new Error(result);
  browser.cookies.set(cookieFor(opts.https), result.token);
  return {...ws, email, token, app, browser, auth, actions, session: result.session, cookie: cookieFor(opts.https)};
}
const cookieFor = (https?: boolean) => https ? '__Host-lf_session' : 'lf_session';
async function signIn(browser: Browser, email: string, extra: Record<string,string> = {}) {
  return browser.post('/login', {email, password, ...extra}, field(await browser.get('/login'), 'csrf'));
}
function sessionCookieHeader(response: Response, name: string): string {
  const value = response.headers.getSetCookie().find(v => v.startsWith(`${name}=`));
  assert.ok(value, `missing ${name} cookie`); return value;
}

test('sign-in cookie flags over HTTP and HTTPS, and a fresh token on every sign-in', async () => {
  for (const https of [false, true]) {
    const f = await fixture(`Cookie flags ${https}`, {https, signIn: false});
    await f.auth.finishSetup(f.token, password);
    const planted = 'p'.repeat(43);
    f.browser.cookies.set(f.cookie, planted);
    const formCookie = (await f.browser.request('/login')).headers.getSetCookie().join('\n');
    assert.match(formCookie, https ? /__Host-lf_form=.*HttpOnly.*Secure|__Host-lf_form=.*Secure.*HttpOnly/ : /lf_form=.*HttpOnly/);
    const response = await signIn(f.browser, f.email);
    assert.equal(response.status, 303);
    const cookie = sessionCookieHeader(response, f.cookie);
    for (const flag of [/HttpOnly/, /SameSite=Lax/, /Path=\/(;|$)/]) assert.match(cookie, flag);
    assert.doesNotMatch(cookie, /Domain=/i);
    if (https) assert.match(cookie, /; Secure/); else assert.doesNotMatch(cookie, /Secure/);
    // The planted value was never adopted, and the next sign-in issues a new token.
    const first = f.browser.cookies.get(f.cookie)!;
    assert.notEqual(first, planted); assert.equal(await f.auth.resolve(planted), null);
    await signIn(f.browser, f.email);
    const second = f.browser.cookies.get(f.cookie)!;
    assert.notEqual(second, first); assert.ok(await f.auth.resolve(first)); assert.ok(await f.auth.resolve(second));
  }
});

test('expired, revoked and idle-capped sessions over HTTP', async () => {
  const f = await fixture('HTTP expiry');
  const id = f.session!.id;
  assert.equal((await f.browser.request('/sources')).status, 200);
  await sql`update user_session set absolute_expires_at=now()+interval '1 day' where id=${id}`.execute(t.systemDb);
  await f.browser.request('/sources');
  const capped = (await sql<{same: boolean}>`select idle_expires_at=absolute_expires_at as same from user_session where id=${id}`.execute(t.systemDb)).rows[0]!;
  assert.equal(capped.same, true, 'sliding idle expiry never passes the absolute expiry');
  const csrf = field(await f.browser.get('/sources'), 'csrf');
  for (const expire of [sql`idle_expires_at=now()-interval '1 second'`, sql`absolute_expires_at=now()-interval '1 second'`, sql`revoked_at=now()`]) {
    await sql`update user_session set idle_expires_at=now()+interval '1 day',absolute_expires_at=now()+interval '1 day',revoked_at=null where id=${id}`.execute(t.systemDb);
    assert.equal((await f.browser.request('/sources')).status, 200);
    await sql`update user_session set ${expire} where id=${id}`.execute(t.systemDb);
    const get = await f.browser.request('/settings/edition');
    assert.equal(get.status, 303); assert.equal(get.headers.get('location'), '/login?next=%2Fsettings%2Fedition');
    assert.equal((await f.browser.post('/sources/folders/order', {folder: '', direction: 'up'}, csrf)).status, 403);
  }
});

test('password change rotates the session and signs out every other session', async () => {
  const f = await fixture('Password change');
  const oldToken = f.browser.cookies.get('lf_session')!;
  const other = await f.auth.login(f.email, password); assert.ok(other);
  let page = await f.browser.get('/account');
  await f.browser.post('/account', {current: 'not the password', password: 'a brand new synthetic password'}, field(page, 'csrf'));
  page = await f.browser.get('/account');
  assert.match(page, new RegExp(LOGIN_ERROR.replace('.', '\\.'))); assert.match(page, /aria-invalid="true"/);
  await f.browser.post('/account', {current: password, password: f.email}, field(page, 'csrf'));
  assert.match(await f.browser.get('/account'), /different from your email/);
  const changed = await f.browser.post('/account', {current: password, password: 'a brand new synthetic password'}, field(page, 'csrf'));
  assert.equal(changed.status, 303);
  const newToken = f.browser.cookies.get('lf_session')!;
  assert.notEqual(newToken, oldToken);
  assert.equal(await f.auth.resolve(oldToken), null); assert.equal(await f.auth.resolve(other.token), null);
  assert.match(await f.browser.get('/account'), /Password changed/);
  assert.ok(await f.auth.login(f.email, 'a brand new synthetic password'));
  // A request that resolved its session before revocation cannot change the password afterwards.
  assert.equal(await f.auth.changePassword(f.session!, 'a brand new synthetic password', 'yet another synthetic password'), LOGIN_ERROR);
});

test('CSRF: every signed-in POST refuses a missing or wrong token, a foreign origin, or no origin', async () => {
  const f = await fixture('CSRF matrix');
  const id = await f.actions.add(f.session!, 'https://example.test/csrf', {folder: 'Kept'});
  const csrf = field(await f.browser.get('/sources'), 'csrf');
  const paths = ['/logout', '/account', '/sources/discover', '/sources/add', '/sources/import', `/sources/${id}/move`,
    `/sources/${id}/unsubscribe`, `/sources/${id}/resubscribe`, `/sources/${id}/fetch`, '/sources/folders/rename',
    '/sources/folders/order', '/settings/edition', '/settings/edition/preview', '/settings/edition/email'];
  const body = {url: 'https://example.test/website', folder: 'Kept', name: 'Stolen', direction: 'up', 'edition.word_budget': '1', day: '2026-12-01'};
  for (const path of paths) {
    const attempts: Array<[string, RequestInit]> = [
      ['missing token', {method: 'POST', headers: {origin: f.browser.origin}, body: new URLSearchParams(body)}],
      ['wrong token', {method: 'POST', headers: {origin: f.browser.origin}, body: new URLSearchParams({...body, csrf: csrf.slice(1) + 'x'})}],
      ['foreign origin', {method: 'POST', headers: {origin: 'https://evil.example'}, body: new URLSearchParams({...body, csrf})}],
      ['foreign referer', {method: 'POST', headers: {referer: 'https://evil.example/form'}, body: new URLSearchParams({...body, csrf})}],
      ['no origin or referer', {method: 'POST', body: new URLSearchParams({...body, csrf})}],
    ];
    for (const [label, init] of attempts) {
      const response = await f.browser.request(path, init);
      assert.equal(response.status, 403, `${path}: ${label}`);
      assert.match(await response.text(), /Request refused/);
    }
  }
  assert.ok(await f.auth.resolve(f.browser.cookies.get('lf_session')), 'still signed in');
  const row = (await sql<{folder: string; ended_at: Date | null}>`select folder,ended_at from subscription where id=${id}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(row, {folder: 'Kept', ended_at: null});
  assert.equal(await getSetting(t.systemDb, f.workspaceId, 'edition.word_budget'), 3000);
});

test('CSRF on the anonymous sign-in and setup forms', async () => {
  const f = await fixture('Anonymous CSRF', {signIn: false});
  const setupPath = `/setup/${f.token}`;
  const setupCsrf = field(await f.browser.get(setupPath), 'csrf');
  const stranger = new Browser(f.app, f.browser.origin);
  const strangerCsrf = field(await stranger.get('/login'), 'csrf');
  for (const path of [setupPath, '/login']) {
    const csrf = path === '/login' ? field(await f.browser.get('/login'), 'csrf') : setupCsrf;
    const values = {email: f.email, password};
    for (const [label, init] of [
      ['missing token', {method: 'POST', headers: {origin: f.browser.origin}, body: new URLSearchParams(values)}],
      ["another browser's token", {method: 'POST', headers: {origin: f.browser.origin}, body: new URLSearchParams({...values, csrf: strangerCsrf})}],
      ['foreign origin', {method: 'POST', headers: {origin: 'https://evil.example'}, body: new URLSearchParams({...values, csrf})}],
      ['no origin or referer', {method: 'POST', body: new URLSearchParams({...values, csrf})}],
    ] as Array<[string, RequestInit]>) {
      assert.equal((await f.browser.request(path, init)).status, 403, `${path}: ${label}`);
    }
  }
  assert.ok(await f.auth.setupInfo(f.token), 'refused setup POSTs do not consume the link');
});

test('sessions and API tokens stay separate', async () => {
  const f = await fixture('Token separation');
  const {token} = await makeToken(t.systemDb, {workspaceSlug: f.slug, userHandle: f.handle, name: 'ui-separation', scopes: ['read', 'admin', 'ingest']});
  const anonymous = new Browser(f.app);
  for (const init of [{headers: {authorization: `Bearer ${token}`}}, {headers: {cookie: `lf_session=${token}`}}] as RequestInit[]) {
    const response = await f.app.request(new URL('/sources', anonymous.origin), init);
    assert.equal(response.status, 303); assert.match(response.headers.get('location')!, /^\/login/);
  }
  const api = await f.browser.request('/api/v1/ingest', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{"items":[]}'});
  assert.equal(api.status, 401);
});

test('IDOR: workspace B cannot read, organize, resubscribe, or change workspace A', async () => {
  const a = await fixture('IDOR A'); const b = await fixture('IDOR B');
  const aShared = await a.actions.add(a.session!, 'https://example.test/idor-shared', {folder: 'Same name', title: 'A only shared title'});
  const aEnded = await a.actions.add(a.session!, 'https://example.test/idor-ended?key=synthetic-a', {folder: 'Same name', title: 'A ended title'});
  await withUserScope(t.appDb, a.userId, a.workspaceId, db => sql`update subscription set ended_at=now() where id=${aEnded}`.execute(db));
  await b.actions.add(b.session!, 'https://example.test/idor-b', {folder: 'Same name'});
  const before = await sql`select id,folder,folder_order,ended_at from subscription where workspace_id=${a.workspaceId} order by id`.execute(t.systemDb);
  const page = await b.browser.get('/sources'); const csrf = field(page, 'csrf');
  assert.doesNotMatch(page, /A only shared title|A ended title|idor-ended|synthetic-a/);
  for (const [path, values] of [
    [`/sources/${aEnded}/resubscribe`, {}], [`/sources/${aShared}/resubscribe`, {}], [`/sources/${aShared}/move`, {folder: 'Elsewhere'}],
    [`/sources/${aShared}/unsubscribe`, {}], [`/sources/${aShared}/fetch`, {}], ['/sources/not-a-uuid/fetch', {}],
  ] as Array<[string, Record<string,string>]>) {
    assert.equal((await b.browser.post(path, values, csrf)).status, 404, path);
  }
  for (const id of [aShared, aEnded, 'not-a-uuid']) assert.equal((await b.browser.request(`/sources/${id}/unsubscribe`)).status, 404);
  // Folder actions operate on folder names, but only inside the session's workspace.
  await b.browser.post('/sources/folders/rename', {folder: 'Same name', name: 'Renamed by B', workspace: a.workspaceId}, csrf);
  await b.browser.post('/sources/folders/order', {folder: 'Same name', direction: 'down', workspace: a.workspaceId}, csrf);
  assert.deepEqual((await sql`select id,folder,folder_order,ended_at from subscription where workspace_id=${a.workspaceId} order by id`.execute(t.systemDb)).rows, before.rows);
  // Settings and their history: a crafted workspace field is ignored.
  const values = formValues(await b.browser.get('/settings/edition'), '/settings/edition');
  await b.browser.post('/settings/edition', {...values, 'edition.word_budget': '900', workspace: a.workspaceId, workspace_id: a.workspaceId}, values.csrf!);
  await b.browser.post('/settings/edition', {...values, reset: 'edition.timezone', workspace: a.workspaceId}, values.csrf!);
  assert.equal(await getSetting(t.systemDb, a.workspaceId, 'edition.word_budget'), 3000);
  assert.equal(await getSetting(t.systemDb, b.workspaceId, 'edition.word_budget'), 900);
  assert.equal((await sql`select 1 from setting_change where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  // B's discovery draft belongs to B's session only.
  await b.browser.post('/sources/discover', {url: 'https://example.test/website'}, csrf);
  assert.equal((await a.browser.request('/sources/add')).status, 303);
});

test('lf_app cannot read or write the auth tables', async () => {
  const f = await fixture('Auth table RLS');
  const statements = [
    `select count(*) from login_identity`, `select count(*) from user_session`, `select count(*) from setup_token`,
    `update login_identity set failed_attempts=0`, `update user_session set revoked_at=null`,
    `insert into setup_token(user_id,token_hash,purpose) values ('${f.userId}','x','reset')`,
    `delete from user_session`,
  ];
  for (const statement of statements) {
    await assert.rejects(withUserScope(t.appDb, f.userId, f.workspaceId, db => sql.raw(statement).execute(db)), /permission denied/, statement);
  }
});

function assertSafePage(path: string, response: Response, body: string, origin: string) {
  assert.equal(response.headers.get('content-security-policy'), CSP, path);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
  assert.equal(response.headers.get('referrer-policy'), 'same-origin', path);
  // Pages are never cached. The stylesheet is revalidated by ETag (and cached for a year under its versioned URL).
  assert.equal(response.headers.get('cache-control'), path === '/static/app.css' ? 'no-cache' : 'no-store', path);
  if (!(response.headers.get('content-type') ?? '').includes('text/html')) return;
  assert.match(body, /<script type="module" src="\/static\/app.js"><\/script>/, path);
  assert.match(body, /<link rel="icon" href="\/favicon\.ico" type="image\/x-icon">/, path);
  const dom = new JSDOM(body);
  try {
    const document = dom.window.document;
    assert.equal(document.querySelectorAll('script:not([src="/static/app.js"]),iframe,object,embed,img,style,base,[style]').length, 0, path);
    for (const element of document.querySelectorAll('*')) {
      for (const {name, value} of element.attributes) {
        assert.ok(!/^on/i.test(name) && !/^\s*javascript:/i.test(value), `${path}: ${element.tagName} ${name}`);
      }
    }
    for (const element of dom.window.document.querySelectorAll('[src],[href],[action],[formaction],[srcset],[poster]')) {
      for (const attribute of ['src', 'href', 'action', 'formaction', 'srcset', 'poster']) {
        const value = element.getAttribute(attribute); if (value === null) continue;
        const target = new URL(value, origin + path);
        // Feed titles link to the feed's site; nothing else may leave the origin.
        const siteLink = element.tagName === 'A' && element.closest('table.table td[data-label="Source"]') && element.getAttribute('rel') === 'noreferrer';
        const sourceLink = element.matches('footer.foot a[rel="noopener noreferrer"]') && element.textContent === 'Source code' && target.href === DEFAULT_SOURCE_URL;
        if (!siteLink && !sourceLink) assert.equal(target.origin, origin, `${path}: ${element.tagName} ${attribute}=${value}`);
      }
    }
  } finally { dom.window.close(); }
}

test('every UI page sends the CSP and safety headers and loads nothing external', async () => {
  const f = await fixture('Page sweep');
  const signedOut = await fixture('Page sweep setup', {signIn: false});
  const id = await f.actions.add(f.session!, 'https://example.test/sweep', {folder: 'Reading', title: '<b>Bold</b> title', siteUrl: 'https://site.example.test/'});
  await sql`update source set config=config||${JSON.stringify({lastError: '<img src=x onerror=alert(1)> failed', lastStatus: 500, consecutiveErrors: 1})}::jsonb where config->>'url'='https://example.test/sweep'`.execute(t.systemDb);
  // A cached story with a link, so the preview renders real edition HTML.
  const day = '2026-12-05';
  const sourceId = (await sql<{source_id: string}>`select source_id from subscription where id=${id}`.execute(t.systemDb)).rows[0]!.source_id;
  const item = (await sql<{id: string}>`insert into item(source_id,source_platform,source_item_id,type,title,url,published_at)
    values (${sourceId},'rss','sweep-1','article','A <em>sweep</em> story','https://story.example.test/a',${`${day}T12:00:00Z`}) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
    values (${item},'article_summary','hash','v1','fixture','done','{"summary":"A cached synthetic summary.","one_line":"Cached."}')`.execute(t.systemDb);
  const csrf = field(await f.browser.get('/sources'), 'csrf');
  const pages: Array<[Browser, string, () => Promise<Response>]> = [];
  const get = (browser: Browser, path: string) => pages.push([browser, path, () => browser.request(path)]);
  get(signedOut.browser, '/login'); get(signedOut.browser, `/setup/${signedOut.token}`); get(signedOut.browser, '/setup/not-a-real-token');
  pages.push([signedOut.browser, '/sources (signed out)', () => signedOut.browser.request('/sources')]); get(signedOut.browser, '/static/app.css');
  get(f.browser, '/'); get(f.browser, '/sources'); get(f.browser, '/account'); get(f.browser, `/sources/${id}/unsubscribe`);
  get(f.browser, '/no-such-page'); get(f.browser, '/sources/00000000-0000-0000-0000-000000000000/unsubscribe');
  pages.push([f.browser, '/settings/edition (preview)', async () => {
    await f.browser.post('/settings/edition/preview', {day}, csrf); return f.browser.request('/settings/edition');
  }]);
  pages.push([f.browser, '/sources/add', async () => {
    await f.browser.post('/sources/discover', {url: 'https://example.test/website'}, csrf); return f.browser.request('/sources/add');
  }]);
  pages.push([f.browser, '/sources/import', async () => {
    const form = new FormData(); form.set('csrf', csrf);
    form.set('opml', new File(['<opml><body><outline text="&lt;i&gt;Imported&lt;/i&gt;" xmlUrl="https://example.test/sweep-opml"/></body></opml>'], 'feeds.opml'));
    await f.browser.request('/sources/import', {method: 'POST', headers: {origin: f.browser.origin}, body: form});
    return f.browser.request('/sources/import');
  }]);
  pages.push([f.browser, 'POST 403', () => f.browser.request('/sources/folders/order', {method: 'POST', headers: {origin: f.browser.origin}, body: new URLSearchParams({})})]);
  pages.push([f.browser, 'POST 413', () => f.browser.request('/sources/import', {method: 'POST', headers: {origin: f.browser.origin, 'content-type': 'application/x-www-form-urlencoded'}, body: 'x'.repeat(2 * 1024 * 1024)})]);
  const statuses: Record<string, number> = {};
  for (const [browser, path, load] of pages) {
    const response = await load(); const body = await response.text();
    statuses[path] = response.status;
    assertSafePage(path.split(' ')[0]!.startsWith('/') ? path.split(' ')[0]! : '/', response, body, browser.origin);
    if (path === '/sources') { assert.match(body, /&lt;b&gt;Bold&lt;\/b&gt; title/); assert.match(body, /&lt;img src=x/); }
    if (path.startsWith('/settings')) { assert.match(body, /A &lt;em&gt;sweep&lt;\/em&gt; story/); assert.doesNotMatch(body, /story\.example\.test\/a"/); }
    if (path === '/sources/import') assert.match(body, /&lt;i&gt;Imported&lt;\/i&gt;/);
  }
  assert.deepEqual(statuses, {
    '/login': 200, [`/setup/${signedOut.token}`]: 200, '/setup/not-a-real-token': 400, '/sources (signed out)': 303, '/sources': 200, '/static/app.css': 200,
    '/': 303, '/account': 200, [`/sources/${id}/unsubscribe`]: 200, '/no-such-page': 404,
    '/sources/00000000-0000-0000-0000-000000000000/unsubscribe': 404, '/settings/edition (preview)': 200,
    '/sources/add': 200, '/sources/import': 200, 'POST 403': 403, 'POST 413': 413,
  });
});

test('discovery of a direct secret feed URL, and the locked personal box submits personal', async () => {
  const f = await fixture('Discovery personal');
  const csrf = field(await f.browser.get('/sources'), 'csrf');
  await f.browser.post('/sources/discover', {url: 'https://example.test/direct?auth=synthetic-direct'}, csrf);
  let page = await f.browser.get('/sources/add');
  assert.match(page, /Fixture feed/); assert.match(page, /checked disabled/); assert.doesNotMatch(page, /synthetic-direct/);
  // The website offers a public and a secret feed. "Personal" is locked on, so choosing the
  // public one must still store it as personal, as the page shows.
  await f.browser.post('/sources/discover', {url: 'https://example.test/website'}, csrf);
  page = await f.browser.get('/sources/add');
  const values = formData(page, 'main form[method="post"]:not([action="/logout"])');
  assert.equal(values.choice, '0'); assert.equal(values.personal, '1');
  await f.browser.post('/sources/add', {...values, folder: 'Locked'}, values.csrf!);
  const row = (await sql<{scope: string; url: string}>`select s.scope,s.config->>'url' as url from source s join subscription sub on sub.source_id=s.id
    where sub.workspace_id=${f.workspaceId} and sub.folder='Locked'`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(row, {scope: 'personal', url: 'https://example.test/feed'});
});

test('settings keep an unchecked theme-links box through a failed submit', async () => {
  const f = await fixture('Theme links round trip');
  const path = '/settings/edition';
  let values = formValues(await f.browser.get(path), path);
  assert.equal(values['edition.show_theme_links'], 'true');
  delete values['edition.show_theme_links']; values['edition.word_budget'] = 'not a number';
  await f.browser.post(path, values, values.csrf!);
  const page = await f.browser.get(path);
  assert.match(page, /Please check the form/);
  assert.equal(formValues(page, path)['edition.show_theme_links'], undefined, 'still unchecked after the error');
  values = formValues(page, path); values['edition.word_budget'] = '2000';
  await f.browser.post(path, values, values.csrf!);
  assert.equal(await getSetting(t.systemDb, f.workspaceId, 'edition.show_theme_links'), false);
});

test('public base URL and bind address checks', () => {
  const config = readConfig({});
  for (const ok of ['http://127.0.0.1:47801', 'http://localhost:1', 'http://[::1]:2', 'https://lf.example.test']) {
    assert.doesNotThrow(() => assertUiOrigin({...config, publicBaseUrl: ok}), ok);
  }
  for (const bad of ['http://lf.example.test', 'http://100.64.0.1:47801', 'https://user:pass@lf.example.test']) {
    assert.throws(() => assertUiOrigin({...config, publicBaseUrl: bad}), /HTTPS or HTTP on loopback/, bad);
  }
  assert.equal(checkBindAddress(readConfig({}), {}), null);
  assert.equal(checkBindAddress(readConfig({LF_HOST: '::1'}), {}), null);
  assert.throws(() => checkBindAddress(readConfig({LF_HOST: '0.0.0.0'}), {}), /LF_ALLOW_NON_LOOPBACK=1/);
  assert.throws(() => checkBindAddress(readConfig({LF_HOST: '0.0.0.0'}), {LF_ALLOW_NON_LOOPBACK: 'true'}), /loopback/);
  const warning = checkBindAddress(readConfig({LF_HOST: '0.0.0.0', LF_PUBLIC_BASE_URL: 'https://lf.example.test'}), {LF_ALLOW_NON_LOOPBACK: '1'});
  assert.match(warning!, /WARNING.*0\.0\.0\.0.*TLS reverse proxy.*https:\/\/ LF_PUBLIC_BASE_URL/);
  assert.match(checkBindAddress(readConfig({LF_HOST: '0.0.0.0'}), {LF_ALLOW_NON_LOOPBACK: '1'})!, /currently http:\/\/127\.0\.0\.1:47801/);
});
