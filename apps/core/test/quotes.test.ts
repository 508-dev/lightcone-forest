import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  countWords,
  filterQuotes,
  isMetaQuote,
  normalizeText,
  urlRatio,
  verifyQuotes,
  type IncludedComment,
  type VerifiedQuote,
} from '../src/enrich/quotes.ts';
import { buildDiscussionInput } from '../src/enrich/discussion-summary.ts';
import type { EnrichConfig } from '../src/enrich/config.ts';
import type { CommentRow } from '../src/enrich/db.ts';

const config: EnrichConfig = {
  articleSummary: { baseUrl: 'http://x', model: 'm' },
  discussionSummary: { baseUrl: 'http://x', model: 'm' },
  embedding: { baseUrl: 'http://x', model: 'm' },
  discussionMaxChars: 40000,
  discussionMaxReplies: 2,
  discussionCommentTruncate: 600,
  articleSummaryMaxInput: 30000,
  embeddingBatchSize: 32,
  waybackFallback: false,
};

function comment(id: string, parent: string, author: string, text: string, rank: number): CommentRow {
  return {
    id,
    source_item_id: id,
    thread_parent: parent,
    content_text: text,
    actor: { name: author },
    siblingRank: rank,
  };
}

function inc(ref: string, commentId: string, author: string, text: string): IncludedComment {
  return { ref, commentId, author, text };
}

test('verifyQuotes keeps exact substrings via ref and corrects the author', () => {
  const included = [
    inc('c1', 'real-1', 'bob', 'The quick brown fox jumps.'),
    inc('c2', 'real-2', 'carol', 'This is a reply.'),
  ];
  const result = verifyQuotes(
    [
      { author: 'Bob', text: 'quick brown fox', commentId: 'c1' },
      { author: 'carol', text: 'not present anywhere', commentId: 'c1' }, // ref resolves, substring fails -> dropped
    ],
    included,
  );
  assert.deepEqual(result, [{ author: 'bob', text: 'quick brown fox', commentId: 'real-1' }]);
});

test('verifyQuotes keeps quotes with whitespace and curly-quote differences', () => {
  const included = [inc('c1', 'r1', 'bob', "She said \u2018hello world\u2019 to me\n  yesterday.")];
  const result = verifyQuotes([{ author: 'bob', text: "said 'hello world' to me yesterday", commentId: 'c1' }], included);
  assert.equal(result.length, 1);
  assert.equal(result[0]!.commentId, 'r1');
});

test('verifyQuotes drops paraphrases', () => {
  const included = [inc('c1', 'r1', 'bob', 'The new feature is genuinely great.')];
  const result = verifyQuotes([{ author: 'bob', text: 'the feature is excellent', commentId: 'c1' }], included);
  assert.equal(result.length, 0);
});

test('verifyQuotes falls back to author uniqueness when the ref is wrong', () => {
  const included = [
    inc('c1', 'r1', 'bob', 'Something else entirely.'),
    inc('c2', 'r2', 'alice', 'I think the moon is made of cheese.'),
  ];
  // commentId "c99" doesn't resolve; the quote text only appears in alice's comment.
  const result = verifyQuotes(
    [{ author: 'alice', text: 'the moon is made of cheese', commentId: 'c99' }],
    included,
  );
  assert.deepEqual(result, [{ author: 'alice', text: 'the moon is made of cheese', commentId: 'r2' }]);
});

test('normalizeText straightens quotes, collapses whitespace and strips a trailing ellipsis', () => {
  assert.equal(normalizeText('It\u2019s \u201cgreat\u201d \u2026'), 'It\'s "great"');
  assert.equal(normalizeText('a   b\n\tc...'), 'a b c');
});

test('buildDiscussionInput labels comments with references', () => {
  const comments = [
    comment('c2', 'story', 'carol', 'second', 2),
    comment('c1', 'story', 'bob', 'first', 1),
    comment('r1', 'c1', 'alice', 'reply', 1),
  ];
  const { text, included } = buildDiscussionInput(comments, 'story', config);
  assert.match(text, /^\[c1 · bob\] first\n  \[c2 · alice\] reply\n\[c3 · carol\] second/);
  assert.deepEqual(
    included.map((i) => [i.ref, i.commentId]),
    [
      ['c1', 'c1'],
      ['c2', 'r1'],
      ['c3', 'c2'],
    ],
  );
});

test('countWords counts whitespace-separated words', () => {
  assert.equal(countWords('one two three'), 3);
  assert.equal(countWords('  padded   words  '), 2);
  assert.equal(countWords(''), 0);
});

test('urlRatio measures the share of text that is URLs', () => {
  assert.equal(urlRatio('https://example.com/a-long-path'), 1);
  assert.ok(urlRatio('a sentence with a tiny https://x.co link inside it') < 0.5);
  assert.equal(urlRatio('no urls here at all'), 0);
});

test('isMetaQuote recognises "previous discussion" style comments', () => {
  assert.equal(isMetaQuote('Previous discussion: https://news.ycombinator.com/item?id=1'), true);
  assert.equal(isMetaQuote('This has been discussed before'), true);
  assert.equal(isMetaQuote('This is a substantive correction of the article'), false);
});

test('filterQuotes drops quotes under 8 words', () => {
  const q = (text: string): VerifiedQuote => ({ author: 'a', text, commentId: '1' });
  const result = filterQuotes([
    q('these are just a few words'),
    q('this quote has eight or more words so it is kept'),
  ]);
  assert.deepEqual(result.map((r) => r.text), ['this quote has eight or more words so it is kept']);
});

test('filterQuotes drops quotes that are mostly a URL', () => {
  const q = (text: string): VerifiedQuote => ({ author: 'a', text, commentId: '1' });
  const result = filterQuotes([
    q('https://news.ycombinator.com/item?id=123456789'),
    q('the writeup at this link is genuinely useful and worth reading'),
  ]);
  assert.deepEqual(result.map((r) => r.text), ['the writeup at this link is genuinely useful and worth reading']);
});

test('filterQuotes drops meta quotes such as previous-discussion links', () => {
  const q = (text: string): VerifiedQuote => ({ author: 'a', text, commentId: '1' });
  const result = filterQuotes([
    q('Previous discussion: the author posted this last year'),
    q('I worked on this exact problem at my job and here is what happened'),
  ]);
  assert.equal(result.length, 1);
});
