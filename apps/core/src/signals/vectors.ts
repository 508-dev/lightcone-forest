/** Unit-length copy of a vector, or null for an empty or zero vector. */
export function unit(vec: readonly number[] | null | undefined): Float64Array | null {
  if (!vec || !vec.length) return null;
  let norm = 0;
  for (const v of vec) norm += v * v;
  if (!(norm > 0) || !Number.isFinite(norm)) return null;
  const scale = 1 / Math.sqrt(norm), out = new Float64Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! * scale;
  return out;
}

/** Dot product over the shared prefix; for unit vectors this is the cosine. */
export function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i]! * b[i]!;
  return sum;
}

/** The mean of unit vectors, normalized again: a cluster's centroid direction. */
export function centroid(vecs: ArrayLike<number>[]): number[] | null {
  if (!vecs.length) return null;
  const sum = new Array<number>(vecs[0]!.length).fill(0);
  for (const v of vecs) for (let i = 0; i < sum.length; i++) sum[i]! += v[i] ?? 0;
  const u = unit(sum);
  return u ? [...u] : null;
}
