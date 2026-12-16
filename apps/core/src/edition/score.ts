import { cosineSimilarity } from '../enrich/embedding.ts';

export interface ScoreWeights {
  engagement: number;
  storySimilarity: number;
  themeSimilarity: number;
}

/** Sensible defaults: with no feedback the similarity features are zero, so
 * engagement alone decides. */
export const DEFAULT_WEIGHTS: ScoreWeights = {
  engagement: 1,
  storySimilarity: 1,
  themeSimilarity: 1,
};

export interface StoryFeatures {
  engagement: number;
  storySimilarity: number;
  themeSimilarity: number;
}

export interface ThemeMatch {
  weight?: number;
  interest?: boolean;
  theme: string;
  similarity: number;
}

export interface ScoringDetails {
  storyLike: number;
  storyLess: number;
  themeLike: ThemeMatch | null;
  themeLess: ThemeMatch | null;
}

export interface ScoredStory {
  id: string;
  features: StoryFeatures;
  score: number;
  reasons: string[];
  details: ScoringDetails;
}

/** Maximum cosine between `vec` and any vector in `vecs`, or 0 when empty. */
export function maxCosine(vec: number[], vecs: number[][]): number {
  if (vecs.length === 0) return 0;
  let best = -1;
  for (const other of vecs) {
    const s = cosineSimilarity(vec, other);
    if (s > best) best = s;
  }
  return best;
}

/** Min-max normalize values to [0,1]; a flat set maps to 0.5 (neutral). */
export function normalizeMinMax(values: number[]): number[] {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) return values.map(() => 0.5);
  return values.map((v) => (v - min) / (max - min));
}

/**
 * The engagement feature for the day's stories: log(points) and log(comments)
 * min-max normalized within the listing, plus an HN rank signal (1/rank, so
 * rank 1 → 1). The three are averaged, each roughly in [0,1].
 */
export function engagementFeatures(
  stories: Array<{ points: number; comments: number; rank: number }>,
): number[] {
  const normPoints = normalizeMinMax(stories.map((s) => Math.sign(s.points) * Math.log1p(Math.abs(s.points))));
  const normComments = normalizeMinMax(stories.map((s) => Math.log1p(s.comments)));
  return stories.map((s, i) => {
    const rankSignal = s.rank > 0 ? 1 / s.rank : 0;
    return (normPoints[i]! + normComments[i]! + rankSignal) / 3;
  });
}

/**
 * Z-score a list of values across the day's candidates, clipped to [-clip,
 * clip]. A flat list (std 0) maps to 0 for every value, so a feature that
 * carries no signal is neutral.
 */
export function standardize(values: number[], clip = 3): number[] {
  if (values.length === 0) return [];
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + (v - mean) * (v - mean), 0) / values.length;
  const std = Math.sqrt(variance);
  if (std === 0 || !Number.isFinite(std)) return values.map(() => 0);
  return values.map((v) => {
    const z = (v - mean) / std;
    return Math.max(-clip, Math.min(clip, z));
  });
}

/**
 * The engagement gap between the 1st and 10th story (by engagement, descending).
 * This is the "currency" a similarity match is scaled against: a +2σ match is
 * worth about this gap, so a strong match can move a story as far as the spread
 * between the top and the bottom of the front page.
 */
export function engagementGap(engagement: number[]): number {
  if (engagement.length < 2) return 0;
  const sorted = [...engagement].sort((a, b) => b - a);
  const first = sorted[0]!;
  const tenth = sorted[Math.min(9, sorted.length - 1)]!;
  return first - tenth;
}

export interface StoryVectors {
  storyVec: number[] | null;
  themes: Array<{ theme: string; vec: number[] }>;
}

export interface StoryCandidate {
  id: string;
  engagement: number;
  vectors: StoryVectors;
}

export interface ThemeVector {
  weight?: number;
  interest?: boolean;
  theme: string;
  vec: number[];
}

export interface PreferenceVectors {
  likeStory: number[][];
  lessStory: number[][];
  likeTheme: ThemeVector[];
  lessTheme: ThemeVector[];
}

export const EMPTY_PREFERENCES: PreferenceVectors = {
  likeStory: [],
  lessStory: [],
  likeTheme: [],
  lessTheme: [],
};

/** Best matching liked/disliked theme for a story's themes: the max cosine
 * across the story-theme × preference-theme cross product, reporting the
 * *liked/disliked* theme (the one the reader expressed a preference on). */
function bestThemeMatch(
  themes: Array<{ theme: string; vec: number[] }>,
  vectors: ThemeVector[],
  storyVec: number[] | null,
): ThemeMatch | null {
  if (vectors.length === 0) return null;
  let best: ThemeMatch | null = null;
  for (const preferred of vectors) {
    const candidates=themes.map(t=>t.vec);
    if(preferred.interest && storyVec)candidates.push(storyVec);
    if(!candidates.length)continue;
    const similarity = maxCosine(preferred.vec, candidates);
    if (best == null || similarity * (preferred.weight??1) > best.similarity * (best.weight??1)) {
      best = { theme: preferred.theme, similarity, weight:preferred.weight, interest:preferred.interest };
    }
  }
  return best;
}

export function scoreStory(features: StoryFeatures, weights: ScoreWeights): number {
  return (
    weights.engagement * features.engagement +
    weights.storySimilarity * features.storySimilarity +
    weights.themeSimilarity * features.themeSimilarity
  );
}

/** A raw cosine is only worth reporting as a "match" when it clears this — the
 * embedding model's cosines have a ~0.2–0.3 floor even for unrelated text, so a
 * lower bar would flag every story as a match. */
export const DEFAULT_MIN_SIMILARITY = 0.45;

/** Human-readable reasons explaining the score, e.g.
 * `matches ${details.themeLike.interest ? 'your interest' : 'a theme you liked'}: "post-quantum migration" (0.83)`. A like/less
 * reason is reported when the standardized feature moves in its direction (so
 * only matches above the day's noise are called out); cosines are reported raw
 * because they are interpretable. When a story matches both a liked and a less
 * theme substantially, a `mixed:` reason says so instead of silently netting
 * them out. */
export function buildReasons(features: StoryFeatures, details: ScoringDetails, minSimilarity = DEFAULT_MIN_SIMILARITY): string[] {
  const reasons: string[] = [];
  reasons.push(`engagement ${features.engagement.toFixed(2)}`);
  if (features.storySimilarity > 0 && details.storyLike > 0) {
    reasons.push(`similar to a story you liked (${details.storyLike.toFixed(2)})`);
  }
  if (features.storySimilarity < 0 && details.storyLess > 0) {
    reasons.push(`avoids stories you disliked (${details.storyLess.toFixed(2)})`);
  }
  if (features.themeSimilarity > 0 && details.themeLike) {
    reasons.push(
      `matches ${details.themeLike.interest ? 'your interest' : 'a theme you liked'}: "${details.themeLike.theme}" (${details.themeLike.similarity.toFixed(2)})`,
    );
  }
  if (features.themeSimilarity < 0 && details.themeLess) {
    reasons.push(
      `avoids ${details.themeLess.interest ? 'your interest' : 'a theme you disliked'}: "${details.themeLess.theme}" (${details.themeLess.similarity.toFixed(2)})`,
    );
  }
  if (
    details.themeLike &&
    details.themeLess &&
    details.themeLike.similarity > minSimilarity &&
    details.themeLess.similarity > minSimilarity
  ) {
    reasons.push(
      `mixed: liked "${details.themeLike.theme}" (${details.themeLike.similarity.toFixed(2)}), less "${details.themeLess.theme}" (${details.themeLess.similarity.toFixed(2)})`,
    );
  }
  if (details.storyLike > minSimilarity && details.storyLess > minSimilarity) {
    reasons.push(
      `mixed: liked a story (${details.storyLike.toFixed(2)}), less a story (${details.storyLess.toFixed(2)})`,
    );
  }
  return reasons;
}

/** Score each side only above the absolute cosine floor and a one-sigma
 * within-day margin: max(0, clippedZ - 1). Scale by the engagement gap, so a
 * +2σ genuine match is worth that gap. Like and less sides remain independent. */
export function scoreStories(
  candidates: StoryCandidate[],
  preferences: PreferenceVectors,
  weights: ScoreWeights,
  minSimilarity = DEFAULT_MIN_SIMILARITY,
): ScoredStory[] {
  const raw = candidates.map((candidate) => {
    const storyLike =
      candidate.vectors.storyVec != null ? maxCosine(candidate.vectors.storyVec, preferences.likeStory) : 0;
    const storyLess =
      candidate.vectors.storyVec != null ? maxCosine(candidate.vectors.storyVec, preferences.lessStory) : 0;
    const themeLike = bestThemeMatch(candidate.vectors.themes, preferences.likeTheme, candidate.vectors.storyVec);
    const themeLess = bestThemeMatch(candidate.vectors.themes, preferences.lessTheme, candidate.vectors.storyVec);

    return {
      id: candidate.id,
      engagement: candidate.engagement,
      storyLike,
      storyLess,
      themeLike: themeLike?.similarity ?? 0,
      themeLess: themeLess?.similarity ?? 0,
      themeLikeMatch: themeLike,
      themeLessMatch: themeLess,
    };
  });

  const scale = engagementGap(raw.map((r) => r.engagement));
  const gated = (values: number[]): number[] => {
    const z = standardize(values);
    return values.map((value, i) => value > minSimilarity ? Math.max(0, z[i]! - 1) : 0);
  };
  const zStoryLike = gated(raw.map((r) => r.storyLike));
  const zStoryLess = gated(raw.map((r) => r.storyLess));
  const zThemeLike = gated(raw.map((r) => r.themeLike));
  const zThemeLess = gated(raw.map((r) => r.themeLess));

  return raw.map((r, i) => {
    const features: StoryFeatures = {
      engagement: r.engagement,
      storySimilarity: (zStoryLike[i]! - zStoryLess[i]!) * scale,
      themeSimilarity: (zThemeLike[i]! * (r.themeLikeMatch?.weight??1) - zThemeLess[i]! * (r.themeLessMatch?.weight??1)) * scale,
    };
    const details: ScoringDetails = {
      storyLike: r.storyLike,
      storyLess: r.storyLess,
      themeLike: r.themeLikeMatch,
      themeLess: r.themeLessMatch,
    };
    return {
      id: r.id,
      features,
      score: scoreStory(features, weights),
      reasons: buildReasons(features, details, minSimilarity),
      details,
    };
  });
}

/** Codepoint order: unlike localeCompare, the same on every machine and locale. */
function codepoint(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

/** What two otherwise-equal stories are ordered by. */
export interface StableKey { canonicalKey?: string; title?: string; id: string }
/**
 * The last tie-break wherever stories are ordered: canonical URL, then title, then item id. Never
 * input order or random ids alone, so two builds of the same data pick the same leads. (Item ids are
 * random UUIDs, and query order ends in them.)
 */
export function stableOrder(a: StableKey, b: StableKey): number {
  return codepoint(a.canonicalKey ?? '', b.canonicalKey ?? '') || codepoint(a.title ?? '', b.title ?? '') || codepoint(a.id, b.id);
}

/** Rank stories by score (desc), ties broken by engagement, then `stableOrder` on `keyOf` (default: the id). */
export function rankStories(scored: ScoredStory[], keyOf: (story: ScoredStory) => StableKey = (story) => ({ id: story.id })): ScoredStory[] {
  return [...scored]
    .sort((a, b) => b.score - a.score || b.features.engagement - a.features.engagement || stableOrder(keyOf(a), keyOf(b)));
}
