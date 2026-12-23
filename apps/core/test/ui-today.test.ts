import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { CSP } from '../src/server/ui/protection.ts';
import { signedIn, fakeModels, deadUrl, enrichFor, assertCsrf } from './run-fixtures.ts';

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
function text(body: string) { const dom = new JSDOM(body); try { return dom.window.document.body.textContent!.replace(/\s+/g, ' '); } finally { dom.window.close(); } }

test('sign-in lands on Today; the checklist reflects real state with endpoints down and no secrets key', async () => {
  delete process.env.LF_SECRETS_KEY;
  const down = await deadUrl();
  const a = await signedIn(t, 'Today checklist', {enrich: enrichFor(down), jobsEnabled: true});
  assert.equal((await a.browser.request('/')).headers.get('location'), '/today');
  const response = await a.browser.request('/today');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-security-policy'), CSP);
  const body = await response.text(), words = text(body);
  assert.doesNotMatch(body, /<script(?! type="module" src="\/static\/app.js")|style=/i);
  assert.match(words, /Make yesterday's edition/);
  assert.match(body, /<input id="day" name="day" type="date" value="\d{4}-\d{2}-\d{2}" required aria-describedby="day-hint">/);
  assert.doesNotMatch(body, anyRefresh, 'no run, no refresh');
  assert.match(words, /Language model test-chat at .* not answering\./);
  assert.match(words, /Embedding model test-embedding at .* not answering\./);
  assert.match(words, /LF_SECRETS_KEY is not set, so newsletters, Bluesky and Mastodon are off\. Run pnpm lf secrets generate-key/);
  assert.match(words, /Hacker News: Subscribe on Sources & feeds/);
  assert.match(words, /Make yesterday's edition: Not built yet/);
  assert.match(words, /A feed reader: Create a feed link/);
  assert.match(words, /Database: up to date/);
  assert.match(words, /Nothing runs on its own unless the instance admin turns on this workspace's schedule/);
  assert.match(words, /Schedule off\./);
  assert.match(words, /Posts are never listed in the edition on their own; they become signals\./);
  assert.match(words, /Social signals matches the day's posts to stories.*If it fails, the edition is built without them\./);
  for (const href of ['/settings/models', '/sources#hacker-news', '/sources#newsletters', '/sources#social', '/devices', '#make', '/feed-reader'])
    assert.match(body, new RegExp(`href="${href}"`));
  for (const step of ['hn', 'feeds', 'social', 'newsletters', 'enrich', 'signals', 'build'])
    assert.match(body, new RegExp(`<button class="btn btn--sm" name="step" value="${step}"`));
  assert.doesNotMatch(body, new RegExp(down.replace(/[/.]/g, '\\$&') + '.*user'), 'URL shown without credentials');

  // Subscribing to HN from Sources flips its item, and the secrets key flips Secrets.
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  const subscribe = await a.browser.post('/sources/hn/subscribe', {}, a.csrf);
  assert.equal(subscribe.status, 303);
  await a.browser.post('/sources/hn/subscribe', {}, a.csrf); // idempotent
  const after = text(await a.browser.get('/today'));
  assert.match(after, /Hacker News: Subscribed/);
  assert.match(after, /LF_SECRETS_KEY is set/);
  assert.equal((await sql`select 1 from subscription sub join source s on s.id=sub.source_id where s.key='hn:front' and sub.workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length, 1);
});

test('readers see model health without the configured endpoints or model names', async () => {
  const a = await signedIn(t, 'Today models', {enrich: enrichFor(models.url), jobsEnabled: true});
  const words = text(await a.browser.get('/today'));
  assert.match(words, /Language model: answering\./);
  assert.match(words, /Embedding model: answering\./);
  assert.ok(!words.includes(models.url));
  assert.ok(!words.includes('test-chat'));
  assert.ok(!words.includes('test-embedding'));
});

test('a run: the refresh tag only while active, a second press shows it, Stop, and workspace isolation', async () => {
  const a = await signedIn(t, 'Today runs', {enrich: enrichFor(models.url), jobsEnabled: true});
  const b = await signedIn(t, 'Today other', {enrich: enrichFor(models.url), jobsEnabled: true});
  // No job runner is started in this test, so the run stays queued.
  const first = await a.browser.post('/runs', {day: '2026-03-04'}, a.csrf);
  assert.equal(first.status, 303);
  const [run] = await runs(a.workspaceId);
  assert.equal(first.headers.get('location'), `/today?run=${run!.id}`);
  assert.deepEqual(run!.requested_steps, ['hn', 'feeds', 'social', 'newsletters', 'enrich', 'signals', 'build']);
  let body = await a.browser.get(first.headers.get('location')!);
  assert.match(body, refreshTag);
  assert.match(text(body), /This run: 2026-03-04 Waiting\. Waiting to start\./);
  assert.match(body, new RegExp(`action="/runs/${run!.id}/stop"`));
  assert.match(text(body), /Fetch Hacker News: Waiting/);

  const second = await a.browser.post('/runs', {day: '2026-03-05', step: 'build'}, a.csrf);
  assert.equal(second.headers.get('location'), `/today?run=${run!.id}`);
  assert.equal((await runs(a.workspaceId)).length, 1);
  assert.match(text(await a.browser.get('/today')), /A run is already in progress/);

  // B can neither see nor stop A's run.
  assert.equal((await b.browser.request(`/today?run=${run!.id}`)).status, 404);
  assert.doesNotMatch(await b.browser.get('/today'), /2026-03-04/);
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
  assert.match(text(body), /Last run: 2026-03-04 Stopped\./);

  // One step for a chosen day.
  const single = await a.browser.post('/runs', {day: '2026-03-06', step: 'enrich', refreshHn: '1'}, a.csrf);
  const latest = (await runs(a.workspaceId)).at(-1)!;
  assert.equal(single.headers.get('location'), `/today?run=${latest.id}`);
  assert.deepEqual(latest.requested_steps, ['enrich']);
  // Bad input starts nothing.
  for (const values of [{day: '2026-02-30'}, {day: 'yesterday'}, {day: '2026-03-07', step: 'rm'}] as Record<string, string>[]) {
    await sql`update pipeline_run set status='done' where workspace_id=${a.workspaceId}`.execute(t.systemDb);
    const refused = await a.browser.post('/runs', values, a.csrf);
    assert.equal(refused.headers.get('location'), '/today');
  }
  assert.equal((await runs(a.workspaceId)).length, 2);
  await assertCsrf(a.browser, a.csrf, ['/runs', `/runs/${latest.id}/stop`, '/sources/hn/subscribe'], {day: '2026-03-08'});
  assert.equal((await runs(a.workspaceId)).length, 2);
  // Signed out: nothing starts.
  a.browser.cookies.clear();
  assert.equal((await a.browser.post('/runs', {day: '2026-03-08'}, a.csrf)).status, 403);
  assert.equal((await runs(a.workspaceId)).length, 2);
});

test('the run progress fragment polls while active, then shows the result and the edition; others get 404', async () => {
  const a = await signedIn(t, 'Today progress', {enrich: enrichFor(models.url), jobsEnabled: true});
  const b = await signedIn(t, 'Today progress other', {enrich: enrichFor(models.url), jobsEnabled: true});
  await a.browser.post('/runs', {day: '2026-03-10'}, a.csrf);
  const [run] = await runs(a.workspaceId);
  const progress = `/runs/${run!.id}/progress`;
  const fragment = (body: string) => { const dom = new JSDOM(body); try {
    const node = dom.window.document.querySelector('#run-progress');
    return node && {poll: node.getAttribute('data-poll'), text: node.textContent!.replace(/\s+/g, ' '),
      links: [...node.querySelectorAll('a')].map(x => [x.getAttribute('href'), x.textContent]),
      stop: !!node.querySelector(`form[action="/runs/${run!.id}/stop"][data-swap="#main"]`)};
  } finally { dom.window.close(); } };

  // Today and the progress URL render the same fragment, which names its own poll URL while active.
  const today = fragment(await a.browser.get(`/today?run=${run!.id}`))!;
  assert.equal(today.poll, progress);
  assert.ok(today.stop, 'Stop works in place');
  assert.match(today.text, /This page updates until the run ends/);
  const response = await a.browser.request(progress);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-security-policy'), CSP);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.doesNotMatch(body, anyRefresh, 'the fragment page never refreshes itself');
  const active = fragment(body)!;
  assert.equal(active.poll, progress);
  assert.match(active.text, /This run: 2026-03-10 Waiting\./);
  assert.match(active.text, /Fetch Hacker News: Waiting/);
  assert.equal((await b.browser.request(progress)).status, 404);
  assert.equal((await b.browser.request('/runs/not-a-uuid/progress')).status, 404);

  // The run ends: no poll URL, the result, and a link to the day's edition.
  const edition = (await sql<{id: string}>`insert into edition(workspace_id,kind,period,title,html,trace)
    values(${a.workspaceId},'daily','2026-03-10','Your daily edition','<p>x</p>','{}') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`update pipeline_step set status='done',message='Finished.' where run_id=${run!.id}`.execute(t.systemDb);
  await sql`update pipeline_run set status='done',started_at=now(),finished_at=now() where id=${run!.id}`.execute(t.systemDb);
  const done = fragment(await a.browser.get(progress))!;
  assert.equal(done.poll, null);
  assert.equal(done.stop, false);
  assert.match(done.text, /Last run: 2026-03-10 Done\. Started .* Finished /);
  assert.deepEqual(done.links.find(([href]) => href === `/editions/${edition}`), [`/editions/${edition}`, 'Read the edition: Your daily edition']);
  // Signed out: the fragment is not served.
  a.browser.cookies.clear();
  assert.notEqual((await a.browser.request(progress)).status, 200);
});

test('when the runner did not start, Today says why, disables every run button, and POSTs refuse with a flash', async () => {
  for (const [jobsOff, reason] of [['LF_JOBS', /Jobs are off: LF_JOBS=off\. Remove it and restart pnpm core/],
    ['migrations', /Run pnpm lf migrate first, then restart pnpm core/]] as const) {
    const a = await signedIn(t, `Today jobs off ${jobsOff}`, {enrich: enrichFor(models.url), jobsEnabled: false, jobsOff});
    const body = await a.browser.get('/today');
    assert.match(body, /<button class="btn btn--primary" disabled>Make yesterday's edition<\/button>/);
    for (const step of ['hn', 'feeds', 'social', 'newsletters', 'enrich', 'signals', 'build'])
      assert.match(body, new RegExp(`<button class="btn btn--sm" name="step" value="${step}" disabled>`));
    assert.match(text(body), reason);
    for (const values of [{day: '2026-03-04'}, {day: '2026-03-04', step: 'hn'}] as Record<string, string>[]) {
      const refused = await a.browser.post('/runs', values, a.csrf);
      assert.equal(refused.status, 303);
      assert.equal(refused.headers.get('location'), '/today');
      const flash = text(await a.browser.get('/today'));
      assert.match(flash, /Could not start\./);
      assert.match(flash, reason);
    }
    assert.equal((await runs(a.workspaceId)).length, 0, 'nothing queued, so nothing blocks later runs');
  }
});

test('pending migrations: Today shows the one command and nothing else runs', async () => {
  // Scratch database only: pretend the newest migration has not been applied.
  const owner = createPool(t.config, t.config.owner), ownerDb = createKysely(owner);
  const latest = (await sql<{name: string; timestamp: string}>`select name,timestamp from kysely_migration order by name desc limit 1`.execute(ownerDb)).rows[0]!;
  await sql`delete from kysely_migration where name=${latest.name}`.execute(ownerDb);
  let a;
  try {
    a = await signedIn(t, 'Today migrations', {enrich: enrichFor(models.url), jobsEnabled: true});
    const today = await a.browser.request('/today');
    assert.equal(today.status, 503);
    const words = text(await today.text());
    assert.match(words, /pnpm lf migrate/);
    assert.match(words, /Nothing else runs until the update is done/);
    assert.doesNotMatch(words, /Make yesterday's edition/);
    assert.equal((await a.browser.request('/sources')).status, 503);
    assert.equal((await a.browser.post('/runs', {day: '2026-03-04'}, a.csrf)).status, 503);
    assert.equal((await runs(a.workspaceId)).length, 0);
  } finally {
    await sql`insert into kysely_migration(name,timestamp) values(${latest.name},${latest.timestamp})`.execute(ownerDb);
    await owner.end();
  }
  // Once migrated, the same running core carries on without a restart.
  assert.equal((await a.browser.request('/today')).status, 200);
});
