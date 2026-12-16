import { canonicalUrl } from '../feeds/canonical.ts';

const REDDIT_HOSTS = /^(?:www\.|old\.|new\.|np\.|m\.|i\.)?reddit\.com$/;

/**
 * A matching key for a link: `hn:<id>` for a Hacker News item, `reddit:<id>` for a Reddit post (any host
 * variant or slug), else `url:` plus the canonical URL with a leading `www.` or `m.` dropped. Keys only
 * decide equality; they are never shown or fetched.
 */
export function linkKey(value: string | null | undefined): string | null {
  const canonical = canonicalUrl(value);
  if (!canonical) return null;
  const url = new URL(canonical);
  const host = url.hostname.toLowerCase();
  if (/^(?:www\.)?news\.ycombinator\.com$/.test(host) && url.pathname === '/item') {
    const id = url.searchParams.get('id');
    return id && /^\d{1,12}$/.test(id) ? `hn:${id}` : null;
  }
  if (REDDIT_HOSTS.test(host)) {
    const match = /^\/(?:r\/[A-Za-z0-9_]{2,21}\/)?comments\/([a-z0-9]{1,16})(?:\/|$)/.exec(url.pathname);
    return match ? `reddit:${match[1]}` : `url:${canonical.replace(/^https:\/\/(?:www\.|m\.)/, 'https://')}`;
  }
  if (host === 'redd.it') {
    const match = /^\/([a-z0-9]{1,16})$/.exec(url.pathname);
    if (match) return `reddit:${match[1]}`;
  }
  return `url:${canonical.replace(/^https:\/\/(?:www\.|m\.)/, 'https://')}`;
}

/** Keys a story answers to: its article and its discussion page (HN item, Reddit permalink). */
export function storyLinkKeys(story: { url: string | null; hnId?: string | null; permalink?: string | null }): string[] {
  const keys = [linkKey(story.url), story.hnId && /^\d{1,12}$/.test(story.hnId) ? `hn:${story.hnId}` : null, linkKey(story.permalink)];
  return [...new Set(keys.filter((k): k is string => !!k))];
}
