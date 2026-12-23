import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser } from './helpers.ts';
import { requestRun, recoverRuns } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { withUserScope } from '../src/db/scope.ts';

test('pipeline requests are atomic, isolated, run in-process without cron, and recover interruptions',async()=> {
  const t=await setupTestDb();
  try {
    const a=await createWorkspaceUser(t.systemDb,'Pipeline A','a');
    const b=await createWorkspaceUser(t.systemDb,'Pipeline B','b');
    const requests=await Promise.all(Array.from({length:3},()=>requestRun(t.systemDb,a.workspaceId,a.userId,'2026-01-01',['feeds'])));
    assert.equal(new Set(requests.map(r=>r.id)).size,1);
    const hidden=await withUserScope(t.appDb,b.userId,b.workspaceId,db=>sql`select * from pipeline_run`.execute(db));
    assert.equal(hidden.rows.length,0);
    const jobs=await startJobs(t.systemPool,t.systemDb,{feeds:async()=>({message:'Fetched.',counts:{fetched:2}})});
    try {
      const deadline=Date.now()+10000;
      while(Date.now()<deadline) {
        const row=(await sql<{status:string}>`select status from pipeline_run where id=${requests[0]!.id}`.execute(t.systemDb)).rows[0]!;
        if(row.status==='done')break;
        await new Promise(r=>setTimeout(r,50));
      }
      assert.equal((await sql<{status:string}>`select status from pipeline_run where id=${requests[0]!.id}`.execute(t.systemDb)).rows[0]!.status,'done');
      assert.equal((await sql`select * from graphile_worker._private_known_crontabs`.execute(t.systemDb)).rows.length,0);
    } finally {await jobs.stop();}
    const r=await requestRun(t.systemDb,a.workspaceId,a.userId,'2026-01-02',['feeds']);
    await sql`update pipeline_run set status='running' where id=${r.id}`.execute(t.systemDb);
    await recoverRuns(t.systemDb);
    assert.equal((await sql<{status:string}>`select status from pipeline_run where id=${r.id}`.execute(t.systemDb)).rows[0]!.status,'failed');
  } finally {await teardownTestDb(t);}
});

import { createServer } from 'node:http';
import { readConfig } from '../src/config.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { ingestSource } from '../src/ingest.ts';

async function waitRun(t:Awaited<ReturnType<typeof setupTestDb>>,id:string) {
  for(let i=0;i<400;i++) {
    const r=(await sql<{status:string}>`select status from pipeline_run where id=${id}`.execute(t.systemDb)).rows[0]!;
    if(!['queued','running','cancelling'].includes(r.status))return r.status;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw new Error('Run did not finish');
}
test('partial article and summary failures still build; unavailable models stop before build',async()=> {
  const server=createServer(async(req,res)=> {
    let body='';for await(const chunk of req)body+=chunk;
    res.setHeader('content-type','application/json');
    if(req.url==='/models')return res.end('{}');
    if(req.url==='/embeddings')return res.end(JSON.stringify({data:[{embedding:[1,0,0]}]}));
    const content=body.includes('broken-summary')?'invalid JSON':JSON.stringify({summary:'A useful summary.',one_line:'A useful story.',key_points:[]});
    res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as {port:number}).port;
  const t=await setupTestDb();
  try {
    const a=await createWorkspaceUser(t.systemDb,'Partial edition','reader');
    const source=(await sql<{id:string}>`insert into source(kind,platform,key,scope) values('rss','rss','partial','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into subscription(workspace_id,source_id) values(${a.workspaceId},${source})`.execute(t.systemDb);
    const ingested=await ingestSource(t.systemDb,source,Array.from({length:8},(_,i)=>({sourcePlatform:'rss',sourceId:String(i),type:'article',
      title:`Story ${i}`,published:'2026-01-01T12:00:00.000Z',url:'https://article.example.test/refused',
      content:i<3?'too short':`${i===3?'broken-summary':'good'} ${'Useful story text. '.repeat(160)}`})));
    assert.equal(ingested.accepted,8);
    const config=readConfig();
    const enrich=readEnrichConfig({LF_LLM_BASE_URL:`http://127.0.0.1:${port}`,LF_LLM_MODEL:'test-chat',LF_EMBEDDING_BASE_URL:`http://127.0.0.1:${port}`,LF_EMBEDDING_MODEL:'test-embedding',LF_WAYBACK_FALLBACK:'false'});
    const fetchFn=async(url:string)=>{if(url.endsWith('/robots.txt'))return new Response('');throw new Error('Fixture article timeout');};
    const jobs=await startJobs(t.systemPool,t.systemDb,pipelineHandlers(t.systemDb,config,{enrich,network:{resolveFn:async()=>[{address:'93.184.216.34',family:4}],fetchFn}}));
    try {
      const r=await requestRun(t.systemDb,a.workspaceId,a.userId,'2026-01-01',['enrich','build']);
      assert.equal(await waitRun(t,r.id),'done');
      const step=(await sql<{status:string;counts:{failed:number;total:number}}> `select status,counts from pipeline_step where run_id=${r.id} and name='enrich'`.execute(t.systemDb)).rows[0]!;
      assert.equal(step.status,'done');assert.equal(step.counts.total,8);assert.equal(step.counts.failed,4);
      assert.equal((await sql`select id from edition where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length,1);
    }finally{await jobs.stop();}
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    const jobs2=await startJobs(t.systemPool,t.systemDb,pipelineHandlers(t.systemDb,config,{enrich,network:{resolveFn:async()=>[{address:'93.184.216.34',family:4}],fetchFn}}));
    try {
      const r=await requestRun(t.systemDb,a.workspaceId,a.userId,'2026-01-02',['enrich','build']);
      assert.equal(await waitRun(t,r.id),'failed');
      const steps=(await sql<{name:string;status:string;message:string}>`select name,status,message from pipeline_step where run_id=${r.id}`.execute(t.systemDb)).rows;
      assert.match(steps.find(s=>s.name==='enrich')!.message,/language model did not answer\. Check it under Settings → Models/);
      assert.equal(steps.find(s=>s.name==='build')!.status,'skipped');
    }finally{await jobs2.stop();}
  }finally{server.close();await teardownTestDb(t);}
});

import { cancelRun } from '../src/pipeline/runs.ts';
test('Stop cancels a running step between items and cancels the steps after it',async()=> {
  const t=await setupTestDb();
  try {
    const a=await createWorkspaceUser(t.systemDb,'Pipeline stop','a');
    let processed=0,built=false;
    const jobs=await startJobs(t.systemPool,t.systemDb,{
      feeds:async ctx=> {
        for(let i=0;i<200;i++) { await ctx.check(); processed++; await ctx.progress({fetched:processed},'Working.'); await new Promise(r=>setTimeout(r,20)); }
        return {message:'Finished every item.'};
      },
      build:async()=>{built=true;return {message:'Built.'};},
    });
    try {
      const r=await requestRun(t.systemDb,a.workspaceId,a.userId,'2026-01-03',['feeds','build']);
      await waitRunState(t,()=>processed>=3);
      await cancelRun(t.systemDb,a.workspaceId,r.id);
      assert.equal(await waitRun(t,r.id),'cancelled');
      const stopped=processed;
      const steps=(await sql<{name:string;status:string;message:string}>`select name,status,message from pipeline_step where run_id=${r.id} order by position`.execute(t.systemDb)).rows;
      assert.deepEqual(steps.map(s=>[s.name,s.status]),[['feeds','cancelled'],['build','cancelled']]);
      assert.equal(steps[0]!.message,'Stopped by the reader.');
      assert.ok(stopped<200,'stopped before the last item');
      await new Promise(r=>setTimeout(r,200));
      assert.equal(processed,stopped,'no more items after Stop');
      assert.equal(built,false);
    } finally {await jobs.stop();}
  } finally {await teardownTestDb(t);}
});
async function waitRunState(_t:unknown,ready:()=>boolean) {
  for(let i=0;i<400&&!ready();i++) await new Promise(r=>setTimeout(r,25));
  assert.ok(ready());
}

import { fakeModels, deadUrl, enrichFor } from './run-fixtures.ts';
test('an unreachable embedding endpoint fails enrich with its setting named and skips the build',async()=> {
  const models=await fakeModels();
  const t=await setupTestDb();
  try {
    const a=await createWorkspaceUser(t.systemDb,'Embedding down','a');
    const jobs=await startJobs(t.systemPool,t.systemDb,pipelineHandlers(t.systemDb,readConfig(),{enrich:enrichFor(models.url,await deadUrl())}));
    try {
      const r=await requestRun(t.systemDb,a.workspaceId,a.userId,'2026-01-04',['enrich','build']);
      assert.equal(await waitRun(t,r.id),'failed');
      const steps=(await sql<{name:string;status:string;message:string}>`select name,status,message from pipeline_step where run_id=${r.id} order by position`.execute(t.systemDb)).rows;
      assert.equal(steps[0]!.message,'The embedding model did not answer. Check it under Settings → Models.');
      assert.equal(steps[1]!.status,'skipped');
    } finally {await jobs.stop();}
  } finally {await models.close();await teardownTestDb(t);}
});

test('the in-process runner leaves old cron bookkeeping alone and never fetches jobs with legacy task names',async()=> {
  const t=await setupTestDb();
  try {
    const a=await createWorkspaceUser(t.systemDb,'Legacy jobs','a');
    // As if worker.ts and its crontab once ran against this database.
    await sql`insert into graphile_worker._private_known_crontabs(identifier,known_since,last_execution) values('legacy_daily',now()-interval '30 days',now()-interval '1 day')`.execute(t.systemDb);
    await sql`select graphile_worker.add_job('enrich_listing','{"listing":"hn:front:2026-01-01"}'::json)`.execute(t.systemDb);
    const r=await requestRun(t.systemDb,a.workspaceId,a.userId,'2026-01-05',['feeds']);
    const jobs=await startJobs(t.systemPool,t.systemDb,{feeds:async()=>({message:'Fetched.'})});
    try { assert.equal(await waitRun(t,r.id),'done'); await new Promise(resolve=>setTimeout(resolve,500)); }
    finally {await jobs.stop();}
    assert.equal((await sql`select identifier from graphile_worker._private_known_crontabs where identifier='legacy_daily'`.execute(t.systemDb)).rows.length,1);
    const legacy=(await sql<{attempts:number;locked_at:Date|null}>`select j.attempts,j.locked_at from graphile_worker._private_jobs j
      join graphile_worker._private_tasks k on k.id=j.task_id where k.identifier='enrich_listing'`.execute(t.systemDb)).rows;
    assert.equal(legacy.length,1); assert.equal(legacy[0]!.attempts,0); assert.equal(legacy[0]!.locked_at,null);
  } finally {await teardownTestDb(t);}
});

import { feedsStatus, feedsMessage } from '../src/pipeline/steps.ts';
import type { Run } from '../src/pipeline/runs.ts';
test('the Feeds step fails only when every due feed failed; some failures are reported and the run goes on',{timeout:30000},async()=> {
  assert.equal(feedsStatus(0,0),'skipped');assert.equal(feedsStatus(4,3),'done');assert.equal(feedsStatus(3,3),'failed');
  assert.equal(feedsMessage(5,3),"3 feeds couldn't be fetched; see Sources → Feeds. 2 feeds polled.");
  assert.equal(feedsMessage(1,1),"The due feed couldn't be fetched; see Sources → Feeds.");
  const t=await setupTestDb();
  try {
    const a=await createWorkspaceUser(t.systemDb,'Feed health','a');
    const rss='<rss version="2.0"><channel><title>Fine</title><item><guid>1</guid><title>One</title><link>https://fine.example.test/1</link></item></channel></rss>';
    for(const host of ['fine','broken','gone']) {
      const id=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id,config) values('rss','rss',${host},'personal',${a.workspaceId},
        ${JSON.stringify({url:`https://${host}.example.test/feed`,title:host,consecutiveErrors:0})}::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
      await sql`insert into subscription(workspace_id,source_id) values(${a.workspaceId},${id})`.execute(t.systemDb);
    }
    const fetchFn=async(url:string)=>url.startsWith('https://fine.')?new Response(rss):url.startsWith('https://gone.')?new Response('',{status:410}):new Response('',{status:503,headers:{'retry-after':'0'}});
    const handlers=pipelineHandlers(t.systemDb,readConfig(),{network:{fetchFn,resolveFn:async()=>[{address:'93.184.216.34',family:4}]}});
    const ctx={run:{workspace_id:a.workspaceId,day:'2026-01-06'} as Run,signal:new AbortController().signal,check:async()=>{},progress:async()=>{}};
    const partial=await handlers.feeds!(ctx);
    assert.equal(partial.status,'done');
    assert.deepEqual(partial.counts,{fetched:1,new:1,failed:2});
    assert.equal(partial.message,"2 feeds couldn't be fetched; see Sources → Feeds. 1 feed polled.");
    // Every due feed failing is a failed step. Only the broken one is due again (the gone one is dead).
    await sql`update source set ui_last_fetch_at=null,config=config-'nextPollAt' where key in ('broken','gone')`.execute(t.systemDb);
    const all=await handlers.feeds!(ctx);
    assert.equal(all.status,'failed');assert.equal(all.message,"The due feed couldn't be fetched; see Sources → Feeds.");
  } finally {await teardownTestDb(t);}
});
