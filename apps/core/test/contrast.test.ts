// Every colour pair the design system uses meets WCAG 2.2 AA, in light and dark, read from the token file itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contrastRows, PAIRS, readTokens } from './contrast-pairs.ts';

test('every pair in the contrast table passes WCAG 2.2 AA (4.5:1 text, 3:1 interface parts and focus)', () => {
  const failures = contrastRows().filter(row => !row.pass)
    .map(row => `${row.scheme}: --${row.fg} ${row.fgHex} on --${row.bg} ${row.bgHex} (${row.use}) is ${row.ratio.toFixed(2)}:1, needs ${row.need}:1`);
  assert.deepEqual(failures, []);
});

test('the token file defines both schemes completely, so no pair silently falls back to light', () => {
  const light = readTokens('light'); const dark = readTokens('dark');
  const css = readFileSync(new URL('../src/server/ui/styles/tokens.css', import.meta.url), 'utf8');
  const darkBlock = /@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(css)![1]!;
  const overridden = new Set([...darkBlock.matchAll(/--([a-z0-9-]+):/g)].map(m => m[1]));
  for (const [name, value] of light) {
    if (name === 'shadow') continue;
    assert.ok(overridden.has(name), `--${name} has no dark value`);
    assert.match(dark.get(name)!, /^#[0-9a-f]{6}$/, name);
    assert.match(value, /^#[0-9a-f]{6}$/, name);
  }
  assert.ok(PAIRS.length >= 40, 'the table is not trimmed');
});
