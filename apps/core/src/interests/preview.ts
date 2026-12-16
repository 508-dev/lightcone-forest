import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { ensureThemeQueryEmbeddings } from '../enrich/embedding.ts';
import { buildEditionForWorkspace } from '../edition/build.ts';
import { loadPreferenceVectors } from '../edition/preferences.ts';
import { listInterests, type Interest } from './store.ts';
import { listProposals, ReviewError } from './proposals.ts';
export interface PreviewStory {itemId:string;title:string;decision:string;section:string;sectionRank:number|null}
export interface InterestPreview {day:string;incoming:PreviewStory[];outgoing:PreviewStory[];moved:Array<{title:string;before:number;after:number}>}
export async function previewInterests(db:Kysely<Database>,workspace:string,day:string,config:EnrichConfig):Promise<InterestPreview> {
  const days=(await sql<{period:string}>`select period from edition where workspace_id=${workspace} order by period desc limit 7`.execute(db)).rows;
  if(!days.some(d=>d.period===day))throw new ReviewError('Choose one of the last seven editions.');
  const proposals=await listProposals(db,workspace);
  // The only permitted preview writes: new text's embedding cache and its metering. Builds below are read-only.
  await ensureThemeQueryEmbeddings(db,proposals.map(p=>p.text),config,false,workspace);
  return db.transaction().setIsolationLevel('repeatable read').execute(async trx=>{
    await sql`set transaction read only`.execute(trx);
    const days=(await sql<{period:string}>`select period from edition where workspace_id=${workspace} order by period desc limit 7`.execute(trx)).rows;
    if(!days.some(d=>d.period===day))throw new ReviewError('Choose one of the last seven editions.');
    const accepted=(await listInterests(trx,workspace)).filter(i=>i.status==='accepted');
    const pending=await listProposals(trx,workspace);const targets=new Set<string>();
    if(JSON.stringify(pending)!==JSON.stringify(proposals))throw new ReviewError('Proposals changed. Try the preview again.');
    const support=pending.flatMap(p=>p.support.map(c=>c.id));
    const live=(await sql`select p.id from preference_event p where p.workspace_id=${workspace} and p.id=any(${support}::uuid[]) and p.undone_at is null
      and not exists(select 1 from interest i where i.workspace_id=p.workspace_id and i.id=p.interest_id and i.status='accepted')`.execute(trx)).rows;
    if(live.length!==support.length)throw new ReviewError('Supporting clicks changed. Review those proposals before previewing.');
    const after=new Map(accepted.map(i=>[i.id,i]));
    for(const p of pending){
      if(p.target_id){
        const old=after.get(p.target_id);
        if(!old||old.revision!==p.target_revision||targets.has(p.target_id))throw new ReviewError('An interest changed or has several updates. Review those proposals separately before previewing.');
        targets.add(p.target_id);after.set(p.target_id,{...old,text:p.text,note:p.note,direction:p.direction,weight:p.weight});
      } else after.set(p.id,{...p,id:p.id,examples:[],origin:'clicks',status:'accepted',updated_at:p.created_at,revision:0} as Interest);
    }
    const prefs=await loadPreferenceVectors(trx,workspace,config,true,{interests:[...after.values()],absorbedIds:pending.flatMap(p=>p.support.map(c=>c.id))});
    const opts={dryRun:true,waitMs:0,linkSecret:'',publicBaseUrl:'',enrichConfig:config};
    const before=await buildEditionForWorkspace(trx,workspace,day,opts);
    const next=await buildEditionForWorkspace(trx,workspace,day,{...opts,preferenceOverride:prefs});
    const rows=(trace:unknown)=>(trace as {stories:PreviewStory[]}|undefined)?.stories??[];
    const first=rows(before?.trace),second=rows(next?.trace);const byFirst=new Map(first.map(s=>[s.itemId,s]));
    const oldLeads=new Set(before?.leadIds??[]),newLeads=new Set(next?.leadIds??[]);
    const moved=second.flatMap(s=>{
      const old=byFirst.get(s.itemId);return s.decision==='brief'&&old?.decision==='brief'&&s.sectionRank&&old.sectionRank&&Math.abs(s.sectionRank-old.sectionRank)>3?
        [{title:s.title,before:old.sectionRank,after:s.sectionRank}]:[];
    });
    return {day,incoming:second.filter(s=>newLeads.has(s.itemId)&&!oldLeads.has(s.itemId)),outgoing:first.filter(s=>oldLeads.has(s.itemId)&&!newLeads.has(s.itemId)),moved};
  });
}
