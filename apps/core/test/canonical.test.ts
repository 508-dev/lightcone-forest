import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalUrl } from '../src/feeds/canonical.ts';
import { groupStories } from '../src/edition/group.ts';
import { GROUPING_DEFAULTS } from '../src/edition/settings.ts';

test('canonical URLs remove tracking and preserve meaningful identity; coverage counts distinct sources', async () => {
  assert.equal(canonicalUrl('http://EXAMPLE.com/story/?utm_source=x&ref=feed&b=2&a=1#top'), 'https://example.com/story?a=1&b=2');
  assert.equal(canonicalUrl('https://example.com/'), 'https://example.com');
  assert.notEqual(canonicalUrl('https://example.com/a?id=1'), canonicalUrl('https://example.com/a?id=2'));
  assert.equal(canonicalUrl('javascript:alert(1)'), null);
  // The link tier of story grouping (M8): the same canonical URL is one story, whatever the source; no URL, no link.
  const item = (id: string, url: string | null, sourceKey: string) => ({ id, url, title: '', sourceKey, sourceName: sourceKey, published: 0, vec: null });
  const { groups } = await groupStories([item('a', 'http://example.com/story?fbclid=x', 'hn'), item('b', 'https://example.com/story/', 'rss'),
    item('c', 'https://example.com/story', 'rss'), item('d', null, 'email'), item('e', null, 'email')], GROUPING_DEFAULTS, { cache: new Map() });
  assert.equal(groups.length, 3);
  const linked = groups.find(g => g.items.length > 1)!;
  assert.equal(linked.sources, 2);
  assert.deepEqual(linked.items.map(i => i.id).sort(), ['a', 'b', 'c']);
  assert.ok(linked.joins.filter(j => j.tier === 'link').length === 2);
});
