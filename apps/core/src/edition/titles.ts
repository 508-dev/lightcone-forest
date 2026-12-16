/**
 * Title evidence for story grouping (M8, tier 1). Code compares distinctive tokens; nothing here is
 * model-specific. Two titles match only with very high overlap and nothing contradicting it: the same
 * numbers and the same negations.
 */

// Function words carry no story identity. Negations are deliberately absent: "X is not Y" is not "X is Y".
const STOP = new Set(('a an the and or but in on at to for of is it its by with from as be been being was were are this that these those ' +
  'have has had do does did will would could should may might can into onto over under after before about than then so if up out ' +
  'how why what when who whom which where your our their my his her we you they i he she us me them via vs here there just now ' +
  'says said new more most some any all').split(' '));
const NEGATIONS = new Set(['not', 'no', 'never', 'without']);
// Discussion-site prefixes and annotations that say nothing about the story itself.
const PREFIX = /^(?:show|ask|tell|launch)\s+hn\s*[:\-–—]\s*/i;
const ANNOTATION = /\s*[([](?:pdf|video|audio|paywall|\d{4})[)\]]\s*/gi;

/** "Don't" → "dont"; hyphens and slashes split words. */
function tokens(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().replace(/['’`]/g, '').replace(/[-/–—_]/g, ' ')
    .replace(/[^\p{L}\p{N}.\s]/gu, ' ').split(/\s+/)
    .map(t => t.replace(/^\.+|\.+$/g, ''))
    .filter(Boolean);
}
/**
 * A rough English stem, so singular and plural meet: stories/story → stor, releases/release → releas,
 * patches/patch → patch, movies/movie → mov. Short words, numbers, -ss, -us and -is words stay as they are.
 */
function stem(t: string): string {
  if (/\d/.test(t) || t.length <= 3) return t;
  let s = t;
  if (s.endsWith('ies') && s.length > 4) s = s.slice(0, -3);
  else if (s.endsWith('s') && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.length > 3) s = s.endsWith('ie') ? s.slice(0, -2) : /[ye]$/.test(s) ? s.slice(0, -1) : s;
  return s;
}

/** A trailing " - Site" / " | Site" segment is dropped when its words are all in the source's own name. */
function withoutSiteSuffix(title: string, sourceName: string): string {
  const match = /^(.*\S)\s+[|\-–—:·]\s+([^|\-–—:·]+)$/.exec(title);
  if (!match || !sourceName) return title;
  const site = new Set(tokens(sourceName));
  const suffix = tokens(match[2]!);
  return suffix.length && suffix.every(t => site.has(t)) ? match[1]! : title;
}

export interface TitleKey {
  /** Distinctive tokens: no stop words, negations kept. */
  tokens: Set<string>;
  /** Tokens with a digit: versions, years, amounts. They must agree exactly. */
  numbers: Set<string>;
  negated: boolean;
}

export function titleKey(title: string, sourceName = ''): TitleKey {
  const words = tokens(withoutSiteSuffix(title.replace(PREFIX, '').replace(ANNOTATION, ' ').trim(), sourceName));
  const kept = words.filter(w => !STOP.has(w)).map(stem);
  return { tokens: new Set(kept), numbers: new Set(kept.filter(w => /\d/.test(w))), negated: kept.some(w => NEGATIONS.has(w)) };
}

/** Fewer distinctive tokens than this and a title is too generic to group by ("Update", "Rust 1.84"). */
export const MIN_TITLE_TOKENS = 4;

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every(x => b.has(x));

/** Jaccard overlap of distinctive tokens, or 0 when the titles contradict each other or are too short. */
export function titleOverlap(a: TitleKey, b: TitleKey): number {
  if (a.tokens.size < MIN_TITLE_TOKENS || b.tokens.size < MIN_TITLE_TOKENS) return 0;
  if (!sameSet(a.numbers, b.numbers) || a.negated !== b.negated) return 0;
  let shared = 0;
  for (const t of a.tokens) if (b.tokens.has(t)) shared++;
  return shared / (a.tokens.size + b.tokens.size - shared);
}
