import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { normalizeTheme, sharedThemeTexts } from '../enrich/embedding.ts';
import type { Click } from './cluster.ts';

/** Stored vectors only, from the current embedding model: proposal grouping and calibration never embed clicks. */
export async function loadClicks(db: Kysely<Database>, workspace: string, legacy=false, model?: string): Promise<Click[]> {
  const sameModel=(column:string)=>model===undefined?sql`true`:sql`${sql.ref(column)} is not distinct from ${model}`;
  const eligible=legacy?sql`true`:sql`not exists(select 1 from interest i where i.id=p.interest_id and i.workspace_id=p.workspace_id and i.status='accepted')
    and not exists(select 1 from interest_proposal r where r.workspace_id=p.workspace_id and r.status in ('proposed','rejected')
      and r.support @> jsonb_build_array(jsonb_build_object('id',p.id::text)))`;
  const rows=(await sql<{id:string;kind:string;theme_text:string|null;title:string|null;origin:string;created_at:Date;
    topic_embedding:number[]|null;embedding:number[]|null;private:boolean}>`
    select p.id,p.kind,p.theme_text,i.title,p.origin,p.created_at,case when ${sameModel('p.embedding_model')} then p.topic_embedding end as topic_embedding,
      e.output->'embedding' as embedding,
      not coalesce(s.scope='shared' and s.kind in ('hn','rss'),false) as private
    from preference_event p left join item i on i.id=p.item_id left join source s on s.id=i.source_id
    left join lateral (select output from enrichment where item_id=p.item_id and kind='embedding' and status='done'
      and ${sameModel('model')} order by created_at desc,id desc limit 1) e on true
    where p.workspace_id=${workspace} and p.undone_at is null and p.kind in ('like_story','less_story','like_theme','less_theme','like_topic','less_topic')
      and (i.id is null or i.owner_workspace_id is null or i.owner_workspace_id=${workspace}) and ${eligible}
    order by p.created_at,p.id`.execute(db)).rows;
  const themes=(await sql<{theme_norm:string;embedding:number[]}>`select theme_norm,embedding from theme_embedding
    where ${sameModel('model')} and theme_norm=any(${rows.filter(r=>r.kind.endsWith('_theme')).map(r=>normalizeTheme(r.theme_text??''))}::text[])`.execute(db)).rows;
  const byTheme=new Map(themes.map(r=>[r.theme_norm,r.embedding]));
  // Reddit discussions have themes too: a theme is public only if a shared source's discussion summary has it.
  const publicThemes=new Set((await sharedThemeTexts(db,rows.filter(r=>r.kind.endsWith('_theme')).map(r=>r.theme_text??''))).map(normalizeTheme));
  return rows.flatMap(r=>{
    const vec=r.topic_embedding??r.embedding??byTheme.get(normalizeTheme(r.theme_text??''));
    if(!vec?.length)return [];
    return [{id:r.id,title:r.theme_text??r.title??'Untitled story',direction:r.kind.startsWith('like')?'more':'less',vec,
      createdAt:r.created_at.toISOString(),origin:r.origin,private:r.kind.endsWith('_theme')?!publicThemes.has(normalizeTheme(r.theme_text??'')):r.private}];
  });
}
