// M7: link-digest newsletters become stories. Invented issues on *.example.test hosts; nothing is
// fetched (fetch is stubbed to fail loudly) and no model is called.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { splitDigest, recoverLink } from '../src/newsletters/digest.ts';
import { ingestPersonal, ingestSource } from '../src/ingest.ts';
import { loadWindowItems } from '../src/edition/window.ts';
import { runArticleSummary } from '../src/enrich/article-summary.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { withSystem } from '../src/db/scope.ts';
import { deadUrl, enrichFor } from './run-fixtures.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/newsletters/${name}.html`, import.meta.url), 'utf8');
const realFetch = globalThis.fetch;
let t: TestDb;
before(async () => {
  t = await setupTestDb();
  globalThis.fetch = (async (input: unknown) => { throw new Error(`no network in digest tests: ${String(input)}`); }) as typeof fetch;
});
after(async () => { globalThis.fetch = realFetch; if (t) await teardownTestDb(t); });

test('detects digests in three common shapes, one entry per block, with title, blurb and recovered link', () => {
  const sections = splitDigest(fixture('sections'))!;
  assert.deepEqual(sections.map(e => e.title), ['Community workshop publishes bearing replacement guide', 'Appliance maker opens a spare parts program',
    'Harbour ferry timetable adds an early crossing', 'City tests painted bus lanes on two avenues'], 'reading times dropped, the sponsor skipped');
  assert.match(sections[0]!.blurb, /^An invented community workshop wrote down how it replaces worn bearings/);
  assert.equal(sections[0]!.url, 'https://www.repair.example.test/bearings?utm_source=workshopdigest');

  const numbered = splitDigest(fixture('numbered'))!;
  assert.equal(numbered.length, 5);
  assert.deepEqual(numbered.map(e => e.url), ['https://garden.example.test/seed-library', 'https://www.repair.example.test/bearings',
    'https://maps.example.test/walks/riverside', null, 'https://bakery.example.test/sourdough'], 'nested trackers decoded, an opaque one dropped');
  assert.equal(numbered[3]!.title, 'Library extends evening opening hours', 'kept without a link');
  assert.doesNotMatch(numbered[0]!.blurb, /^[—-]/);

  const table = splitDigest(fixture('table'))!;
  assert.deepEqual(table.map(e => [e.title, e.url]), [['Solar cooperative signs up its hundredth roof', 'https://solar.example.test/cooperative'],
    ["A beginner's guide to hot composting", 'https://compost.example.test/guide?utm_source=greentable&utm_campaign=7'],
    ['Rain barrels are free this spring', 'https://rain.example.test/barrels']]);
  for (const entries of [sections, numbered, table]) for (const e of entries) {
    assert.doesNotMatch(`${e.title} ${e.blurb}`, /Preheader|View online|Unsubscribe|Sponsor/i);
  }
});

test('non-digests stay whole: an essay, housekeeping-only mail, two entries, long paragraphs, no HTML', () => {
  assert.equal(splitDigest(fixture('essay')), null);
  assert.equal(splitDigest('<p>A digest about databases and public transit.</p><a href="https://example.test/digest">View in browser</a><a href="https://example.test/unsubscribe">Unsubscribe</a>'), null);
  const entry = (n: number, words = 20) => `<div><b><a href="https://story${n}.example.test/a">An invented headline number ${n}</a></b><p>${'Several plain words here. '.repeat(words / 4)}</p></div>`;
  assert.equal(splitDigest(entry(1) + entry(2)), null, 'two blocks are not a digest');
  assert.equal(splitDigest([1, 2, 3].map(n => entry(n, 200)).join('')), null, 'blurbs too long to be blurbs');
  assert.equal(splitDigest([1, 2, 3].map(n => entry(n)).join('') + `<p>${'Long essay text that is not part of any entry. '.repeat(120)}</p>`), null, 'entries are a small part of the issue');
  assert.equal(splitDigest([1, 2, 3].map(n => entry(n)).join(''))?.length, 3);
  assert.equal(splitDigest(''), null);
  assert.equal(splitDigest('plain text with no markup at all'), null);
});

test('tracking redirects are decoded from the URL alone, never requested', () => {
  // globalThis.fetch throws for this whole file; recoverLink is synchronous anyway.
  assert.equal(recoverLink('https://t.example.test/r?url=https%3A%2F%2Fa.example.test%2Fx%3Fy%3D1'), 'https://a.example.test/x?y=1');
  assert.equal(recoverLink('https://tracking.example.test/CL0/https:%2F%2Fb.example.test%2Fpath/1/abc'), 'https://b.example.test/path');
  assert.equal(recoverLink('https://go.example.test/out/https://c.example.test/page?x=1'), 'https://c.example.test/page?x=1');
  assert.equal(recoverLink(`https://links.example.test/c/${Buffer.from('https://d.example.test/e').toString('base64url')}`), 'https://d.example.test/e');
  assert.equal(recoverLink(`https://links.example.test/c/${Buffer.from(JSON.stringify({e: 'https://f.example.test/g'})).toString('base64url')}`), 'https://f.example.test/g');
  assert.equal(recoverLink('https://click.example.test/r?u=https%3A%2F%2Ft2.example.test%2Fr%3Furl%3Dhttps%253A%252F%252Fh.example.test%252F'), 'https://h.example.test/', 'two trackers deep');
  assert.equal(recoverLink('https://news.example.test/2026/12/a-story'), 'https://news.example.test/2026/12/a-story', 'a direct link stays');
  assert.equal(recoverLink('https://click.example.test/ls/click?upn=opaque-token-value'), null, 'an opaque tracker gives no link');
  assert.equal(recoverLink('https://www.example.test/ss/c/opaque'), null);
  assert.equal(recoverLink('https://t.example.test/r?url=javascript%3Aalert(1)'), null, 'only http(s) destinations');
  assert.equal(recoverLink('javascript:alert(1)'), null);
  assert.equal(recoverLink('mailto:editor@example.test'), null);
  // Review fixes: no credentials, a sane length, and generic parameter names only on click trackers.
  assert.equal(recoverLink('https://t.example.test/r?url=https%3A%2F%2Fuser%3Asecret%40h.example.test%2F'), null, 'a destination with credentials is dropped');
  assert.equal(recoverLink('https://user:secret@news.example.test/story'), null);
  assert.equal(recoverLink(`https://t.example.test/r?url=${encodeURIComponent(`https://a.example.test/${'x'.repeat(3000)}`)}`), null, 'an over-long destination is dropped');
  assert.equal(recoverLink(`https://news.example.test/${'x'.repeat(3000)}`), null);
  assert.equal(recoverLink('https://news.example.test/search?q=https://other.example.test/'), 'https://news.example.test/search?q=https://other.example.test/', 'q on an ordinary page is a search');
  assert.equal(recoverLink('https://news.example.test/page?l=https%3A%2F%2Fother.example.test%2F'), 'https://news.example.test/page?l=https%3A%2F%2Fother.example.test%2F');
  assert.equal(recoverLink('https://click.example.test/x?q=https%3A%2F%2Fi.example.test%2F'), 'https://i.example.test/', 'q on a click tracker is the destination');
  assert.equal(recoverLink('https://www.search.example.test/url?q=https://j.example.test/k'), 'https://j.example.test/k');
});

async function mailbox(name: string) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const source = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
    values('imap','email',${`imap-${ws.workspaceId}`},'personal',${ws.workspaceId},'{}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  return { ...ws, source };
}
const issue = (id: string, subject: string, html: string, published = '2026-11-20T08:00:00.000Z') => ({ sourcePlatform: 'email', sourceId: id, type: 'article',
  title: subject, content: 'Plain text of the issue.', contentHtml: html, published, actor: { name: 'Invented Editor', handle: 'editor@news.example.test' },
  url: 'https://view.news.example.test/issue', provenance: { fetchedVia: 'imap' } });
const ingest = (m: Awaited<ReturnType<typeof mailbox>>, items: unknown[]) =>
  ingestPersonal({ appDb: t.appDb, userId: m.userId, workspaceId: m.workspaceId, sourceId: m.source, items, source: 'imap' });

test('a digest issue is stored as its entries; re-ingesting it is idempotent; a non-digest issue is unchanged', async () => {
  const m = await mailbox('Digest ingest');
  const first = await ingest(m, [issue('issue-1', 'Daily Workshop Digest', fixture('sections')), issue('essay-1', 'Why repairable machines last', fixture('essay'))]);
  assert.deepEqual([first.accepted, first.updated, first.rejected, first.digestEntries], [2, 0, 0, 4], 'one accepted per message, as the bridge expects');
  const rows = async () => (await sql<{ source_item_id: string; title: string; url: string | null; content_text: string; content_html: string | null;
    thread_root: string | null; raw: Record<string, unknown> }>`select source_item_id,title,url,content_text,content_html,thread_root,raw from item
    where source_id=${m.source} order by source_item_id`.execute(t.systemDb)).rows;
  let stored = await rows();
  assert.equal(stored.length, 6);
  const parent = stored.find(r => r.source_item_id === 'issue-1')!;
  assert.deepEqual(parent.raw.digest, { split: true, entries: 4 });
  assert.equal(parent.content_html, null, 'no email HTML is stored');
  assert.equal(JSON.stringify(stored).includes('tracking.workshop.example.test'), false, 'no tracking URL is stored');
  const children = stored.filter(r => r.thread_root === 'issue-1');
  assert.equal(children.length, 4);
  assert.ok(children.every(c => c.source_item_id.startsWith('issue-1:') && c.content_html === null));
  assert.ok(children.some(c => c.title === 'Harbour ferry timetable adds an early crossing' && c.url === 'https://ferry.example.test/timetable?ref=digest&utm_medium=email'
    && c.content_text.startsWith('The invented harbour ferry')));
  const essay = stored.find(r => r.source_item_id === 'essay-1')!;
  assert.equal(essay.raw.digest, undefined);
  assert.equal(stored.filter(r => r.thread_root === 'essay-1').length, 0);

  // The same issue again: nothing new.
  const again = await ingest(m, [issue('issue-1', 'Daily Workshop Digest', fixture('sections'))]);
  assert.deepEqual([again.accepted, again.updated, again.digestEntries], [0, 1, 4]);
  stored = await rows();
  assert.equal(stored.length, 6);

  // The window shows the entries and the essay, never the split issue.
  const window = await withSystem(t.systemDb, db => loadWindowItems(db, m.workspaceId, '2026-11-20', 'UTC'));
  assert.deepEqual(window.map(w => w.title).sort(), ['Appliance maker opens a spare parts program', 'City tests painted bus lanes on two avenues',
    'Community workshop publishes bearing replacement guide', 'Harbour ferry timetable adds an early crossing', 'Why repairable machines last']);
});

test('entries are summarized by their own blurb, compete as stories, and merge with the same story from a feed', async () => {
  const m = await mailbox('Digest edition');
  await ingest(m, [issue('issue-2', 'Daily Workshop Digest', fixture('sections'))]);
  // The same bearing guide from a feed, with different tracking parameters.
  const feed = await addFeed(t.systemDb, m.workspaceId, 'https://feed.repair.example.test/rss', { title: 'Repair Weekly' });
  await ingestSource(t.systemDb, feed, [{ sourcePlatform: 'rss', sourceId: 'bearings', type: 'article', title: 'How we replace bearings',
    url: 'https://www.repair.example.test/bearings?utm_campaign=rss', published: '2026-11-20T09:00:00.000Z', content: 'Feed text.' }]);
  const feedItem = (await sql<{ id: string }>`select id from item where source_id=${feed}`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
    values (${feedItem},'article_summary','hash','v1','fixture','done','{"summary":"The feed article summary, from the article itself.","one_line":"Feed gist."}')`.execute(t.systemDb);

  // No model answers at this address: the blurb summaries must not need one.
  const enrich = enrichFor(await deadUrl());
  const entries = (await sql<{ id: string; content_text: string }>`select id,content_text from item where thread_root='issue-2'`.execute(t.systemDb)).rows;
  for (const e of entries) assert.equal(await withSystem(t.systemDb, db => runArticleSummary(db, e.id, enrich)), 'done');
  for (const e of entries) assert.equal(await withSystem(t.systemDb, db => runArticleSummary(db, e.id, enrich)), 'skipped', 'cached');
  const summaries = (await sql<{ content_text: string; summary: string; model: string }>`select i.content_text,e.output->>'summary' as summary,e.model
    from enrichment e join item i on i.id=e.item_id where i.thread_root='issue-2' and e.kind='article_summary'`.execute(t.systemDb)).rows;
  assert.ok(summaries.length === 4 && summaries.every(s => s.summary === s.content_text && s.model === 'newsletter-blurb'));

  const built = await withSystem(t.systemDb, db => buildEditionForWorkspace(db, m.workspaceId, '2026-11-20', { dryRun: true, waitMs: 0,
    enrichConfig: enrich, linkSecret: '', publicBaseUrl: 'http://127.0.0.1' }));
  assert.ok(built?.html);
  const html = built.html;
  assert.doesNotMatch(html, /Daily Workshop Digest/, 'the split issue is not a story');
  for (const title of ['Appliance maker opens a spare parts program', 'Harbour ferry timetable adds an early crossing', 'City tests painted bus lanes on two avenues'])
    assert.ok(html.includes(title), title);
  // The bearing guide appears once, as one story covered by both sources, with the best source's summary.
  const stories = (built.trace as { stories: Array<{ title: string; alsoIn?: string[]; coverage?: number; decision: string }> }).stories;
  const merged = stories.filter(s => /bearing/i.test(s.title));
  assert.equal(merged.length, 1, JSON.stringify(merged));
  assert.equal(merged[0]!.coverage, 2);
  assert.equal(html.split(/How we replace bearings|Community workshop publishes bearing replacement guide/).length - 1, 1);
  assert.equal(built.models.includes('newsletter-blurb'), false, 'a blurb is not a model');
});
