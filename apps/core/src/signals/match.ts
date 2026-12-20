import { z } from 'zod';
import type { ChatMessage } from '../enrich/llm.ts';
import { dot } from './vectors.ts';

export type MatchMethod = 'link' | 'quote-link' | 'meaning' | 'judged' | 'inherited';
export interface Match {
  story: string;
  method: MatchMethod;
  /** Cosine to the story for meaning and judged matches; 1 for links; the parent's score when inherited. */
  score: number;
  /** For inherited matches: the post the match came from. */
  via?: string;
}
export interface MatchPost {
  id: string;
  /** Keys other posts use to point at this one (its URI, and a Mastodon post's local status URL). */
  selfKeys: string[];
  /** Link keys of the post's own links. */
  links: string[];
  /** Link keys of the quoted post's links, from the network's view of the quote. */
  quoteLinks: string[];
  /** Keys of the quoted post and the post replied to. */
  parents: string[];
  vec: ArrayLike<number> | null;
}
export interface MatchStory { key: string; linkKeys: string[]; vec: ArrayLike<number> | null }
export interface JudgeRecord { post: string; story: string; score: number; answer: boolean; cached: boolean }
export interface MatchOptions {
  threshold: number;
  /** Width of the uncertain band just below the threshold, where the model decides. */
  band: number;
  /** Answers from an earlier run, keyed `${post}|${story}`. */
  cache?: Record<string, boolean>;
  judge?: (post: string, story: string) => Promise<boolean>;
  /** Called when a judge call fails; the post is left unmatched and later checks continue. */
  onJudgeError?: (error: unknown) => void;
  /** Called before each model check; may throw to stop. */
  check?: () => Promise<void>;
}
export interface MatchResult { matches: Map<string, Match>; judged: JudgeRecord[]; best: Map<string, { story: string; score: number }> }

/** Inherit along quote and reply edges until nothing changes; chains resolve in input order. */
function inherit(posts: MatchPost[], matches: Map<string, Match>): void {
  const byKey = new Map<string, MatchPost>();
  for (const post of posts) for (const key of post.selfKeys) if (!byKey.has(key)) byKey.set(key, post);
  for (let changed = true, round = 0; changed && round < 8; round++) {
    changed = false;
    for (const post of posts) {
      if (matches.has(post.id)) continue;
      for (const key of post.parents) {
        const parent = byKey.get(key);
        const found = parent && parent.id !== post.id ? matches.get(parent.id) : undefined;
        if (found) {
          matches.set(post.id, { story: found.story, method: 'inherited', score: found.score, via: parent!.id });
          changed = true;
          break;
        }
      }
    }
  }
}

/**
 * Match posts to stories. Code decides; the model only answers yes or no inside the uncertain band.
 * Precedence: a post's own link, then a link in the post it quotes, then its parent's match (quotes and
 * replies inherit when the parent is in the window), then meaning above the threshold, then a model check
 * in the band. A post matches at most one story.
 */
export async function matchPosts(posts: MatchPost[], stories: MatchStory[], opts: MatchOptions): Promise<MatchResult> {
  const matches = new Map<string, Match>();
  const byLink = new Map<string, string>();
  for (const story of stories) for (const key of story.linkKeys) if (!byLink.has(key)) byLink.set(key, story.key);
  for (const post of posts) {
    const own = post.links.map(k => byLink.get(k)).find(Boolean);
    if (own) { matches.set(post.id, { story: own, method: 'link', score: 1 }); continue; }
    const quoted = post.quoteLinks.map(k => byLink.get(k)).find(Boolean);
    if (quoted) matches.set(post.id, { story: quoted, method: 'quote-link', score: 1 });
  }
  inherit(posts, matches);
  const best = new Map<string, { story: string; score: number }>();
  for (const post of posts) {
    if (!post.vec) continue;
    let story = '', score = -Infinity;
    for (const s of stories) {
      if (!s.vec) continue;
      const value = dot(post.vec, s.vec);
      if (value > score) { score = value; story = s.key; }
    }
    if (story) best.set(post.id, { story, score });
  }
  for (const post of posts) {
    const b = best.get(post.id);
    if (!matches.has(post.id) && b && b.score >= opts.threshold) matches.set(post.id, { story: b.story, method: 'meaning', score: b.score });
  }
  inherit(posts, matches);
  const judged: JudgeRecord[] = [];
  for (const post of posts) {
    const b = best.get(post.id);
    if (matches.has(post.id) || !b || b.score < opts.threshold - opts.band || b.score >= opts.threshold) continue;
    const key = `${post.id}|${b.story}`;
    let answer = opts.cache?.[key], cached = answer !== undefined;
    if (answer === undefined) {
      if (!opts.judge) continue;
      await opts.check?.();
      try { answer = await opts.judge(post.id, b.story); }
      catch (error) { opts.onJudgeError?.(error); continue; }
      cached = false;
    }
    judged.push({ post: post.id, story: b.story, score: b.score, answer, cached });
    if (answer) matches.set(post.id, { story: b.story, method: 'judged', score: b.score });
  }
  inherit(posts, matches);
  return { matches, judged, best };
}

export const judgeSchema = z.object({ answer: z.enum(['yes', 'no']) });
/** One short yes/no question per uncertain pair. Social text goes only to the configured endpoint. */
export function judgeMessages(post: string, story: { title: string; summary: string }): ChatMessage[] {
  return [
    { role: 'system', content: 'You decide whether a social media post is about a specific news story. ' +
      'Answer yes only if the post discusses the same event, product, paper or article, not merely the same broad topic. ' +
      'Return JSON only: {"answer":"yes"} or {"answer":"no"}.' },
    { role: 'user', content: `Story title: ${story.title}\nStory summary: ${story.summary.slice(0, 1200)}\n\n` +
      `Post: ${post.slice(0, 1500)}\n\nIs this post about this story?` },
  ];
}

/** The cluster version: up to five member posts, one question. */
export function clusterJudgeMessages(posts: string[], story: { title: string; summary: string }): ChatMessage[] {
  return [
    { role: 'system', content: 'You decide whether a group of social media posts is discussing a specific news story. ' +
      'Answer yes only if most of the posts are about the same event, product, paper or article as the story, not merely the same broad topic. ' +
      'Return JSON only: {"answer":"yes"} or {"answer":"no"}.' },
    { role: 'user', content: `Story title: ${story.title}\nStory summary: ${story.summary.slice(0, 1200)}\n\nPosts:\n` +
      posts.slice(0, 5).map((p, i) => `${i + 1}. ${p.replace(/\s+/g, ' ').slice(0, 400)}`).join('\n') +
      '\n\nAre these posts about this story?' },
  ];
}
