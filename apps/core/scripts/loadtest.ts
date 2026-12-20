// Load test for many workspaces at once (issue #24). Not part of `pnpm test`.
//
//   pnpm loadtest [--workspaces 200] [--concurrency 16]
//                 [--chat-concurrency 4] [--embedding-concurrency 2]
//                 [--feeds 20] [--items-per-feed 10] [--subscriptions 5]
//                 [--chat-ms 1500] [--embedding-ms 300] [--feed-ms 20]
//                 [--shared-prefetch] [--prefetch-share 50]
//                 [--prefetch-chat-rpm 120] [--prefetch-embedding-rpm 120]
//                 [--day-steps 6]
//                 [--fast]   # short latencies for quick development runs
//
// Creates a scratch lf_test_* database, N workspaces with overlapping subscriptions to shared feeds
// (and shared Hacker News items with discussion themes) served by a loopback fake feed server and
// a loopback fake model server with realistic latency. One shared item always fails with invalid
// JSON and one fails with a 503 before succeeding, so negative caching and retries are exercised.
// Uncertain pairs are planted in the shared embeddings, so shared pair-answer caching is exercised.
// Each scenario runs the real pipeline and reports the wall time until every edition is ready,
// model calls per item and kind, peak concurrent model requests and server-side Postgres sessions.
// With --shared-prefetch the feature is on: feeds publish their items in steps through a compressed
// day, the background job polls and enriches them under its slot share and RPM budgets, and the
// workspace editions run as a burst at the end. The report splits model requests made by runs from
// those made by the background job and shows the background job's peak requests per minute.
// Everything is stopped and the scratch database is dropped at the end; only loopback fakes are used.
import { createServer, type Server } from 'node:http';
import { Client } from 'pg';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from '../test/helpers.ts';
import { readConfig, systemPoolSize } from '../src/config.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import { backgroundPeakRate, backgroundRequestCount, configureBackgroundModelLimits, configureModelConcurrency, resetBackgroundModelState } from '../src/models/concurrency.ts';
import { configureJobConcurrency } from '../src/enrich/claim.ts';
import { savePrefetchSettings } from '../src/prefetch/settings.ts';
import { sharedWaitingCount } from '../src/prefetch/runner.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { pollSource } from '../src/feeds/poll.ts';
import { ingestShared } from '../src/ingest.ts';
import { setSetting } from '../src/edition/settings.ts';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1]!;
  const equals = process.argv.find(a => a.startsWith(`--${name}=`));
  return equals ? equals.slice(name.length + 3) : fallback;
}
const hasFlag = (name: string) => process.argv.includes(`--${name}`);
const numberArg = (name: string, fallback: number) => {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} needs a number`);
  return value;
};
const fast = hasFlag('fast');
const workspaces = Math.max(1, Math.floor(numberArg('workspaces', 200)));
const concurrencies = arg('concurrency', '16').split(',').map(Number).filter(n => Number.isInteger(n) && n >= 1);
const feeds = Math.max(2, Math.floor(numberArg('feeds', 20)));
const itemsPerFeed = Math.max(3, Math.floor(numberArg('items-per-feed', 10)));
const subscriptions = Math.min(feeds, Math.max(2, Math.floor(numberArg('subscriptions', 5))));
const chatMs = numberArg('chat-ms', fast ? 30 : 1500);
const embeddingMs = numberArg('embedding-ms', fast ? 20 : 300);
const feedMs = numberArg('feed-ms', fast ? 5 : 20);
const chatConcurrencyArg = Math.max(1, Math.floor(numberArg('chat-concurrency', 4)));
const embeddingConcurrencyArg = Math.max(1, Math.floor(numberArg('embedding-concurrency', 2)));
const sharedPrefetchMode = hasFlag('shared-prefetch') || hasFlag('background');
const prefetchShare = Math.min(100, Math.max(0, Math.floor(numberArg('prefetch-share', 50))));
const prefetchChatRpm = Math.max(0, Math.floor(numberArg('prefetch-chat-rpm', 120)));
const prefetchEmbeddingRpm = Math.max(0, Math.floor(numberArg('prefetch-embedding-rpm', 120)));
const daySteps = Math.max(1, Math.floor(numberArg('day-steps', 6)));
const totalItems = feeds * itemsPerFeed;
const hnStories = 12;
const badIndex = totalItems - 1;
const flakyIndex = totalItems - 2;
// Shared uncertain pairs: feed k item 0 with feed k+1 item 0.
const pairFeeds: Array<[number, number]> = [];
for (let f = 0; f + 1 < feeds; f += 5) pairFeeds.push([f, f + 1]);
const pairDimBase = totalItems;
const themeDimBase = totalItems + pairFeeds.length * 2;
const dimension = themeDimBase + hnStories + 4;
const yesterday = (() => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 1)).toISOString().slice(0, 10);
})();

const markerPattern = /LOADTEST feed-\d+-item-\d+/g;
const themePattern = /Load theme \d+/g;
const hnCommentPattern = /HN-COMMENT-\d+/g;
const markerOf = (feed: number, item: number) => `LOADTEST feed-${feed}-item-${item}`;
const itemIndexOf = (marker: string): number | null => {
  const match = /feed-(\d+)-item-(\d+)/.exec(marker);
  if (!match) return null;
  const feed = Number(match[1]), item = Number(match[2]);
  if (feed < 0 || feed >= feeds || item < 0 || item >= itemsPerFeed) return null;
  return feed * itemsPerFeed + item;
};
const markerAt = (index: number) => markerOf(Math.floor(index / itemsPerFeed), index % itemsPerFeed);
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const closeServer = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

// ---------------------------------------------------------------- fake feed server
function publishedPerFeed(progress: number): number {
  return Math.min(itemsPerFeed, Math.max(0, Math.floor(itemsPerFeed * progress)));
}
function feedXml(feed: number, progress: number): string {
  const items = Array.from({ length: publishedPerFeed(progress) }, (_, item) => {
    const marker = markerOf(feed, item);
    // Keep every item well inside the background job's 48-hour window at any UTC hour.
    const hour = String(6 + ((item * 17) % 12)).padStart(2, '0');
    const body = `${marker} ${'A synthetic report about a small public library project, with invented figures and quotes from invented people. '.repeat(16)}`;
    return `<item><guid>${marker}</guid><title>Load test feed ${feed} story ${item}</title>
      <link>https://article.example.test/loadtest/f${feed}-i${item}</link>
      <pubDate>${new Date(`${yesterday}T${hour}:15:00.000Z`).toUTCString()}</pubDate>
      <description>${body}</description></item>`;
  }).join('\n');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Load test feed ${feed}</title>
    <link>https://loadtest-feed-${feed}.loadtest.example/</link>${items}</channel></rss>`;
}
async function startFeedServer(): Promise<{ port: number; setProgress: (progress: number) => void; close: () => Promise<void> }> {
  let progress = 1;
  const server = createServer(async (req, res) => {
    const match = /^\/feed-(\d+)\.xml$/.exec(req.url ?? '');
    if (!match) { res.statusCode = 404; res.end('not found'); return; }
    const feed = Number(match[1]);
    if (feed < 0 || feed >= feeds) { res.statusCode = 404; res.end('not found'); return; }
    await delay(feedMs);
    res.setHeader('content-type', 'application/rss+xml');
    res.end(feedXml(feed, progress));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port,
    setProgress: (next: number) => { progress = Math.max(0, Math.min(1, next)); },
    close: () => closeServer(server),
  };
}

// ---------------------------------------------------------------- fake model server and counters
interface Counters {
  chatCalls: number;
  embeddingCalls: number;
  chatActive: number;
  chatPeak: number;
  embeddingActive: number;
  embeddingPeak: number;
  chatByItem: Map<number, number>;
  embeddingByItem: Map<number, number>;
  chatByKind: Map<string, number>;
  discussionByMarker: Map<string, number>;
  themeByInput: Map<string, number>;
  storyPairCalls: Map<string, number>;
  flaky503: number;
}
function emptyCounters(): Counters {
  return { chatCalls: 0, embeddingCalls: 0, chatActive: 0, chatPeak: 0, embeddingActive: 0, embeddingPeak: 0,
    chatByItem: new Map(), embeddingByItem: new Map(), chatByKind: new Map(), discussionByMarker: new Map(),
    themeByInput: new Map(), storyPairCalls: new Map(), flaky503: 0 };
}
let counters = emptyCounters();
const basisVector = (index: number): number[] => {
  const vector = new Array<number>(dimension).fill(0);
  vector[index % dimension] = 1;
  return vector;
};
const vectorFor = (text: string): number[] => {
  const theme = text.match(themePattern)?.[0];
  if (theme) {
    const index = Number(/(\d+)/.exec(theme)![1]);
    return basisVector(themeDimBase + index);
  }
  const marker = (text.match(markerPattern) ?? [])[0];
  if (!marker) return basisVector(themeDimBase + hnStories);
  const index = itemIndexOf(marker);
  if (index === null) return basisVector(themeDimBase + hnStories);
  const feed = Math.floor(index / itemsPerFeed), item = index % itemsPerFeed;
  if (item === 0) {
    const pairIndex = pairFeeds.findIndex(([a, b]) => feed === a || feed === b);
    if (pairIndex >= 0) {
      const vector = new Array<number>(dimension).fill(0);
      const axis0 = pairDimBase + pairIndex * 2, axis1 = axis0 + 1;
      const sign = feed === pairFeeds[pairIndex]![0] ? 1 : -1;
      // In a small scenario the common HN vectors have a larger effect on day
      // centring. Reduce the shared component so this pair remains in the
      // uncertain band instead of becoming an automatic meaning match.
      const shared = totalItems < 10 ? 0.80 : 0.85;
      vector[axis0] = Math.sqrt(shared);
      vector[axis1] = sign * Math.sqrt(1 - shared);
      return vector;
    }
  }
  return basisVector(index);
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
        const kind = system.includes('You write concise, accurate summaries') ? 'article_summary'
          : system.includes('You summarise a Hacker News discussion') ? 'discussion_summary'
          : system.includes('You decide whether two news items') ? 'story_group' : 'other_chat';
        counters.chatByKind.set(kind, (counters.chatByKind.get(kind) ?? 0) + 1);
        if (kind === 'article_summary') {
          const markers = [...new Set(text.match(markerPattern) ?? [])];
          const index = markers.length ? itemIndexOf(markers[0]!) : null;
          if (index !== null) counters.chatByItem.set(index, (counters.chatByItem.get(index) ?? 0) + 1);
          if (index === badIndex) {
            await delay(Math.min(chatMs, 200));
            res.end(JSON.stringify({ choices: [{ message: { content: 'this is not json' } }] }));
            return;
          }
          if (index === flakyIndex && counters.flaky503 === 0) {
            counters.flaky503++;
            res.statusCode = 503;
            res.end('{"error":"temporarily unavailable"}');
            return;
          }
          await delay(chatMs);
          const marker = markers[0] ?? 'unknown';
          const content = JSON.stringify({ summary: `Synthetic summary for ${marker}.`, key_points: [`Point one for ${marker}.`], one_line: marker });
          res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }));
          return;
        }
        if (kind === 'discussion_summary') {
          const marker = (text.match(hnCommentPattern) ?? [])[0] ?? 'HN-COMMENT-0';
          counters.discussionByMarker.set(marker, (counters.discussionByMarker.get(marker) ?? 0) + 1);
          const index = Number(/(\d+)/.exec(marker)![1]);
          await delay(chatMs);
          const content = JSON.stringify({ narrative: `A synthetic discussion summary for ${marker}.`, themes: [`Load theme ${index}`],
            pushback: '', corrections: '', quotes: [] });
          res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 60, completion_tokens: 25 } }));
          return;
        }
        if (kind === 'story_group') {
          const markers = [...new Set(text.match(markerPattern) ?? [])].sort();
          const key = markers.join('|');
          counters.storyPairCalls.set(key, (counters.storyPairCalls.get(key) ?? 0) + 1);
          await delay(chatMs);
          res.end(JSON.stringify({ choices: [{ message: { content: '{"answer":"no"}' } }], usage: { prompt_tokens: 30, completion_tokens: 2 } }));
          return;
        }
        await delay(chatMs);
        res.end(JSON.stringify({ choices: [{ message: { content: '{"answer":"yes"}' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }));
      } finally { counters.chatActive--; }
      return;
    }
    if (req.url?.endsWith('/embeddings')) {
      counters.embeddingActive++;
      if (counters.embeddingActive > counters.embeddingPeak) counters.embeddingPeak = counters.embeddingActive;
      try {
        counters.embeddingCalls++;
        const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
        for (const text of inputs) {
          for (const marker of new Set(text.match(markerPattern) ?? [])) {
            const index = itemIndexOf(marker);
            if (index !== null) counters.embeddingByItem.set(index, (counters.embeddingByItem.get(index) ?? 0) + 1);
          }
          for (const theme of new Set(text.match(themePattern) ?? [])) {
            counters.themeByInput.set(theme, (counters.themeByInput.get(theme) ?? 0) + 1);
          }
        }
        await delay(embeddingMs);
        res.end(JSON.stringify({
          data: inputs.map((text, index) => ({ index, embedding: vectorFor(text) })),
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
  concurrency: number; chatConcurrency: number; embeddingConcurrency: number; background: boolean;
  workspaces: number; feeds: number; items: number; editionSeconds: number; backgroundPhaseSeconds: number;
  chatCalls: number; embeddingCalls: number; chatByKind: Record<string, number>;
  backgroundChatCalls: number; backgroundEmbeddingCalls: number;
  runChatCalls: number; runEmbeddingCalls: number;
  peakBackgroundChatRpm: number; peakBackgroundEmbeddingRpm: number;
  prefetchChatBudget: number; prefetchEmbeddingBudget: number;
  summaryDoneOnce: number; embeddingDoneOnce: number; badItemChatCalls: number; badItemStatus: string;
  flakyItemChatCalls: number; sharedPairsAsked: number; sharedPairDuplicates: number;
  discussionSummaryCalls: number; discussionItemsOnce: number; themeEmbeddings: number; themesOnce: number;
  peakChatRequests: number; peakEmbeddingRequests: number;
  peakSessions: number; peakActiveSessions: number; peakIdleInTransaction: number; peakWaitingOnLock: number;
  transactionsPerSecond: number; runsDone: number; editionsReady: number;
}

async function runScenario(concurrency: number, feedServer: Awaited<ReturnType<typeof startFeedServer>>,
  modelServer: Awaited<ReturnType<typeof startModelServer>>, background = false): Promise<ScenarioResult> {
  counters = emptyCounters();
  const chatConcurrency = chatConcurrencyArg;
  const embeddingConcurrency = embeddingConcurrencyArg;
  configureModelConcurrency({ chat: chatConcurrency, embedding: embeddingConcurrency });
  configureBackgroundModelLimits({ sharePercent: prefetchShare, rpmChat: prefetchChatRpm, rpmEmbedding: prefetchEmbeddingRpm });
  resetBackgroundModelState();
  feedServer.setProgress(background ? 1 / daySteps : 1);
  const t: TestDb = await setupTestDb({ systemPoolMax: systemPoolSize(concurrency) });
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  let monitor: NodeJS.Timeout | undefined;
  let monitorClient: Client | undefined;
  try {
    const sourceRows: Array<{ id: string; config: Record<string, unknown> }> = [];
    for (let feed = 0; feed < feeds; feed++) {
      const config = { url: `https://loadtest-feed-${feed}.loadtest.example/feed-${feed}.xml`, title: `Load test feed ${feed}`, consecutiveErrors: 0 };
      const row = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, config)
        values('rss', 'rss', ${`loadtest-feed-${feed}`}, 'shared', ${JSON.stringify(config)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
      sourceRows.push({ id: row.id, config });
    }
    const hnSource = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, config)
      values('hn', 'hacker-news', 'hn:front', 'shared', '{}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
    const hnItems: Array<Record<string, unknown>> = [];
    for (let i = 0; i < hnStories; i++) {
      const storyHour = String(6 + (i % 12)).padStart(2, '0');
      hnItems.push({
        sourcePlatform: 'hacker-news', sourceId: `hn-load-${i}`, type: 'note', title: `Load HN story ${i}`,
        url: `https://news.ycombinator.com/item?id=hn-load-${i}`,
        // Small scenarios otherwise have fewer than ten vectors: the grouping
        // algorithm correctly disables its centred meaning tier in that case.
        content: `An invented Hacker News text post number ${i} with a little context for the discussion.` +
          (totalItems < 10 ? ' Additional invented context for the discussion.'.repeat(16) : ''),
        published: `${yesterday}T${storyHour}:${String(i).padStart(2, '0')}:00.000Z`,
        engagement: { points: 100 - i, comments: 2, asOf: `${yesterday}T20:00:00.000Z` },
      });
      for (let j = 0; j < 2; j++) hnItems.push({
        sourcePlatform: 'hacker-news', sourceId: `hn-load-${i}-c${j}`, type: 'note',
        content: `HN-COMMENT-${i} A substantive invented comment number ${j} about the story.`,
        thread: { root: `hn-load-${i}`, parent: `hn-load-${i}` },
        engagement: { siblingRank: j + 1, asOf: `${yesterday}T20:00:00.000Z` },
      });
    }
    const hnResult = await ingestShared({ systemDb: t.systemDb, sourceId: hnSource, sourcePlatform: 'hacker-news', items: hnItems,
      listings: [{ key: `hn:front:${yesterday}`, entries: Array.from({ length: hnStories }, (_, i) => ({ sourceId: `hn-load-${i}`, rank: i + 1 })) }] });
    if (hnResult.rejected) throw new Error(`HN seed rejected ${hnResult.rejected} items: ${JSON.stringify(hnResult.errors.slice(0, 2))}`);
    await sql`insert into hn_fetch_claim(day, completed_at) values(${yesterday}, now())
      on conflict(day) do update set completed_at=now()`.execute(t.systemDb);
    const subscribers: Array<{ workspaceId: string; userId: string }> = [];
    for (let i = 0; i < workspaces; i++) {
      const ws = await createWorkspaceUser(t.systemDb, `Load workspace ${i}`, 'reader');
      await setSetting(t.systemDb, ws.workspaceId, 'edition.timezone', 'UTC');
      const feedIndexes = new Set<number>();
      for (let k = 0; k < subscriptions; k++) feedIndexes.add((i + k) % feeds);
      for (const feed of feedIndexes) {
        await sql`insert into subscription(workspace_id, source_id) values(${ws.workspaceId}, ${sourceRows[feed]!.id})
          on conflict do nothing`.execute(t.systemDb);
      }
      await sql`insert into subscription(workspace_id, source_id) values(${ws.workspaceId}, ${hnSource})
        on conflict do nothing`.execute(t.systemDb);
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
    // be on a hosted instance where shared feeds have been polled before the daily slot. With the
    // background job on, feeds publish in steps instead and the job polls them through the day.
    if (!background) {
      for (const source of sourceRows) await pollSource(t.systemDb, { id: source.id, config: source.config as never }, network);
      await sql`update source set ui_last_fetch_at = null, config = config - 'nextPollAt' - 'lastSuccessAt' where scope = 'shared'`.execute(t.systemDb);
    }
    const config = { ...readConfig(), db: t.config };
    const enrich = readEnrichConfig({
      LF_LLM_BASE_URL: modelServer.url, LF_LLM_MODEL: 'load-chat',
      LF_EMBEDDING_BASE_URL: modelServer.url, LF_EMBEDDING_MODEL: 'load-embedding', LF_WAYBACK_FALLBACK: 'false',
    });
    if (background) {
      await sql`insert into instance_setting(key, value) values ('feature.shared_prefetch', 'true'::jsonb)
        on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(t.systemDb);
      await savePrefetchSettings(t.systemDb, { modelSharePercent: prefetchShare, chatRpm: prefetchChatRpm, embeddingRpm: prefetchEmbeddingRpm }, null, {});
    }
    if (!background) for (const ws of subscribers) await requestRun(t.systemDb, ws.workspaceId, ws.userId, yesterday);

    // Connect the monitor to the maintenance database so its own polling does not inflate the
    // target database's session or transaction counts.
    monitorClient = new Client({
      host: t.config.host, port: t.config.port, database: 'postgres',
      user: t.config.admin.user, password: t.config.admin.password,
    });
    await monitorClient.connect();
    const transactionCount = async () => Number((await monitorClient!.query<{ x: string }>(
      'select xact_commit + xact_rollback as x from pg_stat_database where datname = $1', [t.name])).rows[0]!.x);
    let peakSessions = 0, peakActive = 0, peakIdleInTx = 0, peakWaiting = 0;
    const sampleSessions = async () => {
      const result = await monitorClient!.query<{ total: number; active: number; idle_tx: number; waiting: number }>(
        `select count(*)::int as total,
          count(*) filter (where state = 'active')::int as active,
          count(*) filter (where state like 'idle in transaction%')::int as idle_tx,
          count(*) filter (where wait_event_type = 'Lock')::int as waiting
         from pg_stat_activity
         where datname = $1 and usename in ('lf_system', 'lf_app')`, [t.name]);
      const row = result.rows[0]!;
      if (row.total > peakSessions) peakSessions = row.total;
      if (row.active > peakActive) peakActive = row.active;
      if (row.idle_tx > peakIdleInTx) peakIdleInTx = row.idle_tx;
      if (row.waiting > peakWaiting) peakWaiting = row.waiting;
    };
    let sampling = false;
    monitor = setInterval(() => {
      if (sampling) return;
      sampling = true;
      void sampleSessions().catch(() => {}).finally(() => { sampling = false; });
    }, 50);
    const txBefore = await transactionCount();
    const scenarioStarted = Date.now();
    let burstStarted: number;
    let backgroundPhaseSeconds = 0;
    if (!background) {
      burstStarted = Date.now();
      jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich, network }), true, enrich, { concurrency, network });
    } else {
      jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich, network }), true, enrich, { concurrency, network, prefetchIdleMs: 50, pollIntervalMs: 100 });
      const dayDeadline = scenarioStarted + 600_000;
      for (let step = 1; step <= daySteps; step++) {
        feedServer.setProgress(step / daySteps);
        await sql`update source set ui_last_fetch_at = null,
          config = config || '{"nextPollAt":"1970-01-01T00:00:00.000Z"}'::jsonb
          where scope = 'shared' and kind = 'rss'`.execute(t.systemDb);
        const expected = feeds * publishedPerFeed(step / daySteps);
        for (;;) {
          const ingested = (await sql<{ n: number }>`select count(*)::int as n from item where source_item_id like 'LOADTEST %'`.execute(t.systemDb)).rows[0]!.n;
          const waiting = await sharedWaitingCount(t.systemDb);
          if (ingested >= expected && waiting === 0) break;
          if (Date.now() > dayDeadline) throw new Error(`background day timed out at step ${step}/${daySteps}: ${ingested}/${expected} feed items ingested, ${waiting} waiting`);
          await delay(100);
        }
      }
      backgroundPhaseSeconds = (Date.now() - scenarioStarted) / 1000;
      burstStarted = Date.now();
      for (const ws of subscribers) await requestRun(t.systemDb, ws.workspaceId, ws.userId, yesterday);
    }
    const deadline = burstStarted + 600_000;
    for (;;) {
      const statuses = (await sql<{ status: string; n: number }>`select status, count(*)::int as n from pipeline_run group by status`.execute(t.systemDb)).rows;
      const active = statuses.filter(s => ['queued', 'running', 'cancelling'].includes(s.status)).reduce((n, s) => n + s.n, 0);
      const editions = (await sql<{ n: number }>`select count(*)::int as n from edition where period = ${yesterday} and kind = 'daily'`.execute(t.systemDb)).rows[0]!.n;
      if (active === 0 && editions === workspaces) break;
      if (Date.now() > deadline) throw new Error(`load test timed out after ${concurrency}-concurrency: ${active} active runs, ${editions} editions`);
      await delay(100);
    }
    const editionSeconds = (Date.now() - burstStarted) / 1000;
    const scenarioSeconds = (Date.now() - scenarioStarted) / 1000;
    clearInterval(monitor); monitor = undefined;
    const transactionsPerSecond = Math.round((await transactionCount() - txBefore) / Math.max(0.001, scenarioSeconds));
    await sampleSessions();
    const statusRows = (await sql<{ status: string; n: number }>`select status, count(*)::int as n from pipeline_run group by status`.execute(t.systemDb)).rows;
    const runsDone = statusRows.find(r => r.status === 'done')?.n ?? 0;
    const editionsReady = (await sql<{ n: number }>`select count(*)::int as n from edition where period = ${yesterday} and kind = 'daily'`.execute(t.systemDb)).rows[0]!.n;
    if (runsDone !== workspaces || editionsReady !== workspaces) {
      const badSteps = (await sql<{ name: string; status: string; message: string }>`select name, status, message from pipeline_step
        where status in ('failed','skipped') and name in ('enrich','build') limit 5`.execute(t.systemDb)).rows;
      throw new Error(`not all runs finished: ${JSON.stringify(statusRows)}; editions ${editionsReady}; ${JSON.stringify(badSteps)}`);
    }
    const stored = (await sql<{ source_item_id: string; summaries_done: number; summaries_failed: number; summary_error: string | null; embeddings_done: number }>`
      select i.source_item_id,
        (select count(*)::int from enrichment e where e.item_id = i.id and e.kind = 'article_summary' and e.status = 'done') as summaries_done,
        (select count(*)::int from enrichment e where e.item_id = i.id and e.kind = 'article_summary' and e.status = 'failed') as summaries_failed,
        (select e.error from enrichment e where e.item_id = i.id and e.kind = 'article_summary' and e.status = 'failed' order by e.updated_at desc limit 1) as summary_error,
        (select count(*)::int from enrichment e where e.item_id = i.id and e.kind = 'embedding' and e.status = 'done') as embeddings_done
      from item i where i.source_item_id like 'LOADTEST %'`.execute(t.systemDb)).rows;
    if (stored.length !== totalItems) throw new Error(`expected ${totalItems} shared feed items, found ${stored.length}`);
    let summaryDoneOnce = 0, embeddingDoneOnce = 0, badItemStatus = 'missing', badItemChatCalls = 0;
    for (const row of stored) {
      const index = itemIndexOf(row.source_item_id)!;
      if (index === badIndex) {
        badItemChatCalls = counters.chatByItem.get(index) ?? 0;
        badItemStatus = row.summaries_failed === 1 ? `failed:${row.summary_error}` : `unexpected(${row.summaries_done}/${row.summaries_failed})`;
        if (row.summaries_failed !== 1 || row.summaries_done !== 0 || row.embeddings_done !== 0) {
          throw new Error(`the failing shared item was not negative-cached cleanly: ${JSON.stringify(row)}`);
        }
        if (badItemChatCalls !== 2) throw new Error(`the deterministic failure was called ${badItemChatCalls} times, expected 2 (one invalid-JSON pair)`);
      } else {
        if (row.summaries_done !== 1 || row.embeddings_done !== 1) {
          throw new Error(`shared item ${row.source_item_id} was not enriched exactly once: ${JSON.stringify(row)}`);
        }
        const expectedChat = index === flakyIndex ? 2 : 1;
        if ((counters.chatByItem.get(index) ?? 0) !== expectedChat) throw new Error(`summary for ${row.source_item_id} called ${counters.chatByItem.get(index)} times, expected ${expectedChat}`);
        if ((counters.embeddingByItem.get(index) ?? 0) !== 1) throw new Error(`embedding for ${row.source_item_id} called ${counters.embeddingByItem.get(index)} times`);
        summaryDoneOnce++;
        embeddingDoneOnce++;
      }
    }
    const flakyItemChatCalls = counters.chatByItem.get(flakyIndex) ?? 0;
    if (flakyItemChatCalls !== 2 || counters.flaky503 !== 1) {
      throw new Error(`the flaky shared item saw ${flakyItemChatCalls} chat calls and ${counters.flaky503} 503s, expected 2 and 1`);
    }
    const pairCounts = [...counters.storyPairCalls.values()];
    const sharedPairsAsked = pairCounts.length;
    const sharedPairDuplicates = pairCounts.filter(n => n > 1).length;
    if (sharedPairsAsked === 0) {
      const details = await sql`select trace->'grouping' as grouping from edition limit 1`.execute(t.systemDb);
      throw new Error(`no shared uncertain pair reached the model: ${JSON.stringify(details.rows)}`);
    }
    if (sharedPairDuplicates > 0) throw new Error(`shared pair questions were repeated: ${JSON.stringify([...counters.storyPairCalls])}`);
    const discussionValues = Array.from({ length: hnStories }, (_, i) => counters.discussionByMarker.get(`HN-COMMENT-${i}`) ?? 0);
    const discussionItemsOnce = discussionValues.filter(n => n === 1).length;
    if (discussionItemsOnce !== hnStories) throw new Error(`discussion summaries were not once per shared HN item: ${JSON.stringify(discussionValues)}`);
    const themeValues = Array.from({ length: hnStories }, (_, i) => counters.themeByInput.get(`Load theme ${i}`) ?? 0);
    const themesOnce = themeValues.filter(n => n === 1).length;
    if (themesOnce !== hnStories) throw new Error(`shared themes were not embedded once: ${JSON.stringify(themeValues)}`);
    if (counters.chatPeak > chatConcurrency || counters.embeddingPeak > embeddingConcurrency) {
      throw new Error(`model concurrency cap exceeded: chat ${counters.chatPeak}/${chatConcurrency}, embedding ${counters.embeddingPeak}/${embeddingConcurrency}`);
    }
    if (peakSessions >= 40) throw new Error(`Postgres sessions peaked at ${peakSessions}, expected under 40`);
    const backgroundChatCalls = backgroundRequestCount('chat');
    const backgroundEmbeddingCalls = backgroundRequestCount('embedding');
    const peakBackgroundChatRpm = backgroundPeakRate('chat');
    const peakBackgroundEmbeddingRpm = backgroundPeakRate('embedding');
    const runChatCalls = counters.chatCalls - backgroundChatCalls;
    const runEmbeddingCalls = counters.embeddingCalls - backgroundEmbeddingCalls;
    return {
      concurrency, chatConcurrency, embeddingConcurrency, background, workspaces, feeds, items: totalItems,
      editionSeconds, backgroundPhaseSeconds,
      chatCalls: counters.chatCalls, embeddingCalls: counters.embeddingCalls,
      chatByKind: Object.fromEntries([...counters.chatByKind.entries()].sort()),
      backgroundChatCalls, backgroundEmbeddingCalls, runChatCalls, runEmbeddingCalls,
      peakBackgroundChatRpm, peakBackgroundEmbeddingRpm,
      prefetchChatBudget: prefetchChatRpm, prefetchEmbeddingBudget: prefetchEmbeddingRpm,
      summaryDoneOnce, embeddingDoneOnce, badItemChatCalls, badItemStatus, flakyItemChatCalls,
      sharedPairsAsked, sharedPairDuplicates, discussionSummaryCalls: valuesSum(discussionValues),
      discussionItemsOnce, themeEmbeddings: valuesSum(themeValues), themesOnce,
      peakChatRequests: counters.chatPeak, peakEmbeddingRequests: counters.embeddingPeak,
      peakSessions, peakActiveSessions: peakActive, peakIdleInTransaction: peakIdleInTx, peakWaitingOnLock: peakWaiting,
      transactionsPerSecond, runsDone, editionsReady,
    };
  } finally {
    if (monitor) clearInterval(monitor);
    if (jobs) await jobs.stop();
    if (monitorClient) await monitorClient.end().catch(() => {});
    resetBackgroundModelState();
    configureJobConcurrency(1);
    await teardownTestDb(t);
  }
}
const valuesSum = (values: number[]) => values.reduce((a, b) => a + b, 0);

let feedServer: Awaited<ReturnType<typeof startFeedServer>> | undefined;
let modelServer: Awaited<ReturnType<typeof startModelServer>> | undefined;
const results: ScenarioResult[] = [];
try {
  if (!concurrencies.length) throw new Error('--concurrency needs at least one positive whole number');
  feedServer = await startFeedServer();
  modelServer = await startModelServer();
  console.log(`Load test: ${workspaces} workspaces, ${feeds} shared feeds x ${itemsPerFeed} items (${totalItems} feed items), ${subscriptions} subscriptions each, ${hnStories} shared HN stories, edition day ${yesterday}; background job ${sharedPrefetchMode ? `on (share ${prefetchShare}%, chat ${prefetchChatRpm}/min, embedding ${prefetchEmbeddingRpm}/min, ${daySteps} day steps)` : 'off'}`);
  console.log(`Fakes on loopback: feeds ${feedServer.port}, models ${modelServer.url}; chat ${chatMs} ms (${chatConcurrencyArg} slots), embedding ${embeddingMs} ms (${embeddingConcurrencyArg} slots)`);
  for (const concurrency of concurrencies) {
    const result = await runScenario(concurrency, feedServer, modelServer, sharedPrefetchMode);
    results.push(result);
    console.log(JSON.stringify({ scenario: result.concurrency, ...result }));
  }
  console.log('Summary:');
  for (const r of results) {
    console.log(`  job concurrency ${r.concurrency} (model chat ${r.chatConcurrency}, embedding ${r.embeddingConcurrency}; background ${r.background ? 'on' : 'off'}): ${r.editionSeconds.toFixed(1)} s to ${r.editionsReady} editions` +
      (r.background ? ` after a ${r.backgroundPhaseSeconds.toFixed(1)} s compressed day` : '') + `; ` +
      `background model requests chat ${r.backgroundChatCalls} (peak ${r.peakBackgroundChatRpm}/min of ${r.prefetchChatBudget}/min), embedding ${r.backgroundEmbeddingCalls} (peak ${r.peakBackgroundEmbeddingRpm}/min of ${r.prefetchEmbeddingBudget}/min); ` +
      `run model requests chat ${r.runChatCalls}, embedding ${r.runEmbeddingCalls}; ` +
      `all chat ${JSON.stringify(r.chatByKind)}, all embedding requests ${r.embeddingCalls}; ` +
      `shared items summary once ${r.summaryDoneOnce}/${r.items - 1}, embedding once ${r.embeddingDoneOnce}/${r.items - 1}; ` +
      `bad item calls ${r.badItemChatCalls} (${r.badItemStatus}), flaky item calls ${r.flakyItemChatCalls}; ` +
      `shared pairs once ${r.sharedPairsAsked} (duplicates ${r.sharedPairDuplicates}), HN summaries once ${r.discussionItemsOnce}/${hnStories}, themes once ${r.themesOnce}/${hnStories}; ` +
      `peak model requests chat ${r.peakChatRequests}, embedding ${r.peakEmbeddingRequests}; ` +
      `peak server sessions ${r.peakSessions} (active ${r.peakActiveSessions}, idle-in-tx ${r.peakIdleInTransaction}, waiting-lock ${r.peakWaitingOnLock}); ` +
      `transactions ${r.transactionsPerSecond}/s`);
  }
} finally {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  configureJobConcurrency(1);
  if (modelServer) await modelServer.close();
  if (feedServer) await feedServer.close();
}
