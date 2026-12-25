import { escapeHtml } from '../edition/render.ts';
import type { AccessibleProblem } from './decision.ts';
import type { VisualDecision } from './decision.ts';
import type { DecodedPng } from './png.ts';

/**
 * Per-shot pixel thresholds, set from repeated runs of the same commit on the same runner.
 * A pixel counts as changed when a colour channel differs by more than `channelTolerance`;
 * a shot fails when it has more changed pixels than `maxChangedPixels` (or its size changed).
 */
export interface VisualThresholds {
  channelTolerance: number;
  maxChangedPixels: number;
}

export const VISUAL_THRESHOLDS: VisualThresholds = {
  channelTolerance: 2,
  maxChangedPixels: 16,
};

export interface VisualShot {
  file: string;
  page: string;
  state: string;
  label: string;
  route?: string;
  path?: string;
  account?: string;
  width: number;
  scheme: string;
  js: boolean;
  bytes?: number;
}

export interface HighlightImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface ImageDiffResult {
  changed: boolean;
  reason: 'none' | 'size' | 'pixels';
  baseWidth: number;
  baseHeight: number;
  headWidth: number;
  headHeight: number;
  totalPixels: number;
  changedPixels: number;
  changedRatio: number;
  maxChannelDelta: number;
  /** Faded base with changed pixels highlighted in magenta, when sizes match and the shot changed. */
  highlight?: HighlightImage | null;
}

export interface ChangedShot {
  shot: VisualShot;
  base: VisualShot;
  head: VisualShot;
  diff: ImageDiffResult;
}

export interface NearMiss {
  file: string;
  changedPixels: number;
  changedRatio: number;
  maxChannelDelta: number;
}

export interface VisualComparison {
  thresholds: VisualThresholds;
  compared: number;
  unchanged: number;
  changed: ChangedShot[];
  added: VisualShot[];
  removed: VisualShot[];
  /** Shots that changed within the threshold (0 < changedPixels <= maxChangedPixels). */
  nearMisses: NearMiss[];
  /** Largest per-channel delta and largest changed-pixel ratio seen across non-failing shots. */
  maxChannelDelta: number;
  maxChannelDeltaShot: string | null;
  maxChangedRatio: number;
  maxChangedRatioShot: string | null;
}

export function compareImages(base: DecodedPng, head: DecodedPng, thresholds: VisualThresholds = VISUAL_THRESHOLDS): ImageDiffResult {
  if (base.width !== head.width || base.height !== head.height) {
    const totalPixels = Math.max(base.width * base.height, head.width * head.height);
    return {
      changed: true,
      reason: 'size',
      baseWidth: base.width,
      baseHeight: base.height,
      headWidth: head.width,
      headHeight: head.height,
      totalPixels,
      changedPixels: totalPixels,
      changedRatio: 1,
      maxChannelDelta: 255,
      highlight: null,
    };
  }
  const totalPixels = base.width * base.height;
  let changedPixels = 0;
  let maxChannelDelta = 0;
  for (let i = 0; i < base.rgba.length; i += 4) {
    const dr = Math.abs(base.rgba[i]! - head.rgba[i]!);
    const dg = Math.abs(base.rgba[i + 1]! - head.rgba[i + 1]!);
    const db = Math.abs(base.rgba[i + 2]! - head.rgba[i + 2]!);
    const da = Math.abs(base.rgba[i + 3]! - head.rgba[i + 3]!);
    const delta = Math.max(dr, dg, db, da);
    if (delta > maxChannelDelta) maxChannelDelta = delta;
    if (delta > thresholds.channelTolerance) changedPixels++;
  }
  const changedRatio = totalPixels ? changedPixels / totalPixels : 0;
  const changed = changedPixels > thresholds.maxChangedPixels;
  let highlight: HighlightImage | null = null;
  if (changed) {
    const rgba = new Uint8Array(base.rgba.length);
    for (let i = 0; i < base.rgba.length; i += 4) {
      const delta = Math.max(
        Math.abs(base.rgba[i]! - head.rgba[i]!),
        Math.abs(base.rgba[i + 1]! - head.rgba[i + 1]!),
        Math.abs(base.rgba[i + 2]! - head.rgba[i + 2]!),
        Math.abs(base.rgba[i + 3]! - head.rgba[i + 3]!),
      );
      if (delta > thresholds.channelTolerance) {
        rgba[i] = 255;
        rgba[i + 1] = 0;
        rgba[i + 2] = 160;
        rgba[i + 3] = 255;
      } else {
        const grey = 0.299 * base.rgba[i]! + 0.587 * base.rgba[i + 1]! + 0.114 * base.rgba[i + 2]!;
        const faded = Math.round(180 + grey * 0.28);
        rgba[i] = faded;
        rgba[i + 1] = faded;
        rgba[i + 2] = faded;
        rgba[i + 3] = 255;
      }
    }
    highlight = { width: base.width, height: base.height, rgba };
  }
  return {
    changed,
    reason: changed ? 'pixels' : 'none',
    baseWidth: base.width,
    baseHeight: base.height,
    headWidth: head.width,
    headHeight: head.height,
    totalPixels,
    changedPixels,
    changedRatio,
    maxChannelDelta,
    highlight,
  };
}

/** Compare two screenshot manifests shot by shot. New and removed files are reported, not failed. */
export async function compareShotSets(
  baseShots: readonly VisualShot[],
  headShots: readonly VisualShot[],
  loadImage: (shot: VisualShot, side: 'base' | 'head') => Promise<DecodedPng>,
  thresholds: VisualThresholds = VISUAL_THRESHOLDS,
): Promise<VisualComparison> {
  const baseByFile = new Map(baseShots.map((shot) => [shot.file, shot]));
  const headByFile = new Map(headShots.map((shot) => [shot.file, shot]));
  const allFiles = [...new Set([...baseByFile.keys(), ...headByFile.keys()])].sort();
  const changed: ChangedShot[] = [];
  const added: VisualShot[] = [];
  const removed: VisualShot[] = [];
  const nearMisses: NearMiss[] = [];
  let compared = 0;
  let unchanged = 0;
  let maxChannelDelta = 0;
  let maxChannelDeltaShot: string | null = null;
  let maxChangedRatio = 0;
  let maxChangedRatioShot: string | null = null;
  for (const file of allFiles) {
    const baseShot = baseByFile.get(file);
    const headShot = headByFile.get(file);
    if (!baseShot && headShot) {
      added.push(headShot);
      continue;
    }
    if (baseShot && !headShot) {
      removed.push(baseShot);
      continue;
    }
    if (!baseShot || !headShot) continue;
    compared++;
    const baseImage = await loadImage(baseShot, 'base');
    const headImage = await loadImage(headShot, 'head');
    const diff = compareImages(baseImage, headImage, thresholds);
    if (diff.changed) {
      changed.push({ shot: headShot, base: baseShot, head: headShot, diff });
      continue;
    }
    unchanged++;
    if (diff.changedPixels > 0) {
      nearMisses.push({ file, changedPixels: diff.changedPixels, changedRatio: diff.changedRatio, maxChannelDelta: diff.maxChannelDelta });
    }
    // Raw noise only covers shots that did not fail; a failing shot's delta is not noise.
    if (diff.maxChannelDelta > maxChannelDelta) {
      maxChannelDelta = diff.maxChannelDelta;
      maxChannelDeltaShot = file;
    }
    if (diff.changedRatio > maxChangedRatio) {
      maxChangedRatio = diff.changedRatio;
      maxChangedRatioShot = file;
    }
  }
  nearMisses.sort((a, b) => b.changedPixels - a.changedPixels || a.file.localeCompare(b.file));
  return {
    thresholds, compared, unchanged, changed, added, removed, nearMisses,
    maxChannelDelta, maxChannelDeltaShot, maxChangedRatio, maxChangedRatioShot,
  };
}

export interface DiffSheetMeta {
  base: string;
  head: string;
  baseSha: string;
  headSha: string;
}

export function renderDiffContactSheet(
  comparison: VisualComparison,
  decision: VisualDecision,
  a11y: { blocking: readonly AccessibleProblem[]; allowlisted: readonly AccessibleProblem[] },
  meta: DiffSheetMeta,
): string {
  const changedCards = comparison.changed.map(({ shot, diff }) => {
    const basePath = `changed/base/${encodeURIComponent(shot.file)}`;
    const headPath = `changed/head/${encodeURIComponent(shot.file)}`;
    const diffPath = `changed/diff/${encodeURIComponent(shot.file)}`;
    const diffFrame = diff.highlight
      ? `<a class="frame" href="${diffPath}"><img loading="lazy" src="${diffPath}" alt="Highlighted diff for ${escapeHtml(shot.file)}"></a>`
      : `<div class="frame missing">Size changed: ${diff.baseWidth}×${diff.baseHeight} → ${diff.headWidth}×${diff.headHeight}</div>`;
    return `<figure class="shot">
  <figcaption>
    <strong>${escapeHtml(shot.page)} / ${escapeHtml(shot.state)} · ${shot.width}px · ${escapeHtml(shot.scheme)}${shot.js ? '' : ' · JS off'}</strong>
    <span class="meta">${diff.changedPixels} changed px (${(diff.changedRatio * 100).toFixed(4)}%) · max channel Δ ${diff.maxChannelDelta}${diff.reason === 'size' ? ` · size ${diff.baseWidth}×${diff.baseHeight} → ${diff.headWidth}×${diff.headHeight}` : ''}</span>
  </figcaption>
  <div class="three">
    <div><h4>Base</h4><a class="frame" href="${basePath}"><img loading="lazy" src="${basePath}" alt="Base ${escapeHtml(shot.file)}"></a></div>
    <div><h4>Head</h4><a class="frame" href="${headPath}"><img loading="lazy" src="${headPath}" alt="Head ${escapeHtml(shot.file)}"></a></div>
    <div><h4>Changed pixels</h4>${diffFrame}</div>
  </div>
</figure>`;
  }).join('\n');

  const addedCards = comparison.added.map((shot) => `<li><code>${escapeHtml(shot.file)}</code> <span class="meta">${escapeHtml(shot.label)}</span> <a href="added/${encodeURIComponent(shot.file)}">PNG</a></li>`).join('');
  const removedCards = comparison.removed.map((shot) => `<li><code>${escapeHtml(shot.file)}</code> <span class="meta">${escapeHtml(shot.label)}</span> <a href="removed/${encodeURIComponent(shot.file)}">PNG</a></li>`).join('');
  const a11yList = (items: readonly AccessibleProblem[]) => items.map((problem) =>
    `<li><code>${escapeHtml(problem.page)}/${escapeHtml(problem.state)}</code> ${escapeHtml(problem.scheme ?? '')}${problem.js === false ? ' · JS off' : ''}: ${escapeHtml(problem.issue)}</li>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Visual diff · ${escapeHtml(meta.base)} → ${escapeHtml(meta.head)} · Lightcone Forest</title>
<style>
  :root {
    --bg: #f4f5f7; --surface: #ffffff; --ink: #17212c; --muted: #526174;
    --border: #cbd5e1; --link: #074fa1; --ok-bg: #dcfce7; --ok-ink: #166534; --warn-bg: #fee2e2; --warn-ink: #991b1b;
    color-scheme: light dark;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1720; --surface: #18222e; --ink: #e3e9f0; --muted: #9eb0c4;
      --border: #334155; --link: #9ccaff; --ok-bg: #14532d; --ok-ink: #bbf7d0; --warn-bg: #450a0a; --warn-ink: #fecaca;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.45; }
  header { position: sticky; top: 0; z-index: 10; background: var(--surface); border-bottom: 1px solid var(--border); padding: .75rem 1.25rem; }
  header h1 { margin: 0 0 .25rem; font-size: 1.15rem; }
  .summary { margin: 0; font-size: .875rem; color: var(--muted); }
  main { padding: 1.25rem; max-width: 110rem; margin: 0 auto; }
  .page-group { margin-bottom: 2rem; background: var(--surface); border: 1px solid var(--border); border-radius: .5rem; padding: 1rem 1.25rem; }
  .page-group h2 { margin: 0 0 .75rem; font-size: 1.2rem; }
  .page-group h4 { margin: 0 0 .35rem; font-size: .82rem; color: var(--muted); }
  .badge { padding: .1rem .45rem; border-radius: .25rem; font-weight: 600; font-size: .78rem; }
  .badge.ok { background: var(--ok-bg); color: var(--ok-ink); }
  .badge.warn { background: var(--warn-bg); color: var(--warn-ink); }
  .shot { margin: 0 0 1.5rem; }
  .shot figcaption { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .5rem; margin-bottom: .5rem; }
  .shot .meta, .meta { color: var(--muted); font-size: .78rem; }
  .three { display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: .75rem; align-items: start; }
  .frame { display: block; max-height: 40rem; overflow: auto; border: 1px solid var(--border); border-radius: .4rem; background: #8882; }
  .frame img { display: block; width: 100%; height: auto; }
  .frame.missing { padding: 1rem; color: var(--muted); font-size: .85rem; }
  ul { margin: .5rem 0 0; padding-inline-start: 1.25rem; }
  li { margin-bottom: .35rem; overflow-wrap: anywhere; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .82rem; }
  a { color: var(--link); }
</style>
</head>
<body>
<header>
  <h1>Lightcone Forest — visual diff <span class="badge ${decision.ok ? 'ok' : 'warn'}">${decision.ok ? 'PASS' : 'FAIL'}</span></h1>
  <p class="summary">
    base <code>${escapeHtml(meta.base)}</code> (${escapeHtml(meta.baseSha.slice(0, 12))}) → head <code>${escapeHtml(meta.head)}</code> (${escapeHtml(meta.headSha.slice(0, 12))}) ·
    ${comparison.compared} compared, ${comparison.unchanged} unchanged, <strong>${comparison.changed.length} changed</strong>, ${comparison.added.length} new, ${comparison.removed.length} removed ·
    thresholds: channel ±${comparison.thresholds.channelTolerance}, changed-pixel cap > ${comparison.thresholds.maxChangedPixels} ·
    raw noise: max channel Δ ${comparison.maxChannelDelta}${comparison.maxChannelDeltaShot ? ` (${escapeHtml(comparison.maxChannelDeltaShot)})` : ''}, max changed ratio ${comparison.maxChangedRatio.toFixed(6)}${comparison.maxChangedRatioShot ? ` (${escapeHtml(comparison.maxChangedRatioShot)})` : ''} ·
    label visual-change: ${decision.labelAccepted ? 'present' : 'absent'} ·
    accessibility: ${a11y.blocking.length} blocking, ${a11y.allowlisted.length} allowlisted
  </p>
</header>
<main>
  ${decision.reasons.length ? `<section class="page-group"><h2>Decision</h2><ul>${decision.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul></section>` : ''}
  <section class="page-group" id="changed">
    <h2>Changed shots (${comparison.changed.length})</h2>
    ${comparison.changed.length ? changedCards : '<p>No shot changed beyond the thresholds.</p>'}
  </section>
  <section class="page-group" id="added">
    <h2>New shots (${comparison.added.length})</h2>
    ${comparison.added.length ? `<p>New shots never fail on their own.</p><ul>${addedCards}</ul>` : '<p>No new shots.</p>'}
  </section>
  <section class="page-group" id="removed">
    <h2>Removed shots (${comparison.removed.length})</h2>
    ${comparison.removed.length ? `<p>Removed shots never fail on their own.</p><ul>${removedCards}</ul>` : '<p>No removed shots.</p>'}
  </section>
  <section class="page-group" id="a11y">
    <h2>Accessibility problems</h2>
    ${a11y.blocking.length ? `<h3>Blocking (${a11y.blocking.length})</h3><ul>${a11yList(a11y.blocking)}</ul>` : '<p>No blocking accessibility problems.</p>'}
    ${a11y.allowlisted.length ? `<h3>Allowlisted (${a11y.allowlisted.length})</h3><ul>${a11yList(a11y.allowlisted)}</ul>` : ''}
  </section>
</main>
</body>
</html>
`;
}

export function renderStepSummary(
  comparison: VisualComparison,
  decision: VisualDecision,
  meta: DiffSheetMeta,
  labelInfo?: { source: 'api' | 'payload'; warning: string | null },
): string {
  const lines: string[] = [];
  lines.push('## Visual and accessibility checks');
  lines.push(`**Result:** ${decision.ok ? 'PASS' : 'FAIL'} · base \`${meta.baseSha.slice(0, 12)}\` → head \`${meta.headSha.slice(0, 12)}\``);
  if (labelInfo?.warning) {
    lines.push(`**Labels:** ${labelInfo.warning}`);
  } else if (labelInfo?.source === 'api') {
    lines.push('**Labels:** read live from the pull request.');
  } else if (labelInfo?.source === 'payload') {
    lines.push('**Labels:** from the event payload / local options.');
  }
  lines.push(`${comparison.compared} shots compared: **${comparison.changed.length} changed**, ${comparison.added.length} new, ${comparison.removed.length} removed.`);
  if (comparison.changed.length) {
    lines.push(decision.labelAccepted
      ? '_Changed shots accepted by the `visual-change` label._'
      : '_Changed shots fail unless the pull request has the `visual-change` label._');
    lines.push(comparison.changed.map(({ shot }) => `- \`${shot.file}\``).join('\n'));
  } else {
    lines.push('No shot changed beyond the thresholds.');
  }
  if (comparison.added.length) lines.push(`New shots (never fail): ${comparison.added.map((shot) => `\`${shot.file}\``).join(', ')}`);
  if (comparison.removed.length) lines.push(`Removed shots (never fail): ${comparison.removed.map((shot) => `\`${shot.file}\``).join(', ')}`);
  if (decision.blockingA11y.length) {
    lines.push(`**Accessibility:** ${decision.blockingA11y.length} blocking problem${decision.blockingA11y.length === 1 ? '' : 's'} (the label does not excuse these):`);
    lines.push(decision.blockingA11y.map((problem) =>
      `- \`${problem.page}/${problem.state}\` ${problem.scheme ?? ''}: ${problem.issue}`).join('\n'));
  } else {
    lines.push(`Accessibility: no blocking problems${decision.allowlistedA11y.length ? ` (${decision.allowlistedA11y.length} allowlisted)` : ''}.`);
  }
  lines.push(`Raw noise (non-failing shots): max channel Δ **${comparison.maxChannelDelta}**${comparison.maxChannelDeltaShot ? ` (\`${comparison.maxChannelDeltaShot}\`)` : ''}, max changed-pixel ratio **${comparison.maxChangedRatio.toFixed(6)}** (${(comparison.maxChangedRatio * 100).toFixed(4)}%)${comparison.maxChangedRatioShot ? ` (\`${comparison.maxChangedRatioShot}\`)` : ''}.`);
  lines.push(`Thresholds: channel ±${comparison.thresholds.channelTolerance}, changed-pixel cap > ${comparison.thresholds.maxChangedPixels}.`);
  if (comparison.nearMisses.length) {
    lines.push(`Near misses (0 < changed pixels <= ${comparison.thresholds.maxChangedPixels}):`);
    lines.push(comparison.nearMisses.map((shot) =>
      `- \`${shot.file}\`: ${shot.changedPixels} changed px, ratio ${shot.changedRatio.toFixed(6)}, max channel Δ ${shot.maxChannelDelta}`).join('\n'));
  }
  lines.push('The `visual-diff` workflow artifact has the contact sheet with base, head and highlighted diffs.');
  return lines.join('\n\n') + '\n';
}
