import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, enrichFor, assertCsrf } from './run-fixtures.ts';
import { formValues } from './ui-helpers.ts';
import { withUserScope } from '../src/db/scope.ts';
import { addInterest, listInterests, setInterestStatus } from '../src/interests/store.ts';
import { getSetting, setSetting } from '../src/edition/settings.ts';
import { applyFilter, exportFilter, previewFilterReadOnly } from '../src/filter/file.ts';
import { parseFilter, MAX_FILTER_BYTES, type FilterFile } from '../src/filter/schema.ts';
import { loadTopicMutes, matchingMute, MUTE_THRESHOLD, TEXT_MUTE_THRESHOLD } from '../src/signals/mutes.ts';

// A loopback embedding fake: the subject words pick the axis, so grounding and matching are predictable.
let t:TestDb;let server:ReturnType<typeof createServer>;let url:string;const embedded:string[]=[];let embeddingsDown=false;
const axis=(s:string)=>s.includes('Orchard')?[1,0,0]:s.includes('Ferry')?[0,1,0]:[0,0,1];
before(async()=>{
  t=await setupTestDb();
  server=createServer(async(req,res)=>{
    let body='';for await(const part of req)body+=part;
    res.setHeader('content-type','application/json');
    if(req.url?.endsWith('/embeddings')){
      if(embeddingsDown){res.statusCode=503;return res.end('{}');}
      const input=[JSON.parse(body).input].flat() as string[];embedded.push(...input);
      return res.end(JSON.stringify({data:input.map(s=>({embedding:axis(s)}))}));
    }
    res.end(JSON.stringify({choices:[{message:{content:'{}'}}]}));
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));url=`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`;
});
after(async()=>{if(server)await new Promise<void>(r=>{server.closeAllConnections();server.close(()=>r());});if(t)await teardownTestDb(t);});

type Reader=Awaited<ReturnType<typeof signedIn>>;
const reader=(name:string)=>signedIn(t,name,{enrich:enrichFor(url),jobsEnabled:false});
const scoped=<T>(r:Reader,fn:Parameters<typeof withUserScope<T>>[3])=>withUserScope(t.appDb,r.userId,r.workspaceId,fn);
const accepted=async(r:Reader)=>(await scoped(r,db=>listInterests(db,r.workspaceId))).filter(i=>i.status==='accepted')
  .map(i=>({text:i.text,direction:i.direction,weight:i.weight,note:i.note})).sort((a,b)=>a.text<b.text?-1:1);
async function seed(r:Reader){
  await scoped(r,db=>addInterest(db,r.workspaceId,r.userId,{text:'Orchard irrigation sensors',direction:'more',weight:2.5,note:'Field hardware, not apps.'}));
  await sql`insert into interest(workspace_id,user_id,text,direction,weight,examples,origin,status) values(${r.workspaceId},${r.userId},'Ferry timetable gossip','less',1.5,
    ${JSON.stringify([{title:'A public ferry headline',private:false},{title:'A private newsletter ferry note',private:true}])}::jsonb,'clicks','accepted')`.execute(t.systemDb);
  await sql`insert into preference_event(workspace_id,user_id,kind,theme_text,topic_embedding,embedding_model) values(${r.workspaceId},${r.userId},'mute_topic','Orchard drone racing','{0.6,0.8,0}','test-embedding')`.execute(t.systemDb);
  await setSetting(t.systemDb,r.workspaceId,'edition.word_budget',1200);
  await setSetting(t.systemDb,r.workspaceId,'social.bluesky',false);
  await setSetting(t.systemDb,r.workspaceId,'social.feed_kind_weights',{following:1,home:0.8,list:1,custom:0.3,hashtag:0});
  await setSetting(t.systemDb,r.workspaceId,'edition.section_weights',{'Hacker News':1.4});
  // Model-specific and install-specific settings never travel.
  await setSetting(t.systemDb,r.workspaceId,'scoring.min_similarity',0.3);
  await setSetting(t.systemDb,r.workspaceId,'social.feed_weights',{'00000000-0000-4000-8000-000000000001':2});
}
const upload=(r:Reader,content:string,mode='merge',csrf=r.csrf)=>{
  const form=new FormData();form.set('csrf',csrf);form.set('mode',mode);form.set('filter',new File([content],'filter.json'));
  return r.browser.request('/settings/interests/import',{method:'POST',headers:{origin:r.browser.origin},body:form});
};
async function snapshot(r:Reader){
  const rows=async(q:ReturnType<typeof sql>)=>JSON.stringify((await q.execute(t.systemDb)).rows);
  return [await rows(sql`select id,text,status,revision,weight from interest where workspace_id=${r.workspaceId} order by id`),
    await rows(sql`select key,value from workspace_setting where workspace_id=${r.workspaceId} order by key`),
    await rows(sql`select id,retired_at from text_mute where workspace_id=${r.workspaceId} order by id`),
    await rows(sql`select id,undone_at,interest_id from preference_event where workspace_id=${r.workspaceId} order by id`),
    await rows(sql`select count(*) from setting_change where workspace_id=${r.workspaceId}`)].join('\n');
}

test('export then import into another workspace gives the same interests, mutes and portable settings',async()=>{
  const a=await reader('Filter export');const b=await reader('Filter import');await seed(a);
  const response=await a.browser.request('/settings/interests/export');
  assert.equal(response.status,200);assert.match(response.headers.get('content-disposition')??'',/^attachment; filename="lightcone-forest-filter-\d{4}-\d{2}-\d{2}\.json"$/);
  const text=await response.text();const file=JSON.parse(text) as FilterFile;
  assert.equal(file.format,'lightcone-forest-filter');assert.equal(file.version,1);assert.match(text,/^\{\n  "format"/,'pretty-printed');
  assert.deepEqual(file.mutes,[{text:'Orchard drone racing'}]);
  assert.equal(file.edition.wordBudget,1200);assert.deepEqual(file.edition.sectionWeights,{'Hacker News':1.4});
  assert.deepEqual(file.social,{bluesky:false,mastodon:true,instagram:true,feedKindWeights:{following:1,home:0.8,list:1,custom:0.3,hashtag:0}});
  assert.doesNotMatch(text,/min_similarity|minSimilarity|feed_weights|feedWeights"|00000000-0000|workspace_id|"id"/);
  assert.doesNotMatch(text,new RegExp(a.workspaceId));

  const page=await upload(b,text);assert.equal(page.status,200);const html=await page.text();
  assert.match(html,/Interests added/);assert.match(html,/Orchard irrigation sensors/);assert.match(html,/Mute: Orchard drone racing/);
  const values=formValues(html,'/settings/interests/import/apply');assert.equal(values.mode,'merge');
  assert.equal((await b.browser.post('/settings/interests/import/apply',values,b.csrf)).status,303);
  assert.match(await b.browser.get('/settings/interests'),/Filter imported: 2 interests added/);
  assert.deepEqual(await accepted(b),await accepted(a));
  const imported=await scoped(b,db=>listInterests(db,b.workspaceId));
  assert.ok(imported.every(i=>i.origin==='imported'));
  assert.ok(imported.flatMap(i=>i.examples).every(e=>e.private),'a file cannot claim a title is public');
  for(const key of ['edition.word_budget','social.bluesky','social.feed_kind_weights','edition.section_weights'])
    assert.deepEqual(await getSetting(t.systemDb,b.workspaceId,key),await getSetting(t.systemDb,a.workspaceId,key),key);
  assert.notEqual(await getSetting(t.systemDb,b.workspaceId,'scoring.min_similarity'),0.3);
  assert.deepEqual(await getSetting(t.systemDb,b.workspaceId,'social.feed_weights'),{});
  assert.deepEqual((await sql<{text:string}>`select text from text_mute where workspace_id=${b.workspaceId}`.execute(t.systemDb)).rows.map(r=>r.text),['Orchard drone racing']);
  // Then embedded with this install's model, in the workspace's private cache.
  assert.equal((await sql`select 1 from workspace_theme_embedding where workspace_id=${b.workspaceId}`.execute(t.systemDb)).rows.length,3);
  assert.ok(embedded.some(s=>s.includes('Orchard drone racing')));
  // Exporting the import gives the same filter again.
  const again=(await scoped(b,db=>exportFilter(db,b.workspaceId))).file;
  assert.deepEqual({...again,name:'',exportedAt:'',interests:again.interests.map(i=>({...i,examples:[]}))},
    {...file,name:'',exportedAt:'',interests:file.interests.map(i=>({...i,examples:[]}))});
  // The page lists the imported text mute beside topic mutes; Unmute retires it.
  const settings=await b.browser.get('/settings/edition');assert.match(settings,/Unmute Orchard drone racing/);
  const mute=(await sql<{id:string}>`select id from text_mute where workspace_id=${b.workspaceId}`.execute(t.systemDb)).rows[0]!.id;
  assert.equal((await b.browser.post(`/settings/edition/mutes/${mute}/unmute`,{},b.csrf)).status,303);
  assert.ok((await sql<{retired_at:Date|null}>`select retired_at from text_mute where id=${mute}`.execute(t.systemDb)).rows[0]!.retired_at);
});

test('scoring choices changed on Settings round-trip through the filter file',async()=>{
  const a=await reader('Filter scoring export');const b=await reader('Filter scoring import');
  const path='/settings/edition';
  let values=formValues(await a.browser.get(path),path);
  values['preset:edition.weight.engagement']='less';
  values['preset:scoring.coverage']='off';
  values['preset:edition.weight.story']='more';
  values['preset:edition.weight.theme']='less';
  values['preset:scoring.social']='more';
  await a.browser.post(path,values,values.csrf!);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.weight.engagement'),0.5);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'scoring.coverage'),0);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.weight.story'),2);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.weight.theme'),0.5);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'scoring.social'),0.2);
  const text=await (await a.browser.request('/settings/interests/export')).text();
  const file=JSON.parse(text) as FilterFile;
  assert.equal(file.edition.engagementWeight,0.5);assert.equal(file.edition.coverageWeight,0);assert.equal(file.edition.storyWeight,2);
  assert.equal(file.edition.themeWeight,0.5);assert.equal(file.edition.socialWeight,0.2);
  const preview=await upload(b,text);assert.equal(preview.status,200);
  const html=await preview.text();
  const form=formValues(html,'/settings/interests/import/apply');
  assert.equal((await b.browser.post('/settings/interests/import/apply',form,b.csrf)).status,303);
  for(const key of ['edition.weight.engagement','scoring.coverage','edition.weight.story','edition.weight.theme','scoring.social'])
    assert.equal(await getSetting(t.systemDb,b.workspaceId,key),await getSetting(t.systemDb,a.workspaceId,key),key);
});

test('private examples are left out unless the reader asks',async()=>{
  const a=await reader('Filter privacy');await seed(a);
  const plain=await a.browser.get('/settings/interests/export');
  assert.match(plain,/A public ferry headline/);assert.doesNotMatch(plain,/private newsletter/);
  assert.match(await a.browser.get('/settings/interests/export?private=1'),/A private newsletter ferry note/);
  assert.match(await a.browser.get('/settings/interests'),/Include example titles from private sources/);
});

test('invalid, oversized, unknown-version and hostile files are refused with plain messages',async()=>{
  const a=await reader('Filter validation');await seed(a);
  const good=(await scoped(a,db=>exportFilter(db,a.workspaceId))).file;
  const refused=(text:string,message:RegExp)=>assert.throws(()=>parseFilter(text),message);
  refused('not json',/must be valid JSON/);refused('[]',/must be a JSON object/);
  refused(JSON.stringify({...good,version:2}),/format or version is not supported/);
  refused(JSON.stringify({...good,format:'some-other-filter'}),/format or version is not supported/);
  refused(' '.repeat(MAX_FILTER_BYTES+1),/at most 256 KB/);
  refused(JSON.stringify({...good,interests:[{text:'<script>alert(1)</script>',direction:'more',weight:1}]}),/Invalid filter file: interests\.0\.text/);
  refused(JSON.stringify({...good,interests:[{text:'See https://evil.example',direction:'more',weight:1}]}),/plain text without URLs/);
  refused(JSON.stringify({...good,interests:[{text:'Orchards',direction:'more',weight:99}]}),/interests\.0\.weight/);
  refused(JSON.stringify({...good,interests:[{text:'Orchards',direction:'sideways',weight:1}]}),/interests\.0\.direction/);
  refused(JSON.stringify({...good,interests:Array.from({length:501},(_,n)=>({text:`Interest ${n}`,direction:'more',weight:1}))}),/interests/);
  refused(JSON.stringify({...good,interests:[{text:'Orchards',direction:'more',weight:1},{text:' orchards ',direction:'more',weight:2}]}),/repeats an interest/);
  refused(JSON.stringify({...good,edition:{sectionWeights:{constructor:2}}}),/edition\.sectionWeights\.constructor/);
  const proto=parseFilter(JSON.stringify({...good,edition:{sectionWeights:JSON.parse('{"__proto__":{"polluted":1},"News":2}')}}));
  assert.deepEqual(proto.ignored,['edition.sectionWeights.__proto__']);assert.deepEqual({...proto.file.edition.sectionWeights},{News:2});
  assert.equal(({} as Record<string,unknown>).polluted,undefined);
  refused(JSON.stringify({...good,edition:{timezone:'Mars/Olympus'}}),/edition\.timezone/);
  // Older filter files with alias, casing, POSIX or offset zones import through the tolerant resolver.
  assert.equal(parseFilter(JSON.stringify({...good,edition:{...good.edition,timezone:'GMT'}})).file.edition.timezone,'UTC');
  assert.equal(parseFilter(JSON.stringify({...good,edition:{...good.edition,timezone:'europe/london'}})).file.edition.timezone,'Europe/London');
  assert.equal(parseFilter(JSON.stringify({...good,edition:{...good.edition,timezone:'EST5EDT'}})).file.edition.timezone,'America/New_York');
  assert.equal(parseFilter(JSON.stringify({...good,edition:{...good.edition,timezone:'Asia/Calcutta'}})).file.edition.timezone,'Asia/Kolkata');
  assert.equal(parseFilter(JSON.stringify({...good,edition:{...good.edition,timezone:'+05:00'}})).file.edition.timezone,'UTC');
  refused(JSON.stringify({...good,social:{feedKindWeights:{following:1}}}),/social\.feedKindWeights/);
  // Unknown fields are reported and ignored, never applied.
  const {file,ignored}=parseFilter(JSON.stringify({...good,similarity:0.1,edition:{...good.edition,minSimilarity:0.1},interests:[{...good.interests[0],id:'x'}]}));
  assert.deepEqual(ignored.sort(),['edition.minSimilarity','interests.0.id','similarity']);
  assert.equal('similarity' in file,false);
  // Through the page: plain messages, and nothing written.
  const before=await snapshot(a);
  for(const [content,message] of [['{"format":"lightcone-forest-filter","version":7}',/format or version is not supported/],['x'.repeat(MAX_FILTER_BYTES+10),/at most 256 KB/],['{oops',/valid JSON/]] as const){
    const response=await upload(a,content);assert.equal(response.status,303);
    assert.match(await a.browser.get('/settings/interests'),message);
  }
  const ignoredPage=await (await upload(a,JSON.stringify({...good,extra:{nested:true}}))).text();assert.match(ignoredPage,/will be ignored: extra/);
  assert.equal(await snapshot(a),before);
});

test('the change preview writes nothing, and a stale preview is refused',async()=>{
  const a=await reader('Filter preview');await seed(a);
  const file:FilterFile={...(await scoped(a,db=>exportFilter(db,a.workspaceId))).file,
    interests:[{text:'Orchard irrigation sensors',direction:'more',weight:4,note:null},{text:'Ferry fleet electrification',direction:'more',weight:1}],
    mutes:[{text:'Ferry strikes'}]};
  file.edition={...file.edition,wordBudget:900};
  const before=await snapshot(a);const calls=embedded.length;
  const preview=await previewFilterReadOnly(t.systemDb,a.workspaceId,file,'replace');
  assert.deepEqual(preview.added.map(i=>i.text),['Ferry fleet electrification']);
  assert.deepEqual(preview.changed.map(i=>[i.text,i.before.weight,i.after.weight]),[['Orchard irrigation sensors',2.5,4]]);
  assert.deepEqual(preview.removed.map(i=>i.text),['Ferry timetable gossip']);
  assert.deepEqual(preview.settings.map(s=>s.key),['edition.word_budget']);
  assert.deepEqual([preview.mutesAdded,preview.mutesRemoved],[['Ferry strikes'],['Orchard drone racing']]);
  const html=await (await upload(a,JSON.stringify(file),'replace')).text();
  assert.match(html,/Interests retired/);assert.match(html,/Ferry timetable gossip/);assert.match(html,/Unmute: Orchard drone racing/);
  assert.match(html,/Word budget|word_budget/);assert.match(html,/Replace my filter/);
  assert.equal(await snapshot(a),before);assert.equal(embedded.length,calls,'the preview embeds nothing');
  // Something changes between preview and apply: the import is refused and nothing is written.
  const values=formValues(html,'/settings/interests/import/apply');
  await setSetting(t.systemDb,a.workspaceId,'edition.word_budget',1300);const changed=await snapshot(a);
  await a.browser.post('/settings/interests/import/apply',values,a.csrf);
  assert.match(await a.browser.get('/settings/interests'),/changed since the preview/);assert.equal(await snapshot(a),changed);
  // A tampered mode or file is refused the same way.
  await setSetting(t.systemDb,a.workspaceId,'edition.word_budget',1200);
  await a.browser.post('/settings/interests/import/apply',{...values,mode:'merge'},a.csrf);
  assert.equal(await snapshot(a),before);
});

test('merge keeps mine and updates matches; replace retires mine, which can be restored, and carries absorbed clicks',async()=>{
  const a=await reader('Filter merge');await seed(a);const cfg=enrichFor(url);
  const sensors=(await scoped(a,db=>listInterests(db,a.workspaceId))).find(i=>i.text==='Orchard irrigation sensors')!;
  await sql`insert into preference_event(workspace_id,user_id,kind,theme_text,topic_embedding,embedding_model,interest_id) values(${a.workspaceId},${a.userId},'like_topic','Orchard valves','{1,0,0}','test-embedding',${sensors.id})`.execute(t.systemDb);
  const base=(await scoped(a,db=>exportFilter(db,a.workspaceId))).file;
  const incoming:FilterFile={...base,interests:[{text:'orchard irrigation sensors',direction:'more',weight:3,note:'Field hardware, not apps.'},{text:'Ferry fleet electrification',direction:'more',weight:1}],mutes:[]};
  const apply=async(file:FilterFile,mode:'merge'|'replace')=>{
    const p=await previewFilterReadOnly(t.systemDb,a.workspaceId,file,mode);return applyFilter(t.systemDb,a.workspaceId,a.userId,file,mode,p.token,cfg);
  };
  const merged=await apply(incoming,'merge');
  assert.deepEqual([merged.added,merged.changed,merged.retired,merged.mutesRemoved],[1,1,0,0]);assert.equal(merged.embedded,true);
  let now=await accepted(a);
  assert.deepEqual(now.map(i=>[i.text,i.weight]),[['Ferry fleet electrification',1],['Ferry timetable gossip',1.5],['orchard irrigation sensors',3]]);
  const carrier=(await scoped(a,db=>listInterests(db,a.workspaceId))).find(i=>i.status==='accepted'&&i.text==='orchard irrigation sensors')!;
  assert.equal((await sql<{interest_id:string}>`select interest_id from preference_event where workspace_id=${a.workspaceId} and kind='like_topic'`.execute(t.systemDb)).rows[0]!.interest_id,carrier.id,
    'the changed interest carries its absorbed click, so it still counts once');
  assert.equal((await sql`select 1 from text_mute where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length,0);
  // Merging the same file again changes nothing.
  const again=await apply(incoming,'merge');assert.deepEqual([again.added,again.changed,again.settings],[0,0,0]);

  const replaced=await apply({...base,interests:[{text:'Ferry fleet electrification',direction:'more',weight:1}],mutes:[{text:'Ferry strikes'}]},'replace');
  assert.deepEqual([replaced.added,replaced.changed,replaced.retired,replaced.mutesAdded,replaced.mutesRemoved],[0,0,2,1,1]);
  now=await accepted(a);assert.deepEqual(now.map(i=>i.text),['Ferry fleet electrification']);
  const retired=(await scoped(a,db=>listInterests(db,a.workspaceId))).filter(i=>i.status==='retired');
  assert.ok(retired.some(i=>i.text==='Ferry timetable gossip'));
  assert.equal((await sql`select 1 from interest where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length,4,'nothing is deleted');
  assert.ok((await sql<{undone_at:Date|null}>`select undone_at from preference_event where workspace_id=${a.workspaceId} and kind='mute_topic'`.execute(t.systemDb)).rows[0]!.undone_at);
  // Restore from the Interests page.
  const gossip=retired.find(i=>i.text==='Ferry timetable gossip')!;
  assert.match(await a.browser.get('/settings/interests'),/Restore Ferry timetable gossip/);
  assert.equal((await a.browser.post(`/settings/interests/${gossip.id}/restore`,{},a.csrf)).status,303);
  assert.deepEqual((await accepted(a)).map(i=>i.text),['Ferry fleet electrification','Ferry timetable gossip']);
  assert.equal(await scoped(a,db=>setInterestStatus(db,a.workspaceId,gossip.id,true)),false,'already restored');
});

test('an unavailable embedding model does not lose the import; the next build embeds it',async()=>{
  const a=await reader('Filter offline model');
  const file:FilterFile={format:'lightcone-forest-filter',version:1,name:'Synthetic',exportedAt:new Date().toISOString(),
    interests:[{text:'Orchard frost alerts',direction:'more',weight:1}],mutes:[{text:'Ferry fare disputes'}],edition:{},social:{}};
  embeddingsDown=true;
  try {
    const p=await previewFilterReadOnly(t.systemDb,a.workspaceId,file,'merge');
    const r=await applyFilter(t.systemDb,a.workspaceId,a.userId,file,'merge',p.token,enrichFor(url));
    assert.equal(r.embedded,false);assert.equal(r.added,1);
  } finally { embeddingsDown=false; }
  assert.deepEqual((await accepted(a)).map(i=>i.text),['Orchard frost alerts']);
  const mutes=await loadTopicMutes(t.systemDb,a.workspaceId,enrichFor(url),true);assert.equal(mutes.length,0,'a dry run reads the cache only');
  assert.equal((await loadTopicMutes(t.systemDb,a.workspaceId,enrichFor(url))).length,1,'a real build embeds the mute');
});

test('imported text mutes match topic centroids on their own threshold',async()=>{
  const a=await reader('Filter text mutes');
  await sql`insert into text_mute(workspace_id,text) values(${a.workspaceId},'Orchard pest outbreaks')`.execute(t.systemDb);
  const mutes=await loadTopicMutes(t.systemDb,a.workspaceId,enrichFor(url));
  assert.equal(mutes.length,1);assert.equal(mutes[0]!.threshold,TEXT_MUTE_THRESHOLD);
  // The title embeds to the orchard axis; topic centroids at known cosines from it.
  const at=(cos:number)=>[cos,Math.sqrt(1-cos*cos),0];
  assert.ok(matchingMute(at(0.9),mutes,MUTE_THRESHOLD),'a close topic is hidden');
  assert.ok(matchingMute(at(0.7),mutes,MUTE_THRESHOLD),'between the two thresholds: only a text mute hides it');
  assert.equal(matchingMute(at(0.5),mutes,MUTE_THRESHOLD),null,'a related but distinct topic stays');
  assert.equal(matchingMute([0,0,1],mutes,MUTE_THRESHOLD),null,'an unrelated topic stays');
  assert.equal(matchingMute([1,0],mutes,MUTE_THRESHOLD),null,'another embedding size never matches');
  // Through the build's settings: the reader can tune it, and a retired text mute stops hiding.
  await setSetting(t.systemDb,a.workspaceId,'social.text_mute_threshold',0.8);
  const tuned=await loadTopicMutes(t.systemDb,a.workspaceId,enrichFor(url),true,0.8);
  assert.equal(matchingMute(at(0.7),tuned,MUTE_THRESHOLD),null);
  await sql`update text_mute set retired_at=now() where workspace_id=${a.workspaceId}`.execute(t.systemDb);
  assert.equal((await loadTopicMutes(t.systemDb,a.workspaceId,enrichFor(url))).length,0);
  // Workspace isolation: another reader cannot see or retire it.
  const b=await reader('Filter text mutes other');
  assert.equal((await scoped(b,db=>sql`select 1 from text_mute where workspace_id=${a.workspaceId}`.execute(db))).rows.length,0);
  await assert.rejects(scoped(b,db=>sql`insert into text_mute(workspace_id,text) values(${b.workspaceId},'x')`.execute(db)),/permission denied/);
});

test('import and apply require CSRF; another workspace cannot apply into mine',async()=>{
  const a=await reader('Filter CSRF');
  await assertCsrf(a.browser,a.csrf,['/settings/interests/import','/settings/interests/import/apply']);
  const form=new FormData();form.set('csrf','wrong');form.set('filter',new File(['{}'],'f.json'));
  assert.equal((await a.browser.request('/settings/interests/import',{method:'POST',headers:{origin:a.browser.origin},body:form})).status,403);
  // A preview token belongs to one workspace: replaying it elsewhere is refused.
  const b=await reader('Filter CSRF other');await seed(b);
  const exported=JSON.parse(await b.browser.get('/settings/interests/export')) as FilterFile;
  const text=JSON.stringify({...exported,interests:exported.interests.map(i=>({...i,weight:4}))});
  const values=formValues(await (await upload(b,text)).text(),'/settings/interests/import/apply');
  const before=await snapshot(a);await a.browser.post('/settings/interests/import/apply',values,a.csrf);
  assert.equal(await snapshot(a),before);
});

test('the CLI exports and imports, previewing unless told to apply',async()=>{
  const a=await reader('Filter CLI export');const b=await reader('Filter CLI import');await seed(a);
  const dir=await mkdtemp(join(tmpdir(),'lf-filter-'));
  const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url));
  const env={...process.env,LF_DB_NAME:t.name,LF_LLM_BASE_URL:url,LF_LLM_MODEL:'test-chat',LF_EMBEDDING_BASE_URL:url,LF_EMBEDDING_MODEL:'test-embedding'};
  const gf=async(...args:string[])=>(await promisify(execFile)(process.execPath,[cli,...args],{env})).stdout;
  try {
    const path=join(dir,'filter.json');
    assert.match(await gf('filter','export','--workspace',a.slug,'--out',path),/"interests":2/);
    const text=await readFile(path,'utf8');assert.doesNotMatch(text,/private newsletter/);assert.equal((await stat(path)).mode&0o777,0o600);
    assert.match(await gf('filter','export','--workspace',a.slug,'--private-examples'),/private newsletter/);
    const before=await snapshot(b);
    const preview=JSON.parse(await gf('filter','import','--workspace',b.slug,path));
    assert.equal(preview.applied,false);assert.equal(preview.added.length,2);assert.equal(await snapshot(b),before);
    const applied=JSON.parse(await gf('filter','import','--workspace',b.slug,'--mode','merge','--apply',path));
    assert.equal(applied.applied,true);assert.equal(applied.added,2);assert.equal(applied.embedded,true);
    assert.deepEqual(await accepted(b),await accepted(a));
    await writeFile(path,'{"format":"lightcone-forest-filter","version":9}');
    await assert.rejects(gf('filter','import','--workspace',b.slug,path),/format or version is not supported/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
