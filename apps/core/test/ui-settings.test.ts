import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem, withUserScope } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { createSystemActions } from '../src/server/ui/system-actions.ts';
import { getSetting, setSetting, settingDefault } from '../src/edition/settings.ts';
import { yesterdayInZone } from '../src/server/ui/settings.ts';
import { Browser, field, formValues } from './ui-helpers.ts';
import { JSDOM } from 'jsdom';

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
  page=await a.browser.get(path);assert.match(page,/Edition saved/);assert.match(page,/1200/);assert.match(page,/Recent changes/);
  assert.doesNotMatch(await a.browser.get(path),/Edition saved/);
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

test('section scale presets save the numbers they advertise',async()=>{
  const a=await fixture('UI section presets');
  await a.actions.add(a.session,'https://example.test/preset-one',{folder:'Science',folderOrder:0});
  await a.actions.add(a.session,'https://example.test/preset-two',{folder:'Culture',folderOrder:1});
  let values=formValues(await a.browser.get(path),path);
  assert.equal(values['preset:Science'],'normal');assert.equal(values['preset:Culture'],'normal');
  values['preset:Science']='more';values['preset:Culture']='less';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:2,Culture:0.5});
  values=formValues(await a.browser.get(path),path);
  values['preset:Science']='normal';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:1,Culture:0.5});
});

test('a saved custom section weight shows as Custom and survives an untouched save',async()=>{
  const a=await fixture('UI section custom');
  await a.actions.add(a.session,'https://example.test/custom-one',{folder:'Science',folderOrder:0});
  await setSetting(t.systemDb,a.workspaceId,'edition.section_weights',{Science:2.5});
  let page=await a.browser.get(path);
  assert.match(page,/Custom \(2\.5\)/);
  let values=formValues(page,path);
  assert.equal(values['preset:Science'],'custom');assert.equal(values['weight:Science'],'2.5');
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:2.5});
  page=await a.browser.get(path);
  assert.match(page,/Custom \(2\.5\)/);
  // Picking a preset still works from a custom value.
  values=formValues(page,path);values['preset:Science']='more';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:2});
});

test('the advanced exact number still works and wins when changed',async()=>{
  const a=await fixture('UI section advanced');
  await a.actions.add(a.session,'https://example.test/advanced-one',{folder:'Science',folderOrder:0});
  let values=formValues(await a.browser.get(path),path);
  values['preset:Science']='less';values['weight:Science']='1.75';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:1.75});
  const page=await a.browser.get(path);
  assert.match(page,/Custom \(1\.75\)/);
  // Round trip without touching anything keeps 1.75.
  values=formValues(page,path);
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:1.75});
  // Invalid exact numbers still read as plain words and open Advanced.
  values=formValues(await a.browser.get(path),path);values['weight:Science']='-2';
  await a.browser.post(path,values,values.csrf!);
  const bad=await a.browser.get(path);
  assert.match(bad,/Weight for Science: enter a number of 0 or more\./);
  assert.match(bad,/Exact weights \(advanced\)/);assert.match(bad,/<details class="disclosure" open/);
});

test('section order buttons reorder without JavaScript and the controls are native',async()=>{
  const a=await fixture('UI section nojs');
  await a.actions.add(a.session,'https://example.test/nojs-one',{folder:'One',folderOrder:0});
  await a.actions.add(a.session,'https://example.test/nojs-two',{folder:'Two',folderOrder:1});
  const html=await a.browser.get(path);
  const dom=new JSDOM(html);const doc=dom.window.document;
  assert.equal(doc.querySelectorAll('script:not([src]), [onclick], [onchange], [onsubmit], [oninput]').length,0);
  const groups=[...doc.querySelectorAll('fieldset#edition\\.section_weights fieldset.scale-group')];
  assert.equal(groups.length,2);
  const first=groups[0]!;
  assert.equal(first.querySelector('legend')!.textContent!.trim().replace(/\s+/g,' '),'One weight');
  const radios=[...first.querySelectorAll('input[type="radio"]')];
  assert.deepEqual(radios.map(r=>r.getAttribute('value')),['less','normal','more']);
  assert.equal((radios.find(r=>(r as HTMLInputElement).checked) as HTMLInputElement).value,'normal');
  const scaleHint=doc.getElementById('section-scale-hint')!;
  assert.match(scaleHint.textContent!,/Weight multiplies the section's base score: Less is 0\.5, Normal is 1, and More is 2; higher weighs it more heavily and lower less\. The exact number is under Advanced\./);
  assert.ok(radios.every(r=>r.getAttribute('aria-describedby')?.includes('section-scale-hint')));
  const hint=doc.getElementById('section-weights-hint')!;
  assert.match(hint.textContent!,/Weight multiplies the section's base score: 1 is normal, higher weighs it more heavily, lower less\./);
  assert.match(hint.textContent!,/If you change a number here, it is used instead of the Less \/ Normal \/ More choice\./);
  const weights=[...doc.querySelectorAll('input[type="number"][name^="weight:"]')];
  assert.ok(weights.every(w=>w.getAttribute('aria-describedby')?.includes('section-weights-hint')));
  const details=[...doc.querySelectorAll('details.disclosure')].find(d=>d.querySelector('summary')?.textContent?.includes('Exact weights'));
  assert.ok(details);assert.equal((details as HTMLDetailsElement).open,false);
  assert.equal(doc.querySelectorAll('button[name="order"]').length,4);
  const values=formValues(html,path);values.order='up:1';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_order'),['Two','One']);
  dom.window.close();
});

test('Interests explains weight in the same words',async()=>{
  const a=await fixture('UI interest weight words');
  const html=await a.browser.get('/settings/interests');
  assert.match(html,/Weight multiplies an interest's pull: 1 is normal, higher weighs it more heavily, lower less\./);
  assert.match(html,/aria-describedby="interest-weight-hint"/);
  assert.match(html,/id="interest-weight-hint">Weight multiplies an interest's pull: 1 is normal, higher weighs it more heavily, lower less\./);
  assert.equal((html.match(/id="interest-weight-hint"/g) ?? []).length,1);
  assert.doesNotMatch(html,/new-weight-hint/);
});

test('custom section weights of every scale survive an untouched save exactly',async()=>{
  const a=await fixture('UI section precision');
  await a.actions.add(a.session,'https://example.test/precision',{folder:'Science',folderOrder:0});
  for(const weight of [0,0.1+0.2,1e-7,123456.789,100,5e-324,1e21,0.5,2]){
    await setSetting(t.systemDb,a.workspaceId,'edition.section_weights',{Science:weight});
    const page=await a.browser.get(path);
    const values=formValues(page,path);
    await a.browser.post(path,values,values.csrf!);
    const saved=await getSetting(t.systemDb,a.workspaceId,'edition.section_weights') as Record<string,number>;
    assert.equal(saved.Science,weight,`kept ${weight}`);
  }
  await setSetting(t.systemDb,a.workspaceId,'edition.section_weights',{Science:0.1+0.2});
  const page=await a.browser.get(path);
  assert.match(page,/Custom \(0\.3\)/);
  assert.equal(formValues(page,path)['weight:Science'],'0.30000000000000004');
});

test('a missing preset keeps the saved weight; unknown presets are refused',async()=>{
  const a=await fixture('UI section missing preset');
  await a.actions.add(a.session,'https://example.test/missing-preset',{folder:'Science',folderOrder:0});
  await setSetting(t.systemDb,a.workspaceId,'edition.section_weights',{Science:2.5});
  let values=formValues(await a.browser.get(path),path);
  for(const key of Object.keys(values)) if(key.startsWith('preset:')) delete values[key];
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:2.5});
  let page=await a.browser.get(path);
  assert.doesNotMatch(page,/choose Less, Normal, More, or Custom/);
  values=formValues(page,path);
  for(const key of Object.keys(values)) if(key.startsWith('preset:')) delete values[key];
  values['weight:Science']='3';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:3});
  values=formValues(await a.browser.get(path),path);values['preset:Science']='bogus';
  await a.browser.post(path,values,values.csrf!);
  page=await a.browser.get(path);
  assert.match(page,/Weight for Science: choose Less, Normal, More, or Custom\./);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:3});
});

test('both inputs changed: the advanced number wins; an unchanged number leaves the radio in charge',async()=>{
  const a=await fixture('UI section both changed');
  await a.actions.add(a.session,'https://example.test/both-one',{folder:'Science',folderOrder:0});
  await setSetting(t.systemDb,a.workspaceId,'edition.section_weights',{Science:2});
  let values=formValues(await a.browser.get(path),path);
  assert.equal(values['preset:Science'],'more');assert.equal(values['weight:Science'],'2');
  values['preset:Science']='less';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:0.5});
  await setSetting(t.systemDb,a.workspaceId,'edition.section_weights',{Science:2});
  values=formValues(await a.browser.get(path),path);
  values['preset:Science']='less';values['weight:Science']='3';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:3});
  // An error elsewhere redisplays the radio the reader chose.
  values=formValues(await a.browser.get(path),path);
  values['preset:Science']='less';values['edition.word_budget']='bad';
  await a.browser.post(path,values,values.csrf!);
  const page=await a.browser.get(path);
  const dom=new JSDOM(page);const doc=dom.window.document;
  const checked=doc.querySelector('fieldset.scale-group input[name="preset:Science"]:checked') as HTMLInputElement | null;
  assert.equal(checked?.value,'less');
  dom.window.close();
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:3});
});

test('zero and one sections save cleanly and show only the controls they have',async()=>{
  const a=await fixture('UI section counts');
  let page=await a.browser.get(path);
  let dom=new JSDOM(page);let doc=dom.window.document;
  assert.equal(doc.querySelectorAll('fieldset#edition\\.section_weights fieldset.scale-group').length,0);
  assert.equal(doc.querySelectorAll('button[name="order"]').length,0);
  assert.equal(doc.getElementById('section-scale-hint'),null);
  assert.doesNotMatch(page,/Exact weights/);
  let values=formValues(page,path);values['edition.word_budget']='1200';
  await a.browser.post(path,values,values.csrf!);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.word_budget'),1200);
  dom.window.close();
  await a.actions.add(a.session,'https://example.test/one-section',{folder:'Science',folderOrder:0});
  page=await a.browser.get(path);
  dom=new JSDOM(page);doc=dom.window.document;
  assert.equal(doc.querySelectorAll('fieldset#edition\\.section_weights fieldset.scale-group').length,1);
  const order=[...doc.querySelectorAll('button[name="order"]')];
  assert.equal(order.length,2);assert.ok(order.every(b=>(b as HTMLButtonElement).disabled));
  values=formValues(page,path);values['preset:Science']='more';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb,a.workspaceId,'edition.section_weights'),{Science:2});
  assert.match(await a.browser.get(path),/Reset weights/);
  dom.window.close();
});

const SCORING_EXPECTED = [
  { key: 'edition.weight.engagement', label: 'Base', values: ['less','normal','more'], labels: ['Less','Normal','More'], description: 'How popular it was in its section.' },
  { key: 'scoring.coverage', label: 'Coverage', values: ['off','less','normal','more'], labels: ['Off','Less','Normal','More'], description: 'How many sources carried it.' },
  { key: 'edition.weight.story', label: 'Preference', values: ['off','less','normal','more'], labels: ['Off','Less','Normal','More'], description: 'Stories like ones you liked or turned down.' },
  { key: 'edition.weight.theme', label: 'Interests and themes', values: ['off','less','normal','more'], labels: ['Off','Less','Normal','More'], description: 'Interests you added, and themes from stories you liked or turned down.' },
  { key: 'scoring.social', label: 'Social', values: ['off','less','normal','more'], labels: ['Off','Less','Normal','More'], description: 'People you follow wrote about it.' },
] as const;

test('the scoring fieldset is in place, names the ledger parts, and shows defaults, More and Custom',async()=>{
  const a=await fixture('UI scoring render');
  const html=await a.browser.get(path);
  const dom=new JSDOM(html);const doc=dom.window.document;
  const scoring=doc.getElementById('scoring')!;
  assert.ok(scoring);assert.equal(scoring.tagName,'FIELDSET');
  const sections=[...doc.querySelectorAll('form#edition-top > fieldset')];
  const at=(id:string)=>sections.findIndex(f=>f.id===id);
  assert.ok(at('edition.section_weights')<at('scoring'));
  const scheduleAt=sections.findIndex(f=>f.querySelector(':scope > legend')?.textContent==='Schedule');
  assert.ok(at('scoring')<scheduleAt,'after Sections and before Schedule');
  assert.match(scoring.querySelector(':scope > p')!.textContent!,/Each story’s score adds up these parts, and “Why is this here\?” on any story shows them\./);
  const hint=doc.getElementById('scoring-hint')!;
  assert.match(hint.textContent!,/Less is half, Normal is the default, and More is twice it/);
  assert.match(hint.textContent!,/Save, then preview an edition below, to see the effect\./);
  const exact=[...scoring.querySelectorAll('details.disclosure')].find(d=>d.querySelector('summary')?.textContent==='Exact numbers (advanced)');
  assert.ok(exact);assert.equal((exact as HTMLDetailsElement).open,false);
  assert.equal([...doc.querySelectorAll('details > summary')].some(s=>s.textContent==='Ranking (advanced)'),false);
  assert.equal(doc.querySelector('#social\\.feed_weights input[name="scoring.social"]'),null,'Social weight is not under Social signals');
  assert.equal(doc.querySelector('input[name="scoring.social"]')!.closest('details'),exact);
  for(const input of exact!.querySelectorAll('input[type="number"]')) assert.ok(input.getAttribute('aria-describedby')?.includes('scoring-exact-hint'));
  const minSimilarity=exact!.querySelector('input[name="scoring.min_similarity"]')!;
  assert.ok(minSimilarity);assert.ok(minSimilarity.getAttribute('aria-describedby')?.includes('scoring-exact-hint'));
  assert.equal(exact!.querySelector('label[for="scoring.min_similarity"]')!.textContent,'Minimum similarity');
  for(const part of SCORING_EXPECTED){
    const fieldset=[...scoring.querySelectorAll('fieldset.scale-group')].find(f=>f.querySelector(`input[name="preset:${part.key}"]`))!;
    assert.ok(fieldset,part.key);
    assert.equal(fieldset.querySelector('legend')!.textContent!.trim().replace(/\s+/g,' '),`${part.label} weight`);
    const row=fieldset.closest('li.manage-row')!;
    const main=row.querySelector(':scope > .manage-row__main')!;
    const actions=row.querySelector(':scope > .manage-row__actions')!;
    assert.ok(actions.contains(fieldset),'scale sits in the row actions column');
    assert.equal(main.querySelector('.manage-row__name')!.textContent,part.label);
    const desc=main.querySelector('.hint')!;
    assert.equal(desc.textContent,part.description);
    assert.equal(desc.id,`scoring-${fieldset.id.replace('scoring-preset-','')}-desc`);
    const radios=[...fieldset.querySelectorAll('input[type="radio"]')];
    assert.deepEqual(radios.map(r=>r.getAttribute('value')),[...part.values]);
    assert.deepEqual(radios.map(r=>r.closest('label')!.textContent!.trim()),[...part.labels]);
    assert.equal((radios.find(r=>(r as HTMLInputElement).checked) as HTMLInputElement).value,'normal');
    for(const radio of radios){
      const described=radio.getAttribute('aria-describedby')!.split(/\s+/);
      assert.ok(described.includes('scoring-hint'));
      assert.ok(described.includes(desc.id));
    }
    assert.equal(exact!.querySelector(`label[for="${part.key}"]`)!.textContent,part.label);
  }

  await setSetting(t.systemDb,a.workspaceId,'scoring.coverage',0.3);
  let page=await a.browser.get(path);
  let checked=dom2(page).querySelector('input[name="preset:scoring.coverage"]:checked') as HTMLInputElement;
  assert.equal(checked.value,'more');
  await setSetting(t.systemDb,a.workspaceId,'scoring.coverage',0.2);
  page=await a.browser.get(path);
  const d=dom2(page);
  checked=d.querySelector('input[name="preset:scoring.coverage"]:checked') as HTMLInputElement;
  assert.equal(checked.value,'custom');
  assert.equal(checked.closest('label')!.textContent!.trim(),'Custom (0.2)');
  assert.equal((d.querySelector('input[name="scoring.coverage"]') as HTMLInputElement).value,'0.2');
  function dom2(body:string){return new JSDOM(body).window.document;}
  dom.window.close();
});

test('scoring scales save the advertised numbers, exact numbers win, and errors are friendly',async()=>{
  const a=await fixture('UI scoring save');
  const steps:Record<string,Array<[string,number]>>={
    'edition.weight.engagement':[['less',0.5],['normal',1],['more',2]],
    'scoring.coverage':[['off',0],['less',0.075],['normal',0.15],['more',0.3]],
    'edition.weight.story':[['off',0],['less',0.5],['normal',1],['more',2]],
    'edition.weight.theme':[['off',0],['less',0.5],['normal',1],['more',2]],
    'scoring.social':[['off',0],['less',0.05],['normal',0.1],['more',0.2]],
  };
  for(const [key,entries] of Object.entries(steps)) for(const [preset,expected] of entries){
    const values=formValues(await a.browser.get(path),path);
    values[`preset:${key}`]=preset;
    await a.browser.post(path,values,values.csrf!);
    assert.equal(await getSetting(t.systemDb,a.workspaceId,key),expected,`${key} ${preset}`);
  }
  let values=formValues(await a.browser.get(path),path);
  values['preset:scoring.coverage']='less';values['scoring.coverage']='0.2';
  await a.browser.post(path,values,values.csrf!);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'scoring.coverage'),0.2,'a changed exact number wins over the radio');
  let page=await a.browser.get(path);
  let doc=new JSDOM(page).window.document;
  assert.equal((doc.querySelector('input[name="preset:scoring.coverage"]:checked') as HTMLInputElement).value,'custom');
  values=formValues(page,path);values['scoring.social']='-1';values['scoring.min_similarity']='2';
  await a.browser.post(path,values,values.csrf!);
  page=await a.browser.get(path);
  assert.match(page,/Social: enter a number of 0 or more\./);
  assert.match(page,/Minimum similarity: enter a number from 0 to 1\./);
  doc=new JSDOM(page).window.document;
  const summary=doc.querySelector('.notice--err[role="alert"]')!;
  const links=[...summary.querySelectorAll('li a')].map(a=>a.getAttribute('href')!.slice(1));
  assert.ok(links.includes('scoring.social'));assert.ok(links.includes('scoring.min_similarity'));
  for(const id of links) assert.ok(doc.getElementById(id),`error summary link #${id} resolves`);
  const exact=[...doc.querySelectorAll('details.disclosure')].find(d=>d.querySelector('summary')?.textContent==='Exact numbers (advanced)')!;
  assert.equal((exact as HTMLDetailsElement).open,true);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'scoring.social'),0.2);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'scoring.min_similarity'),settingDefault('scoring.min_similarity'));
});

test('Reset scoring clears the five parts and leaves minimum similarity',async()=>{
  const a=await fixture('UI scoring reset');
  await setSetting(t.systemDb,a.workspaceId,'edition.weight.engagement',2);
  await setSetting(t.systemDb,a.workspaceId,'scoring.coverage',0.3);
  await setSetting(t.systemDb,a.workspaceId,'edition.weight.story',0.5);
  await setSetting(t.systemDb,a.workspaceId,'edition.weight.theme',0);
  await setSetting(t.systemDb,a.workspaceId,'scoring.social',0.2);
  await setSetting(t.systemDb,a.workspaceId,'scoring.min_similarity',0.3);
  const page=await a.browser.get(path);
  const dom=new JSDOM(page);const doc=dom.window.document;
  const button=doc.querySelector('button[name="reset"][value="scoring"]') as HTMLButtonElement | null;
  assert.ok(button);assert.equal(button.textContent,'Reset scoring');
  assert.equal(dom2(page).querySelector('details.disclosure[open]'),null);
  const values=formValues(page,path);values.reset='scoring';
  await a.browser.post(path,values,values.csrf!);
  for(const key of ['edition.weight.engagement','scoring.coverage','edition.weight.story','edition.weight.theme','scoring.social'])
    assert.equal(await getSetting(t.systemDb,a.workspaceId,key),settingDefault(key),key);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'scoring.min_similarity'),0.3);
  assert.match(await a.browser.get(path),/Default restored/);
  function dom2(body:string){return new JSDOM(body).window.document;}
  dom.window.close();
});

const SCORING_SAVE_KEYS=['edition.weight.engagement','scoring.coverage','edition.weight.story','edition.weight.theme','scoring.social'];
async function scoringStored(workspaceId:string){
  return Object.fromEntries(await Promise.all(SCORING_SAVE_KEYS.map(async k=>[k,await getSetting(t.systemDb,workspaceId,k)])));
}
function checkedLabels(page:string){
  const doc=new JSDOM(page).window.document;
  return Object.fromEntries(SCORING_SAVE_KEYS.map(k=>{
    const c=doc.querySelector(`input[name="preset:${k}"]:checked`) as HTMLInputElement|null;
    return [k,c?c.closest('label')!.textContent!.trim():null];
  }));
}

test('an untouched Custom scoring value survives a save, and only the part that was changed moves',async()=>{
  const a=await fixture('UI scoring custom survives');
  await setSetting(t.systemDb,a.workspaceId,'edition.weight.story',0.7);
  await setSetting(t.systemDb,a.workspaceId,'scoring.coverage',0.2);
  let page=await a.browser.get(path);
  assert.equal(checkedLabels(page)['edition.weight.story'],'Custom (0.7)');
  let values=formValues(page,path);
  assert.equal(values['preset:edition.weight.story'],'custom');
  await a.browser.post(path,values,values.csrf!);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.weight.story'),0.7);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'scoring.coverage'),0.2);
  assert.equal((await sql`select 1 from setting_change where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length,0,'an untouched save records no scoring change');
  // Picking a step on one part leaves the other part's Custom value alone.
  values=formValues(await a.browser.get(path),path);values['preset:scoring.coverage']='more';
  await a.browser.post(path,values,values.csrf!);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'scoring.coverage'),0.3);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.weight.story'),0.7);
  // Leaving Custom for a step stores that step of the default, not of the Custom value.
  values=formValues(await a.browser.get(path),path);values['preset:edition.weight.story']='less';
  await a.browser.post(path,values,values.csrf!);
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'edition.weight.story'),0.5);
});

test('a stale or forged scoring choice stores nothing and keeps everything else',async()=>{
  const a=await fixture('UI scoring forged');
  const before=await scoringStored(a.workspaceId);
  const forged:Array<[string,string]>=[['edition.weight.engagement','off'],['scoring.social','bogus'],['scoring.coverage','__proto__'],['scoring.coverage','MORE'],['edition.weight.theme','2']];
  for(const [key,preset] of forged){
    const values=formValues(await a.browser.get(path),path);
    values[`preset:${key}`]=preset;values['preset:scoring.social']=key==='scoring.social'?preset:'more';
    await a.browser.post(path,values,values.csrf!);
    assert.deepEqual(await scoringStored(a.workspaceId),before,`${key}=${preset} saved nothing, not even the valid More beside it`);
    const doc=new JSDOM(await a.browser.get(path)).window.document;
    const links=[...doc.querySelectorAll('.notice--err[role="alert"] li a')].map(link=>link.getAttribute('href')!.slice(1));
    assert.ok(links.length>0,`${key}=${preset} shows the error summary`);
    for(const id of links) assert.ok(doc.getElementById(id),`error summary link #${id} resolves`);
    const part=SCORING_EXPECTED.find(p=>p.key===key)!;
    const message=doc.querySelector('.field__error[id^="scoring-preset-"]')!;
    assert.match(message.textContent!,new RegExp(`^${part.label}: choose`));
    assert.equal((doc.querySelector(`input[name="preset:${key}"]:checked`) as HTMLInputElement|null)?.value,'normal',`${key}=${preset}: the saved Normal stays checked rather than leaving the row empty`);
    const describedBy=doc.querySelector(`input[name="preset:${key}"]`)!.getAttribute('aria-describedby')!.split(/\s+/);
    assert.ok(describedBy.includes(message.id),'the radios point at the error');
  }
  // A forged exact number outside the rules is refused the same way, whatever the radio says.
  for(const bad of ['Infinity','1e999','NaN','-0.5','abc','']){
    const values=formValues(await a.browser.get(path),path);values['scoring.social']=bad;values['preset:scoring.social']='more';
    await a.browser.post(path,values,values.csrf!);
    assert.deepEqual(await scoringStored(a.workspaceId),before,`exact ${JSON.stringify(bad)} saved nothing`);
  }
});

test('an error elsewhere on the form keeps the scoring choices the reader made',async()=>{
  const a=await fixture('UI scoring keeps choices');
  await setSetting(t.systemDb,a.workspaceId,'edition.weight.story',0.7);
  let values=formValues(await a.browser.get(path),path);
  values['preset:edition.weight.engagement']='less';values['preset:scoring.coverage']='more';values['preset:scoring.social']='off';
  values['preset:edition.weight.story']='custom';
  values['edition.weight.theme']='3';values['edition.word_budget']='invalid';
  await a.browser.post(path,values,values.csrf!);
  assert.equal((await sql`select 1 from setting_change where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length,0);
  const page=await a.browser.get(path);
  assert.deepEqual(checkedLabels(page),{'edition.weight.engagement':'Less','scoring.coverage':'More','edition.weight.story':'Custom (0.7)','edition.weight.theme':'Custom (3)','scoring.social':'Off'});
  assert.equal(field(page,'edition.weight.theme'),'3','the exact number the reader typed is still in the box');
  // Fix the one error and save the re-rendered form as it stands: every choice lands.
  values=formValues(page,path);values['edition.word_budget']='1200';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await scoringStored(a.workspaceId),{'edition.weight.engagement':0.5,'scoring.coverage':0.3,'edition.weight.story':0.7,'edition.weight.theme':3,'scoring.social':0});
});

test('an invalid exact scoring number is not offered back as a Custom choice',async()=>{
  const a=await fixture('UI scoring invalid exact');
  const values=formValues(await a.browser.get(path),path);
  values['scoring.social']='-1';values['preset:scoring.social']='more';values['preset:scoring.coverage']='less';
  await a.browser.post(path,values,values.csrf!);
  const page=await a.browser.get(path);
  assert.equal(field(page,'scoring.social'),'-1','the typed number stays in the box beside its error');
  assert.deepEqual(checkedLabels(page),{'edition.weight.engagement':'Normal','scoring.coverage':'Less','edition.weight.story':'Normal','edition.weight.theme':'Normal','scoring.social':'More'});
  assert.doesNotMatch(page,/Custom \(-1\)/);
});

test('Reset scoring records one history row per changed key and shows only when something differs',async()=>{
  const a=await fixture('UI scoring reset history');
  const hasReset=(page:string)=>new JSDOM(page).window.document.querySelector('button[name="reset"][value="scoring"]')!==null;
  assert.equal(hasReset(await a.browser.get(path)),false,'nothing to reset at the defaults');
  await setSetting(t.systemDb,a.workspaceId,'scoring.social',0.2);
  await setSetting(t.systemDb,a.workspaceId,'edition.weight.engagement',0.5);
  await setSetting(t.systemDb,a.workspaceId,'scoring.min_similarity',0.3);
  let page=await a.browser.get(path);
  assert.equal(hasReset(page),true);
  const values=formValues(page,path);values.reset='scoring';values['preset:scoring.social']='less';values['edition.weight.theme']='5';
  await a.browser.post(path,values,values.csrf!);
  assert.deepEqual(await scoringStored(a.workspaceId),scoringDefaultsOf());
  assert.equal(await getSetting(t.systemDb,a.workspaceId,'scoring.min_similarity'),0.3,'minimum similarity is left alone');
  const rows=(await sql<{key:string;old_value:unknown;new_value:unknown;user_id:string}>`select key,old_value,new_value,user_id from setting_change where workspace_id=${a.workspaceId} order by key`.execute(t.systemDb)).rows;
  assert.deepEqual(rows.map(r=>[r.key,r.old_value,r.new_value]),[['edition.weight.engagement',0.5,1],['scoring.social',0.2,0.1]],'only the keys that moved are recorded');
  assert.ok(rows.every(r=>r.user_id===a.userId));
  page=await a.browser.get(path);
  assert.equal(hasReset(page),false);
  assert.match(page,/Default restored/);
});
function scoringDefaultsOf(){return Object.fromEntries(SCORING_SAVE_KEYS.map(k=>[k,settingDefault(k)]));}


test('Enter sends the Edition form to Save, not a Reset button', async () => {
  const a = await fixture('UI edition enter');
  await setSetting(t.systemDb, a.workspaceId, 'edition.word_budget', 2400);
  await setSetting(t.systemDb, a.workspaceId, 'scoring.coverage', 0.4);
  const page = await a.browser.get(path);
  const document = new JSDOM(page).window.document;
  const form = document.querySelector('form#edition-top') as HTMLFormElement;
  const submits = ([...form.querySelectorAll('button')] as HTMLButtonElement[]).filter(button => button.type === 'submit');
  assert.ok(submits.length > 1, 'the form has reset and Save buttons');
  const first = submits[0]!;
  assert.equal(first.hidden, true, 'the default button is hidden');
  assert.equal(first.getAttribute('name'), null, 'the main Save action has no name');
  assert.equal(first.getAttribute('value'), null);
  assert.notEqual(first.textContent?.trim(), 'Reset to default');
  assert.ok(submits.some(button => button.textContent?.includes('Save settings')), 'the real Save button is still there');

  // Submitting the fields with only the default button's values saves the edit and resets nothing.
  const values = formValues(page, path);
  assert.equal(values.reset, undefined);
  values['edition.word_budget'] = '1800';
  const response = await a.browser.post(path, values, values.csrf!);
  assert.equal(response.status, 303);
  assert.equal(await getSetting(t.systemDb, a.workspaceId, 'edition.word_budget'), 1800);
  assert.equal(await getSetting(t.systemDb, a.workspaceId, 'scoring.coverage'), 0.4);
});
