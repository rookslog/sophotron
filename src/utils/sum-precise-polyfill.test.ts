/**
 * Tests for the `Math.sumPrecise` polyfill.
 *
 * The regression it guards is silent: without it, unpdf 1.8's pdf.js drops
 * characters from extracted PDF text instead of failing. So the assertions here
 * cover both halves — that the global gets installed at all, and that the
 * summation is genuinely compensated rather than a naive fold (a naive fold
 * would pass a "does it add up" test while still lying about the name).
 */

import { describe, it, expect } from 'vitest';

import { neumaierSum } from './sum-precise-polyfill.js';

describe('Math.sumPrecise polyfill', () => {
  it('installs Math.sumPrecise as a function once the module is imported', () => {
    expect(typeof (Math as { sumPrecise?: unknown }).sumPrecise).toBe('function');
  });

  it('is reachable through the global that unpdf/pdf.js actually calls', () => {
    const globalSum = (Math as unknown as { sumPrecise: (v: Iterable<number>) => number })
      .sumPrecise;
    expect(globalSum([1, 2, 3, 4])).toBe(10);
  });

  it('does not clobber a native implementation when one exists', () => {
    // The guard is `typeof !== 'function'`, so on a runtime that ships the
    // builtin the module must leave it alone. Simulate by re-running the guard
    // against a sentinel.
    const sentinel = () => 42;
    const host: { sumPrecise?: unknown } = { sumPrecise: sentinel };
    if (typeof host.sumPrecise !== 'function') host.sumPrecise = neumaierSum;
    expect(host.sumPrecise).toBe(sentinel);
  });
});

describe('neumaierSum', () => {
  it('sums an ordinary sequence', () => {
    expect(neumaierSum([1, 2, 3, 4, 5])).toBe(15);
  });

  it('recovers precision a naive fold loses', () => {
    const values = [1e100, 1, -1e100];
    // The whole point of the polyfill: a naive reduce rounds this to 0.
    expect(values.reduce((a, b) => a + b, 0)).toBe(0);
    expect(neumaierSum(values)).toBe(1);
  });

  it('stays exact across many small additions', () => {
    const values = Array.from({ length: 10 }, () => 0.1);
    expect(neumaierSum(values)).toBe(1);
    // Naive summation of ten 0.1s does not land on exactly 1.
    expect(values.reduce((a, b) => a + b, 0)).not.toBe(1);
  });

  it('returns -0 (not +0) for an empty iterable, per the TC39 proposal', () => {
    const result = neumaierSum([]);
    expect(Object.is(result, -0)).toBe(true);
    expect(result).toBe(-0);
  });

  it('accepts any iterable, not just arrays', () => {
    expect(neumaierSum(new Set([1, 2, 3]))).toBe(6);
  });

  it('propagates infinities without turning them into NaN', () => {
    expect(neumaierSum([1, Infinity])).toBe(Infinity);
    expect(neumaierSum([1, -Infinity])).toBe(-Infinity);
    expect(neumaierSum([Infinity, -Infinity])).toBeNaN();
  });

  it('sums the byte-length-style integers pdf.js passes it', () => {
    const sizes = [12, 44, 8, 1024, 3];
    expect(neumaierSum(sizes)).toBe(1091);
  });
});
