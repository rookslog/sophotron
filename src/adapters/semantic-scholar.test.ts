/**
 * Tests for Semantic Scholar adapter
 * Based on: RES-2026-01-22-002-semantic-scholar-api.md
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  searchSemanticScholar,
  getSemanticScholarPaper,
  getRelatedPapers,
  getCitations,
  getReferences,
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
              tldr: { text: 'A framework for belief revision.' },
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
      expect(result.papers[0].tldr).toBe('A framework for belief revision.');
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
          tldr: { text: 'Paper summary' },
          openAccessPdf: { url: 'https://example.com/paper.pdf' },
          externalIds: { DOI: '10.1234/test' },
        }),
      });

      const paper = await getSemanticScholarPaper('abc123');

      expect(paper).toBeDefined();
      expect(paper?.id).toBe('abc123');
      expect(paper?.citationCount).toBe(100);
      expect(paper?.influentialCitationCount).toBe(10);
      expect(paper?.fieldsOfStudy).toContain('Philosophy');
      expect(paper?.tldr).toBe('Paper summary');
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

    it('should return null for non-existent paper (404)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
      });

      const paper = await getSemanticScholarPaper('nonexistent');

      expect(paper).toBeNull();
    });

    it('should return null on network error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      const paper = await getSemanticScholarPaper('abc123');

      expect(paper).toBeNull();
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

      expect(related).toHaveLength(2);
      expect(related[0].id).toBe('related1');
      expect(related[1].id).toBe('related2');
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

    it('should return empty array on error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      const related = await getRelatedPapers('abc123');

      expect(related).toEqual([]);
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

      const citations = await getCitations('abc123');

      expect(citations).toHaveLength(1);
      expect(citations[0].id).toBe('citing1');
      expect(citations[0].title).toBe('Citing Paper 1');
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

      const references = await getReferences('abc123');

      expect(references).toHaveLength(1);
      expect(references[0].id).toBe('ref1');
      expect(references[0].title).toBe('Referenced Paper 1');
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
  });
});
