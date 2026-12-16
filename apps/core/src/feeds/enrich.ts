import type { SsrfDeps } from '../enrich/ssrf.ts';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { loadWindowItems } from '../edition/window.ts';
import { loadSocialWindow } from '../social/window.ts';
import { getSetting } from '../edition/settings.ts';
import { runDiscussionSummary } from '../enrich/discussion-summary.ts';
import { runArticleText } from '../enrich/article-text.ts';
import { runArticleSummary } from '../enrich/article-summary.ts';
import { runStoryEmbedding } from '../enrich/embedding.ts';
import type { EnrichConfig } from '../enrich/config.ts';

export async function enrichWindow(db: Kysely<Database>, workspaceId: string, day: string, config: EnrichConfig, hooks: {articleDeps?:SsrfDeps;check?:()=>Promise<void>; progress?:(done:number,total:number,failed:number)=>Promise<void>} = {}) {
  const items = await loadWindowItems(db,workspaceId,day,String(await getSetting(db,workspaceId,'edition.timezone')));
  // The edition deliberately uses the selected UTC HN listing, regardless of the feed timezone.
  const hn = (await sql<{id:string;source_id:string;source_platform:string}>`select i.id,i.source_id,i.source_platform
    from listing l join source s on s.id=l.source_id join listing_entry le on le.listing_id=l.id
    join item i on i.id=le.item_id join subscription sub on sub.source_id=s.id
    where s.scope='shared' and s.key='hn:front' and l.key=${`hn:front:${day}`}
    and sub.workspace_id=${workspaceId} and sub.ended_at is null order by le.rank`.execute(db)).rows;
  const social = await loadSocialWindow(db,workspaceId,day,String(await getSetting(db,workspaceId,'edition.timezone')));
  const total=items.length+hn.length+social.reduce((n,p)=>n+p.itemIds.length,0);
  let done=0,failed=0;
  await hooks.progress?.(done,total,failed);
  const results: Array<{id:string;sourceId:string;articleText:string;summary:string;embedding:string;elapsedMs:number;social?:boolean}> = [];
  // Sequential local model calls, no queue, cron or worker needed.
  for (const item of [...hn,...items]) {
    await hooks.check?.();
    const start = Date.now();
    const articleText = await runArticleText(db,item.id,config,hooks.articleDeps);
    if (['reddit','hacker-news'].includes(item.source_platform)) await runDiscussionSummary(db,item.id,config);
    await hooks.check?.();
    const summary = await runArticleSummary(db,item.id,config);
    await hooks.check?.();
    const embedding = ['done','skipped'].includes(summary) ? await runStoryEmbedding(db,item.id,config) : 'skipped';
    if ([articleText,summary,embedding].includes('failed')) failed++;
    await hooks.progress?.(++done,total,failed);
    results.push({id:item.id,sourceId:item.source_id,articleText,summary,embedding,elapsedMs:Date.now()-start});
  }

  for (const post of social) for (const id of post.itemIds) {
    await hooks.check?.();
    const start=Date.now();
    const embedding=await runStoryEmbedding(db,id,config);
    if (embedding==='failed') failed++;
    await hooks.progress?.(++done,total,failed);
    results.push({id,social:true,sourceId:post.sourceId,articleText:'skipped',summary:'skipped',embedding,elapsedMs:Date.now()-start});
  }
  return results;
}
