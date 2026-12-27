import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setupTestDb, teardownTestDb, makeToken, type TestDb } from './helpers.ts';
import { signedIn } from './run-fixtures.ts';
import { features, invalidateSearchIndexingCache, saveFeatures, searchIndexingEnabled } from '../src/instance/features.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { Browser } from './ui-helpers.ts';
import { sql } from 'kysely';
import { initDemoWorkspace } from '../src/demo/workspace.ts';
import { DEMO_WORKSPACE_SETTING, saveDemoWorkspace } from '../src/instance/demo.ts';
import { renderEdition } from '../src/edition/render.ts';
import { resetDemoPageCache } from '../src/server/ui/demo.ts';

let t: TestDb;
let demoWorkspaceId = '';
let demoOwnerId = '';
let demoPeriod = '';
let demoLeadId = '';

async function storeDemoEdition(workspaceId: string, period: string): Promise<{ leadId: string }> {
  const editionId = randomUUID();
  const leadId = randomUUID();
  const base = 'http://127.0.0.1:47801';
  const html = renderEdition({
    day: period,
    leads: [{
      itemId: leadId, anchor: `story-${leadId}`, section: 'Hacker News', rank: 1,
      title: `Demo lead ${period}`, url: `https://demo.example.test/lead/${period}`, domain: 'demo.example.test',
      points: 10, comments: 2, discussionUrl: 'https://news.ycombinator.com/item?id=1',
      summary: 'A summary of the demo lead.', keyPoints: [], narrative: 'Commenters discussed it.', quotes: [],
      likeHref: `${base}/f/like-${period}`, lessHref: `${base}/f/less-${period}`,
      themeLinks: [], archived: false,
    }],
    sections: [], briefs: [], omittedCount: 0, models: ['test-model'], style: 'editorial',
    showThemeLinks: false, storyCount: 1, minutes: 1,
    leftOut: { count: 0, href: `${base}/editions/${editionId}/left-out` },
  });
  const trace = {
    weights: { engagement: 1, storySimilarity: 1, themeSimilarity: 1 }, sectionWeights: { 'Hacker News': 1 },
    sectionOrder: ['Hacker News'], coverageWeight: 0.15, socialWeight: 0.1, wordBudget: 3000, wordCount: 60,
    minutes: 1, leftOutCount: 0, social: null,
    grouping: { settings: {}, stats: { items: 1, atoms: 1, vectors: 0, centred: false, groups: 1, grouped: 0, ms: 1, pairs: {} }, errors: [], questions: [] },
    stories: [{ itemId: leadId, title: `Demo lead ${period}`, section: 'Hacker News', decision: 'lead', score: 1, reasons: ['ranked well'],
      features: { engagement: 1, sectionPercentile: 1, coverage: 0, social: 0, storySimilarity: 0, themeSimilarity: 0 }, preferences: {}, coverage: 1, group: null, social: null }],
  };
  await sql`insert into edition(id, workspace_id, kind, period, title, html, trace)
    values (${editionId}, ${workspaceId}, 'daily', ${period}, ${`Daily edition — ${period}`}, ${html}, ${JSON.stringify(trace)}::jsonb)`.execute(t.systemDb);
  return { leadId };
}

before(async () => {
  t = await setupTestDb();
  const demo = await initDemoWorkspace(t.systemDb, { pack: 'tech-news', now: new Date('2026-12-20T00:00:00Z') });
  demoWorkspaceId = demo.workspace.id;
  demoOwnerId = demo.owner.id;
  demoPeriod = '2026-12-18';
  demoLeadId = (await storeDemoEdition(demoWorkspaceId, demoPeriod)).leadId;
  await saveDemoWorkspace(t.systemDb, demoWorkspaceId, null);
  resetDemoPageCache();
});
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
  await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'all' }, f.userId);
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
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'off' }, f.userId);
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
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'all' }, f.userId);
    process.env.LF_SEARCH_INDEXING = 'off';
    const denied = await f.anon.request('/robots.txt');
    assert.equal(denied.status, 200);
    assert.equal(denied.headers.get('x-robots-tag'), 'noindex, nofollow');
    const page = await f.anon.request('/login');
    assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.ok((await page.text()).includes(ROBOTS_META));
  } finally {
    delete process.env.LF_SEARCH_INDEXING;
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'off' }, f.userId);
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
  const hangs: Promise<'off' | 'demo' | 'all'> = new Promise(() => {});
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

    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'all' }, f.userId);
    const allowed = await f.anon.request('/robots.txt');
    assert.equal(allowed.status, 404);
    assert.equal(allowed.headers.get('x-robots-tag'), null);
    const page = await f.anon.request('/login');
    assert.equal(page.headers.get('x-robots-tag'), null);
    assert.ok(!(await page.text()).includes(ROBOTS_META));

    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'off' }, f.userId);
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
  let release!: (value: 'off' | 'demo' | 'all') => void;
  const gate = new Promise<'off' | 'demo' | 'all'>(resolve => { release = resolve; });
  const app = createApp({ config: readConfig({}), appDb: t.appDb, systemDb: t.systemDb }, {}, {}, {
    expectsJobs: false,
    searchIndexingLoader: () => { reads++; return gate; },
  });
  try {
    const first = await Promise.all(Array.from({ length: 20 }, () => app.request('/robots.txt')));
    for (const response of first) assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(reads, 1, 'concurrent requests shared one in-flight read');
    release('off');
    await new Promise(resolve => setTimeout(resolve, 20));

    const more = await Promise.all(Array.from({ length: 20 }, () => app.request('/robots.txt')));
    for (const response of more) assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(reads, 1, 'requests inside the TTL reused the cached value');
  } finally {
    release('off');
    invalidateSearchIndexingCache();
  }
});

test('with search_indexing demo only, robots allows /demo first and only clean demo pages are indexable', async () => {
  const f = await fixture('Search indexing demo');
  await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'demo' }, f.userId);
  try {
    resetDemoPageCache();
    const robots = await f.anon.request('/robots.txt');
    assert.equal(robots.status, 200);
    assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow');
    const robotsText = await robots.text();
    assert.equal(robotsText, 'User-agent: *\nAllow: /demo$\nAllow: /demo/\nAllow: /static/\nDisallow: /\n');
    assert.ok(robotsText.indexOf('Allow: /demo$') < robotsText.indexOf('Disallow: /'), 'Allow comes before the broad Disallow');

    const base = 'http://127.0.0.1:47801';
    for (const [path, canonical] of [
      ['/demo', '/demo'],
      [`/demo/${demoPeriod}`, `/demo/${demoPeriod}`],
      [`/demo/${demoPeriod}/left-out`, `/demo/${demoPeriod}/left-out`],
    ] as const) {
      const page = await f.anon.request(path);
      assert.equal(page.status, 200, path);
      assert.equal(page.headers.get('x-robots-tag'), null, `${path} is indexable`);
      const body = await page.text();
      assert.ok(!body.includes(ROBOTS_META), `${path} has no robots meta`);
      assert.ok(body.includes(`<link rel="canonical" href="${base}${canonical}">`), `${path} carries its clean canonical URL`);
    }

    for (const path of ['/demo', `/demo/${demoPeriod}`, `/demo/${demoPeriod}/left-out`]) {
      const head = await f.anon.request(path, { method: 'HEAD' });
      assert.equal(head.status, 200, `HEAD ${path}`);
      assert.equal(head.headers.get('x-robots-tag'), null, `HEAD ${path} is indexable`);
    }

    for (const path of ['/demo?why=' + demoLeadId, `/demo/${demoPeriod}?why=junk`, '/demo?utm_source=x', '/demo?x=1']) {
      const variant = await f.anon.request(path);
      assert.equal(variant.status, 200, path);
      assert.equal(variant.headers.get('x-robots-tag'), 'noindex, nofollow', `${path} stays noindex`);
      const body = await variant.text();
      assert.ok(body.includes(ROBOTS_META), `${path} carries the robots meta`);
      assert.ok(body.includes(`<link rel="canonical" href="${base}${path.split('?')[0]}">`), `${path} points at its clean URL`);
    }

    // Path tricks and other demo-shaped paths never become indexable.
    const dirtyPaths = [
      '/demo/', '/demo-x', '/demox', '/DEMO', '/Demo',
      '/demo/../today', '/demo/%2e%2e/today', '/demo%2F2026-12-18', '/demo//2026-12-18',
      `/demo/${demoPeriod}/`, `/demo/${demoPeriod}/left-out/`,
      `/%64emo`, '/demo%2F', '/demo/../', '/demo//',
      '/demo/2026-12-19', '/demo/2026-13-40',
    ];
    for (const path of dirtyPaths) {
      for (const method of ['GET', 'HEAD'] as const) {
        const response = await f.anon.request(path, { method });
        assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', `${method} ${path} stays noindex`);
      }
    }

    // Revalidation keeps the same policy: clean demo pages stay indexable, variants stay noindex.
    const cleanPage = await f.anon.request('/demo');
    const cleanBody = await cleanPage.text();
    const cleanEtag = cleanPage.headers.get('etag')!;
    const clean304 = await f.anon.request('/demo', { headers: { 'if-none-match': cleanEtag } });
    assert.equal(clean304.status, 304);
    assert.equal(clean304.headers.get('x-robots-tag'), null);
    assert.ok(cleanBody.includes('Demo lead'));
    const whyPage = await f.anon.request(`/demo?why=${demoLeadId}`);
    await whyPage.text();
    const why304 = await f.anon.request(`/demo?why=${demoLeadId}`, { headers: { 'if-none-match': whyPage.headers.get('etag')! } });
    assert.equal(why304.status, 304);
    assert.equal(why304.headers.get('x-robots-tag'), 'noindex, nofollow');

    for (const [label, response, html] of [
      ['reader page', await f.browser.request('/today'), true],
      ['settings page', await f.browser.request('/settings/instance'), true],
      ['sign-in', await f.anon.request('/login'), true],
      ['feedback link', await f.anon.request('/f/invalid'), true],
      ['API error', await f.browser.request('/api/v1/ingest', { method: 'POST' }), false],
    ] as Array<[string, Response, boolean]>) {
      assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', label);
      const body = await response.text();
      if (html) assert.ok(body.includes(ROBOTS_META), `${label} carries the robots meta tag`);
      else assert.ok(!body.includes(ROBOTS_META), `${label} is not HTML`);
    }

    // With the demo off, clean demo URLs answer 404 and stay out of the index.
    await sql`delete from instance_setting where key = ${DEMO_WORKSPACE_SETTING}`.execute(t.systemDb);
    resetDemoPageCache();
    for (const path of ['/demo', `/demo/${demoPeriod}`, `/demo/${demoPeriod}/left-out`]) {
      const off = await f.anon.request(path);
      assert.equal(off.status, 404, path);
      assert.equal(off.headers.get('x-robots-tag'), 'noindex, nofollow', `${path} is noindex while the demo is off`);
    }
    await saveDemoWorkspace(t.systemDb, demoWorkspaceId, null);

    // While the demo is on but has no edition yet, the placeholder page is not indexable.
    await sql`delete from edition where workspace_id = ${demoWorkspaceId}`.execute(t.systemDb);
    resetDemoPageCache();
    const placeholder = await f.anon.request('/demo');
    assert.equal(placeholder.status, 200);
    assert.equal(placeholder.headers.get('x-robots-tag'), 'noindex, nofollow');
    const placeholderBody = await placeholder.text();
    assert.ok(placeholderBody.includes(ROBOTS_META), 'the placeholder carries the robots meta tag');
    assert.ok(placeholderBody.includes('first demo edition is being prepared'));
    assert.ok(!placeholderBody.includes('rel="canonical"'), 'the placeholder has no canonical link');
    await sql`delete from edition where workspace_id = ${demoWorkspaceId}`.execute(t.systemDb);
    demoLeadId = (await storeDemoEdition(demoWorkspaceId, demoPeriod)).leadId;
    resetDemoPageCache();
  } finally {
    await saveDemoWorkspace(t.systemDb, demoWorkspaceId, null);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'off' }, f.userId);
    resetDemoPageCache();
  }
});

test('saved search_indexing values (old booleans, strings and unknown values) map and behave correctly', async () => {
  const f = await fixture('Search indexing saved values');
  const cases: Array<[string, unknown, 'off' | 'demo' | 'all']> = [
    ['true boolean', true, 'all'],
    ['false boolean', false, 'off'],
    ['"true"', 'true', 'all'],
    ['"false"', 'false', 'off'],
    ['"on"', 'on', 'all'],
    ['"off"', 'off', 'off'],
    ['"demo"', 'demo', 'demo'],
    ['"all"', 'all', 'all'],
    ['"banana"', 'banana', 'off'],
    ['number 1', 1, 'off'],
    ['null', null, 'off'],
    ['"DEMO"', 'DEMO', 'off'],
    ['"demo "', 'demo ', 'off'],
    ['empty object', {}, 'off'],
    ['empty array', [], 'off'],
  ];
  try {
    for (const [label, value, expected] of cases) {
      const json = JSON.stringify(value);
      await sql`insert into instance_setting(key, value) values ('feature.search_indexing', ${json}::jsonb)
        on conflict (key) do update set value = excluded.value`.execute(t.systemDb);
      assert.equal(await searchIndexingEnabled(t.systemDb, {}), expected, `${label} in features()`);
      assert.equal((await features(t.systemDb, {})).values.search_indexing, expected, `${label} in features()`);
      invalidateSearchIndexingCache();
      await (await f.anon.request('/robots.txt')).text();
      await new Promise(resolve => setTimeout(resolve, 20));
      const robots = await f.anon.request('/robots.txt');
      const login = await f.anon.request('/login');
      if (expected === 'all') {
        assert.equal(robots.status, 404, `${label}: Everything serves no robots.txt`);
        assert.equal(robots.headers.get('x-robots-tag'), null, `${label}: no deny header at Everything`);
        assert.equal(login.headers.get('x-robots-tag'), null, `${label}: login has no deny header at Everything`);
        assert.ok(!(await login.text()).includes(ROBOTS_META), `${label}: no robots meta at Everything`);
      } else if (expected === 'demo') {
        assert.equal(robots.status, 200, `${label}: demo rules are served`);
        assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow');
        assert.match(await robots.text(), /^Allow: \/demo\$$/m);
        assert.equal(login.headers.get('x-robots-tag'), 'noindex, nofollow', `${label}: login stays noindex in demo mode`);
        assert.ok((await login.text()).includes(ROBOTS_META));
      } else {
        assert.equal(robots.status, 200, `${label}: Off serves deny-all robots.txt`);
        assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow', `${label}: robots.txt carries the deny header`);
        assert.equal(await robots.text(), 'User-agent: *\nDisallow: /\n', `${label}: deny-all rules`);
        assert.equal(login.headers.get('x-robots-tag'), 'noindex, nofollow', `${label}: login carries the deny header`);
        assert.ok((await login.text()).includes(ROBOTS_META), `${label}: login carries the robots meta`);
      }
    }
  } finally {
    await sql`delete from instance_setting where key = 'feature.search_indexing'`.execute(t.systemDb);
    invalidateSearchIndexingCache();
  }
});

test('LF_SEARCH_INDEXING fails closed to off for empty and unrecognised values, even when the saved value is Everything', async () => {
  const f = await fixture('Search indexing env garbage');
  const previous = process.env.LF_SEARCH_INDEXING;
  await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'all' }, f.userId);
  try {
    for (const garbage of ['', '   ', 'maybe', 'DEMO', 'Off', ' demo', 'demo ', 'ALL', 'everything', 'true?']) {
      process.env.LF_SEARCH_INDEXING = garbage;
      invalidateSearchIndexingCache();
      assert.equal((await features(t.systemDb, { LF_SEARCH_INDEXING: garbage })).values.search_indexing, 'off', `features() ${JSON.stringify(garbage)}`);
      const robots = await f.anon.request('/robots.txt');
      assert.equal(robots.status, 200, `robots.txt ${JSON.stringify(garbage)}`);
      assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow', `robots header ${JSON.stringify(garbage)}`);
      assert.equal(await robots.text(), 'User-agent: *\nDisallow: /\n', `robots body ${JSON.stringify(garbage)}`);
      const login = await f.anon.request('/login');
      assert.equal(login.headers.get('x-robots-tag'), 'noindex, nofollow', `login header ${JSON.stringify(garbage)}`);
      assert.ok((await login.text()).includes(ROBOTS_META), `login meta ${JSON.stringify(garbage)}`);
    }

    // Valid environment overrides still work: demo and on/all.
    process.env.LF_SEARCH_INDEXING = 'demo';
    invalidateSearchIndexingCache();
    const demoRobots = await f.anon.request('/robots.txt');
    assert.equal(demoRobots.status, 200);
    assert.match(await demoRobots.text(), /^Allow: \/demo\$$/m);
    process.env.LF_SEARCH_INDEXING = 'on';
    invalidateSearchIndexingCache();
    assert.equal((await f.anon.request('/robots.txt')).status, 404);

    // Unset falls back to the saved value (Everything).
    delete process.env.LF_SEARCH_INDEXING;
    invalidateSearchIndexingCache();
    await (await f.anon.request('/robots.txt')).text();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await f.anon.request('/robots.txt')).status, 404);
    assert.equal((await f.anon.request('/login')).headers.get('x-robots-tag'), null);
  } finally {
    if (previous === undefined) delete process.env.LF_SEARCH_INDEXING; else process.env.LF_SEARCH_INDEXING = previous;
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'off' }, f.userId);
    invalidateSearchIndexingCache();
  }
});
