import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { addFeed, unsubscribeFeed, resubscribeFeed } from '../src/feeds/admin.ts';
import { isPersonalFeed } from '../src/feeds/detect.ts';
import { canonicalUrl } from '../src/feeds/canonical.ts';
import { createPlan, assignPlan } from '../src/quotas.ts';
import { PACKS, packById, parsePacksFile, type Pack } from '../src/packs/schema.ts';
import { addPack, removePack, packAddMessage, packRemoveMessage, packSummaries, PackNotFoundError } from '../src/packs/actions.ts';
import { checkPacks, formatPackCheck } from '../src/packs/check.ts';
import type { SsrfDeps } from '../src/enrich/ssrf.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

async function workspace(name: string) {
  return createWorkspaceUser(t.systemDb, name, 'reader');
}

interface PackRow {
  id: string; source_id: string; folder: string | null; folder_order: number;
  ended_at: Date | null; pack_id: string | null; url: string; title: string | null;
}
async function packRows(workspaceId: string): Promise<PackRow[]> {
  return (await sql<PackRow>`
    select sub.id, sub.source_id, sub.folder, sub.folder_order, sub.ended_at, sub.pack_id,
      s.config->>'url' as url, s.config->>'title' as title
    from subscription sub join source s on s.id = sub.source_id
    where sub.workspace_id = ${workspaceId} and s.kind = 'rss' and s.platform = 'rss'
    order by sub.created_at, sub.id
  `.execute(t.systemDb)).rows;
}

async function quotas(on: boolean) {
  if (on) {
    await sql`insert into instance_setting(key,value) values ('feature.quotas','true'::jsonb)
      on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  } else {
    await sql`delete from instance_setting where key='feature.quotas'`.execute(t.systemDb);
  }
}

test('the pack file validates and every feed is https, non-personal and in at most one pack', () => {
  const raw = JSON.parse(readFileSync(new URL('../src/packs/packs.json', import.meta.url), 'utf8'));
  const file = parsePacksFile(raw);
  assert.ok(file.packs.length >= 5);
  const names = file.packs.map(pack => pack.name);
  for (const required of ['Tech news', 'Science', 'Open source', 'AI policy', 'Climate']) {
    assert.ok(names.includes(required), `missing required pack ${required}`);
  }
  const allUrls = new Map<string, string>();
  for (const pack of file.packs) {
    assert.equal(pack.language, 'en');
    assert.match(pack.id, /^[a-z0-9][a-z0-9-]*$/);
    assert.ok(pack.feeds.length >= 6 && pack.feeds.length <= 12, `${pack.id} has ${pack.feeds.length} feeds`);
    assert.ok(pack.description.trim().endsWith('.'), `${pack.id} description is one sentence`);
    const urls = new Set<string>();
    for (const feed of pack.feeds) {
      const url = new URL(feed.url);
      assert.equal(url.protocol, 'https:', feed.url);
      assert.equal(isPersonalFeed(feed.url), false, feed.url);
      const canonical = canonicalUrl(feed.url) ?? feed.url;
      assert.ok(!urls.has(canonical), `repeated URL ${feed.url} in ${pack.id}`);
      urls.add(canonical);
      assert.equal(allUrls.get(canonical), undefined, `${feed.url} must be in at most one pack`);
      allUrls.set(canonical, pack.id);
      assert.ok(feed.title.trim().length > 0);
      assert.ok(feed.folder.trim().length > 0);
    }
  }
  assert.throws(() => parsePacksFile({ packs: [] }));
  const duplicate = structuredClone(raw);
  duplicate.packs[0].feeds[1].url = duplicate.packs[0].feeds[0].url;
  assert.throws(() => parsePacksFile(duplicate), /repeated/);
  const crossPack = structuredClone(raw);
  crossPack.packs[1].feeds[0].url = crossPack.packs[0].feeds[0].url;
  assert.throws(() => parsePacksFile(crossPack), /at most one pack/);
  const crossPackVariant = structuredClone(raw);
  crossPackVariant.packs[1].feeds[0].url = `${crossPackVariant.packs[0].feeds[0].url}?utm_source=fixture`;
  assert.throws(() => parsePacksFile(crossPackVariant), /at most one pack/);
  const http = structuredClone(raw);
  http.packs[0].feeds[0].url = 'http://example.test/feed';
  assert.throws(() => parsePacksFile(http));
  const personal = structuredClone(raw);
  personal.packs[0].feeds[0].url = 'https://example.test/feed?token=not-public';
  assert.throws(() => parsePacksFile(personal));
});

test('adding a pack subscribes every feed in its folders and reuses existing shared sources by canonical URL', async () => {
  const pack = packById('climate')!;
  const first = await workspace('Pack add');
  const result = await addPack(t.systemDb, first.workspaceId, pack.id);
  assert.equal(result.added, pack.feeds.length);
  assert.equal(result.existing, 0);
  assert.deepEqual(result.skipped, []);
  assert.equal(packAddMessage(result.packName, result), `Added ${pack.feeds.length} feeds to Climate.`);
  const rows = await packRows(first.workspaceId);
  assert.equal(rows.length, pack.feeds.length);
  for (const feed of pack.feeds) {
    const row = rows.find(candidate => candidate.url === feed.url);
    assert.ok(row, `missing ${feed.url}`);
    assert.equal(row.folder, feed.folder);
    assert.equal(row.pack_id, pack.id);
    assert.equal(row.ended_at, null);
    assert.equal(row.title, feed.title);
  }
  const shared = (await sql<{ scope: string }>`select distinct s.scope from source s join subscription sub on sub.source_id=s.id
    where sub.workspace_id=${first.workspaceId}`.execute(t.systemDb)).rows;
  assert.deepEqual(shared, [{ scope: 'shared' }]);

  // Another workspace already follows a feed under a variant URL. Adding the pack reuses that source.
  const tech = packById('tech-news')!;
  const target = await workspace('Pack reuse');
  const feed = tech.feeds[0]!;
  const variant = `${feed.url}?utm_source=fixture`;
  const existingSourceId = await addFeed(t.systemDb, first.workspaceId, variant, { folder: 'Elsewhere' });
  const reused = await addPack(t.systemDb, target.workspaceId, tech.id);
  assert.equal(reused.added, tech.feeds.length);
  const targetRow = (await packRows(target.workspaceId)).find(row => row.url.includes('arstechnica.com'));
  assert.ok(targetRow);
  assert.equal(targetRow.source_id, existingSourceId);
  const arsSources = (await sql<{ n: number }>`select count(*)::int as n from source
    where kind='rss' and scope='shared' and config->>'url' like 'https://feeds.arstechnica.com/arstechnica/index%'`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(arsSources, 1);
});

test('a feed already followed keeps its folder, counts as added, and a second add changes nothing', async () => {
  const pack = packById('science')!;
  const following = pack.feeds.find(feed => feed.title === 'Quanta Magazine')!;
  const a = await workspace('Pack existing');
  const preSource = await addFeed(t.systemDb, a.workspaceId, following.url, { folder: 'My reading', folderOrder: 0, title: 'My Quanta' });
  const beforeAdd = (await packSummaries(t.systemDb, a.workspaceId)).find(pack => pack.id === 'science')!;
  assert.deepEqual([beforeAdd.feedCount, beforeAdd.presentCount, beforeAdd.added, beforeAdd.hasPackSubscriptions],
    [pack.feeds.length, 1, false, false]);
  const first = await addPack(t.systemDb, a.workspaceId, pack.id);
  assert.equal(first.added, pack.feeds.length - 1);
  assert.equal(first.existing, 1);
  assert.equal(packAddMessage('Science', first),
    `Added ${pack.feeds.length - 1} feeds to Science. 1 you already follow was left as it is.`);
  const pre = (await packRows(a.workspaceId)).find(row => row.source_id === preSource)!;
  assert.equal(pre.folder, 'My reading');
  assert.equal(pre.pack_id, null);
  const afterAdd = (await packSummaries(t.systemDb, a.workspaceId)).find(pack => pack.id === 'science')!;
  assert.deepEqual([afterAdd.presentCount, afterAdd.added, afterAdd.hasPackSubscriptions],
    [pack.feeds.length, true, true]);

  const before = await packRows(a.workspaceId);
  const second = await addPack(t.systemDb, a.workspaceId, pack.id);
  assert.equal(second.added, 0);
  assert.equal(second.existing, pack.feeds.length);
  assert.deepEqual(second.skipped, []);
  assert.equal(packAddMessage('Science', second),
    `Added 0 feeds to Science. ${pack.feeds.length} you already follow were left as they are.`);
  const after = await packRows(a.workspaceId);
  assert.deepEqual(after, before);
});

test('a pack feed already followed as a personal source is left personal and untouched', async () => {
  const pack = packById('ai-policy')!;
  const feed = pack.feeds[0]!;
  const a = await workspace('Pack personal');
  const personalSource = await addFeed(t.systemDb, a.workspaceId, feed.url, {
    folder: 'Private', folderOrder: 0, title: 'My private feed', personal: true,
  });
  const result = await addPack(t.systemDb, a.workspaceId, pack.id);
  assert.equal(result.added, pack.feeds.length - 1);
  assert.equal(result.existing, 1);
  const row = (await packRows(a.workspaceId)).find(row => row.source_id === personalSource)!;
  assert.equal(row.folder, 'Private');
  assert.equal(row.pack_id, null);
  assert.equal(row.ended_at, null);
  const source = (await sql<{ scope: string; owner_workspace_id: string | null }>`
    select scope, owner_workspace_id from source where id=${personalSource}`.execute(t.systemDb)).rows[0]!;
  assert.equal(source.scope, 'personal');
  assert.equal(source.owner_workspace_id, a.workspaceId);
  const shared = (await sql<{ n: number }>`select count(*)::int as n from source
    where kind='rss' and scope='shared' and config->>'url'=${feed.url}`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(shared, 0);
  const summary = (await packSummaries(t.systemDb, a.workspaceId)).find(pack => pack.id === 'ai-policy')!;
  assert.deepEqual([summary.presentCount, summary.added, summary.hasPackSubscriptions],
    [pack.feeds.length, true, true]);
});

test('removing a pack removes unchanged pack-added and retired feeds, keeping pre-followed, moved and hand-unsubscribed ones', async () => {
  const pack = packById('science')!;
  const [preFeed, movedFeed, unsubFeed] = pack.feeds;
  const a = await workspace('Pack remove');
  const preSource = await addFeed(t.systemDb, a.workspaceId, preFeed!.url, { folder: 'Mine', folderOrder: 0, title: preFeed!.title });
  const added = await addPack(t.systemDb, a.workspaceId, pack.id);
  assert.equal(added.added, pack.feeds.length - 1);
  // A subscription carrying the pack id for a feed since dropped from packs.json: still removed when unchanged.
  const retiredSource = await addFeed(t.systemDb, a.workspaceId, 'https://retired.example.test/feed', { folder: 'Science', title: 'Retired feed' });
  await sql`update subscription set pack_id=${pack.id} where workspace_id=${a.workspaceId} and source_id=${retiredSource}`.execute(t.systemDb);
  const beforeChanges = (await packSummaries(t.systemDb, a.workspaceId)).find(pack => pack.id === 'science')!;
  assert.deepEqual([beforeChanges.feedCount, beforeChanges.presentCount, beforeChanges.added],
    [pack.feeds.length, pack.feeds.length, true]);
  const rows = await packRows(a.workspaceId);
  const moved = rows.find(row => row.url === movedFeed!.url)!;
  const unsub = rows.find(row => row.url === unsubFeed!.url)!;
  const retired = rows.find(row => row.source_id === retiredSource)!;
  await sql`update subscription set folder='Elsewhere' where id=${moved.id}`.execute(t.systemDb);
  const unsubTime = new Date('2026-12-01T10:00:00Z');
  await sql`update subscription set ended_at=${unsubTime} where id=${unsub.id}`.execute(t.systemDb);

  const removal = await removePack(t.systemDb, a.workspaceId, pack.id);
  const removedCount = pack.feeds.length - 2; // current pack feeds kept: moved and hand-unsubscribed; retired still removed
  assert.equal(removal.removed, removedCount);
  assert.equal(removal.keptChanged, 2);
  assert.equal(removal.keptOwn, 1);
  assert.equal(packRemoveMessage('Science', removal),
    `Removed ${removedCount} feeds from Science. Kept 1 feed you already follow. Kept 2 feeds you changed since.`);
  const after = await packRows(a.workspaceId);
  const pre = after.find(row => row.source_id === preSource)!;
  assert.equal(pre.ended_at, null);
  assert.equal(pre.folder, 'Mine');
  assert.equal(pre.pack_id, null);
  const movedAfter = after.find(row => row.id === moved.id)!;
  assert.equal(movedAfter.ended_at, null);
  assert.equal(movedAfter.folder, 'Elsewhere');
  assert.equal(movedAfter.pack_id, null);
  const unsubAfter = after.find(row => row.id === unsub.id)!;
  assert.equal(unsubAfter.ended_at?.toISOString(), unsubTime.toISOString());
  assert.equal(unsubAfter.pack_id, null);
  const retiredAfter = after.find(row => row.id === retired.id)!;
  assert.ok(retiredAfter.ended_at, 'retired feed should be unsubscribed');
  assert.equal(retiredAfter.pack_id, null);
  for (const row of after.filter(row => ![pre.id, moved.id, unsub.id, retired.id].includes(row.id))) {
    assert.ok(row.ended_at, `${row.url} should be unsubscribed`);
    assert.equal(row.pack_id, null);
  }
  assert.equal(after.filter(row => row.ended_at === null).length, 2);
  // Removing again is a no-op; the pre-followed and previously moved feeds are now reader-owned.
  const again = await removePack(t.systemDb, a.workspaceId, pack.id);
  assert.equal(again.removed, 0);
  assert.equal(again.keptChanged, 0);
  assert.equal(again.keptOwn, 2);
});

test('hand-unsubscribing clears pack provenance so Resubscribe stays after removing the pack', async () => {
  const pack = packById('science')!;
  const a = await workspace('Pack resubscribe');
  await addPack(t.systemDb, a.workspaceId, pack.id);
  const rows = await packRows(a.workspaceId);
  const target = rows.find(row => row.url === pack.feeds[0]!.url)!;
  assert.equal(await unsubscribeFeed(t.systemDb, a.workspaceId, target.source_id), true);
  let row = (await packRows(a.workspaceId)).find(row => row.id === target.id)!;
  assert.ok(row.ended_at);
  assert.equal(row.pack_id, null);
  assert.equal(await resubscribeFeed(t.systemDb, a.workspaceId, target.id), true);
  row = (await packRows(a.workspaceId)).find(row => row.id === target.id)!;
  assert.equal(row.ended_at, null);
  assert.equal(row.pack_id, null);
  const removed = await removePack(t.systemDb, a.workspaceId, pack.id);
  assert.equal(removed.removed, pack.feeds.length - 1);
  assert.equal(removed.keptOwn, 1);
  row = (await packRows(a.workspaceId)).find(row => row.id === target.id)!;
  assert.equal(row.ended_at, null);
});

test('status ignores ended subscriptions carrying a pack id', async () => {
  const a = await workspace('Pack ended');
  const source = await addFeed(t.systemDb, a.workspaceId, 'https://ended-pack.example.test/feed', { folder: 'Science' });
  await sql`update subscription set pack_id='science', ended_at=now()
    where workspace_id=${a.workspaceId} and source_id=${source}`.execute(t.systemDb);
  const summary = (await packSummaries(t.systemDb, a.workspaceId)).find(pack => pack.id === 'science')!;
  assert.deepEqual([summary.presentCount, summary.added, summary.hasPackSubscriptions], [0, false, false]);
});

test('with quotas on, a pack adds what fits through new and reused shared sources from clean workspaces', async () => {
  await quotas(true);
  try {
    const pack = packById('open-source')!;
    const clean = await workspace('Pack quota clean');
    const cleanPlan = `pack-quota-clean-${process.pid}`;
    await createPlan(t.systemDb, cleanPlan, { active_feeds: 3, new_feeds_per_day: 99 });
    await assignPlan(t.systemDb, clean.workspaceId, cleanPlan);
    const result = await addPack(t.systemDb, clean.workspaceId, pack.id);
    assert.equal(result.added, 3);
    assert.equal(result.existing, 0);
    assert.deepEqual(result.skipped.map(feed => feed.title), pack.feeds.slice(3).map(feed => feed.title));
    assert.ok(result.skipped.every(feed => feed.limit === 'active_feeds'));
    assert.ok(result.skipped.every(feed => /limit of 3 active feeds/.test(feed.reason)));
    const message = packAddMessage(pack.name, result);
    assert.match(message, /^Added 3 feeds to Open source\. /);
    assert.ok(message.includes(`Skipped ${pack.feeds.length - 3} feeds over a plan limit:`));
    for (const feed of pack.feeds.slice(3)) assert.ok(message.includes(`${feed.title} (Active feeds)`));
    const cleanRows = await packRows(clean.workspaceId);
    assert.equal(cleanRows.length, 3);
    assert.ok(cleanRows.every(row => row.pack_id === pack.id));

    // Seed one shared source first, then a quota-limited workspace reuses it and still stops at the limit.
    const seed = await workspace('Pack quota seed');
    const seedSource = await addFeed(t.systemDb, seed.workspaceId, pack.feeds[0]!.url, { folder: 'Seed' });
    const reused = await workspace('Pack quota reused');
    const reusedPlan = `pack-quota-reused-${process.pid}`;
    await createPlan(t.systemDb, reusedPlan, { active_feeds: 3, new_feeds_per_day: 99 });
    await assignPlan(t.systemDb, reused.workspaceId, reusedPlan);
    const second = await addPack(t.systemDb, reused.workspaceId, pack.id);
    assert.equal(second.added, 3);
    assert.equal(second.existing, 0);
    assert.deepEqual(second.skipped.map(feed => feed.title), pack.feeds.slice(3).map(feed => feed.title));
    assert.ok(second.skipped.every(feed => feed.limit === 'active_feeds'));
    const reusedRows = await packRows(reused.workspaceId);
    assert.equal(reusedRows.length, 3);
    assert.ok(reusedRows.every(row => row.pack_id === pack.id));
    assert.equal(reusedRows.find(row => row.url === pack.feeds[0]!.url)!.source_id, seedSource);
  } finally {
    await quotas(false);
  }
});

test('unknown pack ids are refused', async () => {
  const a = await workspace('Pack unknown');
  await assert.rejects(addPack(t.systemDb, a.workspaceId, 'no-such-pack'), PackNotFoundError);
  await assert.rejects(removePack(t.systemDb, a.workspaceId, 'no-such-pack'), PackNotFoundError);
});

test('the feed check reports parse, shape, newest item, redirects and failures with a fake fetcher', async () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>First feed</title><link>https://one.example.test/</link>
    <item><guid>1</guid><title>First item</title><link>https://one.example.test/1</link>
    <description><![CDATA[A short summary.]]></description>
    <content:encoded><![CDATA[<p>The full article text.</p>]]></content:encoded>
    <pubDate>Sun, 20 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>`;
  const jsonFeed = JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'Second feed', home_page_url: 'https://two.example.test/',
    items: [{ id: '2', url: 'https://two.example.test/2', title: 'Second item', summary: 'A summary.', date_published: '2026-12-19T10:00:00Z' }] });
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Third feed</title>
    <link href="https://three.example.test/" rel="alternate"/>
    <entry><id>3</id><title>Old entry</title><link href="https://three.example.test/3"/>
    <updated>2020-01-01T00:00:00Z</updated><content type="html">Full older text.</content></entry></feed>`;
  const redirected = rss.replaceAll('First feed', 'Redirected feed');
  const calls: string[] = [];
  const deps: SsrfDeps = {
    resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchFn: async input => {
      calls.push(input);
      const url = new URL(input);
      if (url.hostname === 'one.example.test') return new Response(rss, { headers: { 'content-type': 'application/rss+xml' } });
      if (url.hostname === 'two.example.test') return new Response(jsonFeed, { headers: { 'content-type': 'text/html' } });
      if (url.hostname === 'three.example.test') return new Response(atom, { headers: { 'content-type': 'application/atom+xml' } });
      if (url.hostname === 'four.example.test') return new Response('no', { status: 500, headers: { 'content-type': 'text/plain' } });
      if (url.hostname === 'five.example.test') {
        return new Response(null, { status: 301, headers: { location: 'https://redirected.example.test/rss' } });
      }
      if (url.hostname === 'redirected.example.test') return new Response(redirected, { headers: { 'content-type': 'application/rss+xml' } });
      return new Response('missing', { status: 404 });
    },
  };
  const packs: Pack[] = [{
    id: 'check-pack', name: 'Check pack', description: 'A test pack.', language: 'en',
    feeds: [
      { url: 'https://one.example.test/rss', title: 'First', folder: 'Test' },
      { url: 'https://two.example.test/feed.json', title: 'Second', folder: 'Test' },
      { url: 'https://three.example.test/atom', title: 'Third', folder: 'Test' },
      { url: 'https://four.example.test/rss', title: 'Fourth', folder: 'Test' },
      { url: 'https://five.example.test/rss', title: 'Fifth', folder: 'Test' },
    ],
  }];
  const now = Date.parse('2026-12-21T00:00:00Z');
  const results = await checkPacks(deps, now, packs);
  const feeds = results[0]!.feeds;
  assert.equal(feeds.length, 5);
  assert.deepEqual(calls, [
    'https://one.example.test/rss', 'https://two.example.test/feed.json', 'https://three.example.test/atom',
    'https://four.example.test/rss', 'https://five.example.test/rss', 'https://redirected.example.test/rss',
  ]);
  assert.deepEqual(
    [feeds[0]!.ok, feeds[0]!.itemCount, feeds[0]!.newest, feeds[0]!.summary, feeds[0]!.fullText, feeds[0]!.oddities],
    [true, 1, '2026-12-20T10:00:00.000Z', true, true, []],
  );
  assert.equal(feeds[0]!.feedTitle, 'First feed');
  assert.deepEqual([feeds[1]!.ok, feeds[1]!.summary, feeds[1]!.fullText], [true, true, false]);
  assert.ok(feeds[1]!.oddities.some(oddity => oddity.includes('non-feed content type: text/html')));
  assert.deepEqual([feeds[2]!.ok, feeds[2]!.summary, feeds[2]!.fullText], [true, false, true]);
  assert.ok(feeds[2]!.oddities.includes('no items in 30 days'));
  assert.deepEqual([feeds[3]!.ok, feeds[3]!.status, feeds[3]!.error], [false, 500, 'HTTP 500']);
  assert.equal(feeds[4]!.ok, true);
  assert.ok(feeds[4]!.oddities.includes('redirects to https://redirected.example.test/rss'));
  const output = formatPackCheck(results);
  assert.match(output, /Summary: 4 ok, 1 failed \(1 packs, 5 feeds\)/);
  assert.match(output, /OK   First/);
  assert.match(output, /feed title: First feed · 1 items/);
  assert.match(output, /FAIL Fourth/);
  assert.match(output, /summary \+ full text/);
  assert.match(output, /redirects to https:\/\/redirected\.example\.test\/rss/);
  assert.equal(PACKS.length >= 5, true);
});

test('the feed check reads shape from items, not the channel description', async () => {
  const titleOnly = `<?xml version="1.0"?><rss version="2.0"><channel><title>Title only</title>
    <link>https://titleonly.example.test/</link>
    <description>Channel description that is not an item summary.</description>
    <item><guid>1</guid><title>Only a title</title><link>https://titleonly.example.test/1</link>
    <pubDate>Sun, 20 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>`;
  const deps: SsrfDeps = {
    resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchFn: async () => new Response(titleOnly, { headers: { 'content-type': 'application/rss+xml' } }),
  };
  const packs: Pack[] = [{
    id: 'title-only', name: 'Title only', description: 'A test pack.', language: 'en',
    feeds: [{ url: 'https://titleonly.example.test/rss', title: 'Title only', folder: 'Test' }],
  }];
  const results = await checkPacks(deps, Date.parse('2026-12-21T00:00:00Z'), packs);
  const feed = results[0]!.feeds[0]!;
  assert.equal(feed.ok, true);
  assert.equal(feed.summary, false);
  assert.equal(feed.fullText, false);
  assert.ok(feed.oddities.includes('no summary or full text'));
  assert.equal(feed.feedTitle, 'Title only');
});
