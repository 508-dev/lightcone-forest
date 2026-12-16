// Read-only stored-vector calibration. No model or network calls except the database.
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { readConfig } from '../src/config.ts';
import type { Database } from '../src/db/types.ts';
import { loadClicks } from '../src/interests/load.ts';
import { clusterClicks } from '../src/interests/cluster.ts';
import { dot, unit } from '../src/signals/vectors.ts';
const cfg=readConfig();
if(cfg.db.host!=='127.0.0.1'||cfg.db.port!==55432)throw new Error('Calibration expects the loopback development database.');
const pool=new Pool({host:cfg.db.host,port:cfg.db.port,database:cfg.db.database,...cfg.db.system,max:1,options:'-c default_transaction_read_only=on'});
const db=new Kysely<Database>({dialect:new PostgresDialect({pool})});
try {
  const evidence=await db.transaction().setAccessMode('read only').execute(async trx=>{
    if((await sql<{v:string}>`show transaction_read_only`.execute(trx)).rows[0] &&
      (await sql<{v:string}>`select current_setting('transaction_read_only') as v`.execute(trx)).rows[0]!.v!=='on')throw new Error('Read-only transaction required.');
    const legacy=!(await sql<{t:string|null}>`select to_regclass('interest_proposal')::text as t`.execute(trx)).rows[0]?.t;
    const workspaces=(await sql<{id:string}>`select distinct workspace_id as id from preference_event order by workspace_id`.execute(trx)).rows;
    const result=[];
    for(const ws of workspaces){
      const clicks=await loadClicks(trx,ws.id,legacy);const clusters=clusterClicks(clicks);
      const active=Number((await sql<{n:string}>`select count(*) as n from preference_event where workspace_id=${ws.id} and undone_at is null and kind<>'mute_topic'`.execute(trx)).rows[0]!.n);
      result.push({workspace:ws.id,active,withVectors:clicks.length,clusters:clusters.map(c=>({size:c.clicks.length,direction:c.direction,central:c.central.title,
        centralCosine:dot(unit(c.central.vec)!,c.centroid),leftOut:c.clicks.filter(v=>v.origin==='left_out').length})),
        minimums:[2,3,4].map(min=>({minimum:min,proposals:clusters.filter(c=>c.clicks.length>=min).length,
          unclustered:clusters.filter(c=>c.clicks.length<min).reduce((n,c)=>n+c.clicks.length,0),withoutVectors:active-clicks.length}))});
    }
    return result;
  });
  const out=fileURLToPath(new URL('../../../var/m9-calibration/',import.meta.url));await mkdir(out,{recursive:true});
  await writeFile(`${out}interests.json`,JSON.stringify(evidence,null,2)+'\n');
  console.log(JSON.stringify(evidence.map(({clusters,...rest})=>({...rest,clusterSizes:clusters.map(c=>c.size)})),null,2));
} finally {await db.destroy();}
