import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { JSDOM } from 'jsdom';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import { enabledDemoWorkspace, demoSignupTarget } from '../../instance/demo.ts';
import { withLegacyEnv } from '../../env.ts';
import { editionName, shortDayInWords, dayInWords, timeInZone } from '../../edition/day.ts';
import { safeHref } from '../../edition/render.ts';
import type { WhyStory } from './edition-why.ts';
import { whyEntry } from './edition-why.ts';
import {
  editionContent, editionStories, whyContextOf, sectionOrderOf, editionGrouping, editionSocial, editionHasSocial,
  groupingSection, socialSection,
} from './editions.ts';
import { feedbackExplanation } from './feedback-explain.ts';
import {
  KIND, OPEN_UP_TO, LEFT_OUT_PER_SECTION, entriesOf, type LeftOutEntry, type LeftOutTrace,
} from './left-out.ts';
import { type UiContext, type UiEnv } from './context.ts';
import { formatDayShort } from './time.ts';
import { html, join, raw, page, LOGO, withSearchIndexing, searchIndexingAllowed, type Html } from './html.ts';

/**
 * The public demo pages (/demo, /demo/:day and /demo/:day/left-out):
 * - no session, no cookies, no CSRF, no POST, no tracking;
 * - rendered once per edition (keyed by the edition and its updated_at) and cached in memory;
 * - a cached page is sent with an ETag, Last-Modified, a short public Cache-Control and a 304 on
 *   matching revalidation;
 * - every feedback control is a read-only disclosure explaining what it would do in the reader's
 *   own edition; nothing in the demo votes or posts.
 *
 * Hot requests read only the edition's small metadata row (id, workspace, period, updated_at and
 * time zone); the stored HTML and trace are read inside the render closure on a cache miss.
 */

interface DemoEditionMeta {
  id: string;
  workspace_id: string;
  period: string;
  updated_at: Date;
  timezone: string;
  signup_mode?: unknown;
  /** The last seven editions' days for this demo workspace, newest first. */
  days: string[];
  /** The latest demo edition before this one, from the stored editions. */
  prev_day?: string | null;
}

interface DemoEditionContent {
  kind: string;
  title: string | null;
  html: string | null;
  trace: unknown;
}

type DemoEditionRow = DemoEditionMeta & DemoEditionContent;

interface DemoCacheEntry {
  html: string;
  etag: string;
  lastModified: string;
  updatedAtMs: number;
  bytes: number;
}

// An edition page is a serialized edition plus the page shell, far below 1 MiB. 32 MiB holds many
// editions while staying a negligible slice of the core's memory; LRU evicts the least-recently
// requested page, so the latest page and recent days stay resident.
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 200;
const ROBOTS_META = '<meta name="robots" content="noindex, nofollow">';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const cache = new Map<string, DemoCacheEntry>();
const inFlight = new Map<string, Promise<DemoCacheEntry>>();
let cacheBytes = 0;
let renderCount = 0;

export function resetDemoPageCache(): void {
  cache.clear();
  inFlight.clear();
  cacheBytes = 0;
  renderCount = 0;
}

/** Number of times a demo page has actually been rendered (cache misses), for tests and measurement. */
export function demoRenderCount(): number {
  return renderCount;
}

export function demoPageCacheSize(): number {
  return cache.size;
}

export function demoPageCacheBytes(): number {
  return cacheBytes;
}

function cacheKey(parts: Array<string | null | undefined>): string {
  return parts.map(part => part ?? '').join('|');
}

function evictToLimits(): void {
  while (cache.size > MAX_CACHE_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const entry = cache.get(oldest)!;
    cache.delete(oldest);
    cacheBytes -= entry.bytes;
  }
}

function touchCache(key: string, entry: DemoCacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
}

async function cached(key: string, render: () => Promise<string> | string, updatedAt: Date): Promise<DemoCacheEntry> {
  const hit = cache.get(key);
  if (hit) {
    touchCache(key, hit);
    return hit;
  }
  const pending = inFlight.get(key);
  if (pending) return pending;
  const promise = Promise.resolve().then(render).then(body => {
    const updatedAtMs = Math.floor(updatedAt.getTime() / 1000) * 1000;
    const bytes = Buffer.byteLength(body, 'utf8');
    const entry: DemoCacheEntry = {
      html: body,
      etag: `"${createHash('sha256').update(`${key}\n${body}`).digest('hex').slice(0, 20)}"`,
      lastModified: updatedAt.toUTCString(),
      updatedAtMs,
      bytes,
    };
    renderCount++;
    const previous = cache.get(key);
    if (previous) cacheBytes -= previous.bytes;
    cache.set(key, entry);
    cacheBytes += bytes;
    evictToLimits();
    return entry;
  }).finally(() => { inFlight.delete(key); });
  inFlight.set(key, promise);
  return promise;
}

function notFound(c: Context<UiEnv>): Response {
  return c.body(null, 404);
}

function variantEtag(base: string, variant: string): string {
  return `"${createHash('sha256').update(`${base}|${variant}`).digest('hex').slice(0, 20)}"`;
}

/** Patch the no-script `?why=` open state into the cached page for an id that is actually in it. */
function openWhyInHtml(base: string, whyParam: string | undefined): string {
  if (!whyParam || !UUID_RE.test(whyParam)) return '';
  return base.includes(`<details class="entry" id="why-${whyParam}"`) ? whyParam : '';
}

function patchOpenWhy(base: string, why: string): string {
  if (!why) return base;
  const entryTag = `<details class="entry" id="why-${why}"`;
  const entryAt = base.indexOf(entryTag);
  if (entryAt < 0) return base;
  let out = base.slice(0, entryAt) + `${entryTag} open` + base.slice(entryAt + entryTag.length);
  const groupTag = '<details class="why-group"';
  const groupAt = out.lastIndexOf(groupTag, entryAt);
  if (groupAt >= 0) {
    const tagEnd = out.indexOf('>', groupAt);
    if (tagEnd >= 0 && !/\bopen\b/.test(out.slice(groupAt, tagEnd))) {
      out = out.slice(0, groupAt) + `${groupTag} open` + out.slice(groupAt + groupTag.length);
    }
  }
  return out;
}

function withRobotsMeta(body: string, indexable: boolean): string {
  if (indexable) return body;
  const marker = '<meta name="color-scheme" content="light dark">';
  return body.includes(marker) ? body.replace(marker, `${marker}${ROBOTS_META}`) : body;
}

function sendCached(c: Context<UiEnv>, entry: DemoCacheEntry, opts: { whyParam?: string; indexable: boolean }): Response | Promise<Response> {
  const openWhy = openWhyInHtml(entry.html, opts.whyParam);
  const body = withRobotsMeta(patchOpenWhy(entry.html, openWhy), opts.indexable);
  const etag = variantEtag(entry.etag, `${opts.indexable ? 'index' : 'noindex'}:${openWhy}`);
  c.header('ETag', etag);
  c.header('Last-Modified', entry.lastModified);
  c.header('Cache-Control', 'public, max-age=60');
  const ifNoneMatch = c.req.header('if-none-match');
  if (ifNoneMatch) {
    const tags = ifNoneMatch.split(',').map(tag => tag.trim());
    if (tags.includes('*') || tags.some(tag => tag === etag || tag === `W/${etag}`)) {
      return c.body(null, 304);
    }
  } else {
    const ifModifiedSince = c.req.header('if-modified-since');
    if (ifModifiedSince) {
      const since = Date.parse(ifModifiedSince);
      if (Number.isFinite(since) && entry.updatedAtMs <= since) return c.body(null, 304);
    }
  }
  return c.html(body);
}

async function loadDemoEditionMeta(db: Kysely<Database>, day?: string): Promise<DemoEditionMeta | null> {
  const rows = (await sql<DemoEditionMeta>`
    select e.id, e.workspace_id, e.period, e.updated_at,
      coalesce((select ws.value #>> '{}' from workspace_setting ws
        where ws.workspace_id = e.workspace_id and ws.key = 'edition.timezone'), 'UTC') as timezone,
      (select setting.value from instance_setting setting where setting.key = 'feature.signup') as signup_mode,
      array(select distinct period from edition where workspace_id = w.id order by period desc limit 7) as days,
      (select max(period) from edition where workspace_id = w.id and period < e.period) as prev_day
    from instance_setting s
    join workspace w on w.id::text = s.value #>> '{}' and w.is_demo
    join edition e on e.workspace_id = w.id
    where s.key = 'demo.workspace_id'
      and (${day ?? null}::text is null or e.period = ${day ?? null})
    order by e.period desc, e.updated_at desc
    limit 1
  `.execute(db)).rows;
  return rows[0] ?? null;
}

async function loadDemoEditionContent(db: Kysely<Database>, id: string): Promise<DemoEditionContent | null> {
  const rows = (await sql<DemoEditionContent>`select kind, title, html, trace from edition where id = ${id}`.execute(db)).rows;
  return rows[0] ?? null;
}

function signupTargetOf(mode: unknown): string {
  return mode === 'waitlist' ? '/waitlist' : '/signup';
}

function demoSignupTargetFor(meta: DemoEditionMeta): string {
  const raw = withLegacyEnv(process.env).LF_SIGNUP;
  return signupTargetOf(raw !== undefined ? raw : meta.signup_mode);
}

function demoBanner(signupTarget: string): Html {
  return html`<aside class="demo-banner" aria-label="Demo edition">
    <p><strong>Public demo</strong> — built from public sources<span class="demo-banner__extra">. No account, no tracking</span>.</p>
    <a class="btn" href="${signupTarget}">Make your own edition</a>
  </aside>`;
}

function demoFoot(signupTarget: string): Html {
  return html`<aside class="demo-foot" aria-label="Make your own edition">
    <p><strong>This is a public demo.</strong> Make your own edition from the sources you follow.</p>
    <a class="btn btn--primary" href="${signupTarget}">Make your own edition</a>
  </aside>`;
}

function demoDaysNav(period: string, days: string[]): Html {
  if (!days.length) return html``;
  return html`<nav class="demo-days" aria-label="Recent demo editions">
    <p class="label">The last seven days</p>
    <ul>${join(days.map(day => html`<li><a href="/demo/${day}" aria-label="${shortDayInWords(day)}"${day === period ? raw(' aria-current="page"') : raw('')}>${formatDayShort(day)}</a></li>`))}</ul></nav>`;
}

function canonicalFor(publicBaseUrl: string, path: string): string {
  return new URL(path, publicBaseUrl).href;
}

function explainFeedbackAnchors(doc: Document): void {
  for (const anchor of [...doc.querySelectorAll('a.vote')]) {
    const label = (anchor.textContent ?? '').trim();
    const cls = (anchor.getAttribute('class') ?? 'vote').trim();
    const aria = anchor.getAttribute('aria-label');
    const details = doc.createElement('details');
    details.className = 'vote-explain';
    const summary = doc.createElement('summary');
    summary.className = cls;
    if (aria) summary.setAttribute('aria-label', `${aria} (explained)`);
    summary.textContent = label;
    const note = doc.createElement('p');
    note.className = 'vote-explain__note';
    note.textContent = feedbackExplanation(label);
    details.append(summary, note);
    anchor.replaceWith(details);
  }
}

/** Turn a stored edition into the public read-only version: explanations, demo links, valid markup. */
export function explainDemoEditionHtml(stored: string, period: string): string {
  const dom = new JSDOM(`<!doctype html><html><body>${stored}</body></html>`);
  try {
    const doc = dom.window.document;
    const promote = (el: Element, tag: string): Element => {
      const replacing = doc.createElement(tag);
      for (const attr of [...el.attributes]) replacing.setAttribute(attr.name, attr.value);
      while (el.firstChild) replacing.appendChild(el.firstChild);
      el.replaceWith(replacing);
      return replacing;
    };
    // Containers that will hold <details> must be flow content, not p/span.
    for (const el of [...doc.querySelectorAll('p.votes')]) promote(el, 'div');
    for (const meta of [...doc.querySelectorAll('p.brief__meta')]) {
      const replaced = promote(meta, 'div');
      for (const el of [...replaced.querySelectorAll('span.brief__acts')]) promote(el, 'div');
      for (const el of [...replaced.querySelectorAll('span.votes')]) promote(el, 'div');
    }
    for (const el of [...doc.querySelectorAll('span.votes')]) promote(el, 'div');
    for (const el of [...doc.querySelectorAll('span.pair')]) promote(el, 'div');

    // Internal links on the stored edition point at the signed-in reader paths; make them demo paths.
    for (const anchor of [...doc.querySelectorAll('a[href]')]) {
      const href = anchor.getAttribute('href') ?? '';
      let pathname = href;
      try { if (/^https?:\/\//.test(href)) pathname = new URL(href).pathname; } catch { /* keep */ }
      if (/^\/(?:editions\/[0-9a-f-]{36}\/left-out)\/?$/.test(pathname)) {
        anchor.setAttribute('href', `/demo/${period}/left-out`);
      } else if (pathname === '/today') {
        anchor.setAttribute('href', '/demo');
      }
    }
    explainFeedbackAnchors(doc);
    return doc.body.innerHTML;
  } finally {
    dom.window.close();
  }
}

const indexGroups = (stories: WhyStory[]): Array<[string, WhyStory[]]> => {
  const groups = new Map<string, WhyStory[]>();
  for (const story of stories) groups.set(story.section ?? 'Stories', [...(groups.get(story.section ?? 'Stories') ?? []), story]);
  return [...groups];
};

async function renderDemoEdition(row: DemoEditionRow, opts: {
  publicBaseUrl: string; signupTarget: string; days?: string[]; prevDay?: string | null; canonicalPath: string;
}): Promise<string> {
  const stories = editionStories(row.trace) as unknown as WhyStory[];
  const why = whyContextOf(row.trace);
  const zone = row.timezone || 'UTC';
  const notes = html`${groupingSection(editionGrouping(row.trace))}${editionHasSocial(row.trace) ? socialSection(editionSocial(row.trace), zone) : html``}`;
  const feedbackBase = new URL(opts.publicBaseUrl).href.replace(/\/+$/, '') + '/f/';
  const content = editionContent(row.html ?? '', feedbackBase, stories, why, sectionOrderOf(row.trace), notes);
  const explained = explainDemoEditionHtml(content.html, row.period);
  const name = editionName(row.kind, row.period, row.title);
  const days = opts.days ?? [];
  const prev = opts.prevDay ?? undefined;
  const masthead = html`<div class="masthead"><div class="nameplate"><a class="nameplate__title" href="/demo">${raw(LOGO)}<span>Lightcone Forest</span></a></div>
    <div class="dateline"><p class="dateline__prev">${prev
      ? html`<a href="/demo/${prev}"><span aria-hidden="true">←</span>&nbsp;${shortDayInWords(prev)}</a>`
      : html``}</p>
    <h1><span class="sr">${row.kind === 'daily' ? 'Daily edition' : name}, </span>${dayInWords(row.period)}</h1>
    <p class="dateline__stats">Built <time datetime="${new Date(row.updated_at).toISOString()}">${timeInZone(row.updated_at, zone)}</time></p></div></div>`;
  const daysNav = demoDaysNav(row.period, days);
  const leftOutHref = `/demo/${row.period}/left-out`;
  const alreadyHasLeftOut = explained.includes(`href="${leftOutHref}"`);
  const body = html`${demoBanner(opts.signupTarget)}${masthead}${daysNav}
    <article class="edition${content.modern ? '' : ' edition--legacy'}" id="edition">${raw(explained)}</article>
    ${content.index.length ? html`<section id="why" class="why-index" aria-labelledby="why-h"><h2 id="why-h">Why these stories?</h2>
      <p class="label">${content.modern ? 'One entry for each story in brief. Lead stories carry theirs.' : 'One entry for each story shown.'}</p>
      ${join(indexGroups(content.index).map(([section, list]) => html`<details class="why-group"><summary><span dir="auto">${section}</span> <span class="muted">(${list.length})</span></summary>${join(list.map(story => whyEntry(story, why, false)))}</details>`))}</section>` : html``}
    ${notes.value && !content.notesPlaced ? html`<details class="trace"><summary>Build details</summary>${notes}</details>` : html``}
    <p class="edition-links">${content.modern && alreadyHasLeftOut ? html`` : html`<a href="${leftOutHref}">What was left out</a> `}<a href="/demo">Latest demo edition</a></p>
    ${demoFoot(opts.signupTarget)}`;
  const canonical = canonicalFor(opts.publicBaseUrl, opts.canonicalPath);
  return withSearchIndexing(true, () => page(name, body, undefined, false, 'edition', undefined, '/demo', canonical));
}

export function renderDemoLeftOut(row: DemoEditionRow, opts: { signupTarget: string; days?: string[]; publicBaseUrl?: string; canonicalPath?: string }): string {
  const rawTrace = row.trace && typeof row.trace === 'object' && !Array.isArray(row.trace) ? row.trace : {};
  const trace = rawTrace as LeftOutTrace;
  const editionHref = `/demo/${row.period}`;
  const entries = entriesOf(trace, editionHref);
  const safeUrl = (entry: LeftOutEntry) => safeHref(entry.url, '');
  const explain = (label: string, cls: string, title: string) => html`<details class="vote-explain"><summary class="${cls}" aria-label="${label}: ${title} (explained)">${label}</summary><p class="vote-explain__note">${feedbackExplanation(label)}</p></details>`;
  const entryRow = (entry: LeftOutEntry, heading: boolean) => {
    const kind = KIND[entry.kind];
    const title = safeUrl(entry) ? html`<a href="${safeUrl(entry)}" rel="noopener noreferrer" dir="auto">${entry.title}</a>` : html`<span dir="auto">${entry.title}</span>`;
    const titled = html`${title}${entry.source ? html` <span class="out__src-wrap"><span class="out__sep" aria-hidden="true">· </span><span class="out__src">${entry.source}</span></span>` : html``}`;
    return html`<li class="out out--${entry.kind.replace('_', '-')}" id="left-${entry.itemId}">
      <div class="out__tag"><span class="tag tag--${kind.tone}">${kind.tag}</span>${(heading ? entry.place : entry.placeShort) ? html`<span class="out__rank">${heading ? entry.place : entry.placeShort}</span>` : html``}</div>
      <div class="out__body">${heading ? html`<h3 class="out__title">${titled}</h3>` : html`<p class="out__title">${titled}</p>`}${entry.gist && entry.gist !== entry.title ? html`<p class="out__sum" dir="auto">${entry.gist}</p>` : html``}
        ${entry.why.value ? html`<p class="out__why">${entry.why}</p>` : html``}${entry.effect ? html`<p class="out__effect">${entry.effect}</p>` : html``}</div>
      ${entry.held ? html`` : html`<div class="out__votes"><div class="votes">${explain('Like', 'vote', entry.title)}${explain('Less like this', 'vote vote--less', entry.title)}</div></div>`}</li>`;
  };
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
  const byScore = (a: LeftOutEntry, b: LeftOutEntry) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0);
  const worthKinds = ['lowered', 'not_ready'];
  const worth = entries.filter(entry => worthKinds.includes(entry.kind)).sort((a, b) => worthKinds.indexOf(a.kind) - worthKinds.indexOf(b.kind) || byScore(a, b));
  const worthShown = worth.slice(0, LEFT_OUT_PER_SECTION);
  const sections = new Map<string, LeftOutEntry[]>();
  const rest = entries.filter(entry => !worthKinds.includes(entry.kind));
  const sectionOrder = Array.isArray(trace.sectionOrder) ? trace.sectionOrder.filter(name => typeof name === 'string') : [];
  for (const name of sectionOrder) if (rest.some(entry => entry.section === name)) sections.set(name, []);
  for (const entry of rest) sections.set(entry.section, [...(sections.get(entry.section) ?? []), entry]);
  for (const list of sections.values()) list.sort((a, b) => Number(b.held ?? false) - Number(a.held ?? false) || byScore(a, b));
  const muted = Array.isArray(trace.social?.muted) ? trace.social.muted.filter(m => !!m && typeof m === 'object') : [];
  const fmt = (v: number | null | undefined) => v == null || !Number.isFinite(Number(v)) ? '' : Number(v).toFixed(2);
  const body = html`${demoBanner(opts.signupTarget)}${demoDaysNav(row.period, opts.days ?? [])}
    <p class="lede">Everything <a href="${editionHref}">the edition for ${dayInWords(row.period)}</a> considered and didn’t show, and why. In your own edition, Like and Less like this teach the filter what it missed; here each one only explains what it would do.</p>
    ${entries.length ? html`<dl class="tally">${join((['lowered', 'not_ready', 'grouped', 'didnt_fit', 'held', 'unknown'] as const).filter(k => counts.get(k)).map(k =>
      html`<div${k === 'lowered' ? raw(' class="is-warn"') : raw('')}><dt>${KIND[k].tally}</dt><dd>${counts.get(k)}</dd></div>`))}</dl>
    <div id="left-out">
      ${worth.length ? html`<section class="lo-group" aria-labelledby="worth-h"><h2 id="worth-h">Worth a look <span class="muted">(${worth.length})</span></h2>
        <p class="lo-note">The two reasons a reader can act on: feedback pulled a story down, or it wasn’t ready when the edition was built.</p>
        <ul class="out-list">${join(worthShown.map(entry => entryRow(entry, true)))}</ul>
        ${worth.length > worthShown.length ? html`<p class="small muted">and ${worth.length - worthShown.length} more, not listed here.</p>` : html``}</section>` : html``}
      ${sections.size ? html`<section class="lo-group" aria-labelledby="rest-h"><h2 id="rest-h">${worth.length ? 'Everything else, by section' : 'By section'}</h2>
        ${join([...sections].map(([name, list]) => {
          const held = list.filter(entry => entry.held);
          const others = list.filter(entry => !entry.held);
          const shown = [...held, ...others.slice(0, LEFT_OUT_PER_SECTION)];
          const remaining = others.length - Math.min(others.length, LEFT_OUT_PER_SECTION);
          const cuts = [...new Set(list.filter(entry => entry.kind === 'didnt_fit' && entry.standardCut && entry.cut != null).map(entry => entry.cut!))];
          const cutNote = cuts.length
            ? html`<p class="lo-note">Didn’t fit: the last story shown here scored ${cuts.map(cut => fmt(cut)).join(', ')}.</p>`
            : html``;
          return html`<details class="disclosure left-out__section" ${list.length <= OPEN_UP_TO ? html`open` : html``}>
            <summary>${name} <span class="muted">(${list.length})</span></summary>${cutNote}<ul class="out-list">${join(shown.map(entry => entryRow(entry, false)))}</ul>
            ${remaining > 0 ? html`<p class="small muted">and ${remaining} more with lower scores, not listed here.</p>` : html``}</details>`;
        }))}</section>` : html``}</div>`
      : html`<div class="notice"><p>${trace.stories || trace.heldBack?.length ? 'Nothing was left out of this edition.' : 'This edition has no record of what it considered.'}</p><p class="actions"><a class="btn" href="${editionHref}">Back to the edition</a></p></div>`}
    ${muted.length ? html`<section class="section" id="muted-topics-left-out"><h2>Muted social topics (${muted.length})</h2><ul class="rows">${join(muted.map(m => html`<li><span>${m.title}: hidden by a mute “${m.mute}” (closeness ${fmt(m.similarity)})</span></li>`))}</ul></section>` : html``}
    ${entries.length || muted.length ? html`<p class="back"><a href="${editionHref}">Back to the edition</a></p>` : html``}`;
  const canonical = opts.publicBaseUrl && opts.canonicalPath ? canonicalFor(opts.publicBaseUrl, opts.canonicalPath) : undefined;
  return withSearchIndexing(true, () => page('What was left out', html`${body}`, undefined, false, 'wide', undefined, '/demo', canonical));
}

export function demoRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  const db = ctx.systemDb;
  const get = (path: string, handler: (c: Context<UiEnv>) => Response | Promise<Response>) => app.on(['GET', 'HEAD'], path, handler);

  get('/demo', async c => {
    const meta = await loadDemoEditionMeta(db);
    if (!meta) {
      if (!await enabledDemoWorkspace(db)) return notFound(c);
      const signupTarget = await demoSignupTarget(db);
      const response = c.html(withSearchIndexing(false, () => page('Demo edition', html`${demoBanner(signupTarget)}<div class="notice"><p>The first demo edition is being prepared.</p></div>`, undefined, false, 'wide', undefined, '/demo')));
      response.headers.set('X-Robots-Tag', 'noindex, nofollow');
      return response;
    }
    const signupTarget = demoSignupTargetFor(meta);
    const days = Array.isArray(meta.days) ? meta.days : [];
    const prevDay = typeof meta.prev_day === 'string' ? meta.prev_day : '';
    const baseUrl = ctx.config.publicBaseUrl;
    const key = cacheKey(['demo', baseUrl, meta.workspace_id, meta.id, meta.updated_at.toISOString(), signupTarget, days.join(','), prevDay]);
    const entry = await cached(key, async () => {
      const content = await loadDemoEditionContent(db, meta.id);
      if (!content) throw new Error('Demo edition disappeared while rendering.');
      return renderDemoEdition({ ...meta, ...content }, { publicBaseUrl: baseUrl, signupTarget, days, prevDay, canonicalPath: '/demo' });
    }, meta.updated_at);
    return sendCached(c, entry, { whyParam: c.req.query('why'), indexable: searchIndexingAllowed() });
  });

  get('/demo/:day/left-out', async c => {
    const day = c.req.param('day') ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return notFound(c);
    const meta = await loadDemoEditionMeta(db, day);
    if (!meta) return notFound(c);
    const signupTarget = demoSignupTargetFor(meta);
    const days = Array.isArray(meta.days) ? meta.days : [];
    const prevDay = typeof meta.prev_day === 'string' ? meta.prev_day : '';
    const baseUrl = ctx.config.publicBaseUrl;
    const key = cacheKey(['demo-left-out', baseUrl, meta.workspace_id, meta.id, meta.updated_at.toISOString(), signupTarget, days.join(','), prevDay]);
    const entry = await cached(key, async () => {
      const content = await loadDemoEditionContent(db, meta.id);
      if (!content) throw new Error('Demo edition disappeared while rendering.');
      return renderDemoLeftOut({ ...meta, ...content }, { signupTarget, days, publicBaseUrl: baseUrl, canonicalPath: `/demo/${meta.period}/left-out` });
    }, meta.updated_at);
    return sendCached(c, entry, { indexable: searchIndexingAllowed() });
  });

  get('/demo/:day', async c => {
    const day = c.req.param('day') ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return notFound(c);
    const meta = await loadDemoEditionMeta(db, day);
    if (!meta) return notFound(c);
    const signupTarget = demoSignupTargetFor(meta);
    const days = Array.isArray(meta.days) ? meta.days : [];
    const prevDay = typeof meta.prev_day === 'string' ? meta.prev_day : '';
    const baseUrl = ctx.config.publicBaseUrl;
    const key = cacheKey(['demo-day', baseUrl, meta.workspace_id, meta.id, meta.updated_at.toISOString(), signupTarget, days.join(','), prevDay]);
    const entry = await cached(key, async () => {
      const content = await loadDemoEditionContent(db, meta.id);
      if (!content) throw new Error('Demo edition disappeared while rendering.');
      return renderDemoEdition({ ...meta, ...content }, { publicBaseUrl: baseUrl, signupTarget, days, prevDay, canonicalPath: `/demo/${meta.period}` });
    }, meta.updated_at);
    return sendCached(c, entry, { whyParam: c.req.query('why'), indexable: searchIndexingAllowed() });
  });

  // Any other path under /demo is a 404, never a redirect to sign-in.
  get('/demo/*', (c) => notFound(c));
}
