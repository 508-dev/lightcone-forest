import { createHash } from 'node:crypto';

/**
 * Deterministic 48-dimensional embedding space for demo fixtures.
 *
 * - Dimensions 0..11: one orthogonal axis per semantic topic (12 topics).
 * - Dimensions 12..47: 36-dimensional per-story unique event subspace.
 *
 * This cleanly separates two distinct similarity scales used by Lightcone Forest:
 * - Story vs. topic interest/preference (raw cosine): ~0.62 for matching topics
 *   (well above scoring.min_similarity = 0.45) and ~0.0 for other topics.
 * - Story vs. different story on the same topic (day-centred cosine): ~0.35
 *   (well below grouping's 0.62 band floor, so unrelated stories never falsely group).
 * - Story vs. same-event story: controlled via `eventPairVectors` (~0.90 for meaning
 *   grouping, ~0.67 for mutual-nearest-neighbour model-judged close calls).
 */
export const DEMO_EMBEDDING_DIM = 48;
const TOPIC_DIMS = 12;

export const TOPICS = [
  'grid-storage',
  'transit-rail',
  'compilers-os',
  'marine-ecology',
  'public-libraries',
  'water-infra',
  'agri-sensors',
  'privacy-policy',
  'astronomy-optics',
  'hardware-repair',
  'gadget-hype',
  'crypto-hype',
] as const;

export type DemoTopic = (typeof TOPICS)[number];

/** Deterministic UUID (RFC 4122 version 8) from a semantic key, so re-seeding gives stable IDs. */
export function demoUuid(namespace: string, key: string): string {
  const hex = createHash('sha256').update(`lf-demo-v1:${namespace}:${key}`).digest('hex');
  const variant = (8 | (parseInt(hex[16]!, 16) & 3)).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Deterministic unit vector living solely in the 36-dim unique event subspace (dims 12..47). */
function uniqueSubspaceUnit(seed: string): number[] {
  const chunks = [
    createHash('sha256').update(`u0:${seed}`).digest(),
    createHash('sha256').update(`u1:${seed}`).digest(),
    createHash('sha256').update(`u2:${seed}`).digest(),
  ];
  const buf = Buffer.concat(chunks);
  const out = new Array<number>(DEMO_EMBEDDING_DIM).fill(0);
  for (let i = TOPIC_DIMS; i < DEMO_EMBEDDING_DIM; i++) {
    const u16 = buf.readUInt16BE(((i - TOPIC_DIMS) * 2) % (buf.length - 1));
    out[i] = (u16 / 65535) * 2 - 1;
  }
  return normalizeVec(out);
}

/** Normalize a vector to unit length, rounded to 6 decimal places for compact JSON/real[] storage. */
export function normalizeVec(v: number[]): number[] {
  let norm = 0;
  for (const x of v) norm += x * x;
  const len = Math.sqrt(norm);
  if (len === 0) return v.map((_, i) => (i === 0 ? 1 : 0));
  return v.map((x) => Math.round((x / len) * 1e6) / 1e6);
}

/** Pure unit basis vector for a topic (used for accepted interests, themes, and topic mutes). */
export function topicBasis(topic: DemoTopic): number[] {
  const idx = TOPICS.indexOf(topic);
  const v = new Array<number>(DEMO_EMBEDDING_DIM).fill(0);
  v[idx] = 1;
  return v;
}

/**
 * Story vector: ~0.62 along its primary topic axis (so it clears scoring.min_similarity = 0.45
 * against interests and themes) and ~0.78 along a unique per-story direction in dims 12..47
 * (so two distinct stories on the same topic have cosine ~0.38 and never falsely group).
 */
export function topicVector(
  topic: DemoTopic,
  seed: string,
  opts: { topicWeight?: number; secondary?: DemoTopic; secondaryWeight?: number } = {},
): number[] {
  const base = topicBasis(topic);
  const tw = opts.topicWeight ?? 0.62;
  const sec = opts.secondary ? topicBasis(opts.secondary) : null;
  const sw = sec ? (opts.secondaryWeight ?? 0.2) : 0;
  const uniqW = Math.sqrt(Math.max(0.05, 1 - tw * tw - sw * sw));
  const uniq = uniqueSubspaceUnit(seed);
  const out = new Array<number>(DEMO_EMBEDDING_DIM).fill(0);
  for (let i = 0; i < DEMO_EMBEDDING_DIM; i++) {
    out[i] = base[i]! * tw + (sec ? sec[i]! * sw : 0) + uniq[i]! * uniqW;
  }
  return normalizeVec(out);
}

/**
 * Social post / theme vector tightly aligned with its topic (~0.88 cosine to topicBasis),
 * so social topic centroids cleanly match topic mutes (>= 0.75) and text mutes (>= 0.62).
 */
export function socialTopicVector(topic: DemoTopic, seed: string): number[] {
  return topicVector(topic, `social:${seed}`, { topicWeight: 0.88 });
}

/**
 * Place two stories at a controlled cosine relative to a shared event vector:
 * - tight (~0.90) for automatic meaning-tier grouping (>= 0.72);
 * - band (~0.68) for mutual-nearest-neighbour model-judged close calls ([0.62, 0.72)).
 */
export function eventPairVectors(
  topic: DemoTopic,
  eventSeed: string,
  targetCosine: number,
): [number[], number[]] {
  const anchor = topicVector(topic, `event:${eventSeed}`, { topicWeight: 0.62 });
  // Orthogonal perturbation in the 36-dim unique subspace so both items keep the same topic alignment.
  const raw = uniqueSubspaceUnit(`ortho:${eventSeed}`);
  let dot = 0;
  for (let i = 0; i < DEMO_EMBEDDING_DIM; i++) dot += anchor[i]! * raw[i]!;
  const ortho = normalizeVec(raw.map((x, i) => x - dot * anchor[i]!));
  const clamped = Math.max(-0.99, Math.min(0.995, targetCosine));
  const sin = Math.sqrt(1 - clamped * clamped);
  const second = normalizeVec(anchor.map((x, i) => clamped * x + sin * ortho[i]!));
  return [anchor, second];
}

/** Mean of unit vectors, normalized (used for social topic centroids). */
export function meanVector(vectors: number[][]): number[] {
  if (!vectors.length) return topicBasis('grid-storage');
  const sum = new Array<number>(DEMO_EMBEDDING_DIM).fill(0);
  for (const vec of vectors) {
    for (let i = 0; i < DEMO_EMBEDDING_DIM; i++) sum[i]! += vec[i] ?? 0;
  }
  return normalizeVec(sum);
}
