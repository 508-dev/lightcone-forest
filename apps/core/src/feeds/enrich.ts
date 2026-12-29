import type { SsrfDeps } from '../enrich/ssrf.ts';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { loadWindowItems } from '../edition/window.ts';
import { loadSocialWindow } from '../social/window.ts';
import { loadEditionSettings } from '../edition/settings.ts';
import { runDiscussionSummary } from '../enrich/discussion-summary.ts';
import { runArticleText } from '../enrich/article-text.ts';
import { runArticleSummary } from '../enrich/article-summary.ts';
import { runStoryEmbeddings } from '../enrich/embedding.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { loadQuotaExclusions, localDayBounds, markQuotaExclusion, quotasEnabled, type QuotaExclusionReason } from '../quotas.ts';
import { isDemoWorkspace } from '../instance/demo.ts';

export async function enrichWindow(db: Kysely<Database>, workspaceId: string, day: string, config: EnrichConfig, hooks: {
  articleDeps?: SsrfDeps; check?: () => Promise<void>; progress?: (done: number, total: number, failed: number) => Promise<void>;
  signal?: AbortSignal; onQuota?: (info: { held: Record<QuotaExclusionReason, number>; newlyHeld: number }) => void;
} = {}) {
  const settings = await loadEditionSettings(db, workspaceId);
  const timezone = settings.timezone;
  const quotasOn = !(await isDemoWorkspace(db, workspaceId)) && await quotasEnabled(db);
  const currentDay = localDayBounds(timezone).day;
  const allItems = await loadWindowItems(db, workspaceId, day, timezone, { includeHeld: true });
  // The edition deliberately uses the selected UTC HN listing, regardless of the feed timezone.
  const allHn = (await sql<{id:string;source_id:string;source_platform:string;scope?:string}>`select i.id,i.source_id,i.source_platform
    from listing l join source s on s.id=l.source_id join listing_entry le on le.listing_id=l.id
    join item i on i.id=le.item_id join subscription sub on sub.source_id=s.id
    where s.scope='shared' and s.key='hn:front' and l.key=${`hn:front:${day}`}
    and sub.workspace_id=${workspaceId} and sub.ended_at is null order by le.rank`.execute(db)).rows;
  const social = (await loadSocialWindow(db, workspaceId, day, timezone))
    .filter(post => settings.social.enabled[post.network]);
  const exclusions = quotasOn
    ? await loadQuotaExclusions(db, workspaceId, [...allHn, ...allItems].map(item => item.id), { day, currentDay, timezone })
    : new Map<string, QuotaExclusionReason>();
  const held: Record<QuotaExclusionReason, number> = { newsletters: 0, captures: 0, model_tokens: 0 };
  for (const reason of exclusions.values()) held[reason]++;
  const hn = allHn.filter(item => !exclusions.has(item.id));
  const items = allItems.filter(item => !exclusions.has(item.id));
  const total = items.length + hn.length + social.reduce((n, p) => n + p.itemIds.length, 0);
  let done = 0, failed = 0, newlyHeld = 0;
  const overLimitIds = new Set<string>();
  const markOver = async (itemId: string) => {
    if (overLimitIds.has(itemId)) return;
    overLimitIds.add(itemId);
    if (await markQuotaExclusion(db, workspaceId, itemId, day, 'model_tokens')) newlyHeld++;
  };
  await hooks.progress?.(done, total, failed);
  const results: Array<{id:string;sourceId:string;articleText:string;summary:string;embedding:string;elapsedMs:number;social?:boolean}> = [];
  // Summaries are prepared before vectors so the model can embed them in batches.
  const eligible: number[] = [];
  for (const item of [...hn, ...items]) {
    await hooks.check?.();
    const start = Date.now();
    const articleText = await runArticleText(db, item.id, config, hooks.articleDeps, { signal: hooks.signal });
    if (['reddit', 'hacker-news'].includes(item.source_platform)) {
      const discussion = await runDiscussionSummary(db, item.id, config, { signal: hooks.signal, quotasOn });
      if (discussion === 'over_limit') {
        await markOver(item.id);
        results.push({ id: item.id, sourceId: item.source_id, articleText, summary: 'over_limit', embedding: 'skipped', elapsedMs: Date.now() - start });
        continue;
      }
    }
    await hooks.check?.();
    const summary = await runArticleSummary(db, item.id, config, { signal: hooks.signal, quotasOn });
    if (summary === 'over_limit') {
      await markOver(item.id);
      results.push({ id: item.id, sourceId: item.source_id, articleText, summary: 'over_limit', embedding: 'skipped', elapsedMs: Date.now() - start });
      continue;
    }
    const index = results.push({ id: item.id, sourceId: item.source_id, articleText, summary, embedding: 'skipped', elapsedMs: Date.now() - start }) - 1;
    if (['done', 'skipped'].includes(summary)) eligible.push(index);
  }
  for (const post of social) for (const id of post.itemIds) {
    eligible.push(results.push({ id, social: true, sourceId: post.sourceId, articleText: 'skipped', summary: 'skipped', embedding: 'skipped', elapsedMs: 0 }) - 1);
  }
  const eligibleSet = new Set(eligible);
  for (let i = 0; i < results.length; i++) {
    if (eligibleSet.has(i)) continue;
    const result = results[i]!;
    if ([result.articleText, result.summary].includes('failed')) failed++;
    await hooks.progress?.(++done, total, failed);
  }
  let next = 0;
  await runStoryEmbeddings(db, eligible.map(i => results[i]!.id), config, {
    check: hooks.check,
    signal: hooks.signal,
    quotasOn,
    progress: async (_id, status) => {
      const result = results[eligible[next++]!]!;
      result.embedding = status;
      if (status === 'over_limit') await markOver(result.id);
      if ([result.articleText, result.summary, status].includes('failed')) failed++;
      await hooks.progress?.(++done, total, failed);
    },
  });
  hooks.onQuota?.({ held, newlyHeld });
  return results;
}
