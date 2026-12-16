import { SocialError } from './http.ts';
import type { SocialPage } from './types.ts';

/** Chronological feeds: at most this many entries per feed per fetch; a saved cursor resumes the rest. */
export const FEED_CAP = 1000;
/** Bluesky custom feeds: a snapshot of what the feed shows now, read from the top, never resumed. */
export const CUSTOM_FEED_CAP = 300;
/** With no high-water mark yet, a page whose entries are all older than this ends paging. */
export const FIRST_FETCH_LOOKBACK_MS = 48 * 60 * 60 * 1000;

/**
 * A saved resume cursor that the server now rejects (expired, or the list is gone) would fail
 * every later fetch. On a non-auth, non-rate-limit 4xx before anything was received, drop the
 * cursor and keep the high-water mark, so the next fetch starts from the top.
 */
export function staleCursorReset(error: unknown, usedSavedCursor: boolean, highWater: string | undefined): SocialPage | undefined {
  if (!usedSavedCursor || !(error instanceof SocialError)) return;
  if (error.status < 400 || error.status > 499 || [401, 403, 429].includes(error.status)) return;
  return { posts: [], received: 0, state: { highWater }, error: new SocialError(error.status).message };
}
