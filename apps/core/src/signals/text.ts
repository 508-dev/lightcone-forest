import { normalizeText, urlRatio } from '../enrich/quotes.ts';
import { SOCIAL_PLATFORMS, SOCIAL_PLATFORM_LABELS } from '../social/types.ts';

/**
 * Split prose into sentences (keeps the end punctuation). A sentence ends at . ! or ? (and any closing
 * quote or bracket) followed by a space, so "2.x" and "example.com" stay whole. Abbreviation-naive on
 * purpose: the output is short.
 */
export function sentences(text: string): string[] {
  return text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?]+["'”’)]*) (?=\S)/).map(s => s.trim()).filter(Boolean);
}

export function words(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * "Users on Bluesky" means the people the reader follows, never the network as a whole: rewrite the
 * common phrasings deterministically rather than trusting the model to remember.
 */
const SOCIAL_NETWORK_WORDS = SOCIAL_PLATFORMS.map(p => SOCIAL_PLATFORM_LABELS[p]).join('|');
export function fixWording(text: string): string {
  return text
    .replace(new RegExp(`\\b(?:the\\s+)?(${SOCIAL_NETWORK_WORDS})\\s+(?:users|community|crowd|folks|people)\\b`, 'gi'), (_m, n: string) => `people you follow on ${cap(n)}`)
    .replace(new RegExp(`\\b(?:users|people|folks|everyone)\\s+on\\s+(${SOCIAL_NETWORK_WORDS})\\b`, 'gi'), (_m, n: string) => `people you follow on ${cap(n)}`)
    .replace(new RegExp(`\\b(?:all of|everyone on)\\s+(${SOCIAL_NETWORK_WORDS})\\b`, 'gi'), (_m, n: string) => `people you follow on ${cap(n)}`)
    .replace(/\bpeople you follow on people you follow on\b/gi, 'people you follow on')
    .replace(/(^|[.!?]\s+)people you follow\b/g, (_m, p: string) => `${p}People you follow`);
}
function cap(n: string): string {
  const platform = SOCIAL_PLATFORMS.find(p => p === n.toLowerCase());
  return platform ? SOCIAL_PLATFORM_LABELS[platform] : n;
}

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, dozen: 12, dozens: 24, hundred: 100, hundreds: 200, thousand: 1000, thousands: 2000 };
/** Every number a text states, as digits or number words ("a dozen" counts; "one of" doesn't). */
export function numbersIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) out.push(Number(m[0].replace(/,/g, '')));
  for (const m of text.toLowerCase().matchAll(/\b([a-z]+)\b/g)) {
    const word = m[1]!;
    if (!(word in NUMBER_WORDS)) continue;
    // "one of the", "one person said": treat "one" as an article-like word, not a count.
    if (word === 'one') continue;
    out.push(NUMBER_WORDS[word]!);
  }
  return out;
}

export const NETWORK_NAMES: Record<string, RegExp> = {
  Bluesky: /\bbluesky\b|\bbsky\b/i,
  Mastodon: /\bmastodon\b|\bfediverse\b/i,
  'Hacker News': /\b[Hh]acker [Nn]ews\b|\bHN\b/,
  Reddit: /\breddit\b/i,
  Twitter: /\btwitter\b|\bX\b(?=\s*(?:users|posts|\(formerly|\.com))|\btweets?\b/i,
  Threads: /\bthreads\b(?= app|\s+users)/i,
  Facebook: /\bfacebook\b/i, Instagram: /\binstagram\b/i, TikTok: /\btiktok\b/i, YouTube: /\byoutube\b/i, LinkedIn: /\blinkedin\b/i,
};
export function networksIn(text: string): string[] {
  return Object.entries(NETWORK_NAMES).filter(([, re]) => re.test(text)).map(([name]) => name);
}

/**
 * True when `text` repeats a run of six or more words from any of `privateTexts` (followers-only,
 * sensitive or content-warned posts), which may count but must never be quoted, even inside prose.
 */
export function leaksPrivate(text: string, privateTexts: string[], run = 6): boolean {
  const tokens = (s: string) => normalizeText(s).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const mine = tokens(text);
  if (mine.length < run) return false;
  const shingles = new Set<string>();
  for (let i = 0; i + run <= mine.length; i++) shingles.add(mine.slice(i, i + run).join(' '));
  return privateTexts.some(p => {
    const t = tokens(p);
    for (let i = 0; i + run <= t.length; i++) if (shingles.has(t.slice(i, i + run).join(' '))) return true;
    return false;
  });
}

export interface QuotablePost { id: string; text: string; quotable: boolean }
/**
 * The model proposes, code disposes: a quote is kept only when it is a verbatim substring of the post it
 * names (after Unicode and whitespace normalization), the post is public and not followers-only, sensitive
 * or content-warned, and the quote is at least three words and not mostly a link.
 */
export function verifySocialQuote(quote: { postId: string; text: string }, posts: Map<string, QuotablePost>): { ok: true; post: QuotablePost; text: string } | { ok: false; reason: string } {
  const post = posts.get(quote.postId);
  if (!post) return { ok: false, reason: 'unknown post' };
  if (!post.quotable) return { ok: false, reason: 'not public' };
  const text = quote.text.trim().replace(/^["“'‘]+|["”'’]+$/g, '').trim();
  const normalized = normalizeText(text);
  if (words(normalized) < 3) return { ok: false, reason: 'too short' };
  if (text.length > 300) return { ok: false, reason: 'too long' };
  if (urlRatio(text) >= 0.5) return { ok: false, reason: 'mostly a link' };
  if (!normalizeText(post.text).includes(normalized)) return { ok: false, reason: 'not verbatim' };
  return { ok: true, post, text };
}
