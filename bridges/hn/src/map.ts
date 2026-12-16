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

/**
 * Map one story (from Firebase + Algolia) into its ingest items: the story
 * itself followed by every comment in the thread, each comment carrying its
 * thread root/parent and its rank among siblings (top-level ranks come from
 * the Firebase `kids` order; nested ranks from the Algolia `children` order).
 */
export function mapStory(
  firebase: FirebaseItem,
  algolia: AlgoliaItem,
  fetchedAt: string,
): MappedItem[] {
  const storyId = firebase.id;
  const isTextPost = (firebase.url == null || firebase.url === '') && firebase.text != null;
  const items: MappedItem[] = [];

  items.push({
    sourcePlatform: 'hacker-news',
    sourceId: String(storyId),
    type: isTextPost ? 'note' : 'article',
    url: firebase.url ?? hnItemUrl(storyId),
    title: firebase.title,
    content: firebase.text != null ? htmlToText(firebase.text) : undefined,
    contentHtml: firebase.text ?? undefined,
    actor: firebase.by != null ? { name: firebase.by } : undefined,
    published: firebase.time != null ? unixToIso(firebase.time) : undefined,
    fetchedAt,
    engagement: {
      points: firebase.score ?? 0,
      comments: firebase.descendants ?? 0,
      asOf: fetchedAt,
    },
    provenance: provenance(),
    raw: firebase,
  });

  const topRank = new Map<number, number>();
  (firebase.kids ?? []).forEach((id, index) => topRank.set(id, index + 1));
  visitComments(algolia.children ?? [], storyId, topRank, items, fetchedAt, undefined);

  return items;
}
