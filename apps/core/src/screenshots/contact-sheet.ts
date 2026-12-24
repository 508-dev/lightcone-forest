import { escapeHtml } from '../edition/render.ts';
import type { ColorScheme } from './plan.ts';

export interface ScreenshotRecord {
  page: string;
  state: string;
  label: string;
  route: string;
  path: string;
  account: string;
  width: number;
  scheme: ColorScheme;
  js: boolean;
  file: string;
  bytes: number;
  overflow: boolean | null;
  durationMs: number;
}

export interface ScreenshotManifest {
  run: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  baseUrl: string;
  widths: number[];
  schemes: ColorScheme[];
  firefoxBin: string;
  shots: ScreenshotRecord[];
  /** What the in-page audit and the browser's error log found; empty when every page passes. */
  problems: Array<{ page: string; state: string; scheme: string; js: boolean; issue: string }>;
  /** Known exceptions listed in the accessibility allowlist. */
  allowlistedProblems?: Array<{ page: string; state: string; scheme: string; js: boolean; issue: string; check?: string }>;
}

/**
 * Self-contained contact sheet (`index.html`) grouped by page and state, with a
 * sticky jump bar, light/dark preview cards, width/scheme labels, and overflow badges.
 */
export function renderContactSheet(manifest: ScreenshotManifest): string {
  const byPage = new Map<string, ScreenshotRecord[]>();
  for (const shot of manifest.shots) {
    const list = byPage.get(shot.page) ?? [];
    list.push(shot);
    byPage.set(shot.page, list);
  }

  const pages = [...byPage.keys()];
  const overflowCount = manifest.shots.filter((s) => s.overflow === true).length;
  const seconds = (manifest.durationMs / 1000).toFixed(1);

  const navLinks = pages
    .map((p) => `<a href="#page-${escapeHtml(p)}">${escapeHtml(p)}</a>`)
    .join('');

  const sections = pages
    .map((pageName) => {
      const pageShots = byPage.get(pageName)!;
      const byState = new Map<string, ScreenshotRecord[]>();
      for (const s of pageShots) {
        const list = byState.get(s.state) ?? [];
        list.push(s);
        byState.set(s.state, list);
      }
      const stateBlocks = [...byState.entries()]
        .map(([stateName, shots]) => {
          const sample = shots[0]!;
          const cards = shots
            .map((shot) => {
              const kb = Math.max(1, Math.round(shot.bytes / 1024));
              const badge = shot.overflow === true ? ' <span class="badge warn">overflow</span>' : '';
              const jsTag = shot.js ? '' : ' · JS off';
              return `<figure class="shot scheme-${escapeHtml(shot.scheme)}">
  <figcaption>
    <strong>${shot.width}px · ${escapeHtml(shot.scheme)}${jsTag}</strong>${badge}
    <span class="meta">${kb} KB · <a href="${escapeHtml(shot.file)}">full PNG</a></span>
  </figcaption>
  <a class="frame" href="${escapeHtml(shot.file)}"><img loading="lazy" src="${escapeHtml(shot.file)}" alt="${escapeHtml(`${shot.page} ${shot.state} ${shot.width}px ${shot.scheme}`)}"></a>
</figure>`;
            })
            .join('\n');
          return `<div class="state-block">
  <h3>${escapeHtml(sample.label)} <code>${escapeHtml(stateName)}</code> <span class="route">${escapeHtml(sample.path)} · ${escapeHtml(sample.account)}</span></h3>
  <div class="grid">${cards}</div>
</div>`;
        })
        .join('\n');

      return `<section class="page-group" id="page-${escapeHtml(pageName)}">
  <div class="page-head">
    <h2>${escapeHtml(pageName)}</h2>
    <a class="top-link" href="#top">Back to top</a>
  </div>
  ${stateBlocks}
</section>`;
    })
    .join('\n');

  const problemList = manifest.problems.length
    ? `<section class="page-group" id="problems"><div class="page-head"><h2>Problems (${manifest.problems.length})</h2></div><ul>${manifest.problems
        .map((p) => `<li><code>${escapeHtml(p.page)}/${escapeHtml(p.state)}</code> ${escapeHtml(p.scheme)}${p.js ? '' : ' · JS off'}: ${escapeHtml(p.issue)}</li>`)
        .join('')}</ul></section>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Screenshots · ${escapeHtml(manifest.run)} · Lightcone Forest</title>
<style>
  :root {
    --bg: #f4f5f7; --surface: #ffffff; --ink: #17212c; --muted: #526174;
    --border: #cbd5e1; --link: #074fa1; --warn-bg: #fee2e2; --warn-ink: #991b1b;
    color-scheme: light dark;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1720; --surface: #18222e; --ink: #e3e9f0; --muted: #9eb0c4;
      --border: #334155; --link: #9ccaff; --warn-bg: #450a0a; --warn-ink: #fecaca;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.45; }
  header { position: sticky; top: 0; z-index: 10; background: var(--surface); border-bottom: 1px solid var(--border); padding: .75rem 1.25rem; }
  header h1 { margin: 0 0 .25rem; font-size: 1.15rem; }
  .summary { margin: 0 0 .6rem; font-size: .875rem; color: var(--muted); }
  nav { display: flex; flex-wrap: wrap; gap: .35rem .5rem; }
  nav a { font-size: .82rem; padding: .2rem .55rem; border: 1px solid var(--border); border-radius: 999px; text-decoration: none; color: var(--link); background: var(--bg); }
  nav a:hover { text-decoration: underline; }
  main { padding: 1.25rem; max-width: 110rem; margin: 0 auto; }
  .page-group { scroll-margin-top: 8.5rem; margin-bottom: 2.5rem; background: var(--surface); border: 1px solid var(--border); border-radius: .5rem; padding: 1rem 1.25rem; }
  .page-head { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid var(--border); padding-bottom: .5rem; margin-bottom: 1rem; }
  .page-head h2 { margin: 0; font-size: 1.3rem; }
  .top-link { font-size: .82rem; color: var(--link); }
  .state-block { margin-bottom: 1.5rem; }
  .state-block:last-child { margin-bottom: 0; }
  .state-block h3 { margin: 0 0 .75rem; font-size: 1rem; display: flex; flex-wrap: wrap; gap: .5rem; align-items: baseline; }
  .state-block h3 code { font-size: .82rem; background: var(--bg); padding: .1rem .4rem; border-radius: .25rem; border: 1px solid var(--border); }
  .route { font-size: .8rem; font-weight: 400; color: var(--muted); overflow-wrap: anywhere; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(22rem, 1fr)); gap: 1rem; align-items: start; }
  .shot { margin: 0; border: 1px solid var(--border); border-radius: .4rem; overflow: hidden; background: var(--bg); }
  .shot figcaption { padding: .45rem .65rem; font-size: .82rem; display: flex; justify-content: space-between; align-items: center; gap: .5rem; border-bottom: 1px solid var(--border); background: var(--surface); }
  .shot .meta { color: var(--muted); font-size: .78rem; }
  .shot .meta a { color: var(--link); }
  .frame { display: block; max-height: 36rem; overflow: auto; background: #8882; }
  .frame img { display: block; width: 100%; height: auto; }
  .badge.warn { background: var(--warn-bg); color: var(--warn-ink); padding: .1rem .4rem; border-radius: .25rem; font-weight: 600; font-size: .75rem; }
</style>
</head>
<body id="top">
<header>
  <h1>Lightcone Forest — UI screenshots (${escapeHtml(manifest.run)})</h1>
  <p class="summary">
    ${manifest.shots.length} shots across ${pages.length} pages · widths ${manifest.widths.join(', ')} px · schemes ${escapeHtml(manifest.schemes.join(', '))} · ${seconds}s · base <code>${escapeHtml(manifest.baseUrl)}</code>${overflowCount ? ` · <span class="badge warn">${overflowCount} horizontal overflow</span>` : ' · 0 horizontal overflows'}${manifest.problems.length ? ` · <a href="#problems"><span class="badge warn">${manifest.problems.length} problems</span></a>` : ' · 0 audit problems'}${manifest.allowlistedProblems?.length ? ` · ${manifest.allowlistedProblems.length} allowlisted` : ''}
  </p>
  <nav aria-label="Jump to page">${navLinks}</nav>
</header>
<main>
${problemList}
${sections}
</main>
</body>
</html>
`;
}
