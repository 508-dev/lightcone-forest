import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { readConfig } from '../src/config.ts';
import { CSP } from '../src/server/ui/protection.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { ingestSource } from '../src/ingest.ts';
import { withSystem } from '../src/db/scope.ts';
import { signedIn, fakeModels, enrichFor, assertCsrf } from './run-fixtures.ts';

let t: TestDb;
let models: Awaited<ReturnType<typeof fakeModels>>;
before(async () => { t = await setupTestDb(); models = await fakeModels(); });
after(async () => { if (models) await models.close(); if (t) await teardownTestDb(t); });

/** A real edition for the workspace: one feed story with a cached summary, built by our renderer. */
async function edition(workspace: string, day: string, title: string, enrich = enrichFor(models.url)): Promise<string> {
  const source = (await sql<{id: string}>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
    values('rss','rss',${`editions-${workspace}`},'personal',${workspace},${JSON.stringify({url: `https://feed.example.test/${workspace}`})}::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id,source_id) values(${workspace},${source})`.execute(t.systemDb);
  await ingestSource(t.systemDb, source, [{sourcePlatform: 'rss', sourceId: `${workspace}-1`, type: 'article', title,
    url: 'https://story.example.test/a', published: `${day}T12:00:00.000Z`, content: 'Synthetic story text.'}]);
  const item = (await sql<{id: string}>`select id from item where source_id=${source}`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
    values (${item},'article_summary','hash','v1','fixture','done','{"summary":"A cached synthetic summary.","one_line":"Cached."}')`.execute(t.systemDb);
  const config = readConfig();
  const result = await withSystem(t.systemDb, db => buildEditionForWorkspace(db, workspace, day, {waitMs: 0, enrichConfig: enrich,
    linkSecret: config.linkSecret, publicBaseUrl: config.publicBaseUrl}));
  assert.ok(result?.editionId, 'edition built');
  return result.editionId;
}
function dom<T>(body: string, fn: (document: Document) => T): T { const d = new JSDOM(body); try { return fn(d.window.document); } finally { d.window.close(); } }

test('Editions lists and renders under the CSP with the trace; another workspace sees neither editions nor runs', async () => {
  const a = await signedIn(t, 'Editions A', {enrich: enrichFor(models.url)});
  const b = await signedIn(t, 'Editions B', {enrich: enrichFor(models.url)});
  const id = await edition(a.workspaceId, '2026-02-20', 'A <i>synthetic</i> story');
  const list = await a.browser.request('/editions');
  assert.equal(list.status, 200);
  const listBody = await list.text();
  assert.match(listBody, new RegExp(`href="/editions/${id}"`));
  assert.match(listBody, /Friday 20 February 2026/);
  assert.doesNotMatch(listBody, /Built /, 'the list drops the built time');
  assert.match(listBody, /1 story|stories/);
  assert.doesNotMatch(listBody, /2026-02-20/, 'no ISO date');
  const page = await a.browser.request(`/editions/${id}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-security-policy'), CSP);
  const body = await page.text();
  dom(body, document => {
    assert.equal(document.querySelectorAll('script:not([src="/static/app.js"]),style,iframe,object,embed,[style]').length, 0);
    for (const element of document.querySelectorAll('*'))
      for (const {name} of element.attributes) assert.ok(!/^on/i.test(name), `${element.tagName} ${name}`);
    const external = [...document.querySelectorAll('a[href]')].filter(a => new URL(a.getAttribute('href')!, 'http://127.0.0.1:47801').origin !== 'http://127.0.0.1:47801');
    assert.ok(external.some(a => a.getAttribute('href') === 'https://story.example.test/a'), 'story link present');
    for (const link of external) assert.equal(link.getAttribute('rel'), 'noopener noreferrer', link.getAttribute('href')!);
    // The note is one line when closed and holds the trace, escaped, when opened.
    const why = document.querySelector('details.why')!;
    assert.equal(why.querySelector('summary')!.textContent, 'Why is this here?');
    assert.ok(why.querySelector('pre.raw')!.textContent!.includes('"score"'), 'the technical trace is inside');
    assert.equal(document.querySelector('h3.story__title')!.textContent, 'A <i>synthetic</i> story', 'the title, escaped');
    assert.equal(document.querySelectorAll('i').length, 0);
  });
  assert.doesNotMatch(body, /<i>synthetic<\/i>/, 'titles are escaped');

  // Workspace B: no listing, 404 by id, and A's runs stay hidden.
  await sql`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status) values(${a.workspaceId},${a.userId},'2026-02-20',array['build'],'done')`.execute(t.systemDb);
  assert.doesNotMatch(await b.browser.get('/editions'), new RegExp(id));
  assert.equal((await b.browser.request(`/editions/${id}`)).status, 404);
  assert.equal((await b.browser.request('/editions/not-a-uuid')).status, 404);
  assert.doesNotMatch(await b.browser.get('/today'), /Last run/);
  // Today links the latest edition for A.
  assert.match(await a.browser.get('/today'), new RegExp(`href="/editions/${id}"`));
});

test('reader editions, trace, preview, feeds, Today and errors exclude private model settings', async () => {
  await signedIn(t, 'Privacy admin', { enrich: enrichFor(models.url) });
  const config = enrichFor(`${models.url}/private-endpoint-marker`);
  config.articleSummary.apiKey = 'private-key-marker';
  config.discussionSummary.apiKey = 'private-key-marker';
  const reader = await signedIn(t, 'Privacy reader', { enrich: config });
  const price = 732641.25;
  await sql`insert into instance_setting(key,value) values ('models',${JSON.stringify({chat:{inputPrice:price,priceModel:config.articleSummary.model}})}::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const day = '2026-02-19';
  const id = await edition(reader.workspaceId, day, 'Privacy story', config);
  const stored = (await sql<{html:string;trace:unknown}>`select html,trace from edition where id=${id}`.execute(t.systemDb)).rows[0]!;
  assert.match(stored.html, /fixture/, 'model attribution remains visible');
  assert.match(JSON.stringify(stored.trace), /fixture/, 'trace retains model attribution');
  const bodies = [stored.html, JSON.stringify(stored.trace), await reader.browser.get(`/editions/${id}`), await reader.browser.get('/today'),
    await (await reader.browser.request('/settings/models')).text()];
  await reader.browser.post('/settings/edition/preview', { day }, reader.csrf);
  const preview = await reader.browser.get('/settings/edition');
  assert.match(preview, /Privacy story/);
  assert.match(preview, /fixture/, 'preview retains model attribution');
  bodies.push(preview);
  const created = await reader.browser.post('/feed-reader', { name: 'Privacy feed' }, reader.csrf);
  const feedPage = await created.text();
  for (const selector of ['#atom-url', '#json-url']) {
    const url = dom(feedPage, d => d.querySelector(selector)!.getAttribute('href')!);
    const response = await reader.app.request(new URL(url).pathname);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /Privacy story/);
    assert.match(text, /fixture/, 'feed retains model attribution');
    bodies.push(text);
  }
  for (const body of bodies) for (const secret of ['private-endpoint-marker', 'private-key-marker', String(price)]) {
    assert.ok(!body.includes(secret), `reader output exposed ${secret}`);
  }
});

test('feed-reader links are shown once, listed, revoked, and scoped to their owner', async () => {
  const a = await signedIn(t, 'Feed reader A', {enrich: enrichFor(models.url)});
  const b = await signedIn(t, 'Feed reader B', {enrich: enrichFor(models.url)});
  await edition(a.workspaceId, '2026-02-21', 'Feed reader story');
  const created = await a.browser.post('/feed-reader', {name: 'Reader app'}, a.csrf);
  assert.equal(created.status, 200);
  const body = await created.text();
  const atom = dom(body, d => d.querySelector('#atom-url')!.getAttribute('href')!);
  const json = dom(body, d => d.querySelector('#json-url')!.getAttribute('href')!);
  const base = readConfig().publicBaseUrl;
  assert.ok(atom.startsWith(`${base}/feeds/`) && atom.endsWith('/editions.atom'));
  assert.ok(json.endsWith('/editions.json'));
  const token = new URL(atom).pathname.split('/')[2]!;
  const listed = await a.browser.get('/feed-reader');
  assert.doesNotMatch(listed, new RegExp(token), 'shown only once');
  assert.match(listed, /Reader app/);
  assert.match(listed, /Not read yet/);

  // The Atom feed works with the token and records last_used_at on /feed-reader.
  const feed = await a.app.request(new URL(atom).pathname);
  assert.equal(feed.status, 200);
  assert.match(await feed.text(), /Feed reader story/);
  assert.match(await a.browser.get('/feed-reader'), /Last read /);

  const id = (await sql<{id: string}>`select id from api_token where workspace_id=${a.workspaceId} and name='Reader app'`.execute(t.systemDb)).rows[0]!.id;
  assert.equal((await b.browser.post(`/feed-reader/${id}/revoke`, {}, b.csrf)).status, 404, 'IDOR');
  assert.equal((await a.app.request(new URL(atom).pathname)).status, 200);
  await assertCsrf(a.browser, a.csrf, ['/feed-reader', `/feed-reader/${id}/revoke`], {name: 'Stolen'});
  assert.equal((await sql`select id from api_token where name='Stolen'`.execute(t.systemDb)).rows.length, 0);
  const revoke = await a.browser.get(`/feed-reader/${id}/revoke`);
  assert.match(revoke, /<h1 class="page-title">Revoke this feed reader\?<\/h1>/);
  assert.match(revoke, /<dt>Reader<\/dt><dd>Reader app<\/dd>/);
  assert.equal((await a.browser.post(`/feed-reader/${id}/revoke`, {}, a.csrf)).status, 303);
  assert.match(await a.browser.get('/feed-reader'), /Revoked/);
  assert.equal((await a.app.request(new URL(atom).pathname)).status, 401);
  // A device token can't be revoked through the feed-reader door.
  const device = (await sql<{id: string}>`insert into api_token(user_id,workspace_id,name,scopes,token_hash) values(${a.userId},${a.workspaceId},'Device',array['ingest'],'synthetic-hash') returning id`.execute(t.systemDb)).rows[0]!.id;
  assert.equal((await a.browser.post(`/feed-reader/${device}/revoke`, {}, a.csrf)).status, 404);
  assert.equal((await a.browser.post('/feed-reader', {name: ''}, a.csrf)).status, 400);
});

test('the web reader makes feedback links relative; the stored HTML and the feeds keep absolute links', async () => {
  const a = await signedIn(t, 'Editions relative votes', {enrich: enrichFor(models.url)});
  const id = await edition(a.workspaceId, '2026-02-22', 'A story to vote on');
  const base = new URL(readConfig().publicBaseUrl).href.replace(/\/+$/, '');
  const foreign = 'https://other.example.test/f/abc.def';
  // Add links that must stay untouched: another origin, a non-token path, a query on the token.
  await sql`update edition set html = html || ${`<p><a href="${foreign}">x</a> <a href="${base}/f/abc.def/more">y</a> <a href="${base}/f/abc.def?x=1">z</a></p>`}
    where id = ${id}`.execute(t.systemDb);
  const stored = (await sql<{html: string}>`select html from edition where id=${id}`.execute(t.systemDb)).rows[0]!.html;
  const absolute = [...stored.matchAll(/href="([^"]*\/f\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)"/g)].map(m => m[1]!).filter(h => h.startsWith(`${base}/f/`));
  assert.ok(absolute.length >= 2, 'the stored edition has absolute vote links');
  const body = await a.browser.get(`/editions/${id}`);
  dom(body, document => {
    const hrefs = [...document.querySelectorAll('#edition a[href]')].map(a => a.getAttribute('href')!);
    for (const href of absolute) assert.ok(hrefs.includes(new URL(href).pathname), `${href} made relative`);
    assert.equal(hrefs.filter(h => h.startsWith(`${base}/f/`)).length, 2, 'only exact /f/<token> links are rewritten');
    assert.ok(hrefs.includes(foreign));
    assert.ok([...document.querySelectorAll('#edition a.vote')].every(a => a.getAttribute('rel') === 'noopener noreferrer'));
  });
  // Stored HTML is unchanged by viewing.
  assert.equal((await sql<{html: string}>`select html from edition where id=${id}`.execute(t.systemDb)).rows[0]!.html, stored);
});
