/** Normalize identity without removing query parameters or credentials. */
export function normalizeFeedUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('feed URL must use HTTP(S)');
  url.hash = '';
  return url.href;
}

export function isPersonalFeed(value: string, personal = false): boolean {
  const url = new URL(normalizeFeedUrl(value));
  return personal || Boolean(url.username || url.password) ||
    [...url.searchParams.keys()].some((key) => /token|key|auth|secret|sig|session|uid|user|pass/i.test(key));
}

export interface FeedConfig {
  url: string;
  title: string;
  siteUrl?: string;
  etag?: string;
  lastModified?: string;
  lastPollAt?: string;
  lastStatus?: number | null;
  consecutiveErrors: number;
  nextPollAt?: string;
  deferredReason?: string;
  dead?: boolean;
  /** A plain-words reason from feedErrorWords(), never exception text or a response body. */
  lastError?: string;
  lastErrorAt?: string;
  lastSuccessAt?: string;
}
