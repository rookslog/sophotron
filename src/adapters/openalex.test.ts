/**
 * Tests for the OpenAlex adapter.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  searchOpenAlex,
  getOpenAlexWork,
  reconstructAbstract,
  parseWork,
  PHILOSOPHY_CONCEPT_ID,
} from './openalex.js';

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: { get: () => null },
  json: async () => body,
});

const SAMPLE_WORK = {
  id: 'https://openalex.org/W123',
  doi: 'https://doi.org/10.1007/s11019-014-9560-2',
  title: 'Epistemic injustice in healthcare',
  display_name: 'Epistemic injustice in healthcare',
  publication_year: 2014,
  cited_by_count: 42,
  authorships: [
    { author: { display_name: 'Ian James Kidd' } },
    { author: { display_name: 'Havi Carel' } },
  ],
  open_access: { is_oa: true, oa_status: 'green', oa_url: 'https://repo.example/pdf' },
  best_oa_location: {
    pdf_url: 'https://repo.example/paper.pdf',
    landing_page_url: 'https://repo.example/landing',
  },
  primary_location: { source: { display_name: 'Medicine, Health Care and Philosophy' } },
  abstract_inverted_index: { This: [0], paper: [1], examines: [2], injustice: [3] },
};

describe('openalex.ts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.OPENALEX_EMAIL;
    delete process.env.OPENALEX_API_KEY;
  });
  afterEach(() => vi.restoreAllMocks());

  describe('reconstructAbstract', () => {
    it('rebuilds word order from an inverted index', () => {
      expect(reconstructAbstract({ hello: [1], world: [2], a: [0] })).toBe('a hello world');
    });
    it('returns undefined for missing/empty index', () => {
      expect(reconstructAbstract(undefined)).toBeUndefined();
      expect(reconstructAbstract({})).toBeUndefined();
    });
  });

  describe('parseWork', () => {
    it('maps fields and strips URL prefixes', () => {
      const w = parseWork(SAMPLE_WORK);
      expect(w.id).toBe('W123');
      expect(w.doi).toBe('10.1007/s11019-014-9560-2');
      expect(w.authors).toEqual(['Ian James Kidd', 'Havi Carel']);
      expect(w.year).toBe(2014);
      expect(w.citationCount).toBe(42);
      expect(w.isOpenAccess).toBe(true);
      expect(w.oaStatus).toBe('green');
      expect(w.pdfUrl).toBe('https://repo.example/paper.pdf');
      expect(w.venue).toBe('Medicine, Health Care and Philosophy');
      expect(w.abstract).toBe('This paper examines injustice');
    });
  });

  describe('searchOpenAlex', () => {
    it('builds a search URL with select + per-page and parses results', async () => {
      mockFetch.mockResolvedValueOnce(ok({ meta: { count: 17724 }, results: [SAMPLE_WORK] }));
      const result = await searchOpenAlex({ query: 'epistemic injustice', limit: 5 });

      const url = String(mockFetch.mock.calls[0][0]);
      expect(url).toContain('api.openalex.org/works');
      expect(url).toContain('search=epistemic+injustice');
      expect(url).toContain('select=');
      expect(url).toContain('per-page=5');

      expect(result.total).toBe(17724);
      expect(result.works).toHaveLength(1);
      expect(result.works[0].doi).toBe('10.1007/s11019-014-9560-2');
    });

    it('applies concept, OA, and year filters', async () => {
      mockFetch.mockResolvedValueOnce(ok({ meta: { count: 0 }, results: [] }));
      await searchOpenAlex({
        query: 'q',
        conceptId: PHILOSOPHY_CONCEPT_ID,
        openAccessOnly: true,
        yearFrom: 2018,
        yearTo: 2022,
      });
      const url = decodeURIComponent(String(mockFetch.mock.calls[0][0]));
      expect(url).toContain(`concepts.id:${PHILOSOPHY_CONCEPT_ID}`);
      expect(url).toContain('open_access.is_oa:true');
      expect(url).toContain('from_publication_date:2018-01-01');
      expect(url).toContain('to_publication_date:2022-12-31');
    });

    it('returns an error object flagged transient on a 5xx failure', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'err',
        headers: { get: () => null },
      });
      const result = await searchOpenAlex({ query: 'q' });
      expect(result.works).toEqual([]);
      expect(result.error).toContain('500');
      expect(result.transient).toBe(true);
    });

    it('flags a permanent 4xx as error-but-NOT-transient', async () => {
      // `error` stays set (search callers surface it) but `transient` is false so PDF
      // resolution does not treat a permanent search failure as retryable (D-017, F-α).
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        headers: { get: () => null },
      });
      const result = await searchOpenAlex({ query: 'q' });
      expect(result.error).toContain('400');
      expect(result.transient).toBe(false);
    });

    it('flags a network failure as transient', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network down'));
      const result = await searchOpenAlex({ query: 'q' });
      expect(result.works).toEqual([]);
      expect(result.error).toContain('Network down');
      expect(result.transient).toBe(true);
    });

    it('passes mailto when OPENALEX_EMAIL is set', async () => {
      process.env.OPENALEX_EMAIL = 'me@example.com';
      mockFetch.mockResolvedValueOnce(ok({ meta: { count: 0 }, results: [] }));
      await searchOpenAlex({ query: 'q' });
      expect(decodeURIComponent(String(mockFetch.mock.calls[0][0]))).toContain(
        'mailto=me@example.com',
      );
    });
  });

  describe('getOpenAlexWork', () => {
    it('resolves by DOI using the doi: path', async () => {
      mockFetch.mockResolvedValueOnce(ok(SAMPLE_WORK));
      const { work, error } = await getOpenAlexWork('10.1007/s11019-014-9560-2');
      expect(String(mockFetch.mock.calls[0][0])).toContain('works/doi:10.1007/s11019-014-9560-2');
      expect(work?.id).toBe('W123');
      expect(error).toBeUndefined();
    });

    it('returns a genuine null (no error) on 404', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'NF',
        headers: { get: () => null },
      });
      const { work, error } = await getOpenAlexWork('W404');
      // 404 is a real not-found — it must not carry the retryable `error` channel.
      expect(work).toBeNull();
      expect(error).toBeUndefined();
    });

    it('carries an error (not a bare null) on a transient 5xx outage', async () => {
      // A retryable OpenAlex outage must stay distinguishable so the PDF chain does
      // not report it as a confident "no open-access PDF" (D-017). 500 is not in
      // fetchWithRetry's retry set, so it returns immediately (no backoff).
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'err',
        headers: { get: () => null },
      });
      const { work, error } = await getOpenAlexWork('W500');
      expect(work).toBeNull();
      expect(error).toMatch(/HTTP 500/);
    });

    it('carries an error on a network failure', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network down'));
      const { work, error } = await getOpenAlexWork('W1');
      expect(work).toBeNull();
      expect(error).toContain('Network down');
    });
  });
});
