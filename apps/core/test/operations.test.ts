// Production operations (#30): log privacy, IP handling and retention, readiness, metrics, error
// tracking and `lf check`. Invented data and loopback fakes only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inspect, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import { setupTestDb, teardownTestDb, createWorkspaceUser, makeToken, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { pollSource } from '../src/feeds/poll.ts';
import { saveSchedule, tick } from '../src/schedule.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import { completeJson } from '../src/enrich/complete.ts';
import { ModelHttpError } from '../src/enrich/llm.ts';
import { recordError, sanitizeStack } from '../src/operations/errors.ts';
import { recordCrashAndExit, CRASH_EXIT_TIMEOUT_MS } from '../src/operations/crash.ts';
import { deletionLedgerPath } from '../src/account/deletions.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { runMaintenance } from '../src/operations/maintenance.ts';
import { renderMetrics, resetMetricsCounters, recordFeedPoll, metricsCounters } from '../src/operations/metrics.ts';
import { runChecks } from '../src/operations/check.ts';
import { clientAddress } from '../src/server/ui/protection.ts';
import { Browser, field } from './ui-helpers.ts';
import { fakeModels, PASSWORD } from './run-fixtures.ts';

let t: TestDb;
const MARK = 'LFMARK';

before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

async function account(name: string, opts: { admin?: boolean } = {}) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const email = `${ws.slug}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const auth = createLoginAuth(t.systemDb);
  const result = await auth.finishSetup(token, PASSWORD);
  if (typeof result === 'string') throw new Error(result);
  if (opts.admin) await sql`update app_user set is_admin=true where id=${ws.userId}`.execute(t.systemDb);
  return { ...ws, email, auth, session: result.session, sessionToken: result.token };
}

function formatLogValue(value: unknown, seen = new Set<unknown>()): string {
  if (value instanceof Error) {
    if (seen.has(value)) return '[circular error]';
    seen.add(value);
    const parts = [value.stack ?? '', inspect(value, { depth: 6 })];
    const cause = (value as { cause?: unknown }).cause;
    if (cause !== undefined) parts.push('cause:', formatLogValue(cause, seen));
    return parts.join(' ');
  }
  return inspect(value, { depth: 6 });
}

async function captureLogs<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const name of ['log', 'warn', 'error', 'info'] as const) {
    console[name] = (...args: unknown[]) => { lines.push(args.map(value => formatLogValue(value)).join(' ')); };
  }
  try { return { value: await fn(), lines }; }
  finally { Object.assign(console, original); }
}

const emptyStackHash = createHash('sha256').update('').digest('hex');

async function waitForError(code: string, ms = 3000): Promise<{ place: string; code: string; stack: string; stack_hash: string }> {
  const deadline = Date.now() + ms;
  for (;;) {
    const row = (await sql<{ place: string; code: string; stack: string; stack_hash: string }>`
      select place, code, stack, stack_hash from error_event where code = ${code} limit 1
    `.execute(t.systemDb)).rows[0];
    if (row) return row;
    if (Date.now() > deadline) throw new Error(`error ${code} was not recorded`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('a realistic pipeline, sign-in and failing paths write no marker to any log', { timeout: 60_000 }, async () => {
  const models = await fakeModels();
  const password = `${MARK}_PASSWORD_123456`;
  const email = `${MARK}_EMAIL@example.test`;
  const ws = await createWorkspaceUser(t.systemDb, `${MARK}_WORKSPACE`, 'reader');
  const setup = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const auth = createLoginAuth(t.systemDb);
  const finished = await auth.finishSetup(setup, password);
  assert.notEqual(typeof finished, 'string');
  const config = { ...readConfig(), db: t.config };
  const app = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, {}, { jobsEnabled: true }, { expectsJobs: false });
  const device = await makeToken(t.systemDb, { workspaceSlug: ws.slug, userHandle: ws.handle, name: `${MARK}_DEVICE`, scopes: ['ingest'] });
  const env = {
    LF_LLM_BASE_URL: models.url, LF_LLM_MODEL: 'synthetic-chat', LF_LLM_API_KEY: `${MARK}_API_KEY`,
    LF_EMBEDDING_BASE_URL: models.url, LF_EMBEDDING_MODEL: 'synthetic-embedding', LF_EMBEDDING_API_KEY: `${MARK}_API_KEY`,
    LF_WAYBACK_FALLBACK: 'false',
  };
  const enrich = readEnrichConfig(env);
  const badModel = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.statusCode = 400;
    res.setHeader('content-type', 'application/json');
    res.end(`${MARK}_MODEL_BODY`);
  });
  await new Promise<void>(resolve => badModel.listen(0, '127.0.0.1', resolve));
  const badModelUrl = `http://127.0.0.1:${(badModel.address() as { port: number }).port}/v1`;
  const previousPrefetch = process.env.LF_SHARED_PREFETCH;
  process.env.LF_SHARED_PREFETCH = 'on';
  const jobs = await startJobs(
    t.systemPool, t.systemDb,
    pipelineHandlers(t.systemDb, config, { enrich }), true, enrich,
    { extraTasks: { boom_test: async () => { throw new Error(`${MARK}_JOB_ERROR`); } } },
  );
  try {
    await saveSchedule(t.systemDb, ws.workspaceId, { enabled: true, time: '06:00' }, ws.userId, new Date('2026-01-01T00:00:00Z'));
    const body = `${MARK}_BODY ${'Synthetic article text for the log privacy test. '.repeat(80)}`;
    const { lines } = await captureLogs(async () => {
      // Sign-in, failed and successful.
      const anon = new Browser(app, config.publicBaseUrl);
      const csrf = field(await anon.get('/login'), 'csrf');
      await anon.post('/login', { email, password: `${MARK}_WRONG_PASSWORD` }, csrf);
      const csrf2 = field(await anon.get('/login'), 'csrf');
      const ok = await anon.post('/login', { email, password }, csrf2);
      assert.equal(ok.status, 303);
      // Ingest a realistic item with marker content, title and URL.
      const response = await app.request('/api/v1/ingest', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
        body: JSON.stringify({ items: [{
          sourcePlatform: 'rss', sourceId: `${MARK}_ITEM`, type: 'article', title: `${MARK}_TITLE`,
          content: body, url: `https://article.example.test/${MARK}_URL`,
          published: new Date().toISOString(),
        }] }),
      });
      assert.equal(response.status, 200);
      const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, new Date().toISOString().slice(0, 10), ['enrich', 'build']);
      const deadline = Date.now() + 25_000;
      for (;;) {
        const row = (await sql<{ status: string }>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!;
        if (['done', 'failed', 'cancelled'].includes(row.status)) break;
        if (Date.now() > deadline) throw new Error('pipeline did not finish');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      // A model call that answers 400 with a marker body: stored as a sanitised code, never logged.
      const badCfg = readEnrichConfig({ LF_LLM_BASE_URL: badModelUrl, LF_LLM_MODEL: 'bad-chat' }).articleSummary;
      await completeJson(t.systemDb, 'article_summary', badCfg, [{ role: 'user', content: `${MARK}_PROMPT` }],
        z.object({ ok: z.boolean() })).catch(() => {});
      // A failing feed fetch whose URL and body contain markers.
      const feedUrl = `https://feed.example.test/rss?token=${MARK}_FEED_URL`;
      const sourceId = await withSystem(t.systemDb, async db => (await sql<{ id: string }>`
        insert into source(kind, platform, key, scope, owner_workspace_id, config)
        values ('rss', 'rss', ${`feed:${MARK}_FEED`}, 'personal', ${ws.workspaceId}, ${JSON.stringify({ url: feedUrl })}::jsonb)
        returning id`.execute(db)).rows[0]!.id);
      const polled = await pollSource(t.systemDb, { id: sourceId, config: { url: feedUrl, title: '', consecutiveErrors: 0 } },
        { resolveFn: async () => [{ address: '93.184.216.34', family: 4 }], fetchFn: async () => new Response(`${MARK}_FEED_BODY`, { status: 500 }) });
      assert.equal(polled.error, 'server error (500)');
      // A task that throws outside the pipeline wrapper goes through graphile-worker's logger.
      const job = (await sql<{ id: string }>`select id from graphile_worker.add_job('boom_test', '{}'::json, max_attempts := 1)`.execute(t.systemDb)).rows[0]!;
      const jobDeadline = Date.now() + 5000;
      for (;;) {
        const row = (await sql<{ attempts: number }>`select j.attempts from graphile_worker._private_jobs j
          join graphile_worker._private_tasks t on t.id = j.task_id where j.id = ${job.id}`.execute(t.systemDb)).rows[0];
        if (!row || row.attempts >= 1) break;
        if (Date.now() > jobDeadline) throw new Error('failing task did not run');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      // A scheduler log line (it carries no workspace name or content).
      await saveSchedule(t.systemDb, ws.workspaceId, { enabled: true, time: '00:00' }, ws.userId, new Date('2026-01-01T00:00:00Z'));
      await tick(t.systemDb, new Date(Date.now() + 2 * 86_400_000), console.log);
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    assert.ok(lines.some(line => line.includes('Schedule:')), 'the schedule produced a log line');
    assert.ok(lines.some(line => line.includes('Job runner: error')), 'the failed task went through the safe worker logger');
    const markers = [`${MARK}_EMAIL`, `${MARK}_PASSWORD`, `${MARK}_WRONG_PASSWORD`, `${MARK}_TITLE`, `${MARK}_BODY`,
      `${MARK}_URL`, `${MARK}_API_KEY`, `${MARK}_DEVICE`, `${MARK}_MODEL_BODY`, `${MARK}_PROMPT`,
      `${MARK}_FEED_URL`, `${MARK}_FEED_BODY`, `${MARK}_JOB_ERROR`, device.token];
    for (const line of lines) {
      for (const marker of markers) assert.equal(line.includes(marker), false, `log leaked ${marker}: ${line}`);
    }
    const modelRow = await waitForError('model-http-400');
    assert.equal(JSON.stringify(modelRow).includes(`${MARK}_MODEL_BODY`), false);
  } finally {
    await jobs.stop();
    await models.close();
    await new Promise<void>(resolve => badModel.close(() => resolve()));
    if (previousPrefetch === undefined) delete process.env.LF_SHARED_PREFETCH;
    else process.env.LF_SHARED_PREFETCH = previousPrefetch;
  }
});

test('client IP addresses are not stored or logged, and operational records purge after 14 days', { timeout: 30_000 }, async () => {
  const ws = await account('IP audit workspace');
  const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
  const browser = new Browser(app, readConfig().publicBaseUrl);
  const address = '203.0.113.77';
  browser.address = address;
  const { lines } = await captureLogs(async () => {
    const login = await browser.get('/login');
    const csrf = field(login, 'csrf');
    await browser.post('/login', { email: ws.email, password: PASSWORD }, csrf);
    await browser.request('/healthz');
  });
  assert.ok(lines.every(line => !line.includes(address)));
  assert.equal(await browser.request('/healthz').then(r => r.status), 200);

  const tables = (await sql<{ table_name: string }>`select table_name from information_schema.tables
    where table_schema='lf' and table_type='BASE TABLE' order by table_name`.execute(t.systemDb)).rows;
  for (const { table_name } of tables) {
    const found = await sql<{ n: number }>`select count(*)::int as n from ${sql.id('lf', table_name)} t
      where t::text like ${`%${address}%`}`.execute(t.systemDb);
    assert.equal(found.rows[0]!.n, 0, `${table_name} stored a client IP address`);
  }

  // Error events are kept 14 days; old rows are purged by maintenance.
  const now = new Date();
  await recordError(t.systemDb, { place: 'task:test', code: 'job-failed', now: new Date(now.getTime() - 20 * 86_400_000), error: new Error('old') });
  await recordError(t.systemDb, { place: 'task:test', code: 'job-failed', now: new Date(now.getTime() - 2 * 86_400_000), error: new Error('recent') });
  await runMaintenance(t.systemDb, now);
  const rows = (await sql<{ created_at: Date }>`select created_at from error_event where place='task:test'`.execute(t.systemDb)).rows;
  assert.equal(rows.length, 1, 'only the recent error remains');
  assert.ok(now.getTime() - rows[0]!.created_at.getTime() < 14 * 86_400_000);
});

test('trusted proxies use the rightmost untrusted hop in memory; spoofing from untrusted peers is ignored', async () => {
  const previous = process.env.LF_TRUSTED_PROXIES;
  try {
    const who = new Hono();
    who.get('/who', c => c.text(clientAddress(c)));
    const ask = async (peer: string, headers: Record<string, string> = {}) => {
      const response = await who.request('http://localhost/who', { headers }, { incoming: { socket: { remoteAddress: peer } } });
      return response.text();
    };

    process.env.LF_TRUSTED_PROXIES = '10.0.0.0/8,fd00::/8';
    assert.equal(await ask('203.0.113.5', { 'x-forwarded-for': '198.51.100.9' }), '203.0.113.5', 'untrusted peer cannot spoof');
    assert.equal(await ask('10.0.0.5', { 'x-forwarded-for': '198.51.100.9' }), '198.51.100.9');
    assert.equal(await ask('10.0.0.5', { 'x-forwarded-for': '198.51.100.9, 10.0.0.7' }), '198.51.100.9', 'rightmost untrusted hop');
    assert.equal(await ask('10.0.0.5', { 'x-forwarded-for': '198.51.100.9, 203.0.113.8' }), '203.0.113.8', 'rightmost hop wins');
    assert.equal(await ask('10.0.0.5'), '10.0.0.5', 'no header uses the peer');
    assert.equal(await ask('fd00::5', { 'x-forwarded-for': '2001:db8::1' }), '2001:db8::1');
    assert.equal(await ask('10.0.0.5', { 'x-forwarded-for': 'not-an-ip, 198.51.100.2' }), '198.51.100.2');
    assert.equal(await ask('10.0.0.5', { 'x-forwarded-for': '198.51.100.1, 198.51.100.4:5555' }), '10.0.0.5',
      'an invalid rightmost hop fails closed to the peer');
    process.env.LF_TRUSTED_PROXIES = '10.0.0.0/';
    assert.equal(await ask('10.0.0.5', { 'x-forwarded-for': '198.51.100.9' }), '10.0.0.5', 'a trailing slash is an invalid prefix');
    process.env.LF_TRUSTED_PROXIES = '';
    assert.equal(await ask('127.0.0.1', { 'x-forwarded-for': '198.51.100.9' }), '127.0.0.1', 'empty list ignores forwarded headers');
  } finally {
    if (previous === undefined) delete process.env.LF_TRUSTED_PROXIES; else process.env.LF_TRUSTED_PROXIES = previous;
  }
});

test('readiness fails when the database is unreachable or jobs are expected without a runner lease; healthz stays liveness', async () => {
  const config = { ...readConfig(), db: t.config };
  const appNoJobs = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
  const ready = await appNoJobs.request('/readyz');
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { ok: true });

  const appJobs = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: true });
  const notReady = await appJobs.request('/readyz');
  assert.equal(notReady.status, 503);
  const body = await notReady.json() as Record<string, unknown>;
  assert.deepEqual(body, { ok: false, reason: 'job-runner' });
  assert.equal((await appJobs.request('/healthz')).status, 200);

  const lease = await t.systemPool.connect();
  try {
    const acquired = await lease.query('select pg_try_advisory_lock(5151,1) as ok');
    assert.equal(acquired.rows[0].ok, true);
    const readyNow = await appJobs.request('/readyz');
    assert.equal(readyNow.status, 200);
    assert.deepEqual(await readyNow.json(), { ok: true });
  } finally {
    await lease.query('select pg_advisory_unlock(5151,1)');
    lease.release();
  }

  // Database unreachable: /readyz fails with a short code, /healthz still answers.
  const dead = createServer();
  await new Promise<void>(resolve => dead.listen(0, '127.0.0.1', resolve));
  const deadPort = (dead.address() as { port: number }).port;
  await new Promise<void>(resolve => dead.close(() => resolve()));
  const deadPool = createPool({ ...t.config, port: deadPort }, t.config.system, { max: 1, connectionTimeoutMillis: 150 });
  try {
    const deadDb = createKysely(deadPool);
    const deadApp = createApp({ config, appDb: t.appDb, systemDb: deadDb }, {}, {}, { expectsJobs: false });
    const down = await deadApp.request('/readyz');
    assert.equal(down.status, 503);
    const text = await down.text();
    assert.match(text, /"reason":"database"/);
    assert.doesNotMatch(text, /password|ECONNREFUSED|at /);
    assert.equal((await deadApp.request('/healthz')).status, 200);
  } finally {
    await deadPool.end();
  }
});

test('metrics are off by default, gated by loopback or a bearer token, and contain no content or workspace names', { timeout: 30_000 }, async () => {
  const markers = [`${MARK}_METRICS_WS`, `${MARK}_METRICS_TITLE`, `${MARK}_METRICS_BODY`, `${MARK}_METRICS_URL`];
  const ws = await createWorkspaceUser(t.systemDb, markers[0]!, 'reader');
  const now = new Date();
  const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
  await withSystem(t.systemDb, async db => {
    const source = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
      values ('rss','rss',${`feed:${markers[0]}`},'personal',${ws.workspaceId},${JSON.stringify({ url: `https://${markers[2]}.example.test/feed`, consecutiveErrors: 2 })}::jsonb)
      returning id`.execute(db)).rows[0]!;
    await sql`insert into item(source_id,source_platform,source_item_id,type,title,content_text,url,owner_workspace_id)
      values (${source.id},'rss',${`item:${markers[0]}`},'article',${markers[1]},${markers[2]},${`https://example.test/${markers[3]}`},${ws.workspaceId})`.execute(db);
    await sql`insert into edition(workspace_id,kind,period,title,html) values (${ws.workspaceId},'daily','2026-01-01',${markers[1]},${markers[2]})`.execute(db);
    await sql`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,finished_at)
      values (${ws.workspaceId},${ws.userId},'2026-01-01',array['build'],'done',${now})`.execute(db);
    await sql`insert into llm_usage(workspace_id,feature,model,input_tokens,output_tokens,created_at)
      values (${ws.workspaceId},'article_summary',${`${MARK}_MODEL`},10,5,${now})`.execute(db);
    await sql`insert into error_event(created_at,last_seen_at,place,code,stack_hash,stack,count)
      values (${now},${now},'model:chat','model-http-503',${emptyStackHash},'',3)`.execute(db);
  });
  await saveSchedule(t.systemDb, ws.workspaceId, { enabled: true, time: '00:00' }, ws.userId, new Date('2025-12-01T00:00:00Z'));
  void yesterday;
  resetMetricsCounters();
  recordFeedPoll(true);
  recordFeedPoll(false);
  assert.deepEqual(metricsCounters(), { feedPolls: 1, feedFailures: 1 });

  const previous = { metrics: process.env.LF_METRICS, token: process.env.LF_METRICS_TOKEN };
  delete process.env.LF_METRICS;
  delete process.env.LF_METRICS_TOKEN;
  try {
    const config = { ...readConfig(), db: t.config };
    const app = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
    const loop = new Browser(app, config.publicBaseUrl); loop.address = '127.0.0.1';
    const remote = new Browser(app, config.publicBaseUrl); remote.address = '203.0.113.9';

    assert.equal((await loop.request('/metrics')).status, 404, 'off by default');

    process.env.LF_METRICS = 'on';
    assert.equal((await remote.request('/metrics')).status, 404, 'remote without a token is refused');
    const response = await loop.request('/metrics');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /text\/plain/);
    const text = await response.text();
    for (const marker of markers) assert.equal(text.includes(marker), false, `metrics leaked ${marker}`);
    assert.match(text, /lf_queue_waiting_jobs|lf_queue_oldest_waiting_seconds/);
    assert.match(text, /lf_runs_finished_24h\{status="done"\} \d+/);
    assert.match(text, /lf_editions_due_not_built [1-9]\d*/);
    assert.match(text, /lf_model_requests_24h\{kind="chat"\} \d+/);
    assert.match(text, /lf_model_errors_24h\{kind="chat",code="model-http-503"\} 3/);
    assert.match(text, /lf_feed_polls_total\{result="ok"\} 1/);
    assert.match(text, /lf_feed_polls_total\{result="failed"\} 1/);
    assert.match(text, /lf_database_size_bytes \d+/);
    assert.match(text, /lf_disk_free_bytes \d+/);

    // Forwarded headers make a loopback request non-loopback for /metrics.
    for (const header of ['x-forwarded-for', 'forwarded', 'x-real-ip']) {
      assert.equal((await loop.request('/metrics', { headers: { [header]: '203.0.113.50' } })).status, 404, header);
    }

    process.env.LF_METRICS_TOKEN = `${MARK}_TOKEN`;
    assert.equal((await remote.request('/metrics')).status, 404);
    assert.equal((await remote.request('/metrics', { headers: { authorization: 'Bearer wrong' } })).status, 404);
    assert.equal((await remote.request('/metrics', { headers: { authorization: `Bearer ${MARK}_TOKEN` } })).status, 200);
    assert.equal((await loop.request('/metrics')).status, 200, 'loopback still allowed');
    assert.equal((await loop.request('/metrics', { headers: { 'x-forwarded-for': '203.0.113.50', authorization: `Bearer ${MARK}_TOKEN` } })).status, 200);

    // With an https public base URL (a proxy in front) the token is always required.
    const httpsConfig = { ...config, publicBaseUrl: 'https://forest.example.test' };
    const httpsApp = createApp({ config: httpsConfig, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
    const httpsLoop = new Browser(httpsApp, httpsConfig.publicBaseUrl);
    httpsLoop.address = '127.0.0.1';
    delete process.env.LF_METRICS_TOKEN;
    assert.equal((await httpsLoop.request('/metrics')).status, 404, 'https without a token is refused, even from loopback');
    process.env.LF_METRICS_TOKEN = `${MARK}_TOKEN`;
    assert.equal((await httpsLoop.request('/metrics')).status, 404);
    assert.equal((await httpsLoop.request('/metrics', { headers: { authorization: `Bearer ${MARK}_TOKEN` } })).status, 200);

    // renderMetrics works on any DB without environment access.
    const rendered = await renderMetrics(t.systemDb, now);
    for (const marker of markers) assert.equal(rendered.includes(marker), false);
  } finally {
    if (previous.metrics === undefined) delete process.env.LF_METRICS; else process.env.LF_METRICS = previous.metrics;
    if (previous.token === undefined) delete process.env.LF_METRICS_TOKEN; else process.env.LF_METRICS_TOKEN = previous.token;
    resetMetricsCounters();
  }
});

test('planted errors are stored without message content, shown in the console and listed by lf errors', { timeout: 30_000 }, async () => {
  const marker = `${MARK}_ERROR_MESSAGE`;
  const error = new Error(`${marker} with private content`);
  error.stack = `Error: ${marker} with private content\n    at pipelineStep (/app/apps/core/src/pipeline/runner.ts:42:9)\n    at run (/app/apps/core/src/index.ts:10:3)`;
  assert.equal(sanitizeStack(error).includes(marker), false);
  const changed = new Error('original message');
  void changed.stack;
  changed.message = 'changed message';
  assert.equal(sanitizeStack(changed), '', 'a stack whose header no longer matches is dropped entirely');

  // A real ModelHttpError carries up to 500 chars of response body; its multi-line message can
  // include lines that look like frames ("at 5pm ...") and must never be stored.
  const multi = `invalid request:\nDear reader,\nat 5pm the ${marker} secret meeting moves to the north door\nthanks`;
  const modelError = new ModelHttpError('LLM', 400, multi);
  assert.equal(sanitizeStack(modelError).includes(marker), false);
  assert.equal(sanitizeStack(modelError).includes('at 5pm'), false);
  const fixedNow = new Date();
  await recordError(t.systemDb, { place: 'task:pipeline_build', code: 'job-failed', error, now: fixedNow });
  await recordError(t.systemDb, { place: 'task:pipeline_build', code: 'job-failed', error, now: fixedNow });
  await recordError(t.systemDb, { place: 'model:chat', code: 'model-http-400', error: modelError, now: fixedNow });
  const row = (await sql<{ place: string; code: string; stack: string; count: number }>`select place, code, stack, count from error_event
    where place='task:pipeline_build' order by created_at desc limit 1`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.code, 'job-failed');
  assert.equal(row.count, 2, 'same place, code and stack in one minute are grouped');
  assert.match(row.stack, /at pipelineStep/);
  assert.equal(JSON.stringify(row).includes(marker), false, 'no message text is stored');
  const modelRow = (await sql<{ stack: string }>`select stack from error_event where code='model-http-400' limit 1`.execute(t.systemDb)).rows[0]!;
  assert.equal(JSON.stringify(modelRow).includes(marker), false);
  assert.equal(modelRow.stack.includes('at 5pm'), false);
  assert.match(modelRow.stack, /at .*:\d+:\d+/);

  // A 500 response records its route and code, without the error message. Point appDb at a dead
  // port so ingest fails after authentication, while systemDb still records the error.
  const admin = await account('Error console admin', { admin: true });
  const config = { ...readConfig(), db: t.config };
  const dead = createServer();
  await new Promise<void>(resolve => dead.listen(0, '127.0.0.1', resolve));
  const deadPort = (dead.address() as { port: number }).port;
  await new Promise<void>(resolve => dead.close(() => resolve()));
  const deadAppPool = createPool({ ...t.config, port: deadPort }, t.config.app, { max: 1, connectionTimeoutMillis: 150 });
  const device = await makeToken(t.systemDb, { workspaceSlug: admin.slug, userHandle: admin.handle, name: 'boom device', scopes: ['ingest'] });
  try {
    const failingApp = createApp({ config, appDb: createKysely(deadAppPool), systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
    const boom = await failingApp.request('/api/v1/ingest', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
      body: JSON.stringify({ items: [{ sourcePlatform: 'rss', sourceId: 'x', type: 'article', title: `${marker} title`, content: 'text' }] }),
    });
    assert.equal(boom.status, 500);
    assert.equal((await boom.text()).includes(marker), false);
  } finally {
    await deadAppPool.end();
  }
  const httpRow = await waitForError('http-500');
  assert.ok(httpRow, 'the 500 was recorded');
  assert.equal(JSON.stringify(httpRow).includes(marker), false);

  const app = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
  const adminBrowser = new Browser(app, config.publicBaseUrl);
  adminBrowser.cookies.set('lf_session', admin.sessionToken);
  const page = await adminBrowser.get('/admin');
  assert.match(page, /Recorded errors in the last 24 hours/);
  assert.match(page, /job-failed/);
  assert.match(page, /http-500/);
  assert.equal(page.includes(marker), false);

  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const env = { ...process.env, LF_DB_HOST: t.config.host, LF_DB_PORT: String(t.config.port), LF_DB_NAME: t.config.database };
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'errors'], { env });
  const listed = JSON.parse(stdout) as { windowHours: number; codes: Array<{ code: string; count: number }> };
  assert.equal(listed.windowHours, 24);
  assert.ok(listed.codes.some(group => group.code === 'job-failed'));
  assert.ok(listed.codes.some(group => group.code === 'http-500'));
  assert.equal(stdout.includes(marker), false);
});

test('deletion ledger is opt-in, and a failed ledger write keeps the deletion and warns lf check for 7 days', { timeout: 30_000 }, async () => {
  assert.equal(deletionLedgerPath({}), null, 'off unless LF_DELETION_LEDGER_FILE is set');
  const ws = await createWorkspaceUser(t.systemDb, 'Ledger failure workspace', 'reader');
  const dir = await mkdtemp(join(tmpdir(), 'lf-ledger-fail-'));
  try {
    const blocker = join(dir, 'not-a-directory');
    await writeFile(blocker, 'file');
    const result = await deleteAccount(t.systemDb, ws.userId, { ledgerPath: join(blocker, 'deletions.log') });
    assert.equal(result.ok, true, 'the reader deletion still succeeds');
    const left = (await sql<{ n: number }>`select count(*)::int as n from app_user where id=${ws.userId}`.execute(t.systemDb)).rows[0]!.n;
    assert.equal(left, 0, 'the account is really deleted');
    const row = await waitForError('deletion-ledger-write-failed');
    assert.equal(row.place, 'account:deletion-ledger');
    assert.equal(row.stack, '');
    const now = new Date();
    const checkEnv: NodeJS.ProcessEnv = { LF_CHECK_MIN_SAMPLE: '1', LF_CHECK_BACKUP_MAX_AGE_HOURS: 'off' };
    let problems = await runChecks(t.systemDb, { env: checkEnv, now, diskFreeBytes: async () => 100 * 1024 ** 3 });
    assert.ok(problems.some(line => /^deletion ledger:/.test(line)), problems.join('\n'));
    await sql`update error_event set created_at=${new Date(now.getTime() - 8 * 86_400_000)}
      where code='deletion-ledger-write-failed'`.execute(t.systemDb);
    problems = await runChecks(t.systemDb, { env: checkEnv, now, diskFreeBytes: async () => 100 * 1024 ** 3 });
    assert.ok(!problems.some(line => /^deletion ledger:/.test(line)), 'ledger warnings older than 7 days are not reported');
  } finally {
    await sql`delete from error_event where code='deletion-ledger-write-failed'`.execute(t.systemDb);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a hanging crash recorder still exits on the 3 s timer', { timeout: 8000 }, async () => {
  assert.equal(CRASH_EXIT_TIMEOUT_MS, 3000);
  const started = Date.now();
  const code = await new Promise<number>(resolve => {
    recordCrashAndExit({ record: () => new Promise(() => {}), exit: resolve });
  });
  const elapsed = Date.now() - started;
  assert.equal(code, 1);
  assert.ok(elapsed >= 2900 && elapsed < 5000, `exit timer fired after ${elapsed} ms`);
});

test('lf check reports each planted problem and exits non-zero', { timeout: 30_000 }, async () => {
  await sql`delete from error_event`.execute(t.systemDb);
  await sql`delete from llm_usage`.execute(t.systemDb);
  await sql`delete from pipeline_run`.execute(t.systemDb);
  await sql`delete from graphile_worker._private_jobs`.execute(t.systemDb);
  const ws = await account('Check workspace');
  const now = new Date();
  const baseEnv: NodeJS.ProcessEnv = {
    LF_CHECK_QUEUE_STUCK_SECONDS: '600',
    LF_CHECK_RUN_FAILURE_RATE: '0.5',
    LF_CHECK_MODEL_ERROR_RATE: '0.25',
    LF_CHECK_MIN_SAMPLE: '1',
    LF_CHECK_MIN_DISK_GB: '10',
    LF_CHECK_BACKUP_MAX_AGE_HOURS: '26',
  };
  const healthy = {
    env: baseEnv, now, diskFreeBytes: async () => 100 * 1024 ** 3, readStamp: async () => now.toISOString(),
  };
  assert.deepEqual(await runChecks(t.systemDb, healthy), []);

  // Queue stuck is measured from run_at, not created_at.
  const job = (await sql<{ id: string }>`select id from graphile_worker.add_job('reembed', '{}'::json)`.execute(t.systemDb)).rows[0]!;
  await sql`update graphile_worker._private_jobs set created_at=${new Date(now.getTime() - 3600_000)} where id=${job.id}`.execute(t.systemDb);
  assert.deepEqual(await runChecks(t.systemDb, healthy), [], 'an old created_at with a fresh run_at is not stuck');
  await sql`update graphile_worker._private_jobs set run_at=${new Date(now.getTime() - 3600_000)} where id=${job.id}`.execute(t.systemDb);
  let problems = await runChecks(t.systemDb, healthy);
  assert.ok(problems.some(line => /^queue stuck:/.test(line)), problems.join('\n'));
  await sql`delete from graphile_worker._private_jobs`.execute(t.systemDb);

  // Runs failing in the last hour; default minimum sample is 5.
  const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-01-02', ['build']);
  await sql`update pipeline_run set status='failed', finished_at=${now} where id=${run.id}`.execute(t.systemDb);
  const defaultSampleEnv = { ...baseEnv };
  delete defaultSampleEnv.LF_CHECK_MIN_SAMPLE;
  assert.deepEqual(await runChecks(t.systemDb, { ...healthy, env: defaultSampleEnv }), [], 'one failed run is below the default sample of 5');
  problems = await runChecks(t.systemDb, healthy);
  assert.ok(problems.some(line => /^runs failing:/.test(line)), problems.join('\n'));
  await sql`delete from pipeline_run where workspace_id=${ws.workspaceId}`.execute(t.systemDb);

  // Model errors over the threshold; grouped rows sum their counts.
  await recordError(t.systemDb, { place: 'model:chat', code: 'model-http-503', now });
  assert.deepEqual(await runChecks(t.systemDb, { ...healthy, env: defaultSampleEnv }), [], 'one model error is below the default sample of 5');
  problems = await runChecks(t.systemDb, healthy);
  assert.ok(problems.some(line => /^model errors:/.test(line)), problems.join('\n'));
  await sql`delete from error_event`.execute(t.systemDb);

  // Disk low.
  problems = await runChecks(t.systemDb, { ...healthy, diskFreeBytes: async () => 1024 ** 3 });
  assert.ok(problems.some(line => /^disk low:/.test(line)), problems.join('\n'));

  // Backup too old and missing, and disabled with 0 or off.
  problems = await runChecks(t.systemDb, { ...healthy, readStamp: async () => new Date(now.getTime() - 50 * 3600_000).toISOString() });
  assert.ok(problems.some(line => /^backup old:/.test(line)), problems.join('\n'));
  problems = await runChecks(t.systemDb, { ...healthy, readStamp: async () => null });
  assert.ok(problems.some(line => /^backup old:/.test(line)), problems.join('\n'));
  for (const disabled of ['0', 'off']) {
    assert.deepEqual(await runChecks(t.systemDb, {
      ...healthy, readStamp: async () => null,
      env: { ...baseEnv, LF_CHECK_BACKUP_MAX_AGE_HOURS: disabled },
    }), [], `backup check disabled with ${disabled}`);
  }

  // The CLI exits non-zero with one plain line per problem.
  const dir = await mkdtemp(join(tmpdir(), 'lf-check-'));
  try {
    const stamp = join(dir, 'last-good');
    await writeFile(stamp, now.toISOString());
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const env = {
      ...process.env, LF_DB_HOST: t.config.host, LF_DB_PORT: String(t.config.port), LF_DB_NAME: t.config.database,
      LF_BACKUP_STAMP_FILE: stamp, LF_CHECK_MIN_DISK_GB: '999999',
    };
    let failed = false;
    let stdout = '';
    try {
      await promisify(execFile)(process.execPath, [cli, 'check'], { env });
    } catch (error) {
      failed = true;
      stdout = (error as { stdout?: string }).stdout ?? '';
    }
    assert.equal(failed, true, 'lf check exits non-zero');
    const lines = stdout.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, stdout);
    assert.match(lines[0]!, /^disk low:/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
