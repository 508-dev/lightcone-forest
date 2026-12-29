import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { loadEnrichments, loadListingId, loadStories, summaryOf, embeddingOf, type StoryRow } from '../edition/build.ts';
import { loadWindowItems } from '../edition/window.ts';
import { dayCandidate, groupDay, type GroupDayOptions } from '../edition/group-store.ts';
import type { GroupingSettings } from '../edition/group.ts';
import { loadEditionSettings } from '../edition/settings.ts';
import { endpoint } from '../social/http.ts';
import { loadSocialWindow, type SocialWindowPost } from '../social/window.ts';
import { CAPTURE_SOCIAL_PLATFORMS, type SocialFeed, type SocialPlatform } from '../social/types.ts';
import { linkKey, storyLinkKeys } from './links.ts';

export type Network = SocialPlatform;
export interface SignalPost {
  id: string;
  network: Network;
  url: string | null;
  text: string;
  /** Image alt text, used for Instagram meaning eligibility. */
  altText?: string;
  author: { id: string; handle: string; name?: string };
  /** Link keys of the post's own links, and of the links in the post it quotes. */
  links: string[];
  quoteLinks: string[];
  /** The quoted post's text, when the network's view carried it. */
  quoteText: string;
  cardTitle: string;
  selfKeys: string[];
  parents: string[];
  engagement: number;
  /** The highest weight among the feeds the post appeared in. */
  weight: number;
  feeds: string[];
  /** Public, and not followers-only, sensitive or content-warned: the only posts that may be quoted or linked. */
  quotable: boolean;
  /** Sensitive or content-warned: described only in neutral terms. */
  sensitive: boolean;
  firstSeenAt: string;
  vec: number[] | null;
}
export interface SignalStory {
  /** The group's key (its anchor's canonical URL, else `item:<id>`), as the build's grouping names it. */
  key: string;
  itemIds: string[];
  title: string;
  summary: string;
  url: string | null;
  linkKeys: string[];
  vec: number[] | null;
  /** Where the edition shows it: Hacker News, Reddit, Newsletters or the feed folder. */
  source: string;
}

/**
 * Posts this short (counting the link-card title and quoted text) embed close to whatever is generic and
 * match or cluster with noise, so they take part only through links and their parents. Calibrated on real
 * data, Dec 2026.
 */
export const MIN_MEANING_WORDS = 5;
export function meaningEligible(post: Pick<SignalPost, 'text' | 'cardTitle' | 'quoteText' | 'altText'>): boolean {
  return [post.text, post.cardTitle, post.quoteText, post.altText ?? ''].join(' ').split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length >= MIN_MEANING_WORDS;
}

/** Bluesky labels that are content warnings, whoever applied them. */
export const WARNING_LABELS: ReadonlySet<string> = new Set(['porn', 'sexual', 'nudity', 'graphic-media', 'gore', 'nsfl']);
/** The author's self-label asking not to be shown to logged-out viewers, that is, outside Bluesky. */
export const NO_UNAUTHENTICATED = '!no-unauthenticated';
/**
 * Three classes of Bluesky label:
 * - a content warning (the list above, or a label the reader set to "warn") makes a post sensitive:
 *   never quoted or linked, summarized only in neutral terms;
 * - `!no-unauthenticated` makes a post non-quotable and non-linkable, like a followers-only post, but it
 *   still counts;
 * - any other label is ignored here.
 */
export function classifyLabels(labels: string[], warnLabels: string[] = []): { warning: boolean; authorOnly: boolean } {
  return { warning: labels.some(l => WARNING_LABELS.has(l)) || warnLabels.length > 0, authorOnly: labels.includes(NO_UNAUTHENTICATED) };
}

export const DEFAULT_FEED_WEIGHTS: Record<SocialFeed['kind'], number> = { following: 1, home: 1, list: 1, custom: 0.6, hashtag: 0.5 };
export interface LoadOptions {
  enabled: Record<Network, boolean>;
  /** Per-feed overrides by social_feed id; others use DEFAULT_FEED_WEIGHTS by kind. */
  feedWeights: Record<string, number>;
  feedKindWeights?: Record<string,number>;
  /** Only post vectors from this embedding model are used. */
  embeddingModel?: string;
}

/**
 * The stories the edition would consider for this day: the HN listing plus the feed, Reddit and newsletter
 * window, grouped as the build groups them (M8), so a post about any member counts for the whole story.
 */
export async function loadSignalStories(db: Kysely<Database>, workspaceId: string, day: string, timezone: string,
  grouping: Omit<GroupDayOptions, 'settings'> & { settings?: GroupingSettings; embeddingModel?: string } = { record: false },
  quotasOn = false): Promise<SignalStory[]> {
  const listingId = await loadListingId(db, day);
  const hn = listingId ? await loadStories(db, listingId, workspaceId) : [];
  const window = await loadWindowItems(db, workspaceId, day, timezone, { quotasOn });
  const rows: Array<StoryRow & { source_platform?: string }> = [...hn, ...window.map(i => ({ ...i, section: '', is_hn: false, is_reddit: i.source_platform === 'reddit', rank: 0 }))];
  if (!rows.length) return [];
  const byItem = await loadEnrichments(db, rows.map(r => r.id), grouping.embeddingModel);
  const rowById = new Map(rows.map(r => [r.id, r]));
  const settings = grouping.settings ?? (await loadEditionSettings(db, workspaceId)).grouping;
  const { groups } = await groupDay(db, workspaceId, rows.map(r => dayCandidate(r, byItem.get(r.id))), { ...grouping, settings });
  const stories: SignalStory[] = groups.map(g => {
    const first = rowById.get(g.items[0]!.id)!;
    const source = first.is_hn ? 'Hacker News' : first.is_reddit ? 'Reddit' : first.source_platform === 'email' ? 'Newsletters' : first.source_title;
    const story: SignalStory = { key: g.key, itemIds: [], title: '', summary: '', url: first.url, linkKeys: [], vec: null, source };
    for (const item of g.items) {
      const row = rowById.get(item.id)!, kinds = byItem.get(item.id);
      story.itemIds.push(row.id);
      story.title ||= row.title ?? '';
      story.summary ||= summaryOf(kinds?.get('article_summary'))?.summary ?? '';
      story.vec ??= embeddingOf(kinds?.get('embedding'));
      story.linkKeys = [...new Set([...story.linkKeys, ...storyLinkKeys({ url: row.url, hnId: row.is_hn ? row.source_item_id : null,
        permalink: row.is_reddit ? row.permalink : null })])];
    }
    return story;
  });
  return stories.filter(s => s.title);
}

function engagementOf(e: Record<string, unknown>): number {
  const n = (k: string) => { const v = Number(e[k]); return Number.isFinite(v) && v > 0 ? v : 0; };
  return n('likes') + n('favourites') + 2 * (n('reposts') + n('reblogs')) + n('replies') + n('comments') + n('quotes');
}

function selfKeys(post: SocialWindowPost): string[] {
  const keys = [post.uri];
  if (post.network === 'mastodon' && post.data.server && post.data.localId) {
    try { keys.push(endpoint(post.data.server, `/api/v1/statuses/${post.data.localId}`)); } catch { /* malformed server */ }
  }
  return keys;
}

/** Turn window posts into signal posts: network toggles, feed weights, flags. Posts weighted 0 are dropped. */
export function toSignalPosts(window: SocialWindowPost[], vectors: Map<string, number[]>, opts: LoadOptions): SignalPost[] {
  const out: SignalPost[] = [];
  for (const post of window) {
    if (!opts.enabled[post.network]) continue;
    const feeds = [...new Set(post.appearances.map(a => a.feed.id))];
    const weights = post.appearances.map(a => opts.feedWeights[a.feed.id] ?? opts.feedKindWeights?.[a.feed.kind] ?? DEFAULT_FEED_WEIGHTS[a.feed.kind] ?? 0);
    // Captured posts without a social feed (Instagram) still count at the home weight.
    const weight = weights.length ? Math.max(...weights)
      : post.appearances.length === 0 && (CAPTURE_SOCIAL_PLATFORMS as readonly string[]).includes(post.network)
        ? (opts.feedKindWeights?.home ?? DEFAULT_FEED_WEIGHTS.home) : 0;
    if (!(weight > 0)) continue;
    const d = post.data;
    const keys = (links: string[] | undefined) => [...new Set((links ?? []).map(linkKey).filter((k): k is string => !!k))];
    const labels = classifyLabels(d.labels ?? [], d.warnLabels ?? []);
    const sensitive = !!(d.sensitive || d.spoilerText || labels.warning);
    out.push({
      id: post.id, network: post.network, url: post.url, text: post.text,
      altText: post.network === 'instagram' ? (d.mediaDescriptions ?? []).join(' ') : '',
      author: post.author,
      links: keys(post.links), quoteLinks: keys(d.quote?.links), quoteText: d.quote?.text ?? '', cardTitle: d.external?.title ?? '',
      selfKeys: selfKeys(post), parents: [d.quote?.uri, d.reply?.parent].filter((k): k is string => !!k),
      engagement: engagementOf(post.engagement), weight, feeds,
      quotable: d.visibility === 'public' && !sensitive && !labels.authorOnly, sensitive,
      firstSeenAt: new Date(post.firstSeenAt).toISOString(),
      vec: post.itemIds.map(id => vectors.get(id)).find(v => !!v) ?? null,
    });
  }
  return out.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Stored post embeddings (from the enrich step), keyed by item id. */
export async function loadPostVectors(db: Kysely<Database>, itemIds: string[], embeddingModel?: string): Promise<Map<string, number[]>> {
  if (!itemIds.length) return new Map();
  const rows = (await sql<{ item_id: string; output: { embedding?: number[] } | null }>`
    select distinct on (item_id) item_id, output from enrichment
    where kind='embedding' and status='done' and item_id=any(${itemIds}::uuid[])
      and (${embeddingModel ?? null}::text is null or model = ${embeddingModel ?? null})
    order by item_id, updated_at desc`.execute(db)).rows;
  return new Map(rows.filter(r => Array.isArray(r.output?.embedding) && r.output!.embedding!.length)
    .map(r => [r.item_id, r.output!.embedding!]));
}

export async function loadSignalPosts(db: Kysely<Database>, workspaceId: string, day: string, timezone: string, opts: LoadOptions) {
  const window = await loadSocialWindow(db, workspaceId, day, timezone);
  const vectors = await loadPostVectors(db, window.flatMap(p => p.itemIds), opts.embeddingModel);
  return { window, posts: toSignalPosts(window, vectors, opts) };
}
