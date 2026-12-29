import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { readConfig } from '../src/config.ts';
import { ingestShared, ingestSource } from '../src/ingest.ts';
import { enrichFor, signedIn, waitFor } from './run-fixtures.ts';
import { loadPrefetchState, savePrefetchSettings, savePrefetchState } from '../src/prefetch/settings.ts';
import { runSharedPrefetchJob, sharedWaitingCount, syncPrefetchSchedule, watchPrefetchSchedule } from '../src/prefetch/runner.ts';
import { acquireModelSlot, ageBackgroundRequestWindows, configureBackgroundModelLimits, configureModelConcurrency, resetBackgroundModelState, backgroundRequestRate } from '../src/models/concurrency.ts';
import { configureJobConcurrency } from '../src/enrich/claim.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { saveFeatures } from '../src/instance/features.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const recent = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
const closeServer = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

async function fakeWeb(options: { feedXml?: string; articleHtml?: string; fail?: boolean; feedDelayMs?: number } = {}) {
  let feedCalls = 0, articleCalls = 0, allCalls = 0;
  const server = createServer(async (req, res) => {
    allCalls++;
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end(''); return; }
    if (path === '/feed.xml') {
      feedCalls++;
      if (options.feedDelayMs) await delay(options.feedDelayMs);
      if (options.fail) { res.statusCode = 500; res.end('nope'); return; }
      res.setHeader('content-type', 'application/rss+xml');
      res.end(options.feedXml ?? '<rss version="2.0"><channel><title>Fixture</title></channel></rss>');
      return;
    }
    articleCalls++;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(options.articleHtml ?? '<html><head><title>Fixture article</title></head><body><article><p>Fixture text.</p></article></body></html>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const network = {
    resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchFn: async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === 'feed.example.test' || url.hostname === 'article.example.test') {
        return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
      }
      throw new Error('fixture refuses non-fake network access');
    },
  };
  return {
    network, port,
    get feedCalls() { return feedCalls; },
    get articleCalls() { return articleCalls; },
    get allCalls() { return allCalls; },
    close: () => closeServer(server),
  };
}

async function fakeModels(options: {
  hold?: (info: { kind: 'chat' | 'embedding'; text: string; system: string; inputIndex: number }) => Promise<void> | void;
} = {}) {
  const calls = { chat: 0, embedding: 0 };
  const chatTexts: string[] = [];
  const chatSystems: string[] = [];
  const embeddingInputs: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) { res.end('{"data":[]}'); return; }
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      calls.chat++;
      const messages = (body.messages ?? []) as Array<{ role?: string; content?: string }>;
      const system = messages.filter(m => m.role === 'system').map(m => m.content ?? '').join('\n');
      const text = messages.map(m => m.content ?? '').join('\n');
      chatTexts.push(text);
      chatSystems.push(system);
      await options.hold?.({ kind: 'chat', text, system, inputIndex: calls.chat - 1 });
      const content = system.includes('You summarise a Hacker News discussion')
        ? JSON.stringify({ narrative: 'A synthetic discussion summary.', themes: ['Fixture theme'], pushback: '', corrections: '', quotes: [] })
        : JSON.stringify({ summary: 'A synthetic summary.', key_points: ['Point one.'], one_line: 'Synthetic gist.' });
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 20, completion_tokens: 10 } }));
      return;
    }
    if (req.url?.endsWith('/embeddings')) {
      calls.embedding++;
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      embeddingInputs.push(...inputs);
      await options.hold?.({ kind: 'embedding', text: inputs.join('\n'), system: '', inputIndex: calls.embedding - 1 });
      res.end(JSON.stringify({
        data: inputs.map((_text, index) => ({ index, embedding: [1, 0, 0] })),
        usage: { prompt_tokens: inputs.length * 5 },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  return { url, calls, chatTexts, chatSystems, embeddingInputs, close: () => closeServer(server) };
}

async function addSharedFeed(db: TestDb['systemDb'], key: string, url = 'https://feed.example.test/feed.xml', workspaceId?: string) {
  const source = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, config)
    values ('rss', 'rss', ${key}, 'shared', ${JSON.stringify({ url, title: 'Fixture feed', consecutiveErrors: 0 })}::jsonb)
    returning id`.execute(db)).rows[0]!;
  if (workspaceId) await sql`insert into subscription(workspace_id, source_id) values (${workspaceId}, ${source.id})`.execute(db);
  return source.id;
}

const articleText = (marker: string) => `${marker} ${'A synthetic article paragraph about a small public library project with invented figures and quotes from invented people. '.repeat(35)}`;

test('background job enriches a new shared item once, records no workspace usage, and a later run reuses it', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Shared reuse', 'reader');
    const publishedAt = new Date(Date.now() - 3_600_000);
    const day = publishedAt.toISOString().slice(0, 10);
    const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>Fixture</title>
      <item><guid>shared-new-1</guid><title>Shared item one</title>
      <link>https://article.example.test/article/one</link><pubDate>${publishedAt.toUTCString()}</pubDate>
      <description>SHARED-NEW-ONE brief.</description></item></channel></rss>`;
    web = await fakeWeb({ feedXml: feed, articleHtml: `<html><head><title>Shared item one</title></head><body><article><h1>Shared item one</h1><p>${articleText('SHARED-NEW-ONE')}</p><p>${articleText('SHARED-NEW-ONE')}</p></article></body></html>` });
    models = await fakeModels();
    const sourceId = await addSharedFeed(t.systemDb, 'shared-reuse-feed', undefined, ws.workspaceId);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const enrich = enrichFor(models.url);
    const result = await runSharedPrefetchJob(t.systemDb, enrich, { network: web.network, schedule: false, maxItems: 4 });
    assert.equal(result.ran, true);
    assert.equal(web.feedCalls, 1);
    assert.equal(web.articleCalls, 1);
    assert.equal(models.calls.chat, 1);
    assert.equal(models.calls.embedding, 1);
    const item = (await sql<{ id: string; owner_workspace_id: string | null }>`select id, owner_workspace_id from item where source_id = ${sourceId}`.execute(t.systemDb)).rows[0]!;
    assert.equal(item.owner_workspace_id, null);
    const rows = (await sql<{ kind: string; status: string }>`select kind, status from enrichment where item_id = ${item.id}`.execute(t.systemDb)).rows
      .map(row => `${row.kind}:${row.status}`).sort();
    assert.deepEqual(rows, ['article_summary:done', 'article_text:done', 'embedding:done']);
    const usage = (await sql<{ workspace_id: string | null }>`select workspace_id from llm_usage`.execute(t.systemDb)).rows;
    assert.equal(usage.length, 2);
    assert.ok(usage.every(row => row.workspace_id === null), 'shared background work is never charged to a workspace');
    assert.equal(await sharedWaitingCount(t.systemDb), 0);

    // With the feature off (so no second background job runs), a normal run finds the stored work.
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: false }, ws.userId);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, { ...readConfig(), db: t.config }, { enrich, network: web.network }), true, enrich, { concurrency: 2, network: web.network });
    const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, day, ['enrich']);
    await waitFor(async () => (await sql<{ status: string }>`select status from pipeline_run where id = ${run.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'done', 15_000);
    assert.equal(models.calls.chat, 1, 'the run reused the background summary');
    assert.equal(models.calls.embedding, 1, 'the run reused the background embedding');
    assert.equal(web.articleCalls, 1, 'the run reused the background article text');
  } finally {
    if (jobs) await jobs.stop();
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
    if (models) await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('background job never polls or enriches personal sources', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Personal untouched', 'reader');
    web = await fakeWeb();
    models = await fakeModels();
    const config = { url: 'https://feed.example.test/personal.xml', title: 'Personal', consecutiveErrors: 0 };
    const source = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id, config)
      values ('rss', 'rss', 'personal-prefetch', 'personal', ${ws.workspaceId}, ${JSON.stringify(config)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
    await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${source.id})`.execute(t.systemDb);
    const ingested = await ingestSource(t.systemDb, source.id, [{
      sourcePlatform: 'rss', sourceId: 'personal-item-1', type: 'article', title: 'PERSONAL SECRET TITLE',
      url: 'https://article.example.test/personal-secret', published: recent(2),
      content: articleText('PERSONAL-SECRET-ONE'),
    }]);
    assert.equal(ingested.accepted, 1);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const result = await runSharedPrefetchJob(t.systemDb, enrichFor(models.url), { network: web.network, schedule: false });
    assert.equal(result.ran, true);
    assert.equal(web.allCalls, 0, 'personal feed URL was not fetched');
    assert.equal(models.calls.chat, 0);
    assert.equal(models.calls.embedding, 0);
    const enrichments = (await sql`select id from enrichment`.execute(t.systemDb)).rows;
    assert.equal(enrichments.length, 0);
    const stored = (await sql<{ ui_last_fetch_at: Date | null }>`select ui_last_fetch_at from source where id = ${source.id}`.execute(t.systemDb)).rows[0]!;
    assert.equal(stored.ui_last_fetch_at, null);
    assert.equal(await sharedWaitingCount(t.systemDb), 0);
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    if (models) await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('background job keeps under its chat and embedding requests-per-minute budgets', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Budget workspace', 'reader');
    models = await fakeModels();
    configureModelConcurrency({ chat: 2, embedding: 2 });
    resetBackgroundModelState();
    const sourceId = await addSharedFeed(t.systemDb, 'budget-feed');
    await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [0, 1, 2].map(i => ({
      sourcePlatform: 'rss', sourceId: `budget-${i}`, type: 'article', title: `Budget story ${i}`,
      url: `https://article.example.test/budget-${i}`, published: recent(i + 1),
      content: articleText(`BUDGET-ITEM-${i}`),
    })));
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 50, chatRpm: 2, embeddingRpm: 100 }, null, {});
    const first = await runSharedPrefetchJob(t.systemDb, enrichFor(models.url), { schedule: false, maxItems: 4 });
    assert.equal(first.outcome, 'deferred');
    assert.ok(first.deferredUntil && first.deferredUntil > Date.now(), 'the job was told when budget frees up');
    assert.equal(models.calls.chat, 2, 'only the two budgeted chat requests were sent');
    assert.equal(backgroundRequestRate('chat'), 2);
    assert.equal(await sharedWaitingCount(t.systemDb), 1, 'the remaining item stays waiting');

    // Embedding budget: reuse the two items that already have summaries, drop their vectors, and
    // use two separate one-item batches so each is a new operation with a budget of one a minute.
    await sql`delete from item where source_id = ${sourceId} and source_item_id = 'budget-2'`.execute(t.systemDb);
    await sql`delete from enrichment where kind = 'embedding' and item_id in (select id from item where source_id = ${sourceId})`.execute(t.systemDb);
    resetBackgroundModelState();
    models.calls.chat = 0;
    models.calls.embedding = 0;
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 50, chatRpm: 100, embeddingRpm: 1 }, null, {});
    const embedFirst = await runSharedPrefetchJob(t.systemDb, enrichFor(models.url), { schedule: false, maxItems: 1 });
    assert.equal(embedFirst.outcome, 'done');
    assert.equal(models.calls.chat, 0);
    assert.equal(models.calls.embedding, 1);
    const embedSecond = await runSharedPrefetchJob(t.systemDb, enrichFor(models.url), { schedule: false, maxItems: 1 });
    assert.equal(embedSecond.outcome, 'deferred');
    assert.equal(models.calls.chat, 0);
    assert.equal(models.calls.embedding, 1, 'only one embedding request was sent in the minute');
    assert.equal(backgroundRequestRate('embedding'), 1);
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    configureJobConcurrency(1);
    resetBackgroundModelState();
    if (models) await models.close();
    await teardownTestDb(t);
  }
});

test('a run preempts the background job for a model slot', { timeout: 40_000 }, async () => {
  const t = await setupTestDb();
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  let firstStarted!: () => void;
  const firstStartedPromise = new Promise<void>(resolve => { firstStarted = resolve; });
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Preempt workspace', 'reader');
    models = await fakeModels({
      hold: async info => {
        if (info.kind === 'chat' && info.text.includes('PREEMPT-SHARED-0') && !info.system.includes('discussion')) {
          firstStarted();
          await firstGate;
        }
      },
    });
    configureModelConcurrency({ chat: 1, embedding: 1 });
    resetBackgroundModelState();
    const sharedSource = await addSharedFeed(t.systemDb, 'preempt-shared-feed');
    await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${sharedSource})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sharedSource, [0, 1].map(i => ({
      sourcePlatform: 'rss', sourceId: `preempt-shared-${i}`, type: 'article', title: `Shared preempt ${i}`,
      url: `https://article.example.test/preempt-shared-${i}`, published: recent(29 + i),
      content: articleText(`PREEMPT-SHARED-${i}`),
    })));
    const personalConfig = { url: 'https://personal.example.test/feed.xml', title: 'Personal preempt', consecutiveErrors: 0 };
    const personalSource = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id, config)
      values ('rss', 'rss', 'preempt-personal', 'personal', ${ws.workspaceId}, ${JSON.stringify(personalConfig)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
    await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${personalSource.id})`.execute(t.systemDb);
    const personalPublished = new Date();
    await ingestSource(t.systemDb, personalSource.id, [{
      sourcePlatform: 'rss', sourceId: 'preempt-personal-0', type: 'article', title: 'Personal preempt story',
      url: 'https://article.example.test/preempt-personal-0', published: personalPublished.toISOString(),
      content: articleText('PREEMPT-PERSONAL-0'),
    }]);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 50, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const enrich = enrichFor(models.url);
    const config = { ...readConfig(), db: t.config };
    const network = { resolveFn: async () => [{ address: '93.184.216.34', family: 4 }], fetchFn: async () => { throw new Error('no article fetch expected'); } };
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich, network }), true, enrich, { concurrency: 2, network, prefetchIdleMs: 100 });
    const priority = (await sql<{ priority: number }>`select j.priority from graphile_worker._private_jobs j
      join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'shared_prefetch'`.execute(t.systemDb)).rows[0]?.priority;
    assert.ok(priority !== undefined && priority > 0, 'background job has a lower priority than run steps at 0');
    await firstStartedPromise;
    const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, personalPublished.toISOString().slice(0, 10), ['enrich']);
    await waitFor(async () => (await sql<{ status: string }>`select status from pipeline_step where run_id = ${run.id} and name = 'enrich'`.execute(t.systemDb)).rows[0]?.status,
      status => status === 'running', 10_000);
    await delay(200);
    releaseFirst();
    await waitFor(async () => (await sql<{ status: string }>`select status from pipeline_run where id = ${run.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'done', 20_000);
    const order = models.chatTexts.map(text => text.includes('PREEMPT-PERSONAL-0') ? 'personal'
      : text.includes('PREEMPT-SHARED-1') ? 'shared-1' : text.includes('PREEMPT-SHARED-0') ? 'shared-0' : 'other');
    assert.equal(order[0], 'shared-0');
    assert.equal(order[1], 'personal', `the waiting run used the slot before the next background item: ${JSON.stringify(order)}`);
  } finally {
    releaseFirst();
    if (jobs) await jobs.stop();
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
    resetBackgroundModelState();
    if (models) await models.close();
    await teardownTestDb(t);
  }
});

test('an unsubscribed shared source is neither polled nor enriched', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Unsubscribed shared', 'reader');
    web = await fakeWeb();
    models = await fakeModels();
    const sourceId = await addSharedFeed(t.systemDb, 'unfollowed-feed');
    // An ended subscription no longer counts as following the source.
    await sql`insert into subscription(workspace_id, source_id, ended_at) values (${ws.workspaceId}, ${sourceId}, now())`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'unfollowed-item', type: 'article', title: 'Old shared item',
      url: 'https://article.example.test/unfollowed', published: recent(2), content: articleText('UNFOLLOWED-ITEM'),
    }]);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const result = await runSharedPrefetchJob(t.systemDb, enrichFor(models.url), { network: web.network, schedule: false });
    assert.equal(result.ran, true);
    assert.equal(web.allCalls, 0);
    assert.equal(models.calls.chat, 0);
    assert.equal(models.calls.embedding, 0);
    assert.equal(await sharedWaitingCount(t.systemDb), 0);
    const enrichments = (await sql`select id from enrichment`.execute(t.systemDb)).rows;
    assert.equal(enrichments.length, 0);
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    if (models) await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('with the setting off, nothing runs in the background and no job is queued', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Prefetch off', 'reader');
    web = await fakeWeb();
    models = await fakeModels();
    const sourceId = await addSharedFeed(t.systemDb, 'off-feed', undefined, ws.workspaceId);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'off-item', type: 'article', title: 'Waiting shared item',
      url: 'https://article.example.test/off', published: recent(2), content: articleText('OFF-ITEM'),
    }]);
    const enrich = enrichFor(models.url);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, { ...readConfig(), db: t.config }, { enrich, network: web.network }), true, enrich, { concurrency: 2, network: web.network, prefetchIdleMs: 100 });
    await delay(350);
    assert.equal(web.allCalls, 0);
    assert.equal(models.calls.chat, 0);
    assert.equal(models.calls.embedding, 0);
    assert.equal((await sql`select id from enrichment`.execute(t.systemDb)).rows.length, 0);
    const queued = (await sql<{ n: number }>`select count(*)::int as n from graphile_worker._private_jobs j
      join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'shared_prefetch'`.execute(t.systemDb)).rows[0]!;
    assert.equal(queued.n, 0);
    const direct = await runSharedPrefetchJob(t.systemDb, enrich, { network: web.network, schedule: false });
    assert.equal(direct.ran, false);
    assert.equal(web.allCalls, 0);
    await jobs.stop();
    jobs = undefined;
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await syncPrefetchSchedule(t.systemDb);
    const row = (await sql<{ priority: number }>`select j.priority from graphile_worker._private_jobs j
      join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'shared_prefetch'`.execute(t.systemDb)).rows[0]!;
    assert.equal(row.priority, 10);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: false }, ws.userId);
    await syncPrefetchSchedule(t.systemDb);
    assert.equal((await sql`select j.id from graphile_worker._private_jobs j
      join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'shared_prefetch'`.execute(t.systemDb)).rows.length, 0);
  } finally {
    if (jobs) await jobs.stop();
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
    if (models) await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('Hacker News items wait for the day to settle before discussion summaries and enrichment', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'HN settle prefetch', 'reader');
    models = await fakeModels();
    const hnSource = (await sql<{ id: string }>`insert into source(kind, platform, key, scope)
      values ('hn', 'hacker-news', 'hn:front', 'shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${hnSource})`.execute(t.systemDb);
    const publishedAt = new Date(Date.now() - 2 * 3_600_000);
    const day = publishedAt.toISOString().slice(0, 10);
    const ingested = await ingestShared({
      systemDb: t.systemDb, sourceId: hnSource, sourcePlatform: 'hacker-news',
      items: [
        { sourcePlatform: 'hacker-news', sourceId: 'hn-settle-story', type: 'note', title: 'HN settle story',
          url: 'https://news.ycombinator.com/item?id=hn-settle-story',
          content: `HN-SETTLE-STORY ${'A synthetic text post with enough words and context about a small public library change. '.repeat(12)}`,
          published: publishedAt.toISOString(), engagement: { points: 10, comments: 1, asOf: publishedAt.toISOString() } },
        { sourcePlatform: 'hacker-news', sourceId: 'hn-settle-story-c0', type: 'note',
          content: 'HN-SETTLE-COMMENT A substantive synthetic comment about the story.',
          thread: { root: 'hn-settle-story', parent: 'hn-settle-story' },
          engagement: { siblingRank: 1, asOf: publishedAt.toISOString() } },
      ],
      listings: [{ key: `hn:front:${day}`, entries: [{ sourceId: 'hn-settle-story', rank: 1 }] }],
    });
    assert.equal(ingested.rejected, 0);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const enrich = enrichFor(models.url);
    const before = await runSharedPrefetchJob(t.systemDb, enrich, { schedule: false });
    assert.equal(before.ran, true);
    assert.equal(models.calls.chat, 0, 'no discussion or article summary before the day settles');
    assert.equal(models.calls.embedding, 0);
    assert.equal((await sql`select id from enrichment`.execute(t.systemDb)).rows.length, 0);
    assert.equal(await sharedWaitingCount(t.systemDb), 1);

    await sql`insert into hn_fetch_claim(day, completed_at) values (${day}, now())`.execute(t.systemDb);
    const after = await runSharedPrefetchJob(t.systemDb, enrich, { schedule: false });
    assert.equal(after.outcome, 'done');
    assert.equal(models.calls.chat, 2, 'one article summary and one discussion summary');
    assert.equal(models.calls.embedding, 2, 'one story embedding and one theme embedding');
    const rows = (await sql<{ kind: string; status: string }>`select e.kind, e.status from enrichment e join item i on i.id = e.item_id
      where i.source_item_id = 'hn-settle-story'`.execute(t.systemDb)).rows.map(r => `${r.kind}:${r.status}`).sort();
    assert.deepEqual(rows, ['article_summary:done', 'article_text:done', 'discussion_summary:done', 'embedding:done']);
    const themes = (await sql<{ n: number }>`select count(*)::int as n from theme_embedding where theme_norm = 'fixture theme'`.execute(t.systemDb)).rows[0]!;
    assert.equal(themes.n, 1);
    assert.equal(await sharedWaitingCount(t.systemDb), 0);
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    if (models) await models.close();
    await teardownTestDb(t);
  }
});

test('Settings → Instance shows the background job status and saves its limits, with no item content', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  const previousChat = process.env.LF_PREFETCH_CHAT_RPM;
  try {
    const admin = await signedIn(t, 'Prefetch admin');
    const sourceId = await addSharedFeed(t.systemDb, 'status-feed', undefined, admin.workspaceId);
    const itemId = (await sql<{ id: string }>`insert into item(source_id, source_platform, source_item_id, type, title, url, published_at, content_text)
      values (${sourceId}, 'rss', 'status-item', 'article', 'SECRET ITEM TITLE', 'https://article.example.test/status', ${recent(2)}, ${articleText('STATUS-ITEM')}) returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, output)
      values (${itemId}, 'article_text', 'h', 'v1', 'readability', 'done', '{"text":"STATUS-ITEM text."}'::jsonb)`.execute(t.systemDb);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, admin.userId);
    await runSharedPrefetchJob(t.systemDb, readEnrichConfig({}), { schedule: false, network: { fetchFn: async () => { throw new Error('not expected'); } } });
    const page = await admin.browser.get('/settings/instance');
    assert.match(page, /Shared sources in the background/);
    assert.match(page, /Last ran:/);
    assert.match(page, /Shared items waiting: 1/);
    assert.match(page, /Recent model requests/);
    assert.match(page, /Waiting for model settings/);
    assert.ok(!page.includes('SECRET ITEM TITLE'));
    assert.ok(!page.includes('STATUS-ITEM'));
    const saved = await admin.browser.post('/settings/instance/prefetch', { modelSharePercent: '40', chatRpm: '25', embeddingRpm: '35' }, admin.csrf);
    assert.equal(saved.status, 303);
    const stored = (await sql<{ key: string; value: unknown }>`select key, value from instance_setting where key like 'prefetch.%' and key <> 'prefetch.state' order by key`.execute(t.systemDb)).rows;
    assert.deepEqual(Object.fromEntries(stored.map(row => [row.key, row.value])), {
      'prefetch.chat_rpm': 25, 'prefetch.embedding_rpm': 35, 'prefetch.model_share_percent': 40,
    });
    const invalid = await admin.browser.post('/settings/instance/prefetch', { modelSharePercent: '101', chatRpm: '25', embeddingRpm: '35' }, admin.csrf);
    assert.equal(invalid.status, 303);
    assert.match(await admin.browser.get('/settings/instance'), /Model slot share \(percent\) must be a whole number from 0 to 100/);
    process.env.LF_PREFETCH_CHAT_RPM = '7';
    const overridden = await admin.browser.get('/settings/instance');
    assert.match(overridden, /Set by LF_PREFETCH_CHAT_RPM/);
    assert.match(overridden, /name="chatRpm"[^>]*value="7"[^>]*disabled/);
  } finally {
    if (previousChat === undefined) delete process.env.LF_PREFETCH_CHAT_RPM;
    else process.env.LF_PREFETCH_CHAT_RPM = previousChat;
    await teardownTestDb(t);
  }
});


test('feeds step with shared_prefetch on polls personal and overdue shared feeds, not fresh shared ones', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let server: Server | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Feeds fallback', 'reader');
    const hits: string[] = [];
    server = createServer((req, res) => {
      hits.push(req.url ?? '');
      if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end(''); return; }
      res.setHeader('content-type', 'application/rss+xml');
      res.end('<rss version="2.0"><channel><title>Empty fixture</title></channel></rss>');
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const network = {
      resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${new URL(input).pathname}`, init),
    };
    const personalConfig = { url: 'https://feed.example.test/personal.xml', title: 'Personal', consecutiveErrors: 0 };
    const personal = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id, config)
      values ('rss', 'rss', 'feeds-personal', 'personal', ${ws.workspaceId}, ${JSON.stringify(personalConfig)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
    const freshConfig = { url: 'https://feed.example.test/fresh.xml', title: 'Fresh shared', consecutiveErrors: 0, nextPollAt: new Date(Date.now() - 60_000).toISOString() };
    const fresh = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, config)
      values ('rss', 'rss', 'feeds-fresh', 'shared', ${JSON.stringify(freshConfig)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
    const overdueConfig = { url: 'https://feed.example.test/overdue.xml', title: 'Overdue shared', consecutiveErrors: 0, nextPollAt: new Date(Date.now() - 20 * 60_000).toISOString() };
    const overdue = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, config)
      values ('rss', 'rss', 'feeds-overdue', 'shared', ${JSON.stringify(overdueConfig)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
    const brandNewConfig = { url: 'https://feed.example.test/brand-new.xml', title: 'New shared', consecutiveErrors: 0 };
    const brandNew = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, config)
      values ('rss', 'rss', 'feeds-brand-new', 'shared', ${JSON.stringify(brandNewConfig)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
    for (const source of [personal, fresh, overdue, brandNew]) {
      await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${source.id})`.execute(t.systemDb);
    }
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchState(t.systemDb, { lastRunAt: new Date().toISOString(), lastOutcome: 'idle' }, { force: true });
    const handlers = pipelineHandlers(t.systemDb, { ...readConfig(), db: t.config }, { network });
    const ctx = { run: { workspace_id: ws.workspaceId, day: new Date().toISOString().slice(0, 10) } as never,
      signal: new AbortController().signal, check: async () => {}, progress: async () => {} };
    const first = await handlers.feeds!(ctx);
    assert.ok(hits.includes('/personal.xml'));
    assert.ok(hits.includes('/overdue.xml'));
    assert.ok(hits.includes('/brand-new.xml'), 'a shared feed with no nextPollAt yet counts as overdue');
    assert.ok(!hits.includes('/fresh.xml'), 'fresh shared feed left to the background job');
    assert.match(first.message, /Shared feeds are fetched in the background; last run less than a minute ago\./);
    const recreated = (await sql<{ n: number }>`select count(*)::int as n from graphile_worker._private_jobs j
      join graphile_worker._private_tasks t on t.id = j.task_id
      where t.identifier = 'shared_prefetch' and j.key = 'shared_prefetch'`.execute(t.systemDb)).rows[0]!;
    assert.equal(recreated.n, 1, 'the feeds step re-adds the singleton watchdog');

    // A stale job lets the run fall back to a due shared feed that is not yet 15 minutes overdue.
    await savePrefetchState(t.systemDb, { lastRunAt: new Date(Date.now() - 10 * 60_000).toISOString(), lastOutcome: 'idle' }, { force: true });
    await sql`update source set ui_last_fetch_at = null, config = config || ${JSON.stringify({ nextPollAt: new Date(Date.now() - 60_000).toISOString() })}::jsonb where id = ${fresh.id}`.execute(t.systemDb);
    const second = await handlers.feeds!(ctx);
    assert.equal(hits.filter(hit => hit === '/fresh.xml').length, 1, 'stale job falls back to the due shared feed');
    assert.match(second.message, /Shared feeds are fetched in the background/);
  } finally {
    if (server?.listening) await closeServer(server);
    await teardownTestDb(t);
  }
});

test('singleton job survives a thrown settings read, re-enqueues itself, and toggles off and on', { timeout: 40_000 }, async () => {
  const t = await setupTestDb();
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Singleton survival', 'reader');
    web = await fakeWeb();
    models = await fakeModels();
    const sourceId = await addSharedFeed(t.systemDb, 'survival-feed', undefined, ws.workspaceId);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const good = enrichFor(models.url);
    let thrown = false;
    const flaky = new Proxy(good, {
      get(target, prop, recv) {
        if (prop === 'articleSummary' && !thrown) { thrown = true; throw new Error('transient settings read failed'); }
        return Reflect.get(target, prop, recv);
      },
    });
    const config = { ...readConfig(), db: t.config };
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich: good, network: web.network }),
      true, flaky as never, { concurrency: 2, network: web.network, prefetchIdleMs: 40, pollIntervalMs: 40, prefetchWatchdogMs: 100_000 });
    await waitFor(async () => {
      const row = (await sql<{ run_at: Date; attempts: number; max_attempts: number }>`select j.run_at, j.attempts, j.max_attempts
        from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id
        where t.identifier = 'shared_prefetch' and j.key = 'shared_prefetch'`.execute(t.systemDb)).rows[0];
      return { thrown, row };
    }, value => value.thrown && value.row?.max_attempts === 25 && value.row.attempts === 0
      && new Date(value.row.run_at).getTime() > Date.now() + 10_000, 8000);
    assert.equal(web.feedCalls, 0, 'the failed settings read did not poll feeds');
    await sql`update graphile_worker._private_jobs set run_at = now()
      where key = 'shared_prefetch' and task_id = (select id from graphile_worker._private_tasks where identifier = 'shared_prefetch')`.execute(t.systemDb);
    await waitFor(async () => web!.feedCalls, value => value >= 1, 8000);
    // Wait for the first poll to finish writing its config before resetting the source row;
    // otherwise the in-flight poll can overwrite nextPollAt with the hour-long schedule again.
    await waitFor(async () => (await sql<{ config: { lastSuccessAt?: string } | null; ui_last_fetch_at: Date | null }>`
      select config, ui_last_fetch_at from source where id = ${sourceId}`.execute(t.systemDb)).rows[0],
      row => Boolean(row?.config?.lastSuccessAt) && row.ui_last_fetch_at !== null, 8000);
    // After a successful batch it must re-enqueue itself and poll a newly due feed again.
    await sql`update source set ui_last_fetch_at = null, config = config || '{"nextPollAt":"1970-01-01T00:00:00Z"}'::jsonb where id = ${sourceId}`.execute(t.systemDb);
    await waitFor(async () => web!.feedCalls, value => value >= 2, 8000);
    await jobs.stop();
    jobs = undefined;

    const jobRow = async () => (await sql<{ run_at: Date; attempts: number; max_attempts: number; priority: number }>`select j.run_at, j.attempts, j.max_attempts, j.priority
      from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id
      where t.identifier = 'shared_prefetch' and j.key = 'shared_prefetch'`.execute(t.systemDb)).rows[0];
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: false }, ws.userId);
    await syncPrefetchSchedule(t.systemDb);
    assert.equal(await jobRow(), undefined, 'turning the feature off removes the singleton');
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await syncPrefetchSchedule(t.systemDb);
    const scheduled = await jobRow();
    assert.ok(scheduled && scheduled.max_attempts === 25 && scheduled.priority === 10);
    const future = new Date(Date.now() + 5 * 60_000);
    await sql`update graphile_worker._private_jobs set run_at = ${future}
      where key = 'shared_prefetch' and task_id = (select id from graphile_worker._private_tasks where identifier = 'shared_prefetch')`.execute(t.systemDb);
    await watchPrefetchSchedule(t.systemDb, { enabled: true });
    const preserved = await jobRow();
    assert.ok(preserved && Math.abs(new Date(preserved.run_at).getTime() - future.getTime()) < 5000, 'watchdog preserves a pending run_at');
    await sql`select graphile_worker.remove_job('shared_prefetch')`.execute(t.systemDb);
    await watchPrefetchSchedule(t.systemDb, { enabled: true });
    assert.ok(await jobRow(), 'watchdog restores a missing singleton');
  } finally {
    if (jobs) await jobs.stop();
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
    if (models) await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('background job enriches recent shared items newest first and never touches old backlog', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Backlog window', 'reader');
    web = await fakeWeb();
    models = await fakeModels();
    const sourceId = await addSharedFeed(t.systemDb, 'backlog-feed');
    await sql`update source set config = config || '{"nextPollAt":"2099-01-01T00:00:00Z"}'::jsonb where id = ${sourceId}`.execute(t.systemDb);
    await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [
      ...[72, 96, 120].map(hours => ({ sourcePlatform: 'rss', sourceId: `old-${hours}`, type: 'article', title: `Old ${hours}`,
        url: `https://article.example.test/old-${hours}`, published: recent(hours), content: articleText(`OLD-${hours}`) })),
      { sourcePlatform: 'rss', sourceId: 'recent-older', type: 'article', title: 'Recent older',
        url: 'https://article.example.test/recent-older', published: recent(3), content: articleText('RECENT-OLDER') },
      { sourcePlatform: 'rss', sourceId: 'recent-newer', type: 'article', title: 'Recent newer',
        url: 'https://article.example.test/recent-newer', published: recent(1), content: articleText('RECENT-NEWER') },
    ]);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const enrich = enrichFor(models.url);
    const first = await runSharedPrefetchJob(t.systemDb, enrich, { network: web.network, schedule: false, maxItems: 1 });
    assert.equal(first.outcome, 'done');
    const enrichedTitles = async () => (await sql<{ title: string }>`select i.title from item i join enrichment e on e.item_id = i.id
      where i.source_id = ${sourceId} and e.kind = 'article_summary' and e.status = 'done' order by i.title`.execute(t.systemDb)).rows.map(row => row.title);
    assert.deepEqual(await enrichedTitles(), ['Recent newer'], 'newest recent item goes first');
    assert.equal(await sharedWaitingCount(t.systemDb), 1, 'old backlog is outside the waiting count');
    const second = await runSharedPrefetchJob(t.systemDb, enrich, { network: web.network, schedule: false, maxItems: 1 });
    assert.equal(second.outcome, 'done');
    assert.deepEqual(await enrichedTitles(), ['Recent newer', 'Recent older']);
    assert.equal(await sharedWaitingCount(t.systemDb), 0);
    const oldRows = (await sql<{ n: number }>`select count(*)::int as n from enrichment e join item i on i.id = e.item_id
      where i.source_id = ${sourceId} and i.title like 'Old %'`.execute(t.systemDb)).rows[0]!;
    assert.equal(oldRows.n, 0, 'old items were never touched');
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    if (models) await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('a started operation waits for budget instead of wasting its first call on invalid JSON', { timeout: 15_000 }, async () => {
  const t = await setupTestDb();
  let server: Server | undefined;
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Budget straddle', 'reader');
    web = await fakeWeb();
    const sourceId = await addSharedFeed(t.systemDb, 'straddle-feed');
    await sql`update source set config = config || '{"nextPollAt":"2099-01-01T00:00:00Z"}'::jsonb where id = ${sourceId}`.execute(t.systemDb);
    await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'always-invalid', type: 'article', title: 'Always invalid',
      url: 'https://article.example.test/always-invalid', published: recent(1), content: articleText('ALWAYS-INVALID'),
    }]);
    let chatCalls = 0;
    server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/chat/completions')) {
        chatCalls++;
        if (chatCalls === 1) ageBackgroundRequestWindows(59_900);
        res.end(JSON.stringify({ choices: [{ message: { content: 'this is not json' } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 1, embeddingRpm: 100 }, null, {});
    configureModelConcurrency({ chat: 2, embedding: 1 });
    resetBackgroundModelState();
    const started = Date.now();
    const result = await runSharedPrefetchJob(t.systemDb, enrichFor(url), { schedule: false });
    assert.equal(result.outcome, 'done');
    assert.equal(chatCalls, 2, 'one invalid-JSON pair, both calls completed');
    const row = (await sql<{ status: string; error: string }>`select e.status, e.error from enrichment e join item i on i.id = e.item_id
      where i.source_id = ${sourceId} and e.kind = 'article_summary'`.execute(t.systemDb)).rows[0];
    assert.deepEqual(row, { status: 'failed', error: 'model-invalid-json' });
    assert.ok(Date.now() - started < 10_000, 'the retry waited for budget and did not stall for a minute');
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    resetBackgroundModelState();
    if (server?.listening) await closeServer(server);
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('a summary that ran out of output tokens is not retried for a day, while other model errors are retried', { timeout: 30_000 }, async () => {
  const { isNegativeCacheableError } = await import('../src/enrich/claim.ts');
  assert.equal(isNegativeCacheableError('model-truncated'), true);
  assert.equal(isNegativeCacheableError('model-timeout'), false);
  const t = await setupTestDb();
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Truncated retries', 'reader');
    const sourceId = await addSharedFeed(t.systemDb, 'truncated-feed', 'https://feed.example.test/feed.xml', ws.workspaceId);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'cut-off', type: 'article', title: 'Cut off', url: 'https://article.example.test/cut-off',
      published: recent(1), content: articleText('CUT-OFF'),
    }]);
    const itemId = (await sql<{ id: string }>`select id from item where source_item_id = 'cut-off'`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, output)
      values (${itemId}, 'article_text', 'h', 'v1', 'readability', 'done', '{"text":"text"}'::jsonb)`.execute(t.systemDb);
    await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, error, updated_at)
      values (${itemId}, 'article_summary', 'h', 'v4', 'model', 'failed', 'model-truncated', now() - interval '1 hour')`.execute(t.systemDb);
    assert.equal(await sharedWaitingCount(t.systemDb), 0, 'a deterministic cut-off waits out the day, like invalid JSON');
    await sql`update enrichment set updated_at = now() - interval '25 hours' where item_id = ${itemId} and kind = 'article_summary'`.execute(t.systemDb);
    assert.equal(await sharedWaitingCount(t.systemDb), 1, 'then it is tried again');
    await sql`update enrichment set error = 'model-timeout', updated_at = now() - interval '1 hour' where item_id = ${itemId} and kind = 'article_summary'`.execute(t.systemDb);
    assert.equal(await sharedWaitingCount(t.systemDb), 1, 'a timeout is retried after fifteen minutes');
  } finally {
    await teardownTestDb(t);
  }
});

test('feed polling continues under budget pressure and schedules the next batch within the idle interval', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Polling budget', 'reader');
    web = await fakeWeb();
    models = await fakeModels();
    const first = await addSharedFeed(t.systemDb, 'poll-40-0', undefined, ws.workspaceId);
    for (let i = 1; i < 40; i++) await addSharedFeed(t.systemDb, `poll-40-${i}`, `https://feed.example.test/feed.xml?n=${i}`, ws.workspaceId);
    await ingestSource(t.systemDb, first, [0, 1].map(i => ({
      sourcePlatform: 'rss', sourceId: `poll-budget-${i}`, type: 'article', title: `Poll budget ${i}`,
      url: `https://article.example.test/poll-budget-${i}`, published: recent(i + 1), content: articleText(`POLL-BUDGET-${i}`),
    })));
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 50, chatRpm: 1, embeddingRpm: 100 }, null, {});
    configureModelConcurrency({ chat: 2, embedding: 2 });
    resetBackgroundModelState();
    const result = await runSharedPrefetchJob(t.systemDb, enrichFor(models.url), { network: web.network, schedule: true, idleMs: 60 });
    assert.equal(result.outcome, 'deferred');
    assert.equal(result.counts.polled, 40, 'all due feeds were polled before enrichment deferred');
    const due = (await sql<{ n: number }>`select count(*)::int as n from source where kind = 'rss' and scope = 'shared'
      and (config->>'nextPollAt' is null or (config->>'nextPollAt')::timestamptz <= now())`.execute(t.systemDb)).rows[0]!;
    assert.equal(due.n, 0);
    const next = (await sql<{ secs: number }>`select extract(epoch from (run_at - now()))::float as secs
      from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id
      where t.identifier = 'shared_prefetch'`.execute(t.systemDb)).rows[0];
    assert.ok(next && next.secs <= 0.25, `next batch scheduled within idle interval, got ${next?.secs}`);
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    resetBackgroundModelState();
    if (models) await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('with quotas on, shared background work is neither blocked nor charged to a workspace', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Prefetch quotas', 'reader');
    web = await fakeWeb();
    models = await fakeModels();
    const sourceId = await addSharedFeed(t.systemDb, 'quotas-feed');
    await sql`update source set config = config || '{"nextPollAt":"2099-01-01T00:00:00Z"}'::jsonb where id = ${sourceId}`.execute(t.systemDb);
    await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'quota-shared', type: 'article', title: 'Shared under quotas',
      url: 'https://article.example.test/quota-shared', published: recent(1), content: articleText('QUOTA-SHARED'),
    }]);
    await sql`update quota_plan set limits = '{"model_tokens_per_day":0}'::jsonb where name = 'default'`.execute(t.systemDb);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, quotas: true, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const result = await runSharedPrefetchJob(t.systemDb, enrichFor(models.url), { network: web.network, schedule: false });
    assert.equal(result.outcome, 'done');
    const rows = (await sql<{ kind: string; status: string }>`select e.kind, e.status from enrichment e join item i on i.id = e.item_id
      where i.source_id = ${sourceId}`.execute(t.systemDb)).rows.map(row => `${row.kind}:${row.status}`).sort();
    assert.deepEqual(rows, ['article_summary:done', 'article_text:done', 'embedding:done']);
    const usage = (await sql<{ workspace_id: string | null }>`select workspace_id from llm_usage`.execute(t.systemDb)).rows;
    assert.ok(usage.length >= 2);
    assert.ok(usage.every(row => row.workspace_id === null), 'shared work is never charged to the workspace');
    const held = (await sql`select item_id from quota_exclusion`.execute(t.systemDb)).rows;
    assert.equal(held.length, 0);
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    if (models) await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('rolling background request windows are seeded from recent shared usage on start', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Seed window', 'reader');
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 100, embeddingRpm: 100 }, null, {});
    await sql`insert into llm_usage(workspace_id, feature, model, input_tokens, output_tokens, created_at) values
      (null, 'article_summary', 'm', 1, 1, now() - interval '10 seconds'),
      (null, 'discussion_summary', 'm', 1, 1, now() - interval '5 seconds'),
      (null, 'embedding', 'm', 1, 1, now() - interval '8 seconds'),
      (${ws.workspaceId}, 'article_summary', 'm', 1, 1, now() - interval '5 seconds'),
      (null, 'article_summary', 'm', 1, 1, now() - interval '2 minutes')`.execute(t.systemDb);
    resetBackgroundModelState();
    configureBackgroundModelLimits({ sharePercent: 50, rpmChat: 100, rpmEmbedding: 100 });
    await syncPrefetchSchedule(t.systemDb);
    assert.equal(backgroundRequestRate('chat'), 2);
    assert.equal(backgroundRequestRate('embedding'), 1);
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    resetBackgroundModelState();
    await teardownTestDb(t);
  }
});

test('a batch is time-boxed and a stopped batch records its outcome', { timeout: 20_000 }, async () => {
  const t = await setupTestDb();
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Time box', 'reader');
    web = await fakeWeb({ feedDelayMs: 30 });
    models = await fakeModels();
    for (let i = 0; i < 8; i++) await addSharedFeed(t.systemDb, `timebox-${i}`, `https://feed.example.test/feed.xml?n=${i}`, ws.workspaceId);
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const result = await runSharedPrefetchJob(t.systemDb, enrichFor(models.url), { network: web.network, schedule: false, batchMs: 40 });
    assert.equal(result.counts.timeBoxed, 1);
    assert.ok((result.counts.polled ?? 0) >= 1 && (result.counts.polled ?? 0) < 8, `stopped starting new feeds after the time box: ${result.counts.polled}`);
    const controller = new AbortController();
    controller.abort();
    const stopped = await runSharedPrefetchJob(t.systemDb, enrichFor(models.url), { network: web.network, schedule: false, signal: controller.signal });
    assert.equal(stopped.outcome, 'stopped');
    assert.equal((await loadPrefetchState(t.systemDb))?.lastOutcome, 'stopped');
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    if (models) await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('in-operation budget wait is capped at 5 seconds and then defers', { timeout: 15_000 }, async () => {
  const t = await setupTestDb();
  let server: Server | undefined;
  let web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Budget cap', 'reader');
    web = await fakeWeb();
    const sourceId = await addSharedFeed(t.systemDb, 'cap-feed');
    await sql`update source set config = config || '{"nextPollAt":"2099-01-01T00:00:00Z"}'::jsonb where id = ${sourceId}`.execute(t.systemDb);
    await sql`insert into subscription(workspace_id, source_id) values (${ws.workspaceId}, ${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'cap-invalid', type: 'article', title: 'Cap invalid',
      url: 'https://article.example.test/cap-invalid', published: recent(1), content: articleText('CAP-INVALID'),
    }]);
    let chatCalls = 0;
    server = createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/chat/completions')) {
        chatCalls++;
        res.end(JSON.stringify({ choices: [{ message: { content: 'not json' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 1, embeddingRpm: 100 }, null, {});
    configureModelConcurrency({ chat: 2, embedding: 1 });
    resetBackgroundModelState();
    const started = Date.now();
    const result = await runSharedPrefetchJob(t.systemDb, enrichFor(url), { schedule: false });
    const elapsed = Date.now() - started;
    assert.equal(result.outcome, 'deferred');
    assert.equal(chatCalls, 1);
    assert.ok(elapsed >= 4500 && elapsed < 9000, `waited about 5 s, got ${elapsed} ms`);
    const rows = (await sql`select e.id from enrichment e join item i on i.id = e.item_id
      where i.source_id = ${sourceId} and e.kind = 'article_summary'`.execute(t.systemDb)).rows;
    assert.equal(rows.length, 0, 'no failed row is written when the capped wait defers');
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    resetBackgroundModelState();
    if (server?.listening) await closeServer(server);
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('a started background operation waits briefly for a slot or its share', { timeout: 15_000 }, async () => {
  try {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    configureBackgroundModelLimits({ sharePercent: 50, rpmChat: 100, rpmEmbedding: 100 });
    resetBackgroundModelState();
    const normal = await acquireModelSlot('chat');
    const slotOperation = { started: true };
    const slotPending = acquireModelSlot('chat', undefined, { background: true, operation: slotOperation });
    setTimeout(normal, 100);
    const slotRelease = await slotPending;
    slotRelease();

    configureModelConcurrency({ chat: 2, embedding: 1 });
    configureBackgroundModelLimits({ sharePercent: 50, rpmChat: 100, rpmEmbedding: 100 });
    resetBackgroundModelState();
    const first = await acquireModelSlot('chat', undefined, { background: true });
    const shareOperation = { started: true };
    const sharePending = acquireModelSlot('chat', undefined, { background: true, operation: shareOperation });
    setTimeout(first, 100);
    const shareRelease = await sharePending;
    shareRelease();
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    configureBackgroundModelLimits({ sharePercent: 50, rpmChat: 60, rpmEmbedding: 60 });
    resetBackgroundModelState();
  }
});

test('the periodic watchdog timer restores a deleted singleton job', { timeout: 20_000 }, async () => {
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Watchdog timer', 'reader');
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    jobs = await startJobs(t.systemPool, t.systemDb, {}, true, undefined,
      { concurrency: 2, prefetchIdleMs: 5000, prefetchWatchdogMs: 50, pollIntervalMs: 50 });
    const scheduledFuture = async () => {
      const row = (await sql<{ locked: boolean; future: boolean }>`select j.locked_at is not null as locked,
        j.run_at > now() + interval '1 second' as future
        from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id
        where t.identifier = 'shared_prefetch' and j.key = 'shared_prefetch'`.execute(t.systemDb)).rows[0];
      return row ?? null;
    };
    await waitFor(scheduledFuture, row => !!row && !row.locked && row.future, 8000);
    await sql`delete from graphile_worker._private_jobs where key = 'shared_prefetch'
      and task_id = (select id from graphile_worker._private_tasks where identifier = 'shared_prefetch')`.execute(t.systemDb);
    await waitFor(scheduledFuture, row => !!row, 1500);
  } finally {
    if (jobs) await jobs.stop();
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
    await teardownTestDb(t);
  }
});

test('a failure in the outer job handler re-enqueues the singleton in 30 seconds', { timeout: 20_000 }, async () => {
  const t = await setupTestDb();
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Outer handler', 'reader');
    await saveFeatures(t.systemDb, { ...(await features(t.systemDb)).values, shared_prefetch: true }, ws.userId);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    let threw = false;
    const realExecutor = t.systemDb.getExecutor();
    const flakyExecutor = new Proxy(realExecutor, {
      get(target, prop, recv) {
        if (prop === 'executeQuery') {
          return (...args: unknown[]) => {
            if (!threw) { threw = true; throw new Error('transient outer failure'); }
            return (target.executeQuery as (...value: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, recv);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const flakyDb = new Proxy(t.systemDb, {
      get(target, prop, recv) {
        if (prop === 'getExecutor') return () => flakyExecutor;
        const value = Reflect.get(target, prop, recv);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof t.systemDb;
    const result = await runSharedPrefetchJob(flakyDb, readEnrichConfig({}), { schedule: true });
    assert.equal(threw, true);
    assert.equal(result.outcome, 'error');
    const row = (await sql<{ secs: number; max_attempts: number; attempts: number }>`select extract(epoch from (run_at - now()))::float as secs,
      max_attempts, attempts from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id
      where t.identifier = 'shared_prefetch' and j.key = 'shared_prefetch'`.execute(t.systemDb)).rows[0];
    assert.ok(row && row.max_attempts === 25 && row.attempts === 0);
    assert.ok(row.secs > 15 && row.secs <= 35, `scheduled about 30 s out, got ${row.secs}`);
  } finally {
    configureModelConcurrency({ chat: 1, embedding: 1 });
    resetBackgroundModelState();
    await teardownTestDb(t);
  }
});

async function features(db: TestDb['systemDb']) {
  const { features: load } = await import('../src/instance/features.ts');
  return load(db);
}
