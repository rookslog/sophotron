import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('../adapters/taxonomy.js', () => ({
  getCategoryById: vi.fn(),
  getCategoryDepth: vi.fn(),
}));
vi.mock('../adapters/semantic-scholar.js', () => ({
  searchSemanticScholar: vi.fn(),
  getPaperEmbeddings: vi.fn(),
}));

import { getCategoryById, getCategoryDepth } from '../adapters/taxonomy.js';
import { searchSemanticScholar, getPaperEmbeddings } from '../adapters/semantic-scholar.js';
import {
  buildCentroid,
  getCategoryCentroid,
  categoryLens,
  categoryRegionPapers,
  activeVector,
  resetCentroidCache,
} from './taxonomy-bridge.js';

const mockCat = vi.mocked(getCategoryById);
const mockDepth = vi.mocked(getCategoryDepth);
const mockSearch = vi.mocked(searchSemanticScholar);
const mockEmb = vi.mocked(getPaperEmbeddings);

function searchResult(ids: string[]) {
  return {
    papers: ids.map((id) => ({ id, title: id, authors: [] })),
    total: ids.length,
    offset: 0,
  };
}
function embeddings(entries: Array<[string, number[] | null]>) {
  return new Map<string, number[] | null>(entries);
}

beforeEach(() => {
  vi.clearAllMocks();
  // isolate the centroid cache to a throwaway dir per test
  process.env.SOPHOTRON_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sophotron-centroids-'));
  resetCentroidCache();
});

describe('taxonomy-bridge buildCentroid', () => {
  it('builds a name-bootstrap centroid and labels a distinct (depth<=2) category reliable', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValue(searchResult(['p1', 'p2', 'p3', 'p4', 'p5']));
    mockEmb.mockResolvedValue(
      embeddings([
        ['p1', [1, 0]],
        ['p2', [0, 1]],
        ['p3', [1, 0]],
        ['p4', [0, 1]],
        ['p5', null], // coverage hole
      ]),
    );

    const c = await buildCentroid('11');

    expect(c).not.toBeNull();
    expect(c!.nameSeedVector).toEqual([0.5, 0.5]); // mean of the 4 embedded seeds
    expect(c!.coverage).toEqual({ embedded: 4, requested: 5 });
    expect(c!.confidence).toBe('distinct');
    expect(c!.seedType).toBe('name');
    expect(c!.anchorVector).toBeNull();
    expect(activeVector(c!)).toEqual([0.5, 0.5]);
    // search must be restricted to Philosophy so non-philosophy hits can't poison the centroid
    expect(mockSearch.mock.calls[0][0]).toMatchObject({
      query: 'Epistemology',
      fieldsOfStudy: 'Philosophy',
    });
  });

  it('serves a deep (depth>2) category but flags it low-confidence', async () => {
    mockCat.mockReturnValue({
      id: '19',
      name: 'Collective Epistemology',
      parentIds: ['13', '16'],
      childCount: 0,
    });
    mockDepth.mockReturnValue(4);
    mockSearch.mockResolvedValue(searchResult(['a', 'b']));
    mockEmb.mockResolvedValue(
      embeddings([
        ['a', [1, 0]],
        ['b', [1, 0]],
      ]),
    );

    const c = await buildCentroid('19');

    expect(c!.confidence).toBe('low');
    expect(c!.caveat).toMatch(/UNVALIDATED/);
    expect(c!.nameSeedVector).toEqual([1, 0]);
  });

  it('returns null for an unknown category and never hits the network', async () => {
    mockCat.mockReturnValue(null);
    expect(await buildCentroid('999')).toBeNull();
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('returns null when no seed resolves to an embedding (coverage hole)', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'X', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValue(searchResult(['p1']));
    mockEmb.mockResolvedValue(embeddings([['p1', null]]));
    expect(await buildCentroid('11')).toBeNull();
  });

  it('returns null when the name search finds nothing (no embed call)', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'X', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValue(searchResult([]));
    expect(await buildCentroid('11')).toBeNull();
    expect(mockEmb).not.toHaveBeenCalled();
  });

  it('sets diag.unavailable on a seed-search failure, but not on a genuine empty result', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'X', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);

    // seed search 429 → null + diag.unavailable (transient)
    mockSearch.mockResolvedValueOnce({ papers: [], total: 0, offset: 0, error: 'Rate limit.' });
    const diag1: { unavailable?: string } = {};
    expect(await buildCentroid('11', {}, diag1)).toBeNull();
    expect(diag1.unavailable).toMatch(/Rate limit/);

    // genuine empty result (no error) → null with NO unavailable (permanent)
    mockSearch.mockResolvedValueOnce(searchResult([]));
    const diag2: { unavailable?: string } = {};
    expect(await buildCentroid('11', {}, diag2)).toBeNull();
    expect(diag2.unavailable).toBeUndefined();
  });

  it('flags a "*, Misc" catch-all bucket low-confidence even at a coarse depth (codex)', async () => {
    // A residual misc bucket at depth 1 would get "distinct" from the depth gate
    // alone — but a grab-bag name has no coherent region, so it must be "low".
    mockCat.mockReturnValue({ id: '4', name: 'Philosophy, Misc', parentIds: ['1'], childCount: 0 });
    mockDepth.mockReturnValue(1);
    // 3 embedded seeds so the control below clears the seed floor (the misc bucket
    // is `low` via its name, before the floor is even consulted).
    mockSearch.mockResolvedValue(searchResult(['s1', 's2', 's3']));
    mockEmb.mockResolvedValue(
      embeddings([
        ['s1', [1, 0]],
        ['s2', [1, 0]],
        ['s3', [1, 0]],
      ]),
    );
    const c = await buildCentroid('4');
    expect(c!.confidence).toBe('low');
    expect(c!.caveat).toMatch(/miscellaneous|catch-all/i);

    // A non-misc coarse category at the same depth stays "distinct" (control).
    mockCat.mockReturnValue({ id: '5', name: 'Epistemology', parentIds: ['1'], childCount: 0 });
    const c2 = await buildCentroid('5');
    expect(c2!.confidence).toBe('distinct');
  });

  it('flags a THIN centroid (< min embedded seeds) low even for a coarse, well-named category (honesty sweep)', async () => {
    // Coarse depth + coherent name, but only 2 embedded seeds — a point, not a
    // region. The depth gate alone would call it distinct; the seed floor must not.
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValue(searchResult(['s1', 's2']));
    mockEmb.mockResolvedValue(
      embeddings([
        ['s1', [1, 0]],
        ['s2', [1, 0]],
      ]),
    );
    const c = await buildCentroid('11');
    expect(c!.confidence).toBe('low');
    expect(c!.caveat).toMatch(/too few|embedded seed/i);
  });

  it('flags structural / format buckets (e.g. "General Works") low even at a coarse depth (honesty sweep)', async () => {
    // A non-"Misc" but non-topical container name — uninformative, so `low`
    // regardless of depth or seed count.
    mockCat.mockReturnValue({ id: '6854', name: 'General Works', parentIds: ['1'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValue(searchResult(['s1', 's2', 's3']));
    mockEmb.mockResolvedValue(
      embeddings([
        ['s1', [1, 0]],
        ['s2', [1, 0]],
        ['s3', [1, 0]],
      ]),
    );
    const c = await buildCentroid('6854');
    expect(c!.confidence).toBe('low');
    expect(c!.caveat).toMatch(/miscellaneous|structural|catch-all/i);
  });

  it('computes cohesion as the mean seed→centroid cosine', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'X', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValue(searchResult(['a', 'b']));
    mockEmb.mockResolvedValue(
      embeddings([
        ['a', [1, 0]],
        ['b', [1, 0]], // identical → cohesion 1
      ]),
    );
    const c = await buildCentroid('11');
    expect(c!.cohesion).toBeCloseTo(1);
  });

  it('throws for the unimplemented hybrid/oai corpus seam', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'X', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    await expect(buildCentroid('11', { corpus: 'hybrid' })).rejects.toThrow(/exploration seam/);
  });
});

// Embedding mock keyed by id, so the SAME mock serves both the centroid build
// (seed ids) and the downstream rerank (result-set / candidate ids). Every
// requested id lands in the map (present-with-null = a genuine coverage hole).
function embedByVectors(vectors: Record<string, number[] | null>) {
  return async (ids: string[]) =>
    new Map<string, number[] | null>(ids.map((id) => [id, vectors[id] ?? null]));
}
// Simulates a failed embedding batch: every id ABSENT from the map (fetch
// failure), as distinct from present-with-null (no embedding exists).
const embedFetchFailed = async () => new Map<string, number[] | null>();
function richSearchResult(
  papers: Array<{ id: string; influentialCitationCount?: number; citationCount?: number }>,
) {
  return {
    papers: papers.map((p) => ({
      id: p.id,
      title: p.id,
      authors: [],
      influentialCitationCount: p.influentialCitationCount,
      citationCount: p.citationCount,
    })),
    total: papers.length,
    offset: 0,
  };
}

describe('taxonomy-bridge categoryLens', () => {
  it('reranks into nearer/farther/unplaceable tiers and surfaces unplaceable papers last', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    // centroid seeds → [1,0]; result set: r1 closest, r2 farther, r3 unplaceable
    mockSearch.mockResolvedValue(searchResult(['s1', 's2', 's3']));
    mockEmb.mockImplementation(
      embedByVectors({ s1: [1, 0], s2: [1, 0], s3: [1, 0], r1: [1, 0], r2: [0, 1], r3: null }),
    );

    const papers = [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }];
    const lens = await categoryLens('11', papers, (p) => p.id);

    expect(lens).not.toBeNull();
    expect(lens!.confidence).toBe('distinct');
    expect(lens!.category).toMatchObject({ id: '11', name: 'Epistemology', depth: 2 });
    expect(lens!.coverage).toEqual({ embedded: 2, considered: 3 });

    const tier = (t: string) => lens!.placed.filter((p) => p.tier === t).map((p) => p.paper.id);
    // placeableCount=2 → half=1 → only the closest (r1) is "nearer"; r2 lower-half "farther"
    expect(tier('nearer')).toEqual(['r1']);
    expect(tier('farther')).toEqual(['r2']);
    expect(tier('unplaceable')).toEqual(['r3']);
    // unplaceable r3 is last, with null proximity — never dropped
    const last = lens!.placed[lens!.placed.length - 1];
    expect(last.paper.id).toBe('r3');
    expect(last.tier).toBe('unplaceable');
    expect(last.rank).toBeNull();
    expect(last.percentile).toBeNull();
  });

  it('returns null for an unknown category (no centroid to rank against)', async () => {
    mockCat.mockReturnValue(null);
    const lens = await categoryLens('999', [{ id: 'r1' }], (p) => p.id);
    expect(lens).toBeNull();
  });

  it('flags a deep (depth>2) category low-confidence in the lens', async () => {
    mockCat.mockReturnValue({
      id: '19',
      name: 'Collective Epistemology',
      parentIds: ['13'],
      childCount: 0,
    });
    mockDepth.mockReturnValue(4);
    mockSearch.mockResolvedValue(searchResult(['s1']));
    mockEmb.mockImplementation(embedByVectors({ s1: [1, 0], r1: [1, 0] }));

    const lens = await categoryLens('19', [{ id: 'r1' }], (p) => p.id);
    expect(lens!.confidence).toBe('low');
    expect(lens!.caveat).toMatch(/UNVALIDATED/);
  });

  it('threads diag.unavailable on a cold transient seed failure, but not on a permanent miss (codex finding 3)', async () => {
    // Cold centroid (cache empty) + rate-limited seed search → null lens, BUT
    // diag.unavailable set so the caller reports "retryable", not "no region".
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValueOnce({ papers: [], total: 0, offset: 0, error: 'Rate limit.' });
    const diag1: { unavailable?: string } = {};
    const lens1 = await categoryLens('11', [{ id: 'r1' }], (p) => p.id, {}, diag1);
    expect(lens1).toBeNull();
    expect(diag1.unavailable).toMatch(/Rate limit/);

    // Permanent miss (unknown category) → null lens with NO unavailable.
    mockCat.mockReturnValue(null);
    const diag2: { unavailable?: string } = {};
    const lens2 = await categoryLens('999', [{ id: 'r1' }], (p) => p.id, {}, diag2);
    expect(lens2).toBeNull();
    expect(diag2.unavailable).toBeUndefined();
  });

  it('skips the lens + sets diag.unavailable when the RESULT-SET embedding batch fails, but not on a genuine coverage hole (codex finding 4)', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValue(searchResult(['s1']));

    // Cold build (1st embed call) succeeds + caches centroid '11'; result-set
    // batch (2nd call) FAILS → every result id ABSENT → skip lens, report retryable.
    mockEmb.mockResolvedValueOnce(embeddings([['s1', [1, 0]]])).mockResolvedValueOnce(new Map());
    const diag1: { unavailable?: string } = {};
    const lens1 = await categoryLens('11', [{ id: 'r1' }, { id: 'r2' }], (p) => p.id, {}, diag1);
    expect(lens1).toBeNull();
    expect(diag1.unavailable).toMatch(/embeddings were unavailable/i);

    // Centroid '11' is now WARM (cached above) → this call makes only the
    // result-set embed call. A genuine coverage hole (id PRESENT-with-null) is
    // NOT an outage: the lens still returns, paper unplaceable, no unavailable.
    mockEmb.mockResolvedValueOnce(embeddings([['r1', null]]));
    const diag2: { unavailable?: string } = {};
    const lens2 = await categoryLens('11', [{ id: 'r1' }], (p) => p.id, {}, diag2);
    expect(lens2).not.toBeNull();
    expect(lens2!.coverage).toEqual({ embedded: 0, considered: 1 });
    expect(diag2.unavailable).toBeUndefined();
  });
});

describe('taxonomy-bridge categoryRegionPapers', () => {
  it('returns embeddable candidates ranked by influence, with coverage and proximity', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    // c4 has no embedding → excluded from the region but counted in coverage.candidates
    mockSearch.mockResolvedValue(
      richSearchResult([
        { id: 'c1', influentialCitationCount: 10 },
        { id: 'c2', influentialCitationCount: 50 },
        { id: 'c3', influentialCitationCount: 5 },
        { id: 'c4', influentialCitationCount: 99 },
      ]),
    );
    mockEmb.mockImplementation(embedByVectors({ c1: [1, 0], c2: [1, 0], c3: [0, 1], c4: null }));

    const region = await categoryRegionPapers('11', { limit: 10 });

    expect(region).not.toBeNull();
    expect(region!.confidence).toBe('distinct');
    expect(region!.unavailable).toBeUndefined();
    // c4 unplaceable → not a region member, but surfaced in coverage
    expect(region!.coverage).toEqual({ embedded: 3, considered: 4 });
    expect(region!.papers.map((p) => p.id)).not.toContain('c4');
    // ranked by influentialCitationCount desc among placeable
    expect(region!.papers.map((p) => p.id)).toEqual(['c2', 'c1', 'c3']);
    expect(region!.papers[0]).toMatchObject({ influentialCitationCount: 50 });
    expect(region!.papers[0].rank).not.toBeNull();
  });

  it('respects the limit after the coverage hole is removed', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValue(
      richSearchResult([
        { id: 'c1', influentialCitationCount: 10 },
        { id: 'c2', influentialCitationCount: 50 },
        { id: 'c3', influentialCitationCount: 5 },
      ]),
    );
    mockEmb.mockImplementation(embedByVectors({ c1: [1, 0], c2: [1, 0], c3: [1, 0] }));

    const region = await categoryRegionPapers('11', { limit: 2 });
    expect(region!.papers.map((p) => p.id)).toEqual(['c2', 'c1']);
  });

  it('returns null for an unknown category', async () => {
    mockCat.mockReturnValue(null);
    expect(await categoryRegionPapers('999')).toBeNull();
  });

  it('reports unavailable (not a confident empty region) when the candidate search fails on a warm centroid', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    // 1st search builds the centroid OK; 2nd (the candidate search) hits a 429.
    mockSearch
      .mockResolvedValueOnce(richSearchResult([{ id: 'c1', influentialCitationCount: 10 }]))
      .mockResolvedValue({ papers: [], total: 0, offset: 0, error: 'Rate limit exceeded.' });
    mockEmb.mockImplementation(embedByVectors({ c1: [1, 0] }));

    const region = await categoryRegionPapers('11', { limit: 10 });
    expect(region).not.toBeNull();
    expect(region!.papers).toEqual([]);
    expect(region!.coverage).toEqual({ embedded: 0, considered: 0 });
    expect(region!.unavailable).toMatch(/Rate limit/);
  });

  it('reports unavailable when the candidate EMBEDDING batch fails (codex finding 1)', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    // both searches succeed (centroid + candidates); the candidate embedding
    // batch fails entirely (every id absent), distinct from a coverage hole.
    mockSearch
      .mockResolvedValueOnce(richSearchResult([{ id: 'c1', influentialCitationCount: 10 }]))
      .mockResolvedValue(
        richSearchResult([
          { id: 'c1', influentialCitationCount: 10 },
          { id: 'c2', influentialCitationCount: 5 },
        ]),
      );
    mockEmb
      .mockImplementationOnce(embedByVectors({ c1: [1, 0] })) // centroid build OK
      .mockImplementation(embedFetchFailed); // candidate embeddings fetch-fail (absent)

    const region = await categoryRegionPapers('11', { limit: 10 });
    expect(region).not.toBeNull();
    expect(region!.papers).toEqual([]);
    expect(region!.coverage).toEqual({ embedded: 0, considered: 2 });
    expect(region!.unavailable).toMatch(/embeddings were unavailable/);
  });

  it('reports unavailable (not unknown/coverage-hole) when the cold seed search fails (codex finding 2)', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    // The very first (seed) search 429s on a cold centroid.
    mockSearch.mockResolvedValue({
      papers: [],
      total: 0,
      offset: 0,
      error: 'Rate limit exceeded.',
    });

    const region = await categoryRegionPapers('11', { limit: 10 });
    expect(region).not.toBeNull();
    expect(region!.unavailable).toMatch(/Rate limit/);
    expect(region!.papers).toEqual([]);
    expect(region!.confidence).toBe('distinct'); // depth-2 known category, not "unknown"
  });
});

describe('taxonomy-bridge getCategoryCentroid (cache)', () => {
  it('builds on first touch, then serves from the persisted cache without rebuilding', async () => {
    mockCat.mockReturnValue({ id: '11', name: 'Epistemology', parentIds: ['10'], childCount: 0 });
    mockDepth.mockReturnValue(2);
    mockSearch.mockResolvedValue(searchResult(['p1']));
    mockEmb.mockResolvedValue(embeddings([['p1', [1, 0]]]));

    const first = await getCategoryCentroid('11');
    expect(first).not.toBeNull();
    expect(mockSearch).toHaveBeenCalledTimes(1);

    // drop the in-memory cache → forces a disk reload, proving atomic persistence
    resetCentroidCache();
    const second = await getCategoryCentroid('11');
    expect(second!.categoryId).toBe('11');
    expect(mockSearch).toHaveBeenCalledTimes(1); // still 1 — served from the disk cache
  });
});
