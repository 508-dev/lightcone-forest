// M8: "What was left out". Invented items on *.example.test hosts; models are loopback fakes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { readConfig } from '../src/config.ts';
import { CSP } from '../src/server/ui/protection.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { setSetting } from '../src/edition/settings.ts';
import { ingestSource } from '../src/ingest.ts';
import { insertEnrichment } from '../src/enrich/db.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { verifyLinkToken } from '../src/links.ts';
import { LEFT_OUT_PER_SECTION } from '../src/server/ui/left-out.ts';
import { signedIn, deadUrl, enrichFor } from './run-fixtures.ts';
import { configureFetchPolicyDb, saveFetchPolicy } from '../src/instance/fetch-policy.ts';
import { runArticleText } from '../src/enrich/article-text.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const DIM = 32;
const basis = (i: number) => Array.from({ length: DIM }, (_, k) => k === i ? 1 : 0);
function dom<T>(body: string, fn: (document: Document) => T): T { const d = new JSDOM(body); try { return fn(d.window.document); } finally { d.window.close(); } }

async function enrich(id: string, opts: { summary?: boolean; vec?: number[]; textFailed?: boolean } = {}) {
  if (opts.textFailed) await insertEnrichment(t.systemDb, { itemId: id, kind: 'article_text', inputHash: 'h', promptVersion: 'v1', model: 'readability', status: 'failed', output: null, error: 'blocked' });
  if (opts.summary !== false) await insertEnrichment(t.systemDb, { itemId: id, kind: 'article_summary', inputHash: 'h', promptVersion: 'v4', model: 'mock', status: 'done',
    output: { summary: 'A short invented summary of this story for the reader.', key_points: [], one_line: `Gist of ${id.slice(0, 4)}.` }, error: null });
  if (opts.vec) await insertEnrichment(t.systemDb, { itemId: id, kind: 'embedding', inputHash: 'h', promptVersion: 'v1', model: 'test-embedding', status: 'done', output: { embedding: opts.vec }, error: null });
}

/**
 * A constructed day with every reason: stories that don't fit the budget, one grouped into another source's
 * story, one without a summary, and one a Less like this pulls below the cut.
 */
async function constructedDay(name: string) {
  const reader = await signedIn(t, name, { enrich: enrichFor(await deadUrl()) });
  const ws = reader.workspaceId;
  const one = await addFeed(t.systemDb, ws, `https://one-${ws}.example.test/rss`, { title: 'Feed One', folder: 'World' });
  const two = await addFeed(t.systemDb, ws, `https://two-${ws}.example.test/rss`, { title: 'Feed Two', folder: 'World' });
  const at = (h: number) => `2026-03-10T${String(h).padStart(2, '0')}:00:00.000Z`;
  const titles = ['Harbour ferry adds an early morning crossing', 'City library extends its evening opening hours', 'Bakery cooperative opens a second shop downtown',
    'Invented museum restores an old tram for visitors', 'Community garden starts a seed swap each spring', 'Night market returns to the old railway yard'];
  await ingestSource(t.systemDb, one, [
    ...titles.map((title, i) => ({ sourcePlatform: 'rss', sourceId: `s${i}`, type: 'article', title, url: `https://one.example.test/${i}`, published: at(10 - i) })),
    { sourcePlatform: 'rss', sourceId: 'unready', type: 'article', title: `A story whose text could not be fetched ${'and whose title runs on '.repeat(8)}`, url: 'https://one.example.test/unready', published: at(1) },
    { sourcePlatform: 'rss', sourceId: 'disliked', type: 'article', title: `Yet another invented gadget launch event ${'with a title that runs on '.repeat(8)}`, url: 'https://one.example.test/disliked', published: at(12) },
    // Yesterday's story the reader marked Less like this; it isn't a candidate today.
    { sourcePlatform: 'rss', sourceId: 'voted', type: 'article', title: 'An earlier invented gadget launch', url: 'https://one.example.test/voted', published: '2026-03-09T10:00:00.000Z' },
  ]);
  await ingestSource(t.systemDb, two, [{ sourcePlatform: 'rss', sourceId: 'copy', type: 'article', title: titles[0]!, url: 'https://two.example.test/ferry', published: at(9) }]);
  const ids = new Map((await sql<{ id: string; source_item_id: string }>`select id, source_item_id from item where source_id=any(${[one, two]}::uuid[])`.execute(t.systemDb)).rows
    .map(r => [r.source_item_id, r.id]));
  for (const [i] of titles.entries()) await enrich(ids.get(`s${i}`)!, { vec: basis(5 + i) });
  await enrich(ids.get('copy')!, { vec: basis(5) });
  await enrich(ids.get('unready')!, { summary: false, textFailed: true });
  await enrich(ids.get('disliked')!, { vec: basis(0) });
  await enrich(ids.get('voted')!, { vec: basis(0) });
  await sql`insert into preference_event(workspace_id,user_id,kind,item_id) values (${ws},${reader.userId},'less_story',${ids.get('voted')!})`.execute(t.systemDb);
  await setSetting(t.systemDb, ws, 'edition.word_budget', 140);
  await setSetting(t.systemDb, ws, 'edition.max_leads', 1);
  const config = readConfig();
  const built = await buildEditionForWorkspace(t.systemDb, ws, '2026-03-10', { waitMs: 0, enrichConfig: enrichFor(await deadUrl()),
    linkSecret: config.linkSecret, publicBaseUrl: config.publicBaseUrl });
  assert.ok(built?.editionId);
  return { reader, ids, editionId: built.editionId, base: config.publicBaseUrl.replace(/\/+$/, '') };
}

test('every reason appears for a constructed day, from the trace, in plain words', async () => {
  const { reader, ids, editionId } = await constructedDay('Left out reasons');
  const trace = (await sql<{ trace: { stories: Array<{ itemId: string; decision: string; leftOut: { reason: string; preferences?: string[] } | null }>;
    grouped: Array<{ itemId: string; groupedInto: string }>; leftOutCount: number } }>`select trace from edition where id=${editionId}`.execute(t.systemDb)).rows[0]!.trace;
  const reason = (key: string) => trace.stories.find(s => s.itemId === ids.get(key))?.leftOut?.reason;
  assert.equal(reason('disliked'), 'lowered', JSON.stringify(trace.stories.map(s => [s.itemId, s.decision, s.leftOut])));
  assert.match(trace.stories.find(s => s.itemId === ids.get('disliked'))!.leftOut!.preferences!.join(), /avoids stories you disliked/);
  assert.equal(reason('unready'), 'not_ready');
  assert.ok(trace.stories.some(s => s.leftOut?.reason === 'didnt_fit'));
  assert.deepEqual(trace.grouped.map(g => g.itemId).concat(trace.grouped.map(g => g.groupedInto)).sort(), [ids.get('copy')!, ids.get('s0')!].sort());
  assert.equal(trace.leftOutCount, trace.stories.filter(s => s.decision === 'omitted').length + trace.grouped.length);

  const response = await reader.browser.request(`/editions/${editionId}/left-out`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-security-policy'), CSP);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const body = await response.text();
  for (const words of ['Didn’t fit', 'Grouped with', 'Not ready', 'Lowered by your feedback', 'avoids stories you disliked', 'the article text failed', 'the summary was missing'])
    assert.ok(dom(body, d => d.querySelector('#left-out')!.textContent!.replace(/\s+/g, ' ')).includes(words), words);
  dom(body, document => {
    assert.equal(document.querySelectorAll('script:not([src="/static/app.js"]),style,iframe,object,embed,[style]').length, 0, 'no inline script');
    for (const element of document.querySelectorAll('*')) for (const { name } of element.attributes) assert.ok(!/^on/i.test(name), `${element.tagName} ${name}`);
    // The tally counts each reason, "Worth a look" holds the two you can act on, with the counterfactual for a lowered story.
    const tally = Object.fromEntries([...document.querySelectorAll('dl.tally > div')].map(d => [d.querySelector('dt')!.textContent!, Number(d.querySelector('dd')!.textContent)]));
    assert.equal(tally['lowered by your feedback'], 1);
    assert.equal(tally['weren’t ready'], 1);
    assert.equal(tally['grouped with another story'], 1);
    assert.ok(tally['didn’t fit the word budget']! >= 1);
    assert.equal(document.querySelector('dl.tally .is-warn dt')!.textContent, 'lowered by your feedback');
    const worth = document.querySelector('#worth-h')!.closest('section')!;
    assert.match(worth.querySelector('h2')!.textContent!, /^Worth a look\s+\(2\)$/);
    assert.deepEqual([...worth.querySelectorAll('li.out .tag')].map(t => t.textContent), ['Lowered by your feedback', 'Not ready']);
    assert.match(worth.querySelector('li.out--lowered .out__effect')!.textContent!, /^Without it, it would have scored -?\d+\.\d+, at or above the last story shown in its section \(-?\d+\.\d+\)\.$/);
    assert.equal(worth.querySelectorAll('li.out--not-ready .out__effect').length, 0, 'only a lowered story has a counterfactual');
    assert.equal(document.querySelectorAll('#rest-h ~ details li.out--lowered, #rest-h ~ details li.out--not-ready').length, 0, 'those two are not repeated below');
    assert.ok(worth.querySelectorAll('li.out .out__votes a.vote').length >= 4, 'votes in their own column');
    assert.doesNotMatch(document.querySelector('p.lede')!.textContent!, /\d{4}-\d{2}-\d{2}/);
    const sections = [...document.querySelectorAll('#left-out details > summary')].map(s => s.textContent);
    assert.ok(sections.some(s => /^World \(\d+\)$/.test(s ?? '')), JSON.stringify(sections));
    // Highest score first within the section, and the grouped copy links to its story in the edition.
    const grouped = document.querySelector(`#left-${ids.get('copy') ?? ''}, #left-${ids.get('s0') ?? ''}`)!;
    assert.match(grouped.querySelector('strong + a')!.getAttribute('href')!, new RegExp(`^(/editions/${editionId}#story-|#left-)`));
    const votes = [...document.querySelectorAll('#left-out[data-votes] a.vote')].map(a => a.getAttribute('href')!);
    assert.ok(votes.length >= 4 && votes.every(h => /^\/f\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/.test(h)), 'relative vote links, minted now');
  });
});

test('an opted-out article is explained on the left-out page', { timeout: 30000 }, async () => {
  const { reader, ids, editionId } = await constructedDay('Left out opted out');
  await saveFetchPolicy(t.systemDb, { infoUrl: 'https://info.example.test/', optOut: ['one.example.test'] }, null);
  configureFetchPolicyDb(t.systemDb);
  try {
    let called = false;
    const result = await runArticleText(t.systemDb, ids.get('unready')!, undefined, {
      fetchFn: async () => { called = true; throw new Error('opted-out host must not be fetched'); },
    });
    assert.equal(result, 'unsupported');
    assert.equal(called, false);
    const config = readConfig();
    await buildEditionForWorkspace(t.systemDb, reader.workspaceId, '2026-03-10', { waitMs: 0,
      enrichConfig: enrichFor(await deadUrl()), linkSecret: config.linkSecret, publicBaseUrl: config.publicBaseUrl });
    const page = await reader.browser.get(`/editions/${editionId}/left-out`);
    assert.match(page, /the article text was not fetched because the site opted out/);
  } finally {
    configureFetchPolicyDb(undefined);
    await saveFetchPolicy(t.systemDb, { infoUrl: 'https://info.example.test/', optOut: [] }, null);
  }
});

test('the edition links to the page from "N left out of" and a closing line, also from a feed reader', async () => {
  const { reader, editionId, base } = await constructedDay('Left out links');
  const stored = (await sql<{ html: string; trace: { leftOutCount: number } }>`select html, trace from edition where id=${editionId}`.execute(t.systemDb)).rows[0]!;
  const href = `${base}/editions/${editionId}/left-out`;
  assert.match(stored.html, new RegExp(`<a rel="noopener noreferrer" href="${href}#left-out-world"><span>\\d+ left out of <span dir="auto">World</span></span></a>`));
  assert.ok(stored.html.includes(`<a class="btn" href="${href}">Read what was left out (${stored.trace.leftOutCount})</a>`));
  // In the web reader the same links are relative, like the votes.
  const page = await reader.browser.get(`/editions/${editionId}`);
  let moreHref = '';
  dom(page, document => {
    const links = [...document.querySelectorAll('#edition a')].filter(a => /left out/i.test(a.textContent ?? '') || /more$/.test(a.textContent ?? ''));
    assert.ok(links.length >= 2);
    for (const a of links) {
      const expected = a.closest('p.more-line') ? `/editions/${editionId}/left-out#left-out-world` : `/editions/${editionId}/left-out`;
      assert.equal(a.getAttribute('href'), expected);
      if (a.closest('p.more-line')) moreHref = a.getAttribute('href')!;
    }
  });
  // N1: the section label's fragment points at an anchor that exists on the left-out page.
  const leftOutPage = await reader.browser.get(`/editions/${editionId}/left-out`);
  dom(leftOutPage, document => {
    const hash = moreHref.split('#')[1]!;
    assert.ok(hash.startsWith('left-out-'));
    assert.ok(document.getElementById(hash), `#${hash} exists on the left-out page`);
  });
  // A rebuild keeps the edition's id, so the links stay valid.
  const config = readConfig();
  const again = await buildEditionForWorkspace(t.systemDb, reader.workspaceId, '2026-03-10', { waitMs: 0, enrichConfig: enrichFor(await deadUrl()),
    linkSecret: config.linkSecret, publicBaseUrl: config.publicBaseUrl });
  assert.equal(again?.editionId, editionId);
});

test('votes from the page record in place, undo, and carry their origin; scoring reads them like edition votes', async () => {
  const { reader, ids, editionId } = await constructedDay('Left out votes');
  const body = await reader.browser.get(`/editions/${editionId}/left-out`);
  const target = ids.get('s5')!;
  const like = dom(body, d => d.querySelector(`#left-${target} a.vote`)?.getAttribute('href'));
  assert.ok(like, 'the story is listed with a Like');
  const token = like.slice(3);
  const payload = verifyLinkToken(readConfig().linkSecret, token)!;
  assert.deepEqual([payload.action, payload.target, payload.user, payload.origin], ['like_story', target, reader.userId, 'left_out']);
  const post = (undo: boolean) => reader.browser.request(like, { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams(undo ? { undo: '1' } : {}) });
  assert.deepEqual(await (await post(false)).json(), { state: 'saved' });
  const events = async () => (await sql<{ kind: string; origin: string; undone_at: Date | null; edition_id: string | null }>`select kind, origin, undone_at, edition_id
    from preference_event where workspace_id=${reader.workspaceId} and item_id=${target}`.execute(t.systemDb)).rows;
  assert.deepEqual((await events()).map(e => [e.kind, e.origin, e.undone_at, e.edition_id]), [['like_story', 'left_out', null, editionId]]);
  assert.deepEqual(await (await post(false)).json(), { state: 'saved' }, 'a repeat is idempotent');
  assert.equal((await events()).length, 1);
  assert.deepEqual(await (await post(true)).json(), { state: 'undone' });
  assert.ok((await events())[0]!.undone_at);
  // Edition votes keep their own origin.
  const edition = (await sql<{ html: string }>`select html from edition where id=${editionId}`.execute(t.systemDb)).rows[0]!.html;
  const editionVote = /href="[^"]*\/f\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)"[^>]*>Like</.exec(edition)![1]!;
  assert.equal(verifyLinkToken(readConfig().linkSecret, editionVote)!.origin, undefined);
  await reader.browser.request(`/f/${editionVote}`, { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams() });
  assert.deepEqual((await sql<{ origin: string }>`select origin from preference_event where workspace_id=${reader.workspaceId} and undone_at is null`.execute(t.systemDb)).rows
    .map(r => r.origin).sort(), ['edition', 'edition'], 'the earlier less_story and the new edition vote');
  // The page has no JavaScript requirement: without it, the link opens the confirmation page and a GET writes nothing.
  const confirm = await reader.browser.request(like);
  assert.match(await confirm.text(), /<form method="post"/);
});

test('an edition built before M8, or with no trace, still renders; another workspace gets a 404', async () => {
  const a = await signedIn(t, 'Left out old A', { enrich: enrichFor(await deadUrl()) });
  const b = await signedIn(t, 'Left out old B', { enrich: enrichFor(await deadUrl()) });
  const oldTrace = { dedupeHits: 0, stories: [
    { itemId: '00000000-0000-4000-8000-000000000001', title: 'An <b>old</b> shown story', section: 'Feeds', decision: 'brief', score: 0.9, reasons: [] },
    { itemId: '00000000-0000-4000-8000-000000000002', title: 'An old left-out story', section: 'Feeds', decision: 'omitted', score: 0.3, reasons: [] }] };
  const insert = async (period: string, trace: unknown) => (await sql<{ id: string }>`insert into edition(workspace_id,kind,period,title,html,trace)
    values (${a.workspaceId},'daily',${period},${`Daily edition — ${period}`},'<p>Old.</p>',${JSON.stringify(trace)}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const old = await insert('2026-01-01', oldTrace);
  const response = await a.browser.request(`/editions/${old}/left-out`);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /An old left-out story/);
  assert.match(body, /built before reasons were recorded/);
  assert.doesNotMatch(body, /An &lt;b&gt;old/, 'shown stories are not listed');
  const none = await insert('2026-01-02', {});
  const empty = await a.browser.get(`/editions/${none}/left-out`);
  assert.match(empty, /no record of what it considered/);
  assert.equal(dom(empty, d => [...d.querySelectorAll('main a')].filter(l => /^Back to the edition$/.test(l.textContent!)).length), 1, 'one way back, not two');
  assert.equal(dom(body, d => [...d.querySelectorAll('main a')].filter(l => /^Back to the edition$/.test(l.textContent!)).length), 1);
  assert.equal((await b.browser.request(`/editions/${old}/left-out`)).status, 404);
  assert.equal((await b.browser.request('/editions/not-a-uuid/left-out')).status, 404);
});

test('large days: sections are capped with a note; muted topics are listed with Unmute that returns here', async () => {
  const a = await signedIn(t, 'Left out large', { enrich: enrichFor(await deadUrl()) });
  const stories = Array.from({ length: LEFT_OUT_PER_SECTION + 40 }, (_, i) => ({ itemId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    title: `Story ${i}`, section: 'Feeds', decision: 'omitted', score: i / 1000, leftOut: { reason: 'didnt_fit', rank: LEFT_OUT_PER_SECTION + 40 - i, score: i / 1000, cut: 1 } }));
  await sql`insert into preference_event(workspace_id,user_id,kind,theme_text,topic_embedding) values (${a.workspaceId},${a.userId},'mute_topic','Invented gadget chatter','{1,0,0}'::real[])`.execute(t.systemDb);
  const id = (await sql<{ id: string }>`insert into edition(workspace_id,kind,period,title,html,trace) values (${a.workspaceId},'daily','2026-01-03','Daily edition — 2026-01-03','<p>x</p>',
    ${JSON.stringify({ stories, social: { muted: [{ title: 'Gadget talk today', mute: 'Invented gadget chatter', similarity: 0.83 }] } })}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const started = performance.now();
  const body = await a.browser.get(`/editions/${id}/left-out`);
  assert.ok(performance.now() - started < 2000, 'fast');
  dom(body, document => {
    assert.equal(document.querySelectorAll('#left-out li.out').length, LEFT_OUT_PER_SECTION);
    assert.equal(document.querySelector('#left-out details')!.hasAttribute('open'), false, 'a big section starts collapsed');
    assert.equal(document.querySelector('#left-out li.out .out__title')!.textContent!.startsWith(`Story ${LEFT_OUT_PER_SECTION + 39}`), true, 'highest score first');
  });
  assert.match(body, /and 40 more with lower scores, not listed here/);
  assert.match(body, /Gadget talk today: hidden by your mute “Invented gadget chatter” \(closeness 0.83\)/);
  const form = dom(body, d => { const f = d.querySelector('#muted-topics-left-out form')!; return { action: f.getAttribute('action')!, back: (f.querySelector('input[name="back"]') as HTMLInputElement).value }; });
  const unmute = await a.browser.post(form.action, { back: form.back }, a.csrf);
  assert.equal(unmute.status, 303);
  assert.equal(unmute.headers.get('location'), `/editions/${id}/left-out`);
  assert.match(await a.browser.get(`/editions/${id}/left-out`), /Unmuted “Invented gadget chatter”/);
  // Any other destination is refused.
  await sql`update preference_event set undone_at=null where workspace_id=${a.workspaceId}`.execute(t.systemDb);
  const evil = await a.browser.post(form.action, { back: 'https://evil.example.test/' }, a.csrf);
  assert.equal(evil.headers.get('location'), '/settings/edition#muted-topics');
});
