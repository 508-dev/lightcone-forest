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
import { runStoryEmbeddings } from '../enrich/embedding.ts';
import type { EnrichConfig } from '../enrich/config.ts';

export async function enrichWindow(db: Kysely<Database>, workspaceId: string, day: string, config: EnrichConfig, hooks: {articleDeps?:SsrfDeps;check?:()=>Promise<void>; progress?:(done:number,total:number,failed:number)=>Promise<void>; signal?:AbortSignal} = {}) {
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
  // Summaries are prepared before vectors so the model can embed them in batches.
  const eligible: number[] = [];
  for (const item of [...hn,...items]) {
    await hooks.check?.();
    const start = Date.now();
    const articleText = await runArticleText(db,item.id,config,hooks.articleDeps,{signal:hooks.signal});
    if (['reddit','hacker-news'].includes(item.source_platform)) await runDiscussionSummary(db,item.id,config,{signal:hooks.signal});
    await hooks.check?.();
    const summary = await runArticleSummary(db,item.id,config,{signal:hooks.signal});
    const index = results.push({id:item.id,sourceId:item.source_id,articleText,summary,embedding:'skipped',elapsedMs:Date.now()-start}) - 1;
    if (['done','skipped'].includes(summary)) eligible.push(index);
  }
  for (const post of social) for (const id of post.itemIds) {
    eligible.push(results.push({id,social:true,sourceId:post.sourceId,articleText:'skipped',summary:'skipped',embedding:'skipped',elapsedMs:0}) - 1);
  }
  const eligibleSet = new Set(eligible);
  for (let i = 0; i < results.length; i++) {
    if (eligibleSet.has(i)) continue;
    const result = results[i]!;
    if ([result.articleText,result.summary].includes('failed')) failed++;
    await hooks.progress?.(++done,total,failed);
  }
  let next = 0;
  await runStoryEmbeddings(db, eligible.map(i => results[i]!.id), config, {
    check: hooks.check,
    signal: hooks.signal,
    progress: async (_id, status) => {
      const result = results[eligible[next++]!]!;
      result.embedding = status;
      if ([result.articleText,result.summary,status].includes('failed')) failed++;
      await hooks.progress?.(++done,total,failed);
    },
  });
  return results;
}
