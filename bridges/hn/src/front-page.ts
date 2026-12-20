import type { Listing } from '@lightcone-forest/schema';
import { fetchText, fetchJson, withRetry, mapWithConcurrency, sleep } from './fetch.ts';
import { parseFrontPage } from './frontpage.ts';
import type { FirebaseItem, AlgoliaItem } from './hn.ts';
import { mapStory } from './map.ts';
export interface HnDeps {
  frontOrigin?: string; firebaseOrigin?: string; algoliaOrigin?: string;
  check?: () => Promise<void>; signal?: AbortSignal; page2?: boolean; concurrency?: number;
  userAgent?: string;
  checkUrl?: (url: URL) => Promise<void>;
}
/** CLI and core share fetching/mapping; delivery and authentication belong to callers. */
export async function fetchHnFrontPage(day: string, deps: HnDeps = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid HN day');
  const check = deps.check ?? (async()=>{});
  const fetchAt = new Date().toISOString();
  const front = `${deps.frontOrigin ?? 'https://news.ycombinator.com'}/front?day=${day}`;
  const text = (url:string)=>withRetry(async()=>{await check();return fetchText(url,{signal:deps.signal,userAgent:deps.userAgent,checkUrl:deps.checkUrl});});
  let stories = parseFrontPage(await text(front));
  if (deps.page2) { await sleep(30_000); await check(); stories=stories.concat(parseFrontPage(await text(`${front}&p=2`))); }
  if (!stories.length) throw new Error('No HN stories found');
  const perStory = await mapWithConcurrency(stories,Math.min(4,deps.concurrency??4),async story=> {
    await check();
    const [firebase,algolia]=await Promise.all([
      withRetry(async()=>{await check();return fetchJson<FirebaseItem>(`${deps.firebaseOrigin??'https://hacker-news.firebaseio.com'}/v0/item/${story.id}.json`,{signal:deps.signal,userAgent:deps.userAgent,checkUrl:deps.checkUrl});}),
      withRetry(async()=>{await check();return fetchJson<AlgoliaItem>(`${deps.algoliaOrigin??'https://hn.algolia.com'}/api/v1/items/${story.id}`,{signal:deps.signal,userAgent:deps.userAgent,checkUrl:deps.checkUrl});}),
    ]);
    return mapStory(firebase,algolia,fetchAt);
  });
  const listing:Listing={key:`hn:front:${day}`,entries:stories.map(s=>({sourceId:s.id,rank:s.rank}))};
  return {items:perStory.flat(),listing,stories,perStory};
}
