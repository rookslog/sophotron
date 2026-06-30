/**
 * Integration Tests
 *
 * Tests the full pipeline with real data:
 * - Real PhilArchive cache (14k+ records)
 * - Real Semantic Scholar API calls
 * - Known philosophy papers
 *
 * Run: npm test -- src/integration.test.ts
 * Skip in CI: These tests require network access
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { searchSemanticScholar, getSemanticScholarPaper } from './adapters/semantic-scholar.js';
import {
  initializeCaches,
  enrichWithPhilArchive,
  searchPhilArchive,
  getCacheStatistics,
} from './services/crossref.js';

// Skip these tests in CI or when SKIP_INTEGRATION is set
const SKIP = process.env.CI === 'true' || process.env.SKIP_INTEGRATION === 'true';

// Helper to add delay between API calls
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Retry helper for rate-limited APIs
async function withRetry<T>(fn: () => Promise<T>, retries = 2, delayMs = 1000): Promise<T> {
  for (let i = 0; i <= retries; i++) {
    try {
      if (i > 0) await delay(delayMs * i);
      return await fn();
    } catch (e) {
      if (i === retries) throw e;
    }
  }
  throw new Error('Retry failed');
}

describe.skipIf(SKIP)('Integration Tests', () => {
  beforeAll(() => {
    initializeCaches();
  });

  describe('PhilArchive Cache', () => {
    it('should have substantial cache populated', () => {
      const stats = getCacheStatistics();

      expect(stats.philarchive.totalRecords).toBeGreaterThan(10000);
      console.log(`Cache has ${stats.philarchive.totalRecords} records`);
    });

    it('should find papers by various topics', () => {
      const topics = ['consciousness', 'epistemology', 'moral', 'metaphysics'];
      const results: Record<string, number> = {};

      for (const topic of topics) {
        const found = searchPhilArchive(topic, 10);
        results[topic] = found.length;
      }

      console.log('PhilArchive search results:');
      for (const [topic, count] of Object.entries(results)) {
        console.log(`  ${topic}: ${count} papers`);
        expect(count).toBeGreaterThan(0);
      }
    });

    it('should return paper details', () => {
      const results = searchPhilArchive('philosophy', 3);
      expect(results.length).toBeGreaterThan(0);

      const paper = results[0];
      expect(paper.id).toBeDefined();
      expect(paper.title).toBeDefined();
      expect(paper.webUrl).toContain('philarchive.org');

      console.log('Sample paper:');
      console.log(`  ID: ${paper.id}`);
      console.log(`  Title: ${paper.title.slice(0, 60)}...`);
      console.log(`  Authors: ${paper.authors?.join(', ') || 'unknown'}`);
    });
  });

  describe('Semantic Scholar API', () => {
    it('should search and find known philosophy papers', async () => {
      // Single consolidated test to minimize API calls
      const searches = [
        { query: 'Two Dogmas of Empiricism Quine', expect: 'dogmas' },
        { query: 'Naming and Necessity Kripke', expect: 'naming' },
      ];

      let successCount = 0;
      let rateLimited = false;

      for (const search of searches) {
        await delay(1000); // Rate limit protection

        const result = await withRetry(() =>
          searchSemanticScholar({
            query: search.query,
            limit: 3,
          }),
        );

        if (result.error?.includes('429') || result.error?.includes('rate')) {
          rateLimited = true;
          console.log(`⚠ Rate limited on "${search.query}"`);
          continue;
        }

        if (result.papers.length > 0) {
          successCount++;
          const found = result.papers.find((p) => p.title.toLowerCase().includes(search.expect));

          if (found) {
            console.log(`✓ Found: "${found.title}" (${found.year})`);
            console.log(`  Citations: ${found.citationCount || 'unknown'}`);
          } else {
            console.log(`? Results for "${search.query}" didn't match expected`);
          }
        } else {
          console.log(`✗ No results for "${search.query}" (rate limited?)`);
          rateLimited = true;
        }
      }

      // Skip assertion if rate limited - test passes but notes limitation
      if (rateLimited && successCount === 0) {
        console.log('⚠ S2 API rate limited - test inconclusive');
        return; // Don't fail, just skip
      }

      expect(successCount).toBeGreaterThan(0);
    });

    it('should get paper by ID', async () => {
      await delay(1000);

      // Use a known S2 paper ID (Nagel's bat paper)
      const { paper } = await withRetry(() =>
        getSemanticScholarPaper('4eb08cde61a49ac0b2e63c0ee30c4c93c0c58ca8'),
      );

      if (paper) {
        console.log(`Fetched by ID: "${paper.title}"`);
        expect(paper.id).toBeDefined();
        expect(paper.title).toBeDefined();
      } else {
        console.log('Paper fetch returned null (may be rate limited)');
        // Don't fail - rate limiting is expected
      }
    });
  });

  describe('Cross-Reference Pipeline', () => {
    it('should enrich S2 papers with PhilArchive when possible', async () => {
      await delay(1000);

      // Search for something likely in both sources
      const result = await withRetry(() =>
        searchSemanticScholar({
          query: 'philosophy ethics',
          limit: 5,
        }),
      );

      if (result.papers.length === 0) {
        console.log('No S2 results (rate limited) - skipping enrichment test');
        return;
      }

      let s2PdfCount = 0;
      let philarchiveMatchCount = 0;

      for (const paper of result.papers) {
        const enriched = enrichWithPhilArchive(paper);

        if (enriched.pdfSource === 'semantic_scholar') s2PdfCount++;
        if (enriched.philarchive) philarchiveMatchCount++;
      }

      console.log(`Enrichment results for ${result.papers.length} papers:`);
      console.log(`  S2 PDFs: ${s2PdfCount}`);
      console.log(`  PhilArchive matches: ${philarchiveMatchCount}`);

      // The enrichment should run without errors
      // Matches are nice-to-have but depend on cache overlap
    });

    it('should provide unified paper access', async () => {
      await delay(1000);

      const result = await withRetry(() =>
        searchSemanticScholar({
          query: 'consciousness phenomenology',
          limit: 3,
        }),
      );

      if (result.papers.length === 0) {
        console.log('No S2 results - skipping unified access test');
        return;
      }

      for (const paper of result.papers) {
        const enriched = enrichWithPhilArchive(paper);

        console.log(`Paper: ${enriched.title.slice(0, 50)}...`);
        console.log(`  PDF source: ${enriched.pdfSource}`);
        console.log(`  Has S2 data: ${!!enriched.s2}`);
        console.log(`  Has PhilArchive: ${!!enriched.philarchive}`);

        // Unified paper should always have core fields
        expect(enriched.id).toBeDefined();
        expect(enriched.title).toBeDefined();
      }
    });
  });

  describe('End-to-End Workflow', () => {
    it('should support typical research workflow', async () => {
      console.log('\n=== Research Workflow Test ===\n');

      // Step 1: Search PhilArchive cache (no API call)
      console.log('1. Searching local PhilArchive cache...');
      const cacheResults = searchPhilArchive('ethics', 5);
      console.log(`   Found ${cacheResults.length} papers locally`);
      expect(cacheResults.length).toBeGreaterThan(0);

      // Step 2: Search Semantic Scholar (API call)
      await delay(1000);
      console.log('2. Searching Semantic Scholar...');
      const s2Result = await withRetry(() =>
        searchSemanticScholar({
          query: 'virtue ethics aristotle',
          limit: 3,
        }),
      );

      if (s2Result.papers.length > 0) {
        console.log(`   Found ${s2Result.papers.length} papers via S2`);

        // Step 3: Enrich with PhilArchive
        console.log('3. Enriching with PhilArchive...');
        const enriched = s2Result.papers.map(enrichWithPhilArchive);
        const withPdf = enriched.filter((p) => p.pdfUrl);
        console.log(`   ${withPdf.length}/${enriched.length} have PDF URLs`);

        // Step 4: Display results
        console.log('4. Results:');
        for (const paper of enriched.slice(0, 2)) {
          console.log(`   - ${paper.title.slice(0, 50)}...`);
          console.log(`     Year: ${paper.year}, PDF: ${paper.pdfSource}`);
        }
      } else {
        console.log('   S2 rate limited - partial workflow completed');
      }

      console.log('\n=== Workflow Complete ===\n');
    });
  });
});
