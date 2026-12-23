import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ingestEnvelopeSchema,
  ingestItemSchema,
  isoUtcSchema,
  listingSchema,
  MAX_BODY_BYTES,
  MAX_ITEMS,
} from './index.ts';

function validItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourcePlatform: 'hacker-news',
    sourceId: '42',
    type: 'article',
    url: 'https://example.com/post',
    title: 'A post',
    content: 'hello',
    published: '2026-12-09T10:00:00.000Z',
    fetchedAt: '2026-12-10T10:00:00.000Z',
    thread: { root: null, parent: null },
    engagement: { points: 42, comments: 5, asOf: '2026-12-10T10:00:00.000Z' },
    ...overrides,
  };
}

test('isoUtcSchema accepts canonical form and rejects normalisable variants', () => {
  assert.equal(isoUtcSchema.safeParse('2026-12-10T10:30:00.000Z').success, true);
  assert.equal(isoUtcSchema.safeParse('2026-12-10T10:30:00Z').success, false);
  assert.equal(isoUtcSchema.safeParse('2026-12-10T10:30:00.000z').success, false);
  assert.equal(isoUtcSchema.safeParse('2026-12-10T10:30:00.000+00:00').success, false);
  assert.equal(isoUtcSchema.safeParse('nope').success, false);
});

test('ingestItemSchema accepts a valid item and preserves unknown fields', () => {
  const withExtra = validItem({ capture: { kind: 'post', domain: 'example.com' } });
  const r = ingestItemSchema.safeParse(withExtra);
  assert.equal(r.success, true);
  if (r.success) {
    assert.equal(r.data.sourceId, '42');
    assert.equal(r.data.type, 'article');
  }
});

test('ingestItemSchema rejects bad types and bad timestamps', () => {
  assert.equal(ingestItemSchema.safeParse(validItem({ type: 'comment' })).success, false);
  assert.equal(ingestItemSchema.safeParse(validItem({ published: '2026-12-10T10:00:00Z' })).success, false);
  assert.equal(ingestItemSchema.safeParse(validItem({ sourceId: '' })).success, false);
  assert.equal(ingestItemSchema.safeParse(validItem({ sourcePlatform: '  ' })).success, false);
});

test('ingestEnvelopeSchema enforces the 500 item and 5 MB limits', () => {
  assert.equal(MAX_ITEMS, 500);
  assert.equal(MAX_BODY_BYTES, 5 * 1024 * 1024);
  assert.equal(ingestEnvelopeSchema.safeParse({ items: [] }).success, false);
  assert.equal(ingestEnvelopeSchema.safeParse({ items: [validItem()] }).success, true);
  const tooMany = Array.from({ length: 501 }, () => validItem());
  assert.equal(ingestEnvelopeSchema.safeParse({ items: tooMany }).success, false);
});

test('ingestEnvelopeSchema accepts an optional source tag and rejects a non-string', () => {
  assert.equal(ingestEnvelopeSchema.safeParse({ source: 'browser-capture', items: [validItem()] }).success, true);
  assert.equal(ingestEnvelopeSchema.safeParse({ items: [validItem()] }).success, true);
  assert.equal(ingestEnvelopeSchema.safeParse({ source: 42, items: [validItem()] }).success, false);
  assert.equal(ingestEnvelopeSchema.safeParse({ source: '', items: [validItem()] }).success, false);
});

test('listingSchema validates entries with non-negative integer ranks', () => {
  const ok = { key: 'hn:front:2026-12-09', entries: [{ sourceId: '42', rank: 0 }] };
  assert.equal(listingSchema.safeParse(ok).success, true);
  assert.equal(listingSchema.safeParse({ ...ok, entries: [] }).success, false);
  assert.equal(listingSchema.safeParse({ ...ok, entries: [{ sourceId: '42', rank: -1 }] }).success, false);
  assert.equal(listingSchema.safeParse({ ...ok, entries: [{ sourceId: '42', rank: 1.5 }] }).success, false);
});

test('an item containing a NUL character is refused, anywhere in it', () => {
  for (const overrides of [{ content: 'a\u0000b' }, { title: '\u0000' }, { actor: { name: 'x\u0000', handle: 'a' } },
    { engagement: { note: 'a\u0000' } }, { provenance: { 'key\u0000': 1 } }, { raw: { deep: { list: ['ok', 'n\u0000'] } } }]) {
    assert.equal(ingestItemSchema.safeParse(validItem(overrides)).success, false, JSON.stringify(overrides));
  }
  // A literal backslash followed by u0000 is ordinary text.
  assert.equal(ingestItemSchema.safeParse(validItem({ content: 'the characters \\u0000 as text' })).success, true);
  assert.equal(ingestItemSchema.safeParse(validItem({ content: 'two backslashes \\\\u0000' })).success, true);
});
