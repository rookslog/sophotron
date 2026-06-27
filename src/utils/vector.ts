/**
 * Pure vector math for the taxonomy→papers bridge (D-016 — sophotron as a
 * "discourse cartographer": each PhilPapers category is a SPECTER2 centroid and
 * papers are navigated relative to it). No I/O. SPECTER2 vectors are 768-dim.
 *
 * Confidence rule (`.planning/docs/design/taxonomy-papers-bridge.md` §3): SPECTER2
 * is anisotropic — all philosophy sits in a tight ~0.88–0.98 cosine band — so
 * callers MUST rank by RELATIVE proximity (rank / percentile), never threshold an
 * absolute cosine. `rankByProximity` returns exactly that relative frame and
 * surfaces unplaceable (no-embedding) items instead of dropping them.
 */

export type Vector = number[];

/** Dot product. Returns 0 on a length mismatch. */
export function dot(a: Vector, b: Vector): number {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/** Euclidean (L2) magnitude. */
export function magnitude(a: Vector): number {
  return Math.sqrt(dot(a, a));
}

/**
 * Cosine similarity in [-1, 1]. Returns 0 for empty, length-mismatched, or
 * zero-magnitude vectors (no meaningful direction to compare).
 */
export function cosine(a: Vector, b: Vector): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  const ma = magnitude(a);
  const mb = magnitude(b);
  if (ma === 0 || mb === 0) return 0;
  return dot(a, b) / (ma * mb);
}

/** Unit-length copy of a vector; a zero vector is returned (copied) unchanged. */
export function l2normalize(a: Vector): Vector {
  const m = magnitude(a);
  if (m === 0) return a.slice();
  return a.map((x) => x / m);
}

/**
 * Element-wise mean of equal-length vectors — a category centroid ("semantic
 * region"). Returns null for an empty input. Vectors whose length differs from
 * the first usable one are skipped (defensive against a stray malformed
 * embedding); the number of contributors is the caller's coverage signal.
 */
export function meanCentroid(vectors: Vector[]): Vector | null {
  const dim = vectors.find((v) => v.length > 0)?.length;
  if (dim === undefined) return null;
  const usable = vectors.filter((v) => v.length === dim);
  const acc = new Array<number>(dim).fill(0);
  for (const v of usable) {
    for (let i = 0; i < dim; i++) acc[i] += v[i];
  }
  return acc.map((x) => x / usable.length);
}

export interface Ranked<T> {
  item: T;
  /** Cosine to the centroid; null when the item has no embedding (unplaceable). */
  score: number | null;
  /** 1-based rank among placeable items; null when unplaceable. */
  rank: number | null;
  /** Relative position in [0,1] (1 = closest); null when unplaceable. */
  percentile: number | null;
}

/**
 * Rank items by cosine proximity to a centroid, returning a RELATIVE frame
 * (rank + percentile), never an absolute-cosine verdict. Placeable items come
 * first (closest → farthest); items with no embedding are surfaced LAST with
 * null score/rank/percentile — never silently dropped (spec §3 honesty rule).
 */
export function rankByProximity<T>(
  centroid: Vector,
  items: T[],
  getVector: (item: T) => Vector | null,
): Ranked<T>[] {
  const scored = items.map((item) => {
    const v = getVector(item);
    return { item, score: v && v.length ? cosine(centroid, v) : null };
  });

  const placeable = scored.filter((s): s is { item: T; score: number } => s.score !== null);
  placeable.sort((a, b) => b.score - a.score);
  const n = placeable.length;

  const ranked: Ranked<T>[] = placeable.map((s, i) => ({
    item: s.item,
    score: s.score,
    rank: i + 1,
    percentile: n > 1 ? 1 - i / (n - 1) : 1,
  }));

  const unplaceable: Ranked<T>[] = scored
    .filter((s) => s.score === null)
    .map((s) => ({ item: s.item, score: null, rank: null, percentile: null }));

  return [...ranked, ...unplaceable];
}
