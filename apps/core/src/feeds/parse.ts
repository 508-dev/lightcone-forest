import { createHash } from 'node:crypto';
import { XMLParser, XMLBuilder, XMLValidator } from 'fast-xml-parser';
import type { IngestItem } from '@lightcone-forest/schema';
import { htmlToText, httpUrl } from './sanitize.ts';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const arr = (v: unknown): unknown[] => v == null ? [] : Array.isArray(v) ? v : [v];
const str = (v: unknown): string => typeof v === 'string' ? v : typeof v === 'number' ? String(v) : strLeaf(v);
const strLeaf = (v: unknown): string => typeof obj(v)['#text'] === 'string' ? obj(v)['#text'] as string : '';

/** End offset (just past the closing `>`) of the DOCTYPE declaration that starts
 *  at `start`, skipping any `>` inside a quoted external-identifier literal. */
function docTypeEnd(xml: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < xml.length; i++) {
    const c = xml[i];
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i + 1;
    }
  }
  return -1;
}

/** True when a DOCTYPE declaration carries an internal subset: a `[` that is not
 *  inside a quoted identifier. */
function hasInternalSubset(decl: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < decl.length; i++) {
    const c = decl[i];
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '[') {
      return true;
    }
  }
  return false;
}

/** Locate the single plain DOCTYPE declaration, if any, ignoring comments and
 *  CDATA sections. Returns its span so the caller can remove it, or null when
 *  none is present. Throws when the document has more than one DOCTYPE, a
 *  DOCTYPE with an internal subset, or a DOCTYPE after the root element starts. */
function plainDocType(xml: string): { start: number; end: number } | null {
  let found: { start: number; end: number } | null = null;
  let rootSeen = false;
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) break;
    const next = xml[lt + 1];
    if (next === '!') {
      if (xml.startsWith('<!--', lt)) {
        const end = xml.indexOf('-->', lt + 4);
        if (end === -1) break; // Unterminated comment: the XML validator rejects it.
        i = end + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', lt)) {
        const end = xml.indexOf(']]>', lt + 9);
        if (end === -1) break; // Unterminated CDATA: the XML validator rejects it.
        i = end + 3;
        continue;
      }
      if (xml.slice(lt + 2, lt + 9).toUpperCase() === 'DOCTYPE') {
        const end = docTypeEnd(xml, lt);
        if (end === -1) throw new Error('XML document types are not allowed');
        if (found !== null || rootSeen || hasInternalSubset(xml.slice(lt, end))) {
          throw new Error('XML document types are not allowed');
        }
        found = { start: lt, end };
        i = end;
        continue;
      }
      // Any other declaration outside a DOCTYPE is invalid XML; skip to the next
      // `>` so the XML validator sees it and rejects it.
      const end = xml.indexOf('>', lt + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (next === '?') {
      const end = xml.indexOf('?>', lt + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    rootSeen = true; // A start tag: the root element has begun.
    i = lt + 1;
  }
  return found;
}

export function parseXml(xml: string): Obj {
  if (/<!ENTITY/i.test(xml)) throw new Error('XML entities are not allowed');
  // A harmless plain DOCTYPE is removed before parsing so the parser never sees
  // (let alone resolves) an external DTD. Entities and internal subsets are
  // rejected above, so nothing a DOCTYPE could define survives to the parser.
  const doctype = plainDocType(xml);
  const body = doctype ? xml.slice(0, doctype.start) + xml.slice(doctype.end) : xml;
  if (XMLValidator.validate(body) !== true) throw new Error('invalid XML');
  return obj(new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: false }).parse(body));
}

function content(v: unknown): string {
  if (typeof v === 'string') return v;
  const o = obj(v);
  if (o['#text'] != null) return str(o['#text']);
  return Object.keys(o).length ? new XMLBuilder({ ignoreAttributes: false }).build(o) as string : '';
}
function date(v: unknown): string | undefined {
  const n = Date.parse(str(v));
  return Number.isFinite(n) ? new Date(n).toISOString() : undefined;
}
function atomLink(v: unknown, base: string): string | undefined {
  const link = arr(v).map(obj).find((l) => !l['@_rel'] || l['@_rel'] === 'alternate');
  return httpUrl(str(link?.['@_href']), base);
}
export interface ParsedFeed { title: string; siteUrl?: string; items: IngestItem[] }
export function parseFeed(body: string, base: string): ParsedFeed {
  let title = ''; let siteUrl: string | undefined; let entries: unknown[]; let format: 'json' | 'atom' | 'rss';
  if (body.trimStart().startsWith('{')) {
    const root = obj(JSON.parse(body));
    if (!str(root.version).startsWith('https://jsonfeed.org/version/')) throw new Error('unsupported JSON feed');
    title = str(root.title); siteUrl = httpUrl(str(root.home_page_url), base); entries = arr(root.items); format = 'json';
  } else {
    const root = parseXml(body);
    const atom = obj(root.feed ?? root['atom:feed']);
    if (Object.keys(atom).length) {
      title = str(atom.title); siteUrl = atomLink(atom.link, base); entries = arr(atom.entry); format = 'atom';
    } else {
      const rdf = obj(root['rdf:RDF']);
      const channel = obj(obj(root.rss).channel ?? rdf.channel);
      if (!Object.keys(channel).length) throw new Error('unsupported XML feed');
      title = str(channel.title); siteUrl = httpUrl(str(channel.link), base);
      entries = arr(channel.item ?? rdf.item); format = 'rss';
    }
  }
  const items = entries.map((entry): IngestItem => {
    const e = obj(entry);
    const link = format === 'atom' ? atomLink(e.link, base) : httpUrl(str(e.url ?? e.link), base);
    const published = date(e.date_published ?? e.published ?? e.pubDate ?? e['dc:date'] ?? e.updated);
    const itemTitle = htmlToText(str(e.title));
    let html = content(e.content_html ?? e['content:encoded'] ?? e.content ?? e.description ?? e.summary);
    const plain = str(e.content_text);
    if (format === 'atom' && obj(e.content)['@_type'] === 'text') html = '';
    const text = plain || (html ? htmlToText(html) : str(e.content));
    const author = obj(arr(e.authors)[0] ?? e.author);
    const name = str(author.name) || str(e.author ?? e['dc:creator']);
    const id = str(e.id ?? e.guid) || link || createHash('sha256').update(`${itemTitle}\n${published ?? ''}`).digest('hex');
    return { sourcePlatform: 'rss', sourceId: id.length <= 512 ? id : createHash('sha256').update(id).digest('hex'),
      type: 'article', title: itemTitle, url: link, content: text, contentHtml: html || undefined,
      actor: name ? { name } : undefined, published, provenance: { fetchedVia: 'rss', format } };
  });
  return { title: htmlToText(title), siteUrl, items };
}
