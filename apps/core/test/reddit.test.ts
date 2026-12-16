import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { ingestItemSchema } from '@lightcone-forest/schema';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { ingestPersonal } from '../src/ingest.ts';
import { withUserScope } from '../src/db/scope.ts';
import { loadWindowItems } from '../src/edition/window.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { sourceRows } from '../src/server/ui/sources.ts';
import { actualSections } from '../src/server/ui/settings.ts';
import { runArticleText } from '../src/enrich/article-text.ts';
import { runArticleSummary } from '../src/enrich/article-summary.ts';
import { runDiscussionSummary } from '../src/enrich/discussion-summary.ts';
import { fetchArticleGuarded } from '../src/enrich/ssrf.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { ingestSource } from '../src/ingest.ts';
let t:TestDb; let server:Server; let baseUrl:string; let modelCalls=0;
before(async()=>{
  t=await setupTestDb();
  server=createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{
    modelCalls++; const messages=JSON.parse(body).messages;
    const discussion=messages[0].content.includes('discussion');
    res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(discussion ? {
      narrative:'Captured readers discuss the garden experiment.',themes:['Soil'],pushback:'',corrections:'',
      quotes:[{author:'invented-by-model',text:'This garden experiment worked well in my small indoor greenhouse.',commentId:'c1'}],
    } : {summary:'The garden experiment uses captured text.',key_points:[],one_line:'A garden experiment.'})}}],usage:{prompt_tokens:5,completion_tokens:5}}));
  });});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve)); baseUrl=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
});
after(async()=>{if(server) await new Promise<void>(r=>server.close(()=>r()));if(t) await teardownTestDb(t);});
export function post(id='abc', overrides:Record<string,unknown>={}) {
  return {sourcePlatform:'reddit',sourceId:`t3_${id}`,type:'note',title:'Synthetic garden experiment',content:'A captured self post about growing seeds.',
    url:`https://www.reddit.com/r/FixtureGarden/comments/${id}/`,published:'2020-01-01T00:00:00.000Z',fetchedAt:'2020-01-01T00:00:00.000Z',
    capture:{kind:'post',subreddit:'FixtureGarden',capturedAt:'2026-12-10T00:00:00.000Z'},engagement:{score:10,comments:8},...overrides};
}
function comment(id:string,root='abc') {
  return {sourcePlatform:'reddit',sourceId:`t1_${id}`,type:'note',content:'This garden experiment worked well in my small indoor greenhouse.',
    capture:{kind:'comment',subreddit:'FixtureGarden',capturedAt:'2026-12-10T00:00:00.000Z'},thread:{root:`t3_${root}`,parent:`t3_${root}`},engagement:{score:1}};
}
const config=()=>{const c=readEnrichConfig();c.articleSummary={baseUrl,model:'fixture'};c.discussionSummary=c.articleSummary;c.embedding=c.articleSummary;c.waybackFallback=false;return c;};
test('Reddit validates ids, canonical permalinks, caps, integers, kinds, and strips author data at every level',()=>{
  const good=post(); assert.ok(ingestItemSchema.safeParse(good).success);
  for (const patch of [{sourceId:'t1_abc'},{url:'https://example.test/post'},{url:good.url+'slug/'},{url:good.url.replace('abc','def')},
    {title:'x'.repeat(301)},{content:'x'.repeat(8001)},{engagement:{score:1.5,comments:0}},{engagement:{score:1,comments:-1}},
    {capture:{...good.capture,kind:'unknown'}},{capture:{...good.capture,subreddit:'bad/name'}},{capture:{...good.capture,outboundUrl:'javascript:alert(1)'}}]) {
    assert.equal(ingestItemSchema.safeParse({...good,...patch}).success,false,JSON.stringify(patch).slice(0,150));
  }
  for (const patch of [{sourceId:'bad'},{thread:{root:'t1_abc',parent:'t3_abc'}},{thread:{root:'t3_abc',parent:'t3_other'}},{content:'x'.repeat(2001)}])
    assert.equal(ingestItemSchema.safeParse({...comment('one'),...patch}).success,false);
  const clean=ingestItemSchema.parse({...good,sourcePlatform:' reddit ',actor:'discard even malformed author',username:'private-fixture',raw:{username:'private-fixture'},
    capture:{...good.capture,author:'private-fixture'},engagement:{...good.engagement,username:'private-fixture'}});
  assert.ok(!JSON.stringify(clean).includes('private-fixture')); assert.ok(!('actor' in clean)); assert.ok(!('raw' in clean));
});
test('Reddit updates snapshots, keeps first capture, caps comments across batches and isolates workspaces',async()=>{
  const a=await createWorkspaceUser(t.systemDb,'Reddit snapshots','a'); const b=await createWorkspaceUser(t.systemDb,'Reddit isolated','b');
  const ingest=(items:unknown[])=>ingestPersonal({appDb:t.appDb,...a,items,deviceName:'Synthetic Firefox'});
  assert.equal((await ingest([{...post(),actor:{name:'private-fixture'},raw:{username:'private-fixture'}}])).accepted,1);
  const first=(await sql<{id:string;created_at:Date;fetched_at:Date;raw:unknown;actor:unknown}>`select * from item where source_item_id='t3_abc'`.execute(t.systemDb)).rows[0]!;
  assert.equal(first.actor,null);assert.ok(!JSON.stringify(first.raw).includes('private-fixture'));
  assert.equal((await ingest([post('abc',{title:'Updated snapshot',content:'Latest body',engagement:{score:25,comments:210}})])).updated,1);
  const updated=(await sql<{title:string;content_text:string;created_at:Date;fetched_at:Date;engagement:unknown}>`select * from item where id=${first.id}`.execute(t.systemDb)).rows[0]!;
  assert.equal(updated.title,'Updated snapshot');assert.equal(updated.content_text,'Latest body');assert.deepEqual(updated.created_at,first.created_at);assert.deepEqual(updated.fetched_at,first.fetched_at);
  assert.deepEqual(updated.engagement,{score:25,comments:210});
  assert.equal((await ingest(Array.from({length:199},(_,i)=>comment(i.toString(36))))).accepted,199);
  const batches=await Promise.all([ingest([comment('finala')]),ingest([comment('finalb')])]);
  assert.equal(batches.reduce((n,b)=>n+b.accepted,0),1);assert.equal(batches.reduce((n,b)=>n+b.rejected,0),1);
  assert.equal((await ingest([comment('0')])).updated,1);
  const day=new Date().toISOString().slice(0,10);
  assert.equal((await loadWindowItems(t.systemDb,a.workspaceId,day,'UTC')).length,1);
  assert.equal((await loadWindowItems(t.systemDb,a.workspaceId,'2020-01-01','UTC')).length,0);
  assert.equal((await loadWindowItems(t.systemDb,b.workspaceId,day,'UTC')).length,0);
  assert.equal((await withUserScope(t.appDb,b.userId,b.workspaceId,db=>sql`select * from item`.execute(db))).rows.length,0);
  const sources=await sourceRows(t.systemDb,a.workspaceId);assert.deepEqual(actualSections(sources),['Reddit']);assert.equal(sources[0]!.items,'1');assert.equal(sources[0]!.last_device,'Synthetic Firefox');
});
test('article guard refuses Reddit hosts, subdomains, trailing dots and redirects before DNS or fetch',async()=>{
  for (const host of ['reddit.com','www.reddit.com','redd.it','i.redd.it','v.redd.it','preview.redd.it','redditmedia.com','redditstatic.com','redditinc.com','www.reddit.com.']) {
    await assert.rejects(fetchArticleGuarded(`https://${host}/`,{resolveFn:async()=>{throw new Error('unexpected DNS');},fetchFn:async()=>{throw new Error('unexpected fetch');}}),/blocked hostname/);
  }
  let calls=0;
  await assert.rejects(fetchArticleGuarded('https://example.test/article',{resolveFn:async()=>[{address:'93.184.216.34',family:4}],fetchFn:async()=>{
    calls++;return new Response(null,{status:302,headers:{location:'https://www.reddit.com/'}});
  }}),/blocked hostname/);assert.equal(calls,1);
});
test('self-post and captured discussion summaries use only the model endpoint and render anonymous quotes with no shared theme writes',async()=>{
  const a=await createWorkspaceUser(t.systemDb,'Reddit enrichment','a');
  await ingestPersonal({appDb:t.appDb,...a,items:[post('self'),...Array.from({length:5},(_,i)=>comment(`e${i}`,'self'))]});
  const id=(await sql<{id:string}>`select id from item where source_item_id='t3_self'`.execute(t.systemDb)).rows[0]!.id;
  const before=modelCalls;
  assert.equal(await runArticleText(t.systemDb,id,config()),'done');assert.equal(modelCalls,before);
  assert.equal(await runArticleSummary(t.systemDb,id,config()),'done');
  assert.equal(await runDiscussionSummary(t.systemDb,id,config()),'done');assert.equal(modelCalls,before+2);
  const day=new Date().toISOString().slice(0,10);
  const result=await buildEditionForWorkspace(t.systemDb,a.workspaceId,day,{dryRun:false,waitMs:0,linkSecret:'fixture',publicBaseUrl:'http://127.0.0.1',enrichConfig:config()});
  assert.ok(result);assert.equal(result.storyCount,1);
  const edition=(await sql<{html:string}>`select html from edition where id=${result.editionId}`.execute(t.systemDb)).rows[0]!;
  assert.match(edition.html,/Reddit/);assert.match(edition.html,/a commenter/);assert.match(edition.html,/comments\/self\/_\/e0\//);assert.doesNotMatch(edition.html,/invented-by-model/);
  assert.equal((await sql`select * from theme_embedding`.execute(t.systemDb)).rows.length,0);
  assert.equal(modelCalls,before+2);
});
test('Reddit engagement ranks posts and an outbound URL dedupes across sections',async()=>{
  const a=await createWorkspaceUser(t.systemDb,'Reddit edition','a');const day=new Date().toISOString().slice(0,10);
  const link=post('link',{capture:{...post().capture,outboundUrl:'https://example.test/story'}});
  await ingestPersonal({appDb:t.appDb,...a,items:[post('low',{engagement:{score:-3,comments:0}}),post('high',{engagement:{score:50,comments:40}}),link]});
  const feed=await addFeed(t.systemDb,a.workspaceId,'https://example.test/feed',{folder:'Science'});
  await ingestSource(t.systemDb,feed,[{sourcePlatform:'rss',sourceId:'same',type:'article',title:'Same story',url:'https://example.test/story',published:new Date().toISOString()}]);
  const result=await buildEditionForWorkspace(t.systemDb,a.workspaceId,day,{waitMs:0,linkSecret:'fixture',publicBaseUrl:'http://127.0.0.1',enrichConfig:config()});
  const row=(await sql<{trace:{dedupeHits:number;stories:Array<{sourceItemId:string;features:{sectionPercentile:number};decision:string}>};html:string}>`select trace,html from edition where id=${result!.editionId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.trace.dedupeHits,1);assert.equal(result!.storyCount,3);
  const high=row.trace.stories.find(s=>s.sourceItemId==='t3_high')!;const low=row.trace.stories.find(s=>s.sourceItemId==='t3_low')!;
  assert.ok(high.features.sectionPercentile>low.features.sectionPercentile);assert.equal(high.decision,'brief');assert.match(row.html,/Reddit/);
});
