import { newsletterHandler } from '../newsletters/fetch.ts';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { Config } from '../config.ts';
import { endpointSet, type EnrichConfig } from '../enrich/config.ts';
import { resolveEnrichConfig } from '../models/settings.ts';
import { fetchHnFrontPage, type HnDeps } from '../../../../bridges/hn/src/front-page.ts';
import { ingestShared } from '../ingest.ts';
import { pollSource } from '../feeds/poll.ts';
import type { FeedConfig } from '../feeds/detect.ts';
import { fetchSocial } from '../social/poll.ts';
import type { SocialDeps } from '../social/http.ts';
import { enrichWindow } from '../feeds/enrich.ts';
import { buildEditionForWorkspace } from '../edition/build.ts';
import { validateDay } from '../edition/window.ts';
import { claimHn } from './runs.ts';
import { StepFailure, type Handlers, type StepHandler } from './runner.ts';
import { checkModels } from './models.ts';
import { runSignals, markSignalsFailed } from '../signals/step.ts';
import { activeFetchPolicy, optedOut } from '../instance/fetch-policy.ts';
import { sharedPrefetchEnabled } from '../instance/features.ts';
import { loadPrefetchState } from '../prefetch/settings.ts';
import { PREFETCH_OVERDUE_FALLBACK_MS, PREFETCH_STALE_RUN_MS, watchPrefetchSchedule } from '../prefetch/runner.ts';
import { USER_AGENT } from '@lightcone-forest/schema';
import { enqueueEditionMail } from '../mail/edition.ts';
import { recordErrorSafely } from '../operations/errors.ts';
/** The bridge reaches the core on loopback, also when the core listens on every address (as in a container). */
export function loopbackHost(host: string): string {
  return host === '0.0.0.0' ? '127.0.0.1' : host === '::' || host === '::1' ? '[::1]' : host;
}
export interface PipelineDeps { hn?: HnDeps; network?: SocialDeps; enrich?: EnrichConfig; newsletters?: StepHandler; now?: () => Date }
/** HN's front page for UTC day D keeps changing until D ends; allow it this long to settle. */
export const HN_SETTLE_MS = 2 * 60 * 60 * 1000;
/** Whether a fetch that started at `startedAt` saw the final front page for `day`. */
export function hnDayFinal(day: string, startedAt: Date): boolean {
  validateDay(day);
  return startedAt.getTime() >= Date.parse(`${day}T00:00:00.000Z`) + 86_400_000 + HN_SETTLE_MS;
}
/** HN listings are UTC calendar pages, not the workspace's publication window. */
export function hnListingDays(day:string): string[] { validateDay(day);return [day]; }
/** A day with transient skips settles after this many final fetches. */
export const HN_REFILL_ATTEMPTS = 3;
/** ... or once the day is more than this many days old. */
export const HN_REFILL_MAX_AGE_MS = 3 * 86_400_000;
export function hnDayPastRetryWindow(day: string, startedAt: Date): boolean {
  validateDay(day);
  return startedAt.getTime() - Date.parse(`${day}T00:00:00.000Z`) > HN_REFILL_MAX_AGE_MS;
}
const plural=(n:number,noun:string)=>`${n} ${noun}${n===1?'':'s'}`;
/** A Feeds step fails only when every due feed failed; some failures are reported, and the run goes on. */
export function feedsStatus(polled:number,failed:number):'done'|'skipped'|'failed' {
  return !polled?'skipped':failed===polled?'failed':'done';
}
export function feedsMessage(polled:number,failed:number):string {
  if (!polled) return 'No feeds are due. The fetch limit and backoff still apply.';
  if (failed===polled) return `${failed===1?'The due feed':`All ${failed} due feeds`} couldn't be fetched; see Sources → Feeds.`;
  if (failed) return `${plural(failed,'feed')} couldn't be fetched; see Sources → Feeds. ${plural(polled-failed,'feed')} polled.`;
  return `${plural(polled,'feed')} polled.`;
}
export function sharedFeedBackgroundNote(lastRunAt: string | null, now = Date.now()): string {
  const at = lastRunAt ? Date.parse(lastRunAt) : NaN;
  if (!Number.isFinite(at)) return 'Shared feeds are fetched in the background; the background job has not run yet.';
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return 'Shared feeds are fetched in the background; last run less than a minute ago.';
  if (minutes < 60) return `Shared feeds are fetched in the background; last run ${minutes} minute${minutes===1?'':'s'} ago.`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Shared feeds are fetched in the background; last run ${hours} hour${hours===1?'':'s'} ago.`;
  const days = Math.floor(hours / 24);
  return `Shared feeds are fetched in the background; last run ${days} day${days===1?'':'s'} ago.`;
}
/** Whether a finished build should queue edition mail: only scheduled, non-empty editions. */
export function shouldQueueEditionMail(
  origin: string, result: { editionId: string | null; storyCount: number } | null | undefined,
): result is { editionId: string; storyCount: number } {
  return Boolean(result && result.editionId && result.storyCount > 0 && origin === 'schedule');
}
export const HN_FETCH_FAILED_CODE = 'hn-fetch-failed';
export const HN_UNREACHABLE_MESSAGE = "Hacker News couldn't be reached. The edition was built without it.";
export function hnStoriesMessage(kept: number, skipped: number): string {
  if (!skipped) return 'Hacker News fetched.';
  return `${kept} Hacker News ${kept === 1 ? 'story' : 'stories'}, ${skipped} skipped because Hacker News didn't return ${skipped === 1 ? 'it' : 'them'}.`;
}

export function pipelineHandlers(db:Kysely<Database>, config:Config, deps:PipelineDeps = {}): Handlers {
  // Model settings can change under Settings → Models between runs, so each step reads them when it starts.
  const models=()=>resolveEnrichConfig(db,deps.enrich);
  return {
    hn:async ctx=> {
      const source=(await sql<{id:string}>`select s.id from source s join subscription sub on sub.source_id=s.id
        where s.scope='shared' and s.key='hn:front' and sub.workspace_id=${ctx.run.workspace_id}
        and sub.ended_at is null`.execute(db)).rows[0];
      if (!source) return {status:'skipped',message:'Subscribe to Hacker News on Sources → Feeds first.'};
      let fetched=0,added=0,stories=0,partial=0,skipped=0,transient=0;
      const unfinished:string[]=[];const retrying:Array<{day:string;transient:number}>=[];
      // Later runs also retry days left open by transient skips, so the next scheduled run or
      // a manual "Make today's edition" reaches them without a scheduler of their own. Only days
      // inside the retry window are fetched; an older open day is settled where it is.
      const now=(deps.now??(()=>new Date()))();
      const open=(await sql<{day:string}>`select day from hn_fetch_claim
        where completed_at is null and run_id is null and refill_attempts > 0 and day < ${ctx.run.day}
        order by day`.execute(db)).rows.map(row=>row.day);
      const stale=open.filter(day=>hnDayPastRetryWindow(day,now));
      if (stale.length) await sql`update hn_fetch_claim set completed_at=now()
        where day in (${sql.join(stale)}) and completed_at is null and run_id is null`.execute(db);
      const own=hnListingDays(ctx.run.day);
      const days=[...own,...open.filter(day=>!stale.includes(day)&&!own.includes(day))];
      for (const day of days) {
        const sweep=!own.includes(day);
        const before={stories,partial,skipped,transient};
        await ctx.check();
        if (!await claimHn(db,day,ctx.run)) continue;
        try {
          const policy = await activeFetchPolicy();
          const origins = [deps.hn?.frontOrigin ?? 'https://news.ycombinator.com',
            deps.hn?.firebaseOrigin ?? 'https://hacker-news.firebaseio.com', deps.hn?.algoliaOrigin ?? 'https://hn.algolia.com'];
          if (origins.some(origin => optedOut(new URL(origin).hostname, policy.optOut))) throw new StepFailure('A Hacker News host opted out of fetching.');
          const startedAt=(deps.now??(()=>new Date()))();
          let page: Awaited<ReturnType<typeof fetchHnFrontPage>>;
          try {
            page=await fetchHnFrontPage(day,{...deps.hn,check:ctx.check,signal:ctx.signal,userAgent:`${USER_AGENT} (+${policy.infoUrl})`,
              checkUrl:async url => {
                const current = await activeFetchPolicy();
                if (optedOut(url.hostname, current.optOut)) {
                  throw Object.assign(new StepFailure('A Hacker News host opted out of fetching.'), {retryable:false});
                }
              }});
          } catch (error) {
            if (error instanceof StepFailure) throw error;
            if (ctx.signal.aborted) throw error;
            throw new StepFailure(HN_UNREACHABLE_MESSAGE, HN_FETCH_FAILED_CODE);
          }
          stories+=page.counts.kept;partial+=page.counts.partial;skipped+=page.counts.skipped;transient+=page.counts.transient;
          const counts={fetched,new:added,stories,partial,skipped,transient};
          if (!page.counts.kept) throw new StepFailure(HN_UNREACHABLE_MESSAGE, HN_FETCH_FAILED_CODE, counts);
          for (let i=0;i<page.items.length;i+=500) {
            await ctx.check();
            const result=await ingestShared({systemDb:db,sourceId:source.id,sourcePlatform:'hacker-news',
              items:page.items.slice(i,i+500),listings:i+500>=page.items.length?[page.listing]:[]});
            if (result.rejected) throw new StepFailure('Some Hacker News items could not be stored. Try again.');
            fetched+=result.accepted+result.updated;added+=result.accepted;
            await ctx.progress({fetched,new:added,stories,partial,skipped,transient},'Saving Hacker News stories and comments.');
          }
          // Store what was fetched either way; a final day with transient skips stays open to retry.
          if (!hnDayFinal(day,startedAt)) unfinished.push(day);
          else if (!page.counts.transient) await sql`update hn_fetch_claim set completed_at=now() where day=${day} and run_id=${ctx.run.id}`.execute(db);
          else {
            // Only an open day counts the attempt; a refreshed day that is already complete stays so.
            const attempts=(await sql<{refill_attempts:number}>`update hn_fetch_claim set refill_attempts=refill_attempts+1
              where day=${day} and run_id=${ctx.run.id} and completed_at is null returning refill_attempts`.execute(db)).rows[0]?.refill_attempts;
            if (attempts!==undefined) {
              if (attempts>=HN_REFILL_ATTEMPTS || hnDayPastRetryWindow(day,startedAt))
                await sql`update hn_fetch_claim set completed_at=now() where day=${day} and run_id=${ctx.run.id}`.execute(db);
              else retrying.push({day,transient:page.counts.transient});
            }
          }
        } catch (error) {
          // A failed retry of an older day must not stop the run's own day or fail the step.
          if (!sweep || ctx.signal.aborted || !(error instanceof StepFailure)) throw error;
          ({stories,partial,skipped,transient}=before);
        } finally { await sql`update hn_fetch_claim set run_id=null where day=${day} and run_id=${ctx.run.id}`.execute(db); }
      }
      let message=hnStoriesMessage(stories,skipped);
      const notes:string[]=[];
      if (unfinished.length) notes.push(`Hacker News for ${unfinished.join(', ')} isn't final yet; it will update on a later run.`);
      if (retrying.length) {
        const n=retrying.reduce((total,item)=>total+item.transient,0);
        notes.push(`${n} Hacker News ${n===1?'story':'stories'} couldn't be fetched; a later run will try again.`);
      }
      if (notes.length) {
        const note=notes.join(' ');
        message=fetched ? (skipped ? `${message} ${note}` : note) : note;
      }
      const counts={fetched,new:added,stories,partial,skipped,transient};
      return {status:fetched?'done':'skipped',message:fetched?message:'The HN day is already complete or another run is fetching it.',counts};
    },
    feeds:async ctx=> {
      const sharedPrefetch=await sharedPrefetchEnabled(db);
      if (sharedPrefetch) await watchPrefetchSchedule(db,{enabled:true}).catch(()=>{});
      const prefetchState=sharedPrefetch ? await loadPrefetchState(db) : null;
      const lastRun=prefetchState?.lastRunAt ? Date.parse(prefetchState.lastRunAt) : NaN;
      const jobStale=!Number.isFinite(lastRun) || Date.now()-lastRun > PREFETCH_STALE_RUN_MS;
      const overdueMinutes=Math.round(PREFETCH_OVERDUE_FALLBACK_MS/60_000);
      const sources=(await sql<{id:string;scope:string}>`select s.id,s.scope from source s join subscription sub on sub.source_id=s.id
        where s.kind='rss' and sub.workspace_id=${ctx.run.workspace_id} and sub.ended_at is null
        and ${sharedPrefetch ? sql`((s.scope='personal' and s.owner_workspace_id=${ctx.run.workspace_id})
          or (s.scope='shared' and (${jobStale} or s.config->>'nextPollAt' is null
            or (s.config->>'nextPollAt')::timestamptz <= now() - interval '${sql.raw(String(overdueMinutes))} minutes')))`
          : sql`(s.scope='shared' or s.owner_workspace_id=${ctx.run.workspace_id})`} order by s.id`.execute(db)).rows;
      const sharedTotal=sharedPrefetch ? Number((await sql<{n:number}>`select count(*)::int as n from source s join subscription sub on sub.source_id=s.id
        where s.kind='rss' and s.scope='shared' and sub.workspace_id=${ctx.run.workspace_id} and sub.ended_at is null`.execute(db)).rows[0]?.n ?? 0) : 0;
      const counts={fetched:0,new:0,failed:0};let polled=0;let attemptedShared=0;
      for (const source of sources) {
        await ctx.check();
        const claimed=(await sql<{id:string;config:FeedConfig}>`update source set ui_last_fetch_at=now() where id=${source.id}
          and (ui_last_fetch_at is null or ui_last_fetch_at<now()-interval '5 minutes')
          and not coalesce((config->>'dead')::boolean,false)
          and (config->>'nextPollAt' is null or (config->>'nextPollAt')::timestamptz<=now()) returning id,config`.execute(db)).rows[0];
        if (!claimed)continue;
        if (source.scope==='shared') attemptedShared++;
        const result=await pollSource(db,claimed,deps.network);if(result.skipped)continue;polled++;
        counts.fetched+=result.fetched;counts.new+=result.accepted;counts.failed+=result.error?1:0;
        await ctx.progress(counts,'Polling subscribed feeds.');
      }
      let message=feedsMessage(polled,counts.failed);
      if (sharedPrefetch && sharedTotal>attemptedShared) {
        const note=sharedFeedBackgroundNote(prefetchState?.lastRunAt ?? null);
        message=polled ? `${message} ${note}` : note;
      }
      return {status:feedsStatus(polled,counts.failed),counts,message};
    },
    social:async ctx=> {
      const results=await fetchSocial(db,ctx.run.workspace_id,{}, {...deps.network,check:ctx.check});
      const counts={fetched:results.reduce((n,r)=>n+r.received,0),stored:results.reduce((n,r)=>n+r.stored,0),failed:results.filter(r=>r.error).length};
      const attempted=results.filter(r=>!r.skipped).length;
      return {status:!attempted?'skipped':counts.failed===attempted?'failed':'done',counts,
        message:!attempted?'No connected social feeds are due.':counts.failed===attempted?'No social feeds could be fetched. Check the connected accounts on Sources → Social.':
          counts.failed?`${plural(counts.failed,'social feed')} couldn't be fetched; see the connected accounts on Sources → Social. The rest were saved.`:'Social posts saved.'};
    },
    newsletters:deps.newsletters??newsletterHandler(db,`http://${loopbackHost(config.host)}:${config.port}`),
    enrich:async ctx=> {
      const enrich=await models();
      if (!endpointSet(enrich.articleSummary)) throw new StepFailure('No language model is set. Connect one under Settings → Models.');
      if (!endpointSet(enrich.embedding)) throw new StepFailure('No embedding model is set. Connect one under Settings → Models.');
      const health=await checkModels(enrich);
      if (!health.llm) throw new StepFailure('The language model did not answer. Check it under Settings → Models.');
      if (!health.embedding) throw new StepFailure('The embedding model did not answer. Check it under Settings → Models.');
      let counts={enriched:0,total:0,failed:0,overLimit:0};
      let heldOver = 0;
      const results=await enrichWindow(db,ctx.run.workspace_id,ctx.run.day,enrich,{check:ctx.check,signal:ctx.signal,articleDeps:deps.network,
        progress:async(done,total,failed)=>{counts={...counts,enriched:done-failed,total,failed};await ctx.progress(counts,`${done} of ${total} items processed.`);},
        onQuota:info=>{heldOver=info.held.newsletters+info.held.captures+info.held.model_tokens+info.newlyHeld;
          counts={...counts,overLimit:heldOver};}});
      const stories=results.filter(r=>!r.social);
      const failedStories=stories.filter(r=>[r.articleText,r.summary,r.embedding].includes('failed')).length;
      const modelFailures=stories.filter(r=>[r.summary,r.embedding].includes('failed')).length;
      const systemic=stories.length>0 && (failedStories===stories.length || modelFailures>stories.length/2);
      const quotaNote = heldOver ? ` ${plural(heldOver,'item')} ${heldOver===1?'was':'were'} left out over today's plan limits.` : '';
      return {status:systemic?'failed':'done',counts,message:(systemic?
        'Enrichment could not complete enough stories. Check the model settings and try again.':counts.failed?
        `${counts.enriched} of ${counts.total} items processed; ${counts.failed} could not be enriched (often paywalls or blocked sites). The edition uses the rest.`:
        'Enrichment complete.')+quotaNote};
    },
    // Social is additive: any failure here is recorded and the build goes ahead without social signals.
    signals:async ctx=> {
      await ctx.check();
      const {workspace_id:workspace,day}=ctx.run;
      const enrich=await models();
      try {
        if (!endpointSet(enrich.articleSummary) || !(await checkModels(enrich)).llm) {
          await markSignalsFailed(db,workspace,day,'The LLM endpoint did not answer.');
          return {status:'failed',message:'The LLM endpoint did not answer. The edition will be built without social signals.'};
        }
        const result=await runSignals(db,workspace,day,{enrich,check:ctx.check,signal:ctx.signal});
        const d=result.digest;
        const quotaNote=d?.errors?.includes('quota-exceeded')?' Some model calls were skipped over today\'s model token limit.':'';
        return {status:result.status,message:result.message+quotaNote,counts:d?{posts:d.counts.posts,matched:d.counts.matched,topics:d.counts.topics}:{} as Record<string,number>};
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        await markSignalsFailed(db,workspace,day,'The step failed.').catch(()=>{});
        return {status:'failed',message:'Social signals could not be computed. The edition will be built without them.'};
      }
    },
    build:async ctx=> {
      await ctx.check();
      const result=await buildEditionForWorkspace(db,ctx.run.workspace_id,ctx.run.day,{waitMs:0,enrichConfig:await models(),check:ctx.check,signal:ctx.signal,
        linkSecret:config.linkSecret,publicBaseUrl:config.publicBaseUrl});
      if (shouldQueueEditionMail(ctx.run.origin, result)) {
        try {
          await enqueueEditionMail(db, result.editionId);
        } catch (error) {
          // The edition is already saved; a mail queueing problem must not fail or retry the build.
          console.error('Mail: could not queue edition emails for the finished build.');
          await recordErrorSafely(db, { place: 'task:pipeline_build', code: 'edition-mail-error', error });
        }
      }
      const over=result?.overLimit??0;
      const quotaNote = over ? ` ${plural(over,'item')} ${over===1?'was':'were'} left out over today's plan limits.` : '';
      return {status:result?'done':'skipped',message:(result?'Your edition is ready to read.':'No stories are available for this day.')+quotaNote,
        counts:{stories:result?.storyCount??0,...(over?{overLimit:over}:{})}};
    },
  };
}
