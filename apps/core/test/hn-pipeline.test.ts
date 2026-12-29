import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, makeToken, type TestDb } from './helpers.ts';
import { fetchHnFrontPage } from '../../../bridges/hn/src/front-page.ts';
import { requestRun, claimHn, type Run } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers, hnListingDays, hnDayFinal, HN_SETTLE_MS } from '../src/pipeline/steps.ts';
import { setSetting } from '../src/edition/settings.ts';
import { withSystem } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { fakeModels, enrichFor, waitFor } from './run-fixtures.ts';
import { fakeHn, type FakeHnOptions } from './hn-fixtures.ts';
import { configureFetchPolicyDb, saveFetchPolicy } from '../src/instance/fetch-policy.ts';

let t: TestDb;
let hn: Awaited<ReturnType<typeof fakeHn>>;
before(async () => { t = await setupTestDb(); hn = await fakeHn(); });
after(async () => { if (hn) await hn.close(); if (t) await teardownTestDb(t); });

const run = async (id: string) => waitFor(
  async () => (await sql<{status: string}>`select status from pipeline_run where id=${id}`.execute(t.systemDb)).rows[0]!.status,
  status => !['queued', 'running', 'cancelling'].includes(status));
const step = async (id: string, name: string) => (await sql<{status: string; message: string; counts: Record<string, number>}>`
  select status,message,counts from pipeline_step where run_id=${id} and name=${name}`.execute(t.systemDb)).rows[0]!;
async function subscribeHn(workspace: string) {
  await withSystem(t.systemDb, async db => {
    const source = (await sql<{id: string}>`insert into source(kind,platform,key,scope) values('hn','hacker-news','hn:front','shared')
      on conflict(key) where scope='shared' do update set updated_at=now() returning id`.execute(db)).rows[0]!;
    await sql`insert into subscription(workspace_id,source_id) values(${workspace},${source.id}) on conflict do nothing`.execute(db);
  });
}

test('fetchHnFrontPage reads the front page, Firebase and Algolia from loopback fakes', async () => {
  const page = await fetchHnFrontPage('2026-02-01', hn.deps);
  assert.equal(page.listing.key, 'hn:front:2026-02-01');
  assert.deepEqual(page.listing.entries, [{sourceId: '41000001', rank: 1}, {sourceId: '41000002', rank: 2}]);
  assert.equal(page.items.length, 4, 'two stories and their comments');
  assert.deepEqual(page.counts, { kept: 2, partial: 0, skipped: 0, transient: 0 });
  assert.ok(hn.requests.includes('/front?day=2026-02-01'));
  assert.ok(hn.requests.includes('/v0/item/41000001.json') && hn.requests.includes('/api/v1/items/41000002'));
});

test('the core does not fetch an opted-out HN origin', {timeout:30000}, async () => {
  const workspace = await createWorkspaceUser(t.systemDb, 'HN opt-out', 'reader');
  await subscribeHn(workspace.workspaceId);
  await saveFetchPolicy(t.systemDb, {infoUrl:'https://info.example.test/',optOut:['127.0.0.1']}, null);
  configureFetchPolicyDb(t.systemDb);
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const before = hn.requests.length;
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn:hn.deps}));
    const request = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, '2026-02-19', ['hn']);
    await run(request.id);
    assert.equal((await step(request.id, 'hn')).status, 'failed');
    assert.match((await step(request.id, 'hn')).message, /opted out/i);
    assert.equal(hn.requests.length, before);
  } finally {
    await jobs?.stop();
    configureFetchPolicyDb(undefined);
    await saveFetchPolicy(t.systemDb, {infoUrl:'https://info.example.test/',optOut:[]}, null);
  }
});

test('the HN redirect path checks the opt-out list before fetching the target', {timeout:30000}, async () => {
  const workspace = await createWorkspaceUser(t.systemDb, 'HN redirect opt-out', 'reader');
  await subscribeHn(workspace.workspaceId);
  let targetFetches = 0, redirectFetches = 0;
  const target = createServer((_req, res) => { targetFetches++; res.setHeader('content-type', 'text/html'); res.end('<table class="itemlist"></table>'); });
  await new Promise<void>(resolve => target.listen(0, '127.0.0.2', resolve));
  const targetOrigin = `http://127.0.0.2:${(target.address() as {port:number}).port}`;
  const redirector = createServer((req, res) => { redirectFetches++; res.writeHead(302, {location: `${targetOrigin}${req.url}`}); res.end(); });
  await new Promise<void>(resolve => redirector.listen(0, '127.0.0.1', resolve));
  const redirectOrigin = `http://127.0.0.1:${(redirector.address() as {port:number}).port}`;
  await saveFetchPolicy(t.systemDb, {infoUrl:'https://info.example.test/',optOut:['127.0.0.2']}, null);
  configureFetchPolicyDb(t.systemDb);
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {
      hn: {frontOrigin: redirectOrigin, firebaseOrigin: redirectOrigin, algoliaOrigin: redirectOrigin},
    }));
    const request = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, '2026-02-20', ['hn']);
    await run(request.id);
    assert.equal((await step(request.id, 'hn')).status, 'failed');
    assert.match((await step(request.id, 'hn')).message, /opted out/i);
    assert.ok(redirectFetches >= 1);
    assert.equal(targetFetches, 0);
  } finally {
    await jobs?.stop();
    configureFetchPolicyDb(undefined);
    await saveFetchPolicy(t.systemDb, {infoUrl:'https://info.example.test/',optOut:[]}, null);
    await Promise.all([
      new Promise<void>(resolve => { redirector.closeAllConnections(); redirector.close(() => resolve()); }),
      new Promise<void>(resolve => { target.closeAllConnections(); target.close(() => resolve()); }),
    ]);
  }
});

test('HN listing days: an edition day in a non-UTC zone reads the same-named UTC front page', () => {
  // Convention: the edition for day D reads hn:front:D whatever edition.timezone is (see edition/build.ts).
  assert.deepEqual(hnListingDays('2026-03-01'), ['2026-03-01']);
  assert.throws(() => hnListingDays('2026-02-30'));
});

test('an HN day is final only once UTC day D has ended plus the settling margin', () => {
  assert.equal(HN_SETTLE_MS, 2 * 60 * 60 * 1000);
  assert.equal(hnDayFinal('2026-03-01', new Date('2026-03-01T23:59:59Z')), false);
  assert.equal(hnDayFinal('2026-03-01', new Date('2026-03-02T01:59:59Z')), false);
  assert.equal(hnDayFinal('2026-03-01', new Date('2026-03-02T02:00:00Z')), true);
});

test('the global HN claim lets exactly one run fetch a day, and a complete day stays claimed out', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Claim A', 'a'), b = await createWorkspaceUser(t.systemDb, 'Claim B', 'b');
  const c = await createWorkspaceUser(t.systemDb, 'Claim C', 'c');
  const runs = await Promise.all([a, b, c].map(w => requestRun(t.systemDb, w.workspaceId, w.userId, '2026-02-02', ['hn'])));
  const claims = await Promise.all(runs.map(r => claimHn(t.systemDb, '2026-02-02', r)));
  assert.equal(claims.filter(Boolean).length, 1);
  const winner = runs[claims.indexOf(true)]!;
  await sql`update hn_fetch_claim set run_id=null,completed_at=now() where day='2026-02-02' and run_id=${winner.id}`.execute(t.systemDb);
  const loser = runs.find(r => r !== winner)!;
  assert.equal(await claimHn(t.systemDb, '2026-02-02', loser), false, 'complete');
  assert.equal(await claimHn(t.systemDb, '2026-02-02', {...loser, refresh_hn: true} as Run), true, 'refresh asked for');
});

test('the HN step ingests without a service token, skips a complete day, refreshes on request and refetches an unfinished day (injected clock)', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'HN step A', 'a'), b = await createWorkspaceUser(t.systemDb, 'HN step B', 'b');
  const none = await createWorkspaceUser(t.systemDb, 'HN step none', 'n');
  await subscribeHn(a.workspaceId); await subscribeHn(b.workspaceId);
  const tokensBefore = (await sql`select id from api_token`.execute(t.systemDb)).rows.length;
  let clock: Date | undefined;
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: hn.deps, now: () => clock ?? new Date()}));
  try {
    const day = '2026-02-03';
    const first = await requestRun(t.systemDb, a.workspaceId, a.userId, day, ['hn']);
    assert.equal(await run(first.id), 'done');
    const fetched = await step(first.id, 'hn');
    assert.equal(fetched.status, 'done');
    assert.deepEqual(fetched.counts, {fetched: 4, new: 4, stories: 2, partial: 0, skipped: 0, transient: 0});
    assert.equal((await sql`select le.rank from listing l join listing_entry le on le.listing_id=l.id where l.key=${`hn:front:${day}`}`.execute(t.systemDb)).rows.length, 2);
    assert.equal((await sql`select id from api_token`.execute(t.systemDb)).rows.length, tokensBefore, 'no service token');
    const claim = (await sql<{run_id: string | null; completed_at: Date | null}>`select run_id,completed_at from hn_fetch_claim where day=${day}`.execute(t.systemDb)).rows[0]!;
    assert.equal(claim.run_id, null); assert.ok(claim.completed_at);

    const fronts = hn.fronts().length;
    const second = await requestRun(t.systemDb, b.workspaceId, b.userId, day, ['hn']);
    assert.equal(await run(second.id), 'done');
    assert.equal((await step(second.id, 'hn')).status, 'skipped');
    assert.match((await step(second.id, 'hn')).message, /already complete/);
    assert.equal(hn.fronts().length, fronts, 'a complete day is not fetched again');

    const refresh = await requestRun(t.systemDb, b.workspaceId, b.userId, day, ['hn'], true);
    assert.equal(await run(refresh.id), 'done');
    assert.equal((await step(refresh.id, 'hn')).status, 'done');
    assert.equal((await step(refresh.id, 'hn')).counts.new, 0, 'already stored');
    assert.equal(hn.fronts().length, fronts + 1);

    // A reader east of UTC presses early: UTC day D has ended, but not D plus the margin.
    const open = '2026-02-07';
    clock = new Date('2026-02-08T01:00:00Z');
    const partial = await requestRun(t.systemDb, a.workspaceId, a.userId, open, ['hn']);
    assert.equal(await run(partial.id), 'done');
    assert.equal((await step(partial.id, 'hn')).message, "Hacker News for 2026-02-07 isn't final yet; it will update on a later run.");
    assert.equal((await step(partial.id, 'hn')).counts.fetched, 4, 'what was fetched is stored');
    assert.equal((await sql`select le.rank from listing l join listing_entry le on le.listing_id=l.id where l.key=${`hn:front:${open}`}`.execute(t.systemDb)).rows.length, 2);
    assert.equal((await sql<{completed_at: Date | null}>`select completed_at from hn_fetch_claim where day=${open}`.execute(t.systemDb)).rows[0]!.completed_at, null);
    const beforeAgain = hn.fronts().length;
    clock = new Date('2026-02-08T03:00:00Z');
    const again = await requestRun(t.systemDb, b.workspaceId, b.userId, open, ['hn']);
    assert.equal(await run(again.id), 'done');
    assert.equal((await step(again.id, 'hn')).status, 'done', 'an unfinished day is fetched again');
    assert.equal((await step(again.id, 'hn')).message, 'Hacker News fetched.');
    assert.equal(hn.fronts().length, beforeAgain + 1);
    assert.ok((await sql<{completed_at: Date | null}>`select completed_at from hn_fetch_claim where day=${open}`.execute(t.systemDb)).rows[0]!.completed_at, 'final now');
    const third = await requestRun(t.systemDb, a.workspaceId, a.userId, open, ['hn']);
    assert.equal(await run(third.id), 'done');
    assert.equal((await step(third.id, 'hn')).status, 'skipped');
    clock = undefined;

    const unsubscribed = await requestRun(t.systemDb, none.workspaceId, none.userId, day, ['hn']);
    assert.equal(await run(unsubscribed.id), 'done');
    assert.match((await step(unsubscribed.id, 'hn')).message, /Subscribe to Hacker News/);
  } finally { await jobs.stop(); }
});

test('the HN step keeps a story with one API down and records the partial count', {timeout:30000}, async () => {
  const fake = await fakeHn({stories: [52000001], firebase: { 52000001: 'fail' }});
  const workspace = await createWorkspaceUser(t.systemDb, 'HN partial', 'p');
  await subscribeHn(workspace.workspaceId);
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps}));
  try {
    const r = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, '2026-03-01', ['hn']);
    assert.equal(await run(r.id), 'done');
    const result = await step(r.id, 'hn');
    assert.equal(result.status, 'done');
    assert.deepEqual(result.counts, {fetched: 2, new: 2, stories: 1, partial: 1, skipped: 0, transient: 0});
    assert.equal(result.message, 'Hacker News fetched.');
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('the HN step skips a deleted story, counts it and still finishes', {timeout:30000}, async () => {
  const fake = await fakeHn({
    stories: [53000001, 53000002, 53000003],
    firebase: { 53000001: 'null' },
  });
  const workspace = await createWorkspaceUser(t.systemDb, 'HN skipped', 's');
  await subscribeHn(workspace.workspaceId);
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps}));
  try {
    const r = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, '2026-03-02', ['hn']);
    assert.equal(await run(r.id), 'done');
    const result = await step(r.id, 'hn');
    assert.equal(result.status, 'done');
    assert.deepEqual(result.counts, {fetched: 4, new: 4, stories: 2, partial: 0, skipped: 1, transient: 0});
    assert.equal(result.message, "2 Hacker News stories, 1 skipped because Hacker News didn't return it.");
    const claim = (await sql<{completed_at: Date | null; refill_attempts: number}>`
      select completed_at, refill_attempts from hn_fetch_claim where day='2026-03-02'`.execute(t.systemDb)).rows[0]!;
    assert.ok(claim.completed_at, 'a permanent skip does not keep the day open');
    assert.equal(claim.refill_attempts, 0);
    const entries = (await sql<{source_id: string; rank: number}>`
      select i.source_item_id as source_id, le.rank from listing l
      join listing_entry le on le.listing_id = l.id join item i on i.id = le.item_id
      where l.key = 'hn:front:2026-03-02' order by le.rank`.execute(t.systemDb)).rows;
    assert.deepEqual(entries, [{source_id: '53000002', rank: 2}, {source_id: '53000003', rank: 3}]);
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('the HN step fails with a specific code and message when every story is skipped', {timeout:30000}, async () => {
  const fake = await fakeHn({
    stories: [54000001, 54000002],
    firebase: { 54000001: 'fail', 54000002: 'fail' },
    algolia: { 54000001: 'fail', 54000002: 'fail' },
  });
  const workspace = await createWorkspaceUser(t.systemDb, 'HN all fail', 'f');
  await subscribeHn(workspace.workspaceId);
  await sql`delete from error_event`.execute(t.systemDb);
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps}));
  try {
    const r = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, '2026-03-03', ['hn']);
    await run(r.id);
    const result = await step(r.id, 'hn');
    assert.equal(result.status, 'failed');
    assert.equal(result.message, "Hacker News couldn't be reached. The edition was built without it.");
    assert.doesNotMatch(result.message, /settings/i);
    assert.deepEqual(result.counts, {fetched: 0, new: 0, stories: 0, partial: 0, skipped: 2, transient: 2});
    const errors = (await sql<{code: string}>`select code from error_event where place = 'task:pipeline_hn'`.execute(t.systemDb)).rows;
    assert.deepEqual(errors.map(row => row.code), ['hn-fetch-failed']);
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('the HN step fails with its specific code and message when the front page cannot be fetched', {timeout:30000}, async () => {
  const fake = await fakeHn({frontReply: '404'});
  const workspace = await createWorkspaceUser(t.systemDb, 'HN front fail', 'ff');
  await subscribeHn(workspace.workspaceId);
  await sql`delete from error_event`.execute(t.systemDb);
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps}));
  try {
    const r = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, '2026-03-04', ['hn']);
    await run(r.id);
    const result = await step(r.id, 'hn');
    assert.equal(result.status, 'failed');
    assert.equal(result.message, "Hacker News couldn't be reached. The edition was built without it.");
    assert.doesNotMatch(result.message, /settings/i);
    const errors = (await sql<{code: string}>`select code from error_event where place = 'task:pipeline_hn'`.execute(t.systemDb)).rows;
    assert.deepEqual(errors.map(row => row.code), ['hn-fetch-failed']);
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('a whole run in a UTC+14 workspace fetches HN, enriches with fake models and builds an edition from that HN day', async () => {
  const models = await fakeModels();
  const a = await createWorkspaceUser(t.systemDb, 'HN edition', 'a');
  await subscribeHn(a.workspaceId);
  await withSystem(t.systemDb, db => setSetting(db, a.workspaceId, 'edition.timezone', 'Pacific/Kiritimati'));
  const article = `<html><head><title>Story</title></head><body><article>${'<p>Synthetic article text that is long enough to summarise. </p>'.repeat(80)}</article></body></html>`;
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: hn.deps, enrich: enrichFor(models.url),
    network: {resolveFn: async () => [{address: '93.184.216.34', family: 4}], fetchFn: async () => new Response(article, {headers: {'content-type': 'text/html'}})}}));
  try {
    const r = await requestRun(t.systemDb, a.workspaceId, a.userId, '2026-02-04', ['hn', 'feeds', 'social', 'newsletters', 'enrich', 'build']);
    assert.equal(await run(r.id), 'done');
    assert.ok(hn.requests.includes('/front?day=2026-02-04'));
    const enrich = await step(r.id, 'enrich');
    assert.equal(enrich.status, 'done', enrich.message);
    assert.equal(enrich.counts.total, 2); assert.equal(enrich.counts.enriched, 2);
    assert.equal((await step(r.id, 'build')).status, 'done');
    const edition = (await sql<{period: string; trace: {stories: Array<{title: string}>}}>`select period,trace from edition where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows[0]!;
    assert.equal(edition.period, '2026-02-04');
    assert.ok(edition.trace.stories.some(s => s.title === 'Synthetic HN story 41000001'));
    assert.ok(models.requests.some(u => u.endsWith('/models')), 'models checked first');
  } finally { await jobs.stop(); await models.close(); }
});

test('the HN step retries a transiently skipped story on a later run and settles the day once it answers', {timeout:30000}, async () => {
  const options: FakeHnOptions = { stories: [56000001, 56000002],
    firebase: { 56000001: 'fail' }, algolia: { 56000001: 'fail' } };
  const fake = await fakeHn(options);
  const workspace = await createWorkspaceUser(t.systemDb, 'HN refill', 'r');
  await subscribeHn(workspace.workspaceId);
  const day = '2026-03-05';
  let clock = new Date('2026-03-06T03:00:00Z');
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps, now: () => clock}));
  try {
    const first = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, day, ['hn']);
    assert.equal(await run(first.id), 'done');
    const result = await step(first.id, 'hn');
    assert.equal(result.status, 'done');
    assert.deepEqual(result.counts, {fetched: 2, new: 2, stories: 1, partial: 0, skipped: 1, transient: 1});
    assert.equal(result.message, "1 Hacker News story, 1 skipped because Hacker News didn't return it. 1 Hacker News story couldn't be fetched; a later run will try again.");
    const open = (await sql<{completed_at: Date | null; refill_attempts: number}>`
      select completed_at, refill_attempts from hn_fetch_claim where day=${day}`.execute(t.systemDb)).rows[0]!;
    assert.equal(open.completed_at, null, 'transient skips leave the day open');
    assert.equal(open.refill_attempts, 1);
    const partialEntries = (await sql<{source_id: string; rank: number}>`
      select i.source_item_id as source_id, le.rank from listing l
      join listing_entry le on le.listing_id = l.id join item i on i.id = le.item_id
      where l.key = ${`hn:front:${day}`} order by le.rank`.execute(t.systemDb)).rows;
    assert.deepEqual(partialEntries, [{source_id: '56000002', rank: 2}]);

    delete options.firebase![56000001];
    delete options.algolia![56000001];
    clock = new Date('2026-03-06T03:05:00Z');
    const second = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, day, ['hn']);
    assert.equal(await run(second.id), 'done');
    const filled = await step(second.id, 'hn');
    assert.equal(filled.status, 'done');
    assert.deepEqual(filled.counts, {fetched: 4, new: 2, stories: 2, partial: 0, skipped: 0, transient: 0});
    assert.equal(filled.message, 'Hacker News fetched.');
    const settled = (await sql<{completed_at: Date | null}>`
      select completed_at from hn_fetch_claim where day=${day}`.execute(t.systemDb)).rows[0]!;
    assert.ok(settled.completed_at, 'the day settles once the story answers');
    const entries = (await sql<{source_id: string; rank: number}>`
      select i.source_item_id as source_id, le.rank from listing l
      join listing_entry le on le.listing_id = l.id join item i on i.id = le.item_id
      where l.key = ${`hn:front:${day}`} order by le.rank`.execute(t.systemDb)).rows;
    assert.deepEqual(entries, [{source_id: '56000001', rank: 1}, {source_id: '56000002', rank: 2}]);
    assert.equal((await sql<{n: number}>`select count(*)::int as n from item
      where source_item_id in ('56000001','56000002','56000101','56000102')`
      .execute(t.systemDb)).rows[0]!.n, 4, 'existing stories are updated, not duplicated');
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('a later run for the next day retries an open HN day', {timeout:30000}, async () => {
  const options: FakeHnOptions = { stories: [58000001, 58000002],
    firebase: { 58000001: 'fail' }, algolia: { 58000001: 'fail' } };
  const fake = await fakeHn(options);
  const workspace = await createWorkspaceUser(t.systemDb, 'HN next day', 'n');
  await subscribeHn(workspace.workspaceId);
  const day = '2026-03-07', next = '2026-03-08';
  let clock = new Date('2026-03-08T03:00:00Z');
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps, now: () => clock}));
  try {
    const first = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, day, ['hn']);
    assert.equal(await run(first.id), 'done');
    assert.equal((await sql<{completed_at: Date | null}>`
      select completed_at from hn_fetch_claim where day=${day}`.execute(t.systemDb)).rows[0]!.completed_at, null);
    delete options.firebase![58000001];
    delete options.algolia![58000001];
    clock = new Date('2026-03-09T03:00:00Z');
    const later = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, next, ['hn']);
    assert.equal(await run(later.id), 'done');
    const fronts = fake.fronts();
    assert.equal(fronts.filter(f => f === `/front?day=${day}`).length, 2, 'the open day is fetched again');
    assert.ok(fronts.includes(`/front?day=${next}`));
    const claims = (await sql<{day: string; completed_at: Date | null}>`
      select day, completed_at from hn_fetch_claim where day in (${day}, ${next}) order by day`.execute(t.systemDb)).rows;
    assert.equal(claims.length, 2);
    assert.ok(claims.every(row => row.completed_at), 'both days settle');
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('a failing retry of an older open HN day does not fail the run\'s own day', {timeout:30000}, async () => {
  const options: FakeHnOptions = { stories: [60000001, 60000002],
    firebase: { 60000001: 'fail' }, algolia: { 60000001: 'fail' } };
  const fake = await fakeHn(options);
  const workspace = await createWorkspaceUser(t.systemDb, 'HN sweep failure', 's');
  await subscribeHn(workspace.workspaceId);
  const day = '2026-03-10', next = '2026-03-11';
  let clock = new Date('2026-03-11T03:00:00Z');
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps, now: () => clock}));
  try {
    const first = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, day, ['hn']);
    assert.equal(await run(first.id), 'done');
    options.frontByDay = { [day]: 'fail' };
    options.firebase = {}; options.algolia = {};
    clock = new Date('2026-03-12T03:00:00Z');
    const later = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, next, ['hn']);
    assert.equal(await run(later.id), 'done');
    const result = await step(later.id, 'hn');
    assert.equal(result.status, 'done', 'the older day failing does not fail the step');
    assert.deepEqual(result.counts, {fetched: 4, new: 2, stories: 2, partial: 0, skipped: 0, transient: 0},
      'the failed older day adds nothing to the counts');
    const claims = (await sql<{day: string; completed_at: Date | null}>`
      select day, completed_at from hn_fetch_claim where day in (${day}, ${next}) order by day`.execute(t.systemDb)).rows;
    assert.equal(claims[0]!.completed_at, null, 'the older day stays open for another try');
    assert.ok(claims[1]!.completed_at, "the run's own day settles");
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('a run settles an open HN day past the retry window without fetching it', {timeout:30000}, async () => {
  const fake = await fakeHn({ stories: [61000001] });
  const workspace = await createWorkspaceUser(t.systemDb, 'HN stale open day', 'o');
  await subscribeHn(workspace.workspaceId);
  const stale = '2026-03-12', recent = '2026-03-18', day = '2026-03-19';
  await sql`insert into hn_fetch_claim(day, refill_attempts) values (${stale}, 1), (${recent}, 1)`.execute(t.systemDb);
  const clock = new Date('2026-03-20T03:00:00Z');
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps, now: () => clock}));
  try {
    const r = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, day, ['hn']);
    assert.equal(await run(r.id), 'done');
    const fronts = fake.fronts();
    assert.ok(!fronts.includes(`/front?day=${stale}`), 'a day past the window is not fetched');
    assert.ok(fronts.includes(`/front?day=${recent}`) && fronts.includes(`/front?day=${day}`));
    const claims = (await sql<{day: string; completed_at: Date | null}>`
      select day, completed_at from hn_fetch_claim where day in (${stale}, ${recent}, ${day}) order by day`.execute(t.systemDb)).rows;
    assert.ok(claims.every(row => row.completed_at), 'the old day is settled and the others fetched clean');
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('refreshing an already complete HN day with a transient skip leaves it complete and promises no retry', {timeout:30000}, async () => {
  const fake = await fakeHn({ stories: [62000001, 62000002],
    firebase: { 62000001: 'fail' }, algolia: { 62000001: 'fail' } });
  const workspace = await createWorkspaceUser(t.systemDb, 'HN refresh complete', 'c');
  await subscribeHn(workspace.workspaceId);
  const day = '2026-03-14';
  await sql`insert into hn_fetch_claim(day, completed_at) values (${day}, now())`.execute(t.systemDb);
  const clock = new Date('2026-03-15T03:00:00Z');
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps, now: () => clock}));
  try {
    const r = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, day, ['hn'], true);
    assert.equal(await run(r.id), 'done');
    const result = await step(r.id, 'hn');
    assert.equal(result.message, "1 Hacker News story, 1 skipped because Hacker News didn't return it.");
    const claim = (await sql<{completed_at: Date | null; refill_attempts: number}>`
      select completed_at, refill_attempts from hn_fetch_claim where day=${day}`.execute(t.systemDb)).rows[0]!;
    assert.ok(claim.completed_at, 'the complete day stays complete');
    assert.equal(claim.refill_attempts, 0, 'no attempt is counted for a day that is not open');
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('a day with transient skips settles after three final attempts', {timeout:60000}, async () => {
  const fake = await fakeHn({ stories: [57000001, 57000002],
    firebase: { 57000001: 'fail' }, algolia: { 57000001: 'fail' } });
  const workspace = await createWorkspaceUser(t.systemDb, 'HN retry bound', 'b');
  await subscribeHn(workspace.workspaceId);
  const day = '2026-03-06';
  const clock = new Date('2026-03-07T03:00:00Z');
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps, now: () => clock}));
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, day, ['hn']);
      assert.equal(await run(r.id), 'done');
      const result = await step(r.id, 'hn');
      assert.deepEqual(result.counts, {fetched: 2, new: attempt === 1 ? 2 : 0, stories: 1, partial: 0, skipped: 1, transient: 1});
      const claim = (await sql<{completed_at: Date | null; refill_attempts: number}>`
        select completed_at, refill_attempts from hn_fetch_claim where day=${day}`.execute(t.systemDb)).rows[0]!;
      assert.equal(claim.refill_attempts, attempt);
      if (attempt < 3) {
        assert.equal(claim.completed_at, null);
        assert.match(result.message, /1 Hacker News story couldn't be fetched; a later run will try again\.$/);
      } else {
        assert.ok(claim.completed_at, 'the third final attempt settles the day');
        assert.equal(result.message, "1 Hacker News story, 1 skipped because Hacker News didn't return it.");
      }
    }
    const frontsBefore = fake.fronts().length;
    const after = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, day, ['hn']);
    assert.equal(await run(after.id), 'done');
    assert.equal((await step(after.id, 'hn')).status, 'skipped');
    assert.equal(fake.fronts().length, frontsBefore, 'a settled day is not fetched again');
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('a day with transient skips older than three days settles on its next fetch', {timeout:30000}, async () => {
  const fake = await fakeHn({ stories: [59000001, 59000002],
    firebase: { 59000001: 'fail' }, algolia: { 59000001: 'fail' } });
  const workspace = await createWorkspaceUser(t.systemDb, 'HN retry age', 'a');
  await subscribeHn(workspace.workspaceId);
  const day = '2026-03-09';
  const clock = new Date('2026-03-13T00:00:01Z');
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {hn: fake.deps, now: () => clock}));
  try {
    const r = await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, day, ['hn']);
    assert.equal(await run(r.id), 'done');
    const result = await step(r.id, 'hn');
    assert.equal(result.message, "1 Hacker News story, 1 skipped because Hacker News didn't return it.");
    const claim = (await sql<{completed_at: Date | null; refill_attempts: number}>`
      select completed_at, refill_attempts from hn_fetch_claim where day=${day}`.execute(t.systemDb)).rows[0]!;
    assert.ok(claim.completed_at, 'an old day settles despite transient skips');
    assert.equal(claim.refill_attempts, 1);
  } finally {
    await jobs.stop();
    await fake.close();
  }
});

test('the HN bridge CLI still works through the same function, dry and delivering to a core', async () => {
  const cli = fileURLToPath(new URL('../../../bridges/hn/src/index.ts', import.meta.url));
  const env = {...process.env, HN_FRONT_ORIGIN: hn.origin, HN_FIREBASE_ORIGIN: hn.origin, HN_ALGOLIA_ORIGIN: hn.origin};
  const dry = await promisify(execFile)(process.execPath, [cli, 'run', '--dry-run', '--day', '2026-02-05'], {env});
  assert.match(dry.stdout, /dry run for 2026-02-05: 4 items, listing hn:front:2026-02-05 \(2 entries\)/);
  const a = await createWorkspaceUser(t.systemDb, 'HN CLI', 'a');
  await subscribeHn(a.workspaceId);
  const {token} = await makeToken(t.systemDb, {workspaceSlug: a.slug, userHandle: a.handle, name: 'hn-cli', scopes: ['ingest'], sourceKey: 'hn:front'});
  const app = createApp({config: {...readConfig(), db: t.config}, appDb: t.appDb, systemDb: t.systemDb});
  const server = serve({fetch: app.fetch, hostname: '127.0.0.1', port: 0});
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const port = (server.address() as {port: number}).port;
    await promisify(execFile)(process.execPath, [cli, 'run', '--day', '2026-02-06'], {env: {...env, HN_SERVICE_TOKEN: token, HN_CORE_URL: `http://127.0.0.1:${port}`}});
    assert.equal((await sql`select le.rank from listing l join listing_entry le on le.listing_id=l.id where l.key='hn:front:2026-02-06'`.execute(t.systemDb)).rows.length, 2);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
