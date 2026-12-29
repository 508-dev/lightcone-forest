import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { inputHash } from './hash.ts';
import { getEnrichment, insertEnrichment, loadItem } from './db.ts';
import { isIpLiteralHost } from '@lightcone-forest/schema';
import {
  fetchArticleGuarded,
  HttpStatusError,
  UnsupportedContentError,
} from './ssrf.ts';
import type { SsrfDeps } from './ssrf.ts';
import { recoverViaWayback } from './wayback.ts';
import type { EnrichConfig } from './config.ts';
import { feedErrorWords } from '../feeds/poll.ts';
import { adoptStoredStatus, claimsActive, enrichmentClaimKey, leaseLost, withWorkClaim } from './claim.ts';
import { checkRobots, RobotsDeniedError, RobotsUnavailableError } from './robots.ts';
import { hostRefusal, HostDeferredError } from './host-limit.ts';
import { activeFetchPolicy, optedOut } from '../instance/fetch-policy.ts';
import { SOCIAL_PLATFORMS } from '../social/types.ts';

export const ARTICLE_TEXT_KIND = 'article_text';
const PROMPT_VERSION = 'v1';
const MAX_TEXT_CHARS = 100_000;
const READABILITY_MODEL = 'readability';

/** HTTP statuses that trigger the archived-copy fallback. */
const WAYBACK_STATUSES = new Set([401, 403, 429]);
/** Temporary failure statuses from the article host itself; never stored as permanent. */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);

export type EnrichStatus = 'done' | 'skipped' | 'unsupported' | 'failed';

/** The endings of a feed teaser. Word endings need a word boundary; "Read the full story at" must be on the last line. */
const TEASER_ENDING = /(?:\bread full article|\bread the full story at\s+[^\n]{1,80}|\bcontinue reading(?:…|\.{3})|\bread more(?:…|\.{3})?|\[(?:…|\.{3})\]|…|\.{3})$/i;

/** Feed content that ends like a teaser rather than a whole article. */
export function isTeaser(text: string): boolean {
  return TEASER_ENDING.test(text.trim().replace(/\s*comments$/i, '').trim());
}

/** A WordPress "The post … appeared first on …." footer: one last line, short, ending the text. */
const WORDPRESS_FOOTER = /(?:^|\s)the post\s[^\n]{1,300}?\sappeared first on\s[^\n]{1,200}$/i;

/** Remove a trailing WordPress "The post … appeared first on …." footer, if present. */
export function stripWordPressFooter(text: string): string {
  const trimmed = text.replace(/\s+$/, '');
  const match = WORDPRESS_FOOTER.exec(trimmed);
  return match ? trimmed.slice(0, match.index).replace(/\s+$/, '') : text;
}

function isHnItemUrl(url: string): boolean {
  try {
    return new URL(url).hostname === 'news.ycombinator.com';
  } catch {
    return false;
  }
}

export function extractArticle(html: string): {
  text: string;
  title: string | null;
  byline: string | null;
  excerpt: string | null;
} {
  const dom = new JSDOM(html, { url: 'https://lightcone-forest.invalid/' });
  const reader = new Readability(dom.window.document);
  const article = reader.parse();
  if (!article) throw new UnsupportedContentError('Readability could not parse the page', 'no article text found');
  return {
    text: article.textContent ?? '',
    title: article.title ?? null,
    byline: article.byline ?? null,
    excerpt: article.excerpt ?? null,
  };
}

interface FetchedWithMeta {
  html: string;
  wayback: { url: string; timestamp: string } | null;
  fetchReason?: string;
}

/**
 * Fetch the article, falling back to the Internet Archive when the live fetch
 * fails with 401/403/429 (after retries) or Readability finds nothing. The
 * fallback never runs for personal sources (that would disclose a private URL
 * to a third party) and can be disabled with `enrich.wayback_fallback`.
 */
async function fetchArticleHtml(
  url: string,
  isShared: boolean,
  waybackFallback: boolean,
  refuseIpLiterals = false,
  deps: SsrfDeps = {},
): Promise<FetchedWithMeta> {
  let directFailure: Error;
  let lastHost = new URL(url).hostname;

  try {
    const host = new URL(url).hostname;
    if (optedOut(host, (await activeFetchPolicy()).optOut)) throw new UnsupportedContentError('site opted out', 'site opted out');
    const initialBlock = hostRefusal(host);
    if (initialBlock?.backedOff) throw new HostDeferredError(initialBlock.until, 'blocked');
    const { html } = await fetchArticleGuarded(url, { ...deps, refuseIpLiterals, articleRequest: true,
      beforeHop: async target => {
        lastHost = target.hostname;
        const block = hostRefusal(lastHost);
        if (block?.backedOff) throw new HostDeferredError(block.until, 'blocked');
        await deps.beforeHop?.(target);
        await checkRobots(target, { ...deps, refuseIpLiterals });
      } });
    const article = extractArticle(html);
    if (article.text.trim().length > 0) {
      return { html, wayback: null };
    }
    directFailure = new UnsupportedContentError('readability found no article text', 'no article text found');
  } catch (error) {
    const block = hostRefusal(lastHost);
    if (block?.backedOff && (error instanceof HttpStatusError || feedErrorWords(null, error) === 'timed out')) {
      directFailure = new HostDeferredError(block.until, 'blocked');
    } else if (error instanceof RobotsDeniedError ||
        error instanceof HostDeferredError && error.kind === 'blocked' ||
        (error instanceof HttpStatusError && WAYBACK_STATUSES.has(error.status))) {
      directFailure = error;
    } else if (error instanceof Error && /readability could not parse/i.test(error.message)) {
      directFailure = error;
    } else {
      throw error;
    }
  }

  if (!isShared || !waybackFallback) {
    throw directFailure;
  }
  const result = await recoverViaWayback(url, deps);
  if (result.recovered) {
    return { html: result.html, wayback: { url: result.snapshotUrl, timestamp: result.timestamp },
      ...(directFailure instanceof RobotsDeniedError ? { fetchReason: 'blocked by robots.txt; used archived copy' } : {}) };
  }
  throw directFailure;
}

async function loadSourceScope(db: Kysely<Database>, sourceId: string): Promise<string | null> {
  const result = await sql<{ scope: string }>`
    select scope from source where id = ${sourceId}
  `.execute(db);
  return result.rows[0]?.scope ?? null;
}

export async function runArticleText(
  db: Kysely<Database>,
  itemId: string,
  config?: EnrichConfig,
  deps: SsrfDeps = {},
  opts: { signal?: AbortSignal } = {},
): Promise<EnrichStatus> {
  const waybackFallback = config?.waybackFallback ?? true;
  const item = await loadItem(db, itemId);
  if (!item) {
    await insertEnrichment(db, {
      itemId,
      kind: ARTICLE_TEXT_KIND,
      inputHash: inputHash(PROMPT_VERSION, ''),
      promptVersion: PROMPT_VERSION,
      model: READABILITY_MODEL,
      status: 'failed',
      output: null,
      error: 'item not found',
    });
    return 'failed';
  }

  // Mail URLs may be tracking or one-click actions, and social posts never link to their own copy.
  if (item.source_platform === 'email' || (SOCIAL_PLATFORMS as readonly string[]).includes(item.source_platform)) return 'skipped';

  const outbound = (item.raw?.capture as {outboundUrl?:string} | undefined)?.outboundUrl;
  const articleUrl = item.source_platform === 'reddit' ? outbound : item.url;

  // Feed content has its WordPress footer removed before it is used or measured.
  const feedText = item.source_platform === 'rss' ? stripWordPressFooter(item.content_text ?? '') : item.content_text ?? '';

  // A HN text post carries its own text and points at news.ycombinator.com; the
  // article fetcher must never crawl HN, so use the post text directly. Feed
  // content is used as the whole article only when it is long enough and not a
  // teaser; a teaser is fetched like any other article page.
  const ownFeedContent = item.source_platform === 'rss' && feedText.trim().split(/\s+/).length >= 150 && !isTeaser(feedText);
  if ((item.source_platform === 'reddit' && !outbound) ||
      ownFeedContent ||
      (item.type === 'note' && item.content_text != null && item.url != null && isHnItemUrl(item.url))) {
    const text = item.source_platform === 'rss' ? feedText : item.content_text ?? '';
    const hash = inputHash(PROMPT_VERSION, `own-content:${item.source_item_id}:${text}`);
    const existing = await getEnrichment(db, itemId, ARTICLE_TEXT_KIND, hash, PROMPT_VERSION);
    if (existing && existing.status === 'done') return 'skipped';
    await insertEnrichment(db, {
      itemId,
      kind: ARTICLE_TEXT_KIND,
      inputHash: hash,
      promptVersion: PROMPT_VERSION,
      model: READABILITY_MODEL,
      status: 'done',
      output: {
        text,
        title: item.title ?? null,
        byline: (item.actor as { name?: string } | null)?.name ?? null,
        excerpt: text.slice(0, 500),
      },
      error: null,
    });
    return 'done';
  }

  if (!articleUrl) {
    await insertEnrichment(db, {
      itemId,
      kind: ARTICLE_TEXT_KIND,
      inputHash: inputHash(PROMPT_VERSION, ''),
      promptVersion: PROMPT_VERSION,
      model: READABILITY_MODEL,
      status: 'unsupported',
      output: null,
      error: 'item has no URL',
    });
    return 'unsupported';
  }

  const hash = inputHash(PROMPT_VERSION, articleUrl);
  const scope = await loadSourceScope(db, item.source_id);
  const isShared = scope === 'shared';
  const check = async (): Promise<{ value: EnrichStatus } | null> => {
    const stored = await getEnrichment(db, itemId, ARTICLE_TEXT_KIND, hash, PROMPT_VERSION);
    const adopted = stored?.status === 'unsupported' && stored.error === 'site opted out'
      ? null : adoptStoredStatus(stored, { claims: isShared && claimsActive(), negativeCache: true });
    return adopted ? { value: adopted } : null;
  };
  return withWorkClaim(db, isShared, [enrichmentClaimKey(itemId, ARTICLE_TEXT_KIND, hash, PROMPT_VERSION, READABILITY_MODEL)],
    { signal: opts.signal, check }, async info => {
      try {
        const reddit = item.source_platform === 'reddit';
        // A Reddit capture's outbound link must name a host: an IP literal could be
        // Reddit's own CDN. Refused before any fetch; redirects are checked per hop.
        if (reddit && isIpLiteralHost(new URL(articleUrl).hostname)) {
          throw new UnsupportedContentError('IP-literal outbound link refused for a Reddit capture');
        }
        const evidenceSource = item.source_platform === 'hacker-news' ? `hn-item:${item.id}` : `source:${item.source_id}`;
        const articleSourceScope = item.source_platform === 'hacker-news' ? 'hn' : isShared ? 'shared' : 'personal';
        const { html, wayback, fetchReason } = await fetchArticleHtml(articleUrl, isShared, waybackFallback, reddit, { ...deps, articleSourceId: evidenceSource, articleSourceScope });
        const article = extractArticle(html);
        const output = {
          text: article.text.slice(0, MAX_TEXT_CHARS),
          title: article.title,
          byline: article.byline,
          excerpt: article.excerpt,
          ...(wayback ? { wayback } : {}),
          ...(fetchReason ? { fetchReason } : {}),
        };
        if (!(await info.stillOwns())) leaseLost();
        await insertEnrichment(db, {
          itemId,
          kind: ARTICLE_TEXT_KIND,
          inputHash: hash,
          promptVersion: PROMPT_VERSION,
          model: READABILITY_MODEL,
          status: 'done',
          output,
          error: null,
        });
        return 'done';
      } catch (error) {
        if (opts.signal?.aborted) throw error;
        if (!(await info.stillOwns())) leaseLost();
        const fallbackText = item.source_platform === 'rss' ? stripWordPressFooter(item.content_text ?? '') : item.content_text ?? '';
        if (error instanceof RobotsDeniedError && fallbackText.trim()) {
          const text = fallbackText.trim();
          await insertEnrichment(db, { itemId, kind: ARTICLE_TEXT_KIND, inputHash: hash, promptVersion: PROMPT_VERSION,
            model: READABILITY_MODEL, status: 'done', output: { text, title: item.title ?? null,
              byline: null, excerpt: text.slice(0, 500), fetchReason: 'blocked by robots.txt; used feed content' }, error: null });
          return 'done';
        }
        if (error instanceof HostDeferredError || error instanceof RobotsUnavailableError || error instanceof RobotsDeniedError) {
          await insertEnrichment(db, { itemId, kind: ARTICLE_TEXT_KIND, inputHash: hash, promptVersion: PROMPT_VERSION,
            model: READABILITY_MODEL, status: 'failed', output: null, error: error.message });
          return 'failed';
        }
        if (error instanceof HttpStatusError && (error.status >= 500 || TRANSIENT_STATUSES.has(error.status))) {
          await insertEnrichment(db, {
            itemId,
            kind: ARTICLE_TEXT_KIND,
            inputHash: hash,
            promptVersion: PROMPT_VERSION,
            model: READABILITY_MODEL,
            status: 'failed',
            output: null,
            error: feedErrorWords(error.status, error),
          });
          return 'failed';
        }
        if (error instanceof UnsupportedContentError) {
          await insertEnrichment(db, {
            itemId,
            kind: ARTICLE_TEXT_KIND,
            inputHash: hash,
            promptVersion: PROMPT_VERSION,
            model: READABILITY_MODEL,
            status: 'unsupported',
            output: null,
            error: feedErrorWords(error instanceof HttpStatusError ? error.status : null, error),
          });
          return 'unsupported';
        }
        await insertEnrichment(db, {
          itemId,
          kind: ARTICLE_TEXT_KIND,
          inputHash: hash,
          promptVersion: PROMPT_VERSION,
          model: READABILITY_MODEL,
          status: 'failed',
          output: null,
          error: feedErrorWords(error instanceof HttpStatusError ? error.status : null, error),
        });
        return 'failed';
      }
    });
}
