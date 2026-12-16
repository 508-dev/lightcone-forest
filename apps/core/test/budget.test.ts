import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocateStories, allocationWords } from '../src/edition/budget.ts';

function item(id: string, leadWords: number, briefWords: number, leadEligible = true) {
  return { id, leadWords, briefWords, leadEligible };
}

test('allocateStories reserves room for briefs while adding leads', () => {
  const items = [item('a', 50, 10), item('b', 50, 10), item('c', 50, 10)];
  const { leads, briefs, omitted } = allocateStories(items, { wordBudget: 100, minLeads: 1, maxLeads: 2 });
  // Lead "a" is forced; "b" would leave no room for "c"'s brief, so it stops.
  assert.deepEqual(leads.map((i) => i.id), ['a']);
  assert.deepEqual(briefs.map((i) => i.id), ['b', 'c']);
  assert.deepEqual(omitted.map((i) => i.id), []);
});

test('allocateStories forces min_leads even when over budget', () => {
  const items = [item('a', 10, 2), item('b', 10, 2), item('c', 10, 2)];
  const { leads } = allocateStories(items, { wordBudget: 10, minLeads: 3, maxLeads: 6 });
  assert.equal(leads.length, 3);
});

test('allocateStories fills briefs until the budget runs out', () => {
  const items = [
    item('a', 20, 10),
    item('b', 20, 10),
    item('c', 20, 10),
    item('d', 20, 10),
    item('e', 20, 10),
  ];
  const { leads, briefs, omitted } = allocateStories(items, { wordBudget: 50, minLeads: 1, maxLeads: 1 });
  assert.deepEqual(leads.map((i) => i.id), ['a']);
  assert.deepEqual(briefs.map((i) => i.id), ['b', 'c', 'd']);
  assert.deepEqual(omitted.map((i) => i.id), ['e']);
});

test('a story without a summary is never a lead', () => {
  const items = [
    item('no-summary', 20, 10, false),
    item('with-summary', 20, 10, true),
  ];
  const { leads, briefs } = allocateStories(items, { wordBudget: 100, minLeads: 1, maxLeads: 2 });
  assert.deepEqual(leads.map((i) => i.id), ['with-summary']);
  assert.ok(briefs.some((i) => i.id === 'no-summary'));
});

test('allocationWords sums lead and brief words', () => {
  const allocation = allocateStories(
    [item('a', 50, 10), item('b', 50, 10), item('c', 50, 10)],
    { wordBudget: 100, minLeads: 1, maxLeads: 2 },
  );
  assert.equal(allocationWords(allocation), 50 + 10 + 10);
});
