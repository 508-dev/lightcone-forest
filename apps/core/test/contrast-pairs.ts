// The colour pairs the design system uses, checked against WCAG 2.2 AA by contrast.test.ts.
// Add a pair here whenever a component puts one token's text or border on another's background.
import { readFileSync } from 'node:fs';

export type Scheme = 'light' | 'dark';
export interface Pair { fg: string; bg: string; use: string; need: 4.5 | 3 }

export const TEXT = 4.5; // WCAG 1.4.3
export const UI = 3; // WCAG 1.4.11 (borders, focus rings) and 2.4.11

export const PAIRS: readonly Pair[] = [
  { fg: 'ink', bg: 'paper', use: 'Body text, headlines', need: TEXT },
  { fg: 'ink', bg: 'paper-2', use: 'Text on recessed panels', need: TEXT },
  { fg: 'ink-2', bg: 'paper', use: 'Summaries, quotes', need: TEXT },
  { fg: 'ink-2', bg: 'paper-2', use: 'Summaries on panels', need: TEXT },
  { fg: 'muted', bg: 'paper', use: 'Metadata, labels', need: TEXT },
  { fg: 'muted', bg: 'paper-2', use: 'Metadata on panels, disabled controls', need: TEXT },
  { fg: 'muted', bg: 'desk', use: 'Footer on the desk', need: TEXT },
  { fg: 'link', bg: 'paper', use: 'Links in prose', need: TEXT },
  { fg: 'link', bg: 'paper-2', use: 'Links on panels', need: TEXT },
  { fg: 'accent', bg: 'paper', use: 'Section labels, current page', need: TEXT },
  { fg: 'on-accent', bg: 'accent', use: 'Primary button', need: TEXT },
  { fg: 'ink', bg: 'accent-wash', use: 'Pressed vote, checked choice', need: TEXT },
  { fg: 'muted', bg: 'accent-wash', use: 'Checked choice detail', need: TEXT },
  { fg: 'accent', bg: 'accent-wash', use: 'Accent on a wash', need: TEXT },
  { fg: 'paper', bg: 'ink', use: 'Skip link', need: TEXT },
  { fg: 'paper', bg: 'err', use: 'Danger button on a confirmation page', need: TEXT },
  { fg: 'ok', bg: 'paper', use: 'Done badge, tag', need: TEXT },
  { fg: 'run', bg: 'paper', use: 'Running badge, tag', need: TEXT },
  { fg: 'warn', bg: 'paper', use: 'Warning, not ready', need: TEXT },
  { fg: 'err', bg: 'paper', use: 'Failed badge, errors, danger button', need: TEXT },
  { fg: 'err', bg: 'paper-2', use: 'Danger button on a panel', need: TEXT },
  { fg: 'ok', bg: 'ok-wash', use: 'Success glyph on its wash', need: TEXT },
  { fg: 'ink', bg: 'ok-wash', use: 'Success notice heading', need: TEXT },
  { fg: 'ink-2', bg: 'ok-wash', use: 'Success notice text', need: TEXT },
  { fg: 'link', bg: 'ok-wash', use: 'Link in a success notice', need: TEXT },
  { fg: 'run', bg: 'run-wash', use: 'Info glyph, running step', need: TEXT },
  { fg: 'ink', bg: 'run-wash', use: 'Info notice heading', need: TEXT },
  { fg: 'ink-2', bg: 'run-wash', use: 'Info notice text', need: TEXT },
  { fg: 'muted', bg: 'run-wash', use: 'Counts on a running step', need: TEXT },
  { fg: 'link', bg: 'run-wash', use: 'Link in an info notice', need: TEXT },
  { fg: 'warn', bg: 'warn-wash', use: 'Warning glyph on its wash', need: TEXT },
  { fg: 'ink', bg: 'warn-wash', use: 'Warning notice heading', need: TEXT },
  { fg: 'ink-2', bg: 'warn-wash', use: 'Warning notice text', need: TEXT },
  { fg: 'link', bg: 'warn-wash', use: 'Link in a warning notice', need: TEXT },
  { fg: 'muted', bg: 'warn-wash', use: 'Rank line on a lowered row of "What was left out"', need: TEXT },
  { fg: 'err', bg: 'err-wash', use: 'Error glyph, failed step', need: TEXT },
  { fg: 'ink', bg: 'err-wash', use: 'Error notice heading', need: TEXT },
  { fg: 'ink-2', bg: 'err-wash', use: 'Error notice text', need: TEXT },
  { fg: 'muted', bg: 'err-wash', use: 'Counts on a failed step', need: TEXT },
  { fg: 'link', bg: 'err-wash', use: 'Link in an error notice', need: TEXT },
  { fg: 'control-border', bg: 'paper', use: 'Input and button borders (1.4.11)', need: UI },
  { fg: 'control-border', bg: 'paper-2', use: 'Borders on panels', need: UI },
  { fg: 'focus', bg: 'paper', use: 'Focus ring (2.4.11, 1.4.11)', need: UI },
  { fg: 'focus', bg: 'paper-2', use: 'Focus ring on panels', need: UI },
  { fg: 'focus', bg: 'accent-wash', use: 'Focus ring on a checked choice', need: UI },
  { fg: 'focus', bg: 'desk', use: 'Focus ring at the page edge', need: UI },
  { fg: 'rule', bg: 'paper', use: 'Heavy rules', need: UI },
  { fg: 'err', bg: 'paper', use: 'Invalid-field border', need: UI },
  { fg: 'accent', bg: 'paper', use: 'Checked choice bar, current-page underline', need: UI },
];

/** The tokens of one scheme, parsed from tokens.css: the :root block, then the dark block layered on top. */
export function readTokens(scheme: Scheme): Map<string, string> {
  const css = readFileSync(new URL('../src/server/ui/styles/tokens.css', import.meta.url), 'utf8');
  const root = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  const dark = /@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  const tokens = new Map<string, string>();
  for (const block of scheme === 'dark' ? [root, dark] : [root]) {
    for (const [, name, value] of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)) tokens.set(name!, value!.toLowerCase());
  }
  return tokens;
}

const channel = (v: number) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}
export function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

export interface Row { scheme: Scheme; fg: string; fgHex: string; bg: string; bgHex: string; use: string; ratio: number; need: number; pass: boolean }
export function contrastRows(): Row[] {
  const rows: Row[] = [];
  for (const scheme of ['light', 'dark'] as const) {
    const tokens = readTokens(scheme);
    for (const pair of PAIRS) {
      const fgHex = tokens.get(pair.fg); const bgHex = tokens.get(pair.bg);
      if (!fgHex || !bgHex) throw new Error(`Unknown token in ${pair.fg} on ${pair.bg} (${scheme})`);
      const r = ratio(fgHex, bgHex);
      rows.push({ scheme, fg: pair.fg, fgHex, bg: pair.bg, bgHex, use: pair.use, ratio: r, need: pair.need, pass: r >= pair.need });
    }
  }
  return rows;
}
