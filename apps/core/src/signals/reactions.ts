import { z } from 'zod';
import type { ChatMessage } from '../enrich/llm.ts';
import type { SignalPost, Network } from './load.ts';
import type { SignalModel } from './model.ts';
import { fixWording, leaksPrivate, numbersIn, sentences, verifySocialQuote, words } from './text.ts';
import { STANCES, type DigestLink, type ModelTrace, type NetworkReaction, type Stance } from './types.ts';
import { SOCIAL_PLATFORMS, SOCIAL_PLATFORM_LABELS } from '../social/types.ts';

export const NETWORK_LABEL: Record<Network, string> = SOCIAL_PLATFORM_LABELS;
const PER_NETWORK = 30;

/** Up to `n` posts: one per author in turn (each author's best first), authors ordered by their best engagement. */
export function pickDiverse(posts: SignalPost[], n: number): SignalPost[] {
  const byAuthor = new Map<string, SignalPost[]>();
  for (const p of [...posts].sort((a, b) => b.engagement - a.engagement || (a.id < b.id ? -1 : 1))) {
    byAuthor.set(p.author.id, [...(byAuthor.get(p.author.id) ?? []), p]);
  }
  const queues = [...byAuthor.values()];
  const out: SignalPost[] = [];
  while (out.length < n && queues.some(q => q.length)) for (const q of queues) { const p = q.shift(); if (p && out.length < n) out.push(p); }
  return out;
}

/** A post line for a prompt. Private and warned posts are marked; the trace copy hides their text. */
export function postLine(ref: string, p: SignalPost, redact: boolean): string {
  const mark = !p.quotable ? (p.sensitive ? ' [warned]' : ' [private]') : '';
  const text = redact && !p.quotable ? '(text withheld from the trace)' : p.text.replace(/\s+/g, ' ').slice(0, 500);
  // The quoted post may itself be non-public, so the stored (redacted) copy leaves its text out.
  const extra = [p.cardTitle && `link: ${p.cardTitle}`, !redact && p.quoteText && `quoting: ${p.quoteText.replace(/\s+/g, ' ').slice(0, 200)}`]
    .filter(Boolean).join('; ');
  return `${ref}${mark}: ${text}${extra && (!redact || p.quotable) ? ` (${extra})` : ''}`;
}

const reactionSchema = z.object({
  networks: z.array(z.object({
    network: z.string(), gist: z.string().max(600), stance: z.string(),
    quotes: z.array(z.object({ postId: z.string(), text: z.string().max(600) })).max(6).default([]),
  })).max(4),
});

const RULES = 'Never quote or closely paraphrase posts marked [private] or [warned]; describe [warned] posts only in neutral terms. ' +
  'Say "people you follow", never "users". Use only what the posts say.';

export function reactionMessages(story: { title: string; summary: string }, groups: Array<{ network: Network; posts: SignalPost[]; authors: number }>, redact = false): ChatMessage[] {
  let n = 0;
  const body = groups.map(g => `${NETWORK_LABEL[g.network]} (${g.posts.length} posts from ${g.authors} people you follow):\n` +
    g.posts.map(p => postLine(`p${++n}`, p, redact)).join('\n')).join('\n\n');
  return [
    { role: 'system', content: 'You summarize how people the reader follows reacted to a news story, per social network. ' +
      'For each network give: "gist", one sentence on how they reacted; "stance", exactly one of supportive, skeptical, mocking, mixed, informational; ' +
      '"quotes", up to 2 short excerpts copied character for character from the posts, each with its post id. ' + RULES +
      ' Return JSON only: {"networks":[{"network":"bluesky","gist":"…","stance":"skeptical","quotes":[{"postId":"p3","text":"…"}]}]}' },
    { role: 'user', content: `Story: ${story.title}\nSummary: ${story.summary.slice(0, 1200)}\n\n${body}` },
  ];
}

/** A one-sentence gist that passed the checks, or null with a reason code. */
export function checkGist(gist: string, allowedNumbers: Set<number>, privateTexts: string[]): { gist: string | null; reason?: string } {
  const first = fixWording(sentences(gist)[0] ?? '');
  if (!first) return { gist: null, reason: 'gist-empty' };
  if (words(first) > 45) return { gist: null, reason: 'gist-too-long' };
  if (numbersIn(first).some(v => !allowedNumbers.has(v))) return { gist: null, reason: 'gist-number-not-in-input' };
  if (leaksPrivate(first, privateTexts)) return { gist: null, reason: 'gist-repeats-non-public-post' };
  return { gist: first };
}

/** Count one rejection under a reason code. */
export function reject(trace: ModelTrace, code: string): void { trace.rejected[code] = (trace.rejected[code] ?? 0) + 1; }

export function toLink(p: SignalPost, text: string): DigestLink {
  return { postId: p.id, handle: p.author.handle, url: p.url, text };
}

/**
 * One model call per story: per-network gist, stance and up to two quotes, then the code checks: known
 * network, stance from the fixed set, gist one checked sentence, quotes verbatim from public posts only.
 */
export async function storyReaction(model: SignalModel, story: { title: string; summary: string }, matched: SignalPost[]):
  Promise<{ reactions: NetworkReaction[]; trace: ModelTrace }> {
  const groups = SOCIAL_PLATFORMS.map(network => {
    const all = matched.filter(p => p.network === network);
    return { network, posts: pickDiverse(all, PER_NETWORK), authors: new Set(all.map(p => p.author.id)).size, total: all.length };
  }).filter(g => g.posts.length);
  const refs = new Map<string, SignalPost>();
  let n = 0;
  for (const g of groups) for (const p of g.posts) refs.set(`p${++n}`, p);
  const trace: ModelTrace = { input: reactionMessages(story, groups, true)[1]!.content, output: null, rejected: {} };
  const output = await model.json('reaction', reactionMessages(story, groups), reactionSchema);
  const known = new Set(groups.map(g => g.network as string));
  for (const r of output.networks) if (!known.has(r.network.trim().toLowerCase())) reject(trace, 'network-not-in-input');
  const privateTexts = matched.filter(p => !p.quotable).map(p => p.text);
  const reactions: NetworkReaction[] = [];
  for (const g of groups) {
    const proposed = output.networks.find(r => r.network.trim().toLowerCase() === g.network);
    if (!proposed) { reject(trace, 'no-reaction-returned'); continue; }
    const stance = proposed.stance.trim().toLowerCase() as Stance;
    if (!STANCES.includes(stance)) { reject(trace, 'stance-not-in-set'); continue; }
    const allowed = new Set([g.total, g.authors, g.posts.length]);
    const checked = checkGist(proposed.gist, allowed, privateTexts);
    if (checked.reason) reject(trace, checked.reason);
    const inNetwork = new Map([...refs].filter(([, p]) => p.network === g.network).map(([ref, p]) => [ref, { id: ref, text: p.text, quotable: p.quotable }]));
    const quotes: DigestLink[] = [];
    for (const q of proposed.quotes) {
      const ok = verifySocialQuote(q, inNetwork);
      if (!ok.ok) { reject(trace, `quote-${ok.reason.replace(/ /g, '-')}`); continue; }
      const post = refs.get(q.postId)!;
      if (quotes.length >= 2 || quotes.some(x => x.postId === post.id)) { reject(trace, 'quote-over-limit'); continue; }
      quotes.push(toLink(post, ok.text));
    }
    reactions.push({ network: g.network, gist: checked.gist, stance, posts: g.total, authors: g.authors, quotes });
  }
  // Only what passed the checks is kept as the output.
  trace.output = reactions.map(r => ({ network: r.network, stance: r.stance, gist: r.gist, quotes: r.quotes.map(q => ({ postId: q.postId, text: q.text })) }));
  return { reactions, trace };
}
