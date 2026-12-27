// The public site's search files, canonicals, image dimensions, internal links and price-free copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { SITE_TYPES } from '../src/screenshots/site-types.ts';

const site = new URL('../../../site/', import.meta.url);
const siteDir = site.pathname;
const pages = readdirSync(site, { recursive: true }).map(String).filter((name) => name.endsWith('.html')).sort();
const BASE = 'https://lightconeforest.com';

function pageUrl(page: string): string {
  if (page === 'index.html') return `${BASE}/`;
  if (/^(terms|privacy)\/index\.html$/.test(page)) return `${BASE}/${page.split('/')[0]}.html`;
  if (page === 'fetch.html' || page === 'terms/history.html' || page === 'privacy/history.html') return `${BASE}/${page.slice(0, -5)}`;
  return `${BASE}/${page}`;
}

function readWebpSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') {
    // Lossy: 14-bit width and height after the 9d 01 2a start code.
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  throw new Error(`unknown WebP chunk ${chunk}`);
}

function imageSize(file: string): { width: number; height: number } {
  const buf = readFileSync(file);
  const webp = readWebpSize(buf);
  if (webp) return webp;
  if (buf.toString('ascii', 1, 4) === 'PNG') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  throw new Error(`unsupported image format: ${file}`);
}

const docs = new Map<string, Document>();
function docFor(page: string): Document {
  let doc = docs.get(page);
  if (!doc) {
    doc = new JSDOM(readFileSync(new URL(page, site), 'utf8')).window.document;
    docs.set(page, doc);
  }
  return doc;
}

test('robots.txt allows everything and points to the sitemap', () => {
  const robots = readFileSync(new URL('robots.txt', site), 'utf8');
  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m);
  assert.match(robots, /^Sitemap: https:\/\/lightconeforest\.com\/sitemap\.xml$/m);
});

test('every site page has the right canonical link and the sitemap lists exactly those URLs', () => {
  assert.ok(pages.includes('index.html'));
  const sitemap = readFileSync(new URL('sitemap.xml', site), 'utf8');
  assert.match(sitemap, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]!);
  const indexed = pages.filter(page => !docFor(page).querySelector('meta[name="robots"][content="noindex"]'));
  assert.deepEqual([...locs].sort(), indexed.map(pageUrl).sort(), 'sitemap lists indexable site pages exactly once');
  for (const loc of locs) {
    assert.ok(loc.startsWith(`${BASE}/`), `${loc} is an absolute https URL on the apex domain`);
    assert.equal(new URL(loc).protocol, 'https:');
  }
  for (const page of pages) {
    const links = [...docFor(page).querySelectorAll('link[rel="canonical"]')];
    assert.equal(links.length, 1, `${page} has one canonical link`);
    assert.equal(links[0]!.getAttribute('href'), pageUrl(page), `${page} canonical URL`);
  }
});

test('every local img and source has numeric width and height matching the image file', () => {
  let checked = 0;
  for (const page of pages) {
    const doc = docFor(page);
    for (const el of doc.querySelectorAll('img, source[srcset]')) {
      const raw = el.tagName === 'IMG' ? el.getAttribute('src') : (el.getAttribute('srcset') ?? '').trim().split(/\s+/)[0];
      if (!raw || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) continue;
      const file = resolve(siteDir, raw);
      assert.ok(existsSync(file) && statSync(file).isFile(), `${page}: ${raw} exists`);
      const width = el.getAttribute('width');
      const height = el.getAttribute('height');
      assert.match(width ?? '', /^\d+$/, `${page}: ${raw} has a numeric width`);
      assert.match(height ?? '', /^\d+$/, `${page}: ${raw} has a numeric height`);
      const actual = imageSize(file);
      assert.equal(Number(width), actual.width, `${page}: ${raw} width matches the file`);
      assert.equal(Number(height), actual.height, `${page}: ${raw} height matches the file`);
      checked++;
    }
  }
  assert.ok(checked >= 4, 'checked the committed site images');
});

test('internal links, image sources and fragments resolve', () => {
  for (const page of pages) {
    const doc = docFor(page);
    const urls: Array<{ where: string; url: string }> = [];
    for (const el of doc.querySelectorAll('a[href], link[href], img[src], source[srcset]')) {
      const attr = el.tagName === 'SOURCE' ? 'srcset' : el.tagName === 'IMG' ? 'src' : 'href';
      const raw = (el.getAttribute(attr) ?? '').trim();
      if (!raw) continue;
      const url = attr === 'srcset' ? raw.split(/\s+/)[0]! : raw;
      urls.push({ where: `${page}: <${el.tagName.toLowerCase()} ${attr}="${url}">`, url });
    }
    for (const { where, url } of urls) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) {
        if (url.startsWith(`${BASE}/`) || url === BASE) {
          urls.push({ where, url: url.slice(BASE.length) || '/' });
          continue;
        }
        if (/^(?:https?|mailto|tel):/i.test(url)) continue;
        assert.fail(`${where} uses an unsupported scheme`);
      }
      const [pathPart, fragment] = url.split('#');
      const cleanPath = (pathPart ?? '').split('?')[0]!;
      let targetPage = page;
      if (cleanPath !== '' && cleanPath !== './' && cleanPath !== '.') {
        let file = cleanPath === '/' ? resolve(siteDir, 'index.html') : cleanPath.startsWith('/') ? resolve(siteDir, cleanPath.slice(1)) : resolve(siteDir, dirname(page), cleanPath);
        assert.ok(file.startsWith(siteDir), `${where} stays inside site/`);
        if (!existsSync(file) && !extname(file)) file += '.html';
        assert.ok(existsSync(file), `${where} resolves to a file`);
        if (statSync(file).isDirectory()) {
          const index = resolve(file, 'index.html');
          assert.ok(existsSync(index), `${where} resolves to a directory with index.html`);
          targetPage = index.slice(siteDir.length);
        } else {
          assert.ok(!file.endsWith('/'), `${where} is a file`);
          if (file.endsWith('.html')) targetPage = file.slice(siteDir.length);
        }
      }
      if (fragment) {
        assert.ok(targetPage.endsWith('.html'), `${where} points at an HTML fragment`);
        const targetDoc = docFor(targetPage);
        const ids = new Set([...targetDoc.querySelectorAll('[id]')].map((el) => el.id));
        assert.ok(ids.has(decodeURIComponent(fragment)), `${where} finds #${fragment} in ${targetPage}`);
      }
    }
  }
});

test('marketing HTML mentions no prices or price words', () => {
  for (const page of ['index.html', 'get-it.html', 'how-it-works.html', 'your-data.html']) {
    const html = readFileSync(new URL(page, site), 'utf8');
    assert.doesNotMatch(html, /[$£€]|\b(?:price|pricing|free trial|per month|per year|per user|subscription|stripe|billing|paid plan)\b/i, `${page} has no price wording`);
  }
});

test('every page footer links the legal documents', () => {
  for (const page of pages) {
    const footer = docFor(page).querySelector('footer');
    for (const href of ['/terms.html', '/privacy.html', '/subprocessors.html']) {
      assert.ok(footer?.querySelector(`a[href="${href}"]`), `${page} links ${href}`);
    }
  }
});

test('current legal text matches its dated version and history links to it', () => {
  for (const doc of ['terms', 'privacy']) {
    const dated = pages.filter(page => new RegExp(`^${doc}/\\d{4}-\\d{2}-\\d{2}\\.html$`).test(page)).sort().at(-1);
    assert.ok(dated, `${doc}: dated version exists`);
    const current = docFor(`${doc}.html`).querySelector('main')!.textContent;
    const archived = docFor(dated).querySelector('main')!.textContent;
    assert.equal(current, archived, `${doc}: dated text matches current version`);
    assert.ok(docFor(`${doc}/history.html`).querySelector(`a[href="/${dated}"]`));
    assert.ok(docFor(dated).querySelector('meta[name="robots"][content="noindex"]'));
  }
  for (const page of pages.filter(page => /^(terms|privacy|subprocessors|fetch)/.test(page))) {
    const doc = docFor(page);
    if (!page.endsWith('/index.html')) assert.match(doc.querySelector('main')!.textContent!, /\d{4}-\d{2}-\d{2}/);
    assert.doesNotMatch(doc.querySelector('main')!.textContent!, /\[(?:CHECK:|[A-Z][A-Z _]+\])/);
    assert.doesNotMatch(doc.querySelector('main')!.textContent!, /not yet (?:verified|confirmed|established)|has not been (?:verified|confirmed|established)|must be disabled|requirements, not/i, page);
    for (const heading of doc.querySelectorAll('main h2, main h3')) assert.ok(heading.id && heading.querySelector(`a[href="#${heading.id}"][aria-label]`), `${page}: section heading has a link`);
  }
});

test('the site screenshot server knows every file type in site/', () => {
  const files = readdirSync(site, { recursive: true }).map(String);
  for (const rel of files) {
    const ext = extname(rel);
    if (!ext) continue;
    assert.ok(SITE_TYPES[ext], `${rel} has a content type in SITE_TYPES`);
  }
});
