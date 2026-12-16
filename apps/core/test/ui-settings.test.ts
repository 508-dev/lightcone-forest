import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem, withUserScope } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { createSystemActions } from '../src/server/ui/system-actions.ts';
import { getSetting } from '../src/edition/settings.ts';
import { yesterdayInZone } from '../src/server/ui/settings.ts';
import { Browser, field, formValues } from './ui-helpers.ts';

let t:TestDb;
before(async()=>{t=await setupTestDb();});
after(async()=>{if(t)await teardownTestDb(t);});
async function fixture(name:string) {
  const ws=await createWorkspaceUser(t.systemDb,name,'reader');
  const token=await withSystem(t.systemDb,db=>inviteUser(db,ws.slug,`${ws.slug}@example.test`));
  const result=await createLoginAuth(t.systemDb).finishSetup(token,'a synthetic settings password');
  if(typeof result==='string')throw new Error(result);
  const app=createApp({config:readConfig(),appDb:t.appDb,systemDb:t.systemDb});const browser=new Browser(app);
  browser.cookies.set('lf_session',result.token);
  return {...ws,browser,session:result.session,actions:createSystemActions(t.appDb,t.systemDb)};
}
const path='/settings/edition';
test('all settings validate, persist atomically, reset, and record scoped history',async()=>{
  const a=await fixture('UI settings A');const b=await fixture('UI settings B');
  let values=formValues(await a.browser.get(path),path);
  values['edition.word_budget']='invalid';values['scoring.coverage']='-1';
  await a.browser.post(path,values,values.csrf!);
  let page=await a.browser.get(path);assert.match(page,/aria-invalid="true"/);assert.match(page,/Please check the form/);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.word_budget'),3000);
  assert.equal((await sql`select * from setting_change where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length,0);
  values=formValues(page,path);values['edition.word_budget']='1200';values['scoring.coverage']='0.3';values['edition.timezone']='Asia/Kolkata';values.workspace=b.workspaceId;
  await a.browser.post(path,values,values.csrf!);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.word_budget'),1200);
  assert.equal(await getSetting(t.systemDb,b.workspaceId,'edition.word_budget'),3000);
  page=await a.browser.get(path);assert.match(page,/Edition settings saved/);assert.match(page,/1200/);assert.match(page,/Recent changes/);
  assert.doesNotMatch(await a.browser.get(path),/Edition settings saved/);
  values=formValues(page,path);values.reset='edition.word_budget';await a.browser.post(path,values,values.csrf!);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.word_budget'),3000);
  assert.ok((await sql`select * from setting_change where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length>=4);
  await withUserScope(t.appDb,b.userId,b.workspaceId,async db=>assert.equal((await sql`select * from setting_change where workspace_id=${a.workspaceId}`.execute(db)).rows.length,0));
});

test('actual section weights and ordering round trip and reset',async()=>{
  const a=await fixture('UI section settings');
  await a.actions.add(a.session,'https://example.test/science',{folder:'Science',folderOrder:0});
  await a.actions.add(a.session,'https://example.test/culture',{folder:'Culture',folderOrder:1});
  let page=await a.browser.get(path);assert.match(page,/Weight for Science/);assert.doesNotMatch(page,/Weight for Hacker News/);
  let values=formValues(page,path);values['weight:Science']='2';values.order='up:1';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_order'),['Culture','Science']);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:2,Culture:1});
  values=formValues(await a.browser.get(path),path);values.reset='section:Science';await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Culture:1});
  values=formValues(await a.browser.get(path),path);values.reset='edition.section_order';await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_order'),[]);
});

test('dry-run preview uses cached enrichments, writes nothing, and excludes other workspace personal/email items',async()=>{
  const a=await fixture('UI preview A');const b=await fixture('UI preview B');const day='2026-12-10';
  for(const owner of [a,b]) for(const kind of ['rss','email']) {
    const src=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
      values (${kind},${kind},${kind},'personal',${owner.workspaceId},'{}') returning id`.execute(t.systemDb)).rows[0]!.id;
    if(kind==='rss')await sql`insert into subscription(workspace_id,source_id,folder) values (${owner.workspaceId},${src},'Reading')`.execute(t.systemDb);
    const id=(await sql<{id:string}>`insert into item(source_id,source_platform,source_item_id,type,title,published_at,owner_workspace_id)
      values (${src},${kind},'one','article',${`${owner.slug} ${kind} PRIVATE`},${`${day}T12:00:00Z`},${owner.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
      values (${id},'article_summary','hash','v1','fixture','done','{"summary":"A cached synthetic summary.","one_line":"Cached summary."}')`.execute(t.systemDb);
    await sql`insert into preference_event(workspace_id,user_id,kind,item_id) values (${owner.workspaceId},${owner.userId},'like_story',${id})`.execute(t.systemDb);
  }
  // An uncached shared theme exercises the builder's normally networked path.
  const hn=(await sql<{id:string}>`insert into source(kind,platform,key,scope) values ('hn','hacker-news','hn:front','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id,source_id) values (${b.workspaceId},${hn})`.execute(t.systemDb);
  const item=(await sql<{id:string}>`insert into item(source_id,source_platform,source_item_id,type,title,engagement) values (${hn},'hacker-news','100','article','Shared fixture','{"comments":3}') returning id`.execute(t.systemDb)).rows[0]!.id;
  const listing=(await sql<{id:string}>`insert into listing(source_id,key) values (${hn},${`hn:front:${day}`}) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into listing_entry(listing_id,item_id,rank) values (${listing},${item},1)`.execute(t.systemDb);
  await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output) values (${item},'discussion_summary','hash','v1','fixture','done','{"themes":["Uncached synthetic theme"],"narrative":"Fixture discussion."}')`.execute(t.systemDb);
  const snapshot=async()=>{
    const result:Record<string,unknown>={};
    for(const table of ['edition','enrichment','theme_embedding','llm_usage','api_token','setup_token','preference_event','workspace_setting','setting_change']) {
      result[table]=(await sql.raw(`select row_to_json(t) as row from ${table} t order by row_to_json(t)::text`).execute(t.systemDb)).rows;
    }return result;
  };
  const original=await snapshot();let calls=0;
  const spy=mock.method(globalThis,'fetch',async()=>{calls++;throw new Error('Preview must not fetch');});
  try {
    const html=await b.actions.preview(b.session,day);assert.ok(html);assert.match(html,/ui-preview-b/);assert.doesNotMatch(html,/ui-preview-a/);assert.doesNotMatch(html,/<a\b|\/f\//);
    const csrf=field(await b.browser.get(path),'csrf');await b.browser.post(path+'/preview',{day,workspace:a.workspaceId},csrf);
    const page=await b.browser.get(path);assert.match(page,/ui-preview-b/);assert.doesNotMatch(page,/ui-preview-a/);
    assert.equal(calls,0);assert.deepEqual(await snapshot(),original);
  } finally {spy.mock.restore();}
});

test('preview date validation and yesterday follow workspace time zone',async()=>{
  const a=await fixture('UI preview date');const csrf=field(await a.browser.get(path),'csrf');
  await a.browser.post(path+'/preview',{day:'2026-02-30'},csrf);assert.match(await a.browser.get(path),/Enter a valid date/);
  const now=new Date('2026-01-01T02:00:00Z');
  assert.equal(yesterdayInZone('UTC',now),'2025-12-31');
  assert.equal(yesterdayInZone('America/New_York',now),'2025-12-30');
});

test('errors read as plain words; reordering is not a weights change; history names you',async()=>{
  const a=await fixture('UI settings words');
  await a.actions.add(a.session,'https://example.test/words-one',{folder:'One',folderOrder:0});
  await a.actions.add(a.session,'https://example.test/words-two',{folder:'Two',folderOrder:1});
  let values=formValues(await a.browser.get(path),path);
  values['edition.word_budget']='twelve hundred';values['scoring.min_similarity']='2';values['weight:One']='-1';
  await a.browser.post(path,values,values.csrf!);
  let page=await a.browser.get(path);
  assert.match(page,/Word budget: enter a whole number of at least 50\./);
  assert.match(page,/Minimum similarity: enter a number from 0 to 1\./);
  assert.match(page,/Weight for One: enter a number of 0 or more\./);
  assert.doesNotMatch(page,/NaN|invalid value for|Invalid input/);
  values=formValues(await a.browser.get(path),path);values['weight:Two']='2';
  await a.browser.post(path,values,values.csrf!);
  const count=async()=>(await sql<{key:string}>`select key from setting_change where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.map(r=>r.key).sort();
  const before=await count();
  values=formValues(await a.browser.get(path),path);values.order='down:0';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await count(),[...before,'edition.section_order'].sort(),'only the order changed');
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_order'),['Two','One']);
  page=await a.browser.get(path);
  assert.match(page,/You: Section order/);assert.match(page,/You: Section weights/);assert.doesNotMatch(page,/reader: /);
});
