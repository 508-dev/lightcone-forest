import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localTime } from '../src/server/ui/time.ts';
import { page, html } from '../src/server/ui/html.ts';
import { CSP } from '../src/server/ui/protection.ts';
import { renderAtom, renderJsonFeed } from '../src/feed/render.ts';

test('local time keeps the instant and follows both DST edges', () => {
  const zone = 'America/New_York';
  for (const [iso, text] of [
    ['2026-03-08T06:59:00Z', 'Sunday 8 March 2026, 01:59 GMT-5'], ['2026-03-08T07:01:00Z', 'Sunday 8 March 2026, 03:01 GMT-4'],
    ['2026-11-01T05:59:00Z', 'Sunday 1 November 2026, 01:59 GMT-4'], ['2026-11-01T06:01:00Z', 'Sunday 1 November 2026, 01:01 GMT-5'],
  ]) {
    const rendered = localTime(iso!, zone).value;
    assert.ok(rendered.includes(text!));
    assert.ok(rendered.includes(new Date(iso!).toISOString()));
  }
  assert.equal(localTime(null, zone).value, 'Never');
  assert.equal(localTime('bad', zone).value, 'Unknown');
});

test('pages and feeds use the full brand; only a same-origin module is executable', () => {
  const rendered = page('Sign in', html`<p>${'<script>bad()</script>'}</p>`);
  assert.match(rendered, /Lightcone Forest/);
  assert.match(rendered, /<meta name="color-scheme" content="light dark">/);
  assert.match(rendered, /<script type="module" src="\/static\/app.js"><\/script>/);
  assert.doesNotMatch(rendered, /<script>bad/);
  assert.match(CSP, /default-src 'none'/);
  assert.match(CSP, /script-src 'self'; connect-src 'self'/);
  assert.match(renderAtom([], 'fixture'), /Lightcone Forest editions/);
  assert.equal(renderJsonFeed([], 'fixture').title, 'Lightcone Forest editions');
});
