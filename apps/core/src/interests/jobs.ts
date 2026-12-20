import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { workspaceQueue } from '../pipeline/runs.ts';
import { proposeInterests } from './proposals.ts';
import { recordErrorSafely } from '../operations/errors.ts';
export interface InterestJob { id:string;workspace_id:string;user_id:string;status:string;message:string;created_at:Date;finished_at:Date|null }
export async function requestProposals(db:Kysely<Database>,workspace:string,user:string):Promise<InterestJob> {
  return db.transaction().execute(async trx=>{
    await sql`select pg_advisory_xact_lock(hashtextextended(${workspace},9))`.execute(trx);
    const active=(await sql<InterestJob>`select * from interest_job where workspace_id=${workspace} and status in ('queued','running')`.execute(trx)).rows[0];
    if(active)return active;
    const job=(await sql<InterestJob>`insert into interest_job(workspace_id,user_id) values(${workspace},${user}) returning *`.execute(trx)).rows[0]!;
    await sql`select graphile_worker.add_job('interest_proposals',${JSON.stringify({id:job.id})}::json,
      queue_name:=${workspaceQueue(workspace)},max_attempts:=1,job_key:=${`interests:${job.id}`})`.execute(trx);
    return job;
  });
}
export async function runProposalJob(db:Kysely<Database>,config:EnrichConfig,payload:unknown,check:()=>void=()=>{}):Promise<void> {
  const id=(payload as {id?:unknown})?.id;if(typeof id!=='string')return;
  const job=(await sql<InterestJob>`update interest_job set status='running',message='Grouping unreviewed clicks.' where id::text=${id} and status='queued' returning *`.execute(db)).rows[0];
  if(!job)return;
  try {
    check();
    const n=await proposeInterests(db,job.workspace_id,job.user_id,config,async message=>{
      check();await sql`update interest_job set message=${message} where id=${job.id}`.execute(db);
    });
    await sql`update interest_job set status='done',message=${`${n} proposals ready to review. Nothing has been accepted.`},finished_at=now() where id=${job.id}`.execute(db);
  } catch (error) {
    await recordErrorSafely(db, { place: 'task:interest_proposals', code: 'job-failed', error });
    await sql`update interest_job set status='failed',message='Proposals could not finish. Try again.',finished_at=now() where id=${job.id}`.execute(db);
  }
}
