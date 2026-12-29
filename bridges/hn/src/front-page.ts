import type { Listing } from '@lightcone-forest/schema';
import { fetchText, fetchJson, withRetry, mapWithConcurrency, sleep, HttpError } from './fetch.ts';
import { parseFrontPage } from './frontpage.ts';
import type { FirebaseItem, AlgoliaItem } from './hn.ts';
import { mapStory } from './map.ts';
export interface HnDeps {
  frontOrigin?: string; firebaseOrigin?: string; algoliaOrigin?: string;
  check?: () => Promise<void>; signal?: AbortSignal; page2?: boolean; concurrency?: number;
  userAgent?: string;
  checkUrl?: (url: URL) => Promise<void>;
  /** Crawl delay before page 2 (default 30 s). */
  page2DelayMs?: number;
}
export interface HnStoryCounts {
  /** Stories kept, including partial ones. */
  kept: number;
  /** Kept stories where one of the two APIs failed and the other answered. */
  partial: number;
  /** Stories skipped because they were deleted, missing, or both APIs failed. */
  skipped: number;
  /** Skipped stories whose details both APIs failed to return after retries. */
  transient: number;
}

type SourceResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'missing' }
  | { status: 'failed' };

/**
 * Errors that must stop the whole fetch instead of skipping one story: the caller stopped the run,
 * or a fetch policy check (such as an opted-out host) refused the request. A request timeout is
 * an ordinary per-story failure.
 */
function fatalError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true;
  if (!(error instanceof Error) || error instanceof HttpError) return false;
  return 'retryable' in error && (error as { retryable?: unknown }).retryable === false;
}

/** A missing item is final: do not spend the retry backoff on it. */
async function notFoundIsFinal<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if (error instanceof HttpError && error.status === 404) error.retryable = false;
    throw error;
  }
}

async function fetchSource<T>(
  signal: AbortSignal | undefined,
  run: () => Promise<T | null>,
  isMissing: (value: T) => boolean = () => false,
): Promise<SourceResult<T>> {
  try {
    const value = await run();
    if (value == null || isMissing(value)) return { status: 'missing' };
    return { status: 'ok', value };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return { status: 'missing' };
    if (fatalError(error, signal)) throw error;
    return { status: 'failed' };
  }
}

/** CLI and core share fetching/mapping; delivery and authentication belong to callers. */
export async function fetchHnFrontPage(day: string, deps: HnDeps = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid HN day');
  const check = deps.check ?? (async()=>{});
  const fetchAt = new Date().toISOString();
  const front = `${deps.frontOrigin ?? 'https://news.ycombinator.com'}/front?day=${day}`;
  const text = (url:string)=>withRetry(async()=>{await check();return fetchText(url,{signal:deps.signal,userAgent:deps.userAgent,checkUrl:deps.checkUrl});});
  let stories = parseFrontPage(await text(front));
  if (deps.page2) { await sleep(deps.page2DelayMs ?? 30_000); await check(); stories=stories.concat(parseFrontPage(await text(`${front}&p=2`))); }
  if (!stories.length) throw new Error('No HN stories found');
  const firebaseBase = deps.firebaseOrigin ?? 'https://hacker-news.firebaseio.com';
  const algoliaBase = deps.algoliaOrigin ?? 'https://hn.algolia.com';
  const perStory = await mapWithConcurrency(stories,Math.min(4,deps.concurrency??4),async story=> {
    await check();
    const [firebaseResult, algoliaResult] = await Promise.all([
      fetchSource(deps.signal,
        () => withRetry(()=>notFoundIsFinal(async()=>{await check();return fetchJson<FirebaseItem | null>(`${firebaseBase}/v0/item/${story.id}.json`,{signal:deps.signal,userAgent:deps.userAgent,checkUrl:deps.checkUrl});})),
        item => item.deleted === true || item.dead === true,
      ),
      fetchSource(deps.signal,
        () => withRetry(()=>notFoundIsFinal(async()=>{await check();return fetchJson<AlgoliaItem | null>(`${algoliaBase}/api/v1/items/${story.id}`,{signal:deps.signal,userAgent:deps.userAgent,checkUrl:deps.checkUrl});})),
      ),
    ]);
    if (firebaseResult.status === 'missing' || algoliaResult.status === 'missing') {
      return { story, items: [], partial: false, skipped: true, transient: false };
    }
    if (firebaseResult.status === 'failed' && algoliaResult.status === 'failed') {
      return { story, items: [], partial: false, skipped: true, transient: true };
    }
    const items = mapStory(
      firebaseResult.status === 'ok' ? firebaseResult.value : null,
      algoliaResult.status === 'ok' ? algoliaResult.value : null,
      fetchAt,
    );
    if (!items.length) return { story, items: [], partial: false, skipped: true, transient: false };
    return {
      story,
      items,
      partial: firebaseResult.status === 'failed' || algoliaResult.status === 'failed',
      skipped: false,
      transient: false,
    };
  });
  const kept = perStory.filter(result => !result.skipped);
  const keptStories = kept.map(result => result.story);
  const keptPerStory = kept.map(result => result.items);
  const counts: HnStoryCounts = {
    kept: kept.length,
    partial: kept.filter(result => result.partial).length,
    skipped: perStory.length - kept.length,
    transient: perStory.filter(result => result.transient).length,
  };
  const listing:Listing={key:`hn:front:${day}`,entries:keptStories.map(s=>({sourceId:s.id,rank:s.rank}))};
  return {items:keptPerStory.flat(),listing,stories:keptStories,perStory:keptPerStory,counts};
}
