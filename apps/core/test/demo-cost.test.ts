// Measured cost of the public demo on the warm e2e setup: its shared sources are already
// summarised and fetched, so a full scheduled day adds no model calls of its own.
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
