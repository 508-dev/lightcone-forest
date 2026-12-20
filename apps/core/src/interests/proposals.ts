import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { ensureThemeQueryEmbeddings } from '../enrich/embedding.ts';
import { completeJson } from '../enrich/complete.ts';
import { QuotaError } from '../quotas.ts';
import { getSetting } from '../edition/settings.ts';
import { dot, unit } from '../signals/vectors.ts';
import { listInterests, interestInput, type Interest } from './store.ts';
import { clusterClicks, grounded, supportWeight, type Click } from './cluster.ts';
import { loadClicks } from './load.ts';
import { fallbackTitle, WORDING_PROMPT, wordingMessages, wordingSchema } from './wording.ts';

export interface Support extends Omit<Click,'vec'> {}
export interface Proposal {
  id:string;workspace_id:string;user_id:string|null;text:string;note:string|null;direction:'more'|'less';weight:number;
  kind:'new'|'support'|'conflict';status:'proposed'|'accepted'|'rejected';support:Support[];centroid:number[];flags:string[];
  target_id:string|null;target_revision:number|null;interest_id:string|null;created_at:Date;
}
export async function listProposals(db: Kysely<Database>,workspace:string): Promise<Proposal[]> {
  return (await sql<Proposal>`select * from interest_proposal where workspace_id=${workspace} and status='proposed' order by created_at,id`.execute(db)).rows;
}
export async function proposeInterests(db: Kysely<Database>,workspace:string,user:string,config:EnrichConfig,
  progress:(message:string)=>Promise<void>=async()=>{}, now=new Date()): Promise<number> {
  // One proposal generation/review per workspace; a CLI invocation and a queued job cannot cover the same clicks.
  return db.transaction().execute(async trx=>{
    await sql`select pg_advisory_xact_lock(hashtextextended(${workspace},9))`.execute(trx);
    const clicks=await loadClicks(trx,workspace,false,config.embedding.model);
    const min=Number(await getSetting(trx,workspace,'interests.min_support'));
    const floor=Number(await getSetting(trx,workspace,'interests.grounding_floor'));
    const close=Number(await getSetting(trx,workspace,'interests.match_threshold'));
    const clusters=clusterClicks(clicks,Number(await getSetting(trx,workspace,'interests.cluster_threshold')));
    const accepted=(await listInterests(trx,workspace)).filter(i=>i.status==='accepted');
    // Matching existing interests is cache-only; generation must still work when no model is configured.
    const vectors=await ensureThemeQueryEmbeddings(trx,accepted.map(i=>i.text),config,true,workspace);
    let count=0;
    for(const cluster of clusters.filter(c=>c.clicks.length>=min)) {
      await progress(`Wording proposal ${count+1}.`);
      let text=fallbackTitle(cluster.central.title),note:string|null=null;const flags:string[]=[];
      try {
        if(!config.articleSummary.model||!config.articleSummary.baseUrl)throw new Error('model unavailable');
        const wording=await completeJson(trx,'interest_wording',config.articleSummary,wordingMessages(cluster),wordingSchema,{workspaceId:workspace,maxTokens:350,enforceBudget:false});
        const vec=(await ensureThemeQueryEmbeddings(trx,[wording.text],config,false,workspace)).get(wording.text);
        if(!vec||!grounded(vec,cluster,clusters,floor))throw new Error('wording not grounded');
        text=wording.text;note=wording.note;
      } catch(error) {
        flags.push(error instanceof QuotaError
          ? "wording skipped over today's model token limit"
          : 'wording not confirmed');
      }
      const conflict=clusters.some(c=>c.direction!==cluster.direction&&c.centroid.length===cluster.centroid.length&&dot(c.centroid,cluster.centroid)>=close)
        ||accepted.some(i=>{const v=unit(vectors.get(i.text));return i.direction!==cluster.direction&&v?.length===cluster.centroid.length&&dot(v,cluster.centroid)>=close;});
      const target=accepted.filter(i=>i.direction===cluster.direction).map(i=>({i,v:unit(vectors.get(i.text))}))
        .filter((r):r is {i:Interest;v:Float64Array}=>!!r.v&&r.v.length===cluster.centroid.length)
        .map(r=>({i:r.i,similarity:dot(r.v,cluster.centroid)})).filter(r=>r.similarity>=close)
        .sort((a,b)=>b.similarity-a.similarity||(a.i.id<b.i.id?-1:1))[0]?.i;
      if(conflict)flags.push('likes and lesses overlap — review both directions');
      if(cluster.clicks.some(c=>c.origin==='left_out'))flags.push('includes clicks from left out');
      const weight=target?Math.min(5,Math.round((target.weight+supportWeight(cluster.clicks,now)-1)*10)/10):supportWeight(cluster.clicks,now);
      const support=cluster.clicks.map(({vec,...c})=>c);
      await sql`insert into interest_proposal(workspace_id,user_id,text,note,direction,weight,kind,support,centroid,flags,target_id,target_revision,prompt_version)
        values(${workspace},${user},${target?.text??text},${target?.note??note},${cluster.direction},${weight},${conflict?'conflict':target?'support':'new'},
          ${JSON.stringify(support)}::jsonb,${cluster.centroid}::real[],${flags}::text[],${target?.id??null},${target?.revision??null},${WORDING_PROMPT})`.execute(trx);
      count++;
    }
    return count;
  });
}
export class ReviewError extends Error {}
/** Review is atomic: either all live support is absorbed with the interest, or nothing changes. */
export async function reviewProposal(db:Kysely<Database>,workspace:string,user:string,id:string,accept:boolean,input?:unknown): Promise<void> {
  await db.transaction().execute(async trx=>{
    await sql`select pg_advisory_xact_lock(hashtextextended(${workspace},9))`.execute(trx);
    const p=(await sql<Proposal>`select * from interest_proposal where workspace_id=${workspace} and id::text=${id} and status='proposed' for update`.execute(trx)).rows[0];
    if(!p)throw new ReviewError('This proposal is no longer pending.');
    if(!accept){await sql`update interest_proposal set status='rejected',updated_at=now() where id=${p.id}`.execute(trx);return;}
    const v=interestInput.parse(input??p);let interestId:string;
    // The reader may reword and reweigh a proposal, but not turn its clicks against themselves.
    if(p.support.some(c=>c.direction!==v.direction)){
      const [from,other]=p.support[0]?.direction==='less'?['Less','More']:['More','Less'];
      throw new ReviewError(`These clicks asked for ${from}, so accept this proposal as ${from}, or reject it and add a ${other} interest by hand.`);
    }
    const ids=p.support.map(c=>c.id);
    const live=(await sql`select p.id from preference_event p where p.workspace_id=${workspace} and p.id=any(${ids}::uuid[]) and p.undone_at is null
      and not exists(select 1 from interest i where i.id=p.interest_id and i.workspace_id=p.workspace_id and i.status='accepted') for update`.execute(trx)).rows;
    if(live.length!==ids.length)throw new ReviewError('Supporting clicks changed. Reject this proposal and make proposals again.');
    if(p.target_id) {
      const updated=(await sql<{id:string}>`update interest set text=${v.text},note=${v.note??null},direction=${v.direction},weight=${v.weight},
        examples=(select coalesce(jsonb_agg(value),'[]'::jsonb) from (select value from jsonb_array_elements(interest.examples ||
          ${JSON.stringify(p.support.slice(0,5).map(c=>({title:c.title,private:c.private})))}::jsonb) limit 5) e),updated_at=now(),revision=revision+1
        where workspace_id=${workspace} and id=${p.target_id} and status='accepted' and revision=${p.target_revision} returning id`.execute(trx)).rows[0];
      if(!updated)throw new ReviewError('The supporting interest changed. Reject this proposal and make proposals again.');
      interestId=updated.id;
    } else {
      interestId=(await sql<{id:string}>`insert into interest(workspace_id,user_id,text,note,direction,weight,examples,origin,status)
        values(${workspace},${user},${v.text},${v.note??null},${v.direction},${v.weight},
        ${JSON.stringify(p.support.slice(0,5).map(c=>({title:c.title,private:c.private})))}::jsonb,'clicks','accepted') returning id`.execute(trx)).rows[0]!.id;
    }
    await sql`update preference_event set interest_id=${interestId} where workspace_id=${workspace} and id=any(${ids}::uuid[])`.execute(trx);
    await sql`update interest_proposal set status='accepted',interest_id=${interestId},text=${v.text},note=${v.note??null},direction=${v.direction},weight=${v.weight},updated_at=now() where id=${p.id}`.execute(trx);
  });
}
