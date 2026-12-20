import { canonicalUrl } from '../feeds/canonical.ts';
import { centerVectors } from '../signals/cluster.ts';
import { unit } from '../signals/vectors.ts';
import { titleKey, titleOverlap, type TitleKey } from './titles.ts';
import { QuotaError } from '../quotas.ts';

/**
 * M8: which of the day's candidates are the same news event. Code decides, the model advises, in tiers:
 *
 * 0. link: the same canonical URL (as before M8). Such items form an "atom" and always stay together.
 * 1. title: very high overlap of distinctive title tokens, the same numbers and negations, and meaning
 *    not disagreeing (day-centred similarity above zero, when both have vectors).
 * 2. meaning: day-centred story embeddings. At or above the threshold a pair matches; in the band just
 *    below, a mutual-nearest-neighbour pair gets one cached yes/no model question. No answer, no match.
 *
 * Complete linkage: two groups merge only when every pair across them matched by some tier, so A~B~C never
 * makes a group in which A and C are unrelated. Every member therefore matched the group's anchor, and
 * the trace records that match. Joins never cross the time limit, and never pair two items from the same
 * source (a source repeating itself is not coverage); exact links still group as before.
 *
 * Deterministic: input order doesn't matter, and the same items, settings and cached answers give the same
 * groups in the same order. The model is asked about at most `modelChecks` band pairs, the most similar
 * first, whether or not they are cached, so a rebuild asks nothing new.
 */

export interface GroupCandidate {
  id: string;
  url: string | null;
  title: string;
  /** What counts as one source for coverage: a feed, Hacker News, Reddit, one newsletter sender. */
  sourceKey: string;
  sourceName: string;
  /** Milliseconds since the epoch. */
  published: number;
  /** The stored story embedding (title, gist and summary), when there is one. */
  vec: ArrayLike<number> | null;
}

export interface GroupingSettings {
  /** Tier 1: Jaccard overlap of distinctive title tokens at or above which titles match. */
  titleOverlap: number;
  /** Tier 2: day-centred cosine at or above which two stories are the same. */
  meaningThreshold: number;
  /** Width of the uncertain band below the threshold, where the model is asked. */
  meaningBand: number;
  /** Items published further apart than this never group (except by exact link). */
  maxHours: number;
  /** Band pairs considered per build, the most similar first. */
  modelChecks: number;
}

export type JoinTier = 'link' | 'title' | 'meaning' | 'judged';
export interface GroupJoin {
  itemId: string;
  /** How this member matched the group's first member; null for the first member itself. */
  tier: JoinTier | null;
  /** The member it matched (the anchor). */
  with: string | null;
  similarity: number | null;
  titleOverlap: number | null;
  answer?: boolean;
  cached?: boolean;
}
export interface StoryGroup<T> {
  /** The anchor's canonical URL, else `item:<id>`: stable while the anchor stays in the group. */
  key: string;
  items: T[];
  joins: GroupJoin[];
  /** Distinct sources (by sourceKey). */
  sources: number;
}
export interface PairQuestion {
  a: string; b: string; similarity: number;
  /** null: not asked (no model, an earlier failure, or a check that stopped the run). */
  answer: boolean | null;
  cached: boolean;
}
export interface GroupingStats {
  items: number; atoms: number; vectors: number; centred: boolean;
  pairs: { link: number; title: number; meaning: number; band: number; judgedYes: number; judgedNo: number; unasked: number };
  groups: number; grouped: number; ms: number;
}
export interface GroupingResult<T> { groups: StoryGroup<T>[]; questions: PairQuestion[]; stats: GroupingStats; errors: string[] }
export interface GroupingDeps<T> {
  /** Earlier answers by `pairKey`. */
  cache: Map<string, boolean>;
  judge?: (a: T, b: T) => Promise<boolean>;
  /** Called before each model question; may throw to stop the run. */
  check?: () => Promise<void>;
  /** Calibration: every pair that may join (time and sources allow), with its evidence. */
  onPair?: (pair: PairEvidence<T>) => void;
}
export interface PairEvidence<T> {
  a: { key: string; items: T[] }; b: { key: string; items: T[] };
  similarity: number | null; overlap: number; mutual: boolean;
}

/** Fewer day vectors than this and centring is meaningless (two vectors centre to opposites): no meaning tier. */
export const MIN_CENTRED = 10;
/** A band pair is asked about only when each is among the other's nearest few: a rank, not a cut-off. */
export const BAND_NEIGHBOURS = 5;
/** No title or meaning join grows a group past this many distinct links. Exact-link atoms are never split (tier 0, as before M8). */
export const MAX_GROUP_ATOMS = 16;

export const pairKey = (a: string, b: string) => a < b ? `${a}|${b}` : `${b}|${a}`;
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const round = (v: number) => Math.round(v * 1000) / 1000;

interface Atom<T> {
  key: string; items: T[]; sources: Set<string>; titles: Array<{ item: T; key: TitleKey }>;
  vec: Float64Array | null; centred: Float64Array | null; first: number; last: number;
  /** The member the model is shown and the cache is keyed on: the first with a vector, else the first. */
  lead: T;
}
interface Edge { tier: Exclude<JoinTier, 'link'>; similarity: number | null; overlap: number | null; answer?: boolean; cached?: boolean }

/** Dominant vector dimension: a model change mid-day leaves the minority unvectored rather than compared nonsensically. */
function dimension(vecs: Array<ArrayLike<number> | null>): number {
  const counts = new Map<number, number>();
  for (const v of vecs) if (v?.length) counts.set(v.length, (counts.get(v.length) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? 0;
}

function atomsOf<T extends GroupCandidate>(items: T[]): Atom<T>[] {
  const keyed = items.map(item => ({ item, canonical: canonicalUrl(item.url) }))
    .sort((a, b) => cmp(a.canonical ?? `item:${a.item.id}`, b.canonical ?? `item:${b.item.id}`) || cmp(a.item.id, b.item.id));
  const dim = dimension(items.map(i => i.vec));
  const atoms = new Map<string, Atom<T>>();
  for (const { item, canonical } of keyed) {
    const key = canonical ?? `item:${item.id}`;
    const atom = atoms.get(key) ?? { key, items: [], sources: new Set(), titles: [], vec: null, centred: null, first: Infinity, last: -Infinity, lead: item };
    atom.items.push(item);
    atom.sources.add(item.sourceKey);
    atom.titles.push({ item, key: titleKey(item.title, item.sourceName) });
    atom.first = Math.min(atom.first, item.published);
    atom.last = Math.max(atom.last, item.published);
    atoms.set(key, atom);
  }
  for (const atom of atoms.values()) {
    const withVec = atom.items.filter(i => i.vec?.length === dim);
    atom.lead = withVec[0] ?? atom.items[0]!;
    if (!withVec.length) continue;
    // Members of one atom are the same article; their mean is its direction.
    const sum = new Array<number>(dim).fill(0);
    for (const i of withVec) { const u = unit(Array.from(i.vec!)); if (u) for (let k = 0; k < dim; k++) sum[k]! += u[k]!; }
    atom.vec = unit(sum);
  }
  return [...atoms.values()];
}

/** Pairwise dot products of unit vectors (null rows stay 0), packed contiguously and unrolled: a few seconds at most for a big day. */
function similarities(vecs: Array<Float64Array | null>): Float32Array {
  const n = vecs.length, dim = vecs.find(v => v)?.length ?? 0;
  const packed = new Float32Array(n * dim);
  vecs.forEach((v, i) => { if (v) packed.set(v, i * dim); });
  const out = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    if (!vecs[i]) continue;
    const a = i * dim;
    for (let j = i + 1; j < n; j++) {
      if (!vecs[j]) continue;
      const b = j * dim;
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0, k = 0;
      for (; k + 3 < dim; k += 4) {
        s0 += packed[a + k]! * packed[b + k]!; s1 += packed[a + k + 1]! * packed[b + k + 1]!;
        s2 += packed[a + k + 2]! * packed[b + k + 2]!; s3 += packed[a + k + 3]! * packed[b + k + 3]!;
      }
      for (; k < dim; k++) s0 += packed[a + k]! * packed[b + k]!;
      const s = s0 + s1 + s2 + s3;
      out[i * n + j] = s; out[j * n + i] = s;
    }
  }
  return out;
}

/** The BAND_NEIGHBOURS most similar others of row i (ties: lower index), by a linear selection. */
function topNeighbours(sim: Float32Array, n: number, i: number, has: boolean[]): Set<number> {
  const top: number[] = [];
  const better = (x: number, y: number) => sim[i * n + x]! > sim[i * n + y]! || (sim[i * n + x] === sim[i * n + y] && x < y);
  for (let j = 0; j < n; j++) {
    if (j === i || !has[j]) continue;
    if (top.length === BAND_NEIGHBOURS && !better(j, top.at(-1)!)) continue;
    let k = top.length < BAND_NEIGHBOURS ? top.length : top.length - 1;
    top[k] = j;
    while (k > 0 && better(top[k]!, top[k - 1]!)) { [top[k], top[k - 1]] = [top[k - 1]!, top[k]!]; k--; }
  }
  return new Set(top);
}

/** The best title overlap between two atoms' members from different sources. */
function bestOverlap<T extends GroupCandidate>(a: Atom<T>, b: Atom<T>): number {
  let best = 0;
  for (const x of a.titles) for (const y of b.titles) {
    if (x.item.sourceKey === y.item.sourceKey) continue;
    best = Math.max(best, titleOverlap(x.key, y.key));
  }
  return best;
}

export async function groupStories<T extends GroupCandidate>(items: T[], settings: GroupingSettings, deps: GroupingDeps<T>): Promise<GroupingResult<T>> {
  const started = performance.now();
  const atoms = atomsOf(items);
  const n = atoms.length;
  const withVec = atoms.map((a, i) => a.vec ? i : -1).filter(i => i >= 0);
  const centred = withVec.length >= MIN_CENTRED;
  if (centred) centerVectors(withVec.map(i => atoms[i]!.vec!)).forEach((v, k) => { atoms[withVec[k]!]!.centred = v; });
  const maxGap = settings.maxHours * 3600_000;
  const pairOk = (i: number, j: number) => {
    const a = atoms[i]!, b = atoms[j]!;
    if (Math.max(a.last - b.first, b.last - a.first) > maxGap) return false;
    for (const s of a.sources) if (b.sources.has(s)) return false;
    return true;
  };

  // Day-centred similarities (a Float32 matrix: 36 MB for 3,000 links) and each atom's nearest neighbours.
  const sim = centred ? similarities(atoms.map(a => a.centred)) : null;
  const simOf = (i: number, j: number): number | null => sim && atoms[i]!.centred && atoms[j]!.centred ? sim[i * n + j]! : null;
  const nearest = atoms.map((atom, i) => sim && atom.centred ? topNeighbours(sim, n, i, atoms.map(a => !!a.centred)) : new Set<number>());
  // Never below zero: a band wider than the threshold would otherwise send unrelated pairs to the model.
  const floor = Math.max(0, settings.meaningThreshold - settings.meaningBand);

  // Tier 1 and the sure part of tier 2.
  const edges = new Map<number, Edge>();
  const stats: GroupingStats = { items: items.length, atoms: n, vectors: withVec.length, centred,
    pairs: { link: items.length - n, title: 0, meaning: 0, band: 0, judgedYes: 0, judgedNo: 0, unasked: 0 }, groups: 0, grouped: 0, ms: 0 };
  const band: Array<{ i: number; j: number; s: number }> = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (!pairOk(i, j)) continue;
    const s = simOf(i, j);
    const overlap = bestOverlap(atoms[i]!, atoms[j]!);
    deps.onPair?.({ a: atoms[i]!, b: atoms[j]!, similarity: s, overlap, mutual: nearest[i]!.has(j) && nearest[j]!.has(i) });
    if (overlap >= settings.titleOverlap && (s === null || s > 0)) {
      edges.set(i * n + j, { tier: 'title', similarity: s, overlap }); stats.pairs.title++; continue;
    }
    if (s === null) continue;
    if (s >= settings.meaningThreshold) { edges.set(i * n + j, { tier: 'meaning', similarity: s, overlap: overlap || null }); stats.pairs.meaning++; continue; }
    if (s >= floor && nearest[i]!.has(j) && nearest[j]!.has(i)) band.push({ i, j, s });
  }

  // The uncertain band: the most similar pairs first, a bounded number per build, cached answers reused.
  band.sort((x, y) => y.s - x.s || cmp(atoms[x.i]!.key, atoms[y.i]!.key) || cmp(atoms[x.j]!.key, atoms[y.j]!.key));
  stats.pairs.band = band.length;
  const questions: PairQuestion[] = [];
  const errors: string[] = [];
  let stopped = false;
  for (const { i, j, s } of band.slice(0, Math.max(0, settings.modelChecks))) {
    const a = atoms[i]!.lead, b = atoms[j]!.lead;
    const key = pairKey(a.id, b.id);
    let answer: boolean | null = deps.cache.get(key) ?? null;
    const cached = answer !== null;
    if (answer === null && deps.judge && !stopped) {
      await deps.check?.();
      try { answer = await deps.judge(a, b); }
      catch (error) {
        // One failure stops the questions: a model that's down would otherwise time out once per pair.
        stopped = true;
        errors.push(error instanceof QuotaError ? 'quota-exceeded' : 'model-failed');
      }
    }
    const [x, y] = a.id < b.id ? [a, b] : [b, a];
    questions.push({ a: x.id, b: y.id, similarity: round(s), answer, cached });
    if (answer === true) { edges.set(i * n + j, { tier: 'judged', similarity: s, overlap: null, answer, cached }); stats.pairs.judgedYes++; }
    else if (answer === false) stats.pairs.judgedNo++;
    else stats.pairs.unasked++;
  }
  stats.pairs.unasked += Math.max(0, band.length - settings.modelChecks);

  // Complete linkage over the accepted pairs, strongest evidence first.
  const strength = { title: 0, meaning: 1, judged: 2 } as const;
  const ordered = [...edges].map(([k, e]) => ({ i: Math.floor(k / n), j: k % n, e }))
    .sort((x, y) => strength[x.e.tier] - strength[y.e.tier] || (y.e.overlap ?? 0) - (x.e.overlap ?? 0) ||
      (y.e.similarity ?? 0) - (x.e.similarity ?? 0) || x.i - y.i || x.j - y.j);
  const groupOf = atoms.map((_, i) => i);
  const members = atoms.map((_, i) => [i]);
  const accepted = (i: number, j: number) => edges.has(Math.min(i, j) * n + Math.max(i, j));
  for (const { i, j } of ordered) {
    const gi = groupOf[i]!, gj = groupOf[j]!;
    if (gi === gj) continue;
    const a = members[gi]!, b = members[gj]!;
    if (a.length + b.length > MAX_GROUP_ATOMS) continue;
    if (!a.every(x => b.every(y => accepted(x, y)))) continue;
    const [keep, drop] = gi < gj ? [gi, gj] : [gj, gi];
    members[keep] = [...members[keep]!, ...members[drop]!].sort((x, y) => x - y);
    for (const x of members[drop]!) groupOf[x] = keep;
    members[drop] = [];
  }

  const groups: StoryGroup<T>[] = [];
  for (const list of members) {
    if (!list.length) continue;
    const anchor = list[0]!;
    const joins: GroupJoin[] = [];
    for (const x of list) {
      const atom = atoms[x]!;
      atom.items.forEach((item, k) => {
        if (x === anchor && k === 0) { joins.push({ itemId: item.id, tier: null, with: null, similarity: null, titleOverlap: null }); return; }
        if (k > 0) { joins.push({ itemId: item.id, tier: 'link', with: atom.items[0]!.id, similarity: null, titleOverlap: null }); return; }
        const e = edges.get(Math.min(anchor, x) * n + Math.max(anchor, x))!;
        joins.push({ itemId: item.id, tier: e.tier, with: atoms[anchor]!.items[0]!.id,
          similarity: e.similarity === null ? null : round(e.similarity), titleOverlap: e.overlap === null ? null : round(e.overlap),
          ...(e.answer !== undefined ? { answer: e.answer, cached: e.cached } : {}) });
      });
    }
    const groupItems = list.flatMap(x => atoms[x]!.items);
    groups.push({ key: atoms[anchor]!.key, items: groupItems, joins, sources: new Set(groupItems.map(i => i.sourceKey)).size });
  }
  stats.groups = groups.length;
  stats.grouped = groups.filter(g => g.items.length > 1).reduce((sum, g) => sum + g.items.length, 0);
  stats.ms = Math.round(performance.now() - started);
  return { groups, questions, stats, errors };
}
