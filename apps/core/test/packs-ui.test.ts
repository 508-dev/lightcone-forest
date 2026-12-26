import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, assertCsrf } from './run-fixtures.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { packById } from '../src/packs/schema.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

test('starter packs appear on Sources, add and remove without JavaScript, and Today points to them when empty', async () => {
  const a = await signedIn(t, 'Packs UI', { jobsEnabled: false });
  const pack = packById('tech-news')!;
  let today = await a.browser.get('/today');
  assert.match(today, /id="starter-packs-empty"/);
  assert.match(today, /href="\/sources#starter-packs"/);
  assert.match(today, /Choose a starter pack/);

  let sources = await a.browser.get('/sources');
  assert.match(sources, /<section class="source-packs" id="starter-packs"[^>]*><h2[^>]*>Starter packs<\/h2>/);
  assert.ok(sources.indexOf('id="starter-packs"') < sources.indexOf('id="add-feed"'), 'with no feeds, starter packs come before Add a feed');
  for (const name of ['Tech news', 'Science', 'Open source', 'AI policy', 'Climate']) {
    assert.match(sources, new RegExp(`<h3>${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</h3>`));
  }
  assert.match(sources, new RegExp(`${pack.feeds.length} feeds · Not added`));
  assert.match(sources, /action="\/sources\/packs\/tech-news\/add"/);
  assert.match(sources, /<button aria-label="Add Tech news">Add<\/button>/);
  assert.doesNotMatch(sources, /action="\/sources\/packs\/tech-news\/remove"/);
  assert.ok(sources.includes('type="hidden" name="csrf"'));

  await assertCsrf(a.browser, a.csrf, ['/sources/packs/tech-news/add', '/sources/packs/tech-news/remove']);

  const added = await a.browser.post('/sources/packs/tech-news/add', {}, a.csrf);
  assert.equal(added.status, 303);
  assert.equal(added.headers.get('location'), '/sources#starter-packs');
  sources = await a.browser.get('/sources');
  assert.match(sources, new RegExp(`Added ${pack.feeds.length} feeds to Tech news\\.`));
  assert.match(sources, /action="\/sources\/packs\/tech-news\/remove"/);
  assert.match(sources, /<button aria-label="Remove Tech news">Remove<\/button>/);
  assert.doesNotMatch(sources, /action="\/sources\/packs\/tech-news\/add"/);
  assert.match(sources, new RegExp(`${pack.feeds.length} feeds · Added`));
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
  assert.match(sources, new RegExp(`${pack.feeds.length} feeds · Not added`));
  assert.equal(await active(), 0);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from subscription
    where workspace_id=${a.workspaceId} and ended_at is not null`.execute(t.systemDb)).rows[0]!.n, pack.feeds.length);
  today = await a.browser.get('/today');
  assert.match(today, /id="starter-packs-empty"/);
  assert.match(today, /href="\/sources#starter-packs"/);
});

test('status reflects feeds followed before adding, and removal says the reader-followed feed was kept', async () => {
  const a = await signedIn(t, 'Packs status', { jobsEnabled: false });
  const pack = packById('science')!;
  const preFeed = pack.feeds[0]!;
  await addFeed(t.systemDb, a.workspaceId, preFeed.url, { folder: 'My reading', title: 'My copy' });
  let sources = await a.browser.get('/sources');
  assert.match(sources, new RegExp(`${pack.feeds.length} feeds · Partly added \\(1 of ${pack.feeds.length} feeds\\)`));
  assert.match(sources, /action="\/sources\/packs\/science\/add"/);
  assert.doesNotMatch(sources, /action="\/sources\/packs\/science\/remove"/);

  await a.browser.post('/sources/packs/science/add', {}, a.csrf);
  sources = await a.browser.get('/sources');
  assert.match(sources, new RegExp(`${pack.feeds.length} feeds · Added`));
  assert.match(sources, /action="\/sources\/packs\/science\/remove"/);
  const added = await a.browser.post('/sources/packs/science/remove', {}, a.csrf);
  assert.equal(added.status, 303);
  sources = await a.browser.get('/sources');
  assert.match(sources, new RegExp(`Removed ${pack.feeds.length - 1} feeds from Science\\. Kept 1 feed you already follow\\.`));
  assert.match(sources, new RegExp(`${pack.feeds.length} feeds · Partly added \\(1 of ${pack.feeds.length} feeds\\)`));
  const row = (await sql<{ folder: string | null; ended_at: Date | null; pack_id: string | null }>`
    select sub.folder, sub.ended_at, sub.pack_id from subscription sub join source s on s.id=sub.source_id
    where sub.workspace_id=${a.workspaceId} and s.config->>'url'=${preFeed.url}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.folder, 'My reading');
  assert.equal(row.ended_at, null);
  assert.equal(row.pack_id, null);
});

test('hand-unsubscribing through Sources clears provenance so Resubscribe stays after pack removal', async () => {
  const a = await signedIn(t, 'Packs unsubscribe', { jobsEnabled: false });
  const pack = packById('cybersecurity')!;
  await a.browser.post('/sources/packs/cybersecurity/add', {}, a.csrf);
  const sub = (await sql<{ id: string }>`select sub.id from subscription sub join source s on s.id=sub.source_id
    where sub.workspace_id=${a.workspaceId} and s.config->>'url'=${pack.feeds[0]!.url}`.execute(t.systemDb)).rows[0]!;
  await a.browser.post(`/sources/${sub.id}/unsubscribe`, {}, a.csrf);
  let row = (await sql<{ ended_at: Date | null; pack_id: string | null }>`
    select ended_at, pack_id from subscription where id=${sub.id}`.execute(t.systemDb)).rows[0]!;
  assert.ok(row.ended_at);
  assert.equal(row.pack_id, null);
  await a.browser.post(`/sources/${sub.id}/resubscribe`, {}, a.csrf);
  row = (await sql<{ ended_at: Date | null; pack_id: string | null }>`
    select ended_at, pack_id from subscription where id=${sub.id}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.ended_at, null);
  assert.equal(row.pack_id, null);
  const removed = await a.browser.post('/sources/packs/cybersecurity/remove', {}, a.csrf);
  assert.equal(removed.status, 303);
  row = (await sql<{ ended_at: Date | null; pack_id: string | null }>`
    select ended_at, pack_id from subscription where id=${sub.id}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.ended_at, null);
  const sources = await a.browser.get('/sources');
  assert.match(sources, new RegExp(`Removed ${pack.feeds.length - 1} feeds from Cybersecurity\\. Kept 1 feed you already follow\\.`));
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
