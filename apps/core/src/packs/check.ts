import { fetchGuardedRaw, type SsrfDeps } from '../enrich/ssrf.ts';
import { parseFeed } from '../feeds/parse.ts';
import type { Pack } from './schema.ts';
import { PACKS } from './schema.ts';

const FEED_ACCEPT = 'application/atom+xml,application/rss+xml,application/feed+json,application/xml,text/xml,*/*;q=0.1';

export interface FeedCheck {
  packId: string;
  packName: string;
  url: string;
  title: string;
  feedTitle: string;
  ok: boolean;
  status: number | null;
  contentType: string;
  finalUrl: string;
  itemCount: number | null;
  newest: string | null;
  summary: boolean;
  fullText: boolean;
  oddities: string[];
  error?: string;
}

export interface PackCheck {
  packId: string;
  packName: string;
  feeds: FeedCheck[];
}

function hasNonEmptyXmlTag(body: string, tag: string): boolean {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i').exec(body);
  if (!match) return false;
  return match[1]!.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '').trim().length > 0;
}

function majority(count: number, items: number): boolean {
  return items > 0 && count * 2 >= items;
}

/** Read summary/content tags from item elements only, never the channel's own <description>. */
function contentShape(body: string, items: ReadonlyArray<{ content?: string | null | undefined }>): { summary: boolean; fullText: boolean } {
  const trimmed = body.trimStart();
  if (trimmed.startsWith('{')) {
    try {
      const root = JSON.parse(trimmed) as { items?: Array<Record<string, unknown>> };
      const entries = Array.isArray(root.items) ? root.items : [];
      const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
      const summaryItems = entries.filter(item => text(item.summary)).length;
      const fullItems = entries.filter(item => text(item.content_html) || text(item.content_text)).length;
      return { summary: majority(summaryItems, entries.length), fullText: majority(fullItems, entries.length) };
    } catch { /* parsed earlier, but keep the shape check safe */ }
  }
  const blocks = [...body.matchAll(/<(item|entry)\b[^>]*>[\s\S]*?<\/\1>/gi)].map(match => match[0]);
  if (blocks.length === 0) {
    // No recognisable item elements: fall back to text the feed parser attached to items.
    return { summary: items.some(item => typeof item.content === 'string' && item.content.trim().length > 0), fullText: false };
  }
  const summaryItems = blocks.filter(block =>
    hasNonEmptyXmlTag(block, 'description') || hasNonEmptyXmlTag(block, 'summary')).length;
  const fullItems = blocks.filter(block =>
    hasNonEmptyXmlTag(block, 'content:encoded') || hasNonEmptyXmlTag(block, 'content')).length;
  return { summary: majority(summaryItems, blocks.length), fullText: majority(fullItems, blocks.length) };
}

function shapeWords(summary: boolean, fullText: boolean): string {
  if (summary && fullText) return 'summary + full text';
  if (summary) return 'summary only';
  if (fullText) return 'full text only';
  return 'no summary or full text';
}

export function describeShape(feed: Pick<FeedCheck, 'summary' | 'fullText'>): string {
  return shapeWords(feed.summary, feed.fullText);
}

/** Fetch and inspect every pack feed once, one request at a time. */
export async function checkPacks(deps: SsrfDeps = {}, now = Date.now(), packs: readonly Pack[] = PACKS): Promise<PackCheck[]> {
  const results: PackCheck[] = packs.map(pack => ({ packId: pack.id, packName: pack.name, feeds: [] }));
  for (const [packIndex, pack] of packs.entries()) {
    for (const feed of pack.feeds) {
      const result: FeedCheck = {
        packId: pack.id, packName: pack.name, url: feed.url, title: feed.title, feedTitle: '',
        ok: false, status: null, contentType: '', finalUrl: feed.url,
        itemCount: null, newest: null, summary: false, fullText: false, oddities: [],
      };
      try {
        const response = await fetchGuardedRaw(feed.url, {
          ...deps, timeoutMs: deps.timeoutMs ?? 20_000, headers: { ...(deps.headers ?? {}), Accept: FEED_ACCEPT },
        });
        result.status = response.status;
        result.contentType = response.contentType;
        result.finalUrl = response.finalUrl;
        if (response.status !== 200) {
          result.error = `HTTP ${response.status}`;
          results[packIndex]!.feeds.push(result);
          continue;
        }
        const parsed = parseFeed(response.body, response.finalUrl);
        result.ok = true;
        result.feedTitle = parsed.title;
        result.itemCount = parsed.items.length;
        const dates = parsed.items.map(item => item.published).filter((value): value is string => Boolean(value))
          .map(value => Date.parse(value)).filter(value => Number.isFinite(value));
        if (dates.length) result.newest = new Date(Math.max(...dates)).toISOString();
        Object.assign(result, contentShape(response.body, parsed.items));
        if (result.finalUrl !== feed.url) result.oddities.push(`redirects to ${result.finalUrl}`);
        if (!/rss|atom|feed\+json|json|xml/i.test(result.contentType)) {
          result.oddities.push(`non-feed content type: ${result.contentType || '(none)'}`);
        }
        if (!result.summary && !result.fullText) result.oddities.push('no summary or full text');
        if (result.itemCount === 0) result.oddities.push('no items');
        if (result.itemCount! > 0 && result.newest === null) result.oddities.push('no item dates');
        else if (result.newest !== null && now - Date.parse(result.newest) > 30 * 86_400_000) result.oddities.push('no items in 30 days');
      } catch (error) {
        result.error = error instanceof Error ? error.message : 'fetch failed';
      }
      results[packIndex]!.feeds.push(result);
    }
  }
  return results;
}

export function formatPackCheck(results: readonly PackCheck[]): string {
  const lines: string[] = [];
  let ok = 0, failed = 0;
  for (const pack of results) {
    lines.push(`${pack.packName} (${pack.packId}) — ${pack.feeds.length} feeds`);
    for (const feed of pack.feeds) {
      if (feed.ok) ok++; else failed++;
      const shape = describeShape(feed);
      if (feed.ok) {
        const newest = feed.newest ? feed.newest.slice(0, 10) : 'none';
        lines.push(`  OK   ${feed.title} — ${feed.url}`);
        lines.push(`       feed title: ${feed.feedTitle || '(none)'} · ${feed.itemCount} items, newest ${newest}, ${shape}`);
        for (const oddity of feed.oddities) lines.push(`       ! ${oddity}`);
      } else {
        lines.push(`  FAIL ${feed.title} — ${feed.url}`);
        lines.push(`       ${feed.error ?? 'failed'}${feed.status ? ` (HTTP ${feed.status})` : ''}`);
      }
    }
  }
  lines.push(`Summary: ${ok} ok, ${failed} failed (${results.length} packs, ${ok + failed} feeds)`);
  return lines.join('\n');
}
