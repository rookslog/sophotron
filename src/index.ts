#!/usr/bin/env node
/**
 * Philosophy Papers MCP Server (Hybrid S2 + PhilArchive)
 *
 * Architecture:
 * - Semantic Scholar: Primary search, metadata, citations, embeddings
 * - PhilArchive: PDF fallback for papers without S2 open access
 *
 * Based on: PLAN-hybrid-s2-philarchive.md
 */

import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  searchSemanticScholar,
  getSemanticScholarPaper,
  getRelatedPapers,
  getCitations,
  getReferences,
} from './adapters/semantic-scholar.js';
import {
  harvestPhilArchive,
  loadCache,
  saveCache,
  updateCache,
  getCacheStats,
  inferPdfUrl,
} from './adapters/philarchive.js';
import {
  initializeCaches,
  enrichWithPhilArchive,
  enrichPapers,
  getPhilArchiveById,
  searchPhilArchive,
  getCacheStatistics,
} from './services/crossref.js';

// Initialize caches on startup
initializeCaches();

const server = new McpServer({
  name: 'philosophy-papers-mcp',
  version: '0.2.0',
});

// =============================================================================
// Tool 1: Search Papers (via Semantic Scholar)
// =============================================================================
server.registerTool(
  'search_papers',
  {
    title: 'Search Philosophy Papers',
    description:
      'Search for philosophy papers using Semantic Scholar. Returns metadata, abstracts, and PDF URLs where available.',
    inputSchema: {
      query: z.string().describe('Search query (title, author, keywords)'),
      fields_of_study: z
        .string()
        .optional()
        .describe('Filter by field (e.g., "Philosophy", "Philosophy,Computer Science")'),
      year_from: z.number().optional().describe('Publication year start'),
      year_to: z.number().optional().describe('Publication year end'),
      open_access_only: z.boolean().optional().describe('Only papers with open access PDFs'),
      limit: z.number().min(1).max(100).optional().describe('Max results (default: 10, max: 100)'),
      offset: z.number().min(0).optional().describe('Pagination offset'),
    },
  },
  async ({ query, fields_of_study, year_from, year_to, open_access_only, limit, offset }) => {
    const result = await searchSemanticScholar({
      query,
      fieldsOfStudy: fields_of_study,
      yearFrom: year_from,
      yearTo: year_to,
      openAccessOnly: open_access_only,
      limit: limit ?? 10,
      offset: offset ?? 0,
    });

    if (result.error) {
      return {
        content: [{ type: 'text', text: `Search error: ${result.error}` }],
        isError: true,
      };
    }

    // Enrich with PhilArchive data for PDF fallback
    const enrichedPapers = enrichPapers(result.papers);

    const output = {
      papers: enrichedPapers.map((p) => ({
        id: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        abstract: p.abstract,
        citationCount: p.s2?.citationCount,
        doi: p.s2?.doi,
        pdfUrl: p.pdfUrl,
        pdfSource: p.pdfSource,
        url: p.s2?.url,
      })),
      total: result.total,
      offset: result.offset,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    };
  }
);

// =============================================================================
// Tool 2: Get Paper Details
// =============================================================================
server.registerTool(
  'get_paper',
  {
    title: 'Get Paper Details',
    description:
      'Get detailed metadata for a paper by ID. Accepts S2 paper ID, DOI, arXiv ID, or PhilArchive ID.',
    inputSchema: {
      paper_id: z
        .string()
        .describe('Paper ID (S2 ID, DOI like "10.1234/...", arXiv ID, or PhilArchive 5-letter code)'),
    },
  },
  async ({ paper_id }) => {
    // Check if it's a PhilArchive ID (5-8 letter uppercase code)
    if (/^[A-Z0-9-]{3,8}$/i.test(paper_id) && !paper_id.includes('.') && !paper_id.includes('/')) {
      const paRecord = getPhilArchiveById(paper_id.toUpperCase());
      if (paRecord) {
        const output = {
          paper: {
            id: paRecord.id,
            title: paRecord.title,
            authors: paRecord.authors,
            year: paRecord.year,
            abstract: paRecord.abstract,
            pdfUrl: inferPdfUrl(paRecord),
            pdfSource: 'philarchive',
            webUrl: paRecord.webUrl,
            source: 'philarchive',
          },
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        };
      }
    }

    // Try Semantic Scholar
    const s2Paper = await getSemanticScholarPaper(paper_id);

    if (!s2Paper) {
      return {
        content: [{ type: 'text', text: `Paper not found: ${paper_id}` }],
        isError: true,
      };
    }

    const enriched = enrichWithPhilArchive(s2Paper);

    const output = {
      paper: {
        id: enriched.id,
        title: enriched.title,
        authors: enriched.authors,
        year: enriched.year,
        abstract: enriched.abstract,
        citationCount: enriched.s2?.citationCount,
        influentialCitationCount: enriched.s2?.influentialCitationCount,
        fieldsOfStudy: enriched.s2?.fieldsOfStudy,
        doi: enriched.s2?.doi,
        tldr: enriched.s2?.tldr,
        pdfUrl: enriched.pdfUrl,
        pdfSource: enriched.pdfSource,
        url: enriched.s2?.url,
        philarchive: enriched.philarchive,
      },
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    };
  }
);

// =============================================================================
// Tool 3: Get Citations
// =============================================================================
server.registerTool(
  'get_citations',
  {
    title: 'Get Paper Citations',
    description: 'Get papers that cite a given paper.',
    inputSchema: {
      paper_id: z.string().describe('Paper ID (S2 ID or DOI)'),
      limit: z.number().min(1).max(1000).optional().describe('Max results (default: 50)'),
    },
  },
  async ({ paper_id, limit }) => {
    const citations = await getCitations(paper_id, limit ?? 50);

    const output = {
      citations: citations.map((p) => ({
        id: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        citationCount: p.citationCount,
      })),
      count: citations.length,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    };
  }
);

// =============================================================================
// Tool 4: Get References
// =============================================================================
server.registerTool(
  'get_references',
  {
    title: 'Get Paper References',
    description: 'Get papers that a given paper cites (its bibliography).',
    inputSchema: {
      paper_id: z.string().describe('Paper ID (S2 ID or DOI)'),
      limit: z.number().min(1).max(1000).optional().describe('Max results (default: 50)'),
    },
  },
  async ({ paper_id, limit }) => {
    const references = await getReferences(paper_id, limit ?? 50);

    const output = {
      references: references.map((p) => ({
        id: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        citationCount: p.citationCount,
      })),
      count: references.length,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    };
  }
);

// =============================================================================
// Tool 5: Get Related Papers
// =============================================================================
server.registerTool(
  'get_related',
  {
    title: 'Get Related Papers',
    description: 'Get papers similar to a given paper (recommendations based on SPECTER embeddings).',
    inputSchema: {
      paper_id: z.string().describe('Paper ID (S2 ID or DOI)'),
      limit: z.number().min(1).max(100).optional().describe('Max results (default: 10)'),
    },
  },
  async ({ paper_id, limit }) => {
    const related = await getRelatedPapers(paper_id, limit ?? 10);

    // Enrich with PhilArchive for PDF access
    const enrichedRelated = enrichPapers(related);

    const output = {
      related: enrichedRelated.map((p) => ({
        id: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        citationCount: p.s2?.citationCount,
        pdfUrl: p.pdfUrl,
        pdfSource: p.pdfSource,
      })),
      count: enrichedRelated.length,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    };
  }
);

// =============================================================================
// Tool 6: Get PDF URL
// =============================================================================
server.registerTool(
  'get_pdf',
  {
    title: 'Get Paper PDF',
    description:
      'Get PDF URL for a paper. Tries Semantic Scholar open access first, then falls back to PhilArchive.',
    inputSchema: {
      paper_id: z.string().describe('Paper ID (S2 ID, DOI, or PhilArchive ID)'),
    },
  },
  async ({ paper_id }) => {
    // Check PhilArchive first if it looks like a PhilArchive ID
    if (/^[A-Z0-9-]{3,8}$/i.test(paper_id) && !paper_id.includes('.')) {
      const paRecord = getPhilArchiveById(paper_id.toUpperCase());
      if (paRecord) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  pdfUrl: inferPdfUrl(paRecord),
                  source: 'philarchive',
                  paperId: paRecord.id,
                  title: paRecord.title,
                },
                null,
                2
              ),
            },
          ],
        };
      }
    }

    // Try S2
    const s2Paper = await getSemanticScholarPaper(paper_id);

    if (!s2Paper) {
      return {
        content: [{ type: 'text', text: `Paper not found: ${paper_id}` }],
        isError: true,
      };
    }

    const enriched = enrichWithPhilArchive(s2Paper);

    if (!enriched.pdfUrl) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                pdfUrl: null,
                source: 'none',
                message: 'No open access PDF available from S2 or PhilArchive',
                paperId: s2Paper.id,
                title: s2Paper.title,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              pdfUrl: enriched.pdfUrl,
              source: enriched.pdfSource,
              paperId: s2Paper.id,
              title: s2Paper.title,
              philarchiveMatch: enriched.philarchive
                ? {
                    id: enriched.philarchive.id,
                    confidence: enriched.philarchive.matchConfidence,
                    method: enriched.philarchive.matchMethod,
                  }
                : undefined,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// =============================================================================
// Tool 7: Search PhilArchive (local cache)
// =============================================================================
server.registerTool(
  'search_philarchive',
  {
    title: 'Search PhilArchive Cache',
    description:
      'Search the local PhilArchive cache directly. Useful for finding philosophy papers that may not be in Semantic Scholar.',
    inputSchema: {
      query: z.string().describe('Search query (matches title and abstract)'),
      limit: z.number().min(1).max(100).optional().describe('Max results (default: 10)'),
    },
  },
  async ({ query, limit }) => {
    const results = searchPhilArchive(query, limit ?? 10);

    const output = {
      papers: results.map((r) => ({
        id: r.id,
        title: r.title,
        authors: r.authors,
        year: r.year,
        abstract: r.abstract,
        pdfUrl: inferPdfUrl(r),
        webUrl: r.webUrl,
      })),
      count: results.length,
      source: 'philarchive_cache',
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    };
  }
);

// =============================================================================
// Tool 8: Harvest PhilArchive (admin)
// =============================================================================
server.registerTool(
  'harvest_philarchive',
  {
    title: 'Harvest PhilArchive',
    description:
      'Incrementally harvest papers from PhilArchive OAI-PMH. Rate limited to 2 req/sec. Run periodically to update local cache.',
    inputSchema: {
      max_records: z
        .number()
        .min(1)
        .max(10000)
        .optional()
        .describe('Max records to fetch in this batch (default: 100)'),
      from_date: z
        .string()
        .optional()
        .describe('Start date for incremental harvest (ISO format, e.g., "2024-01-01")'),
    },
  },
  async ({ max_records, from_date }) => {
    const maxRecords = max_records ?? 100;
    const cache = loadCache();

    // Use last harvest date if not specified
    const fromDate = from_date || cache.lastDatestamp || undefined;

    let totalFetched = 0;
    let resumptionToken: string | undefined;
    let error: string | undefined;

    // Harvest in batches
    while (totalFetched < maxRecords) {
      const result = await harvestPhilArchive({
        from: resumptionToken ? undefined : fromDate,
        resumptionToken,
      });

      if (result.error) {
        error = result.error;
        break;
      }

      updateCache(cache, result.records);
      totalFetched += result.records.length;
      resumptionToken = result.resumptionToken;

      // Stop if no more records
      if (!resumptionToken || result.records.length === 0) {
        break;
      }
    }

    // Save cache
    saveCache(cache);

    const stats = getCacheStats(cache);
    const output = {
      harvested: totalFetched,
      totalCached: stats.totalRecords,
      lastDatestamp: stats.lastDatestamp,
      hasMore: !!resumptionToken,
      error,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    };
  }
);

// =============================================================================
// Tool 9: Cache Statistics
// =============================================================================
server.registerTool(
  'get_cache_stats',
  {
    title: 'Get Cache Statistics',
    description: 'Get statistics about the local PhilArchive cache and cross-reference mappings.',
    inputSchema: {},
  },
  async () => {
    const stats = getCacheStatistics();

    return {
      content: [{ type: 'text', text: JSON.stringify(stats, null, 2) }],
    };
  }
);

// =============================================================================
// Start Server
// =============================================================================
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Philosophy Papers MCP server running (S2 + PhilArchive hybrid)');
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
