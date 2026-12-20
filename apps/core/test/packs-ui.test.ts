import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, assertCsrf } from './run-fixtures.ts';
import { packById } from '../src/packs/schema.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

test('starter packs appear on Sources, add and remove without JavaScript, and Today points to them when empty', async () => {
  const a = await signedIn(t, 'Packs UI', { jobsEnabled: false });
  let today = await a.browser.get('/today');
  assert.match(today, /id="starter-packs-empty"/);
  assert.match(today, /href="\/sources#starter-packs"/);
  assert.match(today, /Choose a starter pack/);

  let sources = await a.browser.get('/sources');
  assert.match(sources, /<section id="starter-packs"><h2>Starter packs<\/h2>/);
  for (const name of ['Tech news', 'Science', 'Open source', 'AI policy', 'Climate']) {
    assert.match(sources, new RegExp(`<h3>${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</h3>`));
  }
  assert.match(sources, /10 feeds · Not added/);
  assert.match(sources, /action="\/sources\/packs\/tech-news\/add"/);
  assert.match(sources, /<button aria-label="Add Tech news">Add<\/button>/);
  assert.doesNotMatch(sources, /action="\/sources\/packs\/tech-news\/remove"/);
  assert.ok(sources.includes('type="hidden" name="csrf"'));

  await assertCsrf(a.browser, a.csrf, ['/sources/packs/tech-news/add', '/sources/packs/tech-news/remove']);

  const pack = packById('tech-news')!;
  const added = await a.browser.post('/sources/packs/tech-news/add', {}, a.csrf);
  assert.equal(added.status, 303);
  assert.equal(added.headers.get('location'), '/sources#starter-packs');
  sources = await a.browser.get('/sources');
  assert.match(sources, new RegExp(`Added ${pack.feeds.length} feeds to Tech news\\.`));
  assert.match(sources, /action="\/sources\/packs\/tech-news\/remove"/);
  assert.match(sources, /<button aria-label="Remove Tech news">Remove<\/button>/);
  assert.doesNotMatch(sources, /action="\/sources\/packs\/tech-news\/add"/);
  assert.match(sources, /10 feeds · Added/);
  const active = async () => (await sql<{ n: number }>`select count(*)::int as n from subscription
    where workspace_id=${a.workspaceId} and ended_at is null and pack_id='tech-news'`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(await active(), pack.feeds.length);
  today = await a.browser.get('/today');
  assert.doesNotMatch(today, /id="starter-packs-empty"/);
  assert.doesNotMatch(today, /\/sources#starter-packs/);

  const removed = await a.browser.post('/sources/packs/tech-news/remove', {}, a.csrf);
  assert.equal(removed.status, 303);
  sources = await a.browser.get('/sources');
  assert.match(sources, new RegExp(`Removed ${pack.feeds.length} feeds from Tech news\\.`));
  assert.match(sources, /action="\/sources\/packs\/tech-news\/add"/);
  assert.doesNotMatch(sources, /action="\/sources\/packs\/tech-news\/remove"/);
  assert.match(sources, /10 feeds · Not added/);
  assert.equal(await active(), 0);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from subscription
    where workspace_id=${a.workspaceId} and ended_at is not null`.execute(t.systemDb)).rows[0]!.n, pack.feeds.length);
  today = await a.browser.get('/today');
  assert.match(today, /id="starter-packs-empty"/);
  assert.match(today, /href="\/sources#starter-packs"/);
});

test('with packs off, the Sources section and Today pointer are gone and the routes refuse', async () => {
  const b = await signedIn(t, 'Packs off', { jobsEnabled: false });
  await sql`insert into instance_setting(key,value) values ('feature.packs','false'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  try {
    const sources = await b.browser.get('/sources');
    assert.equal(sources.includes('id="starter-packs"'), false);
    assert.equal(sources.includes('Tech news'), false);
    const today = await b.browser.get('/today');
    assert.equal(today.includes('starter-packs-empty'), false);
    assert.equal(today.includes('/sources#starter-packs'), false);
    assert.equal((await b.browser.post('/sources/packs/tech-news/add', {}, b.csrf)).status, 404);
    assert.equal((await b.browser.post('/sources/packs/tech-news/remove', {}, b.csrf)).status, 404);
    const rows = (await sql<{ n: number }>`select count(*)::int as n from subscription
      where workspace_id=${b.workspaceId}`.execute(t.systemDb)).rows[0]!.n;
    assert.equal(rows, 0);
  } finally {
    await sql`delete from instance_setting where key='feature.packs'`.execute(t.systemDb);
  }
});
