// The design system's delivery: one cached stylesheet, self-hosted fonts, the CSP change, the component page
// and the shell's navigation. Colour pairs are checked in contrast.test.ts; page structure in the screenshot harness.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { CSP } from '../src/server/ui/protection.ts';
import { FONT_FILES, STYLE_FILES, favicon, stylesheet, stylesheetVersion } from '../src/server/ui/assets.ts';
import { Browser } from './ui-helpers.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

async function account(name: string, admin: boolean) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, `${ws.slug}@example.test`));
  const result = await createLoginAuth(t.systemDb).finishSetup(token, 'a synthetic design system password');
  if (typeof result === 'string') throw new Error(result);
  await sql`update app_user set is_admin=${admin} where id=${ws.userId}`.execute(t.systemDb);
  const config = readConfig();
  const browser = new Browser(createApp({ config: { ...config, db: t.config }, appDb: t.appDb, systemDb: t.systemDb }), config.publicBaseUrl);
  browser.cookies.set('lf_session', result.token);
  return { ...ws, browser };
}
const doc = (body: string) => new JSDOM(body).window.document;

test('the CSP differs from the one before the design system only by font-src', () => {
  const before = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'".split('; ');
  const now = CSP.split('; ');
  assert.deepEqual(now.filter(d => !before.includes(d)), ["font-src 'self'"]);
  assert.deepEqual(before.filter(d => !now.includes(d)), []);
});

test('one stylesheet: every area file joined in order, linked by a versioned URL, cached for a year and revalidated by ETag', async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const a = await account('Stylesheet reader', false);
  const links = doc(await a.browser.get('/account')).querySelectorAll('link[rel="stylesheet"]');
  assert.equal(links.length, 1, 'a single stylesheet request');
  assert.equal(links[0]!.getAttribute('href'), `/static/app.css?v=${stylesheetVersion}`);

  const versioned = await a.browser.request(`/static/app.css?v=${stylesheetVersion}`);
  assert.equal(versioned.status, 200);
  assert.equal(versioned.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(versioned.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const body = await versioned.text();
  assert.equal(body, stylesheet);
  let last = -1;
  for (const file of STYLE_FILES) {
    const header = readFileSync(new URL(`../src/server/ui/styles/${file}`, import.meta.url), 'utf8').split('\n')[0]!;
    const at = body.indexOf(header);
    assert.ok(at > last, `${file} comes after the file before it`);
    last = at;
  }
  const etag = versioned.headers.get('etag')!;
  assert.match(etag, /^"[0-9a-f]{12}"$/);
  const revalidated = await a.browser.request('/static/app.css', { headers: { 'if-none-match': etag } });
  assert.equal(revalidated.status, 304);
  assert.equal((await a.browser.request('/static/app.css?v=stale')).headers.get('cache-control'), 'no-cache', 'an old version is revalidated, not pinned');
  assert.ok(Buffer.byteLength(stylesheet) < 112_000, 'the whole stylesheet stays small (raised from 100,000 for the grouped Settings navigation, the phone edition, the demo bar and the weight scale; about 21 KB gzipped)');
});

test('every page links a self-hosted favicon that is served publicly without a redirect', async () => {
  const config = readConfig();
  const anonymous = new Browser(createApp({ config: { ...config, db: t.config }, appDb: t.appDb, systemDb: t.systemDb }), config.publicBaseUrl);
  for (const path of ['/login', '/setup/not-a-real-token', '/f/not-a-real-token', '/unsubscribe/edition/not-a-real-token']) {
    const response = await anonymous.request(path);
    const body = await response.text();
    assert.match(body, /<link rel="icon" href="\/favicon\.ico" type="image\/x-icon">/, path);
  }
  const response = await anonymous.request('/favicon.ico');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('location'), null, 'served directly, never redirected to /login');
  assert.equal(response.headers.get('content-type'), 'image/x-icon');
  assert.equal(response.headers.get('content-security-policy'), CSP);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(bytes, favicon);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '00000100', 'a real ICO file');
});

test('the fonts are served as woff2 with immutable caching, and nothing else can be read through that route', async () => {
  const a = await account('Font reader', false);
  for (const file of FONT_FILES) {
    const response = await a.browser.request(`/static/fonts/${file}`);
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get('content-type'), 'font/woff2');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(response.headers.get('content-security-policy'), CSP);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString('latin1'), 'wOF2', `${file} is a woff2 file`);
    assert.ok(stylesheet.includes(`fonts/${file}`), `${file} is declared in the stylesheet`);
  }
  for (const path of ['/static/fonts/OFL-Newsreader.txt', '/static/fonts/..%2Fapp.js', '/static/fonts/missing.woff2']) {
    assert.equal((await a.browser.request(path)).status, 404, path);
  }
});

test('the fonts and their licence ship in the image, and the stylesheet uses font-display: swap with a serif fallback', () => {
  const dir = new URL('../src/server/ui/fonts/', import.meta.url);
  const files = readdirSync(dir);
  for (const file of [...FONT_FILES, 'OFL-Newsreader.txt', 'AUTHORS-Newsreader.txt']) assert.ok(files.includes(file), file);
  const root = new URL('../../../', import.meta.url);
  const dockerfile = readFileSync(new URL('Dockerfile', root), 'utf8');
  assert.match(dockerfile, /^COPY apps\/core\/src apps\/core\/src$/m, 'the image copies everything under apps/core/src, fonts and styles included');
  const ignored = readFileSync(new URL('.dockerignore', root), 'utf8').split('\n');
  assert.ok(!ignored.some(line => /woff2|\.css|\/ui|fonts|styles|\*\*\/\*\.txt/.test(line)), 'the build context keeps fonts and styles');
  assert.equal([...stylesheet.matchAll(/font-display:\s*swap/g)].length, FONT_FILES.length);
  assert.match(stylesheet, /--font-text:\s*"Newsreader",[^;]*Georgia, serif;/);
  assert.match(readFileSync(new URL('README.md', root), 'utf8'), /Newsreader/, 'the README records the font licence');
});

test('the component page is for the instance admin only and shows every component', async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const reader = await account('Component reader', false);
  assert.equal((await reader.browser.request('/admin/components')).status, 403);
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const admin = await account('Component admin', true);
  const response = await admin.browser.request('/admin/components');
  assert.equal(response.status, 200);
  const d = doc(await response.text());
  const sections = [...d.querySelectorAll('main > section')].map(s => s.id);
  assert.deepEqual(sections, ['colour', 'buttons', 'feedback', 'forms', 'notices', 'badges', 'navigation', 'tables', 'others', 'stories', 'confirmation']);
  // Every state the brief names is on the page.
  for (const selector of ['.btn--primary', '.btn--text', '.btn--danger', '.btn[disabled]', '.btn[aria-busy="true"]', '.vote[aria-pressed="true"]', '.vote[aria-busy="true"]',
    'details.tune', 'input[type="email"]', 'input[type="password"]', 'input[type="number"]', 'input[type="url"]', 'input[type="file"]', 'select', 'textarea',
    '.choice input[type="radio"]', '.choice input[type="checkbox"]', '.scale input[type="radio"]', '.scale-group legend', '.section-order .btn', 'fieldset legend', '.hint', '.field__error', '[aria-invalid="true"][aria-describedby]', '.notice--err[role="group"]',
    '.notice--info', '.notice--ok', '.notice--warn', '.notice--err', '.badge--done', '.badge--run', '.badge--fail', '.badge--wait', '.badge--skip', '.nav [aria-current="page"]',
    '.table td[data-label]', '.kv', 'details.disclosure[open]', '.tag', '.tally', '.ledger', '.story.lead .story__rail', '.story--short', '.brief', '.confirm .btn--danger', '.foot', 'code', 'pre']) {
    assert.ok(d.querySelector(selector), `the component page shows ${selector}`);
  }
  const tuneItems = [...d.querySelectorAll('details.tune[open] li')];
  const tuneLengths = tuneItems.map(li => li.querySelector('.theme')!.textContent!.length);
  assert.equal(tuneItems.length, 2, 'the theme tuning example is open and has two rows');
  assert.ok(Math.max(...tuneLengths) >= 40 && Math.min(...tuneLengths) <= 25, 'the theme tuning example shows a long and a short theme');
  assert.equal(d.querySelectorAll('[style], script:not([src])').length, 0);
  assert.doesNotMatch(await admin.browser.get('/admin'), /<h1[^>]*>\s*Components/, 'the console links to the page, it is not the page');
});

test('the navigation keeps its destinations in order, marks the current page, and the wordmark links to Today', async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const reader = await account('Nav reader', false);
  const d = doc(await reader.browser.get('/sources'));
  assert.equal(d.querySelector('a.brand')!.getAttribute('href'), '/today');
  assert.deepEqual([...d.querySelectorAll('nav[aria-label="Main"] a')].map(a => a.textContent),
    ['Today', 'Editions', 'Sources', 'Settings', 'Account']);
  assert.deepEqual([...d.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(a => a.textContent), ['Sources']);
  assert.equal(doc(await reader.browser.get('/account')).querySelector('form[action="/logout"] button')!.textContent, 'Sign out');
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const admin = await account('Nav admin', true);
  const a = doc(await admin.browser.get('/settings/models'));
  assert.deepEqual([...a.querySelectorAll('nav[aria-label="Main"] a')].map(x => x.textContent),
    ['Today', 'Editions', 'Sources', 'Settings', 'Account']);
  assert.deepEqual([...a.querySelectorAll('nav[aria-label="Main"] [aria-current="page"]')].map(x => x.textContent), ['Settings']);
  assert.equal(doc(await admin.browser.get('/login')).querySelector('nav'), null, 'no navigation on sign-in');
});
