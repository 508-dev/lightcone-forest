import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WEIGHTS,
  EMPTY_PREFERENCES,
  buildReasons,
  engagementFeatures,
  engagementGap,
  maxCosine,
  normalizeMinMax,
  rankStories,
  scoreStories,
  standardize,
  type PreferenceVectors,
  type StoryCandidate,
} from '../src/edition/score.ts';

function candidate(id: string, storyVec: number[] | null, themes: Array<{ theme: string; vec: number[] }>, engagement: number): StoryCandidate {
  return { id, engagement, vectors: { storyVec, themes } };
}

/** A unit vector with a 1 at `index` (dimensions orthogonal to each other). */
function unit(dim: number, index: number): number[] {
  return Array.from({ length: dim }, (_, i) => (i === index ? 1 : 0));
}

test('normalizeMinMax maps values to [0,1] and a flat set to 0.5', () => {
  assert.deepEqual(normalizeMinMax([0, 5, 10]), [0, 0.5, 1]);
  assert.deepEqual(normalizeMinMax([3, 3, 3]), [0.5, 0.5, 0.5]);
});

test('maxCosine returns the best match and 0 for empty', () => {
  assert.ok(Math.abs(maxCosine([1, 0], []) - 0) < 1e-9);
  assert.ok(Math.abs(maxCosine([1, 0], [[1, 0], [0.5, 0.5]]) - 1) < 1e-9);
});

test('engagementFeatures rewards points, comments and top rank', () => {
  const features = engagementFeatures([
    { points: 1000, comments: 500, rank: 1 },
    { points: 100, comments: 50, rank: 2 },
    { points: 1, comments: 0, rank: 3 },
  ]);
  assert.ok(features[0]! > features[1]!);
  assert.ok(features[1]! > features[2]!);
});

test('standardize z-scores, clips, and maps a flat list to 0', () => {
  assert.deepEqual(standardize([3, 3, 3]), [0, 0, 0]);
  assert.deepEqual(standardize([]), []);
  // [0, 1] → z = [-1, 1]
  const z = standardize([0, 1]);
  assert.ok(Math.abs(z[0]! + 1) < 1e-9);
  assert.ok(Math.abs(z[1]! - 1) < 1e-9);
  // A far outlier is clipped to 3.
  const clipped = standardize([0, 0, 0, 100]);
  assert.ok(clipped[3]! <= 3 + 1e-9);
});

test('engagementGap is the spread between the 1st and 10th story', () => {
  assert.equal(engagementGap([0.9, 0.1]), 0.8);
  assert.equal(engagementGap([]), 0);
  assert.equal(engagementGap([0.5]), 0);
});

test('scoreStories is deterministic', () => {
  const candidates = [
    candidate('a', [1, 0, 0], [], 0.9),
    candidate('b', [0, 1, 0], [], 0.5),
  ];
  const first = scoreStories(candidates, EMPTY_PREFERENCES, DEFAULT_WEIGHTS);
  const second = scoreStories(candidates, EMPTY_PREFERENCES, DEFAULT_WEIGHTS);
  assert.deepEqual(first, second);
});

test('with no feedback engagement alone decides the order', () => {
  const candidates = [
    candidate('low', [1, 0, 0], [], 0.2),
    candidate('high', [1, 0, 0], [], 0.9),
  ];
  const ranked = rankStories(scoreStories(candidates, EMPTY_PREFERENCES, DEFAULT_WEIGHTS));
  assert.deepEqual(ranked.map((s) => s.id), ['high', 'low']);
});

test('a clear story match moves a mid-pack story into the leads', () => {
  // 9 unrelated stories and one exact match; the match is z ≈ 3 above the
  // day's noise, which is enough to lift it over the top-engagement story.
  const dim = 10;
  const preferences: PreferenceVectors = {
    likeStory: [unit(dim, 0)],
    lessStory: [],
    likeTheme: [],
    lessTheme: [],
  };
  const candidates: StoryCandidate[] = [];
  for (let i = 1; i <= 9; i++) {
    candidates.push(candidate(`noise${i}`, unit(dim, i), [], 0.9 - (i - 1) * 0.04));
  }
  candidates.push(candidate('match', unit(dim, 0), [], 0.5));
  const ranked = rankStories(scoreStories(candidates, preferences, DEFAULT_WEIGHTS));
  assert.equal(ranked[0]!.id, 'match');
  assert.ok(ranked[0]!.features.storySimilarity > 0);
});

test('a liked theme boosts stories matching it, with a readable reason', () => {
  const preferences: PreferenceVectors = {
    likeStory: [],
    lessStory: [],
    likeTheme: [{ theme: 'post-quantum crypto', vec: [1, 0, 0] }],
    lessTheme: [],
  };
  const candidates: StoryCandidate[] = [];
  for (let i = 1; i <= 9; i++) {
    candidates.push(candidate(`no-theme-${i}`, null, [], 0.9 - (i - 1) * 0.04));
  }
  candidates.push(candidate('matches-theme', null, [{ theme: 'some story theme', vec: [1, 0, 0] }], 0.5));
  const ranked = rankStories(scoreStories(candidates, preferences, DEFAULT_WEIGHTS));
  assert.equal(ranked[0]!.id, 'matches-theme');
  assert.ok(ranked[0]!.features.themeSimilarity > 0);
  assert.ok(ranked[0]!.reasons.some((r) => r.includes('post-quantum crypto')));
});

test('a disliked theme lowers a story, with a readable reason', () => {
  const preferences: PreferenceVectors = {
    likeStory: [],
    lessStory: [],
    likeTheme: [],
    lessTheme: [{ theme: 'crypto-hype', vec: [1, 0, 0] }],
  };
  const candidates = [
    candidate('neutral', [0, 1, 0], [], 0.5),
    candidate('neutral-2', [0, 1, 0], [], 0.45),
    candidate('matches-disliked', null, [{ theme: 'hype', vec: [1, 0, 0] }], 0.4),
  ];
  const ranked = rankStories(scoreStories(candidates, preferences, DEFAULT_WEIGHTS));
  assert.equal(ranked[0]!.id, 'neutral');
  const disliked = ranked.find(r => r.id === 'matches-disliked')!;
  assert.ok(disliked.features.themeSimilarity < 0);
  assert.ok(disliked.reasons.some((r) => r.includes('crypto-hype')));
});

test('a story unrelated to feedback keeps its engagement rank (no penalty)', () => {
  const preferences: PreferenceVectors = {
    likeStory: [[1, 0, 0]],
    lessStory: [],
    likeTheme: [],
    lessTheme: [],
  };
  const candidates = [
    candidate('unrelated-high', [0, 1, 0], [], 0.9),
    candidate('match', [1, 0, 0], [], 0.5),
  ];
  const ranked = rankStories(scoreStories(candidates, preferences, DEFAULT_WEIGHTS));
  // The unrelated story is below the day's mean similarity, so it is clipped to
  // 0 rather than penalised — it keeps its engagement rank.
  assert.equal(ranked[0]!.id, 'unrelated-high');
  assert.equal(ranked[0]!.features.storySimilarity, 0);
});

test('a story matching both a liked and a less theme reports a mixed reason', () => {
  const preferences: PreferenceVectors = {
    likeStory: [],
    lessStory: [],
    likeTheme: [{ theme: 'quantum crypto', vec: [1, 0, 0] }],
    lessTheme: [{ theme: 'crypto hype', vec: [0.9, 0, 0] }],
  };
  const reasons = buildReasons(
    { engagement: 0.5, storySimilarity: 0, themeSimilarity: 0 },
    {
      storyLike: 0,
      storyLess: 0,
      themeLike: { theme: 'quantum crypto', similarity: 0.61 },
      themeLess: { theme: 'crypto hype', similarity: 0.58 },
    },
  );
  assert.ok(reasons.some((r) => r === 'mixed: liked "quantum crypto" (0.61), less "crypto hype" (0.58)'));
});

test('buildReasons reports a theme match in the required format', () => {
  const reasons = buildReasons(
    { engagement: 0.5, storySimilarity: 0, themeSimilarity: 0.83 },
    { storyLike: 0, storyLess: 0, themeLike: { theme: 'post-quantum migration', similarity: 0.83 }, themeLess: null },
  );
  assert.ok(reasons.includes('matches a theme you liked: "post-quantum migration" (0.83)'));
});


test('the top of unrelated cosine noise receives no boost or penalty on any side', () => {
  const cosines = [0.15, 0.19, 0.20, 0.21, 0.22, 0.23, 0.24, 0.25, 0.26, 0.43];
  const candidates = cosines.map((c, i) => candidate(String(i), [c, Math.sqrt(1-c*c)],
    [{theme:'unrelated',vec:[c, Math.sqrt(1-c*c)]}], 1-i/20));
  for (const side of ['likeStory','lessStory','likeTheme','lessTheme'] as const) {
    const prefs = {...EMPTY_PREFERENCES, [side]: side.endsWith('Story') ? [[1,0]] : [{theme:'preference',vec:[1,0]}]};
    const scored = scoreStories(candidates,prefs,DEFAULT_WEIGHTS);
    assert.ok(scored.every(s => s.features.storySimilarity === 0 && s.features.themeSimilarity === 0));
    assert.deepEqual(rankStories(scored).map(s=>s.id),candidates.map(s=>s.id));
  }
});

test('one-sigma margin and configurable absolute floor both apply', () => {
  const candidates = [candidate('a',[1,0],[],0.8),candidate('b',[0,1],[],0.4)];
  const prefs = {...EMPTY_PREFERENCES,likeStory:[[1,0]]};
  assert.equal(scoreStories(candidates,prefs,DEFAULT_WEIGHTS,0.1)[0]!.features.storySimilarity,0);
  const many = [...candidates,...Array.from({length:8},(_,i)=>candidate(String(i),[0,1],[],0.3))];
  assert.ok(scoreStories(many,prefs,DEFAULT_WEIGHTS,0.9)[0]!.features.storySimilarity>0);
  assert.equal(scoreStories(many,prefs,DEFAULT_WEIGHTS,1)[0]!.features.storySimilarity,0);
});
