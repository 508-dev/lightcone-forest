import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { CSP } from '../src/server/ui/protection.ts';
import { signedIn, fakeModels, deadUrl, enrichFor, assertCsrf } from './run-fixtures.ts';
import { saveFeatures } from '../src/instance/features.ts';
import { saveMailSettings } from '../src/mail/settings.ts';

let t: TestDb;
let models: Awaited<ReturnType<typeof fakeModels>>;
const previousKey = process.env.LF_SECRETS_KEY;
before(async () => { t = await setupTestDb(); models = await fakeModels(); });
after(async () => {
  if (models) await models.close();
  if (t) await teardownTestDb(t);
  if (previousKey === undefined) delete process.env.LF_SECRETS_KEY; else process.env.LF_SECRETS_KEY = previousKey;
});

// The refresh is the no-JavaScript fallback only; the script polls the progress fragment instead.
const refreshTag = /<noscript><meta http-equiv="refresh" content="5"><\/noscript>/;
const anyRefresh = /http-equiv="refresh"/;
const runs = (workspace: string) => sql<{id: string; status: string; day: string; requested_steps: string[]}>`
  select id,status,day,requested_steps from pipeline_run where workspace_id=${workspace} order by created_at`.execute(t.systemDb).then(r => r.rows);

function parse(body: string) {
  const dom = new JSDOM(body);
  const doc = dom.window.document;
  const words = doc.body.textContent!.replace(/\s+/g, ' ').trim();
  const primaries = [...doc.querySelectorAll('.btn--primary')].map(el => el.textContent!.replace(/\s+/g, ' ').trim());
  const links = [...doc.querySelectorAll('a[href]')].map(el => el.getAttribute('href')!);
  dom.window.close();
  return { words, primaries, links };
}

test('sign-in lands on Today; never-run without sources leads with first run and leaks no env vars or internal URLs', async () => {
  delete process.env.LF_SECRETS_KEY;
  const down = await deadUrl();
  const a = await signedIn(t, 'Today first run admin', { enrich: enrichFor(down), jobsEnabled: true });
  assert.equal((await a.browser.request('/')).headers.get('location'), '/today');
  const response = await a.browser.request('/today');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-security-policy'), CSP);
  const body = await response.text();
  const { words, primaries, links } = parse(body);
  assert.doesNotMatch(body, /<script(?! type="module" src="\/static\/app.js")|style=/i);
  assert.doesNotMatch(body, anyRefresh, 'no run, no refresh');
  assert.deepEqual(primaries, ['Connect your models']);
  assert.match(words, /Step 2 of 5/);
  assert.ok(links.includes('/start/models'));
  assert.ok(links.includes('/settings/models'), 'admin sees model settings link');
  assert.ok(links.includes('/start/sources'));
  // No environment variable names and no internal URLs on Today.
  assert.doesNotMatch(words, /LF_SECRETS_KEY|LF_LLM_|LF_EMBEDDING_|pnpm lf/);
  assert.ok(!body.includes(down), 'no internal model URL leaked on Today');
  assert.match(body, /<input id="day" name="day" type="date" value="\d{4}-\d{2}-\d{2}" required aria-describedby="day-hint">/);
  assert.match(words, /Schedule off\./);
  for (const step of ['hn', 'feeds', 'social', 'newsletters', 'enrich', 'signals', 'build']) {
    assert.match(body, new RegExp(`<button class="btn btn--sm" name="step" value="${step}"`));
  }

  // Subscribing to HN moves Today to the "never run (with sources)" state with "Make your first edition" as primary.
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  const subscribe = await a.browser.post('/sources/hn/subscribe', {}, a.csrf);
  assert.equal(subscribe.status, 303);
  await a.browser.post('/sources/hn/subscribe', {}, a.csrf); // idempotent
  const after = parse(await a.browser.get('/today'));
  assert.deepEqual(after.primaries, ['Make your first edition']);
  assert.match(after.words, /Hacker News connected/);
  assert.equal((await sql`select 1 from subscription sub join source s on s.id=sub.source_id where s.key='hn:front' and sub.workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length, 1);
});

test('non-admin readers never see model settings links, model names, endpoints, or /start/models', async () => {
  const a = await signedIn(t, 'Today models reader', { enrich: enrichFor(models.url), jobsEnabled: true });
  const body = await a.browser.get('/today');
  const { words, links, primaries } = parse(body);
  assert.deepEqual(primaries, ['Add your sources']);
  assert.ok(!links.includes('/settings/models'));
  assert.ok(!links.includes('/start/models'));
  assert.doesNotMatch(words, /model settings|Settings → Models/i);
  assert.ok(!words.includes(models.url));
  assert.ok(!words.includes('test-chat'));
  assert.ok(!words.includes('test-embedding'));
  assert.equal((await a.browser.request('/start/models')).status, 403);
});

test('hosted readers never see model settings on Today (including failed runs) or in first-run steps', async () => {
  const admin = await signedIn(t, 'Hosted admin', { enrich: enrichFor(models.url), jobsEnabled: true });
  await sql`update app_user set is_admin=true where id=${admin.session.userId}`.execute(t.systemDb);
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: '2525', security: 'none', username: '', password: '',
    fromAddress: 'noreply@example.test', fromName: '', replyTo: '', allowSelfSigned: false,
  }, null, {});
  await saveFeatures(t.systemDb, {
    signup: 'open', billing: true, quotas: true, reader_schedules: true, packs: true, shared_prefetch: false, search_indexing: false,
  }, admin.session.userId);
  try {
    const reader = await signedIn(t, 'Hosted reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    // Never-run without sources: 4-step reader flow, no Models step.
    const emptyBody = await reader.browser.get('/today');
    const empty = parse(emptyBody);
    assert.match(empty.words, /Step 2 of 4/);
    assert.doesNotMatch(emptyBody, /\/settings\/models|\/start\/models/);
    assert.doesNotMatch(empty.words, /model settings|Settings → Models/i);
    assert.equal((await reader.browser.request('/start/models')).status, 403);

    // Failed run whose stored step message mentions Settings → Models: hosted reader still never sees model settings!
    const runId = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,started_at,finished_at)
      values(${reader.workspaceId},${reader.userId},'2026-12-18',array['hn','enrich','build']::text[],'failed','2026-12-18T21:30:00Z','2026-12-18T21:36:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,counts,message) values
      (${runId},${reader.workspaceId},'hn',0,'done','{"fetched":18,"stored":18}'::jsonb,'Fetched Hacker News front page.'),
      (${runId},${reader.workspaceId},'enrich',1,'failed','{"total":26,"failed":26,"enriched":0}'::jsonb,'The language model endpoint did not answer. Check Settings → Models and try again.'),
      (${runId},${reader.workspaceId},'build',2,'skipped','{}'::jsonb,'Skipped because the run could not continue.')`.execute(t.systemDb);
    const failedBody = await reader.browser.get('/today');
    const failed = parse(failedBody);
    assert.deepEqual(failed.primaries, ['Try again']);
    assert.doesNotMatch(failedBody, /\/settings\/models/);
    assert.doesNotMatch(failed.words, /model settings|Settings → Models/i);
    assert.match(failed.words, /Couldn’t finish Friday’s edition/);
    assert.match(failed.words, /stories already fetched are kept/i);

    for (const path of ['/start/sources', '/start/schedule', '/start/first-edition']) {
      const stepHtml = await reader.browser.get(path);
      assert.doesNotMatch(stepHtml, /\/settings\/models|\/start\/models/);
      assert.doesNotMatch(parse(stepHtml).words, /model settings|Settings → Models/i);
    }
  } finally {
    await saveFeatures(t.systemDb, {
      signup: 'closed', billing: false, quotas: false, reader_schedules: false, packs: true, shared_prefetch: false, search_indexing: false,
    }, admin.session.userId);
  }
});

test('Ready, Partial success, Failed (with earlier edition), and Unverified states each render the right primary action and build time at the bottom', async () => {
  const admin = await signedIn(t, 'States admin', { enrich: enrichFor(models.url), jobsEnabled: true });
  await sql`update app_user set is_admin=true where id=${admin.session.userId}`.execute(t.systemDb);
  const reader = await signedIn(t, 'States reader', { enrich: enrichFor(models.url), jobsEnabled: true });

  const trace = {
    minutes: 14,
    leftOutCount: 33,
    social: { summaryCheck: { text: 'North Sound electric ferries lead today after cutting winter fuel bills 61%.' } },
    stories: [
      { itemId: '1', title: 'Ferries', decision: 'lead' },
      { itemId: '2', title: 'WAL compaction', decision: 'brief' },
    ],
  };

  // Seed Ready edition + clean finished run (35 minutes).
  const edId = (await sql<{ id: string }>`insert into edition(workspace_id,kind,period,title,html,trace,created_at,updated_at)
    values(${reader.workspaceId},'daily','2026-12-18','Daily edition — 2026-12-18','<p>x</p>',${JSON.stringify(trace)}::jsonb,'2026-12-18T22:45:00Z','2026-12-18T22:45:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  const doneRunId = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,started_at,finished_at)
    values(${reader.workspaceId},${reader.userId},'2026-12-18',array['hn','feeds','build']::text[],'done','2026-12-18T22:10:00Z','2026-12-18T22:10:00Z','2026-12-18T22:45:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,counts,message) values
    (${doneRunId},${reader.workspaceId},'hn',0,'done','{"fetched":18,"stored":18}'::jsonb,'Fetched Hacker News front page.'),
    (${doneRunId},${reader.workspaceId},'feeds',1,'done','{"fetched":36,"new":36}'::jsonb,'10 feeds polled.'),
    (${doneRunId},${reader.workspaceId},'build',2,'done','{"stories":2}'::jsonb,'Edition built.')`.execute(t.systemDb);

  // 1. READY STATE
  const readyHtml = await reader.browser.get('/today');
  const ready = parse(readyHtml);
  assert.deepEqual(ready.primaries, ['Read today’s edition']);
  assert.match(ready.words, /Friday, 18 December 2026/);
  assert.match(ready.words, /North Sound electric ferries lead today/);
  assert.match(ready.words, /2 stories · about 14 minutes/);
  assert.match(ready.words, /What was left out \(33\)/);
  assert.match(ready.words, /Past editions/);
  assert.match(ready.words, /Built Friday 18 December at 22:45, in 35 minutes/);
  // Build time must be the last element in .today-main and hero heading must not be ISO.
  const dom = new JSDOM(readyHtml);
  try {
    const doc = dom.window.document;
    assert.doesNotMatch(doc.querySelector('#edition-heading')!.textContent!, /\d{4}-\d{2}-\d{2}/, 'formatted date, never ISO');
    const lastChild = doc.querySelector('.today-main')!.lastElementChild!;
    assert.equal(lastChild.id, 'edition-built', 'build time appears at the very bottom');
    assert.equal(doc.querySelector('#make')?.hasAttribute('open'), false, 'Make another edition is folded');
    assert.equal(doc.querySelector('#last-run')?.hasAttribute('open'), false, 'Last build log is folded');
    assert.ok(doc.querySelector(`a.btn--primary[href="/editions/${edId}"]`), 'primary link points to latest edition');
  } finally { dom.window.close(); }

  // 2. PARTIAL SUCCESS STATE (add a feed timeout warning to the done run)
  await sql`update pipeline_step set counts='{"fetched":36,"new":36,"failed":1}'::jsonb, message='9 feeds polled; 1 feed timed out (Boreal Observatory Journal).'
    where run_id=${doneRunId} and name='feeds'`.execute(t.systemDb);
  const partialHtml = await reader.browser.get('/today');
  const partial = parse(partialHtml);
  assert.deepEqual(partial.primaries, ['Read today’s edition']);
  assert.match(partialHtml, /class="badge badge--warn">Ready with warnings<\/span>/);
  assert.match(partial.words, /1 feed timed out \(Boreal Observatory Journal\)/);
  assert.doesNotMatch(partialHtml, /today-hero--failed/, 'partial success is a quiet warning, not an alarm');

  // 3. FAILED STATE (with an earlier edition still present!):
  // Primary action MUST be "Try again", NEVER "Read today's edition".
  const failRunId = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,started_at,finished_at)
    values(${reader.workspaceId},${reader.userId},'2026-12-19',array['hn','enrich','build']::text[],'failed','2026-12-19T06:10:00Z','2026-12-19T06:10:00Z','2026-12-19T06:15:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,counts,message) values
    (${failRunId},${reader.workspaceId},'hn',0,'done','{"fetched":18,"stored":18}'::jsonb,'Fetched Hacker News front page.'),
    (${failRunId},${reader.workspaceId},'enrich',1,'failed','{"total":26,"failed":26,"enriched":0}'::jsonb,'The language model endpoint did not answer. Check Settings → Models and try again.'),
    (${failRunId},${reader.workspaceId},'build',2,'skipped','{}'::jsonb,'Skipped because the run could not continue.')`.execute(t.systemDb);

  const failedReaderHtml = await reader.browser.get('/today');
  const failedReader = parse(failedReaderHtml);
  assert.deepEqual(failedReader.primaries, ['Try again'], 'failed state primary action must be Try again, never Read today’s edition');
  assert.match(failedReader.words, /Couldn’t finish Saturday’s edition/);
  assert.match(failedReader.words, /stories already fetched are kept/i);
  assert.match(failedReaderHtml, /step--failed[\s\S]*?badge--fail">Failed<\/span>/);
  assert.ok(failedReader.links.includes(`/editions/${edId}`), 'earlier edition stays reachable');
  assert.ok(!failedReader.links.includes('/settings/models'), 'non-admin sees no model settings link on failed state');
  assert.doesNotMatch(failedReader.words, /model settings|Settings → Models/i);

  // Admin failed state DOES show the link to model settings.
  const adminFailId = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,started_at,finished_at)
    values(${admin.workspaceId},${admin.userId},'2026-12-19',array['hn','enrich','build']::text[],'failed','2026-12-19T06:10:00Z','2026-12-19T06:10:00Z','2026-12-19T06:15:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,counts,message) values
    (${adminFailId},${admin.workspaceId},'hn',0,'done','{"fetched":18,"stored":18}'::jsonb,'Fetched Hacker News front page.'),
    (${adminFailId},${admin.workspaceId},'enrich',1,'failed','{"total":26,"failed":26,"enriched":0}'::jsonb,'The language model endpoint did not answer.'),
    (${adminFailId},${admin.workspaceId},'build',2,'skipped','{}'::jsonb,'Skipped because the run could not continue.')`.execute(t.systemDb);
  const failedAdminHtml = await admin.browser.get('/today');
  const failedAdmin = parse(failedAdminHtml);
  assert.deepEqual(failedAdmin.primaries, ['Try again']);
  assert.ok(failedAdmin.links.includes('/settings/models'), 'admin sees model settings link on failed state');

  // 4. UNVERIFIED STATE: verification notice sits above everything else and disables run buttons.
  await sql`update login_identity set email_verified_at=null where user_id=${reader.userId}`.execute(t.systemDb);
  const unverifiedHtml = await reader.browser.get('/today');
  const unverifiedDom = new JSDOM(unverifiedHtml);
  try {
    const doc = unverifiedDom.window.document;
    const notice = doc.querySelector('#verify-email');
    assert.ok(notice, 'verification notice is rendered');
    assert.match(notice!.textContent!, /Editions start once your email address is verified/);
    assert.ok(notice!.querySelector('form[action="/verify/resend"] button'), 'Resend button is present');
    const todayMain = doc.querySelector('.today-main')!;
    const children = [...todayMain.children];
    const noticeIdx = children.indexOf(notice!);
    const heroIdx = children.findIndex(el => el.classList.contains('today-hero'));
    assert.equal(noticeIdx, 0, 'verification notice is the very first element on Today');
    assert.ok(heroIdx > noticeIdx, 'verification notice appears above everything else');
    assert.ok(doc.querySelector('form[action="/runs"] button[disabled]'), 'run button is disabled while unverified');
  } finally { unverifiedDom.window.close(); }
});

test('self-hosted first-run guided flow: steps, skip/continue, completion notice, and zero env vars or internal URLs', async () => {
  const admin = await signedIn(t, 'First run guide admin', { enrich: enrichFor(models.url), jobsEnabled: true });
  await sql`update app_user set is_admin=true where id=${admin.session.userId}`.execute(t.systemDb);

  // /start redirects to /start/sources when models are already answering and no sources exist yet.
  const startRedirect = await admin.browser.request('/start');
  assert.equal(startRedirect.status, 303);
  assert.equal(startRedirect.headers.get('location'), '/start/sources');

  // Step 2: Models (admin only)
  const modelsStep = await admin.browser.get('/start/models');
  const modelsParsed = parse(modelsStep);
  assert.match(modelsParsed.words, /Step 2 of 5/);
  assert.match(modelsParsed.words, /Both models are ready/);
  assert.ok(modelsParsed.links.includes('/start/sources'));
  assert.ok(modelsParsed.links.includes('/settings/models'));
  assert.doesNotMatch(modelsParsed.words, /LF_LLM_|LF_EMBEDDING_|127\.0\.0\.1/);

  // Step 3: Sources — select HN + save and continue
  const sourcesStep = await admin.browser.get('/start/sources');
  assert.match(parse(sourcesStep).words, /Step 3 of 5/);
  assert.match(sourcesStep, /Skip for now/);
  const savedSources = await admin.browser.post('/start/sources', { hn: '1' }, admin.csrf);
  assert.equal(savedSources.status, 303);
  assert.equal(savedSources.headers.get('location'), '/start/schedule');

  // Step 4: Schedule — enable daily at 06:45 + save and continue
  const scheduleStep = await admin.browser.get('/start/schedule');
  assert.match(parse(scheduleStep).words, /Step 4 of 5/);
  assert.match(scheduleStep, /Skip for now/);
  const savedSchedule = await admin.browser.post('/start/schedule', { enabled: '1', time: '06:45' }, admin.csrf);
  assert.equal(savedSchedule.status, 303);
  assert.equal(savedSchedule.headers.get('location'), '/start/first-edition');

  // Step 5: First edition — completion notice + primary CTA to make first edition
  const firstEdition = await admin.browser.get('/start/first-edition');
  const feParsed = parse(firstEdition);
  assert.match(feParsed.words, /Step 5 of 5/);
  assert.match(feParsed.words, /Ready for your first edition/);
  assert.deepEqual(feParsed.primaries, ['Make your first edition']);
  assert.doesNotMatch(feParsed.words, /LF_SECRETS_KEY|LF_LLM_|127\.0\.0\.1/);
});

test('a run: the refresh tag only while active, a second press shows it, Stop, and workspace isolation', async () => {
  const a = await signedIn(t, 'Today runs', { enrich: enrichFor(models.url), jobsEnabled: true });
  const b = await signedIn(t, 'Today other', { enrich: enrichFor(models.url), jobsEnabled: true });
  // No job runner is started in this test, so the run stays queued.
  const first = await a.browser.post('/runs', { day: '2026-03-04' }, a.csrf);
  assert.equal(first.status, 303);
  const [run] = await runs(a.workspaceId);
  assert.equal(first.headers.get('location'), `/today?run=${run!.id}`);
  assert.deepEqual(run!.requested_steps, ['hn', 'feeds', 'social', 'newsletters', 'enrich', 'signals', 'build']);
  let body = await a.browser.get(first.headers.get('location')!);
  assert.match(body, refreshTag);
  assert.match(parse(body).words, /Waiting to start · step 1 of 7/);
  assert.match(parse(body).words, /Building Wednesday’s edition/);
  assert.match(body, new RegExp(`action="/runs/${run!.id}/stop"`));
  assert.match(parse(body).words, /Stop after the current item/);
  assert.match(parse(body).words, /1\. Fetch Hacker News: Waiting/);

  const second = await a.browser.post('/runs', { day: '2026-03-05', step: 'build' }, a.csrf);
  assert.equal(second.headers.get('location'), `/today?run=${run!.id}`);
  assert.equal((await runs(a.workspaceId)).length, 1);
  assert.match(parse(await a.browser.get('/today')).words, /A run is already in progress/);

  // B can neither see nor stop A's run.
  assert.equal((await b.browser.request(`/today?run=${run!.id}`)).status, 404);
  assert.doesNotMatch(await b.browser.get('/today'), /Wednesday, 4 March 2026/);
  assert.equal((await b.browser.post(`/runs/${run!.id}/stop`, {}, b.csrf)).status, 404);
  assert.equal((await b.browser.post('/runs/not-a-uuid/stop', {}, b.csrf)).status, 404);
  assert.equal((await runs(a.workspaceId))[0]!.status, 'queued');

  assert.equal((await a.browser.post(`/runs/${run!.id}/stop`, {}, a.csrf)).status, 303);
  assert.equal((await runs(a.workspaceId))[0]!.status, 'cancelling');
  body = await a.browser.get('/today');
  assert.match(body, refreshTag, 'still active while stopping');
  assert.doesNotMatch(body, /\/stop"/);
  await sql`update pipeline_run set status='cancelled',finished_at=now() where id=${run!.id}`.execute(t.systemDb);
  body = await a.browser.get('/today');
  assert.doesNotMatch(body, anyRefresh);
  assert.match(parse(body).words, /Last build log · 4 March Stopped/);

  // One step for a chosen day.
  const single = await a.browser.post('/runs', { day: '2026-03-06', step: 'enrich', refreshHn: '1' }, a.csrf);
  const latest = (await runs(a.workspaceId)).at(-1)!;
  assert.equal(single.headers.get('location'), `/today?run=${latest.id}`);
  assert.deepEqual(latest.requested_steps, ['enrich']);
  // Bad input starts nothing.
  for (const values of [{ day: '2026-02-30' }, { day: 'yesterday' }, { day: '2026-03-07', step: 'rm' }] as Record<string, string>[]) {
    await sql`update pipeline_run set status='done' where workspace_id=${a.workspaceId}`.execute(t.systemDb);
    const refused = await a.browser.post('/runs', values, a.csrf);
    assert.equal(refused.headers.get('location'), '/today');
  }
  assert.equal((await runs(a.workspaceId)).length, 2);
  await assertCsrf(a.browser, a.csrf, ['/runs', `/runs/${latest.id}/stop`, '/sources/hn/subscribe', '/start/sources', '/start/schedule'], { day: '2026-03-08' });
  assert.equal((await runs(a.workspaceId)).length, 2);
  // Signed out: nothing starts.
  a.browser.cookies.clear();
  assert.equal((await a.browser.post('/runs', { day: '2026-03-08' }, a.csrf)).status, 403);
  assert.equal((await runs(a.workspaceId)).length, 2);
});

test('the run progress fragment polls while active, then shows the result and the edition; others get 404', async () => {
  const a = await signedIn(t, 'Today progress', { enrich: enrichFor(models.url), jobsEnabled: true });
  const b = await signedIn(t, 'Today progress other', { enrich: enrichFor(models.url), jobsEnabled: true });
  await a.browser.post('/runs', { day: '2026-03-10' }, a.csrf);
  const [run] = await runs(a.workspaceId);
  const progress = `/runs/${run!.id}/progress`;
  const fragment = (body: string) => {
    const dom = new JSDOM(body);
    try {
      const node = dom.window.document.querySelector('#run-progress');
      return node && {
        poll: node.getAttribute('data-poll'),
        text: node.textContent!.replace(/\s+/g, ' '),
        links: [...node.querySelectorAll('a')].map(x => [x.getAttribute('href'), x.textContent]),
        stop: !!node.querySelector(`form[action="/runs/${run!.id}/stop"][data-swap="#main"]`),
      };
    } finally { dom.window.close(); }
  };

  // Today and the progress URL render the same fragment, which names its own poll URL while active.
  const today = fragment(await a.browser.get(`/today?run=${run!.id}`))!;
  assert.equal(today.poll, progress);
  assert.ok(today.stop, 'Stop works in place');
  assert.match(today.text, /This page updates automatically until the build ends/);
  const response = await a.browser.request(progress);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-security-policy'), CSP);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.doesNotMatch(body, anyRefresh, 'the fragment page never refreshes itself');
  const active = fragment(body)!;
  assert.equal(active.poll, progress);
  assert.match(active.text, /Waiting to start · step 1 of 7/);
  assert.match(active.text, /1\. Fetch Hacker News: Waiting/);
  assert.equal((await b.browser.request(progress)).status, 404);
  assert.equal((await b.browser.request('/runs/not-a-uuid/progress')).status, 404);

  // The run ends: no poll URL, the result, and a link to the day's edition.
  const edition = (await sql<{ id: string }>`insert into edition(workspace_id,kind,period,title,html,trace)
    values(${a.workspaceId},'daily','2026-03-10','Your daily edition','<p>x</p>','{}') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`update pipeline_step set status='done',message='Finished.' where run_id=${run!.id}`.execute(t.systemDb);
  await sql`update pipeline_run set status='done',started_at=now(),finished_at=now() where id=${run!.id}`.execute(t.systemDb);
  const done = fragment(await a.browser.get(progress))!;
  assert.equal(done.poll, null);
  assert.equal(done.stop, false);
  assert.match(done.text, /Done\. Started .* Finished /);
  assert.deepEqual(done.links.find(([href]) => href === `/editions/${edition}`), [`/editions/${edition}`, 'Read today’s edition']);
  // Signed out: the fragment is not served.
  a.browser.cookies.clear();
  assert.notEqual((await a.browser.request(progress)).status, 200);
});

test('when the runner did not start, Today says why, disables every run button, and POSTs refuse with a flash', async () => {
  for (const [jobsOff, reason] of [['LF_JOBS', /Jobs are off: LF_JOBS=off\. Remove it and restart pnpm core/],
    ['migrations', /Run pnpm lf migrate first, then restart pnpm core/]] as const) {
    const a = await signedIn(t, `Today jobs off ${jobsOff}`, { enrich: enrichFor(models.url), jobsEnabled: false, jobsOff });
    const body = await a.browser.get('/today');
    assert.match(body, /<button class="btn" disabled>Make edition<\/button>/);
    for (const step of ['hn', 'feeds', 'social', 'newsletters', 'enrich', 'signals', 'build']) {
      assert.match(body, new RegExp(`<button class="btn btn--sm" name="step" value="${step}" disabled>`));
    }
    assert.match(parse(body).words, reason);
    for (const values of [{ day: '2026-03-04' }, { day: '2026-03-04', step: 'hn' }] as Record<string, string>[]) {
      const refused = await a.browser.post('/runs', values, a.csrf);
      assert.equal(refused.status, 303);
      assert.equal(refused.headers.get('location'), '/today');
      const flash = parse(await a.browser.get('/today')).words;
      assert.match(flash, /Could not start\./);
      assert.match(flash, reason);
    }
    assert.equal((await runs(a.workspaceId)).length, 0, 'nothing queued, so nothing blocks later runs');
  }
});

test('pending migrations: Today shows the one command and nothing else runs', async () => {
  // Scratch database only: pretend the newest migration has not been applied.
  const owner = createPool(t.config, t.config.owner), ownerDb = createKysely(owner);
  const latest = (await sql<{ name: string; timestamp: string }>`select name,timestamp from kysely_migration order by name desc limit 1`.execute(ownerDb)).rows[0]!;
  await sql`delete from kysely_migration where name=${latest.name}`.execute(ownerDb);
  let a;
  try {
    a = await signedIn(t, 'Today migrations', { enrich: enrichFor(models.url), jobsEnabled: true });
    const today = await a.browser.request('/today');
    assert.equal(today.status, 503);
    const words = parse(await today.text()).words;
    assert.match(words, /pnpm lf migrate/);
    assert.match(words, /Nothing else runs until the update is done/);
    assert.doesNotMatch(words, /Make your first edition|Make edition/);
    assert.equal((await a.browser.request('/sources')).status, 503);
    assert.equal((await a.browser.post('/runs', { day: '2026-03-04' }, a.csrf)).status, 503);
    assert.equal((await runs(a.workspaceId)).length, 0);
  } finally {
    await sql`insert into kysely_migration(name,timestamp) values(${latest.name},${latest.timestamp})`.execute(ownerDb);
    await owner.end();
  }
  // Once migrated, the same running core carries on without a restart.
  assert.equal((await a.browser.request('/today')).status, 200);
});
