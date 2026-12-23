// Run manually with Node 22. Uses only scratch databases, fake models and loopback.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb } from '../test/helpers.ts';
import { signedIn, PASSWORD, fakeModels, enrichFor } from '../test/run-fixtures.ts';
import { readConfig } from '../src/config.ts';
import { buildFeedbackUrl } from '../src/links.ts';
import { renderEdition } from '../src/edition/render.ts';
// @ts-expect-error Dependency-free JavaScript browser driver.
import { browser, until } from './ui-browser.mjs';

// M8: screenshots also cover a widely covered story and the left-out page. M9: the Interests page with a proposal.
const out = 'var/m9-screenshots';
const port = 47833, base = `http://127.0.0.1:${port}`, day = '2026-11-20';
await mkdir(out,{recursive:true});
const t=await setupTestDb();
let server: ReturnType<typeof serve> | undefined;
let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
try {
  models=await fakeModels();
  const config={...readConfig(),db:t.config,port,publicBaseUrl:base};
  const reader=await signedIn(t,'UI smoke',{enrich:enrichFor(models.url),jobsEnabled:false},{},config);
  const source=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
    values('imap','email','smoke','personal',${reader.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const item=(await sql<{id:string}>`insert into item(source_id,source_platform,source_item_id,type,title,owner_workspace_id)
    values(${source},'email','smoke-story','article','Community library lends repair tools',${reader.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const link=(action:'like_story'|'less_story'|'like_theme'|'less_theme'|'like_topic'|'less_topic'|'mute_topic',target=item)=>buildFeedbackUrl(base,config.linkSecret,
    {workspace:reader.workspaceId,user:reader.userId,action,target,edition:day,exp:Math.floor(Date.now()/1000)+3600});
  await sql`insert into social_digest(workspace_id,day,status,digest) values(${reader.workspaceId},${day},'done',
    ${JSON.stringify({topics:[{id:'smoke-topic',title:'Community gardens',centroid:[1,0,0]}]})}::jsonb)`.execute(t.systemDb);
  const content=renderEdition({day,style:'editorial',showThemeLinks:true,storyCount:2,minutes:2,models:[],omittedCount:0,briefs:[],
    leads:[{rank:1,title:'Community library lends repair tools',url:'https://library.example.test/tools',domain:'library.example.test',
      points:12,comments:3,discussionUrl:'',summary:'A community library has opened a collection of repair tools. Readers can borrow a kit, attend a workshop and share what they learn.',
      keyPoints:[],narrative:'Readers discuss how shared tools can make repairs more affordable.',quotes:[],likeHref:link('like_story'),lessHref:link('less_story'),
      themeLinks:[{theme:'Repair',likeHref:link('like_theme','Repair'),lessHref:link('less_theme','Repair')}],archived:false,anchor:'story-'+item,
      widely:3,alsoCovered:[{source:'Hacker News',url:'https://news.ycombinator.com/item?id=1'},{source:'Repair Weekly',url:'https://repair.example.test/tools'}]}],
    sections:[{name:'Science',briefs:[{title:'A new garden opens',url:'https://garden.example.test/news',domain:'garden.example.test',points:0,oneLine:'Neighbours are planting a shared garden.',likeHref:link('like_story'),isHn:false}],omittedCount:0,isHn:false}],
    social:{summary:'Today: shared tools and new gardens.',topics:[{title:'Community gardens',summary:'People you follow are exchanging planting advice.',people:3,posts:4,networks:['Mastodon'],links:[],likeHref:link('like_topic','smoke-topic'),lessHref:link('less_topic','smoke-topic'),muteHref:link('mute_topic','smoke-topic')}]}});
  // M9: an accepted interest and a proposal to review, for the Interests screenshots.
  await sql`insert into interest(workspace_id,user_id,text,note,direction,weight,origin,status) values
    (${reader.workspaceId},${reader.userId},'Community repair cafés','Tool libraries and fix-it events.','more',2,'manual','accepted'),
    (${reader.workspaceId},${reader.userId},'Celebrity gadget unboxings',null,'less',1.5,'clicks','accepted')`.execute(t.systemDb);
  await sql`insert into interest_proposal(workspace_id,user_id,text,note,direction,weight,kind,support,centroid,flags,prompt_version) values
    (${reader.workspaceId},${reader.userId},'Shared community gardens','Allotments, seed swaps and planting advice.','more',1.6,'new',
     ${JSON.stringify(['Seed swap draws a crowd','Allotment waiting lists grow','Neighbours plant a shared garden'].map((title,n)=>({id:`00000000-0000-4000-8000-00000000000${n}`,title,direction:'more',createdAt:'2026-11-19T09:00:00.000Z',origin:n===0?'left_out':'edition',private:false})))}::jsonb,
     '{1,0,0}',${['includes clicks from left out']}::text[],'interest-wording-v1')`.execute(t.systemDb);
  // A failing feed for the Sources & feeds health screenshot. Nothing is fetched: Try again is never pressed.
  const feed=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id,config) values('rss','rss','smoke-feed','personal',${reader.workspaceId},
    ${JSON.stringify({url:'https://feeds.example.test/repair.xml',title:'Repair café notes',consecutiveErrors:3,lastStatus:null,lastError:'timed out',
      lastPollAt:'2026-11-20T08:00:00Z',lastErrorAt:'2026-11-20T08:00:00Z',lastSuccessAt:'2026-11-18T08:00:00Z',nextPollAt:'2026-11-20T08:08:00Z'})}::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id,source_id) values(${reader.workspaceId},${feed})`.execute(t.systemDb);
  // What was left out: one story per reason, recorded as a build records them.
  const extra=async(key:string,title:string)=>(await sql<{id:string}>`insert into item(source_id,source_platform,source_item_id,type,title,owner_workspace_id)
    values(${source},'email',${key},'article',${title},${reader.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const left=[await extra('smoke-fit','Bicycle kitchen extends its opening hours'),await extra('smoke-unready','A story whose article could not be fetched'),
    await extra('smoke-lowered','Yet another gadget launch'),await extra('smoke-grouped','Library lends tools to neighbours')];
  const trace={stories:[{itemId:item,title:'Community library lends repair tools',section:'Science',decision:'lead',score:1},
    {itemId:left[0],title:'Bicycle kitchen extends its opening hours',url:'https://bikes.example.test/hours',gist:'Volunteers will open on Sundays too.',source:'Repair Weekly',
      section:'Science',decision:'omitted',score:0.42,leftOut:{reason:'didnt_fit',rank:3,score:0.42,cut:0.55}},
    {itemId:left[1],title:'A story whose article could not be fetched',url:'https://blocked.example.test/a',source:'Repair Weekly',section:'Science',decision:'omitted',score:0.3,
      leftOut:{reason:'not_ready',rank:4,score:0.3,cut:0.55,text:'failed',summary:'missing'}},
    {itemId:left[2],title:'Yet another gadget launch',url:'https://gadgets.example.test/launch',gist:'A launch event, again.',source:'Hacker News',section:'Hacker News',decision:'omitted',score:-0.2,
      leftOut:{reason:'lowered',rank:9,score:-0.2,cut:0.4,without:0.8,preferences:['avoids stories you disliked (0.91)']}}],
    grouped:[{itemId:left[3],title:'Library lends tools to neighbours',url:'https://news.example.test/library',source:'The Invented Letter',section:'Newsletters',score:0.5,
      groupedInto:item,groupedIntoTitle:'Community library lends repair tools',groupedIntoShown:true,tier:'title'}],leftOutCount:4,sectionOrder:['Hacker News','Science','Newsletters']};
  const edition=(await sql<{id:string}>`insert into edition(workspace_id,kind,period,title,html,trace)
    values(${reader.workspaceId},'daily',${day},'Your daily edition',${content},${JSON.stringify(trace)}) returning id`.execute(t.systemDb)).rows[0]!.id;
  await new Promise<void>(resolve=>{server=serve({fetch:reader.app.fetch,hostname:'127.0.0.1',port},()=>resolve());});
  for(const kind of ['firefox','firefox-dark','chromium']) {
    const b=await browser(kind);
    try {
      await b.navigate(base+'/login');
      await b.evaluate(`(()=>{document.querySelector('#email').value=${JSON.stringify(reader.email)};document.querySelector('#password').value=${JSON.stringify(PASSWORD)};return true})()`);
      await b.click('form[action="/login"] button');
      await until(()=>b.evaluate('location.pathname==="/today" && !!document.querySelector("#day")'));
      await b.navigate(`${base}/editions/${edition}`);
      await b.evaluate('window.smokeDocument=1');
      const vote='#edition a[href*="/f/"]';
      await b.click(vote);
      await until(()=>b.evaluate('document.querySelector("#live-status").textContent==="Saved"'));
      assert.equal(await b.evaluate('window.smokeDocument'),1);
      assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(vote)}).getAttribute('aria-pressed')`),'true');
      await b.click(vote);
      await until(()=>b.evaluate('document.querySelector("#live-status").textContent==="Undone"'));
      assert.equal(await b.evaluate('window.smokeDocument'),1);
      // Theme and topic controls use the same in-place path, including absolute URLs.
      for(const label of ['Repair','Community gardens','Mute']) {
        const expression=label==='Mute'?`[...document.querySelectorAll('#edition .votes a')].find(a=>a.getAttribute('aria-label')?.startsWith('Mute this topic'))`:label==='Repair'?`[...document.querySelectorAll('#edition .tune a')].find(a=>a.getAttribute('aria-label')?.startsWith('More like theme Repair'))`:
          `[...document.querySelectorAll('#edition h3')].find(h=>h.textContent==='Community gardens').nextElementSibling.nextElementSibling.querySelector('a')`;
        await b.evaluate(`(()=>{(${expression}).click();return true})()`);
        await until(()=>b.evaluate('document.querySelector("#live-status").textContent==="Saved"'));
        await b.evaluate(`(()=>{(${expression}).click();return true})()`);
        await until(()=>b.evaluate('document.querySelector("#live-status").textContent==="Undone"'));
      }
      // Vote pills: grouped, separators hidden, a visible pressed state. Leave one pressed for the screenshots.
      assert.equal(await b.evaluate(`getComputedStyle(document.querySelector('#edition .votes .sep')).display`),'none');
      const idle=await b.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(vote)})).backgroundColor`);
      await b.click(vote);
      await until(()=>b.evaluate('document.querySelector("#live-status").textContent==="Saved"'));
      assert.notEqual(await b.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(vote)})).backgroundColor`),idle,'pressed state is visible');
      await b.evaluate(`(()=>{document.querySelector('#edition .votes').scrollIntoView({block:'center'});return true})()`);
      for(const width of [1200,390]) for(const scheme of (kind==='firefox'?['light']:kind==='firefox-dark'?['dark']:['light','dark'])) {
        await b.viewport(width,900);await b.scheme(scheme);
        assert.equal(await b.evaluate('document.documentElement.scrollWidth<=innerWidth'),true,'no horizontal overflow');
        await b.evaluate(`(()=>{document.querySelector('#edition .votes').scrollIntoView({block:'center'});return true})()`);
        await b.screenshot(`${out}/${kind}-${width}-${scheme}.png`);
      }
      // M8: the widely covered lead, then the left-out page, with an in-place vote and Undo.
      if(kind!=='chromium') {
        await b.viewport(1200,900);await b.scheme(kind==='firefox'?'light':'dark');
        await b.evaluate(`(()=>{document.querySelector('#edition h2[id] + p').scrollIntoView({block:'center'});return true})()`);
        assert.equal(await b.evaluate(`document.querySelector('#edition h2[id] + p').textContent.includes('Widely covered · 3 sources · Also covered by: Hacker News, Repair Weekly')`),true);
        await b.screenshot(`${out}/${kind}-grouped-1200.png`);
      }
      await b.navigate(`${base}/editions/${edition}/left-out`);await b.evaluate('window.smokeDocument=6');
      const leftVote='#left-out a.vote';
      await b.click(leftVote);
      await until(()=>b.evaluate('document.querySelector("#live-status").textContent==="Saved"'));
      assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(leftVote)}).getAttribute('aria-pressed')`),'true');
      assert.equal((await sql<{origin:string}>`select origin from preference_event where workspace_id=${reader.workspaceId} and undone_at is null and origin='left_out'`.execute(t.systemDb)).rows.length,1);
      await b.click(leftVote);
      await until(()=>b.evaluate('document.querySelector("#live-status").textContent==="Undone"'));
      assert.equal(await b.evaluate('window.smokeDocument'),6,'no reload');
      for(const width of [1200,390]) for(const scheme of (kind==='firefox'?['light']:kind==='firefox-dark'?['dark']:['light','dark'])) {
        await b.viewport(width,900);await b.scheme(scheme);
        assert.equal(await b.evaluate('document.documentElement.scrollWidth<=innerWidth'),true,'no horizontal overflow');
        await b.screenshot(`${out}/${kind}-left-out-${width}-${scheme}.png`);
      }
      await b.navigate(base+'/settings/interests');
      assert.equal(await b.evaluate('document.body.textContent.includes("Shared community gardens") && !!document.querySelector("#filter-file")'),true);
      for(const width of [1200,390]) for(const scheme of (kind==='firefox'?['light']:kind==='firefox-dark'?['dark']:['light','dark'])) {
        await b.viewport(width,900);await b.scheme(scheme);
        assert.equal(await b.evaluate('document.documentElement.scrollWidth<=innerWidth'),true,'no horizontal overflow');
        await b.screenshot(`${out}/${kind}-interests-${width}-${scheme}.png`);
        await b.evaluate(`(()=>{document.querySelector('#interest-review article').scrollIntoView({block:'start'});return true})()`);
        await b.screenshot(`${out}/${kind}-proposal-${width}-${scheme}.png`);
      }
      await b.viewport(1200,900);
      // Today, live: the run's progress updates in place and ends with a link to the edition.
      const run=(await sql<{id:string}>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,status,started_at)
        values(${reader.workspaceId},${reader.userId},${day},array['feeds','build'],'running',now()) returning id`.execute(t.systemDb)).rows[0]!.id;
      await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,message) values
        (${run},${reader.workspaceId},'feeds',0,'running','Polling feeds.'),(${run},${reader.workspaceId},'build',1,'queued','Waiting.')`.execute(t.systemDb);
      await b.navigate(`${base}/today?run=${run}`);await b.evaluate('window.smokeDocument=5');
      assert.equal(await b.evaluate('!!document.querySelector("#run-progress[data-poll]")'),true);
      await sql`update pipeline_step set status='done',message='3 feeds polled.' where run_id=${run} and name='feeds'`.execute(t.systemDb);
      await until(()=>b.evaluate('document.querySelector("#run-progress").textContent.includes("3 feeds polled.")'));
      await sql`update pipeline_step set status='done',message='Built.' where run_id=${run} and name='build'`.execute(t.systemDb);
      await sql`update pipeline_run set status='done',finished_at=now() where id=${run}`.execute(t.systemDb);
      await until(()=>b.evaluate('document.querySelector("#live-status").textContent.startsWith("Run finished:")'));
      assert.equal(await b.evaluate(`!document.querySelector('#run-progress[data-poll]') && !!document.querySelector('.today-main a[href="/editions/${edition}"]')`),true);
      assert.equal(await b.evaluate('window.smokeDocument'),5,'no reload');
      if(kind==='firefox') { await b.viewport(1200,900); await b.screenshot(`${out}/firefox-today-run-done.png`); }

      await b.navigate(base+'/sources');
      assert.equal(await b.evaluate('[...document.querySelectorAll("li.feed-row")].some(x=>x.querySelector("button")?.textContent==="Try again now")'),true);
      for(const [width,scheme] of (kind==='firefox'?[[1200,'light']]:kind==='firefox-dark'?[[390,'dark']]:[]) as Array<[number,string]>) {
        await b.viewport(width,900);await b.evaluate(`(()=>{[...document.querySelectorAll('li.feed-row')].find(x=>x.querySelector('button')?.textContent==='Try again now')?.scrollIntoView({block:'center'});return true})()`);
        await b.screenshot(`${out}/${kind}-sources-${width}-${scheme}.png`);
      }
      await b.viewport(1200,900);
      await b.navigate(base+'/settings/edition');await b.evaluate('window.smokeDocument=2');
      await b.evaluate(`(()=>{document.querySelector('[name="edition.word_budget"]').value='2400';return true})()`);
      await b.click('form[action="/settings/edition"] button:not([name])');
      await until(()=>b.evaluate('!!document.querySelector(".notice--ok")'));
      assert.equal(await b.evaluate('window.smokeDocument'),2);
      await b.navigate(base+'/sources/devices');await b.evaluate('window.smokeDocument=3');
      await b.evaluate(`(()=>{document.querySelector('#name').value='Smoke device';return true})()`);
      await b.click('form[action="/sources/devices"] button');
      await until(()=>b.evaluate('!!document.querySelector("#device-token")'));
      assert.equal(await b.evaluate('window.smokeDocument'),3);
      await b.click('a[data-confirm]');await until(()=>b.evaluate('!!document.querySelector("dialog[open]")'));
      assert.equal(await b.evaluate('document.activeElement.textContent'),'Cancel');
      await b.click('dialog form[method="dialog"] button');
      await until(()=>b.evaluate('!document.querySelector("dialog")'));
      assert.equal(await b.evaluate('!!document.querySelector("a[data-confirm]")'),true);
      await b.click('a[data-confirm]');await until(()=>b.evaluate('!!document.querySelector("dialog[open]")'));
      await b.click('dialog form[method="post"] button');
      await until(()=>b.evaluate('!document.querySelector("dialog") && !document.querySelector("a[data-confirm]")'));
      assert.equal(await b.evaluate('window.smokeDocument'),3);
      // A swapped form never POSTs twice: an unswappable response leads to a GET; only a network error resubmits.
      for(const [mode,label,expected] of [['response','Fallback answered',0],['network','Fallback offline',1]] as const) {
        const name=`${label} ${kind}`;
        await b.navigate(base+'/settings/delivery');await b.evaluate('window.smokeDocument=4');
        await b.evaluate(`(()=>{window.fetch=${mode==='response'?"async()=>new Response('upstream',{status:502,headers:{'content-type':'text/plain'}})":"async()=>{throw new TypeError('offline')}"};
          document.querySelector('#name').value=${JSON.stringify(name)};return true})()`);
        await b.click('form[action="/settings/delivery/feed-reader"] button');
        await until(()=>b.evaluate('window.smokeDocument!==4 && document.readyState==="complete" && location.pathname.startsWith("/settings/delivery")').catch(()=>false));
        const count=(await sql<{n:number}>`select count(*)::int as n from api_token where workspace_id=${reader.workspaceId} and name=${name}`.execute(t.systemDb)).rows[0]!.n;
        assert.equal(count,expected,`${mode}: ${name}`);
        await sql`update api_token set revoked_at=now() where workspace_id=${reader.workspaceId} and name=${name}`.execute(t.systemDb);
      }
      console.log(`${kind}: sign-in, story/theme/topic/mute save/undo, widely covered, left-out vote/undo, setting save, token create, live run progress, feed health, cancel/confirm revoke; no double POST on fallback; screenshots passed`);
    } finally {await b.close();}
  }
} finally {
  if(server){if ('closeAllConnections' in server) server.closeAllConnections();await new Promise<void>(resolve=>server!.close(()=>resolve()));}
  await models?.close();await teardownTestDb(t);
}
