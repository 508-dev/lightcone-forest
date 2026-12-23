import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { CSP } from '../src/server/ui/protection.ts';
import { signedIn, fakeModels, deadUrl, enrichFor, assertCsrf } from './run-fixtures.ts';
import { saveFeatures } from '../src/instance/features.ts';
import { saveMailSettings } from '../src/mail/settings.ts';
import { setSetting } from '../src/edition/settings.ts';
import { formatClock, formatDayLong, formatDayWeekdayDate, formatEditorialTime } from '../src/server/ui/time.ts';
import { flowActions, flowComplete, flowHeader, flowProgress, stepIndex } from '../src/server/ui/onboarding-components.ts';
import { firstRunSteps } from '../src/server/ui/first-run-steps.ts';
import { shortTeaser } from '../src/server/ui/today.ts';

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

  // Subscribing to HN with dead models: admin MUST be told to connect models instead of offered "Make your first edition" (S5).
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  const subscribe = await a.browser.post('/sources/hn/subscribe', {}, a.csrf);
  assert.equal(subscribe.status, 303);
  await a.browser.post('/sources/hn/subscribe', {}, a.csrf); // idempotent
  const afterDown = parse(await a.browser.get('/today'));
  assert.deepEqual(afterDown.primaries, ['Open model settings'], 'admin with dead models is not offered Make your first edition');
  assert.match(afterDown.words, /Hacker News connected/);
  assert.match(afterDown.words, /Models needed/);
  assert.equal((await sql`select 1 from subscription sub join source s on s.id=sub.source_id where s.key='hn:front' and sub.workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length, 1);

  // With working models + sources, primary action becomes "Make your first edition".
  const readyAdmin = await signedIn(t, 'Today first run ready admin', { enrich: enrichFor(models.url), jobsEnabled: true });
  await sql`update app_user set is_admin=true where id=${readyAdmin.session.userId}`.execute(t.systemDb);
  await readyAdmin.browser.post('/sources/hn/subscribe', {}, readyAdmin.csrf);
  const afterReady = parse(await readyAdmin.browser.get('/today'));
  assert.deepEqual(afterReady.primaries, ['Make your first edition']);
  assert.match(afterReady.words, /Hacker News connected/);
});

test('non-admin readers never see model settings links, model names, endpoints, or /start/models (even with sources and dead models)', async () => {
  const down = await deadUrl();
  const a = await signedIn(t, 'Today models reader', { enrich: enrichFor(down), jobsEnabled: true });
  const body = await a.browser.get('/today');
  const { words, links, primaries } = parse(body);
  assert.deepEqual(primaries, ['Add your sources']);
  assert.ok(!links.includes('/settings/models'));
  assert.ok(!links.includes('/start/models'));
  assert.doesNotMatch(words, /model settings|Settings → Models/i);
  assert.ok(!words.includes(down));
  assert.ok(!words.includes('test-chat'));
  assert.ok(!words.includes('test-embedding'));
  assert.equal((await a.browser.request('/start/models')).status, 403);

  // Kill M2: non-admin with sources and dead model server still NEVER sees /settings/models or model warnings.
  await a.browser.post('/sources/hn/subscribe', {}, a.csrf);
  const withSourcesBody = await a.browser.get('/today');
  const withSources = parse(withSourcesBody);
  assert.deepEqual(withSources.primaries, ['Make your first edition']);
  assert.ok(!withSources.links.includes('/settings/models'), 'non-admin with sources never sees /settings/models');
  assert.doesNotMatch(withSourcesBody, /\/settings\/models|\/start\/models/);
  assert.doesNotMatch(withSources.words, /model settings|Settings → Models|Models needed/i);
  const firstEdBody = await a.browser.get('/start/first-edition');
  assert.doesNotMatch(firstEdBody, /\/settings\/models|\/start\/models/);
  assert.deepEqual(parse(firstEdBody).primaries, ['Make your first edition']);
});

test('hosted readers never see model settings, env vars, or self-hosted operator copy on Today or first-run steps', async () => {
  const admin = await signedIn(t, 'Hosted admin', { enrich: enrichFor(models.url), jobsEnabled: true });
  await sql`update app_user set is_admin=true where id=${admin.session.userId}`.execute(t.systemDb);
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: '2525', security: 'none', username: '', password: '',
    fromAddress: 'noreply@example.test', fromName: '', replyTo: '', allowSelfSigned: false,
  }, null, {});
  await saveFeatures(t.systemDb, {
    signup: 'open', billing: true, quotas: true, reader_schedules: true, packs: true, shared_prefetch: false, search_indexing: false, edition_mail: false,
  }, admin.session.userId);
  try {
    const reader = await signedIn(t, 'Hosted reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    // Never-run without sources: 4-step hosted onboarding flow (#20), no Models step.
    const emptyBody = await reader.browser.get('/today');
    const empty = parse(emptyBody);
    assert.match(empty.words, /Step 1 of 4/);
    assert.doesNotMatch(emptyBody, /\/settings\/models|\/start\/models/);
    assert.doesNotMatch(empty.words, /model settings|Settings → Models/i);
    assert.equal((await reader.browser.request('/start/models')).status, 403);

    // Failed run whose stored step message mentions Settings → Models: hosted reader gets hosted support copy, never model settings!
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
    assert.doesNotMatch(failed.words, /model settings|Settings → Models|whoever runs this instance/i);
    assert.match(failed.words, /Couldn’t finish Friday’s edition/);
    assert.match(failed.words, /Started 21:30 · Finished 21:36/);
    assert.doesNotMatch(failed.words, /Started Friday 18 December/);
    assert.match(failed.words, /Stories already fetched are kept/);
    assert.match(failed.words, /contact support/i);

    for (const path of ['/start/sources', '/start/schedule', '/start/first-edition']) {
      const stepHtml = await reader.browser.get(path);
      assert.doesNotMatch(stepHtml, /\/settings\/models|\/start\/models/);
      assert.doesNotMatch(parse(stepHtml).words, /model settings|Settings → Models/i);
    }

    // Hosted reader with jobs off: never sees LF_JOBS, pnpm, or self-hosted operator copy.
    const hostedJobsOff = await signedIn(t, 'Hosted jobs off', { enrich: enrichFor(models.url), jobsEnabled: false, jobsOff: 'LF_JOBS' });
    await hostedJobsOff.browser.post('/sources/hn/subscribe', {}, hostedJobsOff.csrf);
    const jobsOffWords = parse(await hostedJobsOff.browser.get('/today')).words;
    assert.match(jobsOffWords, /Editions can’t be made right now\. Try again in a moment\./);
    assert.doesNotMatch(jobsOffWords, /LF_JOBS|pnpm|whoever runs this instance/);
    const firstEdJobsOff = parse(await hostedJobsOff.browser.get('/start/first-edition')).words;
    assert.match(firstEdJobsOff, /Editions can’t be made right now\. Try again in a moment\./);
    assert.doesNotMatch(firstEdJobsOff, /LF_JOBS|pnpm|whoever runs this instance/);

    // Instance admins still see operator jobs-off copy even when hosted features are enabled (P4).
    const hostedAdminJobsOff = await signedIn(t, 'Hosted admin jobs off', { enrich: enrichFor(models.url), jobsEnabled: false, jobsOff: 'LF_JOBS' });
    await sql`update app_user set is_admin=true where id=${hostedAdminJobsOff.session.userId}`.execute(t.systemDb);
    assert.match(parse(await hostedAdminJobsOff.browser.get('/today')).words, /LF_JOBS=off/);

    // Opening signup alone (billing=false, quotas=false) on a self-hosted instance does NOT make it hosted (P4).
    await saveFeatures(t.systemDb, {
      signup: 'open', billing: false, quotas: false, reader_schedules: true, packs: true, shared_prefetch: false, search_indexing: false, edition_mail: false,
    }, admin.session.userId);
    const selfHostedOpenWords = parse(await hostedJobsOff.browser.get('/today')).words;
    assert.match(selfHostedOpenWords, /Ask whoever runs this instance\./);
    assert.doesNotMatch(selfHostedOpenWords, /Try again in a moment\./);
  } finally {
    await saveFeatures(t.systemDb, {
      signup: 'closed', billing: false, quotas: false, reader_schedules: false, packs: true, shared_prefetch: false, search_indexing: false, edition_mail: false,
    }, admin.session.userId);
  }
});

test('Ready, Partial success, Stale, Failed (with earlier edition), and Unverified states render accurately with pinned clock and non-UTC time zone', async () => {
  const pinnedNow = () => new Date('2026-12-19T06:00:00.000Z');
  const admin = await signedIn(t, 'States admin', { enrich: enrichFor(models.url), jobsEnabled: true, now: pinnedNow });
  await sql`update app_user set is_admin=true where id=${admin.session.userId}`.execute(t.systemDb);
  const reader = await signedIn(t, 'States reader', { enrich: enrichFor(models.url), jobsEnabled: true, now: pinnedNow });

  const trace = {
    minutes: 14,
    leftOutCount: 33,
    social: { summaryCheck: { text: 'North Sound electric ferries lead today after cutting winter fuel bills 61%.' } },
    stories: [
      { itemId: '1', title: 'Ferries', decision: 'lead' },
      { itemId: '2', title: 'WAL compaction', decision: 'brief' },
    ],
  };

  // Seed Ready edition (period = expectedDay 2026-12-18) + clean finished run (35 minutes).
  const edId = (await sql<{ id: string }>`insert into edition(workspace_id,kind,period,title,html,trace,created_at,updated_at)
    values(${reader.workspaceId},'daily','2026-12-18','Daily edition — 2026-12-18','<p>x</p>',${JSON.stringify(trace)}::jsonb,'2026-12-18T22:45:00Z','2026-12-18T22:45:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  // Also seed an OLDER failed run (kill M5: stale failed run older than latest edition must NOT lead the page).
  const oldFailId = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,started_at,finished_at)
    values(${reader.workspaceId},${reader.userId},'2026-12-17',array['hn','enrich','build']::text[],'failed','2026-12-18T20:00:00Z','2026-12-18T20:00:00Z','2026-12-18T20:05:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,counts,message) values
    (${oldFailId},${reader.workspaceId},'enrich',0,'failed','{"failed":1}'::jsonb,'Old failure.')`.execute(t.systemDb);
  const doneRunId = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,started_at,finished_at)
    values(${reader.workspaceId},${reader.userId},'2026-12-18',array['hn','feeds','build']::text[],'done','2026-12-18T22:10:00Z','2026-12-18T22:10:00Z','2026-12-18T22:45:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,counts,message) values
    (${doneRunId},${reader.workspaceId},'hn',0,'done','{"fetched":18,"stored":18}'::jsonb,'Fetched Hacker News front page.'),
    (${doneRunId},${reader.workspaceId},'feeds',1,'done','{"fetched":36,"new":36}'::jsonb,'10 feeds polled.'),
    (${doneRunId},${reader.workspaceId},'build',2,'done','{"stories":2}'::jsonb,'Edition built.')`.execute(t.systemDb);

  // 1. READY STATE (with unified editorial date/time format — no commas, 24-hour clock, zone named at bottom)
  const readyHtml = await reader.browser.get('/today');
  const ready = parse(readyHtml);
  assert.deepEqual(ready.primaries, ['Read today’s edition']);
  assert.match(ready.words, /Friday 18 December 2026/);
  assert.doesNotMatch(ready.words, /Friday, 18 December 2026|AM|PM/);
  assert.match(ready.words, /North Sound electric ferries lead today/);
  assert.match(ready.words, /2 stories · about 14 minutes/);
  assert.match(ready.words, /What was left out \(33\)/);
  assert.match(ready.words, /Past editions/);
  assert.match(ready.words, /Built Friday 18 December at 22:45, in 35 minutes · Times in UTC/);
  // Kill N16: pin both Started and Finished clocks inside the run log.
  assert.match(ready.words, /Started Friday 18 December at 22:10 · Finished 22:45/);
  // Build time must be the last element in .today-main and hero heading must not be ISO.
  const dom = new JSDOM(readyHtml);
  try {
    const doc = dom.window.document;
    assert.doesNotMatch(doc.querySelector('#edition-heading')!.textContent!, /\d{4}-\d{2}-\d{2}/, 'formatted date, never ISO');
    const lastChild = doc.querySelector('.today-main')!.lastElementChild!;
    assert.equal(lastChild.id, 'edition-built', 'build time appears at the very bottom');
    assert.equal(doc.querySelector('#make')?.hasAttribute('open'), false, 'Make another edition is folded');
    assert.equal(doc.querySelector('#last-run')?.hasAttribute('open'), false, 'Last build log is folded');
    assert.equal(doc.querySelector('.today-hero__teaser')?.getAttribute('dir'), 'auto', 'teaser sets dir="auto" for RTL');
    assert.ok(doc.querySelector(`a.btn--primary[href="/editions/${edId}"]`), 'primary link points to latest edition');
  } finally { dom.window.close(); }

  // 1b. Kill M5 explicitly: even when the ONLY run is a failed run older than the latest edition, Ready leads!
  await sql`delete from pipeline_run where id=${doneRunId}`.execute(t.systemDb);
  const readyOverOldFail = parse(await reader.browser.get('/today'));
  assert.deepEqual(readyOverOldFail.primaries, ['Read today’s edition'], 'stale failed run older than edition must not lead Today');
  assert.doesNotMatch(readyOverOldFail.words, /Couldn’t finish/);

  // Re-insert doneRunId for non-UTC & partial checks.
  const doneRun2Id = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,started_at,finished_at)
    values(${reader.workspaceId},${reader.userId},'2026-12-18',array['hn','feeds','build']::text[],'done','2026-12-18T22:10:00Z','2026-12-18T22:10:00Z','2026-12-18T22:45:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,counts,message) values
    (${doneRun2Id},${reader.workspaceId},'hn',0,'done','{"fetched":18,"stored":18}'::jsonb,'Fetched Hacker News front page.'),
    (${doneRun2Id},${reader.workspaceId},'feeds',1,'done','{"fetched":36,"new":36}'::jsonb,'10 feeds polled.'),
    (${doneRun2Id},${reader.workspaceId},'build',2,'done','{"stories":2}'::jsonb,'Edition built.')`.execute(t.systemDb);

  // 1c. Kill M3 & M4 (B3): Non-UTC time zone shifts BOTH calendar day and 24-hour clock!
  // 2026-12-18T22:45:00Z in Asia/Tokyo (+09:00) is Saturday 19 December at 07:45.
  // pinnedNow (2026-12-19T06:00:00Z) in Asia/Tokyo is 2026-12-19 15:00 -> yesterday is still 2026-12-18!
  await setSetting(t.systemDb, reader.workspaceId, 'edition.timezone', 'Asia/Tokyo');
  const tokyoWords = parse(await reader.browser.get('/today')).words;
  assert.match(tokyoWords, /Built Saturday 19 December at 07:45, in 35 minutes · Times in Asia\/Tokyo/);
  assert.doesNotMatch(tokyoWords, /22:45|Times in UTC/);
  await setSetting(t.systemDb, reader.workspaceId, 'edition.timezone', 'UTC');

  // 2. PARTIAL SUCCESS STATE (add a feed timeout warning to the done run)
  await sql`update pipeline_step set counts='{"fetched":36,"new":36,"failed":1}'::jsonb, message='9 feeds polled; 1 feed timed out (Boreal Observatory Journal).'
    where run_id=${doneRun2Id} and name='feeds'`.execute(t.systemDb);
  const partialHtml = await reader.browser.get('/today');
  const partial = parse(partialHtml);
  assert.deepEqual(partial.primaries, ['Read today’s edition']);
  assert.match(partialHtml, /class="badge badge--warn">Ready with warnings<\/span>/);
  assert.match(partial.words, /1 feed timed out \(Boreal Observatory Journal\)/);
  assert.doesNotMatch(partialHtml, /today-hero--failed/, 'partial success is a quiet warning, not an alarm');

  // 2b. STALE EDITION STATE (B1, P2): latest edition is 3 days old (2026-12-15 while expectedDay is 2026-12-18).
  const staleReader = await signedIn(t, 'Stale reader', { enrich: enrichFor(models.url), jobsEnabled: true, now: pinnedNow });
  await sql`insert into edition(workspace_id,kind,period,title,html,trace,created_at,updated_at)
    values(${staleReader.workspaceId},'daily','2026-12-15','Daily edition — 2026-12-15','<p>x</p>',${JSON.stringify({ ...trace, leftOutCount: 0 })}::jsonb,'2026-12-15T22:45:00Z','2026-12-15T22:45:00Z')`.execute(t.systemDb);
  // Schedule off: never say "Ready to read" or "Read today's edition"; badge says "Latest edition" without repeating the date; hide "What was left out (0)".
  const staleManualHtml = await staleReader.browser.get('/today');
  const staleManual = parse(staleManualHtml);
  assert.match(staleManualHtml, /<span class="badge badge--wait">Latest edition<\/span>/);
  assert.match(staleManual.words, /Tuesday 15 December 2026/);
  assert.match(staleManual.words, /Today’s edition isn’t built yet/);
  assert.match(staleManual.words, /Read the latest edition/);
  assert.doesNotMatch(staleManual.words, /Ready to read|Read today’s edition|What was left out \(0\)/);
  assert.deepEqual(staleManual.primaries, ['Make today’s edition']);
  // Schedule on & ahead (06:30 UTC while pinnedNow is 06:00 UTC): names next run time, Read the latest edition is primary.
  await sql`insert into edition_schedule(workspace_id,enabled,local_time,updated_by,updated_at)
    values(${staleReader.workspaceId},true,'06:30',${staleReader.userId},'2026-12-18T00:00:00Z')`.execute(t.systemDb);
  const staleAhead = parse(await staleReader.browser.get('/today'));
  assert.match(staleAhead.words, /Next scheduled run: Saturday 19 December at 06:30/);
  assert.match(staleAhead.words, /Schedule on · next 06:30/);
  assert.deepEqual(staleAhead.primaries, ['Read the latest edition']);
  assert.match(staleAhead.words, /Make today’s edition/);
  // Schedule on & overdue (05:00 UTC while pinnedNow is 06:00 UTC): says overdue, Make today's edition is primary.
  await sql`update edition_schedule set local_time='05:00' where workspace_id=${staleReader.workspaceId}`.execute(t.systemDb);
  const staleOverdue = parse(await staleReader.browser.get('/today'));
  assert.match(staleOverdue.words, /Today’s edition is overdue/);
  assert.deepEqual(staleOverdue.primaries, ['Make today’s edition']);
  assert.match(staleOverdue.words, /Read the latest edition/);

  // 2c. P3: Building an older day (2026-12-15 when yesterday is 2026-12-18) shows Ready for that day on /runs/:id/progress and /today?run=:id!
  const olderRunId = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,started_at,finished_at)
    values(${staleReader.workspaceId},${staleReader.userId},'2026-12-15',array['hn','build']::text[],'done','2026-12-19T05:50:00Z','2026-12-19T05:50:00Z','2026-12-19T05:58:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,counts,message) values
    (${olderRunId},${staleReader.workspaceId},'hn',0,'done','{"fetched":10}'::jsonb,'Fetched.'),
    (${olderRunId},${staleReader.workspaceId},'build',1,'done','{"stories":2}'::jsonb,'Edition built.')`.execute(t.systemDb);
  const olderProgress = parse(await staleReader.browser.get(`/runs/${olderRunId}/progress`));
  assert.match(olderProgress.words, /Ready to read/);
  assert.match(olderProgress.words, /Tuesday 15 December 2026/);
  assert.deepEqual(olderProgress.primaries, ['Read Tuesday’s edition']);
  assert.doesNotMatch(olderProgress.words, /Latest edition|Today’s edition isn’t built yet/);
  const olderTodayRun = parse(await staleReader.browser.get(`/today?run=${olderRunId}`));
  assert.match(olderTodayRun.words, /Ready to read/);
  assert.deepEqual(olderTodayRun.primaries, ['Read Tuesday’s edition']);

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
  assert.match(failedReader.words, /Started 06:10 · Finished 06:15/, 'N16 & P2: pin Finished clock and omit repeated heading date');
  assert.doesNotMatch(failedReader.words, /Started Saturday 19 December/);
  assert.match(failedReader.words, /Stories already fetched are kept/);
  assert.match(failedReader.words, /ask whoever runs this instance/i);
  assert.match(failedReader.words, /Earlier edition built Friday 18 December at 22:45, in 35 minutes · Times in UTC/);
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

  // Step 5: First edition — before sources exist, don't offer "Make your first edition" (S5).
  const noSourcesAdmin = await signedIn(t, 'First run no sources', { enrich: enrichFor(models.url), jobsEnabled: true });
  const feMissingSources = parse(await noSourcesAdmin.browser.get('/start/first-edition'));
  assert.deepEqual(feMissingSources.primaries, ['Add your sources'], 'missing sources offers Add your sources, not Make your first edition');
  assert.match(feMissingSources.words, /Add at least one source before building your first edition/);

  // Step 5: First edition — with sources, completion notice + primary CTA to make first edition.
  const firstEdition = await admin.browser.get('/start/first-edition');
  const feParsed = parse(firstEdition);
  assert.match(feParsed.words, /Step 5 of 5/);
  assert.match(feParsed.words, /Ready for your first edition/);
  assert.deepEqual(feParsed.primaries, ['Make your first edition']);
  assert.doesNotMatch(feParsed.words, /LF_SECRETS_KEY|LF_LLM_|127\.0\.0\.1/);

  // Kill M13: /start/first-edition disables its button while unverified or when jobs are off.
  await sql`update login_identity set email_verified_at=null where user_id=${admin.userId}`.execute(t.systemDb);
  const unverifiedFe = await admin.browser.get('/start/first-edition');
  assert.match(unverifiedFe, /<button class="btn btn--primary btn--big" type="submit" disabled>Make your first edition<\/button>/);
  assert.match(parse(unverifiedFe).words, /Editions start once your email address is verified/);
  await sql`update login_identity set email_verified_at=now() where user_id=${admin.userId}`.execute(t.systemDb);

  // S7: failed starter-pack add shows an error and returns to /start/sources instead of failing silently.
  await sql`insert into quota_plan(name,limits) values('tiny-pack-test','{"active_feeds":0}'::jsonb) on conflict (name) do update set limits=excluded.limits`.execute(t.systemDb);
  await saveFeatures(t.systemDb, {
    signup: 'closed', billing: false, quotas: true, reader_schedules: true, packs: true, shared_prefetch: false, search_indexing: false, edition_mail: false,
  }, admin.session.userId);
  try {
    const capped = await signedIn(t, 'Pack quota reader', { enrich: enrichFor(models.url), jobsEnabled: true });
    await sql`update workspace set plan='tiny-pack-test' where id=${capped.workspaceId}`.execute(t.systemDb);
    const failedPack = await capped.browser.post('/start/sources', { 'pack_tech-news': '1' }, capped.csrf);
    assert.equal(failedPack.status, 303);
    assert.equal(failedPack.headers.get('location'), '/start/sources', 'failed pack redirects back to /start/sources');
    const packErrWords = parse(await capped.browser.get('/start/sources')).words;
    assert.match(packErrWords, /Couldn’t add:/);
    assert.match(packErrWords, /limit of 0 active feeds/i);
  } finally {
    await saveFeatures(t.systemDb, {
      signup: 'closed', billing: false, quotas: false, reader_schedules: false, packs: true, shared_prefetch: false, search_indexing: false, edition_mail: false,
    }, admin.session.userId);
  }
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
  assert.match(parse(body).words, /Stopped building Wednesday’s edition/);
  assert.deepEqual(parse(body).primaries, ['Try again']);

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

test('the run progress fragment polls while active, then renders full finished heroes and JS swaps .today-main in place (B2)', async () => {
  const pinnedNow = () => new Date('2026-03-11T06:00:00.000Z');
  const a = await signedIn(t, 'Today progress', { enrich: enrichFor(models.url), jobsEnabled: true, now: pinnedNow });
  const b = await signedIn(t, 'Today progress other', { enrich: enrichFor(models.url), jobsEnabled: true, now: pinnedNow });
  await a.browser.post('/runs', { day: '2026-03-10' }, a.csrf);
  const [run] = await runs(a.workspaceId);
  const progress = `/runs/${run!.id}/progress`;
  const fragment = (body: string) => {
    const dom = new JSDOM(body);
    try {
      const node = dom.window.document.querySelector('#run-progress');
      return node && {
        poll: node.getAttribute('data-poll'),
        pollFinish: node.getAttribute('data-poll-finish'),
        text: node.textContent!.replace(/\s+/g, ' '),
        primaries: [...node.querySelectorAll('.btn--primary')].map(el => el.textContent!.replace(/\s+/g, ' ').trim()),
        links: [...node.querySelectorAll('a')].map(x => [x.getAttribute('href'), x.textContent]),
        stop: !!node.querySelector(`form[action="/runs/${run!.id}/stop"][data-swap="#main"]`),
      };
    } finally { dom.window.close(); }
  };

  // Today and the progress URL render the active fragment; Today sets data-poll-finish for the full finished swap.
  const todayRunningHtml = await a.browser.get(`/today?run=${run!.id}`);
  const today = fragment(todayRunningHtml)!;
  assert.equal(today.poll, progress);
  assert.equal(today.pollFinish, `/today?run=${run!.id}`);
  assert.ok(today.stop, 'Stop works in place');
  assert.match(today.text, /This page updates automatically until the build ends/);
  const response = await a.browser.request(progress);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-security-policy'), CSP);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.match(body, refreshTag, 'standalone progress page carries noscript refresh while active');
  const active = fragment(body)!;
  assert.equal(active.poll, progress);
  assert.match(active.text, /Waiting to start · step 1 of 7/);
  assert.match(active.text, /1\. Fetch Hacker News: Waiting/);
  assert.equal((await b.browser.request(progress)).status, 404);
  assert.equal((await b.browser.request('/runs/not-a-uuid/progress')).status, 404);

  // Kill N4: when a running run started on the same day as its heading, omit the repeated date.
  await sql`update pipeline_run set status='running',started_at='2026-03-10T22:20:00Z' where id=${run!.id}`.execute(t.systemDb);
  const runningSameDay = parse(await a.browser.get(`/today?run=${run!.id}`)).words;
  assert.match(runningSameDay, /Tuesday 10 March 2026 · Started 22:20/);
  assert.doesNotMatch(runningSameDay, /Started Tuesday 10 March/);

  // Run finishes with edition -> /runs/:id/progress renders the full Ready hero with primary CTA (no poll, no refresh).
  const edition = (await sql<{ id: string }>`insert into edition(workspace_id,kind,period,title,html,trace,created_at,updated_at)
    values(${a.workspaceId},'daily','2026-03-10','Your daily edition','<p>x</p>','{"minutes":9,"leftOutCount":12,"stories":[{"itemId":"1","title":"Story","decision":"lead"}]}','2026-03-10T22:45:00Z','2026-03-10T22:45:00Z') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`update pipeline_step set status='done',message='Finished.' where run_id=${run!.id}`.execute(t.systemDb);
  await sql`update pipeline_run set status='done',started_at='2026-03-10T22:30:00Z',finished_at='2026-03-10T22:45:00Z' where id=${run!.id}`.execute(t.systemDb);
  const doneHtml = await a.browser.get(progress);
  assert.doesNotMatch(doneHtml, anyRefresh, 'no noscript refresh once finished');
  const done = fragment(doneHtml)!;
  assert.equal(done.poll, null);
  assert.equal(done.stop, false);
  assert.deepEqual(done.primaries, ['Read today’s edition']);
  assert.deepEqual(done.links.find(([href]) => href === `/editions/${edition}`), [`/editions/${edition}`, 'Read today’s edition']);

  // End-to-end JS poll swap (B2): execute app.js inside JSDOM starting from the active Today HTML,
  // fire the scheduled poll tick, and assert .today-main matches a fresh page load (Ready hero, folded drawers, build time).
  const appJs = readFileSync(new URL('../src/server/ui/app.js', import.meta.url), 'utf8');
  const runPollSwap = async (initialHtml: string) => {
    const timers: Array<() => Promise<void> | void> = [];
    const dom = new JSDOM(initialHtml, { url: `${a.browser.origin}/today?run=${run!.id}`, runScripts: 'outside-only' });
    try {
      Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true });
      const win = dom.window as unknown as Record<string, unknown>;
      win.fetch = async (input: unknown) => {
        const url = new URL(String(input), a.browser.origin);
        const res = await a.browser.request(`${url.pathname}${url.search}`);
        Object.defineProperty(res, 'url', { value: url.href });
        return res;
      };
      win.setTimeout = (fn: () => void) => { timers.push(fn); return timers.length; };
      win.clearTimeout = () => {};
      dom.window.eval(appJs);
      assert.equal(timers.length, 1, 'app.js schedules a poll timer for [data-poll]');
      await timers.shift()!();
      return {
        html: dom.window.document.querySelector('.today-main')!.outerHTML,
        liveStatus: dom.window.document.querySelector('#live-status')!.textContent,
      };
    } finally {
      dom.window.close();
    }
  };

  const swappedDone = await runPollSwap(todayRunningHtml);
  const doneDom = parse(swappedDone.html);
  assert.deepEqual(doneDom.primaries, ['Read today’s edition'], 'JS poll finish swaps in full Ready hero');
  assert.match(swappedDone.html, /id="make"/, 'folded Make another edition drawer restored');
  assert.match(swappedDone.html, /id="last-run"/, 'folded Last build log restored');
  assert.match(swappedDone.html, /id="edition-built"/, 'bottom build time restored');
  assert.doesNotMatch(swappedDone.html, /data-poll="/, 'polling stops once finished');
  assert.equal(swappedDone.liveStatus, 'Run finished: Ready to read');

  // Same for failed run: JS poll finish swaps in full Failed hero with Try again and earlier edition.
  await sql`update pipeline_step set status='failed',message='Stopped unexpectedly.' where run_id=${run!.id} and position=1`.execute(t.systemDb);
  await sql`update pipeline_run set status='failed',created_at='2026-03-11T05:00:00Z',finished_at='2026-03-11T05:05:00Z' where id=${run!.id}`.execute(t.systemDb);
  const failedFrag = fragment(await a.browser.get(progress))!;
  assert.deepEqual(failedFrag.primaries, ['Try again'], '/runs/:id/progress renders Failed hero with Try again');
  const swappedFail = await runPollSwap(todayRunningHtml);
  const failDom = parse(swappedFail.html);
  assert.deepEqual(failDom.primaries, ['Try again'], 'JS poll finish swaps in full Failed hero');
  assert.match(failDom.words, /Earlier edition/);
  assert.match(swappedFail.liveStatus ?? '', /^Run finished: Failed/);

  // Signed out: the fragment is not served.
  a.browser.cookies.clear();
  assert.notEqual((await a.browser.request(progress)).status, 200);
});

test('when the runner did not start, admins see operator copy while non-admins see plain copy with zero env vars or CLI commands (S4)', async () => {
  for (const [jobsOff, reason] of [['LF_JOBS', /Jobs are off: LF_JOBS=off\. Remove it and restart pnpm core/],
    ['migrations', /Run pnpm lf migrate first, then restart pnpm core/]] as const) {
    // Admin sees exact operator details + disabled run buttons.
    const admin = await signedIn(t, `Today jobs off admin ${jobsOff}`, { enrich: enrichFor(models.url), jobsEnabled: false, jobsOff });
    await sql`update app_user set is_admin=true where id=${admin.session.userId}`.execute(t.systemDb);
    const body = await admin.browser.get('/today');
    assert.match(body, /<button class="btn" disabled>Make edition<\/button>/);
    for (const step of ['hn', 'feeds', 'social', 'newsletters', 'enrich', 'signals', 'build']) {
      assert.match(body, new RegExp(`<button class="btn btn--sm" name="step" value="${step}" disabled>`));
    }
    assert.match(parse(body).words, reason);
    for (const values of [{ day: '2026-03-04' }, { day: '2026-03-04', step: 'hn' }] as Record<string, string>[]) {
      const refused = await admin.browser.post('/runs', values, admin.csrf);
      assert.equal(refused.status, 303);
      assert.equal(refused.headers.get('location'), '/today');
      const flash = parse(await admin.browser.get('/today')).words;
      assert.match(flash, /Could not start\./);
      assert.match(flash, reason);
    }
    assert.equal((await runs(admin.workspaceId)).length, 0, 'nothing queued, so nothing blocks later runs');

    // Non-admin reader NEVER sees LF_JOBS, pnpm, or CLI commands on /today, /start/first-edition, or POST /runs flash.
    const reader = await signedIn(t, `Today jobs off reader ${jobsOff}`, { enrich: enrichFor(models.url), jobsEnabled: false, jobsOff });
    await reader.browser.post('/sources/hn/subscribe', {}, reader.csrf);
    const readerBody = await reader.browser.get('/today');
    const readerWords = parse(readerBody).words;
    assert.match(readerWords, /Editions can’t be made right now\. Ask whoever runs this instance\./);
    assert.doesNotMatch(readerWords, /LF_JOBS|pnpm core|pnpm lf/);
    assert.match(readerBody, /<button class="btn btn--primary btn--big" disabled>Make your first edition<\/button>/);
    const firstEd = await reader.browser.get('/start/first-edition');
    assert.match(firstEd, /<button class="btn btn--primary btn--big" type="submit" disabled>Make your first edition<\/button>/);
    assert.doesNotMatch(parse(firstEd).words, /LF_JOBS|pnpm core|pnpm lf/);
    await reader.browser.post('/runs', { day: '2026-03-04' }, reader.csrf);
    const readerFlash = parse(await reader.browser.get('/today')).words;
    assert.match(readerFlash, /Editions can’t be made right now\. Ask whoever runs this instance\./);
    assert.doesNotMatch(readerFlash, /LF_JOBS|pnpm core|pnpm lf/);
  }
});

test('editorial date/time helper, phone teaser shortening, and onboarding-components accessibility markup (B3, S1, M14, M15, N10)', () => {
  // B3: one date and time style across UTC, +09:00, and -08:00 (no commas, 24-hour clock).
  const stamp = new Date('2026-12-18T22:45:00.000Z');
  assert.equal(formatDayLong('2026-12-18'), 'Friday 18 December 2026');
  assert.equal(formatDayWeekdayDate('2026-12-18'), 'Friday 18 December');
  assert.equal(parse(formatEditorialTime(stamp, 'UTC').value).words, 'Friday 18 December at 22:45');
  assert.equal(parse(formatEditorialTime(stamp, 'Asia/Tokyo').value).words, 'Saturday 19 December at 07:45');
  assert.equal(parse(formatEditorialTime(stamp, 'America/Los_Angeles').value).words, 'Friday 18 December at 14:45');
  assert.equal(parse(formatClock(stamp, 'Asia/Tokyo').value).words, '07:45');

  // S1, P1, Review 3 B1 & N1/N2: shortTeaser table test + prefix invariant + grapheme safety + punctuation strip.
  const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
  const teaserCases: Array<[string, string, (out: string) => void]> = [
    [
      'multi-sentence keeps complete first sentence',
      'North Sound electric ferries lead today after cutting winter fuel bills 61% in the first sea trial. Municipal broadband cooperatives also posted record uptime across twelve rural counties.',
      out => assert.equal(out, 'North Sound electric ferries lead today after cutting winter fuel bills 61% in the first sea trial.'),
    ],
    [
      'prefers natural clause break over dangling clause',
      'North Sound electric ferries lead today after cutting winter fuel bills 61%, with people you follow on Bluesky praising the pier-side battery buffers and people you follow on Mastodon noting shipyard refit costs.',
      out => assert.equal(out, 'North Sound electric ferries lead today after cutting winter fuel bills 61%…'),
    ],
    [
      'U.S. initialism does not mangle sentence start',
      'U.S. officials said the new rail feeds would be open to the public next month, which surprised regional transit operators across three states.',
      out => {
        assert.ok(out.startsWith('U.S. officials said'), out);
        assert.notEqual(out, 'S.');
      },
    ],
    [
      'Dr. abbreviation does not truncate after title',
      'Dr. Smith said the committee would vote on the proposal on Tuesday afternoon, after reviewing the revised municipal fibre budget.',
      out => {
        assert.ok(out.startsWith('Dr. Smith said'), out);
        assert.notEqual(out, 'Dr.');
      },
    ],
    [
      'decimal number $1.2 does not drop prefix',
      'The cooperative raised $1.2 million for rural broadband this week, and twelve counties will see record uptime as the new fibre routes come online.',
      out => assert.ok(out.startsWith('The cooperative raised $1.2 million'), out),
    ],
    [
      'Inc. abbreviation does not end sentence early',
      'The ferry company, Northern Marine Inc. said that fuel bills fell sharply this winter after installing pier-side battery buffers at two terminals.',
      out => {
        assert.ok(out.startsWith('The ferry company, Northern Marine Inc. said'), out);
        assert.ok(out.length > 50, out);
      },
    ],
    [
      'strips stray & and punctuation before ellipsis',
      'Municipal utilities approved regional grid upgrades, transformer replacements, station battery installations & storage upgrades for next winter.',
      out => assert.doesNotMatch(out, /[&/(\[{,;:\-–—]…$/),
    ],
    [
      'no-space emoji/ZWJ text never splits surrogate pairs',
      '👨‍👩‍👧‍👦'.repeat(140),
      out => {
        assert.ok(out.endsWith('…'));
        assert.equal(out.includes('\uFFFD'), false, 'no replacement char');
        // No lone UTF-16 surrogates anywhere in the cut string.
        assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out), false, 'no lone surrogate');
      },
    ],
  ];
  for (const [label, input, check] of teaserCases) {
    const out = shortTeaser(input)!;
    const prefix = out.endsWith('…') ? out.slice(0, -1) : out;
    assert.ok(normalize(input).startsWith(prefix), `prefix invariant failed for "${label}": got ${JSON.stringify(out)}`);
    assert.ok([...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(prefix)].length <= 122, `length cap for "${label}"`);
    check(out);
  }

  // M14, M15, N10: onboarding-components accessibility & API contracts for #14 and #20.
  const steps = firstRunSteps({ isAdmin: true, canSchedule: true, modelsReady: true, hasSources: false });
  assert.equal(stepIndex(steps, 'sources'), 2);
  assert.equal(stepIndex(steps, 'missing'), 0);

  const progressDom = new JSDOM(flowProgress(steps, 2).value);
  try {
    const doc = progressDom.window.document;
    const nav = doc.querySelector('nav.flow-progress[aria-label="Setup progress"]');
    assert.ok(nav, 'stepper sits in labelled nav');
    const items = [...doc.querySelectorAll('ol.flow-steps > li')];
    assert.equal(items.length, 5);
    // Current step: exact aria-current="step" on index 2 and nowhere else.
    assert.deepEqual(items.map(li => li.getAttribute('aria-current')), [null, null, 'step', null, null]);
    // Completed steps (0 and 1): is-done class, ✓, and visually hidden "Done: ".
    assert.equal(items[0]!.classList.contains('is-done'), true);
    assert.equal(items[1]!.classList.contains('is-done'), true);
    assert.equal(items[2]!.classList.contains('is-done'), false);
    assert.match(items[1]!.innerHTML, /<span class="sr">Done: <\/span>/);
    assert.match(items[1]!.textContent!, /✓/);
    // Optional step (Schedule at index 3): renders Optional label.
    assert.match(items[3]!.querySelector('.flow-steps__opt')?.textContent ?? '', /optional/i);
  } finally {
    progressDom.window.close();
  }

  // flowHeader + flowActions + flowComplete options.
  const headerHtml = flowHeader({ stepNumber: 3, totalSteps: 5, steps, currentIndex: 2, lede: 'Pick sources.' }).value;
  assert.match(headerHtml, /Step 3 of 5/);
  assert.match(headerHtml, /Pick sources\./);

  const disabledLinkHtml = flowActions({ primaryLabel: 'Continue', primaryHref: '/next', primaryDisabled: true, backHref: '/back', skipHref: '/skip' }).value;
  assert.doesNotMatch(disabledLinkHtml, /<a[^>]*href="\/next"/, 'disabled link primary renders span, not clickable anchor');
  assert.match(disabledLinkHtml, /aria-disabled="true"/);
  assert.match(disabledLinkHtml, /href="\/back"/);
  assert.match(disabledLinkHtml, /href="\/skip"/);

  const completeHtml = flowComplete({ id: 'custom-complete', heading: 'All set', body: 'Ready.' }).value;
  assert.match(completeHtml, /id="custom-complete"/);
  assert.match(completeHtml, /aria-labelledby="custom-complete"/);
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
