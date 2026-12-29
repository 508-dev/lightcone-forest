import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchHnFrontPage } from '../src/front-page.ts';
import { fakeHn } from '../../../apps/core/test/hn-fixtures.ts';

test('a story whose Firebase fetch fails is kept from Algolia', { timeout: 30000 }, async () => {
  const fake = await fakeHn({ stories: [41000001], firebase: { 41000001: 'fail' } });
  try {
    const page = await fetchHnFrontPage('2026-03-01', fake.deps);
    assert.deepEqual(page.counts, { kept: 1, partial: 1, skipped: 0 });
    assert.deepEqual(page.listing.entries, [{ sourceId: '41000001', rank: 1 }]);
    assert.deepEqual(page.stories.map(story => story.id), ['41000001']);
    assert.equal(page.perStory.length, 1);
    assert.equal(page.items.length, 2, 'the story and its comment from Algolia');
    assert.equal(page.items[0]!.title, 'Synthetic HN story 41000001');
    assert.equal(page.items[0]!.type, 'article');
    assert.equal(page.items[0]!.engagement && (page.items[0]!.engagement as { comments: number }).comments, 1);
    assert.deepEqual(page.items[1]!.thread, { root: '41000001', parent: '41000001' });
  } finally {
    await fake.close();
  }
});

test('a story whose Algolia fetch fails is kept from Firebase', { timeout: 30000 }, async () => {
  const fake = await fakeHn({ stories: [41000001], algolia: { 41000001: 'fail' } });
  try {
    const page = await fetchHnFrontPage('2026-03-01', fake.deps);
    assert.deepEqual(page.counts, { kept: 1, partial: 1, skipped: 0 });
    assert.deepEqual(page.listing.entries, [{ sourceId: '41000001', rank: 1 }]);
    assert.equal(page.items.length, 1, 'only the story; no comment tree without Algolia');
    assert.equal(page.items[0]!.title, 'Synthetic HN story 41000001');
    assert.equal(page.items[0]!.url, 'https://story.example.test/41000001');
    assert.equal(page.items[0]!.actor && (page.items[0]!.actor as { name: string }).name, 'author');
  } finally {
    await fake.close();
  }
});

test('a deleted or missing story is skipped', async () => {
  const fake = await fakeHn({
    stories: [41000001, 41000002, 41000003],
    firebase: { 41000001: 'null' },
    algolia: { 41000002: '404' },
  });
  try {
    const page = await fetchHnFrontPage('2026-03-01', fake.deps);
    assert.deepEqual(page.counts, { kept: 1, partial: 0, skipped: 2 });
    assert.deepEqual(page.stories.map(story => story.id), ['41000003']);
    assert.deepEqual(page.listing.entries, [{ sourceId: '41000003', rank: 3 }]);
    assert.equal(page.items.length, 2, 'the kept story and its comment');
    assert.equal(page.items[0]!.sourceId, '41000003');
  } finally {
    await fake.close();
  }
});

test('page 2 stories use the same per-story tolerance', async () => {
  const fake = await fakeHn({
    stories: [41000001],
    page2Stories: [41000002],
    firebase: { 41000002: 'null' },
  });
  try {
    const page = await fetchHnFrontPage('2026-03-01', { ...fake.deps, page2: true, page2DelayMs: 0 });
    assert.deepEqual(page.counts, { kept: 1, partial: 0, skipped: 1 });
    assert.deepEqual(page.stories.map(story => story.id), ['41000001']);
    assert.deepEqual(page.listing.entries, [{ sourceId: '41000001', rank: 1 }]);
  } finally {
    await fake.close();
  }
});

test('a story whose two APIs both fail every retry is skipped', { timeout: 30000 }, async () => {
  const fake = await fakeHn({
    stories: [41000001, 41000002],
    firebase: { 41000001: 'fail' },
    algolia: { 41000001: 'fail' },
  });
  try {
    const page = await fetchHnFrontPage('2026-03-01', fake.deps);
    assert.deepEqual(page.counts, { kept: 1, partial: 0, skipped: 1 });
    assert.deepEqual(page.stories.map(story => story.id), ['41000002']);
    assert.deepEqual(page.listing.entries, [{ sourceId: '41000002', rank: 2 }]);
    assert.equal(page.items.length, 2, 'only the other story and its comment');
  } finally {
    await fake.close();
  }
});
