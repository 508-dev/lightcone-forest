import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Kysely } from 'kysely';
import type { Database } from '../src/db/types.ts';
import { readConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import {
  AUDIT_EXCEPTIONS,
  checkRouteCoverage,
  EXCLUDED_ROUTES,
  extractGetCapableRoutes,
  SCREENSHOT_TARGETS,
  screenshotFilename,
  shouldAudit,
} from '../src/screenshots/plan.ts';
import { renderContactSheet, type ScreenshotManifest } from '../src/screenshots/contact-sheet.ts';
import { extractFeedbackPath } from '../scripts/screenshots.ts';

describe('screenshot harness route coverage (#9)', () => {
  it('covers every UI GET-capable route (GET, ALL, on, sub-apps) or explicitly excludes it with a reason', () => {
    const config = readConfig();
    const dummyDb = {} as Kysely<Database>;
    const app = createApp({ config, appDb: dummyDb, systemDb: dummyDb });

    const getRoutes = extractGetCapableRoutes(app.routes);
    assert.ok(getRoutes.length > 0, 'expected GET-capable routes on the core app');

    const report = checkRouteCoverage(getRoutes);
    assert.deepEqual(report.missing, [], `Uncovered GET-capable routes: ${report.missing.join(', ')}`);
    assert.deepEqual(report.unknownTargets, [], `Screenshot targets for non-existent routes: ${report.unknownTargets.join(', ')}`);
    assert.deepEqual(report.unknownExcluded, [], `Excluded routes that do not exist: ${report.unknownExcluded.join(', ')}`);
    assert.deepEqual(report.overlapping, [], `Routes both captured and excluded: ${report.overlapping.join(', ')}`);

    for (const [route, reason] of Object.entries(EXCLUDED_ROUTES)) {
      assert.ok(reason.trim().length >= 10, `Excluded route ${route} needs a clear reason`);
    }
  });

  it('catches routes registered via app.all, app.on, and mounted sub-apps', () => {
    const root = new Hono();
    root.use('*', async (_c, next) => next());
    root.all('/via-all', (c) => c.text('ok'));
    root.on(['GET', 'POST'], '/via-on', (c) => c.text('ok'));
    const sub = new Hono();
    sub.get('/nested', (c) => c.text('ok'));
    root.route('/sub', sub);

    const routes = extractGetCapableRoutes(root.routes);
    assert.deepEqual(routes, ['/sub/nested', '/via-all', '/via-on']);
  });

  it('has unique (page, state) slugs, valid filenames, and JS-off coverage for edition, Today, and feedback', () => {
    const seen = new Set<string>();
    for (const target of SCREENSHOT_TARGETS) {
      const key = `${target.page}--${target.state}`;
      assert.ok(!seen.has(key), `Duplicate screenshot target: ${key}`);
      seen.add(key);
      assert.match(screenshotFilename(target.page, target.state, 360, 'light'), /^[a-z0-9-]+--[a-z0-9-]+--360--light\.png$/);
    }

    const jsOffPages = new Set(SCREENSHOT_TARGETS.filter((t) => t.jsOff).map((t) => t.page));
    assert.ok(jsOffPages.has('edition'), 'JS-off pass must cover edition');
    assert.ok(jsOffPages.has('today'), 'JS-off pass must cover today');
    assert.ok(jsOffPages.has('feedback'), 'JS-off pass must cover feedback confirmation');
  });

  it('audits every JavaScript-on state except edition/plain, which has a listed reason', () => {
    const skipped = SCREENSHOT_TARGETS.filter((target) => !shouldAudit(target, true)).map((target) => `${target.page}/${target.state}`);
    assert.deepEqual(skipped, ['edition/plain']);
    assert.deepEqual(Object.keys(AUDIT_EXCEPTIONS), ['edition/plain']);
    assert.ok(AUDIT_EXCEPTIONS['edition/plain']!.trim().length >= 20);
    for (const target of SCREENSHOT_TARGETS) {
      const key = `${target.page}/${target.state}`;
      assert.equal(shouldAudit(target, true), key !== 'edition/plain', key);
      assert.equal(shouldAudit(target, false), false, `${key}: JS-off passes are not audited`);
    }
  });

  it('covers Settings at 768 px, an admin menu closed on phones, and one no-JS Settings state at 1280 px', () => {
    const settings = SCREENSHOT_TARGETS.filter(t => t.page.startsWith('settings-'));
    for (const target of settings) {
      if (target.state === 'menu-open' || target.state === 'tabs' || target.jsOff) continue;
      assert.ok(target.widths?.includes(768), `${target.page}/${target.state} covers 768 px`);
    }
    const admin = SCREENSHOT_TARGETS.find(t => t.page === 'settings-edition' && t.state === 'admin');
    assert.ok(admin, 'admin Settings state');
    assert.equal(admin.account, 'admin');
    assert.equal(admin.prepareJs, undefined, 'the admin state starts with the phone menu closed');
    assert.ok(admin.widths?.includes(360));
    const menuOpen = SCREENSHOT_TARGETS.find(t => t.page === 'settings-edition' && t.state === 'menu-open');
    assert.deepEqual(menuOpen?.widths, [360], 'the open admin menu is captured at phone width');
    const noJs = settings.filter(t => t.jsOff);
    assert.deepEqual(noJs.map(t => [t.page, t.state, t.account, t.widths]), [
      ['settings-edition', 'tabs', 'admin', [1280]],
      ['settings-edition', 'reader', 'reader', [360, 1280]],
      ['settings-interests', 'reader', 'reader', [360, 1280]],
    ]);
  });

  it('renders an escaped, grouped contact sheet with jump links', () => {
    const manifest: ScreenshotManifest = {
      run: '2026-12-20T18-00-00Z',
      startedAt: '2026-12-20T18:00:00.000Z',
      finishedAt: '2026-12-20T18:00:15.000Z',
      durationMs: 15000,
      baseUrl: 'http://127.0.0.1:47811',
      widths: [360, 768, 1280],
      schemes: ['light', 'dark'],
      firefoxBin: '/usr/bin/firefox',
      problems: [{ page: 'today', state: 'done', scheme: 'light', js: true, issue: '360px overflow: <b>' }],
      shots: [
        {
          page: 'edition',
          state: 'default',
          label: 'Daily edition <script>bad</script>',
          route: '/editions/:id',
          path: '/editions/123',
          account: 'reader',
          width: 360,
          scheme: 'light',
          js: true,
          file: 'edition--default--360--light.png',
          bytes: 42000,
          overflow: false,
          durationMs: 110,
        },
        {
          page: 'today',
          state: 'done-nojs',
          label: 'Today (JavaScript off)',
          route: '/today',
          path: '/today',
          account: 'reader',
          width: 1280,
          scheme: 'dark',
          js: false,
          file: 'today--done-nojs--1280--dark.png',
          bytes: 61000,
          overflow: null,
          durationMs: 95,
        },
      ],
    };
    const html = renderContactSheet(manifest);
    assert.ok(html.includes('href="#page-edition"'));
    assert.ok(html.includes('href="#page-today"'));
    assert.ok(html.includes('edition--default--360--light.png'));
    assert.ok(html.includes('today--done-nojs--1280--dark.png'));
    assert.ok(html.includes('JS off'));
    assert.ok(!html.includes('<script>bad</script>'), 'contact sheet must escape labels');
    assert.ok(html.includes('overflow: &lt;b&gt;') && !html.includes('<b>'), 'problems are listed and escaped');
  });

  it('extracts feedback paths from relative or any loopback-port href, ignoring foreign origins', () => {
    assert.equal(extractFeedbackPath('<a href="/f/abc_1.def-2">Like</a>'), '/f/abc_1.def-2');
    assert.equal(
      extractFeedbackPath('<a href="http://127.0.0.1:47811/f/abc_1.def-2">Like</a>'),
      '/f/abc_1.def-2',
    );
    assert.equal(
      extractFeedbackPath('<a href="http://localhost:47819/f/abc_1.def-2">Like</a>'),
      '/f/abc_1.def-2',
    );
    assert.equal(
      extractFeedbackPath('<a href="http://[::1]:47812/f/abc_1.def-2">Like</a>'),
      '/f/abc_1.def-2',
    );
    assert.equal(extractFeedbackPath('<a href="https://other.example/f/abc_1.def-2">Like</a>'), '');
  });
});
