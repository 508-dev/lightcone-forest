import { JSDOM } from 'jsdom';
import { fetchGuarded, type SsrfDeps } from '../enrich/ssrf.ts';
import { normalizeFeedUrl } from './detect.ts';
import { parseFeed } from './parse.ts';
import { httpUrl } from './sanitize.ts';

/** One guarded request; HTML is inert and no candidate/subresource is fetched. */
export async function discoverFeeds(value: string, deps: SsrfDeps = {}): Promise<Array<{url: string; title: string}>> {
  const url = normalizeFeedUrl(value);
  const response = await fetchGuarded(url, {...deps, maxBytes: 2 * 1024 * 1024, timeoutMs: 20_000});
  if (!/text\/html|application\/xhtml\+xml/i.test(response.contentType)) {
    const feed = parseFeed(response.body, response.finalUrl);
    return [{url, title: feed.title || new URL(url).hostname}];
  }
  const dom = new JSDOM(response.body);
  try {
    const choices = new Map<string, string>();
    for (const link of dom.window.document.querySelectorAll('link[href]')) {
      if (!(link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).includes('alternate') ||
          !/^(application\/(rss\+xml|atom\+xml|feed\+json|json))$/i.test(link.getAttribute('type') ?? '')) continue;
      const candidate = httpUrl(link.getAttribute('href') ?? '', response.finalUrl);
      if (candidate) choices.set(candidate, link.getAttribute('title') || new URL(candidate).hostname);
      if (choices.size >= 50) break;
    }
    if (!choices.size) throw new Error('No feeds were discovered.');
    return [...choices].map(([url,title]) => ({url,title}));
  } finally { dom.window.close(); }
}

export function maskFeedUrl(value: string): string {
  try {
    const url = new URL(value); url.username = ''; url.password = ''; url.hash = '';
    for (const key of new Set(url.searchParams.keys())) url.searchParams.set(key, '…');
    return url.href.replaceAll('%E2%80%A6', '…');
  } catch { return 'Feed URL unavailable'; }
}
