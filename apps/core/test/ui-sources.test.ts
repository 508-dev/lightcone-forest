import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { createSystemActions } from '../src/server/ui/system-actions.ts';
import { discoverFeeds } from '../src/feeds/discover.ts';
import type { SsrfDeps } from '../src/enrich/ssrf.ts';
import { JSDOM } from 'jsdom';
import { Browser, field } from './ui-helpers.ts';

let t: TestDb; let fetches=0;
const deps: SsrfDeps = {
  resolveFn: async () => [{address:'93.184.216.34',family:4}],
  fetchFn: async input => {
    fetches++;
    if (new URL(input).pathname==='/website') return new Response('<link rel="alternate" type="application/rss+xml" href="/feed"><link rel="alternate" type="application/feed+json" href="/private?token=synthetic-secret">',{headers:{'content-type':'text/html'}});
    return new Response('<rss><channel><title>Fixture feed</title><link>https://example.test/</link><item><guid>one</guid><title>Fixture item</title></item></channel></rss>',{headers:{'content-type':'application/rss+xml'}});
  },
};
before(async()=>{t=await setupTestDb();});
after(async()=>{if(t) await teardownTestDb(t);});
async function fixture(name: string) {
  const ws=await createWorkspaceUser(t.systemDb,name,'reader');
  const token=await withSystem(t.systemDb,db=>inviteUser(db,ws.slug,`${ws.slug}@example.test`));
  const auth=createLoginAuth(t.systemDb); const result=await auth.finishSetup(token,'synthetic fixture password');
  if(typeof result==='string') throw new Error(result);
  const app=createApp({config:readConfig(),appDb:t.appDb,systemDb:t.systemDb},deps);
  const browser=new Browser(app);browser.cookies.set('lf_session',result.token);
  return {...ws,browser,session:result.session,actions:createSystemActions(t.appDb,t.systemDb,deps)};
}

test('workspace isolation rejects crafted personal and unsubscribed shared source IDs',async()=>{
  const a=await fixture('UI source A');const b=await fixture('UI source B');
  const privateId=await a.actions.add(a.session,'https://example.test/private?token=synthetic-private');
  const sharedId=await a.actions.add(a.session,'https://example.test/shared');
  const csrf=field(await b.browser.get('/sources'),'csrf');const before=fetches;
  for(const id of [privateId,sharedId]) for(const action of ['fetch','move','unsubscribe']) {
    assert.equal((await b.browser.post(`/sources/${id}/${action}`,{folder:'Stolen',workspace:a.workspaceId},csrf)).status,404);
  }
  assert.equal(fetches,before);
  const html=await b.browser.get('/sources');assert.doesNotMatch(html,/synthetic-private|\/private/);
  assert.equal((await b.browser.request(`/sources/${privateId}/unsubscribe`)).status,404);
});

test('discovery offers choices, masks secrets and forces personal; add fetches inline',async()=>{
  const a=await fixture('UI discovery');let page=await a.browser.get('/sources');
  const start=fetches;
  const discovered=await a.browser.post('/sources/discover',{url:'https://example.test/website'},field(page,'csrf'));
  assert.equal(discovered.headers.get('location'),'/sources/add');assert.equal(fetches,start+1);
  page=await a.browser.get('/sources/add');assert.match(page,/checked disabled/);assert.doesNotMatch(page,/synthetic-secret/);
  const added=await a.browser.post('/sources/add',{choice:'1',folder:'Science'},field(page,'csrf'));
  assert.equal(added.status,303);page=await a.browser.get('/sources');assert.match(page,/Fetch complete/);assert.doesNotMatch(page,/synthetic-secret/);
  const row=(await sql<{scope:string}>`select s.scope from source s join subscription sub on sub.source_id=s.id where sub.workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.scope,'personal');assert.equal(fetches,start+2);
});

test('fetch-now limit is global per source and respects Retry-After; a reader may retry through our own backoff',async()=>{
  const a=await fixture('UI polling A');const b=await fixture('UI polling B');
  const aId=await a.actions.add(a.session,'https://example.test/global');const bId=await b.actions.add(b.session,'https://example.test/global');
  const start=fetches;
  const results=await Promise.all([a.actions.fetch(a.session,aId),b.actions.fetch(b.session,bId)]);
  assert.equal(fetches,start+1);assert.ok(results.some(r=>r.includes('five minutes')));
  // The server's Retry-After (a 429) is honoured.
  await sql`update source set ui_last_fetch_at=now()-interval '6 minutes',config=config||'{"consecutiveErrors":1,"lastStatus":429,"nextPollAt":"2099-01-01T00:00:00Z"}'::jsonb
    where config->>'url'='https://example.test/global'`.execute(t.systemDb);
  assert.match(await a.actions.fetch(a.session,aId),/deferred/);assert.equal(fetches,start+1);
  // Our own exponential backoff and dead status are not: "Try again now" checks the feed, still at most every five minutes.
  await sql`update source set ui_last_fetch_at=now()-interval '6 minutes',config=config||'{"consecutiveErrors":10,"lastStatus":503,"dead":true,"nextPollAt":"2099-01-01T00:00:00Z"}'::jsonb
    where config->>'url'='https://example.test/global'`.execute(t.systemDb);
  assert.match(await a.actions.fetch(a.session,aId),/Fetch complete/);assert.equal(fetches,start+2);
  const revived=(await sql<{config:{dead:boolean;consecutiveErrors:number;lastSuccessAt?:string}}>`select config from source where config->>'url'='https://example.test/global'`.execute(t.systemDb)).rows[0]!.config;
  assert.equal(revived.dead,false);assert.equal(revived.consecutiveErrors,0);assert.ok(revived.lastSuccessAt);
  assert.match(await a.actions.fetch(a.session,aId),/five minutes/);assert.equal(fetches,start+2);
});

test('fetch now reports host deferral without spending its fetch claim', async () => {
  const { noteHostResponse } = await import('../src/enrich/host-limit.ts');
  const a = await fixture('UI deferred feed');
  const id = await a.actions.add(a.session,'https://ui-deferred.example/feed',{title:'Deferred feed'});
  const before = fetches;
  noteHostResponse('ui-deferred.example',503,'60');
  const message = await a.actions.fetch(a.session,id);
  assert.match(message,/Fetch deferred: host temporarily paused\. Next try/);
  assert.equal(fetches,before);
  const row=(await sql<{ui_last_fetch_at:Date|null}>`select ui_last_fetch_at from source where config->>'url'='https://ui-deferred.example/feed'`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.ui_last_fetch_at,null);
  assert.match(await a.browser.get('/sources'),/Deferred.*host temporarily paused/);
});

test('Sources & feeds shows each feed\'s health in plain words, with in-place Try again and a confirmed Unsubscribe',async()=>{
  const a=await fixture('UI health');
  const id=await a.actions.add(a.session,'https://example.test/health',{title:'Health feed'});
  await sql`update source set config=config||${JSON.stringify({lastPollAt:'2026-12-01T10:00:00Z',lastSuccessAt:'2026-11-30T10:00:00Z',
    consecutiveErrors:3,lastStatus:null,lastError:'timed out',lastErrorAt:'2026-12-01T10:00:00Z',nextPollAt:'2026-12-01T10:08:00Z'})}::jsonb
    where config->>'url'='https://example.test/health'`.execute(t.systemDb);
  const page=await a.browser.get('/sources');
  const article=page.slice(page.indexOf('Health feed'));
  const text=article.replace(/<[^>]+>/g,'').replace(/\s+/g,' ');
  assert.match(text,/Failing: 3 failures in a row\. Next retry 1 December, 10:08 UTC/);
  assert.match(text,/Last success: .*30 November, 10:00 UTC/);
  assert.match(text,/Last error: timed out \(/);
  assert.match(article,new RegExp(`action="/sources/${id}/fetch">.*<button class="btn btn--text btn--sm" aria-label="Try again now [^"]*">Try again now</button>`));
  assert.match(article,new RegExp(`<a class="btn btn--danger btn--sm" aria-label="Unsubscribe [^"]*" data-confirm href="/sources/${id}/unsubscribe">Unsubscribe</a>`));
  assert.match(article,/<strong>Failing<\/strong>: 3 failures in a row/);
  await sql`update source set config=config||'{"dead":true,"lastError":"gone (410)","consecutiveErrors":4}'::jsonb where config->>'url'='https://example.test/health'`.execute(t.systemDb);
  const dead=(await a.browser.get('/sources')).replace(/<[^>]+>/g,'').replace(/\s+/g,' ');
  assert.match(dead,/Dead: no longer fetched automatically after the server said the feed is gone\. Try again now to check it\./);
  assert.match(dead,/Last error: gone \(410\)/);
  // A healthy feed shows no stale error.
  await sql`update source set config=config||'{"dead":false,"consecutiveErrors":0}'::jsonb where config->>'url'='https://example.test/health'`.execute(t.systemDb);
  const ok=(await a.browser.get('/sources')).replace(/<[^>]+>/g,'').replace(/\s+/g,' ');
  assert.match(ok,/Working\./);assert.doesNotMatch(ok,/Last error/);
});

test('move, rename, order, soft unsubscribe, and resubscribe',async()=>{
  const a=await fixture('UI organize');
  const id=await a.actions.add(a.session,'https://example.test/organize',{folder:'First',folderOrder:0,title:'Org feed'});
  await a.actions.add(a.session,'https://example.test/organize-two',{folder:'Second',folderOrder:1});
  const csrf=field(await a.browser.get('/sources'),'csrf');
  await a.browser.post('/sources/folders/order',{folder:'Second',direction:'up'},csrf);
  let html=await a.browser.get('/sources');assert.ok(html.indexOf('>Second</h3>')<html.indexOf('>First</h3>'));
  await a.browser.post(`/sources/${id}/move`,{folder:'Second'},csrf);
  await a.browser.post('/sources/folders/rename',{folder:'Second',name:'Renamed'},csrf);
  assert.match(await a.browser.get('/sources'),/>Renamed<\/h3>/);
  const confirm = await a.browser.get(`/sources/${id}/unsubscribe`);
  assert.equal((await a.browser.request(`/sources/${id}/unsubscribe`)).status,200);
  assert.match(confirm, /<h1 class="page-title">Unsubscribe from this feed\?<\/h1>/);
  assert.match(confirm, /<dt>Feed<\/dt><dd>Org feed<\/dd>/);
  assert.equal((confirm.match(/class="btn btn--danger"/g) ?? []).length, 1);
  assert.match(confirm, /href="\/sources">Keep subscription<\/a>/);
  await a.browser.post(`/sources/${id}/unsubscribe`,{},csrf);
  assert.equal((await a.browser.post(`/sources/${id}/fetch`,{},csrf)).status,404);
  await a.browser.post(`/sources/${id}/resubscribe`,{},csrf);
  assert.equal((await a.browser.request(`/sources/${id}/unsubscribe`)).status,200);
});

test('a slow poll holds no subscription or source row lock',async()=>{
  const a=await fixture('UI short claim');
  const id=await a.actions.add(a.session,'https://example.test/slow');
  let started!:()=>void;let release!:()=>void;
  const ready=new Promise<void>(resolve=>{started=resolve;});
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const actions=createSystemActions(t.appDb,t.systemDb,{...deps,fetchFn:async(input,init)=>{
    started();await gate;return deps.fetchFn!(input,init);
  }});
  const polling=actions.fetch(a.session,id);
  try {
    await ready;
    await withSystem(t.systemDb,async db=>{
      await sql`select id from subscription where id=${id} for update nowait`.execute(db);
      await sql`select id from source where id=(select source_id from subscription where id=${id}) for update nowait`.execute(db);
    });
    assert.match(await actions.fetch(a.session,id),/five minutes/);
  } finally {release();await polling;}
});

test('OPML import reports new, existing, personal and failed entries; malformed and oversized rejected',async()=>{
  const a=await fixture('UI import');
  const csrf=field(await a.browser.get('/sources'),'csrf');
  const xml='<opml><body><outline text="One" xmlUrl="https://example.test/opml"/><outline text="Secret" xmlUrl="https://example.test/opml?token=fixture"/><outline text="Broken" xmlUrl="file:///invalid"/></body></opml>';
  const upload=async(content:string)=>{const form=new FormData();form.set('csrf',csrf);form.set('opml',new File([content],'feeds.opml'));return a.browser.request('/sources/import',{method:'POST',headers:{origin:a.browser.origin},body:form});};
  assert.equal((await upload(xml)).headers.get('location'),'/sources/import');
  let html=await a.browser.get('/sources/import');assert.match(html,/New subscription/);assert.match(html,/detected as personal/);assert.match(html,/Failed:/);
  await upload(xml);assert.match(await a.browser.get('/sources/import'),/Already subscribed/);
  await upload('<opml>');html=await a.browser.get('/sources');assert.match(html,/not a valid OPML/);assert.match(html,/aria-invalid="true"/);
  const tooLarge=await upload('x'.repeat(1024*1024+1));assert.equal(tooLarge.status,303);assert.match(await a.browser.get('/sources'),/no larger than 1 MB/);
});

test('SSRF refusal is friendly, discovery caps at 2 MB, and feed text escapes',async()=>{
  const a=await fixture('UI safe text');const csrf=field(await a.browser.get('/sources'),'csrf');
  const start=fetches;await a.browser.post('/sources/discover',{url:'http://127.0.0.1/private'},csrf);
  const rejected=await a.browser.get('/sources');assert.match(rejected,/private network addresses are refused/);assert.doesNotMatch(rejected,/Error:|at .*\.ts/);assert.equal(fetches,start);
  await assert.rejects(discoverFeeds('https://example.test/large',{...deps,fetchFn:async()=>new Response('x'.repeat(2*1024*1024+1))}),/body exceeds/);
  await a.actions.add(a.session,'https://example.test/escaped',{title:'<img src=x onerror=alert(1)>'});
  await sql`update source set config=config||${JSON.stringify({lastError:'<script>bad</script>',consecutiveErrors:1})}::jsonb where config->>'url'='https://example.test/escaped'`.execute(t.systemDb);
  const page=await a.browser.get('/sources');assert.match(page,/&lt;img/);assert.match(page,/&lt;script&gt;/);assert.doesNotMatch(page,/<script(?! type="module" src="\/static\/app.js")|<img/);
});

test('Sources leads with the reader\'s feeds, badges health and keeps setup folded', async () => {
  const a = await fixture('UI compact sources');
  const id = await a.actions.add(a.session, 'https://example.test/compact', { title: 'Compact feed', folder: 'Reading' });
  await sql`update source set config=config||'{"lastPollAt":"2026-12-01T10:00:00Z","lastSuccessAt":"2026-12-01T10:00:00Z","consecutiveErrors":0}'::jsonb
    where id=(select source_id from subscription where id=${id})`.execute(t.systemDb);
  const page = await a.browser.get('/sources');
  assert.ok(page.indexOf('>Reading</h3>') < page.indexOf('id="starter-packs"'), 'feeds come before starter packs');
  assert.match(page, /class="manage-row feed-row"/);
  assert.match(page, /class="badge badge--done">Working<\/span>/);
  assert.match(page, new RegExp(`action="/sources/${id}/fetch">.*aria-label="Fetch now Compact feed">Fetch now<\/button>`));
  assert.match(page, /<details class="disclosure"[^>]*><summary>Browse starter packs<\/summary>/);
});

test('Sources is the title, Feeds is a section inside, and folders live in one manager', async () => {
  const a = await fixture('UI source structure');
  const page = await a.browser.get('/sources');
  const doc = new JSDOM(page).window.document;
  assert.equal(doc.querySelector('h1.page-title')?.textContent, 'Sources');
  assert.equal(doc.querySelector('#feeds > h2')?.textContent, 'Feeds');
  assert.match(doc.querySelector('.source-scope-note')?.textContent ?? '', /Shared feeds are fetched once for every reader, personal ones only for you\./);
  assert.deepEqual([...doc.querySelectorAll('nav[aria-label="Sources"] a')].map(a => a.textContent), ['Feeds', 'Social', 'Newsletters']);
  assert.equal(doc.querySelectorAll('.folder-manager').length, 0, 'no folder manager without folders');
  await a.actions.add(a.session, 'https://example.test/structure-one', { title: 'Structure one', folder: 'Alpha', folderOrder: 0 });
  await a.actions.add(a.session, 'https://example.test/structure-two', { title: 'Structure two', folder: 'Beta', folderOrder: 1 });
  const populated = new JSDOM(await a.browser.get('/sources')).window.document;
  assert.equal(populated.querySelectorAll('.folder-manager').length, 1, 'one folder manager control');
  assert.equal(populated.querySelectorAll('.folder-manager summary').length, 1);
  assert.equal([...populated.querySelectorAll('.folder-manager summary')].map(s => s.textContent).join(), 'Manage folders');
  assert.equal(populated.querySelectorAll('.folder-disclosure').length, 0, 'no per-folder manage row');
  assert.equal(populated.querySelectorAll('.folder-manager__item').length, 2);
  assert.doesNotMatch(populated.body.textContent ?? '', /Manage folder(?!s)/);
  const note = populated.querySelector('.source-scope-note')!;
  const manager = populated.querySelector('.folder-manager')!;
  const firstFolder = populated.querySelector('.feed-group')!;
  assert.ok(note.compareDocumentPosition(manager) & 4, 'Manage folders comes directly under the Shared/Personal line');
  assert.ok(manager.compareDocumentPosition(firstFolder) & 4, 'Manage folders sits above the first folder');
});

test('empty Sources leads with starter packs, hides Export, and puts Add a feed after packs (F13)', async () => {
  const a = await fixture('UI empty sources order');
  const page = await a.browser.get('/sources');
  const doc = new JSDOM(page).window.document;
  assert.equal(doc.querySelector('h1.page-title')?.textContent, 'Sources');
  assert.equal(doc.querySelector('#feeds > h2')?.textContent, 'Feeds');
  assert.ok(doc.querySelector('#starter-packs'), 'starter packs are shown');
  assert.ok(doc.querySelector('#add-feed'), 'add a feed is shown');
  assert.ok(doc.querySelector('#starter-packs')!.compareDocumentPosition(doc.querySelector('#add-feed')!) & 4, 'starter packs come before Add a feed');
  assert.equal(doc.querySelector('#export-opml'), null, 'no Export when there is nothing to export');
  assert.doesNotMatch(doc.querySelector('#opml-panel')?.textContent ?? '', /Export OPML/);
  assert.match(doc.querySelector('#opml-panel h3')?.textContent ?? '', /Import OPML/);
});

test('Sources puts Add a feed first, files OPML under Add more sources, and summarises feeds needing attention', async () => {
  const a = await fixture('UI review sources');
  const failing = await a.actions.add(a.session, 'https://example.test/review-broken', { title: 'Broken feed' });
  const dead = await a.actions.add(a.session, 'https://example.test/review-gone', { title: 'Gone feed' });
  await sql`update source set config=config||${JSON.stringify({ consecutiveErrors: 2, lastError: 'timed out' })}::jsonb
    where id=(select source_id from subscription where id=${failing})`.execute(t.systemDb);
  await sql`update source set config=config||${JSON.stringify({ dead: true, lastError: 'gone (410)', consecutiveErrors: 4 })}::jsonb
    where id=(select source_id from subscription where id=${dead})`.execute(t.systemDb);
  const page = await a.browser.get('/sources');
  const doc = new JSDOM(page).window.document;
  const addFeed = doc.querySelector('#add-feed')!;
  assert.match(addFeed.textContent ?? '', /Add a feed/);
  assert.ok(addFeed.compareDocumentPosition(doc.querySelector('.feed-row')!) & 4, 'Add a feed comes before the feed rows');
  const attention = doc.querySelector('.source-attention')!;
  assert.match(attention.textContent ?? '', /2 feeds need attention/);
  assert.match(attention.textContent ?? '', /Broken feed: 2 failures in a row \(timed out\)/);
  assert.match(attention.textContent ?? '', /Gone feed: the server said the feed is gone/);
  const more = doc.querySelector('#add-more')!;
  assert.match(more.querySelector('h2')?.textContent ?? '', /Add more sources/);
  assert.ok(more.querySelector('#starter-packs'), 'starter packs live under Add more sources');
  assert.ok(more.querySelector('#opml-panel'), 'OPML lives under Add more sources');
  assert.equal(more.querySelector('#starter-packs #opml-panel'), null, 'OPML is not filed inside starter packs');
  assert.equal(more.querySelector('#opml-panel #starter-packs'), null);
  assert.match(more.querySelector('#opml-panel')?.textContent ?? '', /Import and export OPML/);
});
