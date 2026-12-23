import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {sql} from 'kysely';
import {setupTestDb,teardownTestDb,createWorkspaceUser,type TestDb} from './helpers.ts';
import {addFeed} from '../src/feeds/admin.ts';
import {ingestSource} from '../src/ingest.ts';
import {insertEnrichment} from '../src/enrich/db.ts';
import {readEnrichConfig} from '../src/enrich/config.ts';
import {buildEditionForWorkspace} from '../src/edition/build.ts';
import {setSetting} from '../src/edition/settings.ts';
import {renderedWords} from '../src/edition/render.ts';
let t:TestDb;
before(async()=>{t=await setupTestDb();});after(async()=>{await teardownTestDb(t);});
test('feed/newsletter edition without HN dedupes, picks highest section, respects total budget and isolates owners',async()=>{
 const a=await createWorkspaceUser(t.systemDb,'V2 A','a');const b=await createWorkspaceUser(t.systemDb,'V2 B','b');
 const one=await addFeed(t.systemDb,a.workspaceId,'https://example.test/one',{folder:'Science',title:'First',folderOrder:0});
 const two=await addFeed(t.systemDb,a.workspaceId,'https://example.test/two',{folder:'Culture',title:'Second',folderOrder:1});
 const mail=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id) values ('imap','email','mail','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
 for(const [source,platform,prefix] of [[one,'rss','a'],[two,'rss','b'],[mail,'email','m']]){
  await ingestSource(t.systemDb,source!,Array.from({length:4},(_,i)=>({sourcePlatform:platform,sourceId:`${prefix}${i}`,type:'article',title:`${prefix} title ${i}`,
   url:i===0&&platform==='rss'?'https://example.test/same?utm_source='+prefix:`https://example.test/${prefix}${i}`,
   published:'2026-12-10T04:00:00.000Z'})));
 }
 const ids=(await sql<{id:string}>`select id from item`.execute(t.systemDb)).rows;
 for(const {id} of ids) await insertEnrichment(t.systemDb,{itemId:id,kind:'article_summary',inputHash:'h',promptVersion:'v3',model:'mock',status:'done',
  output:{summary:'A useful summary with enough substance for readers. '.repeat(8),key_points:['One point','Another point'],one_line:'A useful gist.'},error:null});
 await setSetting(t.systemDb,a.workspaceId,'edition.section_weights',{Culture:2});
 await setSetting(t.systemDb,a.workspaceId,'edition.word_budget',400);
 const opts={waitMs:0,linkSecret:'test',publicBaseUrl:'https://example.test',enrichConfig:readEnrichConfig()};
 const built=await buildEditionForWorkspace(t.systemDb,a.workspaceId,'2026-12-10',opts);assert.ok(built);
 const edition=(await sql<{html:string;trace:{dedupeHits:number;stories:Array<{section:string;coverage:number;decision:string;alsoIn:string[]}>}}>`select html,trace from edition where id=${built!.editionId}`.execute(t.systemDb)).rows[0]!;
 assert.equal(edition.trace.dedupeHits,1);
 const duplicate=edition.trace.stories.find(s=>s.coverage===2)!;assert.equal(duplicate.section,'Culture');assert.deepEqual(duplicate.alsoIn,['First']);
 assert.ok(edition.trace.stories.some(s=>s.section==='Newsletters'&&s.decision==='brief'));
 assert.ok(renderedWords(edition.html)<=400);assert.equal(renderedWords(edition.html),built!.wordCount);
 assert.doesNotMatch(edition.html,/Discussion|points|comments|<script|<style/);
 assert.match(edition.html,/Also covered by <a rel="noopener noreferrer" href="https:\/\/example.test\/same\?utm_source=a">First<\/a>/);
 assert.equal(await buildEditionForWorkspace(t.systemDb,b.workspaceId,'2026-12-10',opts),null);
});

test('combined HN/feed/mail front page, section order, and signed feedback on every platform',async()=>{
 const {ingestShared}=await import('../src/ingest.ts');
 const {createSharedSource,subscribe}=await import('../src/admin.ts');
 const {createApp}=await import('../src/server/app.ts');
 const {readConfig}=await import('../src/config.ts');
 const {verifyLinkToken}=await import('../src/links.ts');
 const a=await createWorkspaceUser(t.systemDb,'Combined','reader');
 const hn=await createSharedSource(t.systemDb,{kind:'hn',platform:'hacker-news',key:'hn:front'});
 await subscribe(t.systemDb,a.slug,'hn:front');
 const rss=await addFeed(t.systemDb,a.workspaceId,'https://combined.example.test/rss',{folder:'Science'});
 const mail=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id) values ('imap','email','combined-mail','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
 for(const [id,platform] of [[hn.id,'hacker-news'],[rss,'rss'],[mail,'email']]){
  const items=Array.from({length:3},(_,i)=>({sourcePlatform:platform!,sourceId:`combined-${platform}-${i}`,type:'article',title:`${platform} ${i}`,url:`https://example.test/${platform}/${i}`,published:'2026-12-10T04:00:00.000Z',engagement:{points:30-i*10,comments:0,asOf:'2026-12-10T04:00:00.000Z'}}));
  if(platform==='hacker-news') await ingestShared({systemDb:t.systemDb,sourceId:id!,sourcePlatform:platform,items,listings:[{key:'hn:front:2026-12-10',entries:items.map((item,i)=>({sourceId:item.sourceId,rank:i+1}))}]});
  else await ingestSource(t.systemDb,id!,items);
 }
 const ids=(await sql<{id:string}>`select id from item where source_id=any(${[hn.id,rss,mail]}::uuid[])`.execute(t.systemDb)).rows;
 for(const {id} of ids) await insertEnrichment(t.systemDb,{itemId:id,kind:'article_summary',inputHash:'combined',promptVersion:'v3',model:'mock',status:'done',output:{summary:'A concise summary.',one_line:'The gist.',key_points:['One point.']},error:null});
 await setSetting(t.systemDb,a.workspaceId,'edition.max_leads',3);
 await setSetting(t.systemDb,a.workspaceId,'edition.section_order',['Newsletters','Science','Hacker News']);
 const opts={waitMs:0,linkSecret:'combined-secret',publicBaseUrl:'https://example.test',enrichConfig:readEnrichConfig()};
 const built=await buildEditionForWorkspace(t.systemDb,a.workspaceId,'2026-12-10',opts);
 const ed=(await sql<{html:string;trace:{stories:Array<{section:string;decision:string}>}}>`select html,trace from edition where id=${built!.editionId}`.execute(t.systemDb)).rows[0]!;
 assert.deepEqual(new Set(ed.trace.stories.filter(s=>s.decision==='lead').map(s=>s.section)),new Set(['Hacker News','Science','Newsletters']));
 assert.ok(ed.html.indexOf('id="brief-newsletters"')<ed.html.indexOf('id="brief-science"'));
 assert.ok(ed.html.indexOf('id="brief-science"')<ed.html.indexOf('id="brief-hacker-news"'));
 const app=createApp({config:{...readConfig(),db:t.config,linkSecret:opts.linkSecret},appDb:t.appDb,systemDb:t.systemDb});
 const tokens=[...ed.html.matchAll(/\/f\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)/g)].map(m=>m[1]!);
 assert.equal(tokens.length,18);
 for(const token of tokens){
  const payload=verifyLinkToken(opts.linkSecret,token)!;assert.equal(payload.workspace,a.workspaceId);
  const res=await app.request(`/f/${token}`,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:''});
  assert.equal(res.status,200);assert.match(await res.text(),/Saved/);
 }
 const events=(await sql<{n:string}>`select count(*) as n from preference_event where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows[0]!;
 assert.equal(Number(events.n),18);
});

test('sections with folded tails still stay within the word budget',async()=>{
 const a=await createWorkspaceUser(t.systemDb,'V2 Budget','budget');
 const feeds=[] as string[];
 for(let n=0;n<4;n++) feeds.push(await addFeed(t.systemDb,a.workspaceId,`https://budget-${n}.example.test/rss`,{folder:`Folder ${n}`,title:`Feed ${n}`,folderOrder:n}));
 for(const [n,source] of feeds.entries()){
  await ingestSource(t.systemDb,source,Array.from({length:9},(_,i)=>({sourcePlatform:'rss',sourceId:`b${n}-${i}`,type:'article',title:`Budget story ${n}-${i}`,
   url:`https://budget-${n}.example.test/${i}`,published:'2026-12-10T04:00:00.000Z'})));
 }
 for(const {id} of (await sql<{id:string}>`select id from item`.execute(t.systemDb)).rows.filter(()=>true))
  await insertEnrichment(t.systemDb,{itemId:id,kind:'article_summary',inputHash:'h',promptVersion:'v3',model:'mock',status:'done',
   output:{summary:'A useful summary with enough substance for readers. '.repeat(4),key_points:['One point'],one_line:'A useful gist of the story.'},error:null});
 await setSetting(t.systemDb,a.workspaceId,'edition.word_budget',900);
 const built=await buildEditionForWorkspace(t.systemDb,a.workspaceId,'2026-12-10',{waitMs:0,linkSecret:'test',publicBaseUrl:'https://example.test',enrichConfig:readEnrichConfig()});
 assert.ok(built);
 const html=(await sql<{html:string}>`select html from edition where id=${built!.editionId}`.execute(t.systemDb)).rows[0]!.html;
 assert.ok((html.match(/class="more-briefs"/g)??[]).length>=3,'the tails fold');
 assert.ok(built!.wordCount<=900,`${built!.wordCount} words for a budget of 900`);
 assert.equal(renderedWords(html),built!.wordCount);
});
