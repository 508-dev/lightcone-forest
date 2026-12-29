import { z } from 'zod';
import type { ChatMessage } from '../enrich/llm.ts';
import { normalizeText } from '../enrich/quotes.ts';
import type { SignalModel } from './model.ts';
import { fixWording, leaksPrivate, networksIn, numbersIn, sentences, words } from './text.ts';
import type { DigestSummary, ModelTrace, NetworkReaction, Stance, SummaryCheck, SummarySentence } from './types.ts';
import { modelErrorCode } from './model.ts';
import { NETWORK_LABEL, reject } from './reactions.ts';
import { SOCIAL_PLATFORMS } from '../social/types.ts';

/** What the summary may talk about: built by code from the digest, the only input the model sees. */
export interface SummaryInput {
  leads: Array<{ title: string; source: string; reactions: Array<{ network: string; stance: Stance; gist: string | null; people: number; posts: number }> }>;
  topics: Array<{ title: string; summary: string; networks: string[]; people: number; posts: number }>;
}

export function summaryInput(leads: Array<{ title: string; source: string; reactions: NetworkReaction[] }>,
  topics: Array<{ title: string; summary: string; networks: string[]; counts: { authors: number; posts: number } }>): SummaryInput {
  return {
    leads: leads.map(l => ({ title: l.title, source: l.source, reactions: l.reactions.map(r => ({ network: NETWORK_LABEL[r.network],
      stance: r.stance, gist: r.gist, people: r.authors, posts: r.posts })) })),
    topics: topics.map(t => ({ title: t.title, summary: t.summary, networks: t.networks.map(n => NETWORK_LABEL[n as keyof typeof NETWORK_LABEL] ?? n),
      people: t.counts.authors, posts: t.counts.posts })),
  };
}

const summarySchema = z.object({ summary: z.string().max(4000) });
export function summaryMessages(input: SummaryInput, maxWords: number, style: 'editorial' | 'bullets'): ChatMessage[] {
  return [
    { role: 'system', content: `You write the opening paragraph of a reader's daily news edition from a structured digest. ` +
      `One paragraph of at most ${maxWords} words, ${style === 'editorial' ? 'in plain, newspaper-like prose' : 'terse and factual'}. ` +
      'Start with the top lead and how people reacted, then the topics. Use only facts in the digest and story titles as given. ' +
      `Refer to networks only as ${SOCIAL_PLATFORMS.map(p => `"people you follow on ${NETWORK_LABEL[p]}"`).join(', ')} or "in your feeds"; never "Bluesky users" or "everyone on". ` +
      'Name Hacker News or Reddit only as where a story came from, never as who reacted, and not in a sentence about reactions. ' +
      'Use only numbers that appear in the digest. Return JSON only: {"summary":"…"}' },
    { role: 'user', content: JSON.stringify(input, null, 2) },
  ];
}

const STOP = new Set('about after again also among been being between both could does doing down during each from further have having here into itself just more most other over same some such than that their them then there these they this those through under until very were what when where which while will with would your yours people follow following today posts post story stories said says were mostly while'.split(' '));
function content(text: string): Set<string> {
  return new Set(normalizeText(text).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w.length >= 4 && !STOP.has(w)));
}

/** Words that attribute a reaction or a stance to someone. */
const ATTRIBUTION = /\b(?:users?|people|commenters?|readers?|crowds?|folks|community|everyone|reacted|reactions?|responded|responses?|mock(?:ed|ing|s)?|skeptic(?:al|ism)|sceptic(?:al|ism)|optimis(?:m|tic)|pessimis(?:m|tic)|supportive|divided|praised?|critici[sz](?:ed|ing)|cheered|welcomed|dismissed|enthusias(?:m|tic)|excited|worried|concerned|debated?|argued|loved|hated|joked|outrage(?:d)?|angry|delighted|(?:un)?impressed)\b/i;
const SOCIAL_NETWORKS = new Set(SOCIAL_PLATFORMS.map(p => NETWORK_LABEL[p]));

/**
 * Check one sentence against the digest; returns reason codes, never text from the sentence.
 * - Bluesky and Mastodon may be named only when the digest has reactions or topics from them.
 * - Any other network (Hacker News, Reddit…) may be named only as a lead's source, in a sentence that
 *   attributes no reaction or stance to anyone (story titles don't count as attribution).
 * - Every number must appear in the digest; quoted text must be a digest title or gist.
 * - The sentence must be about some digest entry (shared content words), must not say "users", and
 *   must not repeat a non-public post.
 */
export function checkSentence(sentence: string, input: SummaryInput, privateTexts: string[]): string[] {
  const reasons = new Set<string>();
  const social = new Set([...input.leads.flatMap(l => l.reactions.map(r => r.network)), ...input.topics.flatMap(t => t.networks)]);
  const sources = new Set(input.leads.map(l => l.source).filter(Boolean));
  let withoutTitles = sentence;
  for (const l of input.leads) if (l.title) withoutTitles = withoutTitles.replace(new RegExp(l.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
  for (const n of networksIn(sentence)) {
    if (SOCIAL_NETWORKS.has(n)) { if (!social.has(n)) reasons.add('network-not-in-digest'); continue; }
    if (!sources.has(n)) reasons.add('network-not-in-digest');
    else if (ATTRIBUTION.test(withoutTitles)) reasons.add('source-network-attribution');
  }
  const texts = [...input.leads.flatMap(l => [l.title, ...l.reactions.map(r => r.gist ?? '')]), ...input.topics.flatMap(t => [t.title, t.summary])];
  const allowedNumbers = new Set([...input.leads.flatMap(l => l.reactions.flatMap(r => [r.people, r.posts])), ...input.topics.flatMap(t => [t.people, t.posts]),
    ...texts.flatMap(numbersIn), input.leads.length, input.topics.length]);
  if (numbersIn(sentence).some(v => !allowedNumbers.has(v))) reasons.add('number-not-in-digest');
  const haystack = normalizeText(texts.join(' \u0000 ')).toLowerCase();
  for (const m of sentence.matchAll(/["“]([^"”]{3,})["”]/g)) {
    if (!haystack.includes(normalizeText(m[1]!).toLowerCase())) reasons.add('quote-not-in-digest');
  }
  const mine = content(sentence);
  const entries = [...input.leads.map(l => `${l.title} ${l.reactions.map(r => r.gist ?? '').join(' ')}`), ...input.topics.map(t => `${t.title} ${t.summary}`)];
  const grounded = entries.some(e => {
    const theirs = content(e), shared = [...theirs].filter(w => mine.has(w)).length;
    return shared >= 2 || (theirs.size > 0 && theirs.size <= 2 && shared === theirs.size);
  });
  if (!grounded) reasons.add('not-about-digest');
  if (/\b(?:bluesky|mastodon|instagram|hacker news|hn|reddit)\s+(?:users|commenters|redditors|community|crowd)\b|\b(?:users|commenters|redditors)\s+(?:on|of|at)\s+(?:bluesky|mastodon|instagram|hacker news|hn|reddit)\b/i.test(sentence)) reasons.add('users-wording');
  if (leaksPrivate(sentence, privateTexts)) reasons.add('repeats-non-public-post');
  return [...reasons];
}

const STANCE_WORDS: Record<Stance, string> = { supportive: 'supportive', skeptical: 'skeptical', mocking: 'mocking', mixed: 'divided', informational: 'mostly sharing the news' };
/** The plain fallback, built only from digest fields. */
export function templateSummary(input: SummaryInput): string {
  const out: string[] = [];
  const lead = input.leads.find(l => l.reactions.length) ?? input.leads[0];
  if (lead) {
    out.push(`Top story: ${lead.title}.`);
    const [first, ...rest] = lead.reactions;
    if (first) out.push(`People you follow on ${first.network} were ${STANCE_WORDS[first.stance]}${rest.map(r => `; on ${r.network}, ${STANCE_WORDS[r.stance]}`).join('')}.`);
  }
  if (input.topics.length) out.push(`Among people you follow: ${input.topics.map(t => t.title).join('; ')}.`);
  return out.join(' ');
}

function capWords(parts: string[], max: number): string[] {
  const out: string[] = []; let n = 0;
  for (const s of parts) { if (n + words(s) > max) break; out.push(s); n += words(s); }
  return out;
}

function checkAll(text: string, input: SummaryInput, privateTexts: string[]): SummarySentence[] {
  return sentences(text).map(s => { const reasons = checkSentence(s, input, privateTexts); return reasons.length ? { ok: false, reasons } : { ok: true, text: s }; });
}
const keptText = (checked: SummarySentence[]) => checked.flatMap(s => s.ok ? [s.text] : []);

/**
 * The model writes, code checks each sentence. Failing sentences are dropped; if more than half fail (or
 * the model fails), a template summary is used. Capped at `maxWords` on a sentence boundary. The trace
 * keeps the kept text and reason counts, never a rejected sentence.
 */
export async function editorialSummary(model: SignalModel | undefined, input: SummaryInput, maxWords: number, style: 'editorial' | 'bullets',
  privateTexts: string[]): Promise<DigestSummary> {
  const fallback = (trace: ModelTrace | null, checked: SummarySentence[] = []): DigestSummary =>
    ({ text: capWords(sentences(templateSummary(input)), maxWords).join(' '), fallback: true, sentences: checked, trace });
  if (!model) return fallback(null);
  const messages = summaryMessages(input, maxWords, style);
  const trace: ModelTrace = { input: messages[1]!.content, output: null, rejected: {} };
  let text: string;
  try { text = (await model.json('summary', messages, summarySchema, 4096)).summary; }
  catch (error) { reject(trace, modelErrorCode(error)); return fallback(trace); }
  const checked = checkAll(fixWording(text), input, privateTexts);
  for (const s of checked) if (!s.ok) { reject(trace, 'sentence-rejected'); for (const r of s.reasons) reject(trace, r); }
  const kept = keptText(checked);
  if (!checked.length || kept.length * 2 < checked.length) return fallback(trace, checked);
  const capped = capWords(kept, maxWords);
  if (capped.length < kept.length) trace.rejected['over-length'] = kept.length - capped.length;
  if (!capped.length) return fallback(trace, checked);
  trace.output = capped.join(' ');
  return { text: capped.join(' '), fallback: false, sentences: checked, trace };
}

/**
 * At build time, check the stored summary again against what the edition actually renders: its leads,
 * the topics shown and the networks still switched on. Sentences that no longer hold are dropped; if
 * more than half fail, the template is rebuilt from the rendered edition. Null when there's nothing
 * social left to summarize.
 */
export function recheckSummary(summary: DigestSummary, input: SummaryInput, maxWords: number): SummaryCheck {
  if (!input.leads.some(l => l.reactions.length) && !input.topics.length) return { text: null, fallback: false, sentences: [] };
  const template = () => capWords(sentences(templateSummary(input)), maxWords).join(' ') || null;
  if (summary.fallback) return { text: template(), fallback: true, sentences: [] };
  const checked = checkAll(summary.text, input, []);
  const kept = keptText(checked);
  if (!checked.length || kept.length * 2 < checked.length) return { text: template(), fallback: true, sentences: checked };
  const capped = capWords(kept, maxWords);
  return capped.length ? { text: capped.join(' '), fallback: false, sentences: checked } : { text: template(), fallback: true, sentences: checked };
}
