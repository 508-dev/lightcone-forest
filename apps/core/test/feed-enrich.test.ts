import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { ingestSource, upsertItem } from '../src/ingest.ts';
import { loadWindowItems } from '../src/edition/window.ts';
import { setSetting } from '../src/edition/settings.ts';
import { enrichWindow } from '../src/feeds/enrich.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
let t:TestDb; let server:Server; let port:number; const calls:string[]=[];
before(async()=>{
  t=await setupTestDb();
  server=createServer((req,res)=>{let body='';req.on('data',b=>{body+=b;});req.on('end',()=>{
    calls.push(req.url!);const parsed=JSON.parse(body);res.setHeader('content-type','application/json');
    res.end(JSON.stringify(req.url?.endsWith('/embeddings') ? {data:[parsed.input].flat().map(()=>({embedding:[1,0,0]}))} :
      {choices:[{message:{content:JSON.stringify({summary:'An informative summary.',key_points:['A key point'],one_line:'The gist.'})}}],usage:{prompt_tokens:10,completion_tokens:5}}));
  });});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));port=(server.address() as {port:number}).port;
 });
test('social posts are embedded together', async()=>{
 const a=await createWorkspaceUser(t.systemDb,'Social batching','a');
 const source=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
   values ('capture','mastodon','social-batches','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
 for(let i=0;i<5;i++) await upsertItem(t.systemDb,source,a.workspaceId,{sourcePlatform:'mastodon',sourceId:`post-${i}`,type:'note',
   content:`Social post ${i}`,actor:{id:'a',handle:'reader.example.test'},raw:{social:{links:[],visibility:'public'}}},{});
 await sql`update item set created_at='2026-12-10T12:00:00Z' where source_id=${source}`.execute(t.systemDb);
 const config=readEnrichConfig();config.embedding={baseUrl:`http://127.0.0.1:${port}`,model:'mock'};config.embeddingBatchSize=2;
 const before=calls.length;
 const results=await enrichWindow(t.systemDb,a.workspaceId,'2026-12-10',config);
 assert.equal(results.length,5);assert.ok(results.every(r=>r.social&&r.embedding==='done'));
 assert.equal(calls.slice(before).filter(path=>path.endsWith('/embeddings')).length,3);
});
after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await teardownTestDb(t);});
test('timezone window, undated first-seen fallback, own feed content and email summary without link fetch',async()=>{
 calls.length=0;
 const a=await createWorkspaceUser(t.systemDb,'Window','a');
 await setSetting(t.systemDb,a.workspaceId,'edition.timezone','Asia/Kolkata');
 await assert.rejects(setSetting(t.systemDb,a.workspaceId,'edition.timezone','Nonsense/Zone'));
 const feed=await addFeed(t.systemDb,a.workspaceId,'https://example.test/feed');
 const mail=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id) values ('imap','email','mail','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
 await ingestSource(t.systemDb,feed,[
  {sourcePlatform:'rss',sourceId:'in',type:'article',content:'word '.repeat(151),url:'http://127.0.0.1:1/never',published:'2026-12-09T18:30:00.000Z'},
  {sourcePlatform:'rss',sourceId:'before',type:'article',published:'2026-12-09T18:29:59.999Z'},
  {sourcePlatform:'rss',sourceId:'out',type:'article',published:'2026-12-10T18:30:00.000Z'},
  {sourcePlatform:'rss',sourceId:'undated',type:'article',content:'word '.repeat(151),fetchedAt:'2026-12-10T01:00:00.000Z'}]);
 await ingestSource(t.systemDb,mail,[{sourcePlatform:'email',sourceId:'mail',type:'article',content:'Newsletter essay.',url:'http://127.0.0.1:1/unsubscribe',published:'2026-12-10T03:00:00.000Z'}]);
 assert.deepEqual((await loadWindowItems(t.systemDb,a.workspaceId,'2026-12-10','Asia/Kolkata')).map(i=>i.source_item_id).sort(),['in','mail','undated']);
 const config=readEnrichConfig();config.waybackFallback=false;
 config.articleSummary={baseUrl:`http://127.0.0.1:${port}`,model:'mock'};config.embedding=config.articleSummary;
 const results=await enrichWindow(t.systemDb,a.workspaceId,'2026-12-10',config);
 assert.equal(results.length,3);assert.ok(results.every(r=>r.summary==='done'&&r.embedding==='done'));
  assert.equal(calls.length,5);
  assert.equal(calls.filter(path => path.endsWith('/embeddings')).length,2, 'shared and personal items are batched separately');
 assert.equal((await sql`select * from enrichment where kind='discussion_summary'`.execute(t.systemDb)).rows.length,0);
 assert.equal((await sql`select * from enrichment e join item i on i.id=e.item_id where i.source_platform='email' and e.kind='article_text'`.execute(t.systemDb)).rows.length,0);
});
