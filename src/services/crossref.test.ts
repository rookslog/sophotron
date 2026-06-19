/**
 * Cross-Reference Service Tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';

// Mock fs and philarchive modules
vi.mock('fs');
vi.mock('../adapters/philarchive.js', async () => {
  const mockCache = {
    lastHarvest: '2026-01-20T00:00:00Z',
    lastDatestamp: '2026-01-20T00:00:00Z',
    records: {
      NAGWII: {
        id: 'NAGWII',
        title: 'What Is It Like to Be a Bat?',
        authors: ['Nagel, Thomas'],
        year: 1974,
        abstract: 'This paper explores consciousness.',
        datestamp: '2026-01-20T00:00:00Z',
        deleted: false,
        webUrl: 'https://philarchive.org/rec/NAGWII',
      },
      QUITDO: {
        id: 'QUITDO',
        title: 'Two Dogmas of Empiricism',
        authors: ['Quine, W.V.O.'],
        year: 1951,
        datestamp: '2026-01-15T00:00:00Z',
        deleted: false,
        webUrl: 'https://philarchive.org/rec/QUITDO',
      },
    },
  };

  return {
    loadCache: vi.fn(() => mockCache),
    saveCache: vi.fn(),
    searchCachedRecords: vi.fn((cache, query, limit) => {
      const results = Object.values(cache.records).filter(
        (r: any) =>
          r.title.toLowerCase().includes(query.toLowerCase()) ||
          (r.abstract && r.abstract.toLowerCase().includes(query.toLowerCase())),
      );
      return results.slice(0, limit);
    }),
    getCachedRecord: vi.fn((cache, id) => cache.records[id]),
    getCacheStats: vi.fn((cache) => ({
      totalRecords: Object.keys(cache.records).length,
      lastHarvest: cache.lastHarvest,
      lastDatestamp: cache.lastDatestamp,
    })),
    inferPdfUrl: vi.fn((record) => `https://philarchive.org/archive/${record.id}`),
  };
});

// Import after mocking
import {
  initializeCaches,
  enrichWithPhilArchive,
  enrichPapers,
  getPhilArchiveById,
  looksLikePhilArchiveCode,
  searchPhilArchive,
  getCacheStatistics,
  type UnifiedPaper,
} from './crossref.js';
import type { SemanticScholarPaper } from '../adapters/semantic-scholar.js';

describe('Cross-Reference Service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Mock fs for crossref cache
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReturnValue('{"entries":{},"lastUpdated":""}');

    // Initialize caches for each test
    initializeCaches();
  });

  describe('enrichWithPhilArchive', () => {
    it('should use S2 PDF URL when available', () => {
      const s2Paper: SemanticScholarPaper = {
        id: 's2-123',
        title: 'Some Paper',
        authors: ['Author'],
        year: 2020,
        openAccessPdfUrl: 'https://s2.com/paper.pdf',
      };

      const result = enrichWithPhilArchive(s2Paper);

      expect(result.pdfUrl).toBe('https://s2.com/paper.pdf');
      expect(result.pdfSource).toBe('semantic_scholar');
    });

    it('should find PhilArchive match when S2 has no PDF', () => {
      const s2Paper: SemanticScholarPaper = {
        id: 's2-nagel',
        title: 'What Is It Like to Be a Bat?',
        authors: ['Thomas Nagel'],
        year: 1974,
        // No openAccessPdfUrl
      };

      const result = enrichWithPhilArchive(s2Paper);

      // Should find PhilArchive match
      expect(result.philarchive).toBeDefined();
      expect(result.philarchive?.id).toBe('NAGWII');
      expect(result.pdfSource).toBe('philarchive');
    });

    it('should return no PDF source when no match found', () => {
      const s2Paper: SemanticScholarPaper = {
        id: 's2-unknown',
        title: 'Completely Unknown Paper Title XYZ',
        authors: ['Unknown Author'],
        year: 2020,
        // No openAccessPdfUrl
      };

      const result = enrichWithPhilArchive(s2Paper);

      expect(result.pdfSource).toBe('none');
      expect(result.pdfUrl).toBeUndefined();
    });

    it('should preserve S2 metadata', () => {
      const s2Paper: SemanticScholarPaper = {
        id: 's2-123',
        title: 'Test Paper',
        authors: ['Author One', 'Author Two'],
        year: 2020,
        abstract: 'Test abstract',
        citationCount: 100,
        doi: '10.1234/test',
      };

      const result = enrichWithPhilArchive(s2Paper);

      expect(result.id).toBe('s2-123');
      expect(result.title).toBe('Test Paper');
      expect(result.authors).toEqual(['Author One', 'Author Two']);
      expect(result.year).toBe(2020);
      expect(result.abstract).toBe('Test abstract');
      expect(result.s2?.citationCount).toBe(100);
      expect(result.s2?.doi).toBe('10.1234/test');
    });
  });

  describe('enrichPapers', () => {
    it('should enrich multiple papers', () => {
      const papers: SemanticScholarPaper[] = [
        {
          id: 's2-1',
          title: 'What Is It Like to Be a Bat?',
          authors: ['Thomas Nagel'],
          year: 1974,
        },
        {
          id: 's2-2',
          title: 'Two Dogmas of Empiricism',
          authors: ['W.V.O. Quine'],
          year: 1951,
        },
      ];

      const results = enrichPapers(papers);

      expect(results).toHaveLength(2);
      expect(results[0].id).toBe('s2-1');
      expect(results[1].id).toBe('s2-2');
    });
  });

  describe('getPhilArchiveById', () => {
    it('should return record by ID', () => {
      const record = getPhilArchiveById('NAGWII');

      expect(record).not.toBeNull();
      expect(record?.title).toBe('What Is It Like to Be a Bat?');
    });

    it('should return null for non-existent ID', () => {
      const record = getPhilArchiveById('NOTFOUND');

      expect(record).toBeNull();
    });
  });

  describe('looksLikePhilArchiveCode', () => {
    it('accepts plain 3–8-char handles', () => {
      for (const id of ['VAROAT', 'NAGWII', 'ABC', 'VERTRO', 'PRELIM']) {
        expect(looksLikePhilArchiveCode(id)).toBe(true);
      }
    });

    it('accepts the -<n> disambiguation suffix that pushes past 8 chars (the #9 bug)', () => {
      // 170 cached records carry this form; the old {3,8} cap silently dropped them.
      for (const id of ['VERTRO-29', 'DEGTRO-13', 'WILTMO-18', 'VERTRO-1000']) {
        expect(looksLikePhilArchiveCode(id)).toBe(true);
      }
    });

    it('still accepts every id the original {3,8} cap accepted (no regression)', () => {
      // Legacy oddities present in the live cache.
      for (const id of ['-6437', '-21950', 'XU-2']) {
        expect(looksLikePhilArchiveCode(id)).toBe(true);
      }
    });

    it('rejects DOI and arXiv shapes (they carry . or /)', () => {
      for (const id of ['10.1234/abc', '1706.03762', 'hep-th/9901001', 'math.GT/0309136']) {
        expect(looksLikePhilArchiveCode(id)).toBe(false);
      }
    });

    it('rejects 2-char codes and S2 hashes', () => {
      expect(looksLikePhilArchiveCode('ON')).toBe(false);
      expect(looksLikePhilArchiveCode('SR')).toBe(false);
      expect(looksLikePhilArchiveCode('649def34f8be52c8b66281af98ae884c09aef38b')).toBe(false);
    });
  });

  describe('searchPhilArchive', () => {
    it('should search cached records', () => {
      const results = searchPhilArchive('bat', 10);

      expect(results.length).toBeGreaterThan(0);
      expect(results[0].id).toBe('NAGWII');
    });

    it('should respect limit', () => {
      const results = searchPhilArchive('of', 1);

      expect(results.length).toBeLessThanOrEqual(1);
    });
  });

  describe('getCacheStatistics', () => {
    it('should return combined statistics', () => {
      const stats = getCacheStatistics();

      expect(stats.philarchive).toBeDefined();
      expect(stats.philarchive.totalRecords).toBe(2);
      expect(stats.crossRef).toBeDefined();
    });
  });
});
