export interface ProposedQuote {
  author: string;
  text: string;
  commentId: string;
}

export interface VerifiedQuote {
  author: string;
  text: string;
  commentId: string;
}

export interface IncludedComment {
  /** Short reference shown in the prompt, e.g. "c12". */
  ref: string;
  /** Real platform comment id. */
  commentId: string;
  author: string;
  text: string;
}

/** Normalize text so a quote can be matched against its source comment even
 * when the model re-typed it with different Unicode/whitespace forms. */
export function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\.\.\.+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The model proposes quotes; the code decides. A quote is kept when its
 * normalized text is an exact substring of the comment it references. The
 * reference may be the short prompt ref or the real comment id; when it is
 * missing or unknown, the quote is kept only if its normalized text appears in
 * exactly one included comment by the named author. Authors are rewritten from
 * the database, so attribution is always correct.
 */
export function verifyQuotes(
  quotes: ProposedQuote[],
  included: IncludedComment[],
): VerifiedQuote[] {
  const byRef = new Map(included.map((comment) => [comment.ref, comment]));
  const byId = new Map(included.map((comment) => [comment.commentId, comment]));
  const verified: VerifiedQuote[] = [];
  const seen = new Set<string>();

  const push = (quote: VerifiedQuote): void => {
    const key = `${quote.commentId}\u0000${quote.text}`;
    if (seen.has(key)) return;
    seen.add(key);
    verified.push(quote);
  };

  for (const quote of quotes) {
    const normalized = normalizeText(quote.text);
    if (normalized.length === 0) continue;

    const comment = byRef.get(quote.commentId) ?? byId.get(quote.commentId);
    if (comment) {
      if (normalizeText(comment.text).includes(normalized)) {
        push({ author: comment.author, text: quote.text, commentId: comment.commentId });
      }
      continue;
    }

    // Reference missing or unknown: fall back to author + uniqueness.
    const authorMatches = included.filter(
      (candidate) => normalizeText(candidate.author) === normalizeText(quote.author),
    );
    const textMatches = authorMatches.filter((candidate) =>
      normalizeText(candidate.text).includes(normalized),
    );
    if (textMatches.length === 1) {
      const match = textMatches[0]!;
      push({ author: match.author, text: quote.text, commentId: match.commentId });
    }
  }
  return verified;
}

/** A quote must carry at least this many words to be worth printing. */
const MIN_QUOTE_WORDS = 8;

/** Meta comments that are not real opinions or experiences, e.g. a link to an
 * earlier discussion. A quote is dropped when its text matches one of these. */
const META_PATTERNS: RegExp[] = [
  /previous discussion/i,
  /discussed (?:before|previously|already|many times)/i,
  /this has been discussed/i,
  /^dupe\b/i,
  /^repost\b/i,
];

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Fraction of the non-whitespace text that is URLs. Used to drop quotes that
 * are mostly a link (a bare URL, or a short pointer next to a long URL). */
export function urlRatio(text: string): number {
  const urls = text.match(/https?:\/\/\S+|\bwww\.\S+/gi) ?? [];
  const urlChars = urls.reduce((total, url) => total + url.length, 0);
  const nonSpace = text.replace(/\s/g, '').length;
  return nonSpace === 0 ? 0 : urlChars / nonSpace;
}

export function isMetaQuote(text: string): boolean {
  return META_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Code-side quote filter, applied after `verifyQuotes`. The model proposes and
 * the code verifies; here the code also drops quotes that don't earn their
 * space: under 8 words, mostly a URL, or a meta comment such as
 * "Previous discussion: …".
 */
export function filterQuotes(quotes: VerifiedQuote[]): VerifiedQuote[] {
  return quotes.filter((quote) => {
    if (countWords(quote.text) < MIN_QUOTE_WORDS) return false;
    if (urlRatio(quote.text) >= 0.5) return false;
    if (isMetaQuote(quote.text)) return false;
    return true;
  });
}
