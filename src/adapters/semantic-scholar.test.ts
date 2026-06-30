/**
 * Tests for Semantic Scholar adapter
 * Based on: RES-2026-01-22-002-semantic-scholar-api.md
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  searchSemanticScholar,
  getSemanticScholarPaper,
  getRelatedPapers,
  getRecommendationsFromLists,
  getPaperEmbeddings,
  getCitations,
  getReferences,
  toS2PaperId,
} from './semantic-scholar.js';

// Mock fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('semantic-scholar.ts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.SEMANTIC_SCHOLAR_API_KEY;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('searchSemanticScholar', () => {
    it('should search for papers by query', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          total: 100,
          offset: 0,
          data: [
            {
              paperId: 'abc123',
              title: 'On the Logic of Theory Change',
              authors: [{ name: 'Carlos Alchourrón' }, { name: 'Peter Gärdenfors' }],
              year: 1985,
              abstract: 'This paper proposes a formal framework...',
              citationCount: 5000,
              influentialCitationCount: 500,
              url: 'https://www.semanticscholar.org/paper/abc123',
              fieldsOfStudy: ['Philosophy', 'Computer Science'],
              openAccessPdf: { url: 'https://example.com/paper.pdf' },
              externalIds: { DOI: '10.2307/2026726' },
            },
          ],
        }),
      });

      const result = await searchSemanticScholar({ query: 'belief revision' });

      expect(mockFetch).toHaveBeenCalled();
      expect(result.papers).toHaveLength(1);
      expect(result.papers[0].id).toBe('abc123');
      expect(result.papers[0].title).toBe('On the Logic of Theory Change');
      expect(result.papers[0].authors).toContain('Carlos Alchourrón');
      expect(result.papers[0].citationCount).toBe(5000);
      expect(result.papers[0].doi).toBe('10.2307/2026726');
      expect(result.total).toBe(100);
    });

    it('should call correct API endpoint with fields parameter', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ total: 0, offset: 0, data: [] }),
      });

      await searchSemanticScholar({ query: 'test' });

      const callUrl = mockFetch.mock.calls[0][0];
      expect(callUrl).toContain('api.semanticscholar.org/graph/v1/paper/search');
      expect(callUrl).toContain('query=test');
      expect(callUrl).toContain('fields=');
    });

    it('should include API key header when available', async () => {
      process.env.SEMANTIC_SCHOLAR_API_KEY = 'test-key';

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ total: 0, offset: 0, data: [] }),
      });

      await searchSemanticScholar({ query: 'test' });

      const callOptions = mockFetch.mock.calls[0][1];
      expect(callOptions.headers['x-api-key']).toBe('test-key');
    });

    it('should filter by fieldsOfStudy when provided', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ total: 0, offset: 0, data: [] }),
      });

      await searchSemanticScholar({ query: 'test', fieldsOfStudy: 'Philosophy' });

      const callUrl = mockFetch.mock.calls[0][0];
      expect(callUrl).toContain('fieldsOfStudy=Philosophy');
    });

    it('should filter by year range when provided', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ total: 0, offset: 0, data: [] }),
      });

      await searchSemanticScholar({ query: 'test', yearFrom: 2020, yearTo: 2024 });

      const callUrl = mockFetch.mock.calls[0][0];
      expect(callUrl).toContain('year=2020-2024');
    });

    it('should filter by minCitationCount when provided', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ total: 0, offset: 0, data: [] }),
      });

      await searchSemanticScholar({ query: 'test', minCitationCount: 100 });

      const callUrl = mockFetch.mock.calls[0][0];
      expect(callUrl).toContain('minCitationCount=100');
    });

    it('should respect limit parameter (max 100)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ total: 0, offset: 0, data: [] }),
      });

      await searchSemanticScholar({ query: 'test', limit: 50 });

      const callUrl = mockFetch.mock.calls[0][0];
      expect(callUrl).toContain('limit=50');
    });

    it('should handle network errors gracefully', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      const result = await searchSemanticScholar({ query: 'test' });

      expect(result.papers).toEqual([]);
      expect(result.total).toBe(0);
      expect(result.error).toContain('Network error');
    });

    it('should handle rate limiting (429) after exhausting retries', async () => {
      // fetchWithRetry retries 429s, so the mock must return 429 for every attempt.
      // Fake timers fast-forward the exponential backoff sleeps.
      vi.useFakeTimers();
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: { get: () => null },
      });

      const promise = searchSemanticScholar({ query: 'test' });
      await vi.runAllTimersAsync();
      const result = await promise;
      vi.useRealTimers();

      expect(result.papers).toEqual([]);
      expect(result.error?.toLowerCase()).toContain('rate');
      // first attempt + 3 retries = 4 calls
      expect(mockFetch.mock.calls.length).toBe(4);
    });
  });

  describe('getSemanticScholarPaper', () => {
    it('should get paper by ID', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          paperId: 'abc123',
          title: 'Test Paper',
          authors: [{ name: 'Author One' }],
          year: 2020,
          abstract: 'Abstract text',
          citationCount: 100,
          influentialCitationCount: 10,
          referenceCount: 50,
          fieldsOfStudy: ['Philosophy', 'Computer Science'],
          url: 'https://www.semanticscholar.org/paper/abc123',
          openAccessPdf: { url: 'https://example.com/paper.pdf' },
          externalIds: { DOI: '10.1234/test' },
        }),
      });

      const { paper, error } = await getSemanticScholarPaper('abc123');

      expect(paper).toBeDefined();
      expect(error).toBeUndefined();
      expect(paper?.id).toBe('abc123');
      expect(paper?.citationCount).toBe(100);
      expect(paper?.influentialCitationCount).toBe(10);
      expect(paper?.fieldsOfStudy).toContain('Philosophy');
      expect(paper?.doi).toBe('10.1234/test');
    });

    it('should call correct API endpoint', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ paperId: 'test', title: 'Test' }),
      });

      await getSemanticScholarPaper('abc123');

      const callUrl = mockFetch.mock.calls[0][0];
      expect(callUrl).toContain('api.semanticscholar.org/graph/v1/paper/abc123');
      expect(callUrl).toContain('fields=');
    });

    it('should return a genuine null (no error) for a non-existent paper (404)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
      });

      const { paper, error } = await getSemanticScholarPaper('nonexistent');

      // 404 is a real not-found, NOT a retryable outage — it must not carry `error`.
      expect(paper).toBeNull();
      expect(error).toBeUndefined();
    });

    it('should carry an error (not a bare null) on a transient 429 outage', async () => {
      // A rate-limit must stay distinguishable from a genuine 404 so get_paper does
      // not report "paper not found" for what is actually a retryable outage (D-017).
      vi.useFakeTimers();
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: { get: () => null },
      });

      const promise = getSemanticScholarPaper('abc123');
      await vi.runAllTimersAsync();
      const { paper, error } = await promise;
      vi.useRealTimers();

      expect(paper).toBeNull();
      expect(error).toMatch(/HTTP 429/);
    });

    it('should carry an error on a transient 5xx outage', async () => {
      // 500 is treated as transient/retryable by the adapter but is NOT in
      // fetchWithRetry's retry set ([429,502,503,504]), so it returns immediately
      // (no backoff) — same trick the getRelatedPapers 5xx test uses.
      mockFetch.mockResolvedValue({ ok: false, status: 500 });

      const { paper, error } = await getSemanticScholarPaper('abc123');

      expect(paper).toBeNull();
      expect(error).toMatch(/HTTP 500/);
    });

    it('should carry an error on a network failure (not a genuine null)', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      const { paper, error } = await getSemanticScholarPaper('abc123');

      expect(paper).toBeNull();
      expect(error).toContain('Network error');
    });
  });

  describe('getRelatedPapers', () => {
    it('should get papers related to a given paper', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          recommendedPapers: [
            {
              paperId: 'related1',
              title: 'Related Paper 1',
              authors: [{ name: 'Author' }],
              year: 2021,
              citationCount: 50,
            },
            {
              paperId: 'related2',
              title: 'Related Paper 2',
              authors: [{ name: 'Author' }],
              year: 2022,
              citationCount: 30,
            },
          ],
        }),
      });

      const related = await getRelatedPapers('abc123');

      expect(related.papers).toHaveLength(2);
      expect(related.papers[0].id).toBe('related1');
      expect(related.papers[1].id).toBe('related2');
      expect(related.error).toBeUndefined();
    });

    it('should call recommendations API endpoint', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ recommendedPapers: [] }),
      });

      await getRelatedPapers('abc123', 10);

      const callUrl = mockFetch.mock.calls[0][0];
      expect(callUrl).toContain('api.semanticscholar.org/recommendations/v1/papers/abc123');
      expect(callUrl).toContain('limit=10');
    });

    it('should carry an error channel (not a bare empty list) on a network error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      const related = await getRelatedPapers('abc123');

      // A transient failure must stay distinguishable from a genuine empty result
      // so callers (e.g. the get_related category lens) don't dress it as "none".
      expect(related.papers).toEqual([]);
      expect(related.error).toMatch(/recommendations failed/i);
    });

    it('should carry an error channel on a transient (5xx) outage', async () => {
      // 500 is not in fetchWithRetry's retry set ([429,502,503,504]), so it
      // returns immediately (no backoff) yet is treated as transient/retryable.
      mockFetch.mockResolvedValue({ ok: false, status: 500 });

      const related = await getRelatedPapers('abc123');

      expect(related.papers).toEqual([]);
      expect(related.error).toMatch(/HTTP 500/);
    });

    it('should NOT label a permanent 404 as a retryable outage (codex)', async () => {
      // 404 = the id has no recommendations / is unknown — a genuine empty, not a
      // transient outage; it must not carry the retryable `error` channel.
      mockFetch.mockResolvedValue({ ok: false, status: 404 });

      const related = await getRelatedPapers('abc123');

      expect(related.papers).toEqual([]);
      expect(related.error).toBeUndefined();
    });
  });

  describe('getCitations', () => {
    it('should get papers that cite the given paper', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            {
              citingPaper: {
                paperId: 'citing1',
                title: 'Citing Paper 1',
                authors: [{ name: 'Author' }],
                year: 2023,
              },
            },
          ],
        }),
      });

      const { papers, error } = await getCitations('abc123');

      expect(error).toBeUndefined();
      expect(papers).toHaveLength(1);
      expect(papers[0].id).toBe('citing1');
      expect(papers[0].title).toBe('Citing Paper 1');
    });

    it('should call citations API endpoint', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [] }),
      });

      await getCitations('abc123', 50);

      const callUrl = mockFetch.mock.calls[0][0];
      expect(callUrl).toContain('api.semanticscholar.org/graph/v1/paper/abc123/citations');
      expect(callUrl).toContain('limit=50');
    });

    it('should carry an error (not a bare empty list) on a transient 429 outage', async () => {
      // A rate-limit must not be reported by get_citations as `count: 0` (a genuine
      // "no citations"). fetchWithRetry retries 429; fake timers skip the backoff.
      vi.useFakeTimers();
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: { get: () => null },
      });

      const promise = getCitations('abc123');
      await vi.runAllTimersAsync();
      const { papers, error } = await promise;
      vi.useRealTimers();

      expect(papers).toEqual([]);
      expect(error).toMatch(/HTTP 429/);
    });

    it('should NOT carry an error on a permanent 4xx (genuine empty)', async () => {
      mockFetch.mockResolvedValue({ ok: false, status: 404 });

      const { papers, error } = await getCitations('abc123');

      expect(papers).toEqual([]);
      expect(error).toBeUndefined();
    });

    it('should carry an error on a transient 5xx outage', async () => {
      // 500 is transient by the predicate but not in fetchWithRetry's retry set, so
      // it returns immediately (no backoff).
      mockFetch.mockResolvedValue({ ok: false, status: 500 });
      const { papers, error } = await getCitations('abc123');
      expect(papers).toEqual([]);
      expect(error).toMatch(/HTTP 500/);
    });

    it('should carry an error on a network failure (catch branch)', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network down'));
      const { papers, error } = await getCitations('abc123');
      expect(papers).toEqual([]);
      expect(error).toContain('Network down');
    });
  });

  describe('getReferences', () => {
    it('should get papers referenced by the given paper', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            {
              citedPaper: {
                paperId: 'ref1',
                title: 'Referenced Paper 1',
                authors: [{ name: 'Author' }],
                year: 1990,
              },
            },
          ],
        }),
      });

      const { papers, error } = await getReferences('abc123');

      expect(error).toBeUndefined();
      expect(papers).toHaveLength(1);
      expect(papers[0].id).toBe('ref1');
      expect(papers[0].title).toBe('Referenced Paper 1');
    });

    it('should call references API endpoint', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [] }),
      });

      await getReferences('abc123', 50);

      const callUrl = mockFetch.mock.calls[0][0];
      expect(callUrl).toContain('api.semanticscholar.org/graph/v1/paper/abc123/references');
      expect(callUrl).toContain('limit=50');
    });

    it('should carry an error (not a bare empty list) on a transient 429 outage', async () => {
      // A rate-limit must not be reported by get_references as `count: 0`.
      vi.useFakeTimers();
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: { get: () => null },
      });

      const promise = getReferences('abc123');
      await vi.runAllTimersAsync();
      const { papers, error } = await promise;
      vi.useRealTimers();

      expect(papers).toEqual([]);
      expect(error).toMatch(/HTTP 429/);
    });

    it('should NOT carry an error on a permanent 4xx (genuine empty)', async () => {
      mockFetch.mockResolvedValue({ ok: false, status: 404 });

      const { papers, error } = await getReferences('abc123');

      expect(papers).toEqual([]);
      expect(error).toBeUndefined();
    });

    it('should carry an error on a transient 5xx outage', async () => {
      // 500 is transient by the predicate but not in fetchWithRetry's retry set, so
      // it returns immediately (no backoff).
      mockFetch.mockResolvedValue({ ok: false, status: 500 });
      const { papers, error } = await getReferences('abc123');
      expect(papers).toEqual([]);
      expect(error).toMatch(/HTTP 500/);
    });

    it('should carry an error on a network failure (catch branch)', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network down'));
      const { papers, error } = await getReferences('abc123');
      expect(papers).toEqual([]);
      expect(error).toContain('Network down');
    });
  });
});

describe('getRecommendationsFromLists', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.SEMANTIC_SCHOLAR_API_KEY;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('POSTs positive ids and returns parsed recommendations', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        recommendedPapers: [
          {
            paperId: 'rec1',
            title: 'A Recommended Paper',
            authors: [{ name: 'Jane Doe' }],
            year: 2020,
            externalIds: { DOI: '10.1234/rec1' },
            openAccessPdf: { url: 'https://example.com/rec1.pdf' },
          },
        ],
      }),
    });

    const result = await getRecommendationsFromLists(['seedA', 'seedB'], [], 5);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toContain('api.semanticscholar.org/recommendations/v1/papers/');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body.positivePaperIds).toEqual(['seedA', 'seedB']);
    expect(body.negativePaperIds).toEqual([]);
    expect(result.error).toBeUndefined();
    expect(result.papers).toHaveLength(1);
    expect(result.papers[0].id).toBe('rec1');
    expect(result.papers[0].doi).toBe('10.1234/rec1');
    expect(result.papers[0].openAccessPdfUrl).toBe('https://example.com/rec1.pdf');
  });

  it('returns {papers:[]} for an empty seed list without calling the API', async () => {
    const result = await getRecommendationsFromLists([], [], 5);
    expect(result.papers).toEqual([]);
    expect(result.error).toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns a genuine empty (no error) on a permanent 4xx', async () => {
    // 404 is non-retryable → genuine empty; `recommend` must NOT report it as a
    // rate-limit. (A real keyless 429 would back off/retry — covered elsewhere.)
    mockFetch.mockResolvedValue({ ok: false, status: 404 });
    const result = await getRecommendationsFromLists(['seedA'], [], 5);
    expect(result.papers).toEqual([]);
    expect(result.error).toBeUndefined();
  });

  it('carries an error (not a bare empty) on a transient 5xx outage', async () => {
    // A rate-limit/outage must not be reported by `recommend` as "no recommendations"
    // (D-017, review F-δ). 500 is transient but returns immediately (no backoff).
    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    const result = await getRecommendationsFromLists(['seedA'], [], 5);
    expect(result.papers).toEqual([]);
    expect(result.error).toMatch(/HTTP 500/);
  });
});

describe('toS2PaperId', () => {
  it('prefixes a bare DOI with DOI:', () => {
    expect(toS2PaperId('10.18653/v1/N18-3011')).toBe('DOI:10.18653/v1/N18-3011');
  });

  it('strips a doi.org URL down to the canonical DOI: form', () => {
    expect(toS2PaperId('https://doi.org/10.1007/s11019-014-9560-2')).toBe(
      'DOI:10.1007/s11019-014-9560-2',
    );
    expect(toS2PaperId('http://dx.doi.org/10.1007/s11019-014-9560-2')).toBe(
      'DOI:10.1007/s11019-014-9560-2',
    );
  });

  it('passes non-DOI ids through unchanged', () => {
    expect(toS2PaperId('649def34f8be52c8b66281af98ae884c09aef38b')).toBe(
      '649def34f8be52c8b66281af98ae884c09aef38b',
    );
    expect(toS2PaperId('ARXIV:2106.15928')).toBe('ARXIV:2106.15928');
    expect(toS2PaperId('VAROAT')).toBe('VAROAT'); // PhilArchive-style code
  });

  it('trims surrounding whitespace', () => {
    expect(toS2PaperId('  10.1234/abc  ')).toBe('DOI:10.1234/abc');
  });

  it('prefixes bare arXiv ids with ARXIV: (S2 404s on the bare form)', () => {
    expect(toS2PaperId('1706.03762')).toBe('ARXIV:1706.03762'); // new-style
    expect(toS2PaperId('2106.15928v2')).toBe('ARXIV:2106.15928v2'); // with version
    expect(toS2PaperId('hep-th/9901001')).toBe('ARXIV:hep-th/9901001'); // legacy
    expect(toS2PaperId('math.GT/0309136')).toBe('ARXIV:math.GT/0309136'); // legacy + subclass
  });

  it('does not mistake an already-prefixed arXiv id or a DOI for a bare arXiv id', () => {
    expect(toS2PaperId('ARXIV:1706.03762')).toBe('ARXIV:1706.03762'); // unchanged
    expect(toS2PaperId('10.1234/5678')).toBe('DOI:10.1234/5678'); // DOI wins, not arXiv
  });
});

describe('s2Fetch retry throttling', () => {
  const prevInterval = process.env.SEMANTIC_SCHOLAR_MIN_INTERVAL_MS;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (prevInterval === undefined) delete process.env.SEMANTIC_SCHOLAR_MIN_INTERVAL_MS;
    else process.env.SEMANTIC_SCHOLAR_MIN_INTERVAL_MS = prevInterval;
  });

  it('spaces a within-slot retry by at least the configured throttle interval', async () => {
    // A 5xx retry happens INSIDE one limiter slot via fetchWithRetry, so the
    // limiter alone cannot keep it under the cumulative 1 req/s budget — s2Fetch
    // must floor fetchWithRetry's backoff at the interval. Use a small interval
    // (real timers) so the test stays fast while still proving the floor.
    process.env.SEMANTIC_SCHOLAR_MIN_INTERVAL_MS = '60';
    const callTimes: number[] = [];
    mockFetch.mockImplementation(async () => {
      callTimes.push(Date.now());
      if (callTimes.length === 1) {
        return {
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          headers: { get: () => null }, // no Retry-After → backoff governs
        };
      }
      return { ok: true, json: async () => ({ paperId: 'x', title: 'X' }) };
    });

    const { paper } = await getSemanticScholarPaper('x');

    expect(paper?.id).toBe('x');
    expect(callTimes).toHaveLength(2); // initial 503 + one retry
    expect(callTimes[1] - callTimes[0]).toBeGreaterThanOrEqual(60);
  });
});

describe('getPaperEmbeddings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.SEMANTIC_SCHOLAR_API_KEY;
  });

  it('maps each id to its SPECTER2 vector and the coverage hole to null, never dropping ids', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { paperId: 'p1', embedding: { model: 'specter_v2', vector: [0.1, 0.2, 0.3] } },
        null, // S2 has no embedding for this paper (the ~18-35% coverage hole)
        { paperId: 'p3', embedding: { model: 'specter_v2', vector: [0.4, 0.5, 0.6] } },
      ],
    });

    const out = await getPaperEmbeddings(['p1', 'p2', 'p3']);

    expect(out.size).toBe(3);
    expect(out.get('p1')).toEqual([0.1, 0.2, 0.3]);
    expect(out.get('p2')).toBeNull();
    expect(out.get('p3')).toEqual([0.4, 0.5, 0.6]);
  });

  it('POSTs to the batch endpoint with the embedding field and an ids body', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [null] });

    await getPaperEmbeddings(['x']);

    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toContain('/paper/batch');
    expect(String(url)).toContain('fields=embedding.specter_v2');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ ids: ['x'] });
  });

  it('leaves a failed chunk ABSENT (not null) so a fetch failure is distinguishable from a coverage hole', async () => {
    // 404 is non-retryable → exercises the `!response.ok` branch directly (a 429
    // would back off/retry into a different mock, per the search tests' pattern).
    mockFetch.mockResolvedValue({ ok: false, status: 404 });

    const out = await getPaperEmbeddings(['a', 'b']);

    // absent (fetch failed) — NOT present-with-null (which means "no embedding exists")
    expect(out.has('a')).toBe(false);
    expect(out.has('b')).toBe(false);
    expect(out.get('a')).toBeUndefined();
  });

  it('treats an empty or missing vector as null', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { paperId: 'p1', embedding: { model: 'specter_v2', vector: [] } },
        { paperId: 'p2', embedding: null },
      ],
    });

    const out = await getPaperEmbeddings(['p1', 'p2']);

    expect(out.get('p1')).toBeNull();
    expect(out.get('p2')).toBeNull();
  });

  it('chunks more than 500 ids into separate batch requests', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `id${i}`);
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () =>
          ids.slice(0, 500).map((id) => ({ paperId: id, embedding: { vector: [1] } })),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ids.slice(500).map((id) => ({ paperId: id, embedding: { vector: [2] } })),
      });

    const out = await getPaperEmbeddings(ids);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(out.size).toBe(501);
    expect(out.get('id0')).toEqual([1]);
    expect(out.get('id500')).toEqual([2]);
  });
});
