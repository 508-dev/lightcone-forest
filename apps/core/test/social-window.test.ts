import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb, type Fixture } from './helpers.ts';
import { withUserScope } from '../src/db/scope.ts';
import { upsertItem } from '../src/ingest.ts';
import { loadWindowItems } from '../src/edition/window.ts';
import { loadSocialWindow } from '../src/social/window.ts';
import { runArticleText } from '../src/enrich/article-text.ts';
import { runStoryEmbedding, ensureThemeEmbeddings } from '../src/enrich/embedding.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
let t:TestDb,a:Fixture,b:Fixture,server:Server,port:number;
const inputs:string[]=[];
before(async()=> {
  t=await setupTestDb();a=await createWorkspaceUser(t.systemDb,'Social window A','alice');b=await createWorkspaceUser(t.systemDb,'Social window B','bob');
  server=createServer(async(req,res)=> {let body='';for await(const chunk of req)body+=chunk;inputs.push(body);res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{embedding:[0.1,0.2,0.3]}]}));});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));port=(server.address() as {port:number}).port;
});
after(async()=>{if(server)await new Promise<void>(r=>server.close(()=>r()));if(t)await teardownTestDb(t);});
test('social window uses first-seen time, canonical links and privacy; edition and preview exclude social',async()=> {
  const source=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
    values ('capture','mastodon','social-window','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const data={uri:'https://social.example.test/users/alice/statuses/1',links:['http://article.example.test/story/?utm_source=social#part'],
    external:{url:'https://article.example.test/story',title:'Saved link title',description:'Description'},
    mediaDescriptions:['An invented diagram'],languages:['en'],labels:[],visibility:'private',sensitive:false,spoilerText:'Content warning',
    quote:{uri:'https://social.example.test/users/bob/statuses/2'},reply:{parent:'https://social.example.test/api/v1/statuses/3'}};
  await upsertItem(t.systemDb,source,a.workspaceId,{sourcePlatform:'mastodon',sourceId:data.uri,type:'note',
    content:'Private social sample',published:'2020-01-01T00:00:00Z',actor:{id:'1',handle:'alice.example.test'},raw:{social:data}},{});
  const id=(await sql<{id:string}>`update item set created_at='2026-12-12T20:00:00Z' where source_id=${source} returning id`.execute(t.systemDb)).rows[0]!.id;
  assert.equal((await loadSocialWindow(t.systemDb,a.workspaceId,'2026-12-12','UTC')).length,1);
  const window=await loadSocialWindow(t.systemDb,a.workspaceId,'2026-12-13','Asia/Kolkata');
  assert.deepEqual(window[0]!.links,['https://article.example.test/story']);
  assert.deepEqual(window[0]!.flags,{private:true,sensitive:true,quote:true,reply:true});
  assert.equal(window[0]!.author.handle,'alice.example.test');
  assert.equal((await loadSocialWindow(t.systemDb,b.workspaceId,'2026-12-12','UTC')).length,0);
  assert.equal((await withUserScope(t.appDb,b.userId,b.workspaceId,db=>loadSocialWindow(db,a.workspaceId,'2026-12-12','UTC'))).length,0);
  assert.equal((await loadWindowItems(t.systemDb,a.workspaceId,'2026-12-12','UTC')).length,0);
  const config=readEnrichConfig();config.embedding={...config.embedding,baseUrl:`http://127.0.0.1:${port}`,model:"test-embedding"};
  assert.equal(await runArticleText(t.systemDb,id,config),'skipped');assert.equal(inputs.length,0);
  assert.equal(await runStoryEmbedding(t.systemDb,id,config),'done');
  assert.match(inputs[0]!,/Private social sample/);assert.match(inputs[0]!,/Saved link title/);
  assert.equal(await runStoryEmbedding(t.systemDb,id,config),'skipped');assert.equal(inputs.length,1);
  assert.equal((await ensureThemeEmbeddings(t.systemDb,['Private social sample'],config)).size,0);
  assert.equal((await sql`select * from theme_embedding`.execute(t.systemDb)).rows.length,0);
  assert.equal((await sql`select * from llm_usage where workspace_id is null`.execute(t.systemDb)).rows.length,0);
  const options={dryRun:true,waitMs:0,linkSecret:'',publicBaseUrl:'',enrichConfig:config};
  assert.equal(await buildEditionForWorkspace(t.systemDb,a.workspaceId,'2026-12-12',options),null);
  const news=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
    values ('imap','email','newsletter-window','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  await upsertItem(t.systemDb,news,a.workspaceId,{sourcePlatform:'email',sourceId:'synthetic-issue',type:'article',title:'Newsletter sample',published:'2026-12-12T12:00:00Z'},{});
  const preview=await buildEditionForWorkspace(t.systemDb,a.workspaceId,'2026-12-12',options);
  assert.equal(preview?.storyCount,1);assert.doesNotMatch(preview?.html??'',/Private social sample|Mastodon|Bluesky/);
  assert.equal((await sql`select * from edition`.execute(t.systemDb)).rows.length,0);
});
