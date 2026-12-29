// The public demo edition (#33): /demo pages, caching, data-layer refusals, exemptions and the CLI.
// Invented stories and accounts only; loopback fakes only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Database } from '../src/db/types.ts';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { initDemoWorkspace } from '../src/demo/workspace.ts';
import { saveDemoWorkspace, demoSettingsView, DEMO_WORKSPACE_SETTING } from '../src/instance/demo.ts';
import { features, invalidateSearchIndexingCache, saveFeatures } from '../src/instance/features.ts';
import { renderEdition } from '../src/edition/render.ts';
import { resetDemoPageCache, demoRenderCount, demoPageCacheSize } from '../src/server/ui/demo.ts';
import { runBillingMaintenance } from '../src/billing/maintenance.ts';
import { setWorkspaceComp } from '../src/billing/actions.ts';
import { billingRunCheck, initializeBilling, loadWorkspaceBilling } from '../src/billing/state.ts';
import { checkFeedAllowed, checkManualBuildAllowed, checkModelBudget, createPlan, listPlans } from '../src/quotas.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { tick } from '../src/schedule.ts';
import { listAccounts, consentCounts, getAccount } from '../src/console/queries.ts';
import { assignWorkspacePlanCli } from '../src/console/actions.ts';
import { inviteUser } from '../src/login-auth.ts';
import * as admin from '../src/admin.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { issueFirstRunToken, createFirstAdmin } from '../src/first-run.ts';
import { saveLegalSettings, loadLegalSettings } from '../src/legal/settings.ts';
import { saveMailSettings } from '../src/mail/settings.ts';
import { signUpAccount, SignupLimitError } from '../src/signup/accounts.ts';
import { withSystem } from '../src/db/scope.ts';

let t: TestDb;
let app: ReturnType<typeof createApp>;
let demo: Awaited<ReturnType<typeof initDemoWorkspace>>;
let demoOwnerId: string;
let latest: { editionId: string; leadId: string; briefId: string; omittedId: string; period: string };
let past: { editionId: string; leadId: string; briefId: string; omittedId: string; period: string };

const BASE = 'http://127.0.0.1:47801';
const ROBOTS_META = '<meta name="robots" content="noindex, nofollow">';

async function storeDemoEdition(db: Kysely<Database>, workspaceId: string, period: string) {
  const editionId = randomUUID();
  const leadId = randomUUID();
  const briefId = randomUUID();
  const omittedId = randomUUID();
  const html = renderEdition({
    day: period,
    leads: [{
      itemId: leadId, anchor: `story-${leadId}`, section: 'Hacker News', rank: 1,
      title: `Demo lead ${period}`, url: `https://demo.example.test/lead/${period}`, domain: 'demo.example.test',
      points: 10, comments: 2, discussionUrl: 'https://news.ycombinator.com/item?id=1',
      summary: 'A summary of the demo lead.', keyPoints: [], narrative: 'Commenters discussed it.', quotes: [],
      likeHref: `${BASE}/f/like-${period}`, lessHref: `${BASE}/f/less-${period}`,
      themeLinks: [{ theme: 'Ferries', likeHref: `${BASE}/f/theme-more-${period}`, lessHref: `${BASE}/f/theme-less-${period}` }],
      archived: false,
    }],
    sections: [{
      name: 'Science', isHn: false, omittedCount: 1,
      briefs: [{ itemId: briefId, anchor: `story-${briefId}`, title: `Demo brief ${period}`, url: `https://demo.example.test/brief/${period}`,
        domain: 'demo.example.test', points: 5, oneLine: 'One line.', likeHref: `${BASE}/f/blike-${period}`, lessHref: `${BASE}/f/bless-${period}` }],
    }],
    briefs: [], omittedCount: 1, models: ['test-model'], style: 'editorial', showThemeLinks: true, storyCount: 2, minutes: 2,
    leftOut: { count: 1, href: `${BASE}/editions/${editionId}/left-out`, tally: { lowered: 0, notReady: 0, grouped: 0, didntFit: 1, held: 0 } },
  });
  const trace = {
    weights: { engagement: 1, storySimilarity: 1, themeSimilarity: 1 }, sectionWeights: { 'Hacker News': 1, Science: 1 },
    sectionOrder: ['Hacker News', 'Science'], coverageWeight: 0.15, socialWeight: 0.1, wordBudget: 3000, wordCount: 100,
    minutes: 2, leftOutCount: 1, social: null,
    grouping: { settings: {}, stats: { items: 3, atoms: 3, vectors: 0, centred: false, groups: 3, grouped: 0, ms: 1, pairs: {} }, errors: [], questions: [] },
    stories: [
      { itemId: leadId, title: `Demo lead ${period}`, section: 'Hacker News', decision: 'lead', score: 1, reasons: ['ranked well'],
        features: { engagement: 1, sectionPercentile: 1, coverage: 0, social: 0, storySimilarity: 0, themeSimilarity: 0 }, preferences: {}, coverage: 1, group: null, social: null },
      { itemId: briefId, title: `Demo brief ${period}`, section: 'Science', decision: 'brief', score: 0.6, reasons: [],
        features: { engagement: 0.6, sectionPercentile: 0.6, coverage: 0, social: 0, storySimilarity: 0, themeSimilarity: 0 }, preferences: {}, coverage: 1, group: null, social: null },
      { itemId: omittedId, title: `Omitted story ${period}`, section: 'Science', decision: 'omitted', score: 0.2, reasons: [],
        features: { engagement: 0.2, sectionPercentile: 0.2, coverage: 0, social: 0, storySimilarity: 0, themeSimilarity: 0 }, preferences: {},
        coverage: 1, group: null, leftOut: { reason: 'didnt_fit', rank: 2, score: 0.2, cut: 0.6 }, url: `https://demo.example.test/omitted/${period}` },
    ],
  };
  await sql`insert into edition(id, workspace_id, kind, period, title, html, trace)
    values (${editionId}, ${workspaceId}, 'daily', ${period}, ${`Daily edition — ${period}`}, ${html}, ${JSON.stringify(trace)}::jsonb)`.execute(db);
  return { editionId, leadId, briefId, omittedId, period };
}

function dom<T>(body: string, fn: (document: Document) => T): T {
  const d = new JSDOM(body);
  try { return fn(d.window.document); } finally { d.window.close(); }
}

before(async () => {
  t = await setupTestDb();
  const config = { ...readConfig(), db: t.config, linkSecret: 'demo-test-secret' };
  app = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, {}, { jobsEnabled: false });
  demo = await initDemoWorkspace(t.systemDb, { pack: 'tech-news', now: new Date('2026-12-20T00:00:00Z') });
  demoOwnerId = demo.owner.id;
  latest = await storeDemoEdition(t.systemDb, demo.workspace.id, '2026-12-18');
  past = await storeDemoEdition(t.systemDb, demo.workspace.id, '2026-12-17');
  await storeDemoEdition(t.systemDb, demo.workspace.id, '2026-12-16');
  resetDemoPageCache();
});

after(async () => {
  if (t) await teardownTestDb(t);
});

test('with the demo off /demo is a 404 with no body and sets no cookie', async () => {
  await sql`delete from instance_setting where key = ${DEMO_WORKSPACE_SETTING}`.execute(t.systemDb);
  for (const path of ['/demo', `/demo/${latest.period}`, `/demo/${latest.period}/left-out`]) {
    const response = await app.request(path);
    assert.equal(response.status, 404, path);
    assert.deepEqual(response.headers.getSetCookie(), [], path);
    assert.equal(await response.text(), '', path);
  }
  // Setting a non-demo workspace is refused; the setting is not a way to publish a private workspace.
  const reader = await createWorkspaceUser(t.systemDb, 'Not a demo', 'reader');
  await assert.rejects(saveDemoWorkspace(t.systemDb, reader.workspaceId, null), /not a demo workspace/);
  assert.equal((await demoSettingsView(t.systemDb)).selected, '');
  await saveDemoWorkspace(t.systemDb, demo.workspace.id, null);
});

test('a direct instance_setting pointing at an ordinary workspace is refused on /demo and /demo/:day (read-side check)', async () => {
  const ordinary = await createWorkspaceUser(t.systemDb, 'Ordinary workspace', 'ordinary-reader');
  const edition = await storeDemoEdition(t.systemDb, ordinary.workspaceId, '2026-12-14');
  try {
    await sql`insert into instance_setting(key, value) values (${DEMO_WORKSPACE_SETTING}, ${JSON.stringify(ordinary.workspaceId)}::jsonb)
      on conflict (key) do update set value = excluded.value`.execute(t.systemDb);
    resetDemoPageCache();
    for (const path of ['/demo', `/demo/${edition.period}`, `/demo/${edition.period}/left-out`]) {
      const response = await app.request(path);
      assert.equal(response.status, 404, path);
      assert.equal(await response.text(), '', path);
      assert.deepEqual(response.headers.getSetCookie(), [], path);
    }
    const body = await (await app.request('/demo')).text();
    assert.ok(!body.includes(`Demo lead ${edition.period}`), 'ordinary edition content is never served');
  } finally {
    await sql`delete from instance_setting where key = ${DEMO_WORKSPACE_SETTING}`.execute(t.systemDb);
    await sql`delete from edition where id = ${edition.editionId}`.execute(t.systemDb);
    await saveDemoWorkspace(t.systemDb, demo.workspace.id, null);
    resetDemoPageCache();
  }
});

test('with the demo on, /demo, a past day, why and left out render without a session, cookies or forms', async () => {
  for (const path of ['/demo', `/demo/${latest.period}`, `/demo/${past.period}`, `/demo/${latest.period}/left-out`]) {
    const response = await app.request(path);
    assert.equal(response.status, 200, path);
    assert.deepEqual(response.headers.getSetCookie(), [], `${path} sets no cookie`);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=60', path);
    const body = await response.text();
    assert.ok(body.includes('/demo'), path);
    dom(body, document => {
      assert.equal(document.querySelectorAll('form').length, 0, `${path} has no form`);
      assert.equal(document.querySelectorAll('a.vote').length, 0, `${path} has no voting links`);
      assert.ok(!body.includes('href="/f/') && !body.includes('action="/f/'), `${path} exposes no feedback links`);
    });
  }
  const home = await (await app.request('/demo')).text();
  dom(home, document => {
    assert.equal(document.querySelector('h1')!.textContent, 'Daily edition, Friday 18 December 2026');
    const banner = document.querySelector('.demo-banner')!;
    assert.ok(banner, 'banner present');
    assert.match(banner.textContent!, /built from public sources/i);
    const bannerLink = banner.querySelector('a.btn')!;
    assert.ok(bannerLink, 'the call to action is a .btn');
    assert.equal(bannerLink.getAttribute('href'), '/signup');
    assert.equal(bannerLink.textContent, 'Make your own edition');
    const footLink = document.querySelector('.demo-foot a.btn')!;
    assert.ok(footLink, 'the call to action repeats at the foot');
    assert.equal(footLink.getAttribute('href'), '/signup');
    assert.equal(footLink.textContent, 'Make your own edition');
    const days = [...document.querySelectorAll('.demo-days a')].map(a => a.getAttribute('href'));
    assert.deepEqual(days, ['/demo/2026-12-18', '/demo/2026-12-17', '/demo/2026-12-16']);
    assert.equal(document.querySelector('.demo-days a[aria-current="page"]')!.getAttribute('href'), '/demo/2026-12-18');
    assert.ok(document.querySelector(`#story-${latest.leadId} details.why`), 'lead has Why is this here?');
    assert.ok(document.querySelector(`details.entry#why-${latest.briefId}`), 'brief has a Why entry');
    const whyLink = document.querySelector('a.why-link')!;
    assert.equal(whyLink.textContent, 'Why is this here?', 'brief carries the full Why is this here? label');
    assert.equal(document.querySelector('#why > h2')?.textContent, 'Why these stories?');
    assert.equal(document.querySelector('a[href="/settings/edition#scoring"]'), null, 'no settings link on the public demo');
    assert.doesNotMatch(document.body.textContent!, /Change how much each part counts/);
    assert.doesNotMatch(document.body.textContent!, /How this edition was built/);
    const buildDetails = document.querySelector('.colophon details.trace')!;
    assert.ok(buildDetails, 'Build details live inside the colophon');
    assert.equal(buildDetails.querySelector('summary')!.textContent, 'Build details');
    const explanations = [...document.querySelectorAll('details.vote-explain')];
    assert.ok(explanations.length >= 4, 'feedback controls are disclosures');
    const text = document.body.textContent!.replace(/\s+/g, ' ');
    assert.match(text, /In your own edition, Like shows you more stories like this\./);
    assert.match(text, /In your own edition, Less like this shows you fewer stories like this\./);
    assert.match(text, /In your own edition, More shows you more stories with this theme\./);
    assert.doesNotMatch(text, /ranker/i);
    const leftOut = [...document.querySelectorAll('a[href]')].filter(a => a.textContent?.includes('What was left out'));
    assert.ok(leftOut.length >= 1 && leftOut.every(a => a.getAttribute('href') === `/demo/${latest.period}/left-out`));
  });
  // The waitlist is the sign-up link when waitlist mode is on.
  await sql`insert into instance_setting(key, value) values ('feature.signup', '"waitlist"'::jsonb)
    on conflict (key) do update set value = excluded.value`.execute(t.systemDb);
  resetDemoPageCache();
  assert.match(await (await app.request('/demo')).text(), /href="\/waitlist"/);
  await sql`delete from instance_setting where key = 'feature.signup'`.execute(t.systemDb);
  resetDemoPageCache();

  // "Why?" without scripts opens the targeted entry; past day and left out work too.
  const why = await (await app.request(`/demo?why=${latest.briefId}`)).text();
  dom(why, document => {
    assert.ok(document.querySelector(`details.entry#why-${latest.briefId}[open]`));
  });
  const pastHtml = await (await app.request(`/demo/${past.period}`)).text();
  dom(pastHtml, document => {
    assert.equal(document.querySelector('h1')!.textContent, 'Daily edition, Thursday 17 December 2026');
    const pastDays = [...document.querySelectorAll('.demo-days a')].map(a => a.getAttribute('href'));
    assert.deepEqual(pastDays, ['/demo/2026-12-18', '/demo/2026-12-17', '/demo/2026-12-16'], 'the seven-day nav is on a past day too');
    assert.equal(document.querySelector('.demo-days a[aria-current="page"]')!.getAttribute('href'), '/demo/2026-12-17');
    assert.ok(document.querySelector('.dateline__prev a[href="/demo/2026-12-16"]'), 'a past day shows the previous day in the dateline');
    assert.ok(document.querySelector('.demo-foot a.btn[href="/signup"]'));
  });
  const leftOut = await (await app.request(`/demo/${latest.period}/left-out`)).text();
  dom(leftOut, document => {
    assert.ok(document.querySelector('#left-out'));
    assert.ok(document.querySelector('#left-out details.vote-explain'));
    assert.match(document.querySelector('p.lede')!.textContent!, /In your own edition, Like and Less like this/);
    assert.equal(document.querySelectorAll('form').length, 0);
    assert.doesNotMatch(document.body.textContent!, /ranker/i);
    assert.deepEqual([...document.querySelectorAll('.demo-days a')].map(a => a.getAttribute('href')), ['/demo/2026-12-18', '/demo/2026-12-17', '/demo/2026-12-16']);
    assert.ok(document.querySelector('.demo-days a[aria-current="page"][href="/demo/2026-12-18"]'));
  });

  // Nothing under /demo accepts a POST, with or without a session cookie.
  for (const path of ['/demo', `/demo/${latest.period}`, `/demo/${latest.period}/left-out`]) {
    const post = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'x=1' });
    assert.equal(post.status, 405, path);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
    assert.deepEqual(post.headers.getSetCookie(), []);
  }
});

test('demo pages are cached by edition and updated_at, revalidate with ETag and Last-Modified, and a burst costs one render', async () => {
  resetDemoPageCache();
  const first = await app.request('/demo');
  assert.equal(first.status, 200);
  assert.equal(demoRenderCount(), 1);
  const etag = first.headers.get('etag')!;
  const lastModified = first.headers.get('last-modified')!;
  assert.match(etag, /^"[0-9a-f]{20}"$/);
  assert.ok(Number.isFinite(Date.parse(lastModified)));
  await first.text();
  const second = await app.request('/demo');
  assert.equal(second.status, 200);
  assert.equal(demoRenderCount(), 1, 'the repeat request is served from the cache');
  assert.equal(second.headers.get('etag'), etag);

  const notModified = await app.request('/demo', { headers: { 'if-none-match': etag } });
  assert.equal(notModified.status, 304);
  assert.deepEqual(notModified.headers.getSetCookie(), []);
  assert.equal(await notModified.text(), '');
  const since = await app.request('/demo', { headers: { 'if-modified-since': lastModified } });
  assert.equal(since.status, 304);

  // A burst of anonymous requests shares one render and never reaches a model or the pipeline.
  resetDemoPageCache();
  const usageBefore = Number((await sql<{ n: number }>`select count(*)::int as n from llm_usage`.execute(t.systemDb)).rows[0]!.n);
  const runsBefore = Number((await sql<{ n: number }>`select count(*)::int as n from pipeline_run`.execute(t.systemDb)).rows[0]!.n);
  const burst = await Promise.all(Array.from({ length: 30 }, () => app.request('/demo')));
  assert.ok(burst.every(response => response.status === 200 && response.headers.getSetCookie().length === 0));
  assert.equal(demoRenderCount(), 1, 'the burst rendered the edition once');
  assert.equal(Number((await sql<{ n: number }>`select count(*)::int as n from llm_usage`.execute(t.systemDb)).rows[0]!.n), usageBefore);
  assert.equal(Number((await sql<{ n: number }>`select count(*)::int as n from pipeline_run`.execute(t.systemDb)).rows[0]!.n), runsBefore);

  // A new edition replaces what /demo serves and changes its ETag; an edited edition also re-renders.
  const newer = await storeDemoEdition(t.systemDb, demo.workspace.id, '2026-12-19');
  const afterNew = await app.request('/demo');
  assert.equal(afterNew.status, 200);
  assert.notEqual(afterNew.headers.get('etag'), etag);
  assert.equal(demoRenderCount(), 2);
  const newerHtml = await afterNew.text();
  assert.match(newerHtml, /Demo lead 2026-12-19/);
  assert.ok(newerHtml.includes(`#story-${newer.leadId}`) || newerHtml.includes(`story-${newer.leadId}`));
  await sql`update edition set updated_at = updated_at + interval '5 seconds' where id = ${newer.editionId}`.execute(t.systemDb);
  const edited = await app.request('/demo');
  assert.equal(demoRenderCount(), 3, 'a last-change update renders the edition again');
  assert.notEqual(edited.headers.get('etag'), afterNew.headers.get('etag'));
  await edited.text();
  // Restore the latest day for later tests.
  await sql`delete from edition where id = ${newer.editionId}`.execute(t.systemDb);
  resetDemoPageCache();
});

test('junk why values cause one render and the latest page stays cached', async () => {
  resetDemoPageCache();
  const first = await app.request('/demo');
  assert.equal(first.status, 200);
  const firstEtag = first.headers.get('etag');
  await first.text();
  assert.equal(demoRenderCount(), 1);
  for (let i = 0; i < 50; i++) {
    const response = await app.request(`/demo?why=junk-${i}-${'x'.repeat(40)}`);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes(`Demo lead ${latest.period}`));
  }
  assert.equal(demoRenderCount(), 1, 'junk why values did not trigger renders');
  assert.equal(demoPageCacheSize(), 1, 'only the base edition page is cached');
  const again = await app.request('/demo');
  assert.equal(again.status, 200);
  assert.equal(again.headers.get('etag'), firstEtag);
  assert.equal(demoRenderCount(), 1, 'the latest page stayed cached');
  // A real story id opens its entry from the cached base page, without rendering a variant.
  const why = await app.request(`/demo?why=${latest.briefId}`);
  const whyHtml = await why.text();
  assert.ok(whyHtml.includes(`<details class="entry" id="why-${latest.briefId}" open>`));
  assert.match(whyHtml, /<details class="why-group" open>/);
  assert.equal(demoRenderCount(), 1);
  // Junk on a past day is ignored in the same way and cannot evict the latest page.
  for (let i = 0; i < 10; i++) await (await app.request(`/demo/${past.period}?why=other-junk-${i}`)).text();
  assert.equal(demoRenderCount(), 2, 'one render for the past day, plus the cached latest page');
  await (await app.request('/demo')).text();
  assert.equal(demoRenderCount(), 2, 'the latest page is still a cache hit');
});

test('a cache hit reads only edition metadata and never loads edition.html or trace', async () => {
  resetDemoPageCache();
  const seen: string[] = [];
  const realExecutor = t.systemDb.getExecutor();
  const spyExecutor = new Proxy(realExecutor, {
    get(target, prop, recv) {
      if (prop === 'executeQuery') {
        return (...args: unknown[]) => {
          const query = args[0] as { sql?: string };
          seen.push(query?.sql ?? '');
          return (target.executeQuery as (...value: unknown[]) => unknown)(...args);
        };
      }
      const value = Reflect.get(target, prop, recv);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const spyDb = new Proxy(t.systemDb, {
    get(target, prop, recv) {
      if (prop === 'getExecutor') return () => spyExecutor;
      const value = Reflect.get(target, prop, recv);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as typeof t.systemDb;
  const spyApp = createApp({ config: { ...readConfig(), db: t.config, linkSecret: 'demo-test-secret' }, appDb: t.appDb, systemDb: spyDb }, {}, { jobsEnabled: false });
  const first = await spyApp.request('/demo');
  assert.equal(first.status, 200);
  await first.text();
  assert.ok(seen.some(text => /\bhtml\b/.test(text) && /\btrace\b/.test(text) && /\bedition\b/.test(text)),
    'the cache miss loads the edition html and trace');
  seen.length = 0;
  const hit = await spyApp.request('/demo');
  assert.equal(hit.status, 200);
  await hit.text();
  assert.ok(seen.length >= 1, 'the cache hit still finds the edition');
  assert.ok(seen.some(text => /e\.id, e\.workspace_id, e\.period, e\.updated_at/.test(text)), 'the hit reads the metadata row');
  assert.ok(seen.every(text => !/\bhtml\b|\btrace\b/.test(text)),
    `a cached hit must not read edition html or trace: ${seen.join('\n')}`);
  assert.equal(demoRenderCount(), 1);
});

test('the robots meta is emitted at send time and follows indexing on, off and a cold start', async () => {
  const original = (await features(t.systemDb)).values.search_indexing;
  let release: (value: 'off' | 'demo' | 'all') => void = () => {};
  try {
    resetDemoPageCache();
    const off = await app.request('/demo');
    assert.equal(off.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.ok((await off.text()).includes(ROBOTS_META));
    const renders = demoRenderCount();

    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'all' }, demoOwnerId);
    const on = await app.request('/demo');
    assert.equal(on.headers.get('x-robots-tag'), null);
    assert.ok(!(await on.text()).includes(ROBOTS_META), 'indexing on drops the cached page robots meta');
    assert.equal(demoRenderCount(), renders, 'indexing on did not re-render the edition');

    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: 'off' }, demoOwnerId);
    const offAgain = await app.request('/demo');
    assert.equal(offAgain.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.ok((await offAgain.text()).includes(ROBOTS_META), 'indexing off restores the cached page robots meta');
    assert.equal(demoRenderCount(), renders, 'indexing off did not re-render the edition');

    invalidateSearchIndexingCache();
    resetDemoPageCache();
    const gate = new Promise<'off' | 'demo' | 'all'>(resolve => { release = resolve; });
    const coldApp = createApp({ config: { ...readConfig(), db: t.config, linkSecret: 'demo-test-secret' }, appDb: t.appDb, systemDb: t.systemDb }, {}, { jobsEnabled: false }, {
      expectsJobs: false,
      searchIndexingLoader: () => gate,
    });
    const first = await coldApp.request('/demo');
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.ok((await first.text()).includes(ROBOTS_META), 'the first request after a cold start denies indexing');
    assert.equal(demoRenderCount(), 1);
    release('all');
    await new Promise(resolve => setTimeout(resolve, 20));
    const afterBoot = await coldApp.request('/demo');
    assert.equal(afterBoot.headers.get('x-robots-tag'), null);
    assert.ok(!(await afterBoot.text()).includes(ROBOTS_META), 'once indexing is warm the same cached page is indexable');
    assert.equal(demoRenderCount(), 1, 'the indexing warm-up did not re-render the edition');
  } finally {
    release('all');
    invalidateSearchIndexingCache();
    try {
      await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, search_indexing: original }, demoOwnerId);
    } catch { /* ignore cleanup failure */ }
    resetDemoPageCache();
  }
});

test('data-layer refusals: personal source, social account, forwarding address and device cannot be added to the demo workspace', async () => {
  const ws = demo.workspace.id;
  await assert.rejects(sql`insert into source(kind, platform, key, scope, owner_workspace_id)
    values ('rss', 'rss', 'demo-personal-rss', 'personal', ${ws})`.execute(t.systemDb), /demo workspace allows shared sources only/);
  const other = await createWorkspaceUser(t.systemDb, 'Refusal other', 'other');
  const personal = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id)
    values ('rss', 'rss', 'other-personal-rss', 'personal', ${other.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  await assert.rejects(sql`insert into subscription(workspace_id, source_id) values (${ws}, ${personal})`.execute(t.systemDb),
    /demo workspace allows shared sources only/);
  await assert.rejects(sql`insert into source_credential(id, workspace_id, user_id, network, account_id, handle, server)
    values (gen_random_uuid(), ${ws}, ${demoOwnerId}, 'bluesky', 'did:example:demo', 'demo.example.test', 'https://pds.example.test')`.execute(t.systemDb),
    /demo workspace cannot connect a social account/);
  const shared = (await (sql<{ id: string }>`select id from source where key = 'hn:front' and scope = 'shared'`).execute(t.systemDb)).rows[0]!.id;
  await assert.rejects(sql`insert into forwarding_address(workspace_id, user_id, source_id, local_part)
    values (${ws}, ${demoOwnerId}, ${shared}, '23456789abcdefghjkm')`.execute(t.systemDb),
    /demo workspaces? cannot have a forwarding address/);
  await assert.rejects(sql`insert into api_token(user_id, workspace_id, name, scopes, token_hash)
    values (${demoOwnerId}, ${ws}, 'demo device', array['ingest'], ${'b'.repeat(64)})`.execute(t.systemDb),
    /demo workspace cannot have devices or tokens/);
  await assert.rejects(sql`insert into newsletter_connection(id, workspace_id, user_id, source_id, settings, secret)
    values (gen_random_uuid(), ${ws}, ${demoOwnerId}, ${shared}, '{}'::jsonb, 'synthetic')`.execute(t.systemDb),
    /demo workspace cannot connect a mailbox/);
  await assert.rejects(sql`insert into item(source_id, source_platform, source_item_id, type, title, owner_workspace_id)
    values (${shared}, 'rss', 'demo-personal-item', 'article', 'Demo personal item', ${ws})`.execute(t.systemDb),
    /demo workspace holds no personal items/);
  // No sign-in, extra user or extra member can be attached; invites refuse politely.
  await assert.rejects(withSystem(t.systemDb, db => inviteUser(db, demo.workspace.slug, 'invite-demo@example.test')),
    /That is the demo workspace\. It has no sign-in\./);
  await assert.rejects(admin.createUser(t.systemDb, demo.workspace.slug, 'second-demo-user'),
    /That is the demo workspace\. It has no sign-in\./);
  await assert.rejects(sql`insert into login_identity(user_id, email, normalized_email)
    values (${demoOwnerId}, 'demo-owner@example.test', 'demo-owner@example.test')`.execute(t.systemDb),
    /demo workspace has no sign-in/);
  await assert.rejects(sql`insert into app_user(workspace_id, handle) values (${ws}, 'second-demo-user')`.execute(t.systemDb),
    /demo workspace has only its demo owner/);
  await assert.rejects(sql`insert into membership(workspace_id, user_id, role) values (${ws}, ${other.userId}, 'member')`.execute(t.systemDb),
    /demo workspace has only its demo owner/);
  await assert.rejects(sql`insert into user_session(user_id, workspace_id, token_hash, csrf_secret)
    values (${demoOwnerId}, ${ws}, ${'c'.repeat(64)}, 'csrf')`.execute(t.systemDb), /demo workspace has no sign-in/);
  await assert.rejects(sql`insert into setup_token(user_id, token_hash, purpose)
    values (${demoOwnerId}, ${'d'.repeat(64)}, 'setup')`.execute(t.systemDb), /demo workspace has no sign-in/);
  await assert.rejects(sql`insert into preference_event(workspace_id, user_id, kind, theme_text)
    values (${ws}, ${demoOwnerId}, 'like_theme', 'ferries')`.execute(t.systemDb), /reader feedback or taste/);
  await assert.rejects(sql`insert into interest(workspace_id, user_id, text, direction, weight, origin, status)
    values (${ws}, ${demoOwnerId}, 'ferries', 'more', 1, 'manual', 'accepted')`.execute(t.systemDb), /reader interests/);
  await assert.rejects(sql`insert into interest_proposal(workspace_id, user_id, text, direction, weight, kind, support, centroid, prompt_version)
    values (${ws}, ${demoOwnerId}, 'ferries', 'more', 1, 'new', '{}'::jsonb, array[0.1, 0.2]::real[], 'v1')`.execute(t.systemDb), /reader interests/);
  await assert.rejects(sql`insert into interest_job(workspace_id, user_id) values (${ws}, ${demoOwnerId})`.execute(t.systemDb), /reader interests/);
  await assert.rejects(sql`insert into text_mute(workspace_id, text) values (${ws}, 'ferries')`.execute(t.systemDb), /reader mutes/);
  await assert.rejects(sql`update workspace set is_demo = false where id = ${ws}`.execute(t.systemDb), /is_demo cannot be changed/);
});

test('account deletion leaves the demo workspace and its owner intact', async () => {
  const outcome = await deleteAccount(t.systemDb, demoOwnerId);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.deletedWorkspaces, 0);
  assert.equal(outcome.leftWorkspaces, 1);
  assert.equal((await sql`select 1 from workspace where id = ${demo.workspace.id}`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from app_user where id = ${demoOwnerId}`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from membership where workspace_id = ${demo.workspace.id} and user_id = ${demoOwnerId}`.execute(t.systemDb)).rows.length, 1);
});

test('console comp and workspace-id plan actions refuse the demo workspace', async () => {
  const comp = await setWorkspaceComp(t.systemDb, demo.workspace.id, true, {});
  assert.equal(comp.ok, false);
  assert.equal(comp.error, 'demo');
  assert.equal((await sql`select 1 from workspace_billing where workspace_id = ${demo.workspace.id}`.execute(t.systemDb)).rows.length, 0);
  await assert.rejects(assignWorkspacePlanCli(t.systemDb, demo.workspace.slug, 'default'), /demo workspace/);
});

test('billing lapse never pauses or deletes the demo workspace; billing never blocks its runs', async () => {
  const keys = ['LF_STRIPE_SECRET_KEY', 'LF_STRIPE_WEBHOOK_SECRET', 'LF_STRIPE_API_BASE', 'LF_DELETION_LEDGER_FILE'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    process.env.LF_STRIPE_SECRET_KEY = 'fake-demo-stripe-key';
    process.env.LF_STRIPE_WEBHOOK_SECRET = 'fake-demo-stripe-webhook';
    process.env.LF_STRIPE_API_BASE = 'http://127.0.0.1:47819';
    delete process.env.LF_DELETION_LEDGER_FILE;
    await sql`insert into instance_setting(key, value) values ('feature.billing', 'true'::jsonb)
      on conflict (key) do update set value = excluded.value`.execute(t.systemDb);
    // Even a stale lapse row on the demo is ignored and never advanced or deleted.
    await sql`insert into workspace_billing(workspace_id, lapse_started_at, grace_ends_at, paused_at, deletion_warned_at, deletion_due_at)
      values (${demo.workspace.id}, now() - interval '90 days', now() - interval '76 days', now() - interval '60 days', now() - interval '8 days', now() - interval '1 day')
      on conflict (workspace_id) do update set deletion_due_at = excluded.deletion_due_at`.execute(t.systemDb);
    const now = new Date(Date.now() + 24 * 3600_000);
    const check = await billingRunCheck(t.systemDb, demo.workspace.id, now);
    assert.equal(check.blocked, false);
    assert.equal((await loadWorkspaceBilling(t.systemDb, demo.workspace.id, { now }))!.summary.canRun, true);
    await initializeBilling(t.systemDb, demo.workspace.id, now);
    const result = await runBillingMaintenance(t.systemDb, now, process.env);
    assert.equal(result.deletions, 0);
    assert.equal(result.otherErrors, 0, 'maintenance had no errors touching the demo');
    assert.equal(result.paused, 0);
    assert.equal(result.lapsedStarted, 0);
    assert.equal((await sql`select 1 from workspace where id = ${demo.workspace.id}`.execute(t.systemDb)).rows.length, 1, 'demo workspace still exists');
    const row = (await sql<{ deletion_warned_at: Date | null; paused_at: Date | null; grace_notified_at: Date | null }>`
      select deletion_warned_at, paused_at, grace_notified_at from workspace_billing
      where workspace_id = ${demo.workspace.id}`.execute(t.systemDb)).rows[0]!;
    assert.ok(row.deletion_warned_at && row.paused_at, 'the stale lapse row was not touched by maintenance');
    assert.equal(row.grace_notified_at, null, 'the stale lapse row was not advanced by maintenance');
    const attempts = Number((await sql<{ n: number }>`select count(*)::int as n from error_event
      where place = 'billing:deletion'`.execute(t.systemDb)).rows[0]!.n);
    assert.equal(attempts, 0, 'billing maintenance never attempted to delete the demo');
  } finally {
    await sql`delete from workspace_billing where workspace_id = ${demo.workspace.id}`.execute(t.systemDb);
    await sql`delete from instance_setting where key = 'feature.billing'`.execute(t.systemDb);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('quotas never refuse the demo workspace build', async () => {
  try {
    await sql`insert into instance_setting(key, value) values ('feature.quotas', 'true'::jsonb)
      on conflict (key) do update set value = excluded.value`.execute(t.systemDb);
    const planName = 'demo-zero-plan';
    await createPlan(t.systemDb, planName, { active_feeds: 0, new_feeds_per_day: 0, social_accounts: 0, newsletters_per_day: 0, captures_per_day: 0, model_tokens_per_day: 0, manual_builds_per_day: 0 });
    await sql`update workspace set plan = ${planName} where id = ${demo.workspace.id}`.execute(t.systemDb);
    await checkFeedAllowed(t.systemDb, demo.workspace.id);
    await checkManualBuildAllowed(t.systemDb, demo.workspace.id);
    await checkModelBudget(t.systemDb, demo.workspace.id, 100000, { quotasOn: true });
    await sql`insert into llm_usage(workspace_id, feature, model, input_tokens, output_tokens)
      values (${demo.workspace.id}, 'article_summary', 'test-model', 500000, 0)`.execute(t.systemDb);
    await checkModelBudget(t.systemDb, demo.workspace.id, 100000, { quotasOn: true });
    // A manual build is not refused by the zero manual-build limit.
    const run = await requestRun(t.systemDb, demo.workspace.id, demoOwnerId, '2026-12-15', ['build']);
    assert.ok(run.id);
    await sql`update pipeline_run set status='done', finished_at=now() where id=${run.id}`.execute(t.systemDb);
    // A direct build with quotas on still works with a zero plan (and no quota holds).
    const rssSource = (await sql<{ id: string }>`select s.id from subscription sub join source s on s.id = sub.source_id
      where sub.workspace_id = ${demo.workspace.id} and s.kind = 'rss' and s.scope = 'shared' order by s.created_at, s.id limit 1`
      .execute(t.systemDb)).rows[0]!.id;
    const item = (await sql<{ id: string }>`insert into item(source_id, source_platform, source_item_id, type, title, url, content_text, published_at)
      values (${rssSource}, 'rss', 'demo-quota-item', 'article', 'A demo quota story', 'https://demo.example.test/quota-story',
        'A short demo story about ferries.', '2026-12-15T12:00:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, output) values
      (${item}, 'article_summary', 'demo-quota-h1', 'v3', 'test-model', 'done',
        ${JSON.stringify({ summary: 'A summary of the demo story.', key_points: [], one_line: 'A demo one-liner.' })}::jsonb),
      (${item}, 'embedding', 'demo-quota-h2', 'v1', 'test-embedding', 'done', '{"embedding":[1,0,0]}'::jsonb)`.execute(t.systemDb);
    const built = await buildEditionForWorkspace(t.systemDb, demo.workspace.id, '2026-12-15', {
      waitMs: 0, linkSecret: 'demo-test-secret', publicBaseUrl: BASE,
      enrichConfig: { articleSummary: { baseUrl: 'http://127.0.0.1:1', model: 'test-model' }, discussionSummary: { baseUrl: 'http://127.0.0.1:1', model: 'test-model' },
        embedding: { baseUrl: 'http://127.0.0.1:1', model: 'test-embedding', queryTemplate: '' } } as never,
    });
    assert.ok(built?.editionId);
    assert.equal((await sql`select 1 from quota_exclusion where workspace_id = ${demo.workspace.id}`.execute(t.systemDb)).rows.length, 0);
    // Plan counts leave the demo out.
    const plans = await listPlans(t.systemDb);
    const plan = plans.find(entry => entry.name === planName)!;
    assert.equal(plan.workspaces, 0);
  } finally {
    await sql`delete from llm_usage where workspace_id = ${demo.workspace.id} and feature = 'article_summary'`.execute(t.systemDb);
    await sql`update workspace set plan = 'default' where id = ${demo.workspace.id}`.execute(t.systemDb);
    await sql`delete from instance_setting where key = 'feature.quotas'`.execute(t.systemDb);
    await sql`delete from pipeline_run where workspace_id = ${demo.workspace.id}`.execute(t.systemDb);
    await sql`delete from edition where workspace_id = ${demo.workspace.id} and period = '2026-12-15'`.execute(t.systemDb);
  }
});

test('the console and signup cap leave the demo out, and the console shows it as the demo', async () => {
  const admin = await createWorkspaceUser(t.systemDb, 'Console admin', 'console-admin');
  await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
  const reader = await createWorkspaceUser(t.systemDb, 'Console reader', 'console-reader');
  const readerEmail = 'console-reader@example.test';
  await sql`insert into login_identity(user_id, email, normalized_email, password_hash, password_changed_at)
    values (${reader.userId}, ${readerEmail}, ${readerEmail}, 'scrypt$17$8$1$00$00', now())`.execute(t.systemDb);
  try {
    const list = await listAccounts(t.systemDb, { limit: 100 });
    assert.ok(list.rows.some(row => row.email === readerEmail));
    assert.equal((await getAccount(t.systemDb, demoOwnerId)), null, 'the demo owner is not an account');
    await saveLegalSettings(t.systemDb, {
      termsVersion: '2027-01-15', termsUrl: 'https://legal.example.test/terms',
      privacyVersion: '2027-01-15', privacyUrl: 'https://legal.example.test/privacy',
    }, null);
    const consents = await consentCounts(t.systemDb, await loadLegalSettings(t.systemDb));
    assert.equal(consents.total, 1, 'only the real reader is counted, not the demo user');
    assert.equal(consents.pending, 1);

    // The signup cap (set to 1) counts real self-registered accounts only.
    await sql`delete from instance_setting where key = 'legal'`.execute(t.systemDb);
    await saveMailSettings(t.systemDb, {
      host: '127.0.0.1', port: '2525', security: 'none', username: '', password: '',
      fromAddress: 'noreply@example.test', fromName: '', replyTo: '', allowSelfSigned: false,
    }, null, {});
    await sql`insert into instance_setting(key, value) values ('signup.global_hourly_limit', '1'::jsonb)
      on conflict (key) do update set value = excluded.value`.execute(t.systemDb);
    const created = await signUpAccount(t.systemDb, { email: 'cap-allowed@example.test', password: 'a long synthetic password', env: {} });
    assert.equal(created.created, true);
    // A second self-registered account within the same hour is refused by the cap of 1.
    await assert.rejects(signUpAccount(t.systemDb, { email: 'cap-blocked@example.test', password: 'a long synthetic password', env: {} }),
      error => error instanceof SignupLimitError);

    // The console overview shows the demo as the demo, and the accounts page does not list it.
    const { Browser } = await import('./ui-helpers.ts');
    const { createLoginAuth, inviteUser } = await import('../src/login-auth.ts');
    const token = await withSystem(t.systemDb, db => inviteUser(db, admin.slug, 'console-admin@example.test'));
    const auth = createLoginAuth(t.systemDb);
    const setup = await auth.finishSetup(token, 'a synthetic console password');
    if (typeof setup === 'string') throw new Error(setup);
    const browser = new Browser(app, BASE);
    browser.cookies.set('lf_session', setup.token);
    const overview = await browser.get('/admin');
    assert.match(overview, /Demo edition/);
    assert.match(overview, /Off|On at \/demo/);
    assert.match(overview, /Demo edition \(<code>demo<\/code>\)|Demo — Demo edition/);
    const accounts = await browser.get('/admin/accounts?q=demo-not-a-reader');
    assert.match(accounts, /No accounts match that search/);
    await browser.get('/settings/instance');
  } finally {
    await sql`delete from instance_setting where key = 'signup.global_hourly_limit'`.execute(t.systemDb);
    await sql`delete from login_identity where user_id = ${reader.userId}`.execute(t.systemDb);
    await sql`delete from instance_setting where key = 'legal'`.execute(t.systemDb);
  }
});

test('lf demo init is idempotent, uses shared sources only, and needs a non-login owner', async () => {
  const scratch = await setupTestDb();
  try {
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const env = { ...process.env, LF_DB_NAME: scratch.name };
    const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, 'demo', ...args], { env });
    const first = JSON.parse((await run('init', '--pack', 'tech')).stdout);
    assert.equal(first.created, true);
    assert.equal(first.workspace.slug, 'demo');
    assert.equal(first.pack.id, 'tech-news');
    assert.equal(first.timezone, 'UTC');
    assert.equal(first.schedule.enabled, true);
    assert.equal(first.schedule.localTime, '06:00');
    const wsId = first.workspace.id as string;
    assert.equal((await sql<{ is_demo: boolean }>`select is_demo from workspace where id=${wsId}`.execute(scratch.systemDb)).rows[0]!.is_demo, true);
    const users = (await sql<{ id: string; handle: string }>`select id, handle from app_user where workspace_id=${wsId}`.execute(scratch.systemDb)).rows;
    assert.equal(users.length, 1);
    assert.equal(users[0]!.handle, 'demo');
    assert.equal((await sql`select 1 from login_identity where user_id=${users[0]!.id}`.execute(scratch.systemDb)).rows.length, 0, 'no sign-in identity');
    assert.equal((await sql<{ role: string }>`select role from membership where workspace_id=${wsId} and user_id=${users[0]!.id}`.execute(scratch.systemDb)).rows[0]!.role, 'owner');
    const sources = (await sql<{ scope: string; key: string }>`select s.scope, s.key from subscription sub join source s on s.id=sub.source_id
      where sub.workspace_id=${wsId}`.execute(scratch.systemDb)).rows;
    assert.ok(sources.some(row => row.key === 'hn:front' && row.scope === 'shared'));
    assert.ok(sources.filter(row => row.key.startsWith('rss:')).length >= 6);
    assert.ok(sources.every(row => row.scope === 'shared'), 'only shared sources');
    assert.ok((await sql`select 1 from edition_schedule where workspace_id=${wsId} and enabled=true and local_time='06:00'`.execute(scratch.systemDb)).rows.length === 1);
    assert.equal((await sql<{ value: string }>`select value #>> '{}' as value from workspace_setting where workspace_id=${wsId} and key='edition.timezone'`.execute(scratch.systemDb)).rows[0]!.value, 'UTC');

    const counts = async () => (await sql<{ w: number; u: number; m: number; s: number; sub: number; sched: number; set: number }>`select
      (select count(*)::int from workspace) as w, (select count(*)::int from app_user) as u,
      (select count(*)::int from membership) as m, (select count(*)::int from source) as s,
      (select count(*)::int from subscription) as sub, (select count(*)::int from edition_schedule) as sched,
      (select count(*)::int from workspace_setting) as set`.execute(scratch.systemDb)).rows[0]!;
    const before = await counts();
    const second = JSON.parse((await run('init', '--pack', 'tech')).stdout);
    assert.equal(second.created, false);
    assert.equal(second.workspace.id, wsId);
    assert.deepEqual(await counts(), before, 'a second init changes nothing');
    // Unknown pack / flags fail cleanly.
    await assert.rejects(run('init', '--pack', 'not-a-pack'), /Unknown starter pack/);
    await assert.rejects(run('init', '--bogus', 'x'), /Unknown option/);
    // The CLI invite into the demo refuses politely.
    await assert.rejects(
      promisify(execFile)(process.execPath, [cli, 'users', 'invite', '--workspace', first.workspace.slug, '--email', 'demo-cli@example.test'], { env }),
      error => /That is the demo workspace\. It has no sign-in\./.test(String((error as { stderr?: string }).stderr ?? '')),
    );
  } finally {
    await teardownTestDb(scratch);
  }
});

test('demo init and ordinary workspace creation pick free slugs in both orders', { timeout: 60000 }, async () => {
  const scratch1 = await setupTestDb();
  try {
    const ordinary = await admin.createWorkspace(scratch1.systemDb, 'Demo');
    assert.equal(ordinary.slug, 'demo');
    const d = await initDemoWorkspace(scratch1.systemDb, { pack: 'tech-news' });
    assert.equal(d.created, true);
    assert.equal(d.workspace.slug, 'demo-2');
    assert.notEqual(d.workspace.id, ordinary.id);
  } finally {
    await teardownTestDb(scratch1);
  }
  const scratch2 = await setupTestDb();
  try {
    const d = await initDemoWorkspace(scratch2.systemDb, { pack: 'tech-news' });
    assert.equal(d.workspace.slug, 'demo');
    const ordinary = await admin.createWorkspace(scratch2.systemDb, 'Demo');
    assert.equal(ordinary.slug, 'demo-2');
    assert.notEqual(ordinary.id, d.workspace.id);
    const token = (await issueFirstRunToken(scratch2.systemDb))!;
    const created = await createFirstAdmin(scratch2.systemDb, token, {
      workspace: 'Demo', email: 'first-demo-name@example.test', password: 'a synthetic first-run password', timezone: 'UTC',
    });
    assert.ok(created && typeof created === 'object' && 'token' in created, 'first-run admin created');
    const firstRun = (await sql<{ slug: string }>`select w.slug from workspace w join app_user u on u.workspace_id = w.id
      join login_identity l on l.user_id = u.id where l.normalized_email = 'first-demo-name@example.test'`.execute(scratch2.systemDb)).rows[0]!;
    assert.equal(firstRun.slug, 'demo-3');
  } finally {
    await teardownTestDb(scratch2);
  }
});

test('the scheduler queues the demo daily run with billing on and zero-limit quotas', { timeout: 60000 }, async () => {
  const scratch = await setupTestDb();
  const keys = ['LF_STRIPE_SECRET_KEY', 'LF_STRIPE_WEBHOOK_SECRET', 'LF_STRIPE_API_BASE', 'LF_BILLING', 'LF_QUOTAS'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    const initialized = await initDemoWorkspace(scratch.systemDb, { pack: 'tech-news', now: new Date('2026-12-20T00:00:00.000Z') });
    const planName = 'demo-zero-plan-tick';
    await createPlan(scratch.systemDb, planName, {
      active_feeds: 0, new_feeds_per_day: 0, social_accounts: 0, newsletters_per_day: 0, captures_per_day: 0, model_tokens_per_day: 0, manual_builds_per_day: 0,
    });
    await sql`update workspace set plan = ${planName} where id = ${initialized.workspace.id}`.execute(scratch.systemDb);
    await sql`insert into instance_setting(key, value) values ('feature.billing', 'true'::jsonb), ('feature.quotas', 'true'::jsonb)
      on conflict (key) do update set value = excluded.value`.execute(scratch.systemDb);
    process.env.LF_STRIPE_SECRET_KEY = 'fake-demo-scheduler-stripe-key';
    process.env.LF_STRIPE_WEBHOOK_SECRET = 'fake-demo-scheduler-webhook-secret';
    process.env.LF_STRIPE_API_BASE = 'http://127.0.0.1:47819';
    delete process.env.LF_BILLING;
    delete process.env.LF_QUOTAS;
    const outcomes = await tick(scratch.systemDb, new Date('2026-12-20T06:00:00.000Z'));
    const queued = outcomes.find(outcome => outcome.workspaceId === initialized.workspace.id && outcome.outcome === 'queued');
    assert.ok(queued, JSON.stringify(outcomes));
    assert.ok(queued.runId);
    const run = (await sql<{ origin: string; day: string; status: string }>`select origin, day, status from pipeline_run
      where id = ${queued.runId}`.execute(scratch.systemDb)).rows[0]!;
    assert.deepEqual(run, { origin: 'schedule', day: '2026-12-19', status: 'queued' });
    assert.equal((await billingRunCheck(scratch.systemDb, initialized.workspace.id)).blocked, false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await teardownTestDb(scratch);
  }
});

test('the previous-day link comes from the stored editions, including the 7th day and older days', async () => {
  const periods = ['2026-12-15', '2026-12-14', '2026-12-13', '2026-12-12', '2026-12-11', '2026-12-10'];
  try {
    for (const period of periods) await storeDemoEdition(t.systemDb, demo.workspace.id, period);
    resetDemoPageCache();
    const day7 = await (await app.request('/demo/2026-12-12')).text();
    dom(day7, document => {
      const days = [...document.querySelectorAll('.demo-days a')].map(a => a.getAttribute('href'));
      assert.deepEqual(days, ['/demo/2026-12-18', '/demo/2026-12-17', '/demo/2026-12-16', '/demo/2026-12-15', '/demo/2026-12-14', '/demo/2026-12-13', '/demo/2026-12-12']);
      assert.equal(document.querySelector('.dateline__prev a')!.getAttribute('href'), '/demo/2026-12-11', 'the 7th day links to the day before it');
    });
    const older = await (await app.request('/demo/2026-12-11')).text();
    dom(older, document => {
      assert.equal(document.querySelector('.dateline__prev a')!.getAttribute('href'), '/demo/2026-12-10', 'a day older than the strip still links to its previous day');
    });
    const oldest = await (await app.request('/demo/2026-12-10')).text();
    dom(oldest, document => {
      assert.equal(document.querySelector('.dateline__prev a'), null, 'the oldest stored day has no previous-day link');
    });
  } finally {
    await sql`delete from edition where workspace_id = ${demo.workspace.id} and period = any(${periods}::text[])`.execute(t.systemDb);
    resetDemoPageCache();
  }
});
