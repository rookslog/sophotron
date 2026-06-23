/**
 * PhilArchive OAI-PMH Adapter Tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';

// Mock fs module before importing philarchive
vi.mock('fs');

// Import after mocking
import {
  harvestPhilArchive,
  getPhilArchiveRecord,
  loadCache,
  saveCache,
  updateCache,
  searchCachedRecords,
  getCachedRecord,
  getCacheStats,
  inferPdfUrl,
  type PhilArchiveRecord,
  type PhilArchiveCache,
} from './philarchive.js';

// Sample OAI-PMH XML responses
const SAMPLE_LIST_RECORDS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/">
  <responseDate>2026-01-24T00:00:00Z</responseDate>
  <request verb="ListRecords">https://philarchive.org/oai.pl</request>
  <ListRecords>
    <record>
      <header>
        <identifier>oai:philarchive.org/rec/NAGWII</identifier>
        <datestamp>2026-01-20T10:00:00Z</datestamp>
      </header>
      <metadata>
        <oai_dc:dc xmlns:oai_dc="http://www.openarchives.org/OAI/2.0/oai_dc/" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>What Is It Like to Be a Bat?</dc:title>
          <dc:creator>Nagel, Thomas</dc:creator>
          <dc:date>1974</dc:date>
          <dc:type>info:eu-repo/semantics/article</dc:type>
          <dc:language>en</dc:language>
          <dc:identifier>https://philarchive.org/rec/NAGWII</dc:identifier>
          <dc:description>This paper explores the nature of consciousness.</dc:description>
          <dc:subject>Philosophy</dc:subject>
        </oai_dc:dc>
      </metadata>
    </record>
    <record>
      <header status="deleted">
        <identifier>oai:philarchive.org/rec/DELETED1</identifier>
        <datestamp>2026-01-19T10:00:00Z</datestamp>
      </header>
    </record>
    <resumptionToken completeListSize="1000">token123</resumptionToken>
  </ListRecords>
</OAI-PMH>`;

const SAMPLE_GET_RECORD_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/">
  <responseDate>2026-01-24T00:00:00Z</responseDate>
  <GetRecord>
    <record>
      <header>
        <identifier>oai:philarchive.org/rec/QUITDO</identifier>
        <datestamp>2026-01-15T10:00:00Z</datestamp>
      </header>
      <metadata>
        <oai_dc:dc xmlns:oai_dc="http://www.openarchives.org/OAI/2.0/oai_dc/" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>Two Dogmas of Empiricism</dc:title>
          <dc:creator>Quine, Willard Van Orman</dc:creator>
          <dc:date>1951</dc:date>
          <dc:type>info:eu-repo/semantics/article</dc:type>
          <dc:language>en</dc:language>
          <dc:identifier>https://philarchive.org/rec/QUITDO</dc:identifier>
        </oai_dc:dc>
      </metadata>
    </record>
  </GetRecord>
</OAI-PMH>`;

const SAMPLE_ERROR_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/">
  <error code="noRecordsMatch">No records match the request</error>
</OAI-PMH>`;

describe('PhilArchive Adapter', () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe('rate limiting', () => {
    it('serializes concurrent OAI requests through one shared limiter', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      global.fetch = vi.fn().mockImplementation(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return { ok: true, text: () => Promise.resolve(SAMPLE_LIST_RECORDS_XML) };
      });

      // Fire a harvest + another harvest + a GetRecord concurrently. The shared
      // limiter must keep them from overlapping. The old per-module
      // `lastRequestTime` check raced and let all three fetches burst at once
      // (maxInFlight > 1), so this asserts the concurrency-safety fix.
      await Promise.all([
        harvestPhilArchive({}),
        harvestPhilArchive({ resumptionToken: 'tok' }),
        getPhilArchiveRecord('NAGWII'),
      ]);

      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(maxInFlight).toBe(1);
    });
  });

  describe('harvestPhilArchive', () => {
    it('should parse records from OAI-PMH response', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve(SAMPLE_LIST_RECORDS_XML),
      });

      const result = await harvestPhilArchive({ from: '2026-01-01' });

      expect(result.error).toBeUndefined();
      expect(result.records).toHaveLength(2);
      expect(result.resumptionToken).toBe('token123');
      expect(result.completeListSize).toBe(1000);

      // Check active record
      const activeRecord = result.records.find((r) => r.id === 'NAGWII');
      expect(activeRecord).toBeDefined();
      expect(activeRecord?.title).toBe('What Is It Like to Be a Bat?');
      expect(activeRecord?.authors).toEqual(['Nagel, Thomas']);
      expect(activeRecord?.year).toBe(1974);
      expect(activeRecord?.recordType).toBe('article');
      expect(activeRecord?.language).toBe('en');
      expect(activeRecord?.deleted).toBe(false);

      // Check deleted record
      const deletedRecord = result.records.find((r) => r.id === 'DELETED1');
      expect(deletedRecord).toBeDefined();
      expect(deletedRecord?.deleted).toBe(true);
    });

    it('should handle OAI-PMH errors', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve(SAMPLE_ERROR_XML),
      });

      const result = await harvestPhilArchive({});

      expect(result.error).toContain('OAI-PMH error');
      expect(result.records).toHaveLength(0);
    });

    it('should handle HTTP errors', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
      });

      const result = await harvestPhilArchive({});

      expect(result.error).toContain('HTTP error: 503');
      expect(result.records).toHaveLength(0);
    });

    it('should use resumption token when provided', async () => {
      const mockFetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve(SAMPLE_LIST_RECORDS_XML),
      });
      global.fetch = mockFetch;

      await harvestPhilArchive({ resumptionToken: 'token123' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('resumptionToken=token123'),
        expect.any(Object),
      );
    });
  });

  describe('getPhilArchiveRecord', () => {
    it('should fetch and parse a single record', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve(SAMPLE_GET_RECORD_XML),
      });

      const record = await getPhilArchiveRecord('QUITDO');

      expect(record).not.toBeNull();
      expect(record?.id).toBe('QUITDO');
      expect(record?.title).toBe('Two Dogmas of Empiricism');
      expect(record?.authors).toEqual(['Quine, Willard Van Orman']);
      expect(record?.year).toBe(1951);
    });

    it('should return null for 404', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 404,
      });

      const record = await getPhilArchiveRecord('NOTFOUND');

      expect(record).toBeNull();
    });
  });

  describe('Cache Operations', () => {
    const mockCache: PhilArchiveCache = {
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

    describe('loadCache', () => {
      it('should load cache from file', () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(mockCache));

        const cache = loadCache();

        expect(cache.records['NAGWII']).toBeDefined();
        expect(cache.lastHarvest).toBe('2026-01-20T00:00:00Z');
      });

      it('should return empty cache if file does not exist', () => {
        vi.mocked(fs.existsSync).mockReturnValue(false);

        const cache = loadCache();

        expect(cache.records).toEqual({});
        expect(cache.lastHarvest).toBe('');
      });
    });

    describe('saveCache', () => {
      it('should create directory and write cache', () => {
        vi.mocked(fs.existsSync).mockReturnValue(false);
        vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
        vi.mocked(fs.writeFileSync).mockReturnValue(undefined);
        vi.mocked(fs.renameSync).mockReturnValue(undefined);

        saveCache(mockCache);

        expect(fs.mkdirSync).toHaveBeenCalled();
        // Atomic write: writes to a temp file, then renames into place.
        expect(fs.writeFileSync).toHaveBeenCalled();
        expect(fs.renameSync).toHaveBeenCalled();
      });
    });

    describe('updateCache', () => {
      it('should add new records to cache', () => {
        const cache: PhilArchiveCache = {
          lastHarvest: '',
          lastDatestamp: '',
          records: {},
        };

        const newRecords: PhilArchiveRecord[] = [
          {
            id: 'NEWREC',
            title: 'New Paper',
            authors: ['Author, New'],
            year: 2026,
            datestamp: '2026-01-24T00:00:00Z',
            deleted: false,
            webUrl: 'https://philarchive.org/rec/NEWREC',
          },
        ];

        updateCache(cache, newRecords);

        expect(cache.records['NEWREC']).toBeDefined();
        expect(cache.records['NEWREC'].title).toBe('New Paper');
        expect(cache.lastDatestamp).toBe('2026-01-24T00:00:00Z');
      });

      it('should remove deleted records from cache', () => {
        const cache: PhilArchiveCache = {
          lastHarvest: '',
          lastDatestamp: '',
          records: {
            TOBEREMOVED: {
              id: 'TOBEREMOVED',
              title: 'To Be Removed',
              authors: [],
              datestamp: '2026-01-01T00:00:00Z',
              deleted: false,
              webUrl: 'https://philarchive.org/rec/TOBEREMOVED',
            },
          },
        };

        const deletedRecords: PhilArchiveRecord[] = [
          {
            id: 'TOBEREMOVED',
            title: '',
            authors: [],
            datestamp: '2026-01-24T00:00:00Z',
            deleted: true,
            webUrl: 'https://philarchive.org/rec/TOBEREMOVED',
          },
        ];

        updateCache(cache, deletedRecords);

        expect(cache.records['TOBEREMOVED']).toBeUndefined();
      });
    });

    describe('searchCachedRecords', () => {
      it('should find records by title', () => {
        const results = searchCachedRecords(mockCache, 'bat', 10);

        expect(results).toHaveLength(1);
        expect(results[0].id).toBe('NAGWII');
      });

      it('should find records by abstract', () => {
        const results = searchCachedRecords(mockCache, 'consciousness', 10);

        expect(results).toHaveLength(1);
        expect(results[0].id).toBe('NAGWII');
      });

      it('should respect limit', () => {
        const results = searchCachedRecords(mockCache, 'of', 1);

        expect(results).toHaveLength(1);
      });

      it('should return empty array for no matches', () => {
        const results = searchCachedRecords(mockCache, 'xyznonexistent', 10);

        expect(results).toHaveLength(0);
      });
    });

    describe('getCachedRecord', () => {
      it('should return record by ID', () => {
        const record = getCachedRecord(mockCache, 'NAGWII');

        expect(record).toBeDefined();
        expect(record?.title).toBe('What Is It Like to Be a Bat?');
      });

      it('should return undefined for non-existent ID', () => {
        const record = getCachedRecord(mockCache, 'NOTFOUND');

        expect(record).toBeUndefined();
      });
    });

    describe('getCacheStats', () => {
      it('should return cache statistics', () => {
        const stats = getCacheStats(mockCache);

        expect(stats.totalRecords).toBe(2);
        expect(stats.lastHarvest).toBe('2026-01-20T00:00:00Z');
        expect(stats.lastDatestamp).toBe('2026-01-20T00:00:00Z');
      });
    });
  });

  describe('inferPdfUrl', () => {
    it('should construct PDF URL from record ID', () => {
      const record: PhilArchiveRecord = {
        id: 'NAGWII',
        title: 'Test',
        authors: [],
        datestamp: '',
        deleted: false,
        webUrl: 'https://philarchive.org/rec/NAGWII',
      };

      const pdfUrl = inferPdfUrl(record);

      expect(pdfUrl).toBe('https://philarchive.org/archive/NAGWII');
    });
  });
});
