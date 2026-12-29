import { htmlToText } from './html.ts';
import type { AlgoliaComment, AlgoliaItem, FirebaseItem } from './hn.ts';

const BRIDGE_VERSION = '0.1';
const BRIDGE_VIA = 'hn-bridge';

export interface MappedItem {
  [key: string]: unknown;
}

export function unixToIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

export function hnItemUrl(id: number): string {
  return `https://news.ycombinator.com/item?id=${id}`;
}

function commentPublished(comment: AlgoliaComment): string | undefined {
  if (comment.created_at_i != null) {
    return unixToIso(comment.created_at_i);
  }
  if (comment.created_at != null) {
    const parsed = new Date(comment.created_at);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return undefined;
}

function provenance(): Record<string, unknown> {
  return { fetchedVia: BRIDGE_VIA, fetcherVersion: BRIDGE_VERSION };
}

function visitComments(
  comments: AlgoliaComment[],
  storyId: number,
  topRank: Map<number, number>,
  items: MappedItem[],
  fetchedAt: string,
  parentId: number | undefined,
): void {
  let fallbackIndex = 0;
  for (const comment of comments) {
    fallbackIndex += 1;
    const rank = parentId == null ? (topRank.get(comment.id) ?? fallbackIndex) : fallbackIndex;
    const html = comment.text ?? '';
    if (comment.author == null && html === '') {
      // A deleted/empty placeholder: still walk its children (its replies exist
      // even when the parent body was deleted).
      visitComments(comment.children ?? [], storyId, topRank, items, fetchedAt, comment.id);
      continue;
    }
    items.push({
      sourcePlatform: 'hacker-news',
      sourceId: String(comment.id),
      type: 'note',
      url: hnItemUrl(comment.id),
      content: htmlToText(html),
      contentHtml: html,
      actor: comment.author != null ? { name: comment.author } : undefined,
      published: commentPublished(comment),
      fetchedAt,
      thread: { root: String(storyId), parent: parentId != null ? String(parentId) : String(storyId) },
      engagement: {
        points: comment.points ?? 0,
        siblingRank: rank,
        asOf: fetchedAt,
      },
      provenance: provenance(),
      raw: comment,
    });
    visitComments(comment.children ?? [], storyId, topRank, items, fetchedAt, comment.id);
  }
}

function algoliaPublished(algolia: AlgoliaItem | undefined): string | undefined {
  if (algolia?.created_at_i != null) return unixToIso(algolia.created_at_i);
  if (algolia?.created_at != null) {
    const parsed = new Date(algolia.created_at);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return undefined;
}

function countComments(comments: AlgoliaComment[]): number {
  let count = 0;
  for (const comment of comments) count += 1 + countComments(comment.children ?? []);
  return count;
}

/**
 * Map one story (from Firebase + Algolia) into its ingest items: the story
 * itself followed by every comment in the thread, each comment carrying its
 * thread root/parent and its rank among siblings (top-level ranks come from
 * the Firebase `kids` order; nested ranks from the Algolia `children` order).
 *
 * Either source may be absent when the other API failed transiently. Firebase
 * supplies the story and the comment order; Algolia supplies the comment tree
 * and a fallback for the story fields. A deleted/dead Firebase item or an Algolia-only story
 * without a title cannot be represented and maps to no items.
 */
export function mapStory(
  firebase: FirebaseItem | null | undefined,
  algolia: AlgoliaItem | null | undefined,
  fetchedAt: string,
): MappedItem[] {
  const fb = firebase ?? undefined;
  const ag = algolia ?? undefined;
  if (!fb && !ag) return [];
  if (fb && (fb.deleted === true || fb.dead === true)) return [];
  const storyId = fb?.id ?? ag?.id;
  if (storyId == null) return [];
  const title = fb?.title ?? ag?.title ?? undefined;
  if (!fb && (title == null || title === '')) return []; // an Algolia-only story needs its title to be shown
  const rawUrl = fb?.url ?? ag?.url ?? undefined;
  const text = fb?.text ?? ag?.text ?? undefined;
  const author = fb?.by ?? ag?.author ?? undefined;
  const points = fb?.score ?? ag?.points ?? 0;
  const comments = fb?.descendants ?? countComments(ag?.children ?? []);
  const published = fb?.time != null ? unixToIso(fb.time) : algoliaPublished(ag);
  const isTextPost = (rawUrl == null || rawUrl === '') && text != null;
  const raw = fb ?? (ag ? { ...ag, children: undefined } : undefined);
  const items: MappedItem[] = [];

  items.push({
    sourcePlatform: 'hacker-news',
    sourceId: String(storyId),
    type: isTextPost ? 'note' : 'article',
    url: rawUrl ?? hnItemUrl(storyId),
    title,
    content: text != null ? htmlToText(text) : undefined,
    contentHtml: text ?? undefined,
    actor: author != null ? { name: author } : undefined,
    published,
    fetchedAt,
    engagement: {
      points,
      comments,
      asOf: fetchedAt,
    },
    provenance: provenance(),
    raw,
  });

  const topRank = new Map<number, number>();
  (fb?.kids ?? []).forEach((id, index) => topRank.set(id, index + 1));
  visitComments(ag?.children ?? [], storyId, topRank, items, fetchedAt, undefined);

  return items;
}
