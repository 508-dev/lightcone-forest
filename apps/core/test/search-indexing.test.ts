import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb, teardownTestDb, makeToken, type TestDb } from './helpers.ts';
import { signedIn } from './run-fixtures.ts';
import { features, saveFeatures } from '../src/instance/features.ts';
import { Browser } from './ui-helpers.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const ROBOTS_META = '<meta name="robots" content="noindex, nofollow">';

async function fixture(name: string) {
  const f = await signedIn(t, name);
  const feed = await makeToken(t.systemDb, {
    workspaceSlug: f.slug, userHandle: f.handle, name: `${name} feed`, scopes: ['feed'],
  });
  const anon = new Browser(f.app, f.browser.origin);
  return { ...f, anon, feedToken: feed.token };
}

test('by default crawlers are told to stay away on every response and in pages', async () => {
  const f = await fixture('Search indexing default');

  const robots = await f.anon.request('/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow');
  const robotsText = await robots.text();
  assert.match(robotsText, /^User-agent: \*$/m);
  assert.match(robotsText, /^Disallow: \/$/m);

  for (const [label, response] of [
    ['public page', await f.anon.request('/login')],
    ['signed-in page', await f.browser.request('/today')],
    ['404 page', await f.browser.request('/no-such-page')],
    ['feedback page', await f.anon.request('/f/invalid')],
    ['feed', await f.browser.request(`/feeds/${f.feedToken}/editions.atom`)],
    ['API error', await f.browser.request('/api/v1/ingest', { method: 'POST' })],
    ['health check', await f.browser.request('/healthz')],
  ] as Array<[string, Response]>) {
    assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', label);
    const body = await response.text();
    if (response.headers.get('content-type')?.includes('text/html')) {
      assert.ok(body.includes(ROBOTS_META), `${label} carries the robots meta tag`);
    } else {
      assert.ok(!body.includes(ROBOTS_META), `${label} is not HTML`);
    }
  }
  assert.equal((await f.browser.request('/no-such-page')).status, 404);
  assert.equal((await f.browser.request('/api/v1/ingest', { method: 'POST' })).status, 401);
});

test('with search_indexing on the core serves no robots.txt and omits the header and meta tag', async () => {
  const f = await fixture('Search indexing on');
  await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: true }, f.userId);
  try {
    const robots = await f.anon.request('/robots.txt');
    assert.equal(robots.status, 404);
    assert.equal(robots.headers.get('x-robots-tag'), null);

    for (const [label, response, html] of [
      ['public page', await f.anon.request('/login'), true],
      ['signed-in page', await f.browser.request('/today'), true],
      ['404 page', await f.browser.request('/no-such-page'), true],
      ['feed', await f.browser.request(`/feeds/${f.feedToken}/editions.atom`), false],
      ['API error', await f.browser.request('/api/v1/ingest', { method: 'POST' }), false],
    ] as Array<[string, Response, boolean]>) {
      assert.equal(response.headers.get('x-robots-tag'), null, label);
      const body = await response.text();
      if (html) assert.ok(!body.includes(ROBOTS_META), `${label} has no robots meta tag`);
      else assert.ok(!body.includes(ROBOTS_META), `${label} is not HTML`);
    }
  } finally {
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: false }, f.userId);
  }
});

test('LF_SEARCH_INDEXING overrides the saved setting both ways', async () => {
  const f = await fixture('Search indexing env');
  const previous = process.env.LF_SEARCH_INDEXING;
  try {
    process.env.LF_SEARCH_INDEXING = 'on';
    assert.equal((await f.anon.request('/robots.txt')).status, 404);
    const allowed = await f.anon.request('/login');
    assert.equal(allowed.headers.get('x-robots-tag'), null);
    assert.ok(!(await allowed.text()).includes(ROBOTS_META));

    delete process.env.LF_SEARCH_INDEXING;
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: true }, f.userId);
    process.env.LF_SEARCH_INDEXING = 'off';
    const denied = await f.anon.request('/robots.txt');
    assert.equal(denied.status, 200);
    assert.equal(denied.headers.get('x-robots-tag'), 'noindex, nofollow');
    const page = await f.anon.request('/login');
    assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.ok((await page.text()).includes(ROBOTS_META));
  } finally {
    delete process.env.LF_SEARCH_INDEXING;
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: false }, f.userId);
    if (previous === undefined) delete process.env.LF_SEARCH_INDEXING; else process.env.LF_SEARCH_INDEXING = previous;
  }
});
