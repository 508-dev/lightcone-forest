import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fetchHnFrontPage } from '../src/front-page.ts';
import { fetchText } from '../src/fetch.ts';
import { fakeHn } from '../../../apps/core/test/hn-fixtures.ts';

test('a story whose Firebase fetch fails is kept from Algolia', { timeout: 30000 }, async () => {
  const fake = await fakeHn({ stories: [41000001], firebase: { 41000001: 'fail' } });
  try {
    const page = await fetchHnFrontPage('2026-03-01', fake.deps);
    assert.deepEqual(page.counts, { kept: 1, partial: 1, skipped: 0, transient: 0 });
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
    assert.deepEqual(page.counts, { kept: 1, partial: 1, skipped: 0, transient: 0 });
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
    assert.deepEqual(page.counts, { kept: 1, partial: 0, skipped: 2, transient: 0 });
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
    assert.deepEqual(page.counts, { kept: 1, partial: 0, skipped: 1, transient: 0 });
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
    assert.deepEqual(page.counts, { kept: 1, partial: 0, skipped: 1, transient: 1 });
    assert.deepEqual(page.stories.map(story => story.id), ['41000002']);
    assert.deepEqual(page.listing.entries, [{ sourceId: '41000002', rank: 2 }]);
    assert.equal(page.items.length, 2, 'only the other story and its comment');
  } finally {
    await fake.close();
  }
});

test('a missing item is final: no retries for a 404, but the front page keeps its retries', { timeout: 30000 }, async () => {
  const fake = await fakeHn({ stories: [41000001, 41000002], algolia: { 41000001: '404' } });
  try {
    const page = await fetchHnFrontPage('2026-03-01', fake.deps);
    assert.deepEqual(page.counts, { kept: 1, partial: 0, skipped: 1, transient: 0 });
    assert.equal(fake.requests.filter(request => request === '/api/v1/items/41000001').length, 1);
  } finally {
    await fake.close();
  }
  const flaky = await fakeHn({ frontReply: '404' });
  try {
    await assert.rejects(fetchHnFrontPage('2026-03-01', flaky.deps), /HTTP 404/);
    assert.equal(flaky.fronts().length, 4, 'one try and three retries');
  } finally {
    await flaky.close();
  }
});

test('a story fetch stopped by the caller fails the page instead of being skipped', async () => {
  const fake = await fakeHn({ stories: [41000001, 41000002] });
  const controller = new AbortController();
  let calls = 0;
  const check = async () => {
    calls += 1;
    if (calls > 2) controller.abort();
    controller.signal.throwIfAborted();
  };
  try {
    await assert.rejects(fetchHnFrontPage('2026-03-01', { ...fake.deps, signal: controller.signal, check }), { name: 'AbortError' });
  } finally {
    await fake.close();
  }
});

test('a request that times out is a retryable failure, not a caller abort', async () => {
  const server = createServer(() => { /* never answers */ });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/x`;
    await assert.rejects(fetchText(url, { timeoutMs: 50 }), (error: Error) => error.name === 'TimeoutError' && !('retryable' in error));
    const controller = new AbortController();
    const pending = fetchText(url, { timeoutMs: 5000, signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
