import { createServer } from 'node:net';
import { JSDOM } from 'jsdom';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../src/db/types.ts';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { all, one, parseArgs } from '../src/args.ts';
import { readConfig } from '../src/config.ts';
import { applyLegacyEnv } from '../src/env.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { createApp } from '../src/server/app.ts';
import { ensureBillingStarted } from '../src/billing/state.ts';
import { issueFirstRunToken, SETUP_KEY } from '../src/first-run.ts';
import { addDays } from '../src/schedule.ts';
import { generateSecretsKey, secretsAvailable } from '../src/social/crypto.ts';
import { demoUuid } from '../src/demo/vectors.ts';
import {
  assertDemoDatabaseSafe,
  assertNotGfDatabase,
  DEMO_ACCOUNTS,
  DEMO_DEFAULT_TODAY,
  DEMO_CHAT_MODEL,
  DEMO_EMBEDDING_MODEL,
  DEMO_PASSWORD,
  DEMO_RESET_TOKEN,
  DEMO_SETUP_TOKEN,
  DEMO_WAITLIST_INVITE_TOKEN,
  seedDemoDatabase,
} from '../src/demo/seed.ts';
import { renderEdition } from '../src/edition/render.ts';
import { initDemoWorkspace } from '../src/demo/workspace.ts';
import { saveDemoWorkspace } from '../src/instance/demo.ts';
import { createAddress } from '../src/forwarding/address.ts';
import { createEditionMailToken } from '../src/mail/edition-tokens.ts';
import { hashPassword, normalizeEmail } from '../src/passwords.ts';
import { createLoginAuth } from '../src/login-auth.ts';
import { activeLegalDocuments, loadLegalSettings } from '../src/legal/settings.ts';
import { recordMessage } from '../src/forwarding/messages.ts';
import { setupTestDb, teardownTestDb, type TestDb } from '../test/helpers.ts';
import {
  DEFAULT_SCHEMES,
  DEFAULT_WIDTHS,
  SCREENSHOT_TARGETS,
  screenshotFilename,
  shouldAudit,
  type ColorScheme,
  type DemoAccountKey,
  type DynamicRoutes,
  type ScreenshotTarget,
} from '../src/screenshots/plan.ts';
import {
  renderContactSheet,
  type ScreenshotManifest,
  type ScreenshotRecord,
} from '../src/screenshots/contact-sheet.ts';
import { AUDIT_WIDTHS, TARGET_CHECK_WIDTH, auditExpression, auditIssues, zoomAuditExpression, zoomAuditIssues, type PageAudit, type ZoomAudit } from '../src/screenshots/audit.ts';
import { networkEventProblem } from '../src/screenshots/network.ts';
import { filterAllowlisted } from '../src/screenshots/decision.ts';
import { loadAllowlist } from '../src/screenshots/allowlist.ts';
import { launchBidiFirefox, type BidiFirefoxSession } from '../../browser-extension/test/firefox.mjs';

const USAGE = `Usage: pnpm screenshots [options]

  --base-url <url>     Capture against an already-running core instead of starting one
  --only <pages>       Comma-separated or repeated page names to capture
  --widths <list>      Comma-separated viewport widths (default: 360,768,1280)
  --schemes <list>     Comma-separated color schemes: light,dark (default: light,dark)
  --today <YYYY-MM-DD> Fixed demo date when auto-seeding (default: 2026-12-18)
  --run <name>         Output subdirectory name under var/screenshots/<run>/
  --no-js-off          Skip the JavaScript-off pass
`;

function parseList(values: string[]): string[] {
  return values.flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);
}

/** Pick an available loopback port in 47811..47819 (preferring `preferred` if in range; never 47801). */
async function pickLoopbackPort(preferred?: number): Promise<number> {
  const candidates: number[] = [];
  if (preferred && preferred >= 47811 && preferred <= 47819) candidates.push(preferred);
  for (let port = 47811; port <= 47819; port++) {
    if (!candidates.includes(port)) candidates.push(port);
  }
  for (const port of candidates) {
    const free = await new Promise<boolean>((resolvePort) => {
      const probe = createServer();
      probe.once('error', () => resolvePort(false));
      probe.listen(port, '127.0.0.1', () => {
        probe.close(() => resolvePort(true));
      });
    });
    if (free) return port;
  }
  throw new Error('No free loopback port available in 47811..47819.');
}

export interface PageProblem { page: string; state: string; scheme: string; js: boolean; issue: string }

interface SessionCookie {
  name: string;
  value: string;
}

/** Sign in over plain HTTP (POST /login) and return the session cookie. */
async function loginHttp(baseUrl: string, email: string, password = DEMO_PASSWORD): Promise<SessionCookie> {
  const origin = new URL(baseUrl).origin;
  const getRes = await fetch(`${origin}/login`, { redirect: 'manual' });
  if (getRes.status !== 200) throw new Error(`GET /login failed with ${getRes.status}`);
  const body = await getRes.text();
  const csrf = /name="csrf"\s+value="([^"]+)"/.exec(body)?.[1];
  if (!csrf) throw new Error('Could not find CSRF token on /login');
  const anonCookies = getRes.headers.getSetCookie().map((c) => c.split(';')[0]!).join('; ');

  const postRes = await fetch(`${origin}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin,
      cookie: anonCookies,
    },
    body: new URLSearchParams({ csrf, email, password, next: '/today' }),
  });
  if (postRes.status !== 303) {
    throw new Error(`POST /login failed for ${email}: HTTP ${postRes.status}`);
  }
  for (const rawCookie of postRes.headers.getSetCookie()) {
    const pair = rawCookie.split(';')[0] ?? '';
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name === 'lf_session' || name === '__Host-lf_session') {
      return { name, value };
    }
  }
  throw new Error(`No session cookie returned for ${email}`);
}

async function fetchPageHtml(baseUrl: string, path: string, cookie?: SessionCookie): Promise<string> {
  const origin = new URL(baseUrl).origin;
  const res = await fetch(`${origin}${path}`, {
    headers: cookie ? { cookie: `${cookie.name}=${cookie.value}` } : {},
  });
  if (!res.ok) throw new Error(`GET ${path} returned ${res.status}`);
  return res.text();
}

/**
 * Extract a feedback confirmation path (`/f/<token>`) from an edition page, tolerating
 * both relative links and absolute loopback links (so `--base-url` works on any loopback port
 * even when the demo DB was seeded for another port).
 */
export function extractFeedbackPath(editionHtml: string): string {
  const relative = /href="(\/f\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)"/.exec(editionHtml)?.[1];
  if (relative) return relative;
  const loopbackAbs = /href="https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/f\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)"/.exec(
    editionHtml,
  )?.[1];
  return loopbackAbs ?? '';
}

/** Discover dynamic IDs/tokens from the running instance via HTTP so `--base-url` needs no DB access. */
async function discoverDynamicRoutes(
  baseUrl: string,
  cookies: Map<DemoAccountKey, SessionCookie>,
  today: string,
): Promise<DynamicRoutes> {
  const reader = cookies.get('reader');
  const running = cookies.get('running');

  let latestEditionId = '';
  let emptyEditionId = '';
  let legacyEditionId = '';
  let olderEditionId = '';
  let thinEditionId = '';
  let whyHref = '';
  let demoPastPath = '';
  let demoWhyHref = '';
  let demoLeftOutPath = '';
  let demoManyPath = '';
  let feedbackPath = '';
  let sourceUnsubscribePath = '';
  let socialDisconnectPath = '';
  let deviceRevokePath = '';
  let feedReaderRevokePath = '';
  let runningRunProgressPath = '';
  let adminAccountPath = '';
  let consentAccountPath = '';

  if (reader) {
    const editionsHtml = await fetchPageHtml(baseUrl, '/editions', reader);
    latestEditionId = /href="\/editions\/([0-9a-f-]{36})"/.exec(editionsHtml)?.[1] ?? '';
    // The two edge editions the harness seeds, found by the day in their names.
    emptyEditionId = new RegExp(`href="/editions/([0-9a-f-]{36})">[^<]*${EDGE_EDITIONS.empty.words}`).exec(editionsHtml)?.[1] ?? '';
    legacyEditionId = new RegExp(`href="/editions/([0-9a-f-]{36})">[^<]*${EDGE_EDITIONS.legacy.words}`).exec(editionsHtml)?.[1] ?? '';
    if (latestEditionId) {
      const editionHtml = await fetchPageHtml(baseUrl, `/editions/${latestEditionId}`, reader);
      feedbackPath = extractFeedbackPath(editionHtml);
      whyHref = /class="why-link" href="(\?why=[0-9a-f-]{36}#why-[0-9a-f-]{36})"/.exec(editionHtml)?.[1] ?? '';
    }
    const sourcesHtml = await fetchPageHtml(baseUrl, '/sources', reader);
    sourceUnsubscribePath = /href="(\/sources\/[0-9a-f-]{36}\/unsubscribe)"/.exec(sourcesHtml)?.[1] ?? '';
    const socialHtml = await fetchPageHtml(baseUrl, '/sources/social', reader);
    socialDisconnectPath = /href="(\/social\/[0-9a-f-]{36}\/disconnect)"/.exec(socialHtml)?.[1] ?? '';

    const devicesHtml = await fetchPageHtml(baseUrl, '/account/devices', reader);
    deviceRevokePath = /href="(\/account\/devices\/[0-9a-f-]{36}\/revoke)"/.exec(devicesHtml)?.[1] ?? '';

    const feedReaderHtml = await fetchPageHtml(baseUrl, '/settings/delivery', reader);
    feedReaderRevokePath = /href="(\/feed-reader\/[0-9a-f-]{36}\/revoke)"/.exec(feedReaderHtml)?.[1] ?? '';
  }

  const admin = cookies.get('admin');
  if (admin) {
    const accountsHtml = await fetchPageHtml(baseUrl, '/admin/accounts', admin);
    adminAccountPath = /href="(\/admin\/accounts\/[0-9a-f-]{36})"/.exec(accountsHtml)?.[1] ?? '';
    const consentHtml = await fetchPageHtml(baseUrl, `/admin/accounts?q=${encodeURIComponent('consent-pending')}`, admin);
    consentAccountPath = /href="(\/admin\/accounts\/[0-9a-f-]{36})"/.exec(consentHtml)?.[1] ?? '';
  }

  if (running) {
    const todayHtml = await fetchPageHtml(baseUrl, '/today', running);
    runningRunProgressPath = /data-poll="(\/runs\/[0-9a-f-]{36}\/progress)"/.exec(todayHtml)?.[1] ?? '';
  }

  const stale = cookies.get('stale');
  if (stale) {
    const editionsHtml = await fetchPageHtml(baseUrl, '/editions', stale);
    olderEditionId = new RegExp(`href="/editions/([0-9a-f-]{36})">[^<]*${EDGE_EDITIONS.older.words}`).exec(editionsHtml)?.[1] ?? '';
  }

  const thin = cookies.get('thin');
  if (thin) {
    const editionsHtml = await fetchPageHtml(baseUrl, '/editions', thin);
    thinEditionId = /href="\/editions\/([0-9a-f-]{36})"/.exec(editionsHtml)?.[1] ?? '';
  }

  // Public demo routes: the last seven days nav on /demo lists the day pages newest first.
  try {
    const demoHtml = await fetchPageHtml(baseUrl, '/demo');
    demoWhyHref = /class="why-link" href="(\?why=[0-9a-f-]{36}#why-[0-9a-f-]{36})"/.exec(demoHtml)?.[1] ?? '';
    const daysNav = /<nav class="demo-days"[\s\S]*?<\/nav>/.exec(demoHtml)?.[0] ?? demoHtml;
    const days = [...new Set([...daysNav.matchAll(/href="\/demo\/(\d{4}-\d{2}-\d{2})"/g)].map(m => m[1]!))];
    const latestDay = days[0] ?? '';
    const pastDay = days[1] ?? days[0] ?? '';
    demoPastPath = pastDay ? `/demo/${pastDay}` : '/demo';
    demoLeftOutPath = latestDay ? `/demo/${latestDay}/left-out` : '/demo';
    const manyDay = days.length > 1 ? days[days.length - 1]! : latestDay;
    demoManyPath = manyDay ? `/demo/${manyDay}` : '/demo';
  } catch { /* no public demo on this base URL */ }

  return {
    latestEditionId,
    emptyEditionId,
    legacyEditionId,
    olderEditionId,
    thinEditionId,
    whyHref,
    demoPastPath,
    demoWhyHref,
    demoLeftOutPath,
    demoManyPath,
    feedbackPath,
    runningRunProgressPath,
    doneRunProgressPath: `/runs/${demoUuid('run', `reader:${today}`)}/progress`,
    failedRunProgressPath: `/runs/${demoUuid('run', `failed:${today}`)}/progress`,
    sourceUnsubscribePath,
    socialDisconnectPath,
    deviceRevokePath,
    feedReaderRevokePath,
    setupFirstRunPath: '',
    setupInvitePath: `/setup/${DEMO_SETUP_TOKEN}`,
    signupInvitePath: `/signup?invite=${encodeURIComponent(DEMO_WAITLIST_INVITE_TOKEN)}`,
    resetPath: `/reset/${encodeURIComponent(DEMO_RESET_TOKEN)}`,
    adminAccountPath,
    consentAccountPath,
    editionUnsubscribeConfirmPath: `/unsubscribe/edition/${encodeURIComponent(createEditionMailToken(readConfig().linkSecret, demoUuid('user', 'running')))}`,
    editionUnsubscribeDonePath: `/unsubscribe/edition/${encodeURIComponent(createEditionMailToken(readConfig().linkSecret, demoUuid('user', 'reader')))}`,
  };
}

interface CapturePassOptions {
  baseUrl: string;
  outDir: string;
  targets: ScreenshotTarget[];
  routes: DynamicRoutes;
  cookies: Map<DemoAccountKey, SessionCookie>;
  widths: number[];
  scheme: ColorScheme;
  jsEnabled: boolean;
  signal: AbortSignal;
  activeBrowsers: Set<BidiFirefoxSession>;
  /** Problems found by the in-page audit and the browser's own error log, for the manifest. */
  problems: PageProblem[];
  /** Scratch database handle for per-target settings overrides (absent with --base-url). */
  systemDb?: Kysely<Database>;
}

// Light and dark passes share the settings pages, so their workspace setting overrides run one target at a time.
let settingsLockTail: Promise<void> = Promise.resolve();
async function acquireSettingsLock(): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const previous = settingsLockTail;
  settingsLockTail = previous.then(() => held);
  await previous;
  return release;
}

/** Apply workspace settings to the reader's demo workspace for one shot, returning a restore function. */
async function applyWorkspaceSettings(db: Kysely<Database> | undefined, overrides: Record<string, unknown>): Promise<() => Promise<void>> {
  if (!db) throw new Error('Settings screenshot states need the scratch database; run without --base-url.');
  const workspace = (await sql<{ workspace_id: string }>`
    select u.workspace_id from app_user u join workspace w on w.id = u.workspace_id
    where w.slug = ${DEMO_ACCOUNTS.reader.slug} limit 1`.execute(db)).rows[0]?.workspace_id;
  if (!workspace) throw new Error('Reader demo workspace not found for a settings screenshot state.');
  const keys = Object.keys(overrides);
  const saved: Array<{ key: string; value: unknown; created_at: Date; updated_at: Date }> = [];
  for (const key of keys) {
    const row = (await sql<{ key: string; value: unknown; created_at: Date; updated_at: Date }>`
      select key, value, created_at, updated_at from workspace_setting where workspace_id = ${workspace} and key = ${key}`.execute(db)).rows[0];
    if (row) saved.push(row);
  }
  for (const [key, value] of Object.entries(overrides)) {
    await sql`insert into workspace_setting(workspace_id, key, value)
      values (${workspace}, ${key}, ${JSON.stringify(value)}::jsonb)
      on conflict (workspace_id, key) do update set value = excluded.value`.execute(db);
  }
  return async () => {
    for (const key of keys) {
      const original = saved.find((row) => row.key === key);
      if (original) await sql`update workspace_setting set value = ${JSON.stringify(original.value)}::jsonb,
        created_at = ${original.created_at}, updated_at = ${original.updated_at} where workspace_id = ${workspace} and key = ${key}`.execute(db);
      else await sql`delete from workspace_setting where workspace_id = ${workspace} and key = ${key}`.execute(db);
    }
  };
}

/**
 * Two small editions for the states the demo days don't have: one with no stories at all, and one stored by the
 * older renderer (flat markup, no story wrappers). They are older than the demo days, so "latest" stays the real one.
 */
const fixedDiskFree = async () => ({ freeBytes: 96 * 1024 ** 3, totalBytes: 2 * 1024 ** 4 });
const fixedDatabaseSize = async () => 15 * 1024 ** 2;

const EDGE_EDITIONS = {
  empty: { period: '2026-12-03', words: 'Thursday 3 December 2026' },
  legacy: { period: '2026-12-02', words: 'Wednesday 2 December 2026' },
  older: { period: '2026-12-01', words: 'Tuesday 1 December 2026' },
};
async function seedEdgeEditions(systemDb: Kysely<Database>, today: string, baseUrl: string): Promise<void> {
  const reader = (await sql<{ workspace_id: string }>`select u.workspace_id from app_user u join workspace w on w.id = u.workspace_id
    where w.slug = ${DEMO_ACCOUNTS.reader.slug} limit 1`.execute(systemDb)).rows[0]!;
  const stale = (await sql<{ workspace_id: string }>`select u.workspace_id from app_user u join workspace w on w.id = u.workspace_id
    where w.slug = ${DEMO_ACCOUNTS.stale.slug} limit 1`.execute(systemDb)).rows[0]!;
  const insert = async (workspaceId: string, period: string, html: string, trace: unknown) => {
    const builtAt = `${period}T22:45:00.000Z`;
    await sql`insert into edition(workspace_id, kind, period, title, html, trace, created_at, updated_at)
      values (${workspaceId}, 'daily', ${period}, ${`Daily edition — ${period}`}, ${html}, ${JSON.stringify(trace)}, ${builtAt}::timestamptz, ${builtAt}::timestamptz)`.execute(systemDb);
  };
  await insert(reader.workspace_id, EDGE_EDITIONS.empty.period, renderEdition({ day: EDGE_EDITIONS.empty.period, leads: [], briefs: [], omittedCount: 0, models: [], style: 'editorial',
    showThemeLinks: false, storyCount: 0, minutes: 1, sections: [] }), { stories: [], sectionOrder: [], leftOutCount: 0 });
  const id = '00000000-0000-4000-8000-0000000000a1';
  await insert(reader.workspace_id, EDGE_EDITIONS.legacy.period, `<h2>Hacker News — ${EDGE_EDITIONS.legacy.period}</h2>\n<p>2 stories · about 2 minutes</p>
<h2><a rel="noopener noreferrer" href="https://harbor-ledger.example/2026/12/old">An older edition keeps its plain markup</a></h2>
<p>harbor-ledger.example · 12 points · 3 comments · <a rel="noopener noreferrer" href="https://news.ycombinator.com/item?id=1">discussion</a></p>
<p>Editions made before the redesign were stored as flat headings and paragraphs. They still read as one column.</p>
<h3 class="brief-section">In brief</h3>
<p><a rel="noopener noreferrer" href="https://harbor-ledger.example/2026/12/brief">A brief from the older renderer</a> — one line (harbor-ledger.example · 8 points)</p>`,
  { sectionOrder: ['Hacker News'], stories: [
    { itemId: id, title: 'An older edition keeps its plain markup', section: 'Hacker News', decision: 'lead', score: 0.8, reasons: ['Hacker News: percentile 1.00 × section weight 1.00', 'coverage 1 source (+0.00)'], coverage: 1 },
  ] });
  // A modern edition stored before the phone iteration: the web reader adds the opening fold, the lead
  // disclosure and the "left out of" labels at serve time. One In brief section has left-out items and
  // one does not.
  const olderLeadId = '00000000-0000-4000-8000-0000000000b1';
  const olderBriefId = '00000000-0000-4000-8000-0000000000b2';
  const olderLeftId = '00000000-0000-4000-8000-0000000000b9';
  const olderSummary = 'Harbor ferries cut winter fuel use after quay batteries came online, with riders praising quieter crossings and steadier evening departures. Engineers said the first month of service stayed within the forecast budget.';
  const olderBrief = (n: number, title: string) => `<li class="brief"><h4><a rel="noopener noreferrer" href="https://harbor-ledger.example/2026/12/older-brief-${n}" dir="auto">${title}</a></h4><p class="brief__sum" dir="auto">A short line about ${title.toLowerCase()}.</p><p class="brief__meta"><span class="brief__src"><span>harbor-ledger.example</span><span class="sep"> · </span><span class="num">${4 + n} points</span></span> <span class="brief__acts"><span class="votes"><a class="vote" rel="noopener noreferrer" href="${baseUrl}/f/olderlike${n}.sig" aria-label="Like: ${title}">Like</a></span></span></p></li>`;
  await insert(stale.workspace_id, EDGE_EDITIONS.older.period, `<!--lf:edition:2-->
<p class="edition__stats">12 stories · about 5 minutes</p>
<section class="opening" aria-labelledby="open-h"><div><h2 id="open-h" class="label">At a glance</h2><p class="opening__text" dir="auto">${olderSummary}</p></div><nav class="inside" aria-labelledby="inside-h"><h2 id="inside-h" class="kicker">In this edition</h2><ul><li><a href="#front"><span>Front page</span> <span class="num">2</span></a></li><li><a href="#in-brief"><span>In brief</span> <span class="num">7</span></a></li><li><a href="${baseUrl}/editions/${olderLeftId}/left-out"><span>What was left out</span> <span class="num">4</span></a></li></ul></nav></section>
<section id="front" aria-labelledby="front-h"><h2 id="front-h" class="section-title"><span>Front page</span> <span class="label">2 lead stories</span></h2>
<article class="story lead story--splash" id="story-${olderLeadId}" aria-labelledby="t-story-${olderLeadId}"><div class="story__head"><p class="kicker"><span>Hacker News</span></p><h3 class="story__title" id="t-story-${olderLeadId}"><a rel="noopener noreferrer" href="https://harbor-ledger.example/2026/12/older-ferry" dir="auto">Harbor ferries cut winter fuel use after quay batteries come online</a></h3><p class="byline"><span>harbor-ledger.example</span><span class="sep"> · </span><span class="num">120 points</span><span class="sep"> · </span><span class="num">14 comments</span><span class="sep"> · </span><a rel="noopener noreferrer" href="https://news.ycombinator.com/item?id=2">Hacker News discussion</a></p></div>
<div class="story__main"><p class="story__summary" dir="auto">A full winter of quay-battery charging kept the crossing reliable and cut fuel costs for the harbor fleet.</p><section class="discussion"><h4>Discussion</h4><p dir="auto">Commenters focused on the shore batteries and the winter timetable.</p><blockquote class="quote"><p dir="auto">“The quay batteries saved the evening timetable.”</p><footer>— <a rel="noopener noreferrer" href="https://news.ycombinator.com/item?id=3">harbor_rider</a></footer></blockquote><details class="more"><summary>One more quote</summary><blockquote class="quote"><p dir="auto">“Refit costs belong on the ledger too.”</p><footer>— <a rel="noopener noreferrer" href="https://news.ycombinator.com/item?id=4">yard_engineer</a></footer></blockquote></details></section></div>
<aside class="story__rail" aria-label="Reactions from people you follow"><section class="reactions"><h4>Reactions</h4><div class="network"><h5>Bluesky</h5><p dir="auto">People you follow on Bluesky praised the pier-side battery buffers.</p><blockquote class="rquote"><p dir="auto">“Quiet crossings all winter.”</p><footer>— <a rel="noopener noreferrer" href="https://pds.example.test/a/1">@rider.example.test</a></footer></blockquote><details class="more"><summary>One more quote</summary><blockquote class="rquote"><p dir="auto">“The buffer bank is the real hero.”</p><footer>— <a rel="noopener noreferrer" href="https://pds.example.test/a/2">@ferry.example.test</a></footer></blockquote></details></div><div class="network"><h5>Mastodon</h5><p dir="auto">People you follow on Mastodon welcomed the fuel savings.</p><details class="more"><summary>A quote from Mastodon</summary><blockquote class="rquote"><p dir="auto">“Good to see the numbers hold up.”</p><footer>— <a rel="noopener noreferrer" href="https://social.example.test/a/3">@yard.example.test</a></footer></blockquote></details></div></section></aside>
<footer class="story__foot"><p class="votes"><a class="vote" rel="noopener noreferrer" href="${baseUrl}/f/olderlike.sig" aria-label="Like: Harbor ferries cut winter fuel use after quay batteries come online">Like</a><span class="sep"> · </span><a class="vote vote--less" rel="noopener noreferrer" href="${baseUrl}/f/olderless.sig" aria-label="Less like this: Harbor ferries cut winter fuel use after quay batteries come online">Less like this</a></p><!--lf:why:${olderLeadId}--></footer></article>
<div class="short-leads"><article class="story story--short" id="story-${olderBriefId}" aria-labelledby="t-story-${olderBriefId}"><div class="story__head"><p class="kicker"><span>Science</span></p><h3 class="story__title" id="t-story-${olderBriefId}"><a rel="noopener noreferrer" href="https://estuary.example.test/2026/12/older-buoy" dir="auto">Estuary buoys report winter salinity through the storms</a></h3><p class="byline"><span>estuary.example.test</span></p></div><div class="story__main"><p class="story__summary" dir="auto">Twelve moored buoys stayed online through the first winter storm.</p></div><footer class="story__foot"><p class="votes"><a class="vote" rel="noopener noreferrer" href="${baseUrl}/f/olderlikeb.sig" aria-label="Like: Estuary buoys report winter salinity through the storms">Like</a><span class="sep"> · </span><a class="vote vote--less" rel="noopener noreferrer" href="${baseUrl}/f/olderlessb.sig" aria-label="Less like this: Estuary buoys report winter salinity through the storms">Less like this</a></p></footer></article></div>
</section>
<section id="in-brief" class="briefs-wrap" aria-labelledby="brief-h"><h2 id="brief-h" class="section-title"><span>In brief</span> <span class="label">One sentence each, by section</span></h2>
<section class="brief-section" id="brief-science" aria-labelledby="h-brief-science"><h3 id="h-brief-science"><span dir="auto">Science</span> <span class="label">5 stories</span></h3><ul class="briefs">${olderBrief(1, 'Winter tide gauges stay online through storms')}${olderBrief(2, 'Estuary volunteers map eelgrass after the storms')}</ul><details class="more-briefs"><summary><span>3 more stories in <span dir="auto">Science</span></span></summary><ul class="briefs">${olderBrief(3, 'Salinity sensors confirm a fresher northern reach')}${olderBrief(4, 'Kelp raft lines hold through three named gales')}${olderBrief(5, 'School weather stations join the estuary network')}</ul></details><p class="more-line"><a rel="noopener noreferrer" href="${baseUrl}/editions/${olderLeftId}/left-out">and 4 more</a></p></section>
<section class="brief-section" id="brief-cities" aria-labelledby="h-brief-cities"><h3 id="h-brief-cities"><span dir="auto">Cities</span> <span class="label">2 stories</span></h3><ul class="briefs">${olderBrief(6, 'Library extends evening hours through the winter')}${olderBrief(7, 'Bus route adds an early crossing from the quay')}</ul></section>
</section>
<section class="colophon" aria-labelledby="colo-h"><div><h2 id="colo-h">How this edition was made</h2><p>Language models wrote the summaries. Ordinary code decided what was grouped, what ranked and what is shown. Quotes are checked against the thread they came from. Like and Less like this steer tomorrow’s ranking; they don’t train a model.</p><!--lf:how--></div></section>`,
  { leftOutCount: 4, sectionOrder: ['Hacker News', 'Science', 'Cities'], stories: [
    { itemId: olderLeadId, title: 'Harbor ferries cut winter fuel use after quay batteries come online', section: 'Hacker News', decision: 'lead', score: 0.9,
      reasons: ['Hacker News: percentile 1.00 × section weight 1.00', 'coverage 1 source (+0.00)'], coverage: 1,
      features: { engagement: 1, coverage: 0, sectionPercentile: 1, social: 0, storySimilarity: 0, themeSimilarity: 0 }, weights: undefined },
  ] });
}

/**
 * The public demo workspace for /demo states: shared sources from lf demo init, with synthetic
 * editions shaped like a real demo day (one Hacker News lead plus briefs from the tech-news pack,
 * and no social, newsletter or Reddit content).
 */
async function seedPublicDemo(systemDb: Kysely<Database>, today: string): Promise<void> {
  const demo = await initDemoWorkspace(systemDb, { pack: 'tech-news', now: new Date(`${today}T06:00:00.000Z`) });
  await sql`delete from edition where workspace_id = ${demo.workspace.id}`.execute(systemDb);
  const base = 'https://demo.example.test';
  const briefsData = [
    { source: 'Ars Technica', domain: 'arstechnica.com', title: 'A practical test of sodium-ion storage at a municipal substation', oneLine: 'What a month of winter peak shaving revealed about cost and cycle life.' },
    { source: 'The Verge', domain: 'theverge.com', title: 'The right-to-repair tool library that lends torque drivers and wiring diagrams', oneLine: 'Librarians and volunteers explain how they track tools and teach appliance fixes.' },
    { source: 'The Register', domain: 'theregister.com', title: 'A small open-source project turns old laptops into offline reference kiosks', oneLine: 'Cached manuals, local maps and a one-button recovery image.' },
  ];
  for (const offset of [4, 3, 2, 1, 0]) {
    const period = addDays(today, -offset);
    const editionId = demoUuid('edition', `public-demo:${period}`);
    const leadId = demoUuid('story', `public-demo:lead:${period}`);
    const briefIds = briefsData.map((_, i) => demoUuid('story', `public-demo:brief:${i}:${period}`));
    const omittedIds = [demoUuid('story', `public-demo:not-ready:${period}`), demoUuid('story', `public-demo:didnt-fit:${period}`)];
    const lead = {
      itemId: leadId, anchor: `story-${leadId}`, section: 'Hacker News', rank: 1, isHn: true,
      title: `Ferry operators publish an open timetable and charging schedule`,
      url: 'https://harbor-ledger.example/2026/12/ferry-timetable',
      domain: 'harbor-ledger.example', points: 286, comments: 114,
      discussionUrl: 'https://news.ycombinator.com/item?id=1',
      summary: 'A regional transit board published its winter ferry schedules as open data, including charging windows for two electric vessels. The feed is small enough to read on a phone and comes with a plain-language changelog.',
      keyPoints: ['The package is a handful of CSV files and a JSON schema.', 'Two vessels have published shore-power windows.', 'Operators say the format is meant to be reused by neighbouring routes.'],
      narrative: 'Commenters liked the small, boring format and asked for the same treatment for the bus network. A harbour engineer corrected one assumption about overnight charging capacity.',
      quotes: [{ author: 'tidechart', text: 'The changelog is the part every other agency leaves out.', commentId: 'c1' }],
      likeHref: `${base}/f/lead-like-${period}`, lessHref: `${base}/f/lead-less-${period}`,
      themeLinks: [{ theme: 'Ferries', likeHref: `${base}/f/theme-more-${period}`, lessHref: `${base}/f/theme-less-${period}` }],
      archived: false,
    };
    const briefs = briefsData.map((brief, i) => ({
      itemId: briefIds[i]!, anchor: `story-${briefIds[i]}`, title: brief.title, url: `${base}/article/${briefIds[i]}`,
      domain: brief.domain, sourceTitle: brief.source, isHn: false, points: 0, oneLine: brief.oneLine,
      likeHref: `${base}/f/brief-like-${i}-${period}`, lessHref: `${base}/f/brief-less-${i}-${period}`,
    }));
    const html = renderEdition({
      day: period, leads: [lead], sections: [{ name: 'Technology', isHn: false, omittedCount: 2, briefs }], briefs: [],
      omittedCount: 2, models: [DEMO_CHAT_MODEL, DEMO_EMBEDDING_MODEL], style: 'editorial', showThemeLinks: true,
      storyCount: 1 + briefs.length, minutes: 3,
      leftOut: { count: 2, href: `${base}/editions/${editionId}/left-out`, tally: { lowered: 0, notReady: 1, grouped: 0, didntFit: 1, held: 0 } },
    });
    const storyFeature = (score: number, percentile: number) => ({
      engagement: score, sectionPercentile: percentile, coverage: 0, social: 0, storySimilarity: 0, themeSimilarity: 0,
    });
    const trace = {
      weights: { engagement: 1, storySimilarity: 1, themeSimilarity: 1 }, sectionWeights: { 'Hacker News': 1, Technology: 1 },
      coverageWeight: 0.15, socialWeight: 0.1, wordBudget: 3000, wordCount: 320, minutes: 3, leftOutCount: 2, social: null,
      grouping: { settings: {}, stats: { items: 6, atoms: 6, vectors: 0, centred: false, groups: 6, grouped: 0, ms: 1, pairs: {} }, errors: [], questions: [] },
      sectionOrder: ['Hacker News', 'Technology'],
      stories: [
        { itemId: leadId, title: lead.title, section: 'Hacker News', decision: 'lead', score: 0.82, reasons: ['ranked well'],
          features: storyFeature(0.82, 1), preferences: {}, coverage: 1, group: null, social: null },
        ...briefs.map((brief, i) => ({
          itemId: brief.itemId, title: brief.title, section: 'Technology', decision: 'brief', score: 0.55 - i * 0.05, reasons: [],
          features: storyFeature(0.55 - i * 0.05, 1 - i * 0.15), preferences: {}, coverage: 1, group: null, social: null,
        })),
        { itemId: omittedIds[0], title: 'A small-town bus network tries on-demand booking', section: 'Technology', decision: 'omitted', score: 0.35,
          reasons: [], features: storyFeature(0.35, 0.45), preferences: {}, coverage: 1, group: null,
          leftOut: { reason: 'not_ready', text: 'failed', summary: 'pending', rank: 2, score: 0.35, cut: 0.5 },
          url: `${base}/article/${omittedIds[0]}` },
        { itemId: omittedIds[1], title: 'Why a regional archive moved its catalogue to plain text', section: 'Technology', decision: 'omitted', score: 0.22,
          reasons: [], features: storyFeature(0.22, 0.2), preferences: {}, coverage: 1, group: null,
          leftOut: { reason: 'didnt_fit', rank: 3, score: 0.22, cut: 0.5 },
          url: `${base}/article/${omittedIds[1]}` },
      ],
    };
    const builtAt = `${period}T06:00:00.000Z`;
    await sql`insert into edition(workspace_id, kind, period, title, html, trace, created_at, updated_at)
      values (${demo.workspace.id}, 'daily', ${period}, ${`Daily edition — ${period}`}, ${html}, ${JSON.stringify(trace)}::jsonb,
        ${builtAt}::timestamptz, ${builtAt}::timestamptz)`.execute(systemDb);
  }
  await seedPublicDemoManyStories(systemDb, demo.workspace.id, addDays(today, -5));
  await saveDemoWorkspace(systemDb, demo.workspace.id, null);
  // The public setting is on for the capture; keep its history row out of the deterministic
  // instance-settings screenshot (it would carry the workspace's random id and a wall-clock time).
  await sql`delete from instance_setting_change where key = 'demo.workspace_id'`.execute(systemDb);
  const createdAt = `${today}T05:00:00.000Z`;
  await sql`update workspace set created_at = ${createdAt}::timestamptz, updated_at = ${createdAt}::timestamptz
    where id = ${demo.workspace.id}`.execute(systemDb);
}

/** A busy public demo day with a lead and 49 briefs across three sections (about 50 stories). */
async function seedPublicDemoManyStories(systemDb: Kysely<Database>, workspaceId: string, period: string): Promise<void> {
  const base = 'https://demo.example.test';
  const editionId = demoUuid('edition', `public-demo:many:${period}`);
  const leadId = demoUuid('story', `public-demo:many:lead:${period}`);
  const sectionsData = [
    {
      name: 'Technology', source: 'The Verge', domain: 'theverge.com',
      topics: ['a repairable laptop', 'a local-first notes app', 'a browser-native sync engine', 'a tiny static site generator',
        'a community mesh router', 'an offline-first calendar', 'a home-lab backup box', 'a plain-text task manager',
        'a low-power e-ink monitor', 'a self-hosted photo library', 'an open-source font family', 'a hardware security key',
        'a solar-powered sensor kit', 'a kid-friendly coding toy', 'a modular mechanical keyboard', 'a phone-sized e-reader',
        'an open firmware router'],
    },
    {
      name: 'Science', source: 'Ars Technica', domain: 'arstechnica.com',
      topics: ['a winter estuary survey', 'a city tree canopy study', 'a community rain gauge network', 'a moth migration count',
        'an urban heat map', 'a soil moisture project', 'a night-sky brightness census', 'a coastal erosion watch',
        'a pollinator corridor trial', 'a river temperature log', 'a seed-library archive', 'a bat roost survey',
        'a rooftop weather station', 'a tide-gauge repair', 'a glacier melt record', 'a wetland bird count'],
    },
    {
      name: 'Cities', source: 'Rail & Ferry Gazette', domain: 'rail-ferry.example',
      topics: ['an overnight bus network', 'a library tool-lending desk', 'a protected bike lane trial', 'a neighbourhood compost hub',
        'a ferry timetable redesign', 'a slow-street pilot', 'a public bench map', 'a night-market permit reform',
        'a school walking-bus route', 'a repairs café', 'a river-path lighting plan', 'a curbside parcel locker',
        'a car-share pilot', 'a market-day shuttle', 'a community orchard lease', 'a covered bicycle shelter'],
    },
  ] as const;
  const templates = [
    (topic: string) => `Inside ${topic}: what the first year taught its builders`,
    (topic: string) => `${topic[0]!.toUpperCase()}${topic.slice(1)} draws a steady crowd and a long waiting list`,
    (topic: string) => `A plain, careful take on ${topic} wins quiet fans`,
    (topic: string) => `Volunteers and staff map ${topic} one week at a time`,
  ];
  const lead = {
    itemId: leadId, anchor: `story-${leadId}`, section: 'Hacker News', rank: 1, isHn: true,
    title: 'A regional transit trial publishes live charging data for a winter ferry fleet',
    url: `${base}/many/lead`, domain: 'harbor-ledger.example', points: 312, comments: 118,
    discussionUrl: 'https://news.ycombinator.com/item?id=1',
    summary: 'Two electric ferries and a shore-power substation now publish minute-by-minute charging windows, giving dispatchers and riders the same picture of the evening timetable.',
    keyPoints: ['Charging data is refreshed every minute.', 'The format is plain JSON with a public changelog.', 'Riders can see which departures are most likely to hold their buffer.'],
    narrative: 'Commenters welcomed the boring, readable feed and compared notes on overnight charging capacity.',
    quotes: [{ author: 'tidechart', text: 'A timetable that admits its charging windows is easier to trust.', commentId: 'c1' }],
    likeHref: `${base}/f/many-lead-like`, lessHref: `${base}/f/many-lead-less`,
    themeLinks: [{ theme: 'Ferries', likeHref: `${base}/f/many-theme-more`, lessHref: `${base}/f/many-theme-less` }],
    archived: false,
  };
  const traceStories: unknown[] = [{
    itemId: leadId, title: lead.title, section: 'Hacker News', decision: 'lead', score: 0.9, reasons: ['ranked well'],
    features: { engagement: 0.9, sectionPercentile: 1, coverage: 0, social: 0, storySimilarity: 0, themeSimilarity: 0 },
    preferences: {}, coverage: 1, group: null, social: null,
  }];
  let storyIndex = 0;
  const sections = sectionsData.map(group => ({
    name: group.name, isHn: false, omittedCount: 0,
    briefs: group.topics.map((topic, i) => {
      const itemId = demoUuid('story', `public-demo:many:${group.name}:${i}:${period}`);
      const title = templates[(storyIndex + i) % templates.length]!(topic);
      const score = Math.max(0.1, 0.78 - storyIndex * 0.012);
      traceStories.push({
        itemId, title, section: group.name, decision: 'brief', score, reasons: [],
        features: { engagement: score, sectionPercentile: score, coverage: 0, social: 0, storySimilarity: 0, themeSimilarity: 0 },
        preferences: {}, coverage: 1, group: null, social: null,
      });
      storyIndex++;
      return {
        itemId, anchor: `story-${itemId}`, title, url: `${base}/many/${itemId}`, domain: group.domain,
        sourceTitle: group.source, isHn: false, points: 0, oneLine: `A short line about ${topic}.`,
        likeHref: `${base}/f/many-like-${itemId}`, lessHref: `${base}/f/many-less-${itemId}`,
      };
    }),
  }));
  const omitted = [0, 1, 2].map(i => {
    const itemId = demoUuid('story', `public-demo:many:omitted:${i}:${period}`);
    traceStories.push({
      itemId, title: `An extra story from the busy day, number ${i + 1}`, section: 'Technology', decision: 'omitted', score: 0.2 - i * 0.02,
      reasons: [], features: { engagement: 0.2, sectionPercentile: 0.2, coverage: 0, social: 0, storySimilarity: 0, themeSimilarity: 0 },
      preferences: {}, coverage: 1, group: null, leftOut: { reason: 'didnt_fit', rank: 2 + i, score: 0.2 - i * 0.02, cut: 0.3 },
      url: `${base}/many/omitted-${i}`,
    });
    return itemId;
  });
  const html = renderEdition({
    day: period, leads: [lead], sections, briefs: [], omittedCount: omitted.length,
    models: [DEMO_CHAT_MODEL, DEMO_EMBEDDING_MODEL], style: 'editorial', showThemeLinks: true,
    storyCount: 50, minutes: 12,
    leftOut: { count: omitted.length, href: `${base}/editions/${editionId}/left-out`, tally: { lowered: 0, notReady: 0, grouped: 0, didntFit: omitted.length, held: 0 } },
  });
  const trace = {
    weights: { engagement: 1, storySimilarity: 1, themeSimilarity: 1 },
    sectionWeights: { 'Hacker News': 1, Technology: 1, Science: 1, Cities: 1 },
    coverageWeight: 0.15, socialWeight: 0.1, wordBudget: 3000, wordCount: 900, minutes: 12,
    leftOutCount: omitted.length, social: null,
    grouping: { settings: {}, stats: { items: 53, atoms: 53, vectors: 0, centred: false, groups: 53, grouped: 0, ms: 1, pairs: {} }, errors: [], questions: [] },
    sectionOrder: ['Hacker News', 'Technology', 'Science', 'Cities'],
    stories: traceStories,
  };
  const builtAt = `${period}T06:00:00.000Z`;
  await sql`insert into edition(workspace_id, kind, period, title, html, trace, created_at, updated_at)
    values (${workspaceId}, 'daily', ${period}, ${`Daily edition — ${period}`}, ${html}, ${JSON.stringify(trace)}::jsonb,
      ${builtAt}::timestamptz, ${builtAt}::timestamptz)`.execute(systemDb);
}

/** Forwarding addresses for the demo: `reader` with two received messages (one a Gmail confirmation), `running` with none. */
async function seedForwarding(systemDb: Kysely<Database>, today: string): Promise<void> {
  const owner = async (slug: string) => (await sql<{ workspace_id: string; id: string }>`
    select u.workspace_id, u.id from app_user u join workspace w on w.id = u.workspace_id where w.slug = ${slug} limit 1`.execute(systemDb)).rows[0]!;
  const reader = await owner(DEMO_ACCOUNTS.reader.slug);
  const readerAddress = await createAddress(systemDb, reader.workspace_id, reader.id);
  // Deterministic local part and fixed received times for repeatable screenshots.
  await sql`update forwarding_address set local_part = ${'reader2345news234567'}, created_at = ${`${today}T07:00:00.000Z`}::timestamptz
    where id = ${readerAddress.id}`.execute(systemDb);
  const messages = [
    { key: 'demo-1', sender: 'editor@harbor-ledger.example', subject: 'Harbor Ledger weekly: ferries, tides and tariffs',
      confirmationText: null, receivedAt: `${today}T08:20:00.000Z` },
    { key: 'demo-2', sender: 'forwarding-noreply@google.com', subject: 'Gmail Forwarding Confirmation - Receive Mail from reader@demo.example',
      confirmationText: 'reader@demo.example has requested to automatically forward mail to your email address.\n\nConfirmation code: 123456789\n\nTo allow the request, enter the code in the Forwarding settings of that account.',
      receivedAt: `${today}T08:25:00.000Z` },
  ];
  for (const message of messages) {
    await recordMessage(systemDb, { addressId: readerAddress.id, workspaceId: reader.workspace_id, ...message });
    await sql`update forwarding_message set received_at = ${message.receivedAt}::timestamptz
      where address_id = ${readerAddress.id} and message_key = ${message.key}`.execute(systemDb);
  }
  const running = await owner(DEMO_ACCOUNTS.running.slug);
  const runningAddress = await createAddress(systemDb, running.workspace_id, running.id);
  await sql`update forwarding_address set local_part = ${'starts2345news234567'}, created_at = ${`${today}T07:00:00.000Z`}::timestamptz
    where id = ${runningAddress.id}`.execute(systemDb);
}

/** Seed edition-mail UI states: running is opted in, failed has a 5xx notice, reader is off, and a dedicated account is unverified. */
async function seedEditionMail(systemDb: Kysely<Database>, today: string): Promise<void> {
  const email = 'unverified@demo.example';
  const workspaceId = demoUuid('workspace', 'unverified');
  const userId = demoUuid('user', 'unverified');
  const membershipId = demoUuid('membership', 'unverified');
  const now = `${today}T04:00:00.000Z`;
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  await sql`
    insert into workspace (id, name, slug, created_at, updated_at)
    values (${workspaceId}, 'Unverified Reader', 'unverified-reader', ${now}::timestamptz, ${now}::timestamptz)
    on conflict (id) do nothing
  `.execute(systemDb);
  await sql`
    insert into app_user (id, workspace_id, handle, display_name, is_admin, created_at, updated_at)
    values (${userId}, ${workspaceId}, 'unverified', 'Unverified Reader', false, ${now}::timestamptz, ${now}::timestamptz)
    on conflict (id) do nothing
  `.execute(systemDb);
  await sql`
    insert into membership (id, workspace_id, user_id, role, created_at)
    values (${membershipId}, ${workspaceId}, ${userId}, 'owner', ${now}::timestamptz)
    on conflict (id) do nothing
  `.execute(systemDb);
  await sql`
    insert into login_identity (user_id, email, normalized_email, password_hash, password_changed_at, email_verified_at, edition_mail_enabled, created_at, updated_at)
    values (${userId}, ${email}, ${normalizeEmail(email)}, ${passwordHash}, ${now}::timestamptz, null, false, ${now}::timestamptz, ${now}::timestamptz)
    on conflict (user_id) do update set password_hash = excluded.password_hash, email_verified_at = null,
      edition_mail_enabled = false, edition_mail_error_code = null, edition_mail_error_at = null
  `.execute(systemDb);
  await sql`
    update login_identity set edition_mail_enabled = true, edition_mail_error_code = null, edition_mail_error_at = null
    where normalized_email = ${normalizeEmail(DEMO_ACCOUNTS.running.email)}
  `.execute(systemDb);
  await sql`
    update login_identity set edition_mail_enabled = false, edition_mail_error_code = 'smtp-550', edition_mail_error_at = now()
    where normalized_email = ${normalizeEmail(DEMO_ACCOUNTS.failed.email)}
  `.execute(systemDb);
  await sql`
    update login_identity set edition_mail_enabled = false, edition_mail_error_code = null, edition_mail_error_at = null
    where normalized_email = ${normalizeEmail(DEMO_ACCOUNTS.reader.email)}
  `.execute(systemDb);
}

/** Hosted-mode and usage demo rows so the management screenshots show populated and empty states. */
async function seedManagementDemo(systemDb: Kysely<Database>, today: string): Promise<void> {
  await sql`insert into instance_setting(key,value) values ('feature.quotas','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(systemDb);
  const admin = (await sql<{ user_id: string; workspace_id: string }>`
    select u.id as user_id, u.workspace_id from app_user u join workspace w on w.id = u.workspace_id where w.slug = ${DEMO_ACCOUNTS.admin.slug} limit 1`.execute(systemDb)).rows[0];
  if (!admin) return;
  const usage = (await sql<{ n: number }>`select count(*)::int as n from llm_usage`.execute(systemDb)).rows[0]!.n;
  if (usage === 0) {
    await sql`
      insert into llm_usage(workspace_id, feature, model, input_tokens, output_tokens, cost_usd, created_at)
      values
        (${admin.workspace_id}, 'article_summary', ${DEMO_CHAT_MODEL}, 1200, 350, 0.0123, ${`${today}T05:00:00.000Z`}::timestamptz),
        (${admin.workspace_id}, 'embedding', ${DEMO_EMBEDDING_MODEL}, 800, 0, 0.001, ${`${addDays(today, -1)}T05:00:00.000Z`}::timestamptz),
        (null, 'article_summary', ${DEMO_CHAT_MODEL}, 2400, 600, null, ${`${addDays(today, -19)}T05:00:00.000Z`}::timestamptz)
    `.execute(systemDb);
  }
  const changes = (await sql<{ n: number }>`select count(*)::int as n from instance_setting_change`.execute(systemDb)).rows[0]!.n;
  if (changes === 0) {
    await sql`
      insert into instance_setting_change(user_id, key, old_value, new_value, created_at)
      values
        (${admin.user_id}, 'models.chat.input_price', '1'::jsonb, '2'::jsonb, ${`${addDays(today, -2)}T05:00:00.000Z`}::timestamptz),
        (${admin.user_id}, 'models.embedding.input_price', '0.02'::jsonb, '0.01'::jsonb, ${`${addDays(today, -4)}T05:00:00.000Z`}::timestamptz)
    `.execute(systemDb);
  }
}

/** Legal settings and consent records for the demo: everyone accepted the current versions except `consentPending`, who accepted an older one so the version-change notice is real. */
async function seedConsentDemo(systemDb: Kysely<Database>, today: string): Promise<void> {
  const current = {
    terms: { version: '2027-01-15', url: 'https://demo.example/terms' },
    privacy: { version: '2027-01-15', url: 'https://demo.example/privacy' },
  };
  await sql`insert into instance_setting(key, value) values ('legal', ${JSON.stringify(current)}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(systemDb);
  const settings = await loadLegalSettings(systemDb);
  const documents = activeLegalDocuments(settings);
  const pendingEmail = normalizeEmail(DEMO_ACCOUNTS.consentPending.email);
  const accounts = (await sql<{ user_id: string; email: string }>`
    select u.id as user_id, l.normalized_email as email from app_user u join login_identity l on l.user_id = u.id
  `.execute(systemDb)).rows;
  for (const account of accounts) {
    if (account.email === pendingEmail) {
      for (const document of documents) {
        await sql`insert into consent_record(user_id, document, version, accepted_at)
          values (${account.user_id}, ${document.document}, '2026-12-01', ${`${addDays(today, -30)}T05:00:00.000Z`}::timestamptz)
          on conflict (user_id, document, version) do nothing`.execute(systemDb);
      }
    } else {
      for (const document of documents) {
        await sql`insert into consent_record(user_id, document, version, accepted_at)
          values (${account.user_id}, ${document.document}, ${document.version}, ${`${today}T05:00:00.000Z`}::timestamptz)
          on conflict (user_id, document, version) do update set accepted_at = excluded.accepted_at`.execute(systemDb);
      }
    }
  }
}

/** Management pages covered by the 200% text audit; Today, edition and first-run pages belong to their own branches. */
const MANAGEMENT_PAGES: ReadonlySet<string> = new Set([
  'settings-index', 'sources', 'social', 'newsletters', 'forwarding', 'forwarding-rotate', 'forwarding-disable',
  'source-unsubscribe', 'social-disconnect', 'settings-edition', 'settings-interests', 'settings-models',
  'settings-instance', 'admin-waitlist', 'settings-delivery', 'settings-usage', 'settings-schedule', 'devices',
  'device-revoke', 'feed-reader-revoke', 'account', 'console', 'account-delete',
]);

/** Run one Firefox BiDi instance for a single (scheme, jsEnabled) pass across all targets & widths. */
async function runCapturePass(opts: CapturePassOptions): Promise<ScreenshotRecord[]> {
  const { baseUrl, outDir, targets, routes, cookies, widths, scheme, jsEnabled, signal, activeBrowsers, problems } = opts;
  signal.throwIfAborted();

  const originUrl = new URL(baseUrl);
  const isHttps = originUrl.protocol === 'https:';
  const records: ScreenshotRecord[] = [];

  const ff = await launchBidiFirefox({
    profilePrefix: `lf-shots-${scheme}-${jsEnabled ? 'js' : 'nojs'}-`,
    prefs: {
      // 0 = dark, 1 = light in Firefox content-override.
      'layout.css.prefers-color-scheme.content-override': scheme === 'dark' ? 0 : 1,
      'javascript.enabled': jsEnabled,
      // Determinism: no motion or smooth scrolling, and no blinking caret.
      'ui.prefersReducedMotion': 1,
      'general.smoothScroll': false,
      'ui.caretBlinkTime': 0,
      // No history: :visited link colours cannot vary with earlier pages in the capture pass.
      'places.history.enabled': false,
    },
  });
  activeBrowsers.add(ff);

  try {
    signal.throwIfAborted();
    const { context } = (await ff.bidi('browsingContext.create', { type: 'tab' })) as { context: string };
    // The browser's own error log (CSP violations, script errors) and every failed or error response.
    let where = 'startup:';
    const note = (text: string): void => {
      problems.push({ page: where.split(':')[0]!, state: where.split(':')[1] ?? '', scheme, js: jsEnabled, issue: text });
    };
    await ff.bidi('session.subscribe', { events: ['log.entryAdded', 'network.responseCompleted', 'network.fetchError'] });
    ff.listeners.add((message: any) => {
      const params = message.params ?? {};
      if (message.method === 'log.entryAdded' && params.level === 'error') note(`console error: ${String(params.text).slice(0, 200)}`);
      else {
        const problem = networkEventProblem(message.method, params);
        if (problem) note(problem);
      }
    });
    // Navigate once to the loopback origin before manipulating cookies and verifying scheme.
    await ff.navigate(context, `${originUrl.origin}/login`);
    if (jsEnabled) {
      const matches = await ff.value<boolean>(context, `matchMedia('(prefers-color-scheme: ${scheme})').matches`);
      if (!matches) {
        throw new Error(`Firefox color scheme mismatch: expected ${scheme}`);
      }
    }

    let currentAccount: DemoAccountKey | null = null;
    const switchAccount = async (account: DemoAccountKey): Promise<void> => {
      if (currentAccount === account) return;
      await ff.bidi('storage.deleteCookies', {});
      if (account !== 'anon') {
        const cookie = cookies.get(account);
        if (!cookie) throw new Error(`Missing session cookie for account "${account}"`);
        await ff.bidi('storage.setCookie', {
          cookie: {
            name: cookie.name,
            value: { type: 'string', value: cookie.value },
            domain: originUrl.hostname,
            path: '/',
            httpOnly: true,
            secure: isHttps,
          },
        });
      }
      currentAccount = account;
    };

    const deliverySignatures = new Map<string, string>();
    for (const target of targets) {
      const serialized = target.page === 'settings-edition' || target.page === 'settings-interests';
      const release = serialized ? await acquireSettingsLock() : () => {};
      let restoreSettings: (() => Promise<void>) | undefined;
      try {
      if (target.settings) restoreSettings = await applyWorkspaceSettings(opts.systemDb, target.settings);
      signal.throwIfAborted();
      const targetWidths = target.widths ? [...target.widths] : widths;
      const path = target.resolvePath(routes);
      if (!path) {
        throw new Error(`Could not resolve dynamic URL for ${target.page}/${target.state} (${target.route})`);
      }
      const stateSlug = jsEnabled ? target.state : `${target.state}-nojs`;
      where = `${target.page}:${stateSlug}`;
      await switchAccount(target.account);
      if (jsEnabled && target.preparePost) {
        const cookie = cookies.get(target.account);
        if (!cookie) throw new Error(`Missing session cookie for account "${target.account}"`);
        const postPath = target.preparePost.path ? target.preparePost.path(routes) : path;
        const url = `${originUrl.origin}${postPath}`;
        const headers = { cookie: `${cookie.name}=${cookie.value}` };
        // Read the token from the page that renders the form; some POST actions have no GET page of their own.
        const csrfPage = await (await fetch(`${originUrl.origin}${path.split('#')[0]}`, { headers })).text();
        const csrf = /name="csrf"\s+value="([^"]+)"/.exec(csrfPage)?.[1];
        if (!csrf) throw new Error(`Could not find a CSRF token for ${target.page}/${target.state}`);
        let postValues: Record<string, string> = { ...target.preparePost.values };
        if (target.preparePost.mergeForm) {
          const dom = new JSDOM(csrfPage);
          try {
            const form = dom.window.document.querySelector(`form[action="${postPath.split('?')[0]}"]`) as HTMLFormElement | null;
            if (!form) throw new Error(`Could not find form[action="${postPath}"] for ${target.page}/${target.state}`);
            postValues = { ...(Object.fromEntries(new dom.window.FormData(form).entries()) as Record<string, string>), ...postValues };
          } finally { dom.window.close(); }
        }
        const posted = await fetch(url, { method: 'POST', redirect: 'manual',
          headers: { ...headers, origin: originUrl.origin, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ ...postValues, csrf }) });
        if (posted.status !== 303) throw new Error(`preparePost for ${target.page}/${target.state} returned ${posted.status}`);
      }
      await ff.setViewport(context, targetWidths[0]!, 900, 1);
      const [pathOnly, fragment] = path.split('#');
      // Always navigate to the document path (not just a fragment) so a different account or flash state reloads;
      // then set the hash so :target and the page's own hash handling still work.
      if (jsEnabled) {
        await ff.navigate(context, `${originUrl.origin}${pathOnly}`);
        if (fragment) await ff.evaluate(context, `(() => { location.hash = ${JSON.stringify(fragment)}; return true; })()`);
      } else {
        await ff.navigate(context, `${originUrl.origin}${path}`);
      }
      if (jsEnabled && target.page === 'settings-delivery') {
        const signature = await ff.value<string>(context, `(() => {
          const main = document.querySelector('#main');
          const email = document.querySelector('#edition-mail-enabled');
          const time = document.querySelector('#time');
          return (main?.innerText || '') + '|checked:' + !!email?.checked + '|disabled:' + !!email?.disabled + '|time:' + (time?.value || '');
        })()`);
        for (const [otherState, other] of deliverySignatures) {
          if (other === signature) problems.push({ page: target.page, state: stateSlug, scheme, js: true, issue: `Delivery state HTML is identical to ${otherState}` });
        }
        deliverySignatures.set(stateSlug, signature);
      }
      if (jsEnabled) {
        // Belt and braces for determinism on pages without the reduced-motion stylesheet:
        // no animation, transition or smooth scrolling, and a transparent caret.
        await ff.evaluate(context, `(() => {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync('*, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; caret-color: transparent !important; scrollbar-width: none !important; }');
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
          return true;
        })()`);
      }
      if (jsEnabled && target.prepareJs) {
        await ff.evaluate(context, target.prepareJs);
      }

      if (jsEnabled && target.expectInView) {
        await ff.setViewport(context, targetWidths[0]!, 900, 1);
        // Scripts get a moment to open and scroll; the page without scripts is already where it will be.
        await new Promise(resolve => setTimeout(resolve, 300));
        const inView = await ff.value<boolean | string>(context, `(() => { const el = document.querySelector(${JSON.stringify(target.expectInView)});
          if (!el) return 'missing'; const r = el.getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.top < window.innerHeight; })()`);
        if (inView !== true) problems.push({ page: target.page, state: stateSlug, scheme, js: jsEnabled,
          issue: inView === 'missing' ? `${target.expectInView} is not on the page` : `${target.expectInView} is not on the first screen after following the link` });
      }

      if (shouldAudit(target, jsEnabled)) {
        for (const width of AUDIT_WIDTHS) {
          await ff.setViewport(context, width, 900, 1);
          const audit = await ff.value<PageAudit>(context, auditExpression(width === TARGET_CHECK_WIDTH));
          for (const issue of auditIssues(audit)) problems.push({ page: target.page, state: stateSlug, scheme, js: true, issue });
        }
        // 200% text applies to management pages; the preview-result state contains edition markup owned by #13.
        const zoomPage = MANAGEMENT_PAGES.has(target.page) && !(target.page === 'settings-edition' && target.state === 'preview-result');
        if (zoomPage) {
          await ff.setViewport(context, TARGET_CHECK_WIDTH, 900, 1);
          const zoom = await ff.value<ZoomAudit>(context, zoomAuditExpression());
          for (const issue of zoomAuditIssues(zoom)) problems.push({ page: target.page, state: stateSlug, scheme, js: true, issue });
        }
      }

      for (const width of targetWidths) {
        signal.throwIfAborted();
        const shotStart = performance.now();
        await ff.setViewport(context, width, 900, 1);
        let overflow: boolean | null = null;
        if (jsEnabled) {
          overflow = await ff.value<boolean>(context, 'document.documentElement.scrollWidth > window.innerWidth');
        }
        const png = await ff.screenshot(context, { origin: 'document' });
        const file = screenshotFilename(target.page, stateSlug, width, scheme);
        await writeFile(join(outDir, file), png);
        records.push({
          page: target.page,
          state: stateSlug,
          label: jsEnabled ? target.label : `${target.label} (JavaScript off)`,
          route: target.route,
          path,
          account: target.account,
          width,
          scheme,
          js: jsEnabled,
          file,
          bytes: png.byteLength,
          overflow,
          durationMs: Math.round(performance.now() - shotStart),
        });
      }
      } finally {
        if (restoreSettings) await restoreSettings();
        release();
      }
    }
    return records;
  } finally {
    activeBrowsers.delete(ff);
    await ff.close();
  }
}

/** Run parallel capture passes; if one fails, abort siblings and await every browser cleanup before rethrowing. */
async function runParallelPasses(
  abort: AbortController,
  passes: Array<() => Promise<ScreenshotRecord[]>>,
): Promise<ScreenshotRecord[]> {
  const settled = await Promise.allSettled(
    passes.map((run) =>
      run().catch((err) => {
        abort.abort(err);
        throw err;
      }),
    ),
  );
  const firstFailure = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (firstFailure) throw firstFailure.reason;
  return settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
}

/** The same problem shows up in light and dark; keep one line per page, state and issue. */
function dedupeProblems(problems: PageProblem[]): PageProblem[] {
  const seen = new Map<string, PageProblem>();
  for (const p of problems) {
    const key = `${p.page}|${p.state}|${p.js}|${p.issue}`;
    const existing = seen.get(key);
    if (existing) { if (!existing.scheme.includes(p.scheme)) existing.scheme += `,${p.scheme}`; } else seen.set(key, { ...p });
  }
  return [...seen.values()];
}

async function main(): Promise<void> {
  // Keep browser Intl/timezone deterministic across developer machines (e.g. /setup data-local-timezone).
  process.env.TZ = 'UTC';
  applyLegacyEnv();
  const { flags } = parseArgs(process.argv.slice(2));
  if (flags.has('help') || flags.has('h')) {
    console.log(USAGE);
    return;
  }

  const startedAt = new Date();
  const t0 = performance.now();

  const knownPages = [...new Set(SCREENSHOT_TARGETS.map((t) => t.page))];
  const onlyPages = parseList(all(flags, 'only'));
  for (const p of onlyPages) {
    if (!knownPages.includes(p)) {
      throw new Error(`Unknown page "${p}" in --only. Valid pages: ${knownPages.join(', ')}`);
    }
  }
  const explicitBaseUrl = one(flags, 'base-url');
  let selectedTargets = onlyPages.length
    ? SCREENSHOT_TARGETS.filter((t) => onlyPages.includes(t.page))
    : [...SCREENSHOT_TARGETS];
  if (explicitBaseUrl) {
    const skipped = selectedTargets.filter((t) => t.settings);
    if (skipped.length) {
      selectedTargets = selectedTargets.filter((t) => !t.settings);
      console.log(`Note: skipping ${skipped.length} settings override state(s) without a scratch database (--base-url): ${skipped.map((t) => `${t.page}/${t.state}`).join(', ')}`);
    }
  }

  const widthRaw = parseList(all(flags, 'widths'));
  const widths = widthRaw.length ? widthRaw.map(Number) : [...DEFAULT_WIDTHS];
  if (!widths.length || widths.some((w) => !Number.isInteger(w) || w < 200 || w > 4000)) {
    throw new Error('Invalid --widths: pass comma-separated pixel integers between 200 and 4000.');
  }

  const schemeRaw = parseList(all(flags, 'schemes'));
  const schemes = (schemeRaw.length ? schemeRaw : [...DEFAULT_SCHEMES]) as ColorScheme[];
  if (!schemes.length || schemes.some((s) => s !== 'light' && s !== 'dark')) {
    throw new Error('Invalid --schemes: pass light, dark, or light,dark.');
  }

  const includeJsOff = !flags.has('no-js-off');
  const preSeedTargets = selectedTargets.filter((t) => t.preSeed);
  const mainTargets = selectedTargets.filter((t) => !t.preSeed);
  const jsOffTargets = includeJsOff ? mainTargets.filter((t) => t.jsOff) : [];
  const today = one(flags, 'today') ?? DEMO_DEFAULT_TODAY;
  // Pin the demo server's clock to 06:00 UTC the morning after `--today` so `--today`
  // is yesterdayInZone('UTC', now) — making `reader`/`partial` current and `stale` stale.
  const demoNow = () => new Date(`${addDays(today, 1)}T06:00:00.000Z`);

  const runName =
    one(flags, 'run') ??
    startedAt.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
  const outDir = resolve('var', 'screenshots', runName);
  await mkdir(outDir, { recursive: true });

  let baseUrl = explicitBaseUrl ?? '';
  let testDb: TestDb | undefined;
  let sessionDb: Kysely<Database> | undefined;
  let ownedPools: Array<{ end: () => Promise<void> }> = [];
  let server: ReturnType<typeof serve> | undefined;
  const activeBrowsers = new Set<BidiFirefoxSession>();
  const abort = new AbortController();

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await Promise.allSettled([...activeBrowsers].map((b) => b.close()));
    activeBrowsers.clear();
    if (server) {
      if ('closeAllConnections' in server) server.closeAllConnections();
      await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
      server = undefined;
    }
    for (const pool of ownedPools) {
      await pool.end().catch(() => {});
    }
    ownedPools = [];
    if (testDb) {
      const dbToDrop = testDb;
      testDb = undefined;
      await teardownTestDb(dbToDrop).catch((err) => console.error('Failed to drop scratch DB:', err));
    }
  };

  let interruptedSignal: NodeJS.Signals | null = null;
  const onSignal = (sig: NodeJS.Signals): void => {
    interruptedSignal = sig;
    abort.abort(new Error(`Interrupted by ${sig}`));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const problems: PageProblem[] = [];
  let preSeedResults: ScreenshotRecord[] = [];

  try {
    if (!explicitBaseUrl) {
      assertNotGfDatabase(process.env.LF_DB_NAME);
      if (!secretsAvailable()) {
        process.env.LF_SECRETS_KEY = generateSecretsKey();
      }

      let dbConfig = readConfig().db;
      let appDb;
      let systemDb;
      let ownerPool;
      let port: number;

      if (process.env.LF_DB_NAME) {
        // Reuse the caller's named demo database without dropping it afterwards.
        const appPool = createPool(dbConfig, dbConfig.app);
        const systemPool = createPool(dbConfig, dbConfig.system);
        ownerPool = createPool(dbConfig, dbConfig.owner);
        ownedPools = [appPool, systemPool, ownerPool];
        appDb = createKysely(appPool);
        systemDb = createKysely(systemPool);
        const check = await assertDemoDatabaseSafe(systemDb, dbConfig.database);
        const preferredPort = check.marker?.publicBaseUrl
          ? Number(new URL(check.marker.publicBaseUrl).port) || undefined
          : undefined;
        port = await pickLoopbackPort(preferredPort);
        baseUrl = `http://127.0.0.1:${port}`;
        if (!check.alreadyMarked) {
          await seedDemoDatabase(systemDb, {
            today,
            databaseName: dbConfig.database,
            publicBaseUrl: baseUrl,
            linkSecret: readConfig().linkSecret,
            ownerPool,
          });
        }
      } else {
        // Isolated throwaway scratch database: capture pre-seed targets (such as `/setup`),
        // then seed cleanly and drop on exit.
        port = await pickLoopbackPort();
        baseUrl = `http://127.0.0.1:${port}`;
        testDb = await setupTestDb();
        dbConfig = testDb.config;
        appDb = testDb.appDb;
        systemDb = testDb.systemDb;
        const cfg = readConfig();

        if (preSeedTargets.length) {
          const setupToken = await issueFirstRunToken(systemDb);
          if (!setupToken) throw new Error('Expected first-run setup token on empty scratch DB.');
          const preConfig = { ...cfg, db: dbConfig, port, publicBaseUrl: baseUrl };
          const preApp = createApp({ config: preConfig, appDb, systemDb }, {}, { jobsEnabled: true, now: demoNow, diskFree: fixedDiskFree, databaseSize: fixedDatabaseSize });
          await new Promise<void>((resolveListen) => {
            server = serve({ fetch: preApp.fetch, hostname: '127.0.0.1', port }, () => resolveListen());
          });
          const preRoutes: DynamicRoutes = {
            latestEditionId: '',
            emptyEditionId: '',
            legacyEditionId: '',
            olderEditionId: '',
            thinEditionId: '',
            whyHref: '',
            demoPastPath: '',
            demoWhyHref: '',
            demoLeftOutPath: '',
            demoManyPath: '',
            feedbackPath: '',
            runningRunProgressPath: '',
            doneRunProgressPath: '',
            failedRunProgressPath: '',
            sourceUnsubscribePath: '',
            socialDisconnectPath: '',
            deviceRevokePath: '',
            feedReaderRevokePath: '',
            setupFirstRunPath: `/setup?token=${encodeURIComponent(setupToken)}`,
            setupInvitePath: '',
            signupInvitePath: '',
            resetPath: '',
            adminAccountPath: '',
            consentAccountPath: '',
            editionUnsubscribeConfirmPath: '',
            editionUnsubscribeDonePath: '',
          };
          preSeedResults = await runParallelPasses(
            abort,
            schemes.map((scheme) => () =>
              runCapturePass({
                baseUrl,
                outDir,
                targets: preSeedTargets,
                routes: preRoutes,
                cookies: new Map(),
                widths,
                scheme,
                jsEnabled: true,
                signal: abort.signal,
                activeBrowsers,
                problems,
              }),
            ),
          );
          if ('closeAllConnections' in server!) server!.closeAllConnections();
          await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
          server = undefined;
          await sql`delete from instance_setting where key = ${SETUP_KEY}`.execute(systemDb);
        }

        await seedDemoDatabase(systemDb, {
          today,
          databaseName: testDb.name,
          publicBaseUrl: baseUrl,
          linkSecret: cfg.linkSecret,
        });
      }

      // Forwarding is only on when the instance has an inbound domain and token; the demo gets made-up ones.
      process.env.LF_INBOUND_DOMAIN ??= 'in.demo.example';
      process.env.LF_INBOUND_TOKEN ??= generateSecretsKey().slice(0, 48);
      // Billing screenshots use obviously fake Stripe values and a loopback API base; nothing calls Stripe on GET.
      process.env.LF_BILLING ??= 'on';
      process.env.LF_STRIPE_SECRET_KEY ??= 'fake-stripe-secret-not-a-real-key';
      process.env.LF_STRIPE_WEBHOOK_SECRET ??= 'fake-stripe-webhook-secret-not-a-real-value';
      process.env.LF_STRIPE_PRICE_MONTHLY ??= 'price_fake_monthly_not_a_real_price';
      process.env.LF_STRIPE_PRICE_YEARLY ??= 'price_fake_yearly_not_a_real_price';
      process.env.LF_STRIPE_API_BASE ??= 'http://127.0.0.1:47819';
      // Give every workspace without a billing row its deterministic fallback at the fixed demo date
      // before the capture passes start, so no page races the lazy fallback.
      await ensureBillingStarted(systemDb, demoNow());
      await seedPublicDemo(systemDb, today);
      await seedForwarding(systemDb, today);
      await seedEditionMail(systemDb, today);
      await seedEdgeEditions(systemDb, today, baseUrl);
      await seedManagementDemo(systemDb, today);
      await seedConsentDemo(systemDb, today);
      // Give the consent-pending workspace a fixed grace row up front so the console account page
      // does not race its lazy billing fallback between the light and dark passes.
      const consentWorkspace = (await sql<{ workspace_id: string }>`
        select u.workspace_id from app_user u join workspace w on w.id = u.workspace_id
        where w.slug = ${DEMO_ACCOUNTS.consentPending.slug} limit 1`.execute(systemDb)).rows[0]!;
      await sql`insert into workspace_billing(workspace_id, lapse_started_at, grace_ends_at, updated_at)
        values (${consentWorkspace.workspace_id}, ${`${today}T05:00:00.000Z`}::timestamptz,
          ${`${addDays(today, 14)}T05:00:00.000Z`}::timestamptz, ${`${today}T22:00:00.000Z`}::timestamptz)
        on conflict (workspace_id) do nothing`.execute(systemDb);
      // Model errors while seeding are only operational noise: replace them with one fixed row so
      // the console overview is deterministic across runs and minute boundaries.
      const fixedErrorAt = `${today}T22:00:00.000Z`;
      await sql`delete from error_event`.execute(systemDb);
      await sql`insert into error_event(created_at, last_seen_at, place, code, stack_hash, stack, count)
        values (${fixedErrorAt}::timestamptz, ${fixedErrorAt}::timestamptz, 'model:chat', 'model-error',
          ${'0'.repeat(64)}, '', 5)`.execute(systemDb);

      sessionDb = systemDb;
      const config = { ...readConfig(), db: dbConfig, port, publicBaseUrl: baseUrl };
      const app = createApp({ config, appDb, systemDb }, {}, { jobsEnabled: true, now: demoNow, diskFree: fixedDiskFree, databaseSize: fixedDatabaseSize });
      await new Promise<void>((resolveListen) => {
        server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, () => resolveListen());
      });
    }

    // Sign in once per needed demo account over HTTP.
    const neededAccounts = new Set<DemoAccountKey>([
      ...mainTargets.map((t) => t.account),
      ...jsOffTargets.map((t) => t.account),
    ]);
    if (mainTargets.some((t) => t.route === '/f/:token')) neededAccounts.add('reader');

    const emailByKey: Record<Exclude<DemoAccountKey, 'anon'>, string> = {
      reader: DEMO_ACCOUNTS.reader.email,
      fresh: DEMO_ACCOUNTS.fresh.email,
      sourced: DEMO_ACCOUNTS.sourced.email,
      unverified: DEMO_ACCOUNTS.unverified.email,
      partial: DEMO_ACCOUNTS.partial.email,
      stale: DEMO_ACCOUNTS.stale.email,
      running: DEMO_ACCOUNTS.running.email,
      failed: DEMO_ACCOUNTS.failed.email,
      stopped: DEMO_ACCOUNTS.stopped.email,
      hostedTimezone: DEMO_ACCOUNTS.hostedTimezone.email,
      hostedExtras: DEMO_ACCOUNTS.hostedExtras.email,
      hostedReady: DEMO_ACCOUNTS.hostedReady.email,
      hostedBuilding: DEMO_ACCOUNTS.hostedBuilding.email,
      hostedEmpty: DEMO_ACCOUNTS.hostedEmpty.email,
      hostedBlocked: DEMO_ACCOUNTS.hostedBlocked.email,
      thin: DEMO_ACCOUNTS.thin.email,
      consentPending: DEMO_ACCOUNTS.consentPending.email,
      admin: DEMO_ACCOUNTS.admin.email,
    };
    const loginAccounts = async (accounts: Iterable<DemoAccountKey>): Promise<Map<DemoAccountKey, SessionCookie>> => {
      const map = new Map<DemoAccountKey, SessionCookie>();
      const auth = sessionDb ? createLoginAuth(sessionDb) : null;
      for (const acc of accounts) {
        if (acc === 'anon') continue;
        if (auth) {
          const outcome = await auth.loginAttempt(emailByKey[acc], DEMO_PASSWORD);
          if (!outcome.ok) throw new Error(`Login failed for ${emailByKey[acc]}: ${outcome.reason}`);
          map.set(acc, { name: 'lf_session', value: outcome.session.token });
        } else {
          map.set(acc, await loginHttp(baseUrl, emailByKey[acc]));
        }
      }
      return map;
    };
    // Each capture pass gets its own sessions so a form POST for a flash state never crosses schemes.
    const cookies = await loginAccounts(neededAccounts);
    const routes = await discoverDynamicRoutes(baseUrl, cookies, today);
    const passCookies = async (targets: ScreenshotTarget[]): Promise<Map<DemoAccountKey, SessionCookie>> => {
      const map = new Map(cookies);
      // Only accounts used by a form POST need a separate session so flashes stay isolated per scheme.
      for (const acc of new Set(targets.filter((t) => t.preparePost).map((t) => t.account))) {
        if (acc !== 'anon') map.set(acc, await loginHttp(baseUrl, emailByKey[acc]));
      }
      return map;
    };

    // Create every pass's sessions before capturing, then pin their sign-in dates so the console's
    // "Last sign-in" column is the same on every run of the demo.
    const jsOnPasses = await Promise.all(schemes.map(async (scheme) => ({ scheme, passSession: await passCookies(mainTargets) })));
    const jsOffPasses = await Promise.all(schemes.map(async (scheme) => ({ scheme, passSession: await passCookies(jsOffTargets) })));
    if (sessionDb) {
      await sql`update user_session set created_at = ${`${today}T23:00:00.000Z`}::timestamptz`.execute(sessionDb);
    }

    // Run light and dark JS-on passes concurrently with coordinated abort & cleanup.
    const jsOnResults = mainTargets.length
      ? await runParallelPasses(
          abort,
          jsOnPasses.map(({ scheme, passSession }) => () =>
            runCapturePass({
              baseUrl,
              outDir,
              targets: mainTargets,
              routes,
              cookies: passSession,
              widths,
              scheme,
              jsEnabled: true,
              signal: abort.signal,
              activeBrowsers,
              problems,
              systemDb: sessionDb,
            }),
          ),
        )
      : [];

    // Run JS-off pass concurrently across schemes for the declared JS-off targets.
    const jsOffResults = jsOffTargets.length
      ? await runParallelPasses(
          abort,
          jsOffPasses.map(({ scheme, passSession }) => () =>
            runCapturePass({
              baseUrl,
              outDir,
              targets: jsOffTargets,
              routes,
              cookies: passSession,
              widths,
              scheme,
              jsEnabled: false,
              signal: abort.signal,
              activeBrowsers,
              problems,
              systemDb: sessionDb,
            }),
          ),
        )
      : [];

    // Sort shots cleanly in declared target order -> width -> scheme.
    const targetOrder = new Map(selectedTargets.map((t, i) => [`${t.page}:${t.state}`, i]));
    const shots = [...preSeedResults, ...jsOnResults, ...jsOffResults].sort((a, b) => {
      const baseA = a.state.replace(/-nojs$/, '');
      const baseB = b.state.replace(/-nojs$/, '');
      const orderDiff = (targetOrder.get(`${a.page}:${baseA}`) ?? 999) - (targetOrder.get(`${b.page}:${baseB}`) ?? 999);
      if (orderDiff !== 0) return orderDiff;
      if (a.js !== b.js) return a.js ? -1 : 1;
      if (a.width !== b.width) return a.width - b.width;
      return a.scheme === b.scheme ? 0 : a.scheme === 'light' ? -1 : 1;
    });

    const finishedAt = new Date();
    const allProblems = dedupeProblems(problems);
    const { blocking: blockingProblems, allowlisted: allowlistedProblems } = filterAllowlisted(allProblems, loadAllowlist());
    const manifestWidths = [...new Set([
      ...widths,
      ...selectedTargets.flatMap(t => t.widths ?? []),
    ])].sort((a, b) => a - b);
    const manifest: ScreenshotManifest = {
      run: runName,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: Math.round(performance.now() - t0),
      baseUrl,
      widths: manifestWidths,
      schemes,
      firefoxBin: process.env.FIREFOX_BIN || '/usr/bin/firefox',
      shots,
      problems: blockingProblems,
      allowlistedProblems,
    };

    await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await writeFile(join(outDir, 'index.html'), renderContactSheet(manifest));

    const overflows = shots.filter((s) => s.overflow === true);
    for (const p of manifest.problems) console.error(`PROBLEM ${p.page}/${p.state} ${p.scheme}${p.js ? '' : ' (JS off)'}: ${p.issue}`);
    for (const p of manifest.allowlistedProblems ?? []) console.error(`ALLOWLISTED ${p.page}/${p.state} ${p.scheme}${p.js ? '' : ' (JS off)'}: ${p.issue}`);
    if (manifest.problems.length) process.exitCode = 1;
    console.log(
      JSON.stringify(
        {
          outDir,
          contactSheet: join(outDir, 'index.html'),
          manifest: join(outDir, 'manifest.json'),
          shots: shots.length,
          overflows: overflows.map((s) => s.file),
          problems: manifest.problems.length,
          durationMs: manifest.durationMs,
        },
        null,
        2,
      ),
    );
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
    if (interruptedSignal) {
      process.exitCode = interruptedSignal === 'SIGINT' ? 130 : 143;
    }
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = process.exitCode || 1;
  });
}
