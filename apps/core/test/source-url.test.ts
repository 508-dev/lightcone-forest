import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERSION } from '@lightcone-forest/schema';
import { html, page } from '../src/server/ui/html.ts';
import { DEFAULT_SOURCE_URL, resolveSourceUrl, withSourceUrl } from '../src/server/ui/source-url.ts';

test('page footer offers the release source by default and an operator override', () => {
  assert.equal(DEFAULT_SOURCE_URL, `https://github.com/508-dev/lightcone-forest/tree/v${VERSION}`);
  assert.match(page('Sign in', html``), new RegExp(`href="${DEFAULT_SOURCE_URL}"`));
  const override = resolveSourceUrl('https://example.test/source');
  assert.match(withSourceUrl(override, () => page('Demo', html``, undefined, false, 'edition')), /href="https:\/\/example\.test\/source" rel="noopener noreferrer">Source code/);
});

test('invalid source override falls back and warns once', () => {
  const warnings: string[] = [];
  assert.equal(resolveSourceUrl('http://example.test/', message => warnings.push(message)), DEFAULT_SOURCE_URL);
  assert.equal(warnings.length, 1);
  assert.equal(resolveSourceUrl(undefined, message => warnings.push(message)), DEFAULT_SOURCE_URL);
  assert.equal(warnings.length, 1);
});

test('source override rejects credentials and normalizes a valid URL', () => {
  assert.equal(resolveSourceUrl('https://user:pass@example.test/source', () => {}), DEFAULT_SOURCE_URL);
  assert.equal(resolveSourceUrl('https://EXAMPLE.test:443/a/../source'), 'https://example.test/source');
});
