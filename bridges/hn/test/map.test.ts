import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapStory } from '../src/map.ts';
import type { AlgoliaItem, FirebaseItem } from '../src/hn.ts';

const FETCHED_AT = '2026-12-10T00:00:00.000Z';

const firebase: FirebaseItem = {
  id: 40000001,
  type: 'story',
  by: 'alice',
  time: 1734000000,
  title: 'Synthetic first story',
  url: 'https://example.com/first',
  score: 42,
  descendants: 2,
  kids: [40000010, 40000011],
};

const algolia: AlgoliaItem = {
  id: 40000001,
  created_at: '2026-12-09T12:00:00.000Z',
  title: 'Synthetic first story',
  url: 'https://example.com/first',
  author: 'alice',
  points: 42,
  children: [
    {
      id: 40000010,
      created_at_i: 1734000300,
      author: 'bob',
      text: '<p>First comment <i>italic</i>.</p>',
      points: 5,
      parent_id: 40000001,
      children: [
        {
          id: 40000012,
          created_at_i: 1734000400,
          author: 'alice',
          text: '<p>Reply to first comment.</p>',
          points: 2,
          parent_id: 40000010,
          children: [],
        },
      ],
    },
    {
      id: 40000011,
      created_at_i: 1734000600,
      author: 'carol',
      text: '<p>Second top-level with <a href="https://example.com">link</a>.</p>',
      points: 3,
      parent_id: 40000001,
      children: [],
    },
  ],
};

type Any = Record<string, any>;

test('mapStory emits the story then comments with thread links and sibling ranks', () => {
  const items = mapStory(firebase, algolia, FETCHED_AT);
  assert.equal(items.length, 4);

  const story = items[0] as Any;
  assert.equal(story.type, 'article');
  assert.equal(story.sourceId, '40000001');
  assert.equal(story.title, 'Synthetic first story');
  assert.equal(story.url, 'https://example.com/first');
  assert.deepEqual(story.engagement, { points: 42, comments: 2, asOf: FETCHED_AT });
  assert.equal(story.actor.name, 'alice');

  const top1 = items[1] as Any; // 40000010, rank 1
  assert.equal(top1.sourceId, '40000010');
  assert.deepEqual(top1.thread, { root: '40000001', parent: '40000001' });
  assert.equal(top1.engagement.siblingRank, 1);
  assert.equal(top1.engagement.points, 5);
  assert.equal(top1.content, 'First comment italic.');
  assert.equal(top1.contentHtml, '<p>First comment <i>italic</i>.</p>');
  assert.equal(top1.actor.name, 'bob');

  const reply = items[2] as Any; // 40000012, nested under 40000010
  assert.equal(reply.sourceId, '40000012');
  assert.deepEqual(reply.thread, { root: '40000001', parent: '40000010' });
  assert.equal(reply.engagement.siblingRank, 1);

  const top2 = items[3] as Any; // 40000011, rank 2
  assert.equal(top2.sourceId, '40000011');
  assert.equal(top2.engagement.siblingRank, 2);
  assert.equal(top2.content, 'Second top-level with link.');
});

test('a text post (no url) maps to type note with the HN item URL', () => {
  const fb: FirebaseItem = {
    id: 9,
    type: 'story',
    by: 'x',
    time: 1,
    title: 'Ask HN: synthetic question',
    text: '<p>question</p>',
    score: 5,
    descendants: 0,
    kids: [],
  };
  const items = mapStory(fb, { id: 9, children: [] }, FETCHED_AT);
  const story = items[0] as Any;
  assert.equal(story.type, 'note');
  assert.equal(story.url, 'https://news.ycombinator.com/item?id=9');
  assert.equal(story.content, 'question');
  assert.equal(story.contentHtml, '<p>question</p>');
});

test('deleted comments are skipped but their children are still walked', () => {
  const fb: FirebaseItem = { id: 1, type: 'story', score: 1, descendants: 1, kids: [2] };
  const ag: AlgoliaItem = {
    id: 1,
    children: [
      {
        id: 2,
        author: null,
        text: null,
        points: null,
        parent_id: 1,
        children: [{ id: 3, created_at_i: 1, author: 'x', text: '<p>reply to deleted</p>', points: 1, parent_id: 2, children: [] }],
      },
    ],
  };
  const items = mapStory(fb, ag, FETCHED_AT);
  // story + the reply (the deleted parent is skipped)
  assert.equal(items.length, 2);
  const reply = items[1] as Any;
  assert.equal(reply.sourceId, '3');
  assert.equal(reply.thread.parent, '2');
});

test('mapStory builds a story and its comments from Algolia alone', () => {
  const items = mapStory(null, { ...algolia, created_at_i: 1734000000 }, FETCHED_AT) as Any[];
  assert.equal(items.length, 4, 'the story and three comments');
  const story = items[0]!;
  assert.equal(story.sourceId, '40000001');
  assert.equal(story.title, 'Synthetic first story');
  assert.equal(story.url, 'https://example.com/first');
  assert.equal(story.published, '2024-12-12T10:40:00.000Z');
  assert.equal(story.engagement.points, 42);
  assert.equal(story.engagement.comments, 3, 'counted from the comment tree, nested replies included');
  assert.deepEqual(items.slice(1).map(item => item.engagement.siblingRank), [1, 1, 2], 'Algolia order stands in for Firebase kids');
});

test('mapStory builds the story alone from Firebase, with its own comment count', () => {
  const items = mapStory(firebase, null, FETCHED_AT) as Any[];
  assert.equal(items.length, 1);
  assert.equal(items[0]!.engagement.comments, 2);
  assert.equal(items[0]!.engagement.points, 42);
});

test('mapStory maps a story missing every field it cannot do without to nothing', () => {
  assert.deepEqual(mapStory(null, null, FETCHED_AT), []);
  assert.deepEqual(mapStory({ id: 1, deleted: true }, algolia, FETCHED_AT), []);
  assert.deepEqual(mapStory(undefined, { id: 1, children: [] }, FETCHED_AT), [], 'no title');
  const noScoreOrTime = mapStory({ id: 2, title: 'Bare' }, null, FETCHED_AT) as Any[];
  assert.equal(noScoreOrTime[0]!.engagement.points, 0);
  assert.equal(noScoreOrTime[0]!.engagement.comments, 0);
  assert.equal(noScoreOrTime[0]!.published, undefined);
});
