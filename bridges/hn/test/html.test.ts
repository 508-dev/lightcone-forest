import { test } from 'node:test';
import assert from 'node:assert/strict';
import { htmlToText } from '../src/html.ts';

test('htmlToText strips tags and decodes entities', () => {
  assert.equal(htmlToText('<p>Hello <i>world</i> &amp; friends.</p>'), 'Hello world & friends.');
  assert.equal(htmlToText('<p>a</p><p>b</p>'), 'a\nb');
  assert.equal(htmlToText('<pre><code>x\n y</code></pre>'), 'x\ny');
  assert.equal(htmlToText('<p>&#x27;quoted&#x27; &lt;tag&gt;</p>'), "'quoted' <tag>");
});

test('htmlToText handles plain text and collapses blank lines', () => {
  assert.equal(htmlToText('plain text'), 'plain text');
  assert.equal(htmlToText('<p>a</p>\n<p></p>\n<p>b</p>'), 'a\n\nb');
});
