/**
 * Tests for the PhilPapers taxonomy adapter.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';

vi.mock('fs');

import {
  getTopLevelCategories,
  getChildCategories,
  getCategoryById,
  getCategoryDepth,
  findCategories,
  getTaxonomyStats,
  resetTaxonomyCache,
} from './taxonomy.js';

const SAMPLE = [
  ['Metaphysics and Epistemology', 10, '1', 1],
  ['Value Theory', 20, '1', 1],
  ['Epistemology', 11, '10', 10],
  ['Metaphysics', 13, '10', 10],
  ['Philosophy of Mind', 16, '10', 10],
  ['Metaphysics of Mind', 19, '13,16', 16], // multiple parents (DAG)
];

describe('taxonomy.ts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(SAMPLE));
    resetTaxonomyCache();
  });

  it('returns top-level categories (children of root id "1")', () => {
    const top = getTopLevelCategories();
    expect(top.map((c) => c.name)).toEqual(['Metaphysics and Epistemology', 'Value Theory']);
  });

  it('computes childCount', () => {
    const me = getTopLevelCategories().find((c) => c.id === '10');
    expect(me?.childCount).toBe(3); // Epistemology, Metaphysics, Philosophy of Mind
  });

  it('lists children of a category', () => {
    const children = getChildCategories('10').map((c) => c.name);
    expect(children).toEqual(['Epistemology', 'Metaphysics', 'Philosophy of Mind']);
  });

  it('supports multiple parents (DAG): a node is a child of each parent', () => {
    expect(getChildCategories('13').map((c) => c.id)).toContain('19');
    expect(getChildCategories('16').map((c) => c.id)).toContain('19');
    expect(getCategoryById('19')?.parentIds).toEqual(['13', '16']);
  });

  it('finds categories by name substring', () => {
    const found = findCategories('mind').map((c) => c.name);
    expect(found).toContain('Philosophy of Mind');
    expect(found).toContain('Metaphysics of Mind');
  });

  it('reports stats', () => {
    expect(getTaxonomyStats().totalCategories).toBe(SAMPLE.length);
  });

  it('returns null for an unknown id', () => {
    expect(getCategoryById('99999')).toBeNull();
  });

  it('computes category depth (shortest path below root): top-level=1, subfield=2, leaf=3', () => {
    expect(getCategoryDepth('10')).toBe(1); // top-level area
    expect(getCategoryDepth('11')).toBe(2); // subfield
    expect(getCategoryDepth('19')).toBe(3); // DAG leaf, parents at depth 2
  });

  it('depth of root is 0 and of an unknown id is -1', () => {
    expect(getCategoryDepth('1')).toBe(0);
    expect(getCategoryDepth('99999')).toBe(-1);
  });
});
