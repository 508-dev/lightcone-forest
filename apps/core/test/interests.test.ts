import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, fakeModels, enrichFor, assertCsrf } from './run-fixtures.ts';
import { withUserScope, withSystem } from '../src/db/scope.ts';
import { addInterest, listInterests, setInterestStatus } from '../src/interests/store.ts';
import { ensureThemeQueryEmbeddings } from '../src/enrich/embedding.ts';
import { loadPreferenceVectors } from '../src/edition/preferences.ts';
import { DEFAULT_WEIGHTS, scoreStories, EMPTY_PREFERENCES } from '../src/edition/score.ts';
import { topicPreferences } from '../src/signals/step.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { ingestSource } from '../src/ingest.ts';

let t: TestDb;let models: Awaited<ReturnType<typeof fakeModels>>;
before(async()=>{t=await setupTestDb();models=await fakeModels();});
after(async()=>{if(models)await models.close();if(t)await teardownTestDb(t);});

test('manual interests: add, edit, retire, restore, CSRF and workspace RLS',async()=>{
  const a=await signedIn(t,'Interest reader A',{jobsEnabled:false});const b=await signedIn(t,'Interest reader B',{jobsEnabled:false});
  assert.equal((await a.browser.post('/settings/interests/add',{text:'Orchard irrigation',direction:'more',weight:'1'},a.csrf)).status,303);
  const scoped=<T>(fn: Parameters<typeof withUserScope<T>>[3])=>withUserScope(t.appDb,a.userId,a.workspaceId,fn);
  const i=(await scoped(db=>listInterests(db,a.workspaceId)))[0]!;
  const paths=['/settings/interests/add',...['edit','retire','restore'].map(x=>`/settings/interests/${i.id}/${x}`)];
  await assertCsrf(a.browser,a.csrf,paths);
  assert.equal((await b.browser.post(paths[1]!,{text:'Other',direction:'less',weight:'2'},b.csrf)).status,404);
  assert.equal((await withUserScope(t.appDb,b.userId,b.workspaceId,db=>listInterests(db,a.workspaceId))).length,0);
  await assert.rejects(scoped(db=>addInterest(db,b.workspaceId,a.userId,{text:'Wrong workspace',direction:'more',weight:1})),/row-level security/);
  await assert.rejects(scoped(db=>sql`delete from interest where id=${i.id}`.execute(db)),/permission denied/);
  await a.browser.post(paths[1]!,{text:'Irrigation sensors',direction:'less',weight:'2'},a.csrf);
  let row=(await scoped(db=>listInterests(db,a.workspaceId)))[0]!;assert.equal(row.direction,'less');assert.equal(row.weight,2);
  await a.browser.post(paths[2]!,{},a.csrf);assert.equal((await scoped(db=>listInterests(db,a.workspaceId)))[0]!.status,'retired');
  await a.browser.post(paths[3]!,{},a.csrf);assert.equal((await scoped(db=>listInterests(db,a.workspaceId)))[0]!.status,'accepted');
  await a.browser.post('/settings/interests/add',{text:'<script>bad</script>',direction:'more',weight:'99'},a.csrf);
  assert.equal((await scoped(db=>listInterests(db,a.workspaceId))).length,1);
  const page=await a.browser.get('/settings/interests');assert.match(page,/data-swap="#main"/);assert.match(page,/Retired interests/);assert.doesNotMatch(page,/<script(?![^>]*src=)|\sonclick=/);
});

test('accepted interests use a private model-keyed query cache; absorbed clicks count again on retirement',async()=>{
  const a=await signedIn(t,'Interest vectors',{jobsEnabled:false});const cfg=enrichFor(models.url);
  const i=await withUserScope(t.appDb,a.userId,a.workspaceId,db=>addInterest(db,a.workspaceId,a.userId,{text:'Orchard sensors',direction:'more',weight:2}));
  await sql`insert into preference_event(workspace_id,user_id,kind,theme_text,topic_embedding,embedding_model,interest_id)
    values(${a.workspaceId},${a.userId},'like_topic','Orchard sensors','{1,0,0}','test-embedding',${i.id})`.execute(t.systemDb);
  await withSystem(t.systemDb,db=>ensureThemeQueryEmbeddings(db,[i.text],cfg,false,a.workspaceId));
  assert.equal((await sql`select * from theme_embedding where theme_text=${i.text}`.execute(t.systemDb)).rows.length,0);
  const calls=models.requests.length;
  let prefs=await loadPreferenceVectors(t.systemDb,a.workspaceId,cfg,true);
  assert.equal(prefs.likeTheme[0]!.weight,2);assert.equal(models.requests.length,calls);
  assert.equal((await topicPreferences(t.systemDb,a.workspaceId,cfg,true)).like.length,1);
  await withUserScope(t.appDb,a.userId,a.workspaceId,db=>setInterestStatus(db,a.workspaceId,i.id,false));
  prefs=await loadPreferenceVectors(t.systemDb,a.workspaceId,cfg,true);assert.equal(prefs.likeTheme.length,0);
  assert.equal((await topicPreferences(t.systemDb,a.workspaceId,cfg,true)).like.length,1,'the topic click is released');
  assert.equal((await ensureThemeQueryEmbeddings(t.systemDb,[i.text],{...cfg,embedding:{...cfg.embedding,model:'another-model'}},true,a.workspaceId)).size,0);
});

test('weighted more and less interests move matching stories and name the interest in reasons',()=>{
  const candidates=Array.from({length:8},(_,n)=>({id:String(n),engagement:1-n/10,vectors:{storyVec:n===7?[1,0,0]:[0,1,0],themes:[]}}));
  const interest={theme:'Orchard sensors',vec:[1,0,0],weight:2,interest:true};
  const plain=scoreStories(candidates,EMPTY_PREFERENCES,DEFAULT_WEIGHTS)[7]!;
  const more=scoreStories(candidates,{...EMPTY_PREFERENCES,likeTheme:[interest]},DEFAULT_WEIGHTS)[7]!;
  const less=scoreStories(candidates,{...EMPTY_PREFERENCES,lessTheme:[interest]},DEFAULT_WEIGHTS)[7]!;
  assert.ok(more.score>plain.score);assert.ok(less.score<plain.score);assert.match(more.reasons.join(' '),/your interest: "Orchard sensors"/);
  assert.match(less.reasons.join(' '),/avoids your interest/);
  const lighter=scoreStories(candidates,{...EMPTY_PREFERENCES,likeTheme:[{...interest,weight:1}]},DEFAULT_WEIGHTS)[7]!;
  assert.ok(lighter.score<more.score);
});

test('edition trace names the accepted interest and suppresses an absorbed theme click',async()=>{
  const a=await signedIn(t,'Interest trace',{jobsEnabled:false});const cfg=enrichFor(models.url);const day='2026-11-18';
  const source=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
    values('rss','rss',${a.workspaceId},'personal',${a.workspaceId},'{"url":"https://orchards.example.test/feed"}') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id,source_id) values(${a.workspaceId},${source})`.execute(t.systemDb);
  for(let n=0;n<8;n++){
    const ingested=await ingestSource(t.systemDb,source,[{sourcePlatform:'rss',sourceId:String(n),type:'article',title:n===7?'Orchard sensors':`Fixture article ${n}`,url:`https://orchards.example.test/${n}`,published:`${day}T12:00:00.000Z`,content:'Synthetic article.'}]);assert.equal(ingested.accepted,1);
  }
  const items=(await sql<{id:string;title:string}>`select id,title from item where source_id=${source} order by title`.execute(t.systemDb)).rows;
  for(const item of items){
    for(const [kind,output] of [['article_summary',{summary:'A summary of the synthetic article.',one_line:'Synthetic.'}],['embedding',{embedding:item.title==='Orchard sensors'?[1,0,0]:[0,1,0]}]] as const)
      await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output) values(${item.id},${kind},'fixture','v1',${kind==='embedding'?'test-embedding':'fixture'},'done',${JSON.stringify(output)}::jsonb)`.execute(t.systemDb);
  }
  const i=await withUserScope(t.appDb,a.userId,a.workspaceId,db=>addInterest(db,a.workspaceId,a.userId,{text:'Orchard sensors',direction:'less',weight:2}));
  await sql`insert into preference_event(workspace_id,user_id,kind,theme_text,interest_id) values(${a.workspaceId},${a.userId},'less_theme',${i.text},${i.id})`.execute(t.systemDb);
  await withSystem(t.systemDb,db=>ensureThemeQueryEmbeddings(db,[i.text],cfg,false,a.workspaceId));
  const prefs=await loadPreferenceVectors(t.systemDb,a.workspaceId,cfg,true);assert.equal(prefs.lessTheme.length,1);
  const built=await withSystem(t.systemDb,async db=>{await sql`set transaction read only`.execute(db);return buildEditionForWorkspace(db,a.workspaceId,day,{dryRun:true,waitMs:0,enrichConfig:cfg,linkSecret:'',publicBaseUrl:''});});
  // Feed recency is flat on this fixture, so use the scored details to verify that the trace carries the named match.
  assert.match(JSON.stringify(built!.trace),/Orchard sensors/);
  assert.match(JSON.stringify(built!.trace),/"interest":true/);
});
