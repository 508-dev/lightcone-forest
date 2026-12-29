// Hosted onboarding (#20): guided sequence, re-entry, time zone, optional extras, quota, thin states, and warm-instance speed.
// Invented data only; loopback fakes only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { JSDOM, VirtualConsole } from 'jsdom';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { signedIn, fakeModels, enrichFor, waitFor, assertCsrf, PASSWORD } from './run-fixtures.ts';
import { Browser, field, formValues } from './ui-helpers.ts';
import { hashToken } from '../src/tokens.ts';
import { FakeSmtp } from './fake-smtp.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { saveFeatures } from '../src/instance/features.ts';
import { saveMailSettings } from '../src/mail/settings.ts';
import { runMailJob } from '../src/mail/send.ts';
import { createPlan, assignPlan, workspaceUsage, checkManualBuildAllowed } from '../src/quotas.ts';
import { PACKS } from '../src/packs/schema.ts';
import { addPack } from '../src/packs/actions.ts';
import { runSharedPrefetchJob } from '../src/prefetch/runner.ts';
import { savePrefetchSettings } from '../src/prefetch/settings.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { renderEdition } from '../src/edition/render.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { IANA_TIMEZONES } from '../src/edition/window.ts';

let t: TestDb;
let models: Awaited<ReturnType<typeof fakeModels>>;
let adminUserId = '';
let smtp: FakeSmtp;
const savedEnv = {
  LF_SECRETS_KEY: process.env.LF_SECRETS_KEY,
  LF_INBOUND_DOMAIN: process.env.LF_INBOUND_DOMAIN,
  LF_INBOUND_TOKEN: process.env.LF_INBOUND_TOKEN,
  LF_QUOTAS: process.env.LF_QUOTAS,
};

before(async () => {
  delete process.env.LF_QUOTAS;
  t = await setupTestDb();
  models = await fakeModels();
  smtp = new FakeSmtp();
  await smtp.listen();
  const admin = await signedIn(t, 'Hosted onboarding admin', { enrich: enrichFor(models.url), jobsEnabled: true });
  adminUserId = admin.userId;
  await sql`update app_user set is_admin = true where id = ${adminUserId}`.execute(t.systemDb);
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: '', password: '',
    fromAddress: 'noreply@onboarding.example.test', fromName: 'Lightcone Forest', replyTo: '', allowSelfSigned: false,
    globalHourlyLimit: '200',
  }, null, {});
});

after(async () => {
  if (smtp) await smtp.close();
  if (models) await models.close();
  if (t) await teardownTestDb(t);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function setHostedMode(on: boolean, opts: { signup?: 'closed' | 'open'; readerSchedules?: boolean; sharedPrefetch?: boolean } = {}) {
  await saveFeatures(t.systemDb, {
    signup: opts.signup ?? (on ? 'open' : 'closed'),
    billing: on,
    quotas: on,
    reader_schedules: opts.readerSchedules ?? on,
    packs: true,
    shared_prefetch: opts.sharedPrefetch ?? false,
    search_indexing: 'off',
    edition_mail: false,
  }, adminUserId);
}

function parse(body: string) {
  const dom = new JSDOM(body);
  const doc = dom.window.document;
  const words = doc.body.textContent!.replace(/\s+/g, ' ').trim();
  const primaries = [...doc.querySelectorAll('.btn--primary')].map(el => el.textContent!.replace(/\s+/g, ' ').trim());
  const links = [...doc.querySelectorAll('a[href]')].map(el => el.getAttribute('href')!);
  dom.window.close();
  return { words, primaries, links };
}

async function fakeFeedWeb(feedBodies: Record<string, string>, articleHtml?: string) {
  let feedCalls = 0;
  let articleCalls = 0;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/robots.txt') {
      res.setHeader('content-type', 'text/plain');
      res.end('');
      return;
    }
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
      // Map every pack feed URL or test URL to our loopback server using its host+path or fallback '/default-feed.xml'.
      const key = feedBodies[target.pathname] !== undefined ? target.pathname : (feedBodies[`/${target.hostname}${target.pathname}`] !== undefined ? `/${target.hostname}${target.pathname}` : (target.pathname.includes('/article/') ? target.pathname : '/default-feed.xml'));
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
    if (req.url?.endsWith('/models')) {
      calls.models++;
      res.end('{"data":[]}');
      return;
    }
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

test('hosted sequence never shows model settings or the word "model", env vars, or internal URLs across every step and state', async () => {
  await setHostedMode(true);
  delete process.env.LF_SECRETS_KEY;
  process.env.LF_INBOUND_DOMAIN = 'news.onboarding.example.test';
  process.env.LF_INBOUND_TOKEN = 'synthetic-inbound-token-at-least-32-chars-long';
  try {
    const reader = await signedIn(t, 'Hosted no models', { enrich: enrichFor(models.url), jobsEnabled: true });
    // Hosted reader cannot access /start/models.
    assert.equal((await reader.browser.request('/start/models')).status, 403);

    const pages: Array<[string, string]> = [];
    // Step 1: Sources
    pages.push(['/start/sources', await reader.browser.get('/start/sources')]);
    // Step 2: Time zone
    pages.push(['/start/timezone', await reader.browser.get('/start/timezone')]);
    // Step 3: Extras (with forwarding configured and LF_SECRETS_KEY absent)
    pages.push(['/start/extras', await reader.browser.get('/start/extras')]);
    // Step 4: First edition (missing sources)
    pages.push(['/start/first-edition (no sources)', await reader.browser.get('/start/first-edition')]);

    // Add a source so Step 4 shows ready state.
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    pages.push(['/start/first-edition (ready)', await reader.browser.get('/start/first-edition')]);

    // Active run state on Step 4.
    const started = await reader.browser.post('/start/first-edition', { day: '2026-12-18' }, reader.csrf);
    assert.equal(started.status, 303);
    const runLoc = started.headers.get('location')!;
    assert.match(runLoc, /^\/start\/first-edition\?run=/);
    const buildingHtml = await reader.browser.get(runLoc);
    assert.match(buildingHtml, /Gathering stories/);
    assert.match(buildingHtml, /Summarising/);
    assert.match(buildingHtml, /Laying out your edition/);
    assert.doesNotMatch(buildingHtml, /Fetch Hacker News|Poll feeds|Enrich the day|Social signals|Build the edition/, 'hosted first edition hides internal pipeline step names');
    assert.doesNotMatch(buildingHtml, /Stop after the current item/, 'hosted first edition does not offer stopping the build');
    pages.push(['/start/first-edition (building)', buildingHtml]);

    // Running step with a model-related message (mutation M11): hosted readers see safe copy, not the raw log.
    const runId = new URL(runLoc, 'http://127.0.0.1').searchParams.get('run')!;
    await sql`update pipeline_run set status = 'running' where id = ${runId}`.execute(t.systemDb);
    await sql`update pipeline_step set status = 'running', message = 'The language model endpoint did not answer. Check Settings → Models.'
      where run_id = ${runId} and name = 'enrich'`.execute(t.systemDb);
    pages.push(['/start/first-edition (running model text)', await reader.browser.get(runLoc)]);

    // Failed run whose stored step message explicitly mentions "model" and "Settings → Models".
    await sql`update pipeline_run set status = 'failed', finished_at = now() where id = ${runId}`.execute(t.systemDb);
    await sql`update pipeline_step set status = 'failed', message = 'The language model endpoint did not answer. Check Settings → Models.'
      where run_id = ${runId} and name = 'enrich'`.execute(t.systemDb);
    pages.push(['/start/first-edition (failed)', await reader.browser.get(runLoc)]);

    // Empty-build state (done with no edition); a done step with model text gets the neutral wording (N2).
    await sql`update pipeline_step set status = 'done', message = 'Finished.' where run_id = ${runId} and name <> 'build'`.execute(t.systemDb);
    await sql`update pipeline_step set status = 'done', message = ${'Some model calls were skipped over today\'s model token limit.'}
      where run_id = ${runId} and name = 'enrich'`.execute(t.systemDb);
    await sql`update pipeline_step set status = 'skipped', message = 'No stories are available for this day.' where run_id = ${runId} and name = 'build'`.execute(t.systemDb);
    await sql`update pipeline_run set status = 'done' where id = ${runId}`.execute(t.systemDb);
    const emptyBuildHtml = await reader.browser.get(runLoc);
    assert.match(emptyBuildHtml, /Some summaries were skipped today\./, 'done steps with model text use neutral wording');
    pages.push(['/start/first-edition (empty build)', emptyBuildHtml]);

    // Complete state (edition exists).
    await sql`insert into edition(workspace_id, kind, period, title, html, trace)
      values (${reader.workspaceId}, 'daily', '2026-12-18', 'Daily edition — 2026-12-18', '<p>ok</p>', '{"stories":[]}')`.execute(t.systemDb);
    pages.push(['/start/first-edition (complete)', await reader.browser.get('/start/first-edition')]);

    // Walk every step and grep for "model" (case-insensitive), env vars, and internal URLs.
    for (const [label, body] of pages) {
      assert.doesNotMatch(body, /model/i, `${label} must not contain "model" anywhere`);
      assert.doesNotMatch(body, /LF_SECRETS_KEY|LF_LLM_|LF_EMBEDDING_|LF_JOBS/, `${label} must not leak env vars`);
      assert.ok(!body.includes(models.url), `${label} must not leak internal model URL`);
      assert.doesNotMatch(body, /\/settings\/models|\/start\/models/, `${label} must not link to model settings`);
    }

    // Hosted instance admin STILL keeps the self-hosted sequence with Models step.
    const adminSession = await signedIn(t, 'Hosted admin keeps self-hosted flow', { enrich: enrichFor(models.url), jobsEnabled: true });
    await sql`update app_user set is_admin = true where id = ${adminSession.userId}`.execute(t.systemDb);
    const adminSources = await adminSession.browser.get('/start/sources');
    assert.match(parse(adminSources).words, /Step 3 of 5/);
    assert.equal((await adminSession.browser.request('/start/models')).status, 200);
  } finally {
    await setHostedMode(false);
    delete process.env.LF_INBOUND_DOMAIN;
    delete process.env.LF_INBOUND_TOKEN;
  }
});

test('re-entry via /start lands on the exact next incomplete step, and unverified notice comes first', async () => {
  await setHostedMode(true);
  try {
    const reader = await signedIn(t, 'Hosted re-entry', { enrich: enrichFor(models.url), jobsEnabled: true });

    // Unverified hosted reader: /start and every /start/* route redirect to /today so unverified notice comes first.
    await sql`update login_identity set email_verified_at = null where user_id = ${reader.userId}`.execute(t.systemDb);
    for (const path of ['/start', '/start/sources', '/start/timezone', '/start/extras', '/start/first-edition']) {
      const res = await reader.browser.request(path);
      assert.equal(res.status, 303, `unverified ${path} redirects`);
      assert.equal(res.headers.get('location'), '/today', `unverified ${path} lands on /today`);
    }
    const todayUnverified = await reader.browser.get('/today');
    assert.match(todayUnverified, /Verify your email address/);

    // Verify the email -> sequence begins at Step 1 (/start/sources).
    await sql`update login_identity set email_verified_at = now() where user_id = ${reader.userId}`.execute(t.systemDb);
    assert.equal((await reader.browser.request('/start')).headers.get('location'), '/start/sources');

    // Step 1 requires at least one source; submitting empty stays on /start/sources with an error and has no Skip link.
    const sourcesHtml = await reader.browser.get('/start/sources');
    assert.doesNotMatch(sourcesHtml, /Skip for now/);
    assert.match(sourcesHtml, new RegExp(`More packs \\(${PACKS.length - 3}\\)`), 'packs beyond the first three are folded');
    assert.match(sourcesHtml, /No packs selected yet/);
    const emptySubmit = await reader.browser.post('/start/sources', {}, reader.csrf);
    assert.equal(emptySubmit.status, 303);
    assert.equal(emptySubmit.headers.get('location'), '/start/sources');
    assert.match(parse(await reader.browser.get('/start/sources')).words, /Choose at least one starter pack/);

    // Pick two starter packs at once -> redirects to Step 2 (/start/timezone).
    const p1 = PACKS[0]!;
    const p2 = PACKS[1]!;
    const pickTwo = await reader.browser.post('/start/sources', { [`pack_${p1.id}`]: '1', [`pack_${p2.id}`]: '1' }, reader.csrf);
    assert.equal(pickTwo.status, 303);
    assert.equal(pickTwo.headers.get('location'), '/start/timezone');
    const subCount = Number((await sql<{ n: number }>`select count(*)::int as n from subscription where workspace_id = ${reader.workspaceId} and ended_at is null`.execute(t.systemDb)).rows[0]!.n);
    assert.ok(subCount >= p1.feeds.length + p2.feeds.length - 2, 'both starter packs subscribed at once');
    assert.match(await reader.browser.get('/start/sources'), /2 packs selected/, 'the sources step counts the selected packs near the primary button');

    // Leave mid-way after Step 1 -> /start lands on Step 2 (/start/timezone), and Today sends the reader back into the sequence.
    assert.equal((await reader.browser.request('/start')).headers.get('location'), '/start/timezone');
    const midWayToday = await reader.browser.get('/today');
    assert.ok(parse(midWayToday).links.includes('/start'), 'hosted Today links back into onboarding until setup is finished');
    assert.ok(!midWayToday.includes('action="/runs"') || midWayToday.includes('id="make"'), 'Today does not bypass onboarding with a direct run form');
    const freshLogin = new Browser(reader.app);
    const loginCsrf = field(await freshLogin.get('/login'), 'csrf');
    const loginMidWay = await freshLogin.post('/login', { email: reader.email, password: PASSWORD, next: '/today' }, loginCsrf);
    assert.equal(loginMidWay.status, 303);
    assert.equal(loginMidWay.headers.get('location'), '/start', 'signing in mid-way returns to onboarding');
    assert.match(await freshLogin.get('/start'), /Your time zone/);

    // Save Step 2 explicitly with UTC -> redirects to Step 3 (/start/extras) and /start remembers Step 2 is done even for UTC.
    const saveTz = await reader.browser.post('/start/timezone', { timezone: 'UTC' }, reader.csrf);
    assert.equal(saveTz.status, 303);
    assert.equal(saveTz.headers.get('location'), '/start/extras');
    assert.equal((await reader.browser.request('/start')).headers.get('location'), '/start/extras');

    // Leave mid-way on Step 3, then skip Step 3 in one tap -> redirects to Step 4 (/start/first-edition).
    const extrasHtml = await reader.browser.get('/start/extras');
    assert.match(extrasHtml, /Time zone saved \(UTC\)/, 'the saved flash is shown on the step that saved');
    const extrasDom = new JSDOM(extrasHtml);
    try {
      const skipBtn = extrasDom.window.document.querySelector('button[name="skip"][value="1"]');
      assert.ok(skipBtn, 'optional extras step must offer a one-tap skip button');
      assert.match(skipBtn!.textContent!, /Skip for now/);
      assert.equal(extrasDom.window.document.querySelectorAll('details[open]').length, 0, 'optional cards start folded');
    } finally { extrasDom.window.close(); }

    const skipExtras = await reader.browser.post('/start/extras', { skip: '1' }, reader.csrf);
    assert.equal(skipExtras.status, 303);
    assert.equal(skipExtras.headers.get('location'), '/start/first-edition');

    // Leave mid-way after Step 3 -> /start lands directly on Step 4 (/start/first-edition).
    assert.equal((await reader.browser.request('/start')).headers.get('location'), '/start/first-edition');
    // Once every setup step is done, signing in returns to Today rather than bouncing back to /start.
    const finishedLogin = new Browser(reader.app);
    const finishedCsrf = field(await finishedLogin.get('/login'), 'csrf');
    const loginFinished = await finishedLogin.post('/login', { email: reader.email, password: PASSWORD, next: '/today' }, finishedCsrf);
    assert.equal(loginFinished.status, 303);
    assert.equal(loginFinished.headers.get('location'), '/today');

    await assertCsrf(reader.browser, reader.csrf, ['/start/timezone', '/start/extras', '/start/first-edition'], { timezone: 'UTC' });
  } finally {
    await setHostedMode(false);
  }
});

test('sign-in redirects respect admins, unverified readers, explicit next and the verify link', async () => {
  await setHostedMode(true);
  try {
    const loginAs = async (app: Browser['app'], email: string, next?: string) => {
      const b = new Browser(app);
      const csrf = field(await b.get('/login'), 'csrf');
      const res = await b.post('/login', { email, password: PASSWORD, ...(next === undefined ? {} : { next }) }, csrf);
      return { browser: b, res };
    };

    // An explicit next wins over hosted onboarding (M13).
    const reader = await signedIn(t, 'Sign in next reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    const explicit = await loginAs(reader.app, reader.email, '/editions');
    assert.equal(explicit.res.status, 303);
    assert.equal(explicit.res.headers.get('location'), '/editions');

    // Default next /today enters onboarding for a verified hosted reader with no sources.
    const defaultNext = await loginAs(reader.app, reader.email, '/today');
    assert.equal(defaultNext.res.headers.get('location'), '/start');

    // An unverified hosted reader stays on Today so the verification notice comes first (M5).
    await sql`update login_identity set email_verified_at = null where user_id = ${reader.userId}`.execute(t.systemDb);
    const unverified = await loginAs(reader.app, reader.email, '/today');
    assert.equal(unverified.res.status, 303);
    assert.equal(unverified.res.headers.get('location'), '/today');

    // Hosted admins keep the self-hosted flow and land on Today (M6 / M10).
    const admin = await signedIn(t, 'Sign in hosted admin', { enrich: enrichFor(models.url), jobsEnabled: true });
    await sql`update app_user set is_admin = true where id = ${admin.userId}`.execute(t.systemDb);
    const adminLogin = await loginAs(admin.app, admin.email, '/today');
    assert.equal(adminLogin.res.status, 303);
    assert.equal(adminLogin.res.headers.get('location'), '/today');

    const token = `review-admin-verify-${process.pid}`;
    await sql`insert into setup_token(user_id, token_hash, purpose, expires_at)
      values (${admin.userId}, ${hashToken(token)}, 'verify', now() + interval '1 hour')`.execute(t.systemDb);
    const verifyCsrf = field(await admin.browser.get(`/verify/${token}`), 'csrf');
    const verified = await admin.browser.post(`/verify/${token}`, {}, verifyCsrf);
    assert.equal(verified.status, 200, 'verifying as an admin does not redirect into onboarding');
    assert.equal(verified.headers.get('location'), null);
    const verifiedBody = await verified.text();
    assert.match(verifiedBody, /Email verified/);
    assert.doesNotMatch(verifiedBody, /next=%2Fstart/, 'an admin is not sent to hosted onboarding from the verify link');
    assert.match(verifiedBody, /href="\/login"/);
  } finally {
    await setHostedMode(false);
  }
});

test('Step 1 supports OPML import and single feed URL discovery', async () => {
  await setHostedMode(true);
  const feedXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Harbor Gazette</title>
    <item><guid>g1</guid><title>Ferry schedule</title><link>https://gazette.example.test/ferries</link></item></channel></rss>`;
  const web = await fakeFeedWeb({ '/feed.xml': feedXml });
  try {
    // 1. OPML import on /start/sources
    const opmlReader = await signedIn(t, 'Hosted OPML reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    const xml = '<opml version="2.0"><body><outline text="Transit"><outline text="Rail Notes" xmlUrl="https://rail.example.test/rss.xml"/></outline></body></opml>';
    const form = new FormData();
    form.append('csrf', opmlReader.csrf);
    form.append('opml', new File([xml], 'feeds.opml', { type: 'text/xml' }));
    const opmlRes = await opmlReader.browser.request('/start/sources', {
      method: 'POST',
      headers: { origin: opmlReader.browser.origin },
      body: form,
    });
    assert.equal(opmlRes.status, 303);
    assert.equal(opmlRes.headers.get('location'), '/start/timezone');
    const imported = (await sql<{ folder: string | null }>`select folder from subscription where workspace_id = ${opmlReader.workspaceId} and ended_at is null`.execute(t.systemDb)).rows;
    assert.equal(imported.length, 1);
    assert.equal(imported[0]!.folder, 'Transit');

    // 2. Single feed URL on /start/sources
    const urlReader = await signedIn(t, 'Hosted URL reader', { enrich: enrichFor(models.url), jobsEnabled: true }, web.network);
    const urlRes = await urlReader.browser.post('/start/sources', { feed: 'https://gazette.example.test/feed.xml' }, urlReader.csrf);
    assert.equal(urlRes.status, 303);
    assert.equal(urlRes.headers.get('location'), '/start/timezone');
    const added = (await sql<{ url: string }>`select s.config->>'url' as url from subscription sub join source s on s.id = sub.source_id
      where sub.workspace_id = ${urlReader.workspaceId} and sub.ended_at is null`.execute(t.systemDb)).rows;
    assert.equal(added.length, 1);
    assert.equal(added[0]!.url, 'https://gazette.example.test/feed.xml');
  } finally {
    await web.close();
    await setHostedMode(false);
  }
});

test('Step 2 time zone: works without JS with sensible default, enhances with app.js, and aligns morning schedule', async () => {
  await setHostedMode(true, { readerSchedules: true });
  try {
    const reader = await signedIn(t, 'Hosted timezone reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);

    // Without JavaScript: plain <select> with UTC selected and clear explanation of edition day + schedule.
    const tzHtml = await reader.browser.get('/start/timezone');
    const { words } = parse(tzHtml);
    assert.match(words, /which day’s stories belong in each edition/i);
    assert.match(words, /schedule/i);
    const appJs = readFileSync(new URL('../src/server/ui/app.js', import.meta.url), 'utf8');
    const dom = new JSDOM(tzHtml, { url: 'http://127.0.0.1:47801/start/timezone', runScripts: 'outside-only' });
    try {
      const select = dom.window.document.querySelector('select#timezone') as HTMLSelectElement;
      assert.ok(select, 'time zone uses a plain <select>');
      assert.equal(select.value, 'UTC', 'sensible default without JavaScript is UTC');
      assert.ok(select.hasAttribute('data-local-timezone'), 'carries progressive enhancement attribute before saved');

      // Progressive enhancement: mock Intl.DateTimeFormat().resolvedOptions().timeZone and run app.js.
      const OrigDtf = dom.window.Intl.DateTimeFormat;
      dom.window.Intl.DateTimeFormat = function (...args: unknown[]) {
        const inst = new (OrigDtf as unknown as new (...a: unknown[]) => Intl.DateTimeFormat)(...args);
        const origResolved = inst.resolvedOptions.bind(inst);
        inst.resolvedOptions = () => ({ ...origResolved(), timeZone: 'America/Chicago' });
        return inst;
      } as unknown as typeof Intl.DateTimeFormat;
      dom.window.eval(appJs);
      assert.equal(select.value, 'America/Chicago', 'app.js sets browser time zone into the select');
    } finally { dom.window.close(); }

    const aliasDom = new JSDOM(tzHtml, { url: 'http://127.0.0.1:47801/start/timezone', runScripts: 'outside-only' });
    try {
      const orig = aliasDom.window.Intl.DateTimeFormat;
      aliasDom.window.Intl.DateTimeFormat = function (...args: unknown[]) {
        const inst = new (orig as unknown as new (...a: unknown[]) => Intl.DateTimeFormat)(...args);
        const resolved = inst.resolvedOptions.bind(inst);
        inst.resolvedOptions = () => ({ ...resolved(), timeZone: 'Pacific/UnknownTestZone' });
        return inst;
      } as unknown as typeof Intl.DateTimeFormat;
      aliasDom.window.eval(appJs);
      const aliasSelect = aliasDom.window.document.querySelector('select#timezone') as HTMLSelectElement;
      assert.equal(aliasSelect.value, 'Pacific/UnknownTestZone', 'an unrecognised browser zone is added rather than silently left on UTC');
      assert.ok([...aliasSelect.options].some(option => option.value === 'Pacific/UnknownTestZone'), 'the option is appended to the select');
    } finally { aliasDom.window.close(); }

    // Submit the time zone -> saves setting AND ensures default 06:00 schedule in that zone.
    const saved = await reader.browser.post('/start/timezone', { timezone: 'America/Chicago' }, reader.csrf);
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.get('location'), '/start/extras');
    const sched = (await sql<{ enabled: boolean; local_time: string }>`select enabled, local_time from edition_schedule where workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0];
    assert.ok(sched, 'default morning schedule created');
    assert.equal(sched!.enabled, true);
    assert.equal(sched!.local_time, '06:00');

    // Revisiting /start/timezone keeps America/Chicago selected and drops data-local-timezone so JS won't overwrite it.
    const revisit = new JSDOM(await reader.browser.get('/start/timezone'));
    try {
      const sel = revisit.window.document.querySelector('select#timezone') as HTMLSelectElement;
      assert.equal(sel.value, 'America/Chicago');
      assert.equal(sel.hasAttribute('data-local-timezone'), false);
    } finally { revisit.window.close(); }
  } finally {
    await setHostedMode(false);
  }
});

test('time zone validation rejects offsets, wrong case, unknown zones and control characters, and maps POSIX and legacy aliases', async () => {
  await setHostedMode(true, { readerSchedules: true });
  try {
    const storedZone = async (ws: string) => (await sql<{ value: unknown }>`select value from workspace_setting
      where workspace_id=${ws} and key='edition.timezone'`.execute(t.systemDb)).rows[0]?.value;
    const reader = await signedIn(t, 'Hosted timezone validation reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);

    for (const bad of ['+05:00', 'europe/london', 'Etc/GMT+15', 'Mars/Phobos', 'UTC+5', '"><script>alert(1)</script>']) {
      const res = await reader.browser.post('/start/timezone', { timezone: bad }, reader.csrf);
      assert.equal(res.status, 303, bad);
      assert.equal(res.headers.get('location'), '/start/timezone', bad);
      assert.equal(await storedZone(reader.workspaceId), undefined, `${bad} is not stored`);
    }
    const errorPage = await reader.browser.get('/start/timezone');
    assert.match(errorPage, /Choose a time zone from the list/);
    assert.doesNotMatch(errorPage, /<script>alert/);

    const nul = await reader.browser.post('/start/timezone', { timezone: 'Europe/Berlin\u0000' }, reader.csrf);
    assert.equal(nul.status, 400, 'control characters give a 400, not a 500');
    assert.equal(await storedZone(reader.workspaceId), undefined);
    assert.match(await nul.text(), /Choose a time zone from the list\./);
    const control = await reader.browser.post('/start/timezone', { timezone: 'Europe/Berlin\u0007' }, reader.csrf);
    assert.equal(control.status, 400);

    const valid = await reader.browser.post('/start/timezone', { timezone: 'Europe/Berlin' }, reader.csrf);
    assert.equal(valid.headers.get('location'), '/start/extras');
    assert.equal(await storedZone(reader.workspaceId), 'Europe/Berlin');
    for (const [input, expected] of [
      ['Asia/Calcutta', 'Asia/Kolkata'],
      ['EST5EDT', 'America/New_York'], ['CST6CDT', 'America/Chicago'],
      ['MST7MDT', 'America/Denver'], ['PST8PDT', 'America/Los_Angeles'],
      ['GMT', 'UTC'], ['Etc/GMT', 'UTC'], ['Etc/UTC', 'UTC'], ['Etc/Universal', 'UTC'],
      ['Universal', 'UTC'], ['Zulu', 'UTC'], ['UCT', 'UTC'],
    ] as const) {
      const alias = await reader.browser.post('/start/timezone', { timezone: input }, reader.csrf);
      assert.equal(alias.headers.get('location'), '/start/extras', input);
      assert.equal(await storedZone(reader.workspaceId), expected, `${input} is stored as ${expected}`);
    }
    const fixed = await reader.browser.post('/start/timezone', { timezone: 'Etc/GMT-5' }, reader.csrf);
    assert.equal(fixed.headers.get('location'), '/start/extras');
    assert.equal(await storedZone(reader.workspaceId), 'Etc/GMT-5');

    // Settings → Edition shares the same validator and rejects control characters without a 500.
    const settingsReader = await signedIn(t, 'Hosted timezone settings reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    const editionPath = '/settings/edition';
    const invalidSettings = formValues(await settingsReader.browser.get(editionPath), editionPath);
    invalidSettings['edition.timezone'] = '+05:00';
    await settingsReader.browser.post(editionPath, invalidSettings, invalidSettings.csrf!);
    assert.match(await settingsReader.browser.get(editionPath), /Time zone: choose a time zone from the list\./);
    const settingsStored = async (ws: string) => (await sql<{ value: unknown }>`select value from workspace_setting
      where workspace_id=${ws} and key='edition.timezone'`.execute(t.systemDb)).rows[0]?.value;
    assert.equal(await settingsStored(settingsReader.workspaceId), undefined);
    const validSettings = formValues(await settingsReader.browser.get(editionPath), editionPath);
    validSettings['edition.timezone'] = 'Asia/Tokyo';
    await settingsReader.browser.post(editionPath, validSettings, validSettings.csrf!);
    assert.equal(await settingsStored(settingsReader.workspaceId), 'Asia/Tokyo');
    const nulSettings = formValues(await settingsReader.browser.get(editionPath), editionPath);
    nulSettings['edition.timezone'] = 'Asia/Tokyo\u0000';
    const nulRes = await settingsReader.browser.post(editionPath, nulSettings, nulSettings.csrf!);
    assert.equal(nulRes.status, 400);
    assert.equal(await settingsStored(settingsReader.workspaceId), 'Asia/Tokyo');

    // A stored non-canonical zone is preselected as its resolved canonical zone, and saving works unchanged.
    const storedReader = await signedIn(t, 'Stored zone settings reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    for (const [raw, expected] of [
      ['GMT', 'UTC'], ['Etc/GMT+5', 'Etc/GMT+5'], ['EST5EDT', 'America/New_York'],
      ['CST6CDT', 'America/Chicago'], ['MST7MDT', 'America/Denver'], ['PST8PDT', 'America/Los_Angeles'],
      ['europe/london', 'Europe/London'], ['+05:00', 'UTC'], ['Asia/Calcutta', 'Asia/Kolkata'],
    ] as const) {
      await sql`insert into workspace_setting(workspace_id, key, value)
        values (${storedReader.workspaceId}, 'edition.timezone', ${JSON.stringify(raw)}::jsonb)
        on conflict (workspace_id, key) do update set value = excluded.value`.execute(t.systemDb);
      const page = await storedReader.browser.get(editionPath);
      const select = new JSDOM(page).window.document.querySelector('select[name="edition.timezone"]') as HTMLSelectElement;
      assert.equal(select.value, expected, `stored ${raw} is shown as ${expected}`);
      const values = formValues(page, editionPath);
      const save = await storedReader.browser.post(editionPath, values, values.csrf!);
      assert.equal(save.status, 303);
      assert.match(await storedReader.browser.get(editionPath), /Edition saved/);
      assert.equal(await settingsStored(storedReader.workspaceId), expected);
    }
  } finally {
    await setHostedMode(false);
  }
});

test('saving a time zone never overrides a custom or already-run schedule, but creates a missing default', async () => {
  await setHostedMode(true, { readerSchedules: true });
  try {
    const schedule = async (ws: string) => (await sql<{ enabled: boolean; local_time: string; last_day: string | null; last_outcome: string | null }>`
      select enabled, local_time, last_day, last_outcome from edition_schedule where workspace_id=${ws}`.execute(t.systemDb)).rows[0];
    const reader = await signedIn(t, 'Schedule override reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    await reader.browser.post('/start/timezone', { timezone: 'Europe/Berlin' }, reader.csrf);
    assert.equal((await schedule(reader.workspaceId))!.enabled, true);
    assert.equal((await schedule(reader.workspaceId))!.local_time, '06:00');

    // A custom time is kept when the zone changes.
    await sql`update edition_schedule set local_time='07:30' where workspace_id=${reader.workspaceId}`.execute(t.systemDb);
    await reader.browser.post('/start/timezone', { timezone: 'Asia/Tokyo' }, reader.csrf);
    assert.deepEqual({ ...(await schedule(reader.workspaceId))!, last_day: null, last_outcome: null }, {
      enabled: true, local_time: '07:30', last_day: null, last_outcome: null,
    });

    // A disabled schedule stays disabled.
    await sql`update edition_schedule set enabled=false where workspace_id=${reader.workspaceId}`.execute(t.systemDb);
    await reader.browser.post('/start/timezone', { timezone: 'UTC' }, reader.csrf);
    assert.equal((await schedule(reader.workspaceId))!.enabled, false);
    assert.equal((await schedule(reader.workspaceId))!.local_time, '07:30');

    // An already-run schedule is left completely untouched.
    await sql`update edition_schedule set enabled=true, local_time='21:15', last_day='2026-12-20', last_outcome='queued'
      where workspace_id=${reader.workspaceId}`.execute(t.systemDb);
    await reader.browser.post('/start/timezone', { timezone: 'America/Chicago' }, reader.csrf);
    assert.deepEqual(await schedule(reader.workspaceId), {
      enabled: true, local_time: '21:15', last_day: '2026-12-20', last_outcome: 'queued',
    });

    // A workspace with no schedule row gets the default 06:00 schedule in the chosen zone.
    const fresh = await signedIn(t, 'Schedule missing row reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await fresh.browser.post('/start/sources', { hn: '1' }, fresh.csrf);
    await sql`delete from edition_schedule where workspace_id=${fresh.workspaceId}`.execute(t.systemDb);
    await fresh.browser.post('/start/timezone', { timezone: 'Europe/London' }, fresh.csrf);
    const created = await schedule(fresh.workspaceId);
    assert.ok(created, 'a missing schedule row is created');
    assert.equal(created!.enabled, true);
    assert.equal(created!.local_time, '06:00');
  } finally {
    await setHostedMode(false);
  }
});

test('Step 3 optional extras: forwarding shown only when configured, inline address creation works', async () => {
  await setHostedMode(true);
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  delete process.env.LF_INBOUND_DOMAIN;
  delete process.env.LF_INBOUND_TOKEN;
  try {
    const reader = await signedIn(t, 'Hosted extras reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    await reader.browser.post('/start/timezone', { timezone: 'UTC' }, reader.csrf);

    // Without forwarding configured: social + Reddit cards shown, forwarding card omitted.
    const noFwd = await reader.browser.get('/start/extras');
    assert.match(noFwd, /id="extra-social"/);
    assert.match(noFwd, /id="extra-reddit"/);
    assert.doesNotMatch(noFwd, /id="extra-newsletters"/);
    assert.match(noFwd, /See what people you follow discuss\./);
    assert.match(noFwd, /Add the Reddit posts you scroll past\./);
    const extrasDom = new JSDOM(noFwd);
    try {
      const doc = extrasDom.window.document;
      const row = doc.querySelector('.flow-actions__links');
      assert.ok(row, 'Skip and Back sit in one row');
      assert.match(row!.textContent!, /Skip for now/);
      assert.match(row!.textContent!, /Back/);
    } finally { extrasDom.window.close(); }

    // With forwarding configured: forwarding card appears and creates an address right from Step 3.
    process.env.LF_INBOUND_DOMAIN = 'news.onboarding.example.test';
    process.env.LF_INBOUND_TOKEN = 'synthetic-inbound-token-at-least-32-chars-long';
    const withFwd = await reader.browser.get('/start/extras');
    assert.match(withFwd, /id="extra-newsletters"/);
    assert.match(withFwd, /Send newsletters to a private address\./);
    const created = await reader.browser.post('/start/extras/forwarding', {}, reader.csrf);
    assert.equal(created.status, 303);
    assert.equal(created.headers.get('location'), '/start/extras#extra-newsletters');
    const afterCreate = await reader.browser.get('/start/extras');
    const shownAddress = /<code id="onboarding-forwarding-address">([\s\S]*?)<\/code>/.exec(afterCreate)?.[1]?.replace(/<wbr>/g, '') ?? '';
    assert.match(shownAddress, /@news\.onboarding\.example\.test/);
    assert.match(afterCreate, /data-copy="#onboarding-forwarding-address"/);
  } finally {
    await setHostedMode(false);
    delete process.env.LF_INBOUND_DOMAIN;
    delete process.env.LF_INBOUND_TOKEN;
  }
});

test('Step 3 Mastodon: the field is labelled and described, and each connection error comes through the real form', async () => {
  await setHostedMode(true);
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  const secret = 'invented-onboarding-token-5b1e', body = '{"error":"leaked-body-2c9a"}';
  const calls: string[] = [];
  let mode = '401' as '401' | '403' | 'network';
  const deps = {
    resolveFn: async (host: string) => [{ address: host.startsWith('internal.') ? '10.0.0.8' : '93.184.216.34', family: 4 }],
    fetchFn: async (url: string) => {
      calls.push(url);
      if (mode === 'network') throw new Error(`connect ECONNREFUSED internal-host-8d20 ${secret}`);
      return new Response(body, { status: Number(mode) });
    },
  };
  try {
    const reader = await signedIn(t, 'Hosted mastodon extras', { enrich: enrichFor(models.url), jobsEnabled: true }, deps);
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    await reader.browser.post('/start/timezone', { timezone: 'UTC' }, reader.csrf);
    const doc = (html: string) => new JSDOM(html).window.document;

    const form = doc(await reader.browser.get('/start/extras'));
    const input = form.getElementById('onboarding-masto-server') as HTMLInputElement;
    assert.equal(form.querySelector('label[for="onboarding-masto-server"]')?.textContent, 'Your Mastodon server');
    for (const [name, value] of Object.entries({ type: 'text', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'mastodon.social', name: 'identity' })) {
      assert.equal(input.getAttribute(name), value, name);
    }
    assert.deepEqual(input.getAttribute('aria-describedby')!.split(' '), ['onboarding-masto-hint', 'onboarding-masto-scopes']);
    assert.equal(form.getElementById('onboarding-masto-hint')?.textContent, 'The part after the second @ in your handle, for example mastodon.social for @alice@mastodon.social.');
    assert.equal(form.getElementById('onboarding-masto-scopes')?.textContent, 'Read-only. Create an app with only read:statuses, read:lists, and read:accounts scopes.');

    const cases: Array<[string, boolean, string, string]> = [
      ['not a server!', false, 'onboarding-masto-server', "Enter your server's address, like mastodon.social."],
      ['10.0.0.5', false, 'onboarding-masto-server', "We couldn't reach that server."],
      ['internal.example.test', false, 'onboarding-masto-server', "We couldn't reach that server."],
      ['https://social.example.test', true, 'onboarding-masto-token', "That server didn't accept the access token. Copy “Your access token”, not the client key or client secret."],
      ['https://social.example.test', true, 'onboarding-masto-token', "That token can't read your account. Create the application again with read:statuses, read:lists, and read:accounts ticked, and copy its access token."],
      ['social.example.test', true, 'onboarding-masto-server', "We couldn't reach that server."],
    ];
    const modes: Array<typeof mode> = ['401', '401', '401', '401', '403', 'network'];
    for (const [index, [identity, contacts, id, message]] of cases.entries()) {
      mode = modes[index]!;
      const before = calls.length;
      const response = await reader.browser.post('/start/extras/social/mastodon', { identity, secret }, reader.csrf);
      assert.equal(response.status, 303, identity);
      assert.equal(response.headers.get('location'), '/start/extras#extra-social');
      assert.equal(calls.length > before, contacts, `${identity}: ${calls.length - before} requests`);
      const page = await reader.browser.get('/start/extras');
      for (const leak of [secret, 'leaked-body-2c9a', 'internal-host-8d20', 'ECONNREFUSED']) assert.ok(!page.includes(leak), `${identity}: leaks ${leak}`);
      const dom = doc(page);
      assert.equal(dom.getElementById(`${id}-error`)?.textContent, message, `${identity} (${mode})`);
      const field = dom.getElementById(id)!;
      assert.equal(field.getAttribute('aria-invalid'), 'true');
      assert.ok(field.getAttribute('aria-describedby')!.split(' ').includes(`${id}-error`));
    }
    const stored = await sql`select 1 from source_credential where workspace_id = ${reader.workspaceId}`.execute(t.systemDb);
    assert.equal(stored.rows.length, 0);
  } finally {
    await setHostedMode(false);
  }
});

test('blocked onboarding makes Subscribe the primary action, says why, and keeps one secondary link', async () => {
  const saved = {
    LF_STRIPE_SECRET_KEY: process.env.LF_STRIPE_SECRET_KEY,
    LF_STRIPE_WEBHOOK_SECRET: process.env.LF_STRIPE_WEBHOOK_SECRET,
    LF_STRIPE_API_BASE: process.env.LF_STRIPE_API_BASE,
  };
  process.env.LF_STRIPE_SECRET_KEY = 'sk_test_synthetic_not_a_real_key';
  process.env.LF_STRIPE_WEBHOOK_SECRET = 'whsec_synthetic_not_a_real_secret';
  process.env.LF_STRIPE_API_BASE = 'http://127.0.0.1:47819';
  await setHostedMode(true);
  try {
    const reader = await signedIn(t, 'Hosted blocked first edition', { enrich: enrichFor(models.url), jobsEnabled: true });
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    await reader.browser.post('/start/timezone', { timezone: 'UTC' }, reader.csrf);
    await reader.browser.post('/start/extras', { skip: '1' }, reader.csrf);
    const html = await reader.browser.get('/start/first-edition');
    const { words, primaries } = parse(html);
    assert.deepEqual(primaries, ['Subscribe'], 'Subscribe is the primary action when billing blocks the first build');
    assert.doesNotMatch(html, /Make my first edition/, 'the dead first-edition button is gone');
    assert.doesNotMatch(html, /Subscribe in Billing/, 'the separate billing notice does not repeat the action');
    assert.match(words, /no active subscription yet/);
    assert.match(words, /can’t start until you subscribe/);
    assert.match(words, /Your sources and time zone are set\. One step left\./);
    assert.doesNotMatch(words, /Build your first edition right now/);
    const dom = new JSDOM(html);
    try {
      const doc = dom.window.document;
      const flow = doc.querySelector('.flow')!;
      const children = [...flow.children];
      const noticeIdx = children.findIndex(el => el.classList.contains('notice--warn'));
      const actionsIdx = children.findIndex(el => el.classList.contains('flow-actions'));
      const readyIdx = children.findIndex(el => el.matches('section[aria-labelledby="setup-summary-h"]'));
      assert.ok(noticeIdx >= 0 && actionsIdx > noticeIdx && readyIdx > actionsIdx, 'on a phone the primary action comes above What’s ready');
      const actions = doc.querySelector('.flow-actions')!;
      assert.equal(actions.querySelector('a.btn--primary')?.getAttribute('href'), '/settings/billing');
      const secondary = [...actions.querySelectorAll('a.btn--text')].map(a => [a.getAttribute('href'), a.textContent]);
      assert.deepEqual(secondary, [['/today', 'Go to Today']], 'one secondary link');
      assert.doesNotMatch(actions.textContent!, /Back/);
    } finally { dom.window.close(); }

    // A lapsed workspace gets "Update payment", and the sentence matches the button.
    const now = Date.now();
    const day = 24 * 3600_000;
    await sql`insert into workspace_billing(workspace_id, lapse_started_at, grace_ends_at, grace_notified_at, paused_at, deletion_due_at, subscription_status)
      values (${reader.workspaceId}, ${new Date(now - 20 * day)}, ${new Date(now - 6 * day)}, ${new Date(now - 20 * day)}, ${new Date(now - 6 * day)}, ${new Date(now + 54 * day)}, 'past_due')
      on conflict (workspace_id) do update set lapse_started_at = excluded.lapse_started_at, grace_ends_at = excluded.grace_ends_at,
        grace_notified_at = excluded.grace_notified_at, paused_at = excluded.paused_at, deletion_due_at = excluded.deletion_due_at,
        deletion_warned_at = null, subscription_status = excluded.subscription_status, updated_at = now()`.execute(t.systemDb);
    const pausedHtml = await reader.browser.get('/start/first-edition');
    const paused = parse(pausedHtml);
    assert.deepEqual(paused.primaries, ['Update payment']);
    assert.match(paused.words, /paused until you update payment/);
    assert.match(paused.words, /One step left\./);

    // A non-blocking grace notice sits below the card and primary action, not above them.
    await sql`update workspace_billing set subscription_status = 'past_due', lapse_started_at = ${new Date(now - day)},
      grace_ends_at = ${new Date(now + 13 * day)}, grace_notified_at = ${new Date(now - day)},
      paused_at = null, deletion_warned_at = null, deletion_due_at = null where workspace_id = ${reader.workspaceId}`.execute(t.systemDb);
    const graceHtml = await reader.browser.get('/start/first-edition');
    const graceDom = new JSDOM(graceHtml);
    try {
      const doc = graceDom.window.document;
      const formIdx = [...doc.querySelectorAll('.flow > *')].findIndex(el => el.matches('form[action="/start/first-edition"]'));
      const noticeIdx = [...doc.querySelectorAll('.flow > *')].findIndex(el => el.classList.contains('notice--warn') && /Payment failed for this workspace/.test(el.textContent ?? ''));
      assert.ok(formIdx >= 0 && noticeIdx > formIdx, 'the grace billing notice comes after the onboarding action');
    } finally { graceDom.window.close(); }
  } finally {
    await setHostedMode(false);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('first-build exception is capped at 3 attempts on limit-0 plans, never exceeds a positive limit, and needs a source', async () => {
  await setHostedMode(true);
  try {
    const countRuns = async (ws: string) => Number((await sql<{ n: number }>`select count(*)::int as n from pipeline_run where workspace_id = ${ws}`.execute(t.systemDb)).rows[0]!.n);
    const runIdOf = (res: Response) => new URL(res.headers.get('location')!, 'http://127.0.0.1').searchParams.get('run');

    // 1. Plan limit 0: start-then-stop loop accepts 3 runs, never 25.
    const zeroPlan = `onboarding-zero-${process.pid}`;
    await createPlan(t.systemDb, zeroPlan, { manual_builds_per_day: 0, active_feeds: 50 });
    const stopReader = await signedIn(t, 'Start stop loop reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await assignPlan(t.systemDb, stopReader.workspaceId, zeroPlan);
    await stopReader.browser.post('/start/sources', { hn: '1' }, stopReader.csrf);
    let acceptedStops = 0;
    for (let i = 0; i < 25; i++) {
      const res = await stopReader.browser.post('/start/first-edition', { day: '2026-12-18' }, stopReader.csrf);
      if (/run=/.test(res.headers.get('location') ?? '')) {
        acceptedStops++;
        const id = runIdOf(res)!;
        await stopReader.browser.post(`/runs/${id}/stop`, {}, stopReader.csrf);
        await sql`update pipeline_run set status='cancelled', finished_at=now() where id=${id}`.execute(t.systemDb);
      }
    }
    assert.equal(acceptedStops, 3, 'a limit-0 plan allows exactly 3 first-build attempts per day');
    assert.equal(await countRuns(stopReader.workspaceId), 3);

    // 2. Plan limit 0: failed loop also accepts exactly 3, and the original run is recorded as manual.
    const failReader = await signedIn(t, 'Failed loop reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await assignPlan(t.systemDb, failReader.workspaceId, zeroPlan);
    await failReader.browser.post('/start/sources', { hn: '1' }, failReader.csrf);
    let acceptedFails = 0;
    let firstRunId = '';
    for (let i = 0; i < 10; i++) {
      const res = await failReader.browser.post('/start/first-edition', { day: '2026-12-18' }, failReader.csrf);
      if (/run=/.test(res.headers.get('location') ?? '')) {
        acceptedFails++;
        const id = runIdOf(res)!;
        if (!firstRunId) firstRunId = id;
        await sql`update pipeline_run set status='failed', finished_at=now() where id=${id}`.execute(t.systemDb);
      }
    }
    assert.equal(acceptedFails, 3, 'failed attempts count against the same 3-attempt cap');
    assert.equal(await countRuns(failReader.workspaceId), 3);
    const firstRun = (await sql<{ origin: string }>`select origin from pipeline_run where id = ${firstRunId}`.execute(t.systemDb)).rows[0]!;
    assert.equal(firstRun.origin, 'manual', 'first edition counts as a manual build');
    const usage = await workspaceUsage(t.systemDb, failReader.workspaceId);
    assert.equal(usage.entries.find(e => e.key === 'manual_builds_per_day')!.used, 3);
    const capped = await failReader.browser.post('/start/first-edition', { day: '2026-12-18' }, failReader.csrf);
    assert.equal(capped.headers.get('location'), '/start/first-edition');
    assert.match(parse(await failReader.browser.get('/start/first-edition')).words, /limit of 0 manual editions/);

    // 3. Positive limits are never exceeded by the exception (limits 1, 2 and 3 each allow exactly their limit).
    for (const limit of [1, 2, 3]) {
      const plan = `onboarding-limit-${limit}-${process.pid}`;
      await createPlan(t.systemDb, plan, { manual_builds_per_day: limit, active_feeds: 50 });
      const r = await signedIn(t, `Limit ${limit} loop reader`, { enrich: enrichFor(models.url), jobsEnabled: true });
      await assignPlan(t.systemDb, r.workspaceId, plan);
      await r.browser.post('/start/sources', { hn: '1' }, r.csrf);
      let accepted = 0;
      for (let i = 0; i < 8; i++) {
        const res = await r.browser.post('/start/first-edition', { day: '2026-12-18' }, r.csrf);
        if (/run=/.test(res.headers.get('location') ?? '')) {
          accepted++;
          await sql`update pipeline_run set status='failed', finished_at=now() where id=${runIdOf(res)!}`.execute(t.systemDb);
        }
      }
      assert.equal(accepted, limit, `plan limit ${limit} is enforced and never exceeded`);
      const refused = await r.browser.post('/runs', { day: '2026-12-18' }, r.csrf);
      assert.equal(refused.headers.get('location'), '/today');
      assert.match(parse(await r.browser.get('/today')).words, new RegExp(`limit of ${limit} manual editions`));
    };

    // 4. What if there is already an edition? The exception is over even on a limit-0 plan.
    const editionReader = await signedIn(t, 'Already has edition reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await assignPlan(t.systemDb, editionReader.workspaceId, zeroPlan);
    await editionReader.browser.post('/start/sources', { hn: '1' }, editionReader.csrf);
    await sql`insert into edition(workspace_id, kind, period, title, html, trace)
      values (${editionReader.workspaceId}, 'daily', '2026-12-17', 'Daily edition', '<p>x</p>', '{"stories":[]}')`.execute(t.systemDb);
    const afterEdition = await editionReader.browser.post('/start/first-edition', { day: '2026-12-18' }, editionReader.csrf);
    assert.equal(afterEdition.headers.get('location'), '/start/first-edition');
    assert.match(parse(await editionReader.browser.get('/start/first-edition')).words, /limit of 0 manual editions/);
    assert.equal(await countRuns(editionReader.workspaceId), 0, 'an existing edition ends the exception before any new run');

    // 5. A workspace with no source cannot spend the exception.
    const noSourceReader = await signedIn(t, 'No source quota reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await assignPlan(t.systemDb, noSourceReader.workspaceId, zeroPlan);
    const noSourcePost = await noSourceReader.browser.post('/start/first-edition', { day: '2026-12-18' }, noSourceReader.csrf);
    assert.equal(noSourcePost.headers.get('location'), '/start/sources');
    assert.match(parse(await noSourceReader.browser.get('/start/sources')).words, /Choose at least one source before building/);
    await noSourceReader.browser.post('/runs', { day: '2026-12-18' }, noSourceReader.csrf);
    assert.equal(await countRuns(noSourceReader.workspaceId), 0, 'no run without a source');

    // 6. Concurrent first-build requests still create one active run.
    const concurrentReader = await signedIn(t, 'Concurrent first build reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await assignPlan(t.systemDb, concurrentReader.workspaceId, zeroPlan);
    await concurrentReader.browser.post('/start/sources', { hn: '1' }, concurrentReader.csrf);
    const concurrent = await Promise.all(Array.from({ length: 6 }, () =>
      concurrentReader.browser.post('/start/first-edition', { day: '2026-12-18' }, concurrentReader.csrf)));
    assert.ok(concurrent.every(res => res.status === 303));
    assert.equal(new Set(concurrent.map(runIdOf)).size, 1, 'all concurrent requests point at the same active run');
    assert.equal(await countRuns(concurrentReader.workspaceId), 1, 'only one run row is created');
  } finally {
    await setHostedMode(false);
  }
});

test('the saved time-zone flash is not carried onto the first-edition step', async () => {
  await setHostedMode(true);
  try {
    const reader = await signedIn(t, 'Timezone flash reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    const saved = await reader.browser.post('/start/timezone', { timezone: 'UTC' }, reader.csrf);
    assert.equal(saved.headers.get('location'), '/start/extras');
    // Skip extras directly without loading that page: the pending flash must not surface on step 4.
    const skipped = await reader.browser.post('/start/extras', { skip: '1' }, reader.csrf);
    assert.equal(skipped.headers.get('location'), '/start/first-edition');
    const firstEdition = await reader.browser.get('/start/first-edition');
    assert.doesNotMatch(firstEdition, /Time zone saved/, 'the time-zone flash only appears on the extras step that saved it');
  } finally {
    await setHostedMode(false);
  }
});

test('manual-build refusal names when the rolling window opens, not midnight', async () => {
  await setHostedMode(true);
  try {
    const plan = `onboarding-refusal-${process.pid}`;
    await createPlan(t.systemDb, plan, { manual_builds_per_day: 0, active_feeds: 50 });
    const reader = await signedIn(t, 'Refusal time reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await assignPlan(t.systemDb, reader.workspaceId, plan);
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    await reader.browser.post('/start/timezone', { timezone: 'UTC' }, reader.csrf);
    for (const time of ['2026-12-23T22:00:00Z', '2026-12-23T22:10:00Z', '2026-12-23T22:20:00Z']) {
      await sql`insert into pipeline_run(workspace_id, day, origin, status, requested_steps, created_at, finished_at)
        values (${reader.workspaceId}, '2026-12-23', 'manual', 'failed', array['build'], ${new Date(time)}, ${new Date(time)})`.execute(t.systemDb);
    }
    await assert.rejects(
      () => checkManualBuildAllowed(t.systemDb, reader.workspaceId, new Date('2026-12-24T01:00:00Z')),
      /You've reached today's limit of 0 manual editions\. You can try again after 22:00 UTC\./,
    );
    await assert.doesNotReject(
      () => checkManualBuildAllowed(t.systemDb, reader.workspaceId, new Date('2026-12-24T22:01:00Z')),
      'the rolling window opens at the first attempt time plus 24 hours',
    );
  } finally {
    await setHostedMode(false);
  }
});

test('first-build cap holds over rolling 24 hours across a time-zone change', async () => {
  await setHostedMode(true);
  try {
    const plan = `onboarding-rolling-${process.pid}`;
    await createPlan(t.systemDb, plan, { manual_builds_per_day: 0, active_feeds: 50 });
    const reader = await signedIn(t, 'Rolling cap reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await assignPlan(t.systemDb, reader.workspaceId, plan);
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    const hourIn = (zone: string) => Number(new Intl.DateTimeFormat('en', {
      timeZone: zone, hour: 'numeric', hourCycle: 'h23',
    }).format(new Date()));
    const zoneA = IANA_TIMEZONES.find(zone => zone !== 'UTC' && hourIn(zone) >= 4 && hourIn(zone) <= 20)!;
    const zoneB = IANA_TIMEZONES.find(zone => hourIn(zone) <= 1)!;
    assert.ok(zoneA && zoneB && zoneA !== zoneB);
    await reader.browser.post('/start/timezone', { timezone: zoneA }, reader.csrf);
    for (let i = 0; i < 3; i++) {
      await sql`insert into pipeline_run(workspace_id, day, origin, status, requested_steps, created_at, finished_at)
        values (${reader.workspaceId}, '2026-12-17', 'manual', 'failed', array['build'], now() - interval '2 hours', now() - interval '2 hours')`.execute(t.systemDb);
    }
    const refusedA = await reader.browser.post('/start/first-edition', { day: '2026-12-18' }, reader.csrf);
    assert.equal(refusedA.headers.get('location'), '/start/first-edition');
    const switched = await reader.browser.post('/start/timezone', { timezone: zoneB }, reader.csrf);
    assert.equal(switched.headers.get('location'), '/start/extras');
    const refusedB = await reader.browser.post('/start/first-edition', { day: '2026-12-18' }, reader.csrf);
    assert.equal(refusedB.headers.get('location'), '/start/first-edition', 'a time-zone change does not reset the rolling cap');
    assert.match(parse(await reader.browser.get('/start/first-edition')).words, /limit of 0 manual editions/);
    const runCount = Number((await sql<{ n: number }>`select count(*)::int as n from pipeline_run where workspace_id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.n);
    assert.equal(runCount, 3, 'the fourth attempt is refused after switching zones');

    // Once the old attempts are older than 24 hours, the allowance opens again.
    await sql`update pipeline_run set created_at = now() - interval '48 hours', finished_at = now() - interval '48 hours'
      where workspace_id=${reader.workspaceId}`.execute(t.systemDb);
    const allowed = await reader.browser.post('/start/first-edition', { day: '2026-12-18' }, reader.csrf);
    assert.match(allowed.headers.get('location')!, /^\/start\/first-edition\?run=/);
  } finally {
    await setHostedMode(false);
  }
});

test('self-hosted sequence is unchanged when quotas are off', async () => {
  await setHostedMode(false, { readerSchedules: true });
  const reader = await signedIn(t, 'Self-hosted reader unchanged', { enrich: enrichFor(models.url), jobsEnabled: true });
  assert.equal((await reader.browser.request('/start')).headers.get('location'), '/start/sources');
  const sourcesHtml = await reader.browser.get('/start/sources');
  assert.match(parse(sourcesHtml).words, /Step 2 of 4/);
  assert.match(sourcesHtml, /Skip for now/);
  assert.match(sourcesHtml, /href="\/start\/schedule"/);
  assert.doesNotMatch(sourcesHtml, /\/start\/timezone|\/start\/extras/);
  // Hosted-only steps redirect back to /start in self-hosted mode.
  assert.equal((await reader.browser.request('/start/timezone')).headers.get('location'), '/start');
  assert.equal((await reader.browser.request('/start/extras')).headers.get('location'), '/start');
  const saved = await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
  assert.equal(saved.headers.get('location'), '/start/schedule');
});

test('few sources produce helpful empty-build and thin-edition states suggesting a starter pack', async () => {
  await setHostedMode(true);
  try {
    const reader = await signedIn(t, 'Few sources reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);

    // 1. Thin edition (1 story, 1 active source, 0 left out): shows quiet-day note with "Add a starter pack".
    const thinHtml = renderEdition({
      day: '2026-12-18',
      leads: [{
        itemId: '00000000-0000-4000-8000-000000000011',
        section: 'Feeds',
        rank: 1,
        title: 'One quiet post from a single blog',
        url: 'https://quiet.example.test/post-1',
        domain: 'quiet.example.test',
        points: 0,
        comments: 0,
        discussionUrl: '',
        summary: 'A short note on harbour buoys and tide gauges.',
        keyPoints: ['Buoys serviced.'],
        narrative: '',
        quotes: [],
        likeHref: '',
        lessHref: '',
        themeLinks: [],
        archived: false,
        isHn: false,
      }],
      sections: [],
      briefs: [],
      omittedCount: 0,
      models: [],
      style: 'editorial',
      showThemeLinks: false,
      storyCount: 1,
      minutes: 1,
    });
    const thinId = (await sql<{ id: string }>`insert into edition(workspace_id, kind, period, title, html, trace)
      values (${reader.workspaceId}, 'daily', '2026-12-18', 'Daily edition — 2026-12-18', ${thinHtml},
        ${JSON.stringify({ leftOutCount: 0, sectionOrder: ['Feeds'], stories: [{ itemId: '00000000-0000-4000-8000-000000000011', title: 'One quiet post', decision: 'lead', section: 'Feeds', score: 1, reasons: ['Feeds: percentile 1.00'] }] })}::jsonb)
      returning id`.execute(t.systemDb)).rows[0]!.id;
    const thinPage = await reader.browser.get(`/editions/${thinId}`);
    assert.match(thinPage, /class="edition-thin/);
    assert.match(parse(thinPage).words, /A quiet day for your sources/);
    assert.match(parse(thinPage).words, /Only 1 story came in from your 1 source/);
    assert.ok(parse(thinPage).links.includes('/sources#starter-packs'));

    // 2. Empty build (run finished with 0 stories and no edition): /today and /start/first-edition explain what happened and suggest a pack.
    const quietReader = await signedIn(t, 'Empty build reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await quietReader.browser.post('/start/sources', { hn: '1' }, quietReader.csrf);
    const runId = (await sql<{ id: string }>`insert into pipeline_run(workspace_id, user_id, day, requested_steps, origin, status, started_at, finished_at)
      values (${quietReader.workspaceId}, ${quietReader.userId}, '2026-12-18', array['hn','feeds','build']::text[], 'manual', 'done', now() - interval '5 seconds', now()) returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into pipeline_step(run_id, workspace_id, name, position, status, counts, message) values
      (${runId}, ${quietReader.workspaceId}, 'hn', 0, 'done', '{}'::jsonb, 'Done.'),
      (${runId}, ${quietReader.workspaceId}, 'feeds', 1, 'skipped', '{}'::jsonb, 'No feeds are due.'),
      (${runId}, ${quietReader.workspaceId}, 'build', 2, 'skipped', '{"stories":0}'::jsonb, 'No stories are available for this day.')`.execute(t.systemDb);
    const emptyTodayHtml = await quietReader.browser.get('/today');
    const emptyToday = parse(emptyTodayHtml);
    assert.match(emptyToday.words, /No stories from your source for Friday/);
    assert.deepEqual(emptyToday.primaries, ['Add a starter pack']);
    assert.doesNotMatch(emptyTodayHtml, /id="make"|Make another edition/, 'empty build hides Make another edition until an edition exists');
    const emptyStart = parse(await quietReader.browser.get(`/start/first-edition?run=${runId}`));
    assert.match(emptyStart.words, /No stories for your first edition/);
    assert.match(emptyStart.words, /Friday 18 December 2026/);
    assert.deepEqual(emptyStart.primaries, ['Add a starter pack']);
  } finally {
    await setHostedMode(false);
  }
});

test('thin-edition note is only for recent latest editions, counts all source kinds, and satisfies its story and left-out bounds', async () => {
  await setHostedMode(true);
  const storyId = (i: number) => `00000000-0000-4000-8000-${String(100 + i).padStart(12, '0')}`;
  const makeHtml = (day: string, count: number) => renderEdition({
    day,
    leads: Array.from({ length: count }, (_, i) => ({
      itemId: storyId(i), section: 'Feeds', rank: i + 1, title: `Quiet post ${i + 1}`,
      url: `https://quiet.example.test/post-${i + 1}`, domain: 'quiet.example.test', points: 0, comments: 0,
      discussionUrl: '', summary: 'A short note on harbour buoys and tide gauges.', keyPoints: ['Buoys serviced.'],
      narrative: '', quotes: [], likeHref: '', lessHref: '', themeLinks: [], archived: false, isHn: false,
    })),
    sections: [], briefs: [], omittedCount: 0, models: [], style: 'editorial', showThemeLinks: false,
    storyCount: count, minutes: 1,
  });
  const insertEdition = async (ws: string, period: string, count: number, leftOutCount = 0) => {
    const trace = {
      leftOutCount, sectionOrder: ['Feeds'],
      stories: Array.from({ length: count }, (_, i) => ({
        itemId: storyId(i), title: `Quiet post ${i + 1}`, decision: 'lead', section: 'Feeds', score: 1, reasons: ['Feeds: percentile 1.00'],
      })),
    };
    return (await sql<{ id: string }>`insert into edition(workspace_id, kind, period, title, html, trace)
      values (${ws}, 'daily', ${period}, ${`Daily edition — ${period}`}, ${makeHtml(period, count)}, ${JSON.stringify(trace)}::jsonb)
      returning id`.execute(t.systemDb)).rows[0]!.id;
  };
  const readerWithThin = async (name: string, period = '2026-12-18', leftOutCount = 0) => {
    const r = await signedIn(t, name, { enrich: enrichFor(models.url), jobsEnabled: true });
    await r.browser.post('/start/sources', { hn: '1' }, r.csrf);
    const editionId = await insertEdition(r.workspaceId, period, 1, leftOutCount);
    return { ...r, editionId };
  };
  try {
    // Devices and social accounts count as sources.
    const deviceReader = await readerWithThin('Thin device reader');
    await sql`insert into api_token(user_id, workspace_id, name, scopes, token_hash)
      values (${deviceReader.userId}, ${deviceReader.workspaceId}, 'Kindle', array['ingest'], ${hashToken(`device-${deviceReader.workspaceId}`)})`.execute(t.systemDb);
    const withDevice = parse(await deviceReader.browser.get(`/editions/${deviceReader.editionId}`));
    assert.match(withDevice.words, /A quiet day for your sources/);
    assert.match(withDevice.words, /Only 1 story came in from your 2 sources/);
    await sql`insert into source_credential(id, workspace_id, user_id, network, account_id, handle, server)
      values (gen_random_uuid(), ${deviceReader.workspaceId}, ${deviceReader.userId}, 'bluesky', 'did:example:test', 'test.example', 'https://pds.example.test')`.execute(t.systemDb);
    assert.doesNotMatch(await deviceReader.browser.get(`/editions/${deviceReader.editionId}`), /class="edition-thin/,
      'three sources hides the one-or-two quiet sources note');

    const socialReader = await readerWithThin('Thin social reader');
    await sql`insert into source_credential(id, workspace_id, user_id, network, account_id, handle, server)
      values (gen_random_uuid(), ${socialReader.workspaceId}, ${socialReader.userId}, 'mastodon', '1', 'test@social.example.test', 'https://social.example.test')`.execute(t.systemDb);
    const withSocial = parse(await socialReader.browser.get(`/editions/${socialReader.editionId}`));
    assert.match(withSocial.words, /A quiet day for your sources/);
    assert.match(withSocial.words, /from your 2 sources/);

    const newsletterReader = await readerWithThin('Thin newsletter reader');
    const nlSource = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id)
      values ('imap', 'email', 'newsletters', 'personal', ${newsletterReader.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
    const localPart = hashToken(`address-${newsletterReader.workspaceId}`).replace(/[^2-9a-hjkmnp-z]/g, '').slice(0, 24).padEnd(16, 'a');
    await sql`insert into forwarding_address(workspace_id, user_id, source_id, local_part)
      values (${newsletterReader.workspaceId}, ${newsletterReader.userId}, ${nlSource}, ${localPart})`.execute(t.systemDb);
    const withNewsletter = parse(await newsletterReader.browser.get(`/editions/${newsletterReader.editionId}`));
    assert.match(withNewsletter.words, /A quiet day for your sources/);
    assert.match(withNewsletter.words, /from your 2 sources/);

    // Only the latest edition, and only while the workspace has fewer than 5 editions.
    const historyReader = await readerWithThin('Thin history reader');
    assert.match(await historyReader.browser.get(`/editions/${historyReader.editionId}`), /class="edition-thin/);
    const older = await insertEdition(historyReader.workspaceId, '2026-12-17', 1);
    assert.doesNotMatch(await historyReader.browser.get(`/editions/${older}`), /class="edition-thin/, 'an older edition is not the latest');
    for (const period of ['2026-12-16', '2026-12-15', '2026-12-14']) await insertEdition(historyReader.workspaceId, period, 1);
    assert.doesNotMatch(await historyReader.browser.get(`/editions/${historyReader.editionId}`), /class="edition-thin/,
      'five editions ends the first-days note');

    // Story count, left-out count and hosted non-admin gates.
    const leftOutReader = await readerWithThin('Thin left out reader', '2026-12-18', 1);
    assert.doesNotMatch(await leftOutReader.browser.get(`/editions/${leftOutReader.editionId}`), /class="edition-thin/,
      'nothing-left-out is required');
    const manyStoriesReader = await signedIn(t, 'Thin many stories reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await manyStoriesReader.browser.post('/start/sources', { hn: '1' }, manyStoriesReader.csrf);
    const threeStories = await insertEdition(manyStoriesReader.workspaceId, '2026-12-18', 3);
    assert.doesNotMatch(await manyStoriesReader.browser.get(`/editions/${threeStories}`), /class="edition-thin/,
      'three stories is not thin');

    const adminReader = await readerWithThin('Thin admin reader');
    await sql`update app_user set is_admin=true where id=${adminReader.userId}`.execute(t.systemDb);
    assert.doesNotMatch(await adminReader.browser.get(`/editions/${adminReader.editionId}`), /class="edition-thin/,
      'hosted instance admins do not get the hosted reader note');

    await setHostedMode(false);
    const selfHostedReader = await readerWithThin('Thin self hosted reader');
    assert.doesNotMatch(await selfHostedReader.browser.get(`/editions/${selfHostedReader.editionId}`), /class="edition-thin/,
      'self-hosted readers do not get the hosted reader note');
  } finally {
    await setHostedMode(false);
  }
});

test('JS poll on the hosted first-edition step navigates to the edition when the build finishes', async () => {
  await setHostedMode(true);
  try {
    const reader = await signedIn(t, 'Hosted poll land reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    const started = await reader.browser.post('/start/first-edition', { day: '2026-12-18' }, reader.csrf);
    const runId = new URL(started.headers.get('location')!, 'http://127.0.0.1').searchParams.get('run')!;
    const activeHtml = await reader.browser.get(`/start/first-edition?run=${runId}`);
    assert.match(activeHtml, /data-poll-land="edition"/);

    await sql`insert into edition(workspace_id, kind, period, title, html, trace)
      values (${reader.workspaceId}, 'daily', '2026-12-18', 'Daily edition', '<p>ready</p>', '{"stories":[]}')`.execute(t.systemDb);
    await sql`update pipeline_step set status='done', message='Finished.' where run_id=${runId}`.execute(t.systemDb);
    await sql`update pipeline_run set status='done', finished_at=now() where id=${runId}`.execute(t.systemDb);

    const appJs = readFileSync(new URL('../src/server/ui/app.js', import.meta.url), 'utf8');
    const errors: string[] = [];
    const timers: Array<() => Promise<void> | void> = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', error => errors.push(error.message));
    const dom = new JSDOM(activeHtml, {
      url: `${reader.browser.origin}/start/first-edition?run=${runId}`,
      runScripts: 'outside-only',
      virtualConsole,
    });
    try {
      Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true });
      const win = dom.window as unknown as Record<string, unknown>;
      win.fetch = async (input: unknown) => {
        const url = new URL(String(input), reader.browser.origin);
        const res = await reader.browser.request(`${url.pathname}${url.search}`);
        Object.defineProperty(res, 'url', { value: url.href });
        return res;
      };
      win.setTimeout = (fn: () => void) => { timers.push(fn); return timers.length; };
      win.clearTimeout = () => {};
      dom.window.eval(appJs);
      assert.ok(timers.length >= 1, 'app.js schedules a poll timer for the active first edition');
      await timers.shift()!();
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(errors.some(message => /navigation/i.test(message)), 'the poll navigates to the finished edition');
    } finally {
      dom.window.close();
    }
  } finally {
    await setHostedMode(false);
  }
});

test('empty first build suggests a starter pack, returns to the empty state on revisit, and retries within the cap', async () => {
  await setHostedMode(true);
  try {
    const plan = `onboarding-empty-retry-${process.pid}`;
    await createPlan(t.systemDb, plan, { manual_builds_per_day: 0, active_feeds: 50 });
    const reader = await signedIn(t, 'Empty first build retry reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await assignPlan(t.systemDb, reader.workspaceId, plan);
    await reader.browser.post('/start/sources', { hn: '1' }, reader.csrf);
    await reader.browser.post('/start/timezone', { timezone: 'UTC' }, reader.csrf);
    await reader.browser.post('/start/extras', { skip: '1' }, reader.csrf);

    const first = await reader.browser.post('/start/first-edition', { day: '2026-12-18' }, reader.csrf);
    const firstRunId = new URL(first.headers.get('location')!, 'http://127.0.0.1').searchParams.get('run')!;
    await sql`update pipeline_step set status='done', message='Done.' where run_id=${firstRunId} and name <> 'build'`.execute(t.systemDb);
    await sql`update pipeline_step set status='skipped', message='No stories are available for this day.' where run_id=${firstRunId} and name='build'`.execute(t.systemDb);
    await sql`update pipeline_run set status='done', finished_at=now() where id=${firstRunId}`.execute(t.systemDb);

    for (const path of [`/start/first-edition?run=${firstRunId}`, '/start/first-edition']) {
      const page = await reader.browser.get(path);
      const parsed = parse(page);
      assert.match(parsed.words, /No stories for your first edition/, path);
      assert.match(parsed.words, /Friday 18 December 2026/, path);
      assert.deepEqual(parsed.primaries, ['Add a starter pack'], path);
      assert.ok(parsed.links.includes('/start/sources'), `${path} links to the sources step`);
    }
    const emptyToday = parse(await reader.browser.get('/today'));
    assert.match(emptyToday.words, /No stories from your source for Friday/);
    assert.ok(emptyToday.links.includes('/sources#starter-packs'), 'Today points at starter packs');

    // Follow the suggested next step: add a pack, continue through the steps, and retry the build.
    const pack = PACKS[0]!;
    const addPackRes = await reader.browser.post('/start/sources', { [`pack_${pack.id}`]: '1' }, reader.csrf);
    assert.equal(addPackRes.headers.get('location'), '/start/timezone');
    assert.equal((await reader.browser.post('/start/timezone', { timezone: 'UTC' }, reader.csrf)).headers.get('location'), '/start/extras');
    assert.equal((await reader.browser.post('/start/extras', { skip: '1' }, reader.csrf)).headers.get('location'), '/start/first-edition');
    const retry = await reader.browser.post('/start/first-edition', { day: '2026-12-18' }, reader.csrf);
    assert.match(retry.headers.get('location')!, /^\/start\/first-edition\?run=/);
    const retryRunId = new URL(retry.headers.get('location')!, 'http://127.0.0.1').searchParams.get('run')!;
    assert.notEqual(retryRunId, firstRunId, 'the retry is allowed while the 3-attempt cap has room');
    const totalRuns = Number((await sql<{ n: number }>`select count(*)::int as n from pipeline_run where workspace_id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.n);
    assert.equal(totalRuns, 2);
  } finally {
    await setHostedMode(false);
  }
});

test('warm-instance e2e speed: verification to readable edition under bound with zero redundant model work', { timeout: 60_000 }, async () => {
  await setHostedMode(true, { signup: 'open', readerSchedules: true, sharedPrefetch: true });
  await savePrefetchSettings(t.systemDb, { modelSharePercent: 100, chatRpm: 600, embeddingRpm: 600 }, null, {});
  const pack = PACKS[0]!;
  // Yesterday UTC so the new reader's default first-edition build day picks up every story!
  const yesterdayDate = new Date(Date.now() - 24 * 3600_000);
  const yesterdayIso = yesterdayDate.toISOString().slice(0, 10);
  const pubUtc = new Date(`${yesterdayIso}T12:00:00.000Z`).toUTCString();
  const feedXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>${pack.name}</title>
    <item><guid>warm-1</guid><title>Regional ferry electrification milestone</title>
    <link>https://warm.example.test/article/ferry-1</link><pubDate>${pubUtc}</pubDate><description>Ferry batteries.</description></item>
    <item><guid>warm-2</guid><title>New public library digital lending open protocol</title>
    <link>https://warm.example.test/article/library-2</link><pubDate>${pubUtc}</pubDate><description>Library lending.</description></item>
    <item><guid>warm-3</guid><title>Submarine fibre repair ship completes Pacific splice</title>
    <link>https://warm.example.test/article/cable-3</link><pubDate>${pubUtc}</pubDate><description>Subsea cable.</description></item>
  </channel></rss>`;
  const web = await fakeFeedWeb({ '/default-feed.xml': feedXml });
  const warmModels = await countingModels();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    const enrich = enrichFor(warmModels.url);
    // 1. Warm the instance: Reader A follows the pack and shared_prefetch polls & summarizes all feeds/items.
    const readerA = await createWorkspaceUser(t.systemDb, 'Warm reader A', 'reader');
    await addPack(t.systemDb, readerA.workspaceId, pack.id);
    for (let pass = 0; pass < 10; pass++) {
      const batch = await runSharedPrefetchJob(t.systemDb, enrich, { network: web.network, schedule: false, maxItems: 50, maxSources: 50 });
      if ((batch.counts.polled ?? 0) === 0 && (batch.counts.items ?? 0) === 0) break;
    }
    const callsAfterWarmup = { ...warmModels.calls };
    const feedsAfterWarmup = web.feedCalls;
    assert.ok(callsAfterWarmup.chat > 0 && callsAfterWarmup.embedding > 0, 'warm instance summarized the pack beforehand');

    // Start real job runner for Reader B's first edition.
    const config = { ...readConfig(), db: t.config };
    jobs = await startJobs(
      t.systemPool,
      t.systemDb,
      pipelineHandlers(t.systemDb, config, { enrich, network: web.network }),
      true,
      enrich,
      { concurrency: 2, network: web.network, pollIntervalMs: 50 },
    );

    const app = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, web.network, { enrich, jobsEnabled: true });

    // 2. Reader B signs up and receives verification email.
    smtp.messages.length = 0;
    const email = `warm-reader-b-${Date.now()}@example.test`;
    const password = 'a synthetic onboarding password 42';
    const b = new Browser(app);
    const signupCsrf = field(await b.get('/signup'), 'csrf');
    const signupPost = await b.post('/signup', { email, password }, signupCsrf);
    assert.equal(signupPost.status, 303);
    // Wait for the running job worker to deliver the verification email to fake SMTP.
    const verifyMsg = await waitFor(
      async () => smtp.messages.find(m => m.rcptTo.some(r => r.toLowerCase().includes(email.toLowerCase()))),
      Boolean,
      10_000,
    );
    assert.ok(verifyMsg, 'verification email delivered');
    const verifyToken = /\/verify\/([A-Za-z0-9_-]+)/.exec(verifyMsg!.text)?.[1];
    assert.ok(verifyToken, 'verification token extracted');

    // Verify via UI and start timing from verification to readable edition!
    const verifyCsrf = field(await b.get(`/verify/${verifyToken}`), 'csrf');
    const t0 = performance.now();
    const verifyRes = await b.post(`/verify/${verifyToken}`, {}, verifyCsrf);
    assert.equal(verifyRes.status, 200);
    const verifyBody = await verifyRes.text();
    assert.match(verifyBody, /Email verified/);
    assert.match(verifyBody, /\/login\?next=%2Fstart/);

    // Sign in -> lands on /start -> /start/sources.
    const loginHtml = await b.get('/login?next=%2Fstart');
    const loginCsrf = field(loginHtml, 'csrf');
    const loginRes = await b.post('/login', { email, password, next: '/start' }, loginCsrf);
    assert.equal(loginRes.status, 303);
    assert.equal(loginRes.headers.get('location'), '/start');
    const startRes = await b.request('/start');
    assert.equal(startRes.headers.get('location'), '/start/sources');

    // Step 1: pick the warm starter pack.
    const sourcesHtml = await b.get('/start/sources');
    const csrf = field(sourcesHtml, 'csrf');
    const step1 = await b.post('/start/sources', { [`pack_${pack.id}`]: '1' }, csrf);
    assert.equal(step1.headers.get('location'), '/start/timezone');

    // Step 2: confirm time zone.
    const step2 = await b.post('/start/timezone', { timezone: 'UTC' }, csrf);
    assert.equal(step2.headers.get('location'), '/start/extras');

    // Step 3: skip optional extras in one tap.
    const step3 = await b.post('/start/extras', { skip: '1' }, csrf);
    assert.equal(step3.headers.get('location'), '/start/first-edition');

    // Step 4: start first edition build.
    const step4 = await b.post('/start/first-edition', { day: yesterdayIso }, csrf);
    assert.equal(step4.status, 303);
    const progressPath = step4.headers.get('location')!;
    assert.match(progressPath, /^\/start\/first-edition\?run=/);
    const runId = new URL(progressPath, 'http://127.0.0.1').searchParams.get('run')!;

    // Wait for the real pipeline run to finish.
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id = ${runId}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'done' || status === 'failed',
      30_000,
    );
    const finalStatus = (await sql<{ status: string }>`select status from pipeline_run where id = ${runId}`.execute(t.systemDb)).rows[0]!.status;
    assert.equal(finalStatus, 'done', 'warm first-edition run finished cleanly');

    // Polling /start/first-edition?run=... now redirects straight to the edition!
    const landRes = await b.request(progressPath);
    assert.equal(landRes.status, 303);
    const editionPath = landRes.headers.get('location')!;
    assert.match(editionPath, /^\/editions\/[0-9a-f-]{36}$/);
    const editionHtml = await b.get(editionPath);
    const elapsedMs = Math.round(performance.now() - t0);

    assert.match(editionHtml, /Regional ferry electrification milestone|New public library digital lending|Submarine fibre repair ship/);
    const stepTimings = (await sql<{ name: string; status: string; ms: number }>`
      select name, status, coalesce(extract(epoch from (finished_at - started_at)) * 1000, 0)::int as ms
      from pipeline_step where run_id = ${runId} order by position
    `.execute(t.systemDb)).rows;
    const extraChat = warmModels.calls.chat - callsAfterWarmup.chat;
    const extraEmbed = warmModels.calls.embedding - callsAfterWarmup.embedding;
    const extraFeeds = web.feedCalls - feedsAfterWarmup;
    console.log(`[speed] warm hosted onboarding verification->edition: ${elapsedMs}ms | extra chat=${extraChat} embed=${extraEmbed} feeds=${extraFeeds} | steps=${stepTimings.map(s => `${s.name}:${s.status}:${s.ms}ms`).join(', ')}`);

    assert.ok(elapsedMs < 30_000, `expected warm onboarding well under 30s (got ${elapsedMs}ms)`);
    assert.equal(extraFeeds, 0, 'warm shared feeds were not re-polled');
    assert.equal(extraChat, 0, 'warm pack summaries were reused with 0 chat calls');
    assert.equal(extraEmbed, 0, 'warm pack embeddings were reused with 0 embedding calls');
  } finally {
    if (jobs) await jobs.stop();
    await web.close();
    await warmModels.close();
    await setHostedMode(false);
  }
});
