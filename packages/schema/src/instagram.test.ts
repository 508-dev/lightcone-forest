import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ingestItemSchema } from './index.ts';

const at = '2026-12-30T10:00:00.000Z';
function valid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourcePlatform: 'instagram',
    sourceId: 'Invented_01-a',
    type: 'note',
    url: 'https://www.instagram.com/p/Invented_01-a/',
    content: '  An invented caption about a harbor lantern festival.  ',
    actor: { handle: 'example.photographer', url: 'https://www.instagram.com/example.photographer/' },
    published: at,
    fetchedAt: at,
    engagement: { likes: 12, comments: 3 },
    capture: {
      kind: 'post',
      altText: ['An invented alt text'],
      links: ['https://news.example.test/story'],
      capturedAt: at,
    },
    ...overrides,
  };
}

test('Instagram schema accepts a valid capture and trims the caption', () => {
  const parsed = ingestItemSchema.safeParse(valid());
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal(parsed.data.sourcePlatform, 'instagram');
    assert.equal(parsed.data.content, 'An invented caption about a harbor lantern festival.');
    assert.equal(parsed.data.actor?.handle, 'example.photographer');
  }
  const empty = ingestItemSchema.safeParse(valid({ content: '', engagement: undefined, fetchedAt: null }));
  assert.equal(empty.success, true);
});

test('Instagram schema rejects mismatched permalinks, shortcodes, handles and profile URLs', () => {
  const bad: Array<Record<string, unknown>> = [
    { url: 'https://www.instagram.com/p/Other_01-a/' },
    { url: 'https://www.instagram.com/p/Invented_01-a' },
    { sourceId: 'bad' },
    { sourceId: 'has/slash' },
    { actor: { handle: 'bad handle', url: 'https://www.instagram.com/bad handle/' } },
    { actor: { handle: 'example.photographer', url: 'https://www.instagram.com/someone-else/' } },
    { actor: { handle: 'example.photographer', url: 'https://www.instagram.com/example.photographer/', name: 'Invented Name' } },
    { actor: { handle: 'example.photographer', url: 'https://www.instagram.com/example.photographer/', avatar: 'https://cdn.example.test/a.jpg' } },
  ];
  for (const patch of bad) {
    assert.equal(ingestItemSchema.safeParse(valid(patch)).success, false, JSON.stringify(patch));
  }
});

test('Instagram schema rejects media fields, unknown keys, bad links and oversized lists', () => {
  const bad: Array<Record<string, unknown>> = [
    { imageUrl: 'https://cdn.example.test/image.jpg' },
    { media: ['https://cdn.example.test/video.mp4'] },
    { sourcePlatform: 'instagram', extra: true },
    { capture: { kind: 'post', altText: [], capturedAt: at, imageUrl: 'https://cdn.example.test/image.jpg' } },
    { capture: { kind: 'reel', altText: [], capturedAt: at } },
    { capture: { kind: 'post', altText: Array.from({ length: 21 }, (_, i) => `Alt ${i}`), capturedAt: at } },
    { capture: { kind: 'post', altText: ['x'.repeat(1001)], capturedAt: at } },
    { capture: { kind: 'post', altText: [], links: Array.from({ length: 11 }, (_, i) => `https://example.test/${i}`), capturedAt: at } },
    { capture: { kind: 'post', altText: [], links: ['javascript:alert(1)'], capturedAt: at } },
    { capture: { kind: 'post', altText: [], links: ['https://user:pass@example.test/a'], capturedAt: at } },
    { engagement: { likes: -1 } },
    { engagement: { comments: 1.5 } },
    { engagement: { likes: 0, shares: 1 } },
    { title: 'Not accepted for Instagram' },
    { content: 'x'.repeat(4001) },
  ];
  for (const patch of bad) {
    assert.equal(ingestItemSchema.safeParse(valid(patch)).success, false, JSON.stringify(patch).slice(0, 160));
  }
});
