import { describe, it, expect } from 'vitest';
import { dot, magnitude, cosine, l2normalize, meanCentroid, rankByProximity } from './vector.js';

describe('vector', () => {
  describe('dot / magnitude', () => {
    it('dot returns 0 on a length mismatch', () => {
      expect(dot([1, 2], [1])).toBe(0);
    });
    it('magnitude of [3,4] is 5', () => {
      expect(magnitude([3, 4])).toBe(5);
    });
  });

  describe('cosine', () => {
    it('is 1 for the same direction', () => {
      expect(cosine([1, 0], [2, 0])).toBeCloseTo(1);
    });
    it('is 0 for orthogonal vectors', () => {
      expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
    });
    it('is -1 for opposite vectors', () => {
      expect(cosine([1, 0], [-1, 0])).toBeCloseTo(-1);
    });
    it('returns 0 on a length mismatch', () => {
      expect(cosine([1, 0, 0], [1, 0])).toBe(0);
    });
    it('returns 0 for a zero vector', () => {
      expect(cosine([0, 0], [1, 1])).toBe(0);
    });
    it('returns 0 for empty vectors', () => {
      expect(cosine([], [])).toBe(0);
    });
  });

  describe('l2normalize', () => {
    it('produces a unit vector', () => {
      const u = l2normalize([3, 4]);
      expect(magnitude(u)).toBeCloseTo(1);
      expect(u).toEqual([0.6, 0.8]);
    });
    it('leaves a zero vector unchanged', () => {
      expect(l2normalize([0, 0])).toEqual([0, 0]);
    });
  });

  describe('meanCentroid', () => {
    it('averages element-wise', () => {
      expect(
        meanCentroid([
          [0, 0],
          [2, 4],
        ]),
      ).toEqual([1, 2]);
    });
    it('returns null for an empty input', () => {
      expect(meanCentroid([])).toBeNull();
    });
    it('skips vectors of a different length (defensive)', () => {
      expect(
        meanCentroid([
          [1, 1],
          [3, 3],
          [9, 9, 9],
        ]),
      ).toEqual([2, 2]);
    });
  });

  describe('rankByProximity', () => {
    const centroid = [1, 0];
    const items = [
      { id: 'far', v: [0, 1] as number[] | null }, // cosine 0
      { id: 'near', v: [1, 0.1] as number[] | null }, // cosine ~0.995
      { id: 'none', v: null as number[] | null }, // unplaceable
      { id: 'mid', v: [1, 1] as number[] | null }, // cosine ~0.707
    ];
    const ranked = rankByProximity(centroid, items, (i) => i.v);

    it('orders placeable items closest-first', () => {
      const ids = ranked.filter((r) => r.score !== null).map((r) => r.item.id);
      expect(ids).toEqual(['near', 'mid', 'far']);
    });

    it('assigns 1-based ranks and a [0,1] percentile (1 = closest)', () => {
      const near = ranked.find((r) => r.item.id === 'near')!;
      const far = ranked.find((r) => r.item.id === 'far')!;
      expect(near.rank).toBe(1);
      expect(near.percentile).toBe(1);
      expect(far.rank).toBe(3);
      expect(far.percentile).toBe(0);
    });

    it('surfaces unplaceable items last with null fields, never dropping them', () => {
      expect(ranked).toHaveLength(4);
      const none = ranked.find((r) => r.item.id === 'none')!;
      expect(none.score).toBeNull();
      expect(none.rank).toBeNull();
      expect(none.percentile).toBeNull();
      expect(ranked[ranked.length - 1].item.id).toBe('none');
    });

    it('percentile is 1 for a single placeable item', () => {
      const single = rankByProximity(
        centroid,
        [{ id: 'x', v: [1, 0] as number[] | null }],
        (i) => i.v,
      );
      expect(single[0].rank).toBe(1);
      expect(single[0].percentile).toBe(1);
    });
  });
});
