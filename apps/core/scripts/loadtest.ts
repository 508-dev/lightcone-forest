// Load test for many workspaces at once (issue #24). Not part of `pnpm test`.
//
//   pnpm loadtest [--workspaces 200] [--concurrency 1,4,16] [--feeds 20]
//                 [--items-per-feed 10] [--subscriptions 5]
//                 [--chat-ms 30] [--embedding-ms 20] [--feed-ms 5]
//
// Creates a scratch lf_test_* database, N workspaces with overlapping subscriptions to shared feeds
// served by a loopback fake feed server, and a loopback fake model server with realistic latency.
// Each scenario runs the real pipeline with the configured job concurrency (model concurrency
// defaults to the same number) and reports the wall time until every edition is ready, model calls
// per item and kind, peak concurrent model requests and peak database connections. Everything is
// stopped and the scratch database is dropped at the end; only loopback fakes are used.
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from '../test/helpers.ts';
import { readConfig, systemPoolSize } from '../src/config.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import { configureModelConcurrency } from '../src/models/concurrency.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { pollSource } from '../src/feeds/poll.ts';
import { setSetting } from '../src/edition/settings.ts';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1]!;
  const equals = process.argv.find(a => a.startsWith(`--${name}=`));
  return equals ? equals.slice(name.length + 3) : fallback;
}
const numberArg = (name: string, fallback: number) => {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} needs a number`);
  return value;
};
const workspaces = Math.max(1, Math.floor(numberArg('workspaces', 200)));
const concurrencies = arg('concurrency', '1,4,16').split(',').map(Number).filter(n => Number.isInteger(n) && n >= 1);
const feeds = Math.max(1, Math.floor(numberArg('feeds', 20)));
const itemsPerFeed = Math.max(1, Math.floor(numberArg('items-per-feed', 10)));
const subscriptions = Math.min(feeds, Math.max(1, Math.floor(numberArg('subscriptions', 5))));
const chatMs = numberArg('chat-ms', 30);
const embeddingMs = numberArg('embedding-ms', 20);
const feedMs = numberArg('feed-ms', 5);
const totalItems = feeds * itemsPerFeed;
const yesterday = (() => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 1)).toISOString().slice(0, 10);
})();

const markerPattern = /LOADTEST feed-\d+-item-\d+/g;
const markerOf = (feed: number, item: number) => `LOADTEST feed-${feed}-item-${item}`;
const itemIndexOf = (marker: string): number | null => {
  const match = /feed-(\d+)-item-(\d+)/.exec(marker);
  if (!match) return null;
  const feed = Number(match[1]), item = Number(match[2]);
  if (feed < 0 || feed >= feeds || item < 0 || item >= itemsPerFeed) return null;
  return feed * itemsPerFeed + item;
};
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const closeServer = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

// ---------------------------------------------------------------- fake feed server
function feedXml(feed: number): string {
  const items = Array.from({ length: itemsPerFeed }, (_, item) => {
    const marker = markerOf(feed, item);
    const hour = String(Math.floor((item * 17) % 24)).padStart(2, '0');
    const body = `${marker} ${'A synthetic report about a small public library project, with invented figures and quotes from invented people. '.repeat(16)}`;
    return `<item><guid>${marker}</guid><title>Load test feed ${feed} story ${item}</title>
      <link>https://article.example.test/loadtest/f${feed}-i${item}</link>
      <pubDate>${new Date(`${yesterday}T${hour}:15:00.000Z`).toUTCString()}</pubDate>
      <description>${body}</description></item>`;
  }).join('\n');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Load test feed ${feed}</title>
    <link>https://loadtest-feed-${feed}.loadtest.example/</link>${items}</channel></rss>`;
}
async function startFeedServer(): Promise<{ port: number; close: () => Promise<void>; requests: () => number }> {
  let requests = 0;
  const server = createServer(async (req, res) => {
    requests++;
    const match = /^\/feed-(\d+)\.xml$/.exec(req.url ?? '');
    if (!match) { res.statusCode = 404; res.end('not found'); return; }
    const feed = Number(match[1]);
    if (feed < 0 || feed >= feeds) { res.statusCode = 404; res.end('not found'); return; }
    await delay(feedMs);
    res.setHeader('content-type', 'application/rss+xml');
    res.end(feedXml(feed));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, close: () => closeServer(server), requests: () => requests };
}

// ---------------------------------------------------------------- fake model server and counters
interface Counters {
  chatCalls: number;
  embeddingCalls: number;
  chatInputs: number;
  embeddingInputs: number;
  chatActive: number;
  chatPeak: number;
  embeddingActive: number;
  embeddingPeak: number;
  chatByItem: Map<number, number>;
  embeddingByItem: Map<number, number>;
  chatByKind: Map<string, number>;
}
function emptyCounters(): Counters {
  return { chatCalls: 0, embeddingCalls: 0, chatInputs: 0, embeddingInputs: 0, chatActive: 0, chatPeak: 0,
    embeddingActive: 0, embeddingPeak: 0, chatByItem: new Map(), embeddingByItem: new Map(), chatByKind: new Map() };
}
let counters = emptyCounters();
const vectorFor = (marker: string): number[] => {
  const index = itemIndexOf(marker);
  const vector = new Array<number>(totalItems).fill(0);
  if (index !== null) vector[index] = 1;
  else vector[0] = 1;
  return vector;
};
async function startModelServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) { res.end('{"data":[]}'); return; }
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      counters.chatActive++;
      if (counters.chatActive > counters.chatPeak) counters.chatPeak = counters.chatActive;
      try {
        counters.chatCalls++;
        const messages = (body.messages ?? []) as Array<{ role?: string; content?: string }>;
        const system = messages.filter(m => m.role === 'system').map(m => m.content ?? '').join('\n');
        const text = messages.map(m => m.content ?? '').join('\n');
        const markers = [...new Set(text.match(markerPattern) ?? [])];
        const summary = system.includes('You write concise, accurate summaries');
        const sameStory = system.includes('You decide whether two news items');
        const kind = summary ? 'article_summary' : sameStory ? 'story_group' : 'other_chat';
        counters.chatByKind.set(kind, (counters.chatByKind.get(kind) ?? 0) + 1);
        counters.chatInputs++;
        if (summary) for (const marker of markers) {
          const index = itemIndexOf(marker);
          if (index !== null) counters.chatByItem.set(index, (counters.chatByItem.get(index) ?? 0) + 1);
        }
        await delay(chatMs);
        if (sameStory) {
          res.end(JSON.stringify({ choices: [{ message: { content: '{"answer":"no"}' } }], usage: { prompt_tokens: 20, completion_tokens: 2 } }));
        } else {
          const marker = markers[0] ?? 'unknown';
          const content = JSON.stringify({ summary: `Synthetic summary for ${marker}.`, key_points: [`Point one for ${marker}.`], one_line: marker });
          res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }));
        }
      } finally { counters.chatActive--; }
      return;
    }
    if (req.url?.endsWith('/embeddings')) {
      counters.embeddingActive++;
      if (counters.embeddingActive > counters.embeddingPeak) counters.embeddingPeak = counters.embeddingActive;
      try {
        counters.embeddingCalls++;
        const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
        counters.embeddingInputs += inputs.length;
        for (const text of inputs) {
          const marker = (text.match(markerPattern) ?? [])[0];
          const index = marker ? itemIndexOf(marker) : null;
          if (index !== null) counters.embeddingByItem.set(index, (counters.embeddingByItem.get(index) ?? 0) + 1);
        }
        await delay(embeddingMs);
        res.end(JSON.stringify({
          data: inputs.map((text, index) => ({ index, embedding: vectorFor((text.match(markerPattern) ?? [])[0] ?? '') })),
          usage: { prompt_tokens: inputs.length * 10 },
        }));
      } finally { counters.embeddingActive--; }
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => closeServer(server) };
}

interface ScenarioResult {
  concurrency: number; modelConcurrency: number; workspaces: number; feeds: number; items: number;
  editionSeconds: number; chatCalls: number; embeddingCalls: number; chatInputs: number; embeddingInputs: number;
  chatByKind: Record<string, number>; summaryPerItem: { min: number; max: number; average: number; once: number };
  embeddingPerItem: { min: number; max: number; average: number; once: number };
  peakChatRequests: number; peakEmbeddingRequests: number; peakDbConnections: number;
  runsDone: number; editionsReady: number;
}

async function runScenario(concurrency: number, feedServer: Awaited<ReturnType<typeof startFeedServer>>,
  modelServer: Awaited<ReturnType<typeof startModelServer>>): Promise<ScenarioResult> {
  counters = emptyCounters();
  const chatConcurrency = Math.max(1, Math.floor(numberArg('chat-concurrency', concurrency)));
  const embeddingConcurrency = Math.max(1, Math.floor(numberArg('embedding-concurrency', concurrency)));
  configureModelConcurrency({ chat: chatConcurrency, embedding: embeddingConcurrency });
  const t: TestDb = await setupTestDb({ systemPoolMax: systemPoolSize(concurrency) });
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  let monitor: NodeJS.Timeout | undefined;
  try {
    const sourceRows: Array<{ id: string; config: Record<string, unknown> }> = [];
    for (let feed = 0; feed < feeds; feed++) {
      const config = { url: `https://loadtest-feed-${feed}.loadtest.example/feed-${feed}.xml`, title: `Load test feed ${feed}`, consecutiveErrors: 0 };
      const row = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, config)
        values('rss', 'rss', ${`loadtest-feed-${feed}`}, 'shared', ${JSON.stringify(config)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
      sourceRows.push({ id: row.id, config });
    }
    const subscribers: Array<{ workspaceId: string; userId: string }> = [];
    for (let i = 0; i < workspaces; i++) {
      const ws = await createWorkspaceUser(t.systemDb, `Load workspace ${i}`, 'reader');
      await setSetting(t.systemDb, ws.workspaceId, 'edition.timezone', 'UTC');
      for (let k = 0; k < subscriptions; k++) {
        const feed = (i + k) % feeds;
        await sql`insert into subscription(workspace_id, source_id) values(${ws.workspaceId}, ${sourceRows[feed]!.id})
          on conflict do nothing`.execute(t.systemDb);
      }
      subscribers.push(ws);
    }
    const network = {
      resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (/^loadtest-feed-\d+\.loadtest\.example$/.test(url.hostname)) {
          return fetch(`http://127.0.0.1:${feedServer.port}${url.pathname}${url.search}`, init);
        }
        throw new Error('load test refuses non-fake network access');
      },
    };
    // Prime the shared feeds once, then clear the claim timestamps so the timed run fetches them
    // again through the pipeline. Every workspace's window is complete from the start, as it would
    // be on a hosted instance where shared feeds have been polled before the daily slot.
    for (const source of sourceRows) await pollSource(t.systemDb, { id: source.id, config: source.config as never }, network);
    await sql`update source set ui_last_fetch_at = null, config = config - 'nextPollAt' - 'lastSuccessAt' where scope = 'shared'`.execute(t.systemDb);
    const config = { ...readConfig(), db: t.config };
    const enrich = readEnrichConfig({
      LF_LLM_BASE_URL: modelServer.url, LF_LLM_MODEL: 'load-chat',
      LF_EMBEDDING_BASE_URL: modelServer.url, LF_EMBEDDING_MODEL: 'load-embedding', LF_WAYBACK_FALLBACK: 'false',
    });
    for (const ws of subscribers) await requestRun(t.systemDb, ws.workspaceId, ws.userId, yesterday);
    let peakConnections = 0;
    const sampleConnections = () => {
      const open = t.systemPool.totalCount + t.appPool.totalCount;
      if (open > peakConnections) peakConnections = open;
    };
    const started = Date.now();
    monitor = setInterval(sampleConnections, 10);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich, network }), true, enrich, { concurrency });
    const deadline = started + 180_000;
    for (;;) {
      sampleConnections();
      const statuses = (await sql<{ status: string; n: number }>`select status, count(*)::int as n from pipeline_run group by status`.execute(t.systemDb)).rows;
      const active = statuses.filter(s => ['queued', 'running', 'cancelling'].includes(s.status)).reduce((n, s) => n + s.n, 0);
      const editions = (await sql<{ n: number }>`select count(*)::int as n from edition where period = ${yesterday} and kind = 'daily'`.execute(t.systemDb)).rows[0]!.n;
      if (active === 0 && editions === workspaces) break;
      if (Date.now() > deadline) throw new Error(`load test timed out after ${concurrency}-concurrency: ${active} active runs, ${editions} editions`);
      await delay(50);
    }
    const editionSeconds = (Date.now() - started) / 1000;
    sampleConnections();
    clearInterval(monitor); monitor = undefined;
    const statusRows = (await sql<{ status: string; n: number }>`select status, count(*)::int as n from pipeline_run group by status`.execute(t.systemDb)).rows;
    const runsDone = statusRows.find(r => r.status === 'done')?.n ?? 0;
    const editionsReady = (await sql<{ n: number }>`select count(*)::int as n from edition where period = ${yesterday} and kind = 'daily'`.execute(t.systemDb)).rows[0]!.n;
    if (runsDone !== workspaces || editionsReady !== workspaces) {
      const badSteps = (await sql<{ name: string; status: string; message: string }>`select name, status, message from pipeline_step
        where status in ('failed','skipped') and name in ('enrich','build') limit 5`.execute(t.systemDb)).rows;
      throw new Error(`not all runs finished: ${JSON.stringify(statusRows)}; editions ${editionsReady}; ${JSON.stringify(badSteps)}`);
    }
    const stored = (await sql<{ source_item_id: string; summaries: number; embeddings: number }>`
      select i.source_item_id,
        (select count(*)::int from enrichment e where e.item_id = i.id and e.kind = 'article_summary' and e.status = 'done') as summaries,
        (select count(*)::int from enrichment e where e.item_id = i.id and e.kind = 'embedding' and e.status = 'done') as embeddings
      from item i`.execute(t.systemDb)).rows;
    if (stored.length !== totalItems) throw new Error(`expected ${totalItems} items, found ${stored.length}`);
    if (stored.some(r => r.summaries !== 1 || r.embeddings !== 1)) {
      throw new Error(`shared items were not enriched exactly once: ${JSON.stringify(stored.filter(r => r.summaries !== 1 || r.embeddings !== 1).slice(0, 3))}`);
    }
    const summarize = (map: Map<number, number>) => {
      const values = Array.from({ length: totalItems }, (_, i) => map.get(i) ?? 0);
      return {
        min: Math.min(...values), max: Math.max(...values),
        average: values.reduce((a, b) => a + b, 0) / values.length,
        once: values.filter(v => v === 1).length,
      };
    };
    if (counters.chatPeak > chatConcurrency || counters.embeddingPeak > embeddingConcurrency) {
      throw new Error(`model concurrency cap exceeded: chat ${counters.chatPeak}/${chatConcurrency}, embedding ${counters.embeddingPeak}/${embeddingConcurrency}`);
    }
    if (peakConnections >= 40) throw new Error(`database connections peaked at ${peakConnections}, expected under 40`);
    return {
      concurrency, modelConcurrency: chatConcurrency, workspaces, feeds, items: totalItems, editionSeconds,
      chatCalls: counters.chatCalls, embeddingCalls: counters.embeddingCalls,
      chatInputs: counters.chatInputs, embeddingInputs: counters.embeddingInputs,
      chatByKind: Object.fromEntries([...counters.chatByKind.entries()].sort()),
      summaryPerItem: summarize(counters.chatByItem), embeddingPerItem: summarize(counters.embeddingByItem),
      peakChatRequests: counters.chatPeak, peakEmbeddingRequests: counters.embeddingPeak,
      peakDbConnections: peakConnections, runsDone, editionsReady,
    };
  } finally {
    if (monitor) clearInterval(monitor);
    if (jobs) await jobs.stop();
    await teardownTestDb(t);
  }
}

let feedServer: Awaited<ReturnType<typeof startFeedServer>> | undefined;
let modelServer: Awaited<ReturnType<typeof startModelServer>> | undefined;
const results: ScenarioResult[] = [];
try {
  if (!concurrencies.length) throw new Error('--concurrency needs at least one positive whole number');
  feedServer = await startFeedServer();
  modelServer = await startModelServer();
  console.log(`Load test: ${workspaces} workspaces, ${feeds} shared feeds x ${itemsPerFeed} items (${totalItems} shared items), ${subscriptions} subscriptions each, edition day ${yesterday}`);
  console.log(`Fakes on loopback: feeds ${feedServer.port}, models ${modelServer.url}; chat ${chatMs} ms, embedding ${embeddingMs} ms`);
  for (const concurrency of concurrencies) {
    const result = await runScenario(concurrency, feedServer, modelServer);
    results.push(result);
    console.log(JSON.stringify({ scenario: result.concurrency, ...result }));
  }
  console.log('Summary:');
  for (const r of results) {
    console.log(`  job concurrency ${r.concurrency} (model ${r.modelConcurrency}): ${r.editionSeconds.toFixed(1)} s to ${r.editionsReady} editions; ` +
      `chat calls ${r.chatCalls}, embedding calls ${r.embeddingCalls}; ` +
      `per shared item summary ${r.summaryPerItem.min}-${r.summaryPerItem.max} (${r.summaryPerItem.once}/${r.items} once), ` +
      `embedding ${r.embeddingPerItem.min}-${r.embeddingPerItem.max} (${r.embeddingPerItem.once}/${r.items} once); ` +
      `peak model requests chat ${r.peakChatRequests}, embedding ${r.peakEmbeddingRequests}; ` +
      `peak db connections ${r.peakDbConnections}`);
  }
} finally {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  if (modelServer) await modelServer.close();
  if (feedServer) await feedServer.close();
}
