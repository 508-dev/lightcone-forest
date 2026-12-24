import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setupTestDb, teardownTestDb, makeToken, type TestDb } from './helpers.ts';
import { signedIn } from './run-fixtures.ts';
import { features, invalidateSearchIndexingCache, saveFeatures } from '../src/instance/features.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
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

test('/healthz answers quickly with the deny header while the database is unreachable', async () => {
  invalidateSearchIndexingCache();
  const dead = createServer();
  await new Promise<void>(resolve => dead.listen(0, '127.0.0.1', resolve));
  const deadPort = (dead.address() as { port: number }).port;
  await new Promise<void>(resolve => dead.close(() => resolve()));
  const pool = createPool({ ...t.config, port: deadPort }, t.config.system, { max: 1, connectionTimeoutMillis: 5_000 });
  try {
    const app = createApp({ config: readConfig({}), appDb: t.appDb, systemDb: createKysely(pool) }, {}, {}, { expectsJobs: false });
    const started = Date.now();
    const response = await app.request('/healthz');
    const elapsed = Date.now() - started;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.ok(elapsed < 500, `healthz waited ${elapsed} ms`);
  } finally {
    await pool.end();
  }
});

test('health, readiness, metrics and static requests do not trigger a features read even when it hangs', async () => {
  invalidateSearchIndexingCache();
  let reads = 0;
  const hangs: Promise<boolean> = new Promise(() => {});
  const app = createApp({ config: readConfig({}), appDb: t.appDb, systemDb: t.systemDb }, {}, {}, {
    expectsJobs: false,
    searchIndexingLoader: () => { reads++; return hangs; },
  });
  try {
    // A regular request starts the background read, which never settles.
    const started = Date.now();
    const page = await app.request('/robots.txt');
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.ok(Date.now() - started < 500);
    assert.equal(reads, 1);

    for (const path of ['/healthz', '/readyz', '/metrics', '/static/app.css', '/favicon.ico']) {
      const begin = Date.now();
      const response = await app.request(path);
      assert.ok(Date.now() - begin < 500, `${path} waited`);
      assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', path);
    }
    assert.equal(reads, 1, 'exempt paths did not trigger another features read');
  } finally {
    invalidateSearchIndexingCache();
  }
});

test('saving search_indexing takes effect on the next request without waiting for the TTL', async () => {
  const f = await fixture('Search indexing save');
  invalidateSearchIndexingCache();
  try {
    // Warm the cache with the saved default (off), then let the background read settle.
    const initial = await f.anon.request('/robots.txt');
    assert.equal(initial.status, 200);
    await new Promise(resolve => setTimeout(resolve, 20));

    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: true }, f.userId);
    const allowed = await f.anon.request('/robots.txt');
    assert.equal(allowed.status, 404);
    assert.equal(allowed.headers.get('x-robots-tag'), null);
    const page = await f.anon.request('/login');
    assert.equal(page.headers.get('x-robots-tag'), null);
    assert.ok(!(await page.text()).includes(ROBOTS_META));

    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: false }, f.userId);
    const denied = await f.anon.request('/robots.txt');
    assert.equal(denied.status, 200);
    assert.equal(denied.headers.get('x-robots-tag'), 'noindex, nofollow');
  } finally {
    invalidateSearchIndexingCache();
  }
});

test('a burst of requests causes at most one features read per TTL', async () => {
  invalidateSearchIndexingCache();
  let reads = 0;
  let release!: (value: boolean) => void;
  const gate = new Promise<boolean>(resolve => { release = resolve; });
  const app = createApp({ config: readConfig({}), appDb: t.appDb, systemDb: t.systemDb }, {}, {}, {
    expectsJobs: false,
    searchIndexingLoader: () => { reads++; return gate; },
  });
  try {
    const first = await Promise.all(Array.from({ length: 20 }, () => app.request('/robots.txt')));
    for (const response of first) assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(reads, 1, 'concurrent requests shared one in-flight read');
    release(false);
    await new Promise(resolve => setTimeout(resolve, 20));

    const more = await Promise.all(Array.from({ length: 20 }, () => app.request('/robots.txt')));
    for (const response of more) assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(reads, 1, 'requests inside the TTL reused the cached value');
  } finally {
    release(false);
    invalidateSearchIndexingCache();
  }
});
