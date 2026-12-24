// Measured cost of the public demo on the warm e2e setup (another reader already follows the same
// sources) and on the cold launch-day setup (the demo is the first and only subscriber).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { readConfig } from '../src/config.ts';
import { PACKS } from '../src/packs/schema.ts';
import { addPack } from '../src/packs/actions.ts';
import { runSharedPrefetchJob } from '../src/prefetch/runner.ts';
import { savePrefetchSettings } from '../src/prefetch/settings.ts';
import { initDemoWorkspace } from '../src/demo/workspace.ts';
import { ingestShared } from '../src/ingest.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { enrichFor, waitFor } from './run-fixtures.ts';

async function fakeFeedWeb(feedBodies: Record<string, string>, articleHtml?: string) {
  let feedCalls = 0;
  let articleCalls = 0;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end(''); return; }
    const feedXml = feedBodies[url.pathname];
    if (feedXml !== undefined) {
      feedCalls++;
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(feedXml);
      return;
    }
    articleCalls++;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(articleHtml ?? `<html><head><title>Synthetic story</title></head><body><article><h1>Synthetic story</h1><p>${'A synthetic report from a regional transit board about ferry batteries, charging piers and winter schedules. '.repeat(20)}</p></article></body></html>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const network = {
    resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchFn: async (input: string, init?: RequestInit) => {
      const target = new URL(input);
      const key = feedBodies[target.pathname] !== undefined ? target.pathname
        : (feedBodies[`/${target.hostname}${target.pathname}`] !== undefined ? `/${target.hostname}${target.pathname}`
          : (target.pathname.includes('/article/') ? target.pathname : '/default-feed.xml'));
      return fetch(`http://127.0.0.1:${port}${key}`, init);
    },
  };
  return {
    network,
    get feedCalls() { return feedCalls; },
    get articleCalls() { return articleCalls; },
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

async function countingModels() {
  const calls = { chat: 0, embedding: 0, models: 0 };
  const server: Server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) { calls.models++; res.end('{"data":[]}'); return; }
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      calls.chat++;
      const messages = (body.messages ?? []) as Array<{ role?: string; content?: string }>;
      const system = messages.filter(m => m.role === 'system').map(m => m.content ?? '').join('\n');
      const content = system.includes('same news event')
        ? JSON.stringify({ answer: 'no' })
        : JSON.stringify({ summary: 'A synthetic summary of a regional report.', key_points: ['First point.'], one_line: 'Synthetic one-line gist.' });
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 25, completion_tokens: 15 } }));
      return;
    }
    if (req.url?.endsWith('/embeddings')) {
      calls.embedding++;
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      res.end(JSON.stringify({
        data: inputs.map((_t, i) => ({ index: i, embedding: [Math.cos(i + 1), Math.sin(i + 1), 0.1] })),
        usage: { prompt_tokens: inputs.length * 6 },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test('the demo adds no model calls per day when its shared sources are already warm', { timeout: 60000 }, async () => {
  const t: TestDb = await setupTestDb();
  const pack = PACKS[0]!;
  const models = await countingModels();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  let web: Awaited<ReturnType<typeof fakeFeedWeb>> | undefined;
  try {
    const yesterday = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10);
    const pubUtc = new Date(`${yesterday}T12:00:00.000Z`).toUTCString();
    const feedXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>${pack.name}</title>
      <item><guid>demo-cost-1</guid><title>Regional ferry electrification milestone</title>
      <link>https://warm.example.test/article/ferry-1</link><pubDate>${pubUtc}</pubDate><description>Ferry batteries.</description></item>
      <item><guid>demo-cost-2</guid><title>New public library digital lending open protocol</title>
      <link>https://warm.example.test/article/library-2</link><pubDate>${pubUtc}</pubDate><description>Library lending.</description></item>
      <item><guid>demo-cost-3</guid><title>Submarine fibre repair ship completes Pacific splice</title>
      <link>https://warm.example.test/article/cable-3</link><pubDate>${pubUtc}</pubDate><description>Subsea cable.</description></item>
    </channel></rss>`;
    web = await fakeFeedWeb({ '/default-feed.xml': feedXml });
    const web2 = web;
    await sql`insert into instance_setting(key, value) values ('feature.shared_prefetch', 'true'::jsonb)
      on conflict (key) do update set value = excluded.value`.execute(t.systemDb);
    await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
    const enrich = enrichFor(models.url);
    // Warm the shared pack exactly as another reader would.
    const readerA = await createWorkspaceUser(t.systemDb, 'Warm pack reader', 'reader');
    await addPack(t.systemDb, readerA.workspaceId, pack.id);
    for (let pass = 0; pass < 10; pass++) {
      const batch = await runSharedPrefetchJob(t.systemDb, enrich, { network: web2.network, schedule: false, maxItems: 50, maxSources: 50 });
      if ((batch.counts.polled ?? 0) === 0 && (batch.counts.items ?? 0) === 0) break;
    }
    assert.ok(models.calls.chat > 0 && models.calls.embedding > 0, 'the shared pack was summarised before the demo ran');
    const callsAfterWarm = { ...models.calls };
    const feedsAfterWarm = web2.feedCalls;
    const usageAfterWarm = Number((await sql<{ n: number }>`select count(*)::int as n from llm_usage`.execute(t.systemDb)).rows[0]!.n);

    // The demo subscribes to the same shared pack (reusing its shared sources) and HN.
    const demo = await initDemoWorkspace(t.systemDb, { pack: pack.id, now: new Date(`${yesterday}T06:00:00.000Z`) });
    // Make HN's day complete so the scheduled run does not fetch the real network.
    await sql`insert into hn_fetch_claim(day, completed_at) values (${yesterday}, now()) on conflict (day) do update set completed_at = excluded.completed_at`.execute(t.systemDb);

    const config = { ...readConfig(), db: t.config };
    jobs = await startJobs(
      t.systemPool, t.systemDb,
      pipelineHandlers(t.systemDb, config, { enrich, network: web2.network }),
      true, enrich, { concurrency: 2, network: web2.network, pollIntervalMs: 50 },
    );
    const run = await requestRun(t.systemDb, demo.workspace.id, demo.owner.id, yesterday, undefined, false, { origin: 'schedule' });
    const status = await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id = ${run.id}`.execute(t.systemDb)).rows[0]!.status,
      value => value === 'done' || value === 'failed', 30_000,
    );
    assert.equal(status, 'done');
    const extraChat = models.calls.chat - callsAfterWarm.chat;
    const extraEmbed = models.calls.embedding - callsAfterWarm.embedding;
    const extraFeeds = web2.feedCalls - feedsAfterWarm;
    const extraUsage = Number((await sql<{ n: number }>`select count(*)::int as n from llm_usage`.execute(t.systemDb)).rows[0]!.n) - usageAfterWarm;
    const demoUsage = Number((await sql<{ n: number }>`select count(*)::int as n from llm_usage where workspace_id = ${demo.workspace.id}`.execute(t.systemDb)).rows[0]!.n);
    const editions = Number((await sql<{ n: number }>`select count(*)::int as n from edition where workspace_id = ${demo.workspace.id} and period = ${yesterday}`.execute(t.systemDb)).rows[0]!.n);
    console.log(`[demo cost] warm e2e demo scheduled day: extra chat=${extraChat} embed=${extraEmbed} feeds=${extraFeeds} usage rows=${extraUsage} demo workspace usage rows=${demoUsage} editions=${editions}`);
    assert.equal(extraChat, 0, 'no extra chat calls');
    assert.equal(extraEmbed, 0, 'no extra embedding calls');
    assert.equal(extraFeeds, 0, 'no extra feed polls');
    assert.equal(extraUsage, 0, 'no extra llm_usage rows');
    assert.equal(demoUsage, 0, 'the demo added no workspace-charged model work');
    assert.equal(editions, 1, 'the demo edition was built');
  } finally {
    if (jobs) await jobs.stop();
    await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});

test('the cold launch-day demo run pays the real shared HN and pack model cost', { timeout: 120000 }, async () => {
  const t: TestDb = await setupTestDb();
  const pack = PACKS[0]!;
  const models = await countingModels();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  let web: Awaited<ReturnType<typeof fakeFeedWeb>> | undefined;
  try {
    const yesterday = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10);
    const pubUtc = new Date(`${yesterday}T12:00:00.000Z`).toUTCString();
    const feedXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>${pack.name}</title>
      <item><guid>cold-cost-1</guid><title>Regional ferry electrification milestone</title>
      <link>https://cold.example.test/article/ferry-1</link><pubDate>${pubUtc}</pubDate><description>Ferry batteries.</description></item>
      <item><guid>cold-cost-2</guid><title>New public library digital lending open protocol</title>
      <link>https://cold.example.test/article/library-2</link><pubDate>${pubUtc}</pubDate><description>Library lending.</description></item>
      <item><guid>cold-cost-3</guid><title>Submarine fibre repair ship completes Pacific splice</title>
      <link>https://cold.example.test/article/cable-3</link><pubDate>${pubUtc}</pubDate><description>Subsea cable.</description></item>
    </channel></rss>`;
    web = await fakeFeedWeb({ '/default-feed.xml': feedXml });
    const web2 = web;
    const enrich = enrichFor(models.url);
    // No reader A: the demo is the only workspace and the first subscriber to every source.
    const demo = await initDemoWorkspace(t.systemDb, { pack: pack.id, now: new Date(`${yesterday}T06:00:00.000Z`) });
    const workspaces = Number((await sql<{ n: number }>`select count(*)::int as n from workspace`.execute(t.systemDb)).rows[0]!.n);
    assert.equal(workspaces, 1, 'only the demo workspace exists');
    const hnSource = (await sql<{ id: string }>`select id from source where key = 'hn:front' and scope = 'shared'`.execute(t.systemDb)).rows[0]!.id;
    const ingested = await ingestShared({
      systemDb: t.systemDb, sourceId: hnSource, sourcePlatform: 'hacker-news',
      items: [
        { sourcePlatform: 'hacker-news', sourceId: 'cold-hn-story', type: 'article', title: 'Cold launch ferry story',
          url: 'https://cold.example.test/article/hn-story', content: 'A Hacker News front-page story for the cold cost run.',
          published: new Date(`${yesterday}T15:00:00.000Z`).toISOString(), engagement: { points: 120, comments: 2, asOf: new Date().toISOString() } },
        { sourcePlatform: 'hacker-news', sourceId: 'cold-hn-comment', type: 'note',
          content: 'A substantive synthetic comment about ferry batteries and winter schedules.',
          thread: { root: 'cold-hn-story', parent: 'cold-hn-story' },
          engagement: { siblingRank: 1, asOf: new Date().toISOString() } },
      ],
      listings: [{ key: `hn:front:${yesterday}`, entries: [{ sourceId: 'cold-hn-story', rank: 1 }] }],
    });
    assert.equal(ingested.rejected, 0);
    await sql`insert into hn_fetch_claim(day, completed_at) values (${yesterday}, now())
      on conflict (day) do update set completed_at = excluded.completed_at`.execute(t.systemDb);

    const config = { ...readConfig(), db: t.config };
    jobs = await startJobs(
      t.systemPool, t.systemDb,
      pipelineHandlers(t.systemDb, config, { enrich, network: web2.network }),
      true, enrich, { concurrency: 2, network: web2.network, pollIntervalMs: 50 },
    );
    const run = await requestRun(t.systemDb, demo.workspace.id, demo.owner.id, yesterday, undefined, false, { origin: 'schedule' });
    const status = await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id = ${run.id}`.execute(t.systemDb)).rows[0]!.status,
      value => value === 'done' || value === 'failed', 60_000,
    );
    assert.equal(status, 'done');
    const usage = (await sql<{ feature: string; calls: number; input_tokens: string; output_tokens: string }>`
      select feature, count(*)::int as calls, coalesce(sum(input_tokens), 0)::text as input_tokens,
        coalesce(sum(output_tokens), 0)::text as output_tokens
      from llm_usage group by feature order by feature`.execute(t.systemDb)).rows;
    const byFeature = Object.fromEntries(usage.map(row => [row.feature, row]));
    const sumCalls = (predicate: (feature: string) => boolean) => usage.filter(row => predicate(row.feature)).reduce((n, row) => n + row.calls, 0);
    const sumTokens = (predicate: (feature: string) => boolean, field: 'input_tokens' | 'output_tokens') =>
      usage.filter(row => predicate(row.feature)).reduce((n, row) => n + Number(row[field]), 0);
    const isEmbedding = (feature: string) => feature === 'embedding';
    const chatCalls = sumCalls(feature => !isEmbedding(feature));
    const embedCalls = sumCalls(isEmbedding);
    const chatInput = sumTokens(feature => !isEmbedding(feature), 'input_tokens');
    const chatOutput = sumTokens(feature => !isEmbedding(feature), 'output_tokens');
    const embedInput = sumTokens(isEmbedding, 'input_tokens');
    const embedOutput = sumTokens(isEmbedding, 'output_tokens');
    const editions = Number((await sql<{ n: number }>`select count(*)::int as n from edition
      where workspace_id = ${demo.workspace.id} and period = ${yesterday}`.execute(t.systemDb)).rows[0]!.n);
    console.log(`[demo cost] cold launch-day demo scheduled day: chat=${chatCalls} embed=${embedCalls} ` +
      `chat_input_tokens=${chatInput} chat_output_tokens=${chatOutput} embed_input_tokens=${embedInput} embed_output_tokens=${embedOutput} ` +
      `features=${JSON.stringify(usage.map(row => ({ feature: row.feature, calls: row.calls, input: Number(row.input_tokens), output: Number(row.output_tokens) })))} ` +
      `feeds=${web2.feedCalls} articles=${web2.articleCalls} editions=${editions}`);
    assert.equal(models.calls.chat >= chatCalls, true);
    assert.equal(models.calls.embedding >= embedCalls, true);
    assert.ok(chatCalls > 0, 'the cold demo run made chat calls');
    assert.ok(embedCalls > 0, 'the cold demo run made embedding calls');
    assert.ok((byFeature.discussion_summary?.calls ?? 0) >= 1, 'HN comment summarisation ran');
    assert.ok((byFeature.article_summary?.calls ?? 0) >= 1, 'shared article summarisation ran');
    assert.ok(chatInput > 0 && chatOutput > 0 && embedInput > 0, 'model usage tokens were recorded');
    assert.equal(editions, 1, 'the cold demo edition was built');
  } finally {
    if (jobs) await jobs.stop();
    await models.close();
    if (web) await web.close();
    await teardownTestDb(t);
  }
});
