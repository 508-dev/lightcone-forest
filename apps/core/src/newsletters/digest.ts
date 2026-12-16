import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import type { IngestItem } from '@lightcone-forest/schema';

/**
 * Link-digest newsletters (M7): one issue, many items, each a linked title plus a short blurb.
 * Detection is deterministic and reads the issue's HTML structure only. Nothing is fetched: jsdom runs no
 * scripts and loads no resources, and tracking links are decoded from the URL itself, never requested.
 */
export interface DigestEntry { title: string; blurb: string; url: string | null }

const WORDS = (s: string) => s.split(/\s+/).filter(Boolean).length;
const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
/** Housekeeping links that are never entries. */
const HOUSEKEEPING = /^(read (more|online|the full story)|continue reading|view (this )?(email |issue )?(in (your |a )?browser|online|as a web ?page)|unsubscribe|manage (your )?(preferences|subscription)|update (your )?(preferences|profile)|advertise( with us)?|share|tweet|forward( to a friend)?|subscribe|sign up|privacy( policy)?|terms|contact( us)?|follow us|click here|here|website|home)\b/i;
const SPONSORED = /\b(sponsor(ed)?|advertisement|paid partner(ship)?|partner content)\b|\(ad\)/i;
const HIDDEN_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\D|$)|font-size\s*:\s*0\b|max-height\s*:\s*0/i;
const TITLE_TAGS = 'h1,h2,h3,h4,h5,h6,strong,b';
/** Reading-time and numbering decorations around a title. */
const tidyTitle = (s: string) => clean(s).replace(/^(\d{1,2}[.)]|[•·#–-])\s*/, '').replace(/\s*\((\d+\s*(minute|min)\s*read|github repo|website)\)\s*$/i, '').trim();
const tidyBlurb = (s: string) => clean(s).replace(/^[\s:—–\-|·•]+/, '').replace(/\s*(read more|continue reading)\s*[→»›]?\s*$/i, '').trim();

/**
 * The entries of a digest-shaped issue, or null when the issue is not a digest. A digest has at least three
 * repeated blocks of a linked title (a heading, bold text, or the lead link of a list item) plus a short
 * paragraph, and those blocks make up a good part of the issue's visible text.
 */
export function splitDigest(html: string): DigestEntry[] | null {
  if (!html || !/<a\b/i.test(html)) return null;
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    for (const el of [...doc.querySelectorAll('script,style,template,head,noscript,iframe,object,embed,svg,img,video,audio,form')]) el.remove();
    for (const el of [...doc.querySelectorAll('[hidden],[aria-hidden="true"],[style]')]) {
      if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true' || HIDDEN_STYLE.test(el.getAttribute('style') ?? '')) el.remove();
    }
    const body = doc.body;
    const total = clean(body.textContent).length;
    if (!total) return null;

    // 1. Title elements: a linked heading or bold title, or the link that opens a list item.
    const titles: Array<{ el: Element; link: HTMLAnchorElement }> = [];
    for (const link of doc.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      const text = tidyTitle(link.textContent);
      if (WORDS(text) < 2 || text.length < 10 || WORDS(text) > 30 || HOUSEKEEPING.test(text) || SPONSORED.test(text)) continue;
      if (!/^https?:\/\//i.test(link.getAttribute('href')!.trim())) continue;
      const outer = link.parentElement?.closest(TITLE_TAGS);
      const inner = link.querySelector(TITLE_TAGS);
      const li = link.parentElement?.tagName === 'LI' && clean(link.parentElement.textContent).startsWith(clean(link.textContent)) ? link : null;
      const el = outer && clean(outer.textContent).length <= clean(link.textContent).length + 12 ? outer : inner ? link : li;
      if (el && !titles.some(t => t.el === el || t.el.contains(el) || el.contains(t.el))) titles.push({ el, link });
    }
    if (titles.length < 3) return null;
    const holdsOtherTitle = (node: Element, self: Element) => titles.some(t => t.el !== self && node.contains(t.el));

    // 2. Each title's block: climb while the block holds no other title, until it holds a blurb too.
    const entries: DigestEntry[] = [];
    for (const { el, link } of titles) {
      const title = tidyTitle(el.textContent);
      let node: Element = el, blurb = '';
      while (node.parentElement && node.parentElement !== body && !holdsOtherTitle(node.parentElement, el)) {
        node = node.parentElement;
        if (clean(node.textContent).length >= clean(el.textContent).length + 40) break;
      }
      blurb = tidyBlurb(clean(node.textContent).replace(clean(el.textContent), ''));
      // A title in its own block: the blurb is the next sibling block or two, up to the next title or heading.
      if (WORDS(blurb) < 5) {
        const parts: string[] = [];
        for (let next = node.nextElementSibling; next && parts.length < 2; next = next.nextElementSibling) {
          if (holdsOtherTitle(next, el) || titles.some(t => t.el === next) || /^H[1-6]$/.test(next.tagName)) break;
          const text = clean(next.textContent);
          if (text) parts.push(text);
        }
        blurb = tidyBlurb(parts.join(' '));
      }
      if (WORDS(blurb) < 5 || WORDS(blurb) > 150 || SPONSORED.test(blurb.slice(0, 80))) continue;
      entries.push({ title, blurb, url: recoverLink(link.getAttribute('href')!.trim()) });
    }
    const unique = entries.filter((e, i) => entries.findIndex(o => o.title === e.title && o.url === e.url) === i);
    if (unique.length < 3) return null;
    const covered = unique.reduce((n, e) => n + e.title.length + e.blurb.length, 0);
    return covered / total >= 0.4 ? unique : null;
  } finally { dom.window.close(); }
}

/** Tracking URLs can be long; a recovered destination longer than this is not kept as a story link. */
const MAX_TRACKER_URL = 16_384, MAX_LINK = 2048;
/** An http(s) URL without credentials. Links with `user:pass@` are an obfuscation trick, never a story link. */
const httpUrl = (value: string, max = MAX_TRACKER_URL): URL | null => {
  if (value.length > max) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && url.href.length <= max ? url : null;
  } catch { return null; }
};
/** Parameter names that mean "destination" on any URL. */
const DESTINATION_PARAMS = ['url', 'u', 'link', 'destination', 'redirect', 'redirect_url', 'redirect_uri', 'redirecturl', 'goto'];
/** Names an ordinary page may use for other things (a search, a language): decoded only on a click tracker. */
const TRACKER_ONLY_PARAMS = ['target', 'dest', 'r', 'to', 'href', 'q', 'l'];
function base64Url(value: string): string | null {
  if (value.length < 16 || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  const text = Buffer.from(value, 'base64url').toString('utf8');
  if (/^https?:\/\//i.test(text)) return text;
  try {
    const json: unknown = JSON.parse(text);
    const found = JSON.stringify(json).match(/"(https?:\/\/[^"]+)"/);
    return found ? (JSON.parse(`"${found[1]}"`) as string) : null;
  } catch { return null; }
}
/** A destination carried inside a tracking URL: a query parameter, an encoded path segment, or base64. */
function embedded(href: string): string | null {
  const url = httpUrl(href);
  if (!url) return null;
  const tracker = TRACKER_HOST.test(url.hostname) || TRACKER_PATH.test(url.pathname) || url.pathname === '/url';
  for (const key of tracker ? [...DESTINATION_PARAMS, ...TRACKER_ONLY_PARAMS] : DESTINATION_PARAMS) {
    const value = url.searchParams.get(key)?.trim();
    if (!value) continue;
    if (/^https?:\/\//i.test(value)) return value;
    if (/^https?%3A/i.test(value)) { try { return decodeURIComponent(value); } catch { /* not encoded after all */ } }
    const decoded = base64Url(value);
    if (decoded) return decoded;
  }
  const rest = href.slice(url.origin.length);
  const encoded = /\/(https?(?:%3A|:)(?:%2F|\/){2}[^/?#]*)/i.exec(rest);
  if (encoded && /%2F|%3A/i.test(encoded[1]!)) { try { return decodeURIComponent(encoded[1]!); } catch { /* malformed */ } }
  const literal = /\/(https?:\/\/.+)$/i.exec(rest);
  if (literal) return literal[1]!;
  for (const segment of url.pathname.split('/')) { const decoded = base64Url(segment); if (decoded) return decoded; }
  return null;
}
/** Hosts and paths of click trackers whose destination, when not decodable, is unknown. */
const TRACKER_HOST = /^(click|clicks|link|links|lnk|track|tracking|trk|email|e|t|l|ct|go|r|redirect|url\d*|em|mail)\.|(^|\.)(list-manage\.com|mandrillapp\.com|sendgrid\.net|mailgun\.org|mailchimpapp\.net|beehiiv\.com|hubspotlinks\.com|ck\.page|convertkit-mail\d*\.com|mlsend\.com|cmail\d*\.com|createsend\d*\.com|substack\.com)$/i;
const TRACKER_PATH = /^\/(cl\d|ls\/click|wf\/click|track\/click|ss\/c|c|e|redirect|redir|click|r|t|l)(\/|$)/i;

/**
 * The real destination of a link from a newsletter, decoded from the URL itself (never by requesting it).
 * Direct links are returned as they are; a tracker whose destination can't be decoded gives null.
 */
export function recoverLink(href: string): string | null {
  let current = httpUrl(href)?.href ?? null;
  if (!current) return null;
  let decoded = false;
  for (let depth = 0; depth < 4; depth++) {
    const next = embedded(current);
    const url = next ? httpUrl(next) : null;
    if (!url) break;
    current = url.href; decoded = true;
  }
  if (current.length > MAX_LINK) return null;
  if (decoded) return current;
  const url = new URL(current);
  return TRACKER_HOST.test(url.hostname) || TRACKER_PATH.test(url.pathname) ? null : current;
}

/**
 * The child items of a split digest issue. Each keeps the issue as its thread root, its own title, blurb and
 * recovered link; ids derive from the issue and the entry, so re-ingesting the same issue updates, never adds.
 */
export function digestChildren(issue: IngestItem, entries: DigestEntry[]): IngestItem[] {
  const seen = new Set<string>();
  return entries.flatMap((entry, index) => {
    const id = `${issue.sourceId}:${createHash('sha256').update(`${entry.url ?? ''}\n${entry.title}`).digest('hex').slice(0, 24)}`;
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ sourcePlatform: 'email', sourceId: id, type: 'article', title: entry.title, content: entry.blurb,
      ...(entry.url ? { url: entry.url } : {}), ...(issue.published ? { published: issue.published } : {}),
      ...(issue.actor ? { actor: issue.actor } : {}), thread: { root: issue.sourceId }, provenance: issue.provenance ?? { fetchedVia: 'imap' },
      raw: { digestEntry: { issue: issue.sourceId, index, linkRecovered: entry.url != null } } } as IngestItem];
  });
}
