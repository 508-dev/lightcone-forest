// The public site shares the app's design tokens and fonts by copy, so it can be hosted on its own.
// Any drift is a failure: edit the app's files and copy them over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { FONT_FILES } from '../src/server/ui/assets.ts';

const app = new URL('../src/server/ui/', import.meta.url);
const site = new URL('../../../site/', import.meta.url);
const same = (from: URL, to: URL) => Buffer.compare(readFileSync(from), readFileSync(to)) === 0;

test('site/tokens.css is a byte-for-byte copy of the app tokens', () => {
  assert.ok(same(new URL('styles/tokens.css', app), new URL('tokens.css', site)), 'copy apps/core/src/server/ui/styles/tokens.css to site/tokens.css');
});

test('the site carries the same font files and licence text, byte for byte', () => {
  const files = readdirSync(new URL('fonts/', app)).sort();
  assert.deepEqual(readdirSync(new URL('fonts/', site)).sort(), files, 'site/fonts has the same files as the app');
  for (const file of FONT_FILES) assert.ok(files.includes(file), `${file} is shipped`);
  for (const file of files) assert.ok(same(new URL(`fonts/${file}`, app), new URL(`fonts/${file}`, site)), `${file} differs`);
});

test('every site page loads the tokens before its own stylesheet and no page uses a style attribute or a script', () => {
  for (const page of readdirSync(site, { recursive: true }).map(String).filter(name => name.endsWith('.html'))) {
    const html = readFileSync(new URL(page, site), 'utf8');
    const tokens = html.search(/href="\/?tokens\.css"/);
    const styles = html.search(/href="\/?style\.css"/);
    assert.ok(tokens > 0 && styles > tokens, `${page} loads tokens.css first`);
    assert.doesNotMatch(html, /<script|\sstyle=/i, `${page} has no script or style attribute`);
  }
});

test('the public site says Like and Less like this steer ranking and do not train a model', () => {
  const html = readFileSync(new URL('index.html', site), 'utf8');
  assert.doesNotMatch(html, /train the model to change/i);
  assert.match(html, /Like and Less like this buttons that steer tomorrow's ranking; they don't train a model/);
});
