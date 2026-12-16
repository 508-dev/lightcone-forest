import { z } from 'zod';
import type { ChatMessage } from '../enrich/llm.ts';
import type { SignalPost, Network } from './load.ts';
import type { SignalModel } from './model.ts';
import { pickDiverse, postLine, toLink } from './reactions.ts';
import { fixWording, leaksPrivate, numbersIn, sentences, words } from './text.ts';
import { dot } from './vectors.ts';
import type { DigestLink, ModelTrace } from './types.ts';

export interface TopicCandidate {
  id: string; posts: SignalPost[]; authors: number; weightedAuthors: number; engagement: number;
  networks: Network[]; centroid: number[];
}
export interface TopicPreferences { like: number[][]; less: number[][]; minSimilarity: number }

/**
 * Rank topics: distinct authors weighted by feed weight, plus engagement (log), plus a preference term
 * when the centroid is closer than the similarity floor to a liked (or "less") theme or topic.
 */
export function rankTopics(candidates: TopicCandidate[], prefs: TopicPreferences): Array<TopicCandidate & { score: number; reasons: string[] }> {
  const best = (vecs: number[][], c: number[]) => vecs.reduce((m, v) => Math.max(m, dot(c, v)), 0);
  return candidates.map(c => {
    const like = best(prefs.like, c.centroid), less = best(prefs.less, c.centroid);
    const pref = 2 * (Math.max(0, like - prefs.minSimilarity) - Math.max(0, less - prefs.minSimilarity));
    const score = c.weightedAuthors + 0.5 * Math.log1p(c.engagement) + pref;
    const reasons = [`${c.authors} people you follow (weighted ${c.weightedAuthors.toFixed(2)})`, `engagement ${c.engagement} (+${(0.5 * Math.log1p(c.engagement)).toFixed(2)})`];
    if (pref > 0) reasons.push(`close to something you liked (${like.toFixed(2)}, +${pref.toFixed(2)})`);
    if (pref < 0) reasons.push(`close to something you marked less (${less.toFixed(2)}, ${pref.toFixed(2)})`);
    return { ...c, score, reasons };
  }).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

const topicSchema = z.object({ title: z.string().max(200), summary: z.string().max(800) });
export function topicMessages(posts: SignalPost[], redact = false): ChatMessage[] {
  return [
    { role: 'system', content: 'You name and summarize a topic that people the reader follows are discussing on social networks. ' +
      'Title: at most 8 words, specific (name the event, product, person or thing). Summary: one or two neutral sentences on what they are saying. ' +
      'Never quote or closely paraphrase posts marked [private] or [warned]; describe [warned] posts only in neutral terms. ' +
      'Say "people you follow", never "users". Don\'t state counts; they are added separately. Return JSON only: {"title":"…","summary":"…"}' },
    { role: 'user', content: `Posts:\n${posts.map((p, i) => postLine(`p${i + 1}`, p, redact)).join('\n')}` },
  ];
}

/** Up to three public posts to link, by engagement, one per author; substantive posts (8+ words) first. */
export function topicLinks(posts: SignalPost[]): DigestLink[] {
  const ranked = posts.filter(p => p.quotable && p.url)
    .sort((a, b) => Number(words(b.text) >= 8) - Number(words(a.text) >= 8) || b.engagement - a.engagement || (a.id < b.id ? -1 : 1));
  const chosen: SignalPost[] = [];
  for (const p of ranked) if (chosen.length < 3 && !chosen.some(c => c.author.id === p.author.id)) chosen.push(p);
  return chosen.map(p => toLink(p, p.text.replace(/\s+/g, ' ').slice(0, 280)));
}

/** The model writes the title and summary; code checks them and supplies the counts and links. */
export async function summarizeTopic(model: SignalModel, c: TopicCandidate): Promise<{ title: string; summary: string; trace: ModelTrace } | { error: string; trace: ModelTrace }> {
  const sample = pickDiverse(c.posts, 20);
  const trace: ModelTrace = { input: topicMessages(sample, true)[1]!.content, output: null, rejected: {} };
  const output = await model.json('topic', topicMessages(sample), topicSchema);
  const title = fixWording(output.title.replace(/\s+/g, ' ').trim().replace(/[.]+$/, ''));
  const all = sentences(output.summary);
  if (all.length > 2) trace.rejected['summary-extra-sentences'] = all.length - 2;
  const summary = fixWording(all.slice(0, 2).join(' '));
  const privateTexts = c.posts.filter(p => !p.quotable).map(p => p.text);
  const problems = [
    !title || words(title) > 12 ? 'title-missing-or-too-long' : '',
    !summary ? 'summary-missing' : '',
    numbersIn(`${title} ${summary}`).some(n => !numbersIn(c.posts.map(p => p.text).join(' ')).includes(n)) ? 'number-not-in-posts' : '',
    leaksPrivate(`${title} ${summary}`, privateTexts) ? 'repeats-non-public-post' : '',
  ].filter(Boolean);
  if (problems.length) { for (const p of problems) trace.rejected[p] = 1; return { error: problems.join('; '), trace }; }
  trace.output = { title, summary };
  return { title, summary, trace };
}
