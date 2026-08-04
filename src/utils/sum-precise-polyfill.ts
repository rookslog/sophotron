/**
 * Side-effect polyfill for `Math.sumPrecise` (TC39 proposal), installed only
 * when the host lacks it.
 *
 * WHY A GLOBAL IS MUTATED HERE — measured 2026-08-04 while bumping unpdf
 * 1.6.2 → 1.8.0. unpdf 1.8.0's bundled pdf.js reaches a `Math.sumPrecise` call
 * on the text-extraction path (the font glyph-table sizing code). The builtin
 * is absent by default on every Node this package supports: 22.23.2 (V8 12.4),
 * 24.19.0 (V8 13.6) and 26.5.0 (V8 14.6, where it exists only under
 * `--harmony`). pdf.js catches the resulting TypeError, warns to stderr, and
 * CONTINUES — silently dropping characters from the extracted text. Extraction
 * never fails, so a degraded result comes back looking complete.
 *
 * Measured effect on Node 22 across five arXiv PDFs run through
 * `fetchAndStorePdf`: three lost text (77, 80 and 108 characters), two were
 * identical. The dropped glyphs were `·` `∗` `−` `×` `±`, Greek `α β π ϵ` and
 * acute accents — precisely the notation a philosophy-paper extractor exists to
 * preserve. With this polyfill installed all five match the 1.6.2 baseline
 * exactly in length and character content (zero glyphs dropped), which is what
 * pins the cause. The output is not byte-identical to 1.6.2: 1.8.0 renders a
 * soft line-wrap as `\n` where 1.6.2 emitted a space. That is an unrelated and
 * benign pdf.js text-layer change, not something this polyfill addresses.
 *
 * Note it is *reaching* the call that matters, not containing it: the string
 * occurs ~18/18/17 times in the minified bundles of 1.6.2/1.7.0/1.8.0, yet a
 * real extraction on Node 22 emits 33 warnings on 1.8.0 and none on the others.
 *
 * DELETE THIS MODULE when the minimum supported Node's V8 ships `sumPrecise`
 * enabled by default — test `typeof Math.sumPrecise` on the floor named by
 * `engines.node`. The guard below already makes it a no-op on such a runtime,
 * so removal is safe whenever that is true.
 *
 * FIDELITY LIMITS — this is Neumaier (Kahan–Babuška) compensated summation, not
 * the correctly-rounded exact sum the TC39 proposal specifies. It is far more
 * accurate than a naive reduce (it recovers `[1e100, 1, -1e100] → 1`, which a
 * naive fold rounds to 0) but is not guaranteed correctly-rounded in every
 * case, and it does not reproduce the proposal's `-0`-preserving behavior for
 * an all-`-0` input or its TypeError on non-numeric elements. Sufficient for
 * pdf.js's use (summing byte lengths and glyph sizes); revisit before relying
 * on it for anything numerically load-bearing.
 */

/** Neumaier compensated summation; returns `-0` for an empty iterable. */
function sumPrecise(values: Iterable<number>): number {
  let sum = 0;
  let compensation = 0;
  let seen = false;

  for (const value of values) {
    seen = true;
    const next = sum + value;
    // Accumulate the low-order bits lost to rounding, taking the larger
    // magnitude as the reference so the subtraction is exact.
    compensation += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }

  if (!seen) return -0;
  // An infinite or NaN running total makes the compensation meaningless (and
  // would turn ±Infinity into NaN), so hand back the total unadjusted.
  if (!Number.isFinite(sum)) return sum;
  return sum + compensation;
}

if (typeof (Math as { sumPrecise?: unknown }).sumPrecise !== 'function') {
  Object.defineProperty(Math, 'sumPrecise', {
    value: sumPrecise,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

export { sumPrecise as neumaierSum };
