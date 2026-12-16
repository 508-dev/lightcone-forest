import { dot, unit } from './vectors.ts';

/**
 * Average-link agglomerative clustering with a cosine cut, by the nearest-neighbour chain. Clusters merge
 * while their mean pairwise cosine is at least `threshold`. O(n²) time and memory (a Float32 distance
 * matrix: 36 MB for 3,000 posts).
 *
 * Average linkage is reducible: a merged cluster is never closer to a third cluster than the nearer of its
 * parts. So a reciprocal nearest-neighbour pair farther apart than the cut can never join anything at the
 * cut, and both are retired at once.
 *
 * Deterministic: ties go to the previous chain element, then the lowest index. Returns clusters as sorted
 * index lists, largest first, then by first index.
 */
export function averageLinkClusters(vecs: ArrayLike<number>[], threshold: number): number[][] {
  const n = vecs.length;
  if (n === 0) return [];
  const cut = 1 - threshold;
  const d = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const value = 1 - dot(vecs[i]!, vecs[j]!);
      d[i * n + j] = value; d[j * n + i] = value;
    }
  }
  const active = new Uint8Array(n).fill(1);
  const size = new Uint32Array(n).fill(1);
  const members: number[][] = Array.from({ length: n }, (_, i) => [i]);
  const done: number[][] = [];
  let remaining = n;
  const chain: number[] = [];
  const retire = (i: number) => { active[i] = 0; remaining--; done.push(members[i]!); };
  while (remaining > 0) {
    if (remaining === 1) { const last = active.indexOf(1); retire(last); break; }
    if (!chain.length) chain.push(active.indexOf(1));
    const a = chain.at(-1)!, previous = chain.length > 1 ? chain.at(-2)! : -1;
    let best = -1, bestD = Infinity;
    for (let k = 0; k < n; k++) {
      if (!active[k] || k === a) continue;
      const value = d[a * n + k]!;
      if (value < bestD || (value === bestD && k === previous)) { best = k; bestD = value; }
    }
    if (best !== previous) {
      chain.push(best);
      // A chain can't cycle with these tie rules, but guard against float oddities.
      if (chain.length > n + 1) throw new Error('nearest-neighbour chain did not converge');
      continue;
    }
    chain.pop(); chain.pop();
    if (bestD > cut) { retire(a); retire(best); continue; }
    const keep = Math.min(a, best), drop = Math.max(a, best);
    const sa = size[a]!, sb = size[best]!;
    for (let k = 0; k < n; k++) {
      if (!active[k] || k === a || k === best) continue;
      const value = (sa * d[a * n + k]! + sb * d[best * n + k]!) / (sa + sb);
      d[keep * n + k] = value; d[k * n + keep] = value;
    }
    size[keep] = sa + sb;
    members[keep] = [...members[a]!, ...members[best]!];
    active[drop] = 0; remaining--;
  }
  return done.map(c => [...c].sort((x, y) => x - y)).sort((x, y) => y.length - x.length || x[0]! - y[0]!);
}

/**
 * Subtract the mean of the day's vectors and renormalize. The embedding model gives every short, generic
 * post a large shared component, so raw cosines make generic one-liners cluster together; centering removes
 * it, leaving what distinguishes the posts. Zero vectors after centering are dropped to a zero row.
 */
export function centerVectors(vecs: ArrayLike<number>[]): Float64Array[] {
  if (!vecs.length) return [];
  const dim = vecs[0]!.length, mean = new Float64Array(dim);
  for (const v of vecs) for (let i = 0; i < dim; i++) mean[i]! += (v[i] ?? 0) / vecs.length;
  return vecs.map(v => unit(Array.from({ length: dim }, (_, i) => (v[i] ?? 0) - mean[i]!)) ?? new Float64Array(dim));
}

/**
 * Second pass: merge clusters whose centroids (in the same space) are close, by average link over the
 * centroids. One trend talked about in several ways (the thing itself, jokes about it, people asking what
 * it is) becomes one topic instead of filling every topic slot. Calibrated on real data, Dec 2026. Deterministic; members stay sorted, largest first.
 */
export function mergeClusters(space: ArrayLike<number>[], clusters: number[][], threshold: number): number[][] {
  const cents = clusters.map(c => {
    const dim = space[c[0]!]!.length, sum = new Array<number>(dim).fill(0);
    for (const i of c) for (let k = 0; k < dim; k++) sum[k]! += space[i]![k] ?? 0;
    return unit(sum) ?? new Float64Array(dim);
  });
  return averageLinkClusters(cents, threshold)
    .map(group => group.flatMap(g => clusters[g]!).sort((x, y) => x - y))
    .sort((x, y) => y.length - x.length || x[0]! - y[0]!);
}
