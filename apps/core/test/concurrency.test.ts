import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { parsePositiveInt, readConfig, systemPoolSize } from '../src/config.ts';
import { requestRun, cancelRun, workspaceQueue, REEMBED_QUEUE } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { requestProposals } from '../src/interests/jobs.ts';
import { requestReembed, runReembedJob } from '../src/models/reembed.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { configureModelConcurrency } from '../src/models/concurrency.ts';
import { configureJobConcurrency, withWorkClaim } from '../src/enrich/claim.ts';
import { inputHash } from '../src/enrich/hash.ts';
import { storyEmbeddingInput } from '../src/enrich/embedding.ts';
import { checkChat } from '../src/models/check.ts';
import { chatLlm } from '../src/enrich/llm.ts';
import { embedOnce, ensureStoryQueryEmbeddings, ensureThemeEmbeddings } from '../src/enrich/embedding.ts';
import { ingestSource } from '../src/ingest.ts';
import { waitFor, enrichFor } from './run-fixtures.ts';

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const closeServer = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

test('job and model concurrency settings parse with unchanged defaults and a matching system pool', () => {
  const base = readConfig({});
  assert.equal(base.jobConcurrency, 1);
  assert.equal(base.modelConcurrencyChat, 1);
  assert.equal(base.modelConcurrencyEmbedding, 1);
  const tuned = readConfig({ LF_JOB_CONCURRENCY: '16', LF_MODEL_CONCURRENCY_CHAT: '8', LF_MODEL_CONCURRENCY_EMBEDDING: '4' });
  assert.deepEqual([tuned.jobConcurrency, tuned.modelConcurrencyChat, tuned.modelConcurrencyEmbedding], [16, 8, 4]);
  for (const bad of ['0', '-2', 'lots', '1.5']) {
    assert.equal(readConfig({ LF_JOB_CONCURRENCY: bad }).jobConcurrency, 1, bad);
    assert.equal(readConfig({ LF_MODEL_CONCURRENCY_CHAT: bad }).modelConcurrencyChat, 1, bad);
  }
  assert.equal(parsePositiveInt('4', 1), 4);
  assert.equal(systemPoolSize(1), 10);
  assert.equal(systemPoolSize(4), 14);
  assert.equal(systemPoolSize(16), 38);
  assert.notEqual(workspaceQueue('a'), workspaceQueue('b'));
  assert.equal(REEMBED_QUEUE, 'reembed');
});

test('one workspace runs its steps and other jobs serially while different workspaces run in parallel', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const a = await createWorkspaceUser(t.systemDb, 'Queue A', 'reader');
    const b = await createWorkspaceUser(t.systemDb, 'Queue B', 'reader');
    let inFlight = 0;
    let peak = 0;
    const active = new Map<string, number>();
    let overlap = false;
    let started = 0;
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>(resolve => { releaseBoth = resolve; });
    const orderA: string[] = [];
    const enter = (ws: string, label: string) => {
      inFlight++;
      if (inFlight > peak) peak = inFlight;
      const count = (active.get(ws) ?? 0) + 1;
      active.set(ws, count);
      if (count > 1) overlap = true;
      if (ws === a.workspaceId) orderA.push(`${label}:start`);
      started++;
      if (started >= 2) releaseBoth();
    };
    const leave = (ws: string, label: string) => {
      if (ws === a.workspaceId) orderA.push(`${label}:end`);
      active.set(ws, (active.get(ws) ?? 1) - 1);
      inFlight--;
    };
    jobs = await startJobs(t.systemPool, t.systemDb, {
      feeds: async ctx => {
        const ws = ctx.run.workspace_id;
        enter(ws, 'feeds');
        try {
          await Promise.race([bothStarted, delay(3000)]);
          await delay(40);
          return { message: 'Polled.' };
        } finally { leave(ws, 'feeds'); }
      },
      build: async ctx => {
        const ws = ctx.run.workspace_id;
        enter(ws, 'build');
        try {
          await delay(30);
          return { message: 'Built.' };
        } finally { leave(ws, 'build'); }
      },
    }, true, undefined, { concurrency: 4 });
    const runA = await requestRun(t.systemDb, a.workspaceId, a.userId, '2026-03-01', ['feeds', 'build']);
    const runB = await requestRun(t.systemDb, b.workspaceId, b.userId, '2026-03-01', ['feeds', 'build']);
    const proposal = await requestProposals(t.systemDb, a.workspaceId, a.userId);
    const queued = (await sql<{ identifier: string; queue_name: string | null }>`
      select t.identifier, q.queue_name from graphile_worker._private_jobs j
      join graphile_worker._private_tasks t on t.id = j.task_id
      left join graphile_worker._private_job_queues q on q.id = j.job_queue_id
      where j.key in (${`pipeline:${runA.id}:feeds`}, ${`pipeline:${runB.id}:feeds`}, ${`interests:${proposal.id}`})
      order by j.key`.execute(t.systemDb)).rows;
    assert.deepEqual(queued.map(r => r.queue_name).sort(), [workspaceQueue(a.workspaceId), workspaceQueue(a.workspaceId), workspaceQueue(b.workspaceId)].sort());
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id in (${runA.id}, ${runB.id})`.execute(t.systemDb)).rows.map(r => r.status),
      statuses => statuses.length === 2 && statuses.every(s => s === 'done'),
    );
    await waitFor(
      async () => (await sql<{ status: string }>`select status from interest_job where id = ${proposal.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status !== 'queued' && status !== 'running',
    );
    assert.ok(peak >= 2, `expected workspaces to overlap (peak=${peak})`);
    assert.equal(overlap, false, 'steps and jobs of one workspace never overlap');
    assert.deepEqual(orderA, ['feeds:start', 'feeds:end', 'build:start', 'build:end']);
    await jobs.stop();
    jobs = undefined;
    await requestReembed(t.systemDb, a.userId, 'test-model');
    const reembedQueue = (await sql<{ queue_name: string }>`
      select q.queue_name from graphile_worker._private_jobs j
      join graphile_worker._private_job_queues q on q.id = j.job_queue_id
      join graphile_worker._private_tasks t on t.id = j.task_id
      where t.identifier = 'reembed'`.execute(t.systemDb)).rows[0]?.queue_name;
    assert.equal(reembedQueue, REEMBED_QUEUE);
  } finally {
    if (jobs) await jobs.stop();
    configureJobConcurrency(1);
    await teardownTestDb(t);
  }
});

test('two workspaces sharing items enrich each shared item once with concurrency above one', { timeout: 30_000 }, async () => {
  configureModelConcurrency({ chat: 2, embedding: 2 });
  const calls = { chat: 0, embeddingInputs: 0 };
  const chatMarkers: string[] = [];
  const embeddingMarkers: string[] = [];
  let activeChat = 0, activeEmbedding = 0;
  const markerPattern = /SHARED-[a-z0-9-]+/g;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      activeChat++;
      try {
        calls.chat++;
        const messages = (body.messages ?? []) as Array<{ content?: string }>;
        const text = messages.map(m => m.content ?? '').join('\n');
        const marker = text.match(markerPattern)?.[0] ?? 'unknown';
        chatMarkers.push(marker);
        await delay(70);
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: `Summary of ${marker}.`, one_line: marker, key_points: [] }) } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      } finally { activeChat--; }
      return;
    }
    if (req.url?.endsWith('/embeddings')) {
      activeEmbedding++;
      try {
        const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
        calls.embeddingInputs += inputs.length;
        for (const text of inputs) embeddingMarkers.push(text.match(markerPattern)?.[0] ?? 'unknown');
        await delay(70);
        res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0, 0] })), usage: { prompt_tokens: inputs.length } }));
      } finally { activeEmbedding--; }
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const a = await createWorkspaceUser(t.systemDb, 'Shared A', 'reader');
    const b = await createWorkspaceUser(t.systemDb, 'Shared B', 'reader');
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('rss','rss','shared-concurrency','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    for (const ws of [a, b]) await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
    const item = (n: number) => ({
      sourcePlatform: 'rss', sourceId: `shared-${n}`, type: 'article', title: `Shared story ${n}`,
      url: `https://article.example.test/shared-${n}`, published: '2026-03-01T12:00:00.000Z',
      content: `SHARED-${n} ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`,
    });
    const ingested = await ingestSource(t.systemDb, sourceId, [item(0), item(1)]);
    assert.equal(ingested.accepted, 2);
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 2 });
    const [runA, runB] = await Promise.all([
      requestRun(t.systemDb, a.workspaceId, a.userId, '2026-03-01', ['enrich', 'build']),
      requestRun(t.systemDb, b.workspaceId, b.userId, '2026-03-01', ['enrich', 'build']),
    ]);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id in (${runA.id}, ${runB.id})`.execute(t.systemDb)).rows.map(r => r.status),
      statuses => statuses.length === 2 && statuses.every(s => s === 'done'),
      25_000,
    );
    assert.equal(calls.chat, 2, 'one summary call per shared item across both workspaces');
    assert.deepEqual(chatMarkers.sort(), ['SHARED-0', 'SHARED-1']);
    assert.equal(calls.embeddingInputs, 2, 'one embedding input per shared item across both workspaces');
    assert.deepEqual(embeddingMarkers.sort(), ['SHARED-0', 'SHARED-1']);
    assert.ok(activeChat <= 2 && activeEmbedding <= 2);
    const rows = (await sql<{ kind: string; status: string; n: number }>`select kind, status, count(*)::int as n from enrichment
      where kind in ('article_text','article_summary','embedding') group by kind, status order by kind`.execute(t.systemDb)).rows;
    assert.deepEqual(rows, [
      { kind: 'article_summary', status: 'done', n: 2 },
      { kind: 'article_text', status: 'done', n: 2 },
      { kind: 'embedding', status: 'done', n: 2 },
    ]);
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('model concurrency caps hold for chat and embeddings and a waiting call honours abort', { timeout: 30_000 }, async () => {
  let activeChat = 0, peakChat = 0, activeEmbedding = 0, peakEmbedding = 0;
  let chatDelay = 80;
  let firstStarted!: () => void;
  let onFirstStarted = new Promise<void>(resolve => { firstStarted = resolve; });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/chat/completions')) {
      activeChat++;
      if (activeChat > peakChat) peakChat = activeChat;
      firstStarted();
      try {
        await delay(chatDelay);
        res.end(JSON.stringify({ choices: [{ message: { content: '{"answer":"yes"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      } finally { activeChat--; }
      return;
    }
    if (req.url?.endsWith('/embeddings')) {
      activeEmbedding++;
      if (activeEmbedding > peakEmbedding) peakEmbedding = activeEmbedding;
      try {
        await delay(80);
        const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
        res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }));
      } finally { activeEmbedding--; }
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  try {
    configureModelConcurrency({ chat: 2, embedding: 3 });
    const cfg = { baseUrl: url, model: 'test-chat' };
    await Promise.all(Array.from({ length: 6 }, () => chatLlm(cfg, [{ role: 'user', content: 'question' }])));
    assert.equal(peakChat, 2, 'chat cap of 2 holds');
    await Promise.all(Array.from({ length: 8 }, () => embedOnce({ baseUrl: url, model: 'test-embedding' }, ['input'])));
    assert.equal(peakEmbedding, 3, 'embedding cap of 3 holds');

    configureModelConcurrency({ chat: 1, embedding: 1 });
    chatDelay = 400;
    onFirstStarted = new Promise<void>(resolve => { firstStarted = resolve; });
    const first = chatLlm(cfg, [{ role: 'user', content: 'slow first' }]);
    await onFirstStarted;
    const controller = new AbortController();
    const second = chatLlm(cfg, [{ role: 'user', content: 'waiting second' }], { signal: controller.signal });
    await delay(40);
    const started = Date.now();
    controller.abort();
    await assert.rejects(second, error => error instanceof Error || (error as { name?: string })?.name === 'AbortError');
    assert.ok(Date.now() - started < 250, 'the waiting call stopped promptly');
    await first;
    assert.equal(peakChat, 2, 'the abort did not start a third concurrent chat request');
  } finally {
    await closeServer(server);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('fair scheduling: a workspace with 300 feeds does not hold up other workspaces editions', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const slow = await createWorkspaceUser(t.systemDb, 'Many feeds', 'reader');
    const fast1 = await createWorkspaceUser(t.systemDb, 'Small one', 'reader');
    const fast2 = await createWorkspaceUser(t.systemDb, 'Small two', 'reader');
    const built: string[] = [];
    jobs = await startJobs(t.systemPool, t.systemDb, {
      feeds: async ctx => {
        if (ctx.run.workspace_id === slow.workspaceId) {
          for (let i = 0; i < 300; i++) {
            await ctx.check();
            await delay(2);
          }
          return { message: 'Polled 300 feeds.' };
        }
        await delay(20);
        return { message: 'Polled.' };
      },
      build: async ctx => {
        await delay(10);
        built.push(ctx.run.workspace_id);
        return { message: 'Built.' };
      },
    }, true, undefined, { concurrency: 2 });
    const runs = await Promise.all([slow, fast1, fast2].map(ws => requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-03-02', ['feeds', 'build'])));
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id = any(${runs.map(r => r.id)}::uuid[])`.execute(t.systemDb)).rows.map(r => r.status),
      statuses => statuses.length === 3 && statuses.every(s => s === 'done'),
      25_000,
    );
    assert.equal(built.length, 3);
    assert.equal(built[built.length - 1], slow.workspaceId, 'the 300-feed workspace finishes after the small ones');
    assert.deepEqual(built.slice(0, 2).sort(), [fast1.workspaceId, fast2.workspaceId].sort());
  } finally {
    if (jobs) await jobs.stop();
    configureJobConcurrency(1);
    await teardownTestDb(t);
  }
});


test('Stop aborts a run waiting for a model slot', { timeout: 30_000 }, async () => {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  let chatCalls = 0;
  let firstCall!: () => void;
  const firstStarted = new Promise<void>(resolve => { firstCall = resolve; });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    if (req.url?.endsWith('/chat/completions')) {
      chatCalls++;
      firstCall();
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 5000);
        res.on('close', () => { clearTimeout(timer); resolve(); });
      });
      if (!res.destroyed && !res.writableEnded) res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'Late.', one_line: 'Late.', key_points: [] }) } }] }));
      return;
    }
    if (req.url?.endsWith('/embeddings')) return res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const workspaces = [await createWorkspaceUser(t.systemDb, 'Stop A', 'reader'), await createWorkspaceUser(t.systemDb, 'Stop B', 'reader')];
    for (const [index, ws] of workspaces.entries()) {
      const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
        values('rss','rss',${`personal-${index}`},'personal',${ws.workspaceId},'{}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
      await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
      const ingested = await ingestSource(t.systemDb, sourceId, [{
        sourcePlatform: 'rss', sourceId: `stop-${index}`, type: 'article', title: `Stop story ${index}`,
        url: `https://article.example.test/stop-${index}`, published: '2026-03-03T12:00:00.000Z',
        content: `STOP-${index} ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`,
      }]);
      assert.equal(ingested.accepted, 1);
    }
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 2 });
    const runA = await requestRun(t.systemDb, workspaces[0]!.workspaceId, workspaces[0]!.userId, '2026-03-03', ['enrich']);
    await firstStarted;
    const runB = await requestRun(t.systemDb, workspaces[1]!.workspaceId, workspaces[1]!.userId, '2026-03-03', ['enrich']);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_step where run_id=${runB.id} and name='enrich'`.execute(t.systemDb)).rows[0]?.status,
      status => status === 'running',
      10_000,
    );
    await delay(150);
    const started = Date.now();
    await cancelRun(t.systemDb, workspaces[1]!.workspaceId, runB.id);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${runB.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'cancelled',
      10_000,
    );
    assert.ok(Date.now() - started < 1500, 'the run waiting for the model slot stopped promptly');
    assert.equal(chatCalls, 1, 'the waiting run never reached the model');
    await cancelRun(t.systemDb, workspaces[0]!.workspaceId, runA.id);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${runA.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'cancelled',
      10_000,
    );
    assert.equal(chatCalls, 1, 'cancelling the holder afterwards did not start the cancelled waiter');
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('shared theme embeddings are claimed so two workspaces call the model once', { timeout: 30_000 }, async () => {
  configureJobConcurrency(2);
  configureModelConcurrency({ chat: 1, embedding: 2 });
  const inputs: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/embeddings')) {
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const list = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      inputs.push(...list);
      await delay(80);
      return res.end(JSON.stringify({ data: list.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }));
    }
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  try {
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('hn','hacker-news','hn:theme-claim','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'hacker-news', sourceId: 'theme-story', type: 'article', title: 'Theme story',
      url: 'https://article.example.test/theme', published: '2026-03-01T12:00:00.000Z',
      engagement: { points: 1, comments: 0, asOf: '2026-03-02T00:00:00.000Z' },
    }]);
    const itemId = (await sql<{ id: string }>`select id from item where source_item_id = 'theme-story'`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
      values(${itemId},'discussion_summary','h','v3','test-chat','done',${JSON.stringify({ themes: ['Shared theme'] })}::jsonb)`.execute(t.systemDb);
    const config = enrichFor(`http://127.0.0.1:${port}/v1`);
    const [a, b] = await Promise.all([
      ensureThemeEmbeddings(t.systemDb, ['Shared theme'], config),
      ensureThemeEmbeddings(t.systemDb, ['Shared theme'], config),
    ]);
    assert.equal(inputs.length, 1, 'the shared theme was embedded once');
    assert.deepEqual(a.get('shared theme'), [1, 0, 0]);
    assert.deepEqual(b.get('shared theme'), [1, 0, 0]);
    const rows = (await sql<{ n: number }>`select count(*)::int as n from theme_embedding where theme_norm = 'shared theme'`.execute(t.systemDb)).rows[0]!;
    assert.equal(rows.n, 1);
  } finally {
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('fair scheduling takes ready work round-robin across workspaces at one slot', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const workspaces = [
      await createWorkspaceUser(t.systemDb, 'Round robin A', 'reader'),
      await createWorkspaceUser(t.systemDb, 'Round robin B', 'reader'),
      await createWorkspaceUser(t.systemDb, 'Round robin C', 'reader'),
    ];
    const label = new Map(workspaces.map((ws, i) => [ws.workspaceId, String.fromCharCode(65 + i)]));
    const order: string[] = [];
    const step = (name: string) => async (ctx: { run: { workspace_id: string } }) => {
      await delay(5);
      order.push(`${label.get(ctx.run.workspace_id)}.${name}`);
      return { message: 'ok' };
    };
    const runs: Array<{ id: string }> = [];
    for (const ws of workspaces) {
      runs.push(await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-03-05', ['feeds', 'enrich', 'build']));
      await delay(15);
    }
    jobs = await startJobs(t.systemPool, t.systemDb, { feeds: step('feeds'), enrich: step('enrich'), build: step('build') },
      true, undefined, { concurrency: 1 });
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id = any(${runs.map(r => r.id)}::uuid[])`.execute(t.systemDb)).rows.map(r => r.status),
      statuses => statuses.length === 3 && statuses.every(s => s === 'done'),
      20_000,
    );
    assert.deepEqual(order, ['A.feeds', 'B.feeds', 'C.feeds', 'A.enrich', 'B.enrich', 'C.enrich', 'A.build', 'B.build', 'C.build']);
  } finally {
    if (jobs) await jobs.stop();
    configureJobConcurrency(1);
    await teardownTestDb(t);
  }
});

test('Stop on the shared claim holder hands the work to the waiting workspace', { timeout: 30_000 }, async () => {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  let calls = 0;
  let firstCall!: () => void;
  const firstStarted = new Promise<void>(resolve => { firstCall = resolve; });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      calls++;
      const mine = calls;
      firstCall();
      const text = ((body.messages ?? []) as Array<{ content?: string }>).map(m => m.content ?? '').join('\n');
      const marker = /HOLDER-[a-z0-9-]+/.exec(text)?.[0] ?? 'unknown';
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, mine === 1 ? 2000 : 30);
        res.on('close', () => { clearTimeout(timer); resolve(); });
      });
      if (!res.destroyed && !res.writableEnded) {
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: `Summary ${marker}.`, one_line: marker, key_points: [] }) } }] }));
      }
      return;
    }
    if (req.url?.endsWith('/embeddings')) {
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const holder = await createWorkspaceUser(t.systemDb, 'Holder workspace', 'reader');
    const waiter = await createWorkspaceUser(t.systemDb, 'Waiter workspace', 'reader');
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('rss','rss','holder-shared','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    for (const ws of [holder, waiter]) await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'holder-item', type: 'article', title: 'Holder story',
      url: 'https://article.example.test/holder', published: '2026-03-06T12:00:00.000Z',
      content: `HOLDER-0 ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`,
    }]);
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 2 });
    const runHolder = await requestRun(t.systemDb, holder.workspaceId, holder.userId, '2026-03-06', ['enrich', 'build']);
    await firstStarted;
    const runWaiter = await requestRun(t.systemDb, waiter.workspaceId, waiter.userId, '2026-03-06', ['enrich', 'build']);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_step where run_id=${runWaiter.id} and name='enrich'`.execute(t.systemDb)).rows[0]?.status,
      status => status === 'running',
      10_000,
    );
    await delay(150);
    assert.equal(calls, 1, 'the waiter has not called the model');
    await cancelRun(t.systemDb, holder.workspaceId, runHolder.id);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${runHolder.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'cancelled',
      10_000,
    );
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${runWaiter.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'done',
      15_000,
    );
    assert.equal(calls, 2, 'the waiter took over and made exactly one extra model call');
    const rows = (await sql<{ kind: string; status: string; n: number }>`select kind, status, count(*)::int as n from enrichment
      where kind in ('article_summary','embedding') group by kind, status`.execute(t.systemDb)).rows;
    assert.deepEqual(rows, [
      { kind: 'article_summary', status: 'done', n: 1 },
      { kind: 'embedding', status: 'done', n: 1 },
    ], 'no failed shared row was written by the stopped holder');
    assert.equal((await sql`select id from edition where workspace_id=${waiter.workspaceId}`.execute(t.systemDb)).rows.length, 1);
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('Stop on a workspace waiting for a shared claim cancels promptly without touching the holder', { timeout: 30_000 }, async () => {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  let calls = 0;
  let firstCall!: () => void;
  const firstStarted = new Promise<void>(resolve => { firstCall = resolve; });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      calls++;
      firstCall();
      const text = ((body.messages ?? []) as Array<{ content?: string }>).map(m => m.content ?? '').join('\n');
      const marker = /WAITER-[a-z0-9-]+/.exec(text)?.[0] ?? 'unknown';
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 1200);
        res.on('close', () => { clearTimeout(timer); resolve(); });
      });
      if (!res.destroyed && !res.writableEnded) {
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: `Summary ${marker}.`, one_line: marker, key_points: [] }) } }] }));
      }
      return;
    }
    if (req.url?.endsWith('/embeddings')) {
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const holder = await createWorkspaceUser(t.systemDb, 'Waiter holder', 'reader');
    const waiter = await createWorkspaceUser(t.systemDb, 'Waiter second', 'reader');
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('rss','rss','waiter-shared','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    for (const ws of [holder, waiter]) await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'waiter-item', type: 'article', title: 'Waiter story',
      url: 'https://article.example.test/waiter', published: '2026-03-07T12:00:00.000Z',
      content: `WAITER-0 ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`,
    }]);
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 2 });
    const runHolder = await requestRun(t.systemDb, holder.workspaceId, holder.userId, '2026-03-07', ['enrich']);
    await firstStarted;
    const runWaiter = await requestRun(t.systemDb, waiter.workspaceId, waiter.userId, '2026-03-07', ['enrich']);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_step where run_id=${runWaiter.id} and name='enrich'`.execute(t.systemDb)).rows[0]?.status,
      status => status === 'running',
      10_000,
    );
    await delay(300);
    const started = Date.now();
    await cancelRun(t.systemDb, waiter.workspaceId, runWaiter.id);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${runWaiter.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'cancelled',
      10_000,
    );
    assert.ok(Date.now() - started < 900, 'the waiting workspace stopped before the model call finished');
    assert.equal(calls, 1, 'the waiter never reached the model');
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${runHolder.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'done',
      10_000,
    );
    assert.equal(calls, 1);
    const rows = (await sql<{ kind: string; status: string }>`select kind, status from enrichment where kind='article_summary'`.execute(t.systemDb)).rows;
    assert.deepEqual(rows, [{ kind: 'article_summary', status: 'done' }]);
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('claims work when idle_in_transaction_session_timeout is set low on the database', { timeout: 30_000 }, async () => {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  let calls = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      calls++;
      await delay(400);
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'A synthetic summary.', one_line: 'A synthetic gist.', key_points: [] }) } }] }));
    }
    if (req.url?.endsWith('/embeddings')) {
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb({ idleInTransactionTimeoutMs: 100 });
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const timeout = (await sql<{ v: string }>`select current_setting('idle_in_transaction_session_timeout') as v`.execute(t.systemDb)).rows[0]!.v;
    assert.match(timeout, /^100ms$/);
    const a = await createWorkspaceUser(t.systemDb, 'Idle tx A', 'reader');
    const b = await createWorkspaceUser(t.systemDb, 'Idle tx B', 'reader');
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('rss','rss','idle-tx-shared','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    for (const ws of [a, b]) await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'idle-tx-item', type: 'article', title: 'Idle tx story',
      url: 'https://article.example.test/idle-tx', published: '2026-03-08T12:00:00.000Z',
      content: `IDLE-TX-0 ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`,
    }]);
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 2 });
    const runs = await Promise.all([
      requestRun(t.systemDb, a.workspaceId, a.userId, '2026-03-08', ['enrich', 'build']),
      requestRun(t.systemDb, b.workspaceId, b.userId, '2026-03-08', ['enrich', 'build']),
    ]);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id in (${runs[0]!.id}, ${runs[1]!.id})`.execute(t.systemDb)).rows.map(r => r.status),
      statuses => statuses.length === 2 && statuses.every(s => s === 'done'),
      25_000,
    );
    assert.equal(calls, 1, 'the shared item was summarised once without holding a transaction across the call');
    const rows = (await sql<{ kind: string; status: string; n: number }>`select kind, status, count(*)::int as n from enrichment
      where kind in ('article_summary','embedding') group by kind, status order by kind`.execute(t.systemDb)).rows;
    assert.deepEqual(rows, [
      { kind: 'article_summary', status: 'done', n: 1 },
      { kind: 'embedding', status: 'done', n: 1 },
    ]);
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('failed shared rows: deterministic failures are negative-cached and transient failures are retried', { timeout: 30_000 }, async () => {
  configureModelConcurrency({ chat: 4, embedding: 4 });
  const markerPattern = /FAIL-[A-Z-]+/g;
  const calls = new Map<string, number>();
  let flakySeen = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      const text = ((body.messages ?? []) as Array<{ content?: string }>).map(m => m.content ?? '').join('\n');
      const marker = text.match(markerPattern)?.[0] ?? 'unknown';
      calls.set(marker, (calls.get(marker) ?? 0) + 1);
      if (marker === 'FAIL-BAD') {
        return res.end(JSON.stringify({ choices: [{ message: { content: 'not json at all' } }] }));
      }
      if (marker === 'FAIL-FLAKY' && ++flakySeen === 1) {
        res.statusCode = 503;
        return res.end('{"error":"temporarily unavailable"}');
      }
      await delay(20);
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: `Summary of ${marker}.`, one_line: marker, key_points: [] }) } }] }));
    }
    if (req.url?.endsWith('/embeddings')) {
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      await delay(20);
      return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const workspaces = [];
    for (let i = 0; i < 4; i++) workspaces.push(await createWorkspaceUser(t.systemDb, `Fail workspace ${i}`, 'reader'));
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('rss','rss','fail-shared','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    for (const ws of workspaces) await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
    const content = (marker: string) => `${marker} ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`;
    await ingestSource(t.systemDb, sourceId, ['FAIL-BAD', 'FAIL-FLAKY'].map((marker, i) => ({
      sourcePlatform: 'rss', sourceId: `fail-${i}`, type: 'article', title: `Fail story ${marker}`,
      url: `https://article.example.test/fail-${i}`, published: '2026-03-09T12:00:00.000Z', content: content(marker),
    })));
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 4 });
    const runs = await Promise.all(workspaces.map(ws => requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-03-09', ['enrich'])));
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id = any(${runs.map(r => r.id)}::uuid[])`.execute(t.systemDb)).rows.map(r => r.status),
      statuses => statuses.length === 4 && statuses.every(s => s === 'done'),
      25_000,
    );
    assert.equal(calls.get('FAIL-BAD'), 2, 'one invalid-JSON call (two attempts) was negatively cached for later workspaces');
    assert.equal(calls.get('FAIL-FLAKY'), 2, 'a 503 was retried and succeeded');
    const bad = (await sql<{ status: string; error: string }>`select e.status, e.error from enrichment e join item i on i.id=e.item_id
      where i.source_item_id='fail-0' and e.kind='article_summary'`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual([bad.status, bad.error], ['failed', 'model-invalid-json']);
    const flaky = (await sql<{ status: string }>`select e.status from enrichment e join item i on i.id=e.item_id
      where i.source_item_id='fail-1' and e.kind='article_summary'`.execute(t.systemDb)).rows[0]!;
    assert.equal(flaky.status, 'done');
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('an interactive model check uses the reserved slot and does not wait behind a pipeline call', { timeout: 20_000 }, async () => {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  let active = 0, peak = 0;
  let pipelineStarted!: () => void;
  const started = new Promise<void>(resolve => { pipelineStarted = resolve; });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/chat/completions')) {
      active++;
      if (active > peak) peak = active;
      pipelineStarted();
      await delay(400);
      active--;
      return res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  try {
    const pipeline = chatLlm({ baseUrl: url, model: 'test-chat' }, [{ role: 'user', content: 'pipeline' }]);
    await started;
    const checkStarted = Date.now();
    const result = await checkChat({ baseUrl: url, model: 'test-chat' });
    assert.equal(result.ok, true);
    assert.ok(Date.now() - checkStarted < 650, 'interactive check did not wait behind the pipeline slot');
    assert.equal(peak, 2, 'the reserved slot allows one interactive call beside the pipeline call');
    await pipeline;
  } finally {
    await closeServer(server);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});


test('Stop does not store a failed row for aborted shared work', { timeout: 30_000 }, async () => {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  let firstCall!: () => void;
  const firstStarted = new Promise<void>(resolve => { firstCall = resolve; });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    if (req.url?.endsWith('/chat/completions')) {
      firstCall();
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 5000);
        res.on('close', () => { clearTimeout(timer); resolve(); });
      });
      if (!res.destroyed && !res.writableEnded) res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'Late.', one_line: 'Late.', key_points: [] }) } }] }));
      return;
    }
    if (req.url?.endsWith('/embeddings')) return res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Abort no row', 'reader');
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('rss','rss','abort-shared','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'abort-item', type: 'article', title: 'Abort story',
      url: 'https://article.example.test/abort', published: '2026-03-11T12:00:00.000Z',
      content: `ABORT-0 ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`,
    }]);
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 2 });
    const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-03-11', ['enrich']);
    await firstStarted;
    await cancelRun(t.systemDb, ws.workspaceId, run.id);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'cancelled',
      10_000,
    );
    const summaryRows = (await sql<{ status: string }>`select status from enrichment where kind='article_summary'`.execute(t.systemDb)).rows;
    assert.deepEqual(summaryRows, [], 'an aborted model call stores no failed row');
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('a stored transient failed row is retried by a waiter with claims active', { timeout: 30_000 }, async () => {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  let chatCalls = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      chatCalls++;
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'Recovered summary.', one_line: 'Recovered gist.', key_points: [] }) } }] }));
    }
    if (req.url?.endsWith('/embeddings')) {
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Transient row', 'reader');
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('rss','rss','transient-shared','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
    const content = `RETRY-0 ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`;
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'retry-item', type: 'article', title: 'Retry story',
      url: 'https://article.example.test/retry', published: '2026-03-12T12:00:00.000Z', content,
    }]);
    const itemId = (await sql<{ id: string }>`select id from item where source_item_id='retry-item'`.execute(t.systemDb)).rows[0]!.id;
    const hash = inputHash('v3', content);
    await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, error)
      values(${itemId}, 'article_summary', ${hash}, 'v3', 'test-chat', 'failed', 'model-http-503')`.execute(t.systemDb);
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 4 });
    const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-03-12', ['enrich']);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'done',
      15_000,
    );
    assert.equal(chatCalls, 1, 'the transient failed row was retried once');
    const row = (await sql<{ status: string }>`select status from enrichment where item_id=${itemId} and kind='article_summary'`.execute(t.systemDb)).rows[0]!;
    assert.equal(row.status, 'done');
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('a bad API key failure is not negatively cached: fixing the key lets the next run succeed', { timeout: 20_000 }, async () => {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  let badKey = true;
  let successfulChats = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      if (badKey) { res.statusCode = 401; return res.end('{"error":"invalid api key"}'); }
      successfulChats++;
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'Fixed summary.', one_line: 'Fixed gist.', key_points: [] }) } }] }));
    }
    if (req.url?.endsWith('/embeddings')) {
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Bad key workspace', 'reader');
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('rss','rss','bad-key-shared','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'bad-key-item', type: 'article', title: 'Bad key story',
      url: 'https://article.example.test/bad-key', published: '2026-03-13T12:00:00.000Z',
      content: `KEY-0 ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`,
    }]);
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 4 });
    const first = await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-03-13', ['enrich']);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${first.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'failed',
      15_000,
    );
    const failed = (await sql<{ status: string; error: string }>`select status, error from enrichment where kind='article_summary'`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual([failed.status, failed.error], ['failed', 'model-http-401']);
    badKey = false;
    const second = await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-03-13', ['enrich']);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id=${second.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'done',
      15_000,
    );
    assert.ok(successfulChats >= 1);
    const fixed = (await sql<{ status: string }>`select status from enrichment where kind='article_summary'`.execute(t.systemDb)).rows[0]!;
    assert.equal(fixed.status, 'done');
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

for (const concurrency of [1, 4]) {
  test(`re-embedding during a run finishes and leaves no stale-model vector at job concurrency ${concurrency}`, { timeout: 30_000 }, async () => {
    configureModelConcurrency({ chat: 1, embedding: 2 });
    let oldModelStarted!: () => void;
    const oldStarted = new Promise<void>(resolve => { oldModelStarted = resolve; });
    const requestedModels: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
      if (req.url?.endsWith('/embeddings')) {
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
        const model = String(body.model ?? '');
        requestedModels.push(model);
        const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
        if (model === 'old-run-model') {
          oldModelStarted();
          await delay(800);
          return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [0, 1] })) }));
        }
        await delay(20);
        return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0] })) }));
      }
      if (req.url?.endsWith('/chat/completions')) {
        return res.end(JSON.stringify({ choices: [{ message: { content: '{"answer":"yes"}' } }] }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/v1`;
    const t = await setupTestDb();
    let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
    try {
      const ws = await createWorkspaceUser(t.systemDb, `Reembed race ${concurrency}`, 'reader');
      const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
        values('rss','rss','race-source','personal',${ws.workspaceId},'{}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
      await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
      const content = `RACE-0 ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`;
      const title = 'Race story';
      const raceDay = new Date().toISOString().slice(0, 10);
      const racePublished = new Date(Date.now() - 60 * 60_000).toISOString();
      await ingestSource(t.systemDb, sourceId, [{
        sourcePlatform: 'rss', sourceId: 'race-item', type: 'article', title,
        url: 'https://article.example.test/race', published: racePublished, content,
      }]);
      const itemId = (await sql<{ id: string }>`select id from item where source_item_id='race-item'`.execute(t.systemDb)).rows[0]!.id;
      const input = storyEmbeddingInput(title, 'Seed gist.', 'Seed summary.');
      const embeddingHash = inputHash('v1', input);
      await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, output)
        values(${itemId}, 'article_text', ${inputHash('v1', `own-content:race-item:${content}`)}, 'v1', 'readability', 'done',
          ${JSON.stringify({ text: content })}::jsonb)`.execute(t.systemDb);
      await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, output)
        values(${itemId}, 'article_summary', ${inputHash('v3', content)}, 'v3', 'chat-model', 'done',
          ${JSON.stringify({ summary: 'Seed summary.', one_line: 'Seed gist.', key_points: [] })}::jsonb)`.execute(t.systemDb);
      await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, output)
        values(${itemId}, 'embedding', ${embeddingHash}, 'v1', 'old-model', 'done', ${JSON.stringify({ embedding: [0, 1] })}::jsonb)`.execute(t.systemDb);
      const oldCfg = { ...enrichFor(url), embedding: { baseUrl: url, model: 'old-run-model' } };
      const config = { ...readConfig(), db: t.config };
      jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich: oldCfg }), true, oldCfg, { concurrency });
      const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, raceDay, ['enrich']);
      await oldStarted;
      // The admin saves a new embedding model while the run is still mid-call, then requests a re-embed.
      await sql`insert into instance_setting(key, value) values('models', ${JSON.stringify({ embedding: { baseUrl: url, model: 'new-model' } })}::jsonb)
        on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(t.systemDb);
      const job = await requestReembed(t.systemDb, ws.userId, 'new-model');
      await waitFor(
        async () => (await sql<{ status: string }>`select status from embedding_job where id=${job.id}`.execute(t.systemDb)).rows[0]!.status,
        status => status === 'done' || status === 'failed',
        20_000,
      );
      await waitFor(
        async () => (await sql<{ status: string }>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!.status,
        status => status === 'done' || status === 'failed' || status === 'cancelled',
        20_000,
      );
      assert.equal((await sql<{ status: string }>`select status from embedding_job where id=${job.id}`.execute(t.systemDb)).rows[0]!.status, 'done');
      assert.equal((await sql<{ status: string }>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!.status, 'done');
      const vectors = (await sql<{ model: string; output: { embedding?: number[] } }>`select model, output from enrichment
        where item_id=${itemId} and kind='embedding' and input_hash=${embeddingHash} and prompt_version='v1'`.execute(t.systemDb)).rows;
      assert.equal(vectors.length, 1);
      assert.equal(vectors[0]!.model, 'new-model');
      assert.deepEqual(vectors[0]!.output.embedding, [1, 0]);
      assert.ok(requestedModels.includes('new-model'));
    } finally {
      if (jobs) await jobs.stop();
      await closeServer(server);
      await teardownTestDb(t);
      configureJobConcurrency(1);
      configureModelConcurrency({ chat: 1, embedding: 1 });
    }
  });
}

test('a caller that loses its lease is told it no longer owns the claim', { timeout: 15_000 }, async () => {
  configureJobConcurrency(2);
  const t = await setupTestDb();
  try {
    const result = await withWorkClaim(t.systemDb, true, ['ownership-test'], { leaseMs: 200 }, async info => {
      assert.equal(await info.stillOwns(), true);
      await sql`delete from work_claim where key='ownership-test'`.execute(t.systemDb);
      assert.equal(await info.stillOwns(), false);
      return 'checked';
    });
    assert.equal(result, 'checked');
  } finally {
    configureJobConcurrency(1);
    await teardownTestDb(t);
  }
});


test('a stale theme or query embedding cannot overwrite the current model vector', { timeout: 30_000 }, async () => {
  configureJobConcurrency(2);
  configureModelConcurrency({ chat: 1, embedding: 2 });
  let embeddingCalls = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/embeddings')) {
      embeddingCalls++;
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [0, 1] })) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const t = await setupTestDb();
  try {
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('hn','hacker-news','hn:guard-shared','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'hacker-news', sourceId: 'guard-story', type: 'article', title: 'Guard story',
      url: 'https://article.example.test/guard', published: '2026-03-15T12:00:00.000Z',
      engagement: { points: 1, comments: 0, asOf: '2026-03-16T00:00:00.000Z' },
    }]);
    const itemId = (await sql<{ id: string }>`select id from item where source_item_id='guard-story'`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
      values(${itemId},'discussion_summary','h','v3','test-chat','done',${JSON.stringify({ themes: ['Guarded theme'] })}::jsonb)`.execute(t.systemDb);
    await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
      values(${itemId},'article_summary','h','v3','test-chat','done',
        ${JSON.stringify({ summary: 'Guard summary.', one_line: 'Guard gist.', key_points: [] })}::jsonb)`.execute(t.systemDb);
    await sql`insert into instance_setting(key,value) values('models', ${JSON.stringify({ embedding: { baseUrl: url, model: 'new-model' } })}::jsonb)
      on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(t.systemDb);
    await sql`insert into theme_embedding(theme_text,theme_norm,model,input_hash,embedding)
      values('Guarded theme','guarded theme','new-model','h','{1,0}'::real[])`.execute(t.systemDb);
    const queryInput = storyEmbeddingInput('Guard story', 'Guard gist.', 'Guard summary.');
    const queryHash = inputHash('v1', queryInput);
    await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
      values(${itemId},'embedding_query',${queryHash},'v1','new-model','done',${JSON.stringify({ embedding: [1, 0] })}::jsonb)`.execute(t.systemDb);
    const oldConfig = enrichFor(url);
    oldConfig.embedding = { ...oldConfig.embedding, model: 'old-model' };
    await ensureThemeEmbeddings(t.systemDb, ['Guarded theme'], oldConfig);
    const theme = (await sql<{ model: string; embedding: number[] }>`select model, embedding from theme_embedding
      where theme_norm='guarded theme'`.execute(t.systemDb)).rows[0]!;
    assert.equal(theme.model, 'new-model');
    assert.deepEqual(theme.embedding, [1, 0]);
    await ensureStoryQueryEmbeddings(t.systemDb, [itemId], oldConfig);
    const query = (await sql<{ model: string; output: { embedding?: number[] } }>`select model, output from enrichment
      where item_id=${itemId} and kind='embedding_query' and input_hash=${queryHash} and prompt_version='v1'`.execute(t.systemDb)).rows[0]!;
    assert.equal(query.model, 'new-model');
    assert.deepEqual(query.output.embedding, [1, 0]);
    assert.equal(embeddingCalls, 2, 'the stale calls happened, but neither overwrote the current-model vector');
  } finally {
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});

test('a caller that lost its lease adopts the new holder result instead of failing', { timeout: 30_000 }, async () => {
  configureModelConcurrency({ chat: 1, embedding: 1 });
  let firstCall!: () => void;
  const firstStarted = new Promise<void>(resolve => { firstCall = resolve; });
  let chatCalls = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (req.url?.endsWith('/chat/completions')) {
      chatCalls++;
      const mine = chatCalls;
      if (mine === 1) {
        firstCall();
        await delay(800);
      } else {
        await delay(20);
      }
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'Adopted summary.', one_line: 'Adopted gist.', key_points: [] }) } }] }));
    }
    if (req.url?.endsWith('/embeddings')) {
      const inputs = (Array.isArray(body.input) ? body.input : [body.input]) as string[];
      return res.end(JSON.stringify({ data: inputs.map((_text, index) => ({ index, embedding: [1, 0] })) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const first = await createWorkspaceUser(t.systemDb, 'Lost lease first', 'reader');
    const second = await createWorkspaceUser(t.systemDb, 'Lost lease second', 'reader');
    const sourceId = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('rss','rss','lost-lease-shared','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    for (const ws of [first, second]) await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${sourceId})`.execute(t.systemDb);
    await ingestSource(t.systemDb, sourceId, [{
      sourcePlatform: 'rss', sourceId: 'lost-lease-item', type: 'article', title: 'Lost lease story',
      url: 'https://article.example.test/lost-lease', published: '2026-03-16T12:00:00.000Z',
      content: `LEASE-0 ${'A synthetic article paragraph about a small public library change with enough words to stand alone. '.repeat(15)}`,
    }]);
    const config = { ...readConfig(), db: t.config };
    const enrich = enrichFor(`http://127.0.0.1:${port}/v1`);
    jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { enrich }), true, enrich, { concurrency: 2 });
    const runFirst = await requestRun(t.systemDb, first.workspaceId, first.userId, '2026-03-16', ['enrich']);
    await firstStarted;
    // Simulate the first holder losing its lease (for example after a renewal outage), then the
    // second workspace taking over and finishing the item.
    await sql`delete from work_claim where key like '%article_summary%'`.execute(t.systemDb);
    const runSecond = await requestRun(t.systemDb, second.workspaceId, second.userId, '2026-03-16', ['enrich']);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id in (${runFirst.id}, ${runSecond.id})`.execute(t.systemDb)).rows.map(r => r.status),
      statuses => statuses.length === 2 && statuses.every(s => s === 'done'),
      20_000,
    );
    assert.equal(chatCalls, 2, 'both holders paid for the model call');
    const rows = (await sql<{ kind: string; status: string; n: number }>`select kind, status, count(*)::int as n from enrichment
      where kind='article_summary' group by kind, status`.execute(t.systemDb)).rows;
    assert.deepEqual(rows, [{ kind: 'article_summary', status: 'done', n: 1 }], 'the lost-lease caller adopted done instead of writing failed');
  } finally {
    if (jobs) await jobs.stop();
    await closeServer(server);
    await teardownTestDb(t);
    configureJobConcurrency(1);
    configureModelConcurrency({ chat: 1, embedding: 1 });
  }
});
