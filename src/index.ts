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
  getRecommendationsFromLists,
  getCitations,
  getReferences,
  toS2PaperId,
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
  looksLikePhilArchiveCode,
  searchPhilArchive,
  getCacheStatistics,
} from './services/crossref.js';
import { searchOpenAlex, PHILOSOPHY_CONCEPT_ID } from './adapters/openalex.js';
import { resolvePdf } from './services/pdf-resolver.js';
import { downloadPaper, readStoredPaper } from './services/paper-download.js';
import {
  getTopLevelCategories,
  getChildCategories,
  getCategoryById,
  findCategories,
  getTaxonomyStats,
} from './adapters/taxonomy.js';
import { getCrossRefWork } from './adapters/crossref-api.js';
import {
  loadLibrary,
  saveLibrary,
  upsertEntry,
  removeEntry,
  listEntries,
  allTags,
  positiveIds,
  type LibraryEntry,
} from './services/library.js';

// Initialize caches on startup
initializeCaches();

const server = new McpServer({
  name: 'philosophy-papers-mcp',
  version: '0.3.0',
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

    // Semantic Scholar's keyless pool rate-limits aggressively (HTTP 429,
    // regardless of pace). When S2 is unavailable, fall back to OpenAlex so
    // keyless users still get results.
    if (result.error) {
      const oa = await searchOpenAlex({
        query,
        conceptId: fields_of_study?.toLowerCase().includes('philosophy')
          ? PHILOSOPHY_CONCEPT_ID
          : undefined,
        yearFrom: year_from,
        yearTo: year_to,
        openAccessOnly: open_access_only,
        limit: limit ?? 10,
      });

      if (oa.error) {
        return {
          content: [
            {
              type: 'text',
              text: `Search error (Semantic Scholar: ${result.error}; OpenAlex fallback: ${oa.error})`,
            },
          ],
          isError: true,
        };
      }

      const output = {
        papers: oa.works.map((w) => ({
          id: w.id,
          title: w.title,
          authors: w.authors,
          year: w.year,
          abstract: w.abstract,
          citationCount: w.citationCount,
          doi: w.doi,
          pdfUrl: w.pdfUrl ?? null,
          pdfSource: w.pdfUrl ? 'openalex' : w.isOpenAccess ? 'openalex_landing' : 'none',
          url: w.url,
        })),
        total: oa.total,
        offset: offset ?? 0,
        source: 'openalex',
        note: `Semantic Scholar was unavailable (${result.error}); results from OpenAlex.`,
      };
      return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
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
      source: 'semantic_scholar',
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    };
  },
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
        .describe(
          'Paper ID (S2 ID, DOI like "10.1234/...", arXiv ID, or PhilArchive 5-letter code)',
        ),
    },
  },
  async ({ paper_id }) => {
    // Check if it looks like a PhilArchive handle (e.g. VAROAT, VERTRO-29)
    if (looksLikePhilArchiveCode(paper_id)) {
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
      // S2 has no record. For a DOI, fall back to CrossRef for authoritative
      // metadata (philosophy/humanities DOIs are often missing from S2) and
      // resolve an open-access PDF via the chain.
      if (/^10\.\d{4,9}\//.test(paper_id)) {
        const cr = await getCrossRefWork(paper_id);
        if (cr) {
          const resolution = await resolvePdf({ doi: paper_id, title: cr.title });
          const output = {
            paper: {
              id: cr.doi,
              title: cr.title,
              authors: cr.authors,
              year: cr.year,
              abstract: cr.abstract,
              citationCount: cr.citationCount,
              doi: cr.doi,
              journal: cr.journal,
              type: cr.type,
              pdfUrl: resolution.pdfUrl,
              pdfSource: resolution.source,
              agentFetchable: resolution.agentFetchable,
              url: cr.url,
              source: 'crossref',
            },
          };
          return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
        }
      }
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
  },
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
  },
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
  },
);

// =============================================================================
// Tool 5: Get Related Papers
// =============================================================================
server.registerTool(
  'get_related',
  {
    title: 'Get Related Papers',
    description:
      'Get papers similar to a given paper (recommendations based on SPECTER embeddings).',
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
  },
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
    if (looksLikePhilArchiveCode(paper_id)) {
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
                  agentFetchable: false,
                  note: 'PhilArchive URL is best-effort: philarchive.org is behind Cloudflare for automated clients, so open it in a browser.',
                  paperId: paRecord.id,
                  title: paRecord.title,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
    }

    // Anchor metadata via S2 (DOI, title, S2 open-access PDF), then run the full
    // open-access resolver chain: S2 -> Unpaywall -> OpenAlex -> PhilArchive.
    const s2Paper = await getSemanticScholarPaper(paper_id);

    if (!s2Paper) {
      // No S2 record. If the id looks like a DOI, still try OA resolution by DOI.
      const looksLikeDoi = /^10\.\d{4,9}\//.test(paper_id);
      if (looksLikeDoi) {
        const resolution = await resolvePdf({ doi: paper_id });
        if (resolution.pdfUrl || resolution.landingPageUrl) {
          return {
            content: [
              { type: 'text', text: JSON.stringify({ ...resolution, paperId: paper_id }, null, 2) },
            ],
          };
        }
      }
      return {
        content: [{ type: 'text', text: `Paper not found: ${paper_id}` }],
        isError: true,
      };
    }

    const enriched = enrichWithPhilArchive(s2Paper);
    const resolution = await resolvePdf({
      doi: s2Paper.doi,
      openAccessPdfUrl: s2Paper.openAccessPdfUrl,
      title: s2Paper.title,
      philarchiveUrl: enriched.philarchive?.pdfUrl,
      philarchiveConfidence: enriched.philarchive?.matchConfidence,
    });

    const note =
      resolution.source === 'philarchive'
        ? 'PhilArchive URL is best-effort and may require opening in a browser (philarchive.org is behind Cloudflare for automated clients).'
        : resolution.source === 'none'
          ? 'No open access PDF found via Semantic Scholar, Unpaywall, OpenAlex, or PhilArchive.'
          : undefined;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              pdfUrl: resolution.pdfUrl,
              landingPageUrl: resolution.landingPageUrl,
              source: resolution.source,
              agentFetchable: resolution.agentFetchable,
              oaStatus: resolution.oaStatus,
              paperId: s2Paper.id,
              doi: s2Paper.doi,
              title: s2Paper.title,
              note,
              philarchiveMatch: enriched.philarchive
                ? {
                    id: enriched.philarchive.id,
                    confidence: enriched.philarchive.matchConfidence,
                    method: enriched.philarchive.matchMethod,
                  }
                : undefined,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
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
  },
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
  },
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
  },
);

// =============================================================================
// Tool 10: Search OpenAlex (open-access discovery)
// =============================================================================
server.registerTool(
  'search_openalex',
  {
    title: 'Search OpenAlex (open access)',
    description:
      'Search papers via OpenAlex with open-access full-text discovery. Complements Semantic Scholar; OpenAlex and the OA PDFs it points to are reachable by automated clients (unlike PhilArchive, which is Cloudflare-walled). Use philosophy_only to restrict to the OpenAlex Philosophy concept, and open_access_only to return only papers with OA full text.',
    inputSchema: {
      query: z.string().describe('Search query (title, author, keywords)'),
      philosophy_only: z
        .boolean()
        .optional()
        .describe('Restrict to the OpenAlex Philosophy concept (default: false)'),
      year_from: z.number().optional().describe('Publication year start'),
      year_to: z.number().optional().describe('Publication year end'),
      open_access_only: z.boolean().optional().describe('Only papers with open-access full text'),
      limit: z.number().min(1).max(50).optional().describe('Max results (default: 10)'),
    },
  },
  async ({ query, philosophy_only, year_from, year_to, open_access_only, limit }) => {
    const result = await searchOpenAlex({
      query,
      conceptId: philosophy_only ? PHILOSOPHY_CONCEPT_ID : undefined,
      yearFrom: year_from,
      yearTo: year_to,
      openAccessOnly: open_access_only,
      limit: limit ?? 10,
    });

    if (result.error) {
      return {
        content: [{ type: 'text', text: `OpenAlex error: ${result.error}` }],
        isError: true,
      };
    }

    const output = {
      papers: result.works.map((w) => ({
        id: w.id,
        title: w.title,
        authors: w.authors,
        year: w.year,
        doi: w.doi,
        citationCount: w.citationCount,
        isOpenAccess: w.isOpenAccess,
        oaStatus: w.oaStatus,
        pdfUrl: w.pdfUrl ?? null,
        landingPageUrl: w.landingPageUrl,
        abstract: w.abstract,
        venue: w.venue,
        url: w.url,
      })),
      total: result.total,
      source: 'openalex',
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    };
  },
);

// =============================================================================
// Tool 11: Browse PhilPapers Taxonomy
// =============================================================================
server.registerTool(
  'browse_taxonomy',
  {
    title: 'Browse PhilPapers Taxonomy',
    description:
      'Browse the expert-curated PhilPapers category hierarchy (6,134 categories from a cached snapshot — the live PhilPapers API is Cloudflare-blocked). Omit category_id for the top-level areas; pass category_id to list its subcategories; pass query to find categories by name. To get papers in a category, take its name and call search_openalex or search_papers.',
    inputSchema: {
      category_id: z
        .string()
        .optional()
        .describe('Category ID to list children of. Omit for top-level areas.'),
      query: z
        .string()
        .optional()
        .describe('Find categories whose name matches this text (overrides category_id).'),
      limit: z
        .number()
        .min(1)
        .max(200)
        .optional()
        .describe('Max categories to return (default 50)'),
    },
  },
  async ({ category_id, query, limit }) => {
    const max = limit ?? 50;

    if (query) {
      const matches = findCategories(query, max);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { query, matches, count: matches.length, source: 'philpapers_taxonomy' },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (category_id) {
      const category = getCategoryById(category_id);
      if (!category) {
        return {
          content: [{ type: 'text', text: `Category not found: ${category_id}` }],
          isError: true,
        };
      }
      const children = getChildCategories(category_id).slice(0, max);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                category,
                children,
                childCount: category.childCount,
                source: 'philpapers_taxonomy',
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    const top = getTopLevelCategories().slice(0, max);
    const stats = getTaxonomyStats();
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              topLevel: top,
              totalCategories: stats.totalCategories,
              source: 'philpapers_taxonomy',
              hint: 'Pass a category_id to drill down, or query to search categories by name.',
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

// =============================================================================
// Tool 12: Add a paper to the personal library
// =============================================================================
server.registerTool(
  'library_add',
  {
    title: 'Add to Library',
    description:
      'Save a paper to your personal library (the arxiv-sanity "library" primitive). Resolves metadata from Semantic Scholar (or CrossRef for a bare DOI) and stores it with optional tags and a note. The saved set is what `recommend` uses to suggest what to read next. Accepts a Semantic Scholar id, DOI, arXiv id, or PhilArchive code.',
    inputSchema: {
      paper_id: z.string().describe('S2 id, DOI, arXiv id, or PhilArchive code'),
      tags: z
        .array(z.string())
        .optional()
        .describe('Optional tags / reading-list buckets (e.g. ["phil-mind", "to-read"])'),
      note: z.string().optional().describe('Optional free-text note'),
    },
  },
  async ({ paper_id, tags, note }) => {
    const entry: LibraryEntry = {
      id: paper_id,
      tags: tags ?? [],
      note,
      addedAt: new Date().toISOString(),
    };

    // Resolve metadata: Semantic Scholar first (also yields the canonical S2 id
    // used to seed recommendations), then CrossRef for a bare DOI S2 lacks.
    // Normalize DOIs to S2's canonical `DOI:<doi>` form for the lookup.
    const s2 = await getSemanticScholarPaper(toS2PaperId(paper_id));
    if (s2) {
      entry.s2Id = s2.id;
      entry.doi = s2.doi;
      entry.title = s2.title;
      entry.authors = s2.authors;
      entry.year = s2.year;
      entry.url = s2.url;
    } else {
      const bareDoi = paper_id.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
      if (/^10\.\d{4,9}\//.test(bareDoi)) {
        const cr = await getCrossRefWork(paper_id);
        if (cr) {
          entry.doi = cr.doi;
          entry.title = cr.title;
          entry.authors = cr.authors;
          entry.year = cr.year;
          entry.url = cr.url;
        }
      } else if (looksLikePhilArchiveCode(paper_id)) {
        // A PhilArchive code (an advertised input type) S2 didn't resolve —
        // populate metadata from the local harvest cache so library_list shows
        // real title/authors instead of blanks (mirrors get_paper).
        const pa = getPhilArchiveById(paper_id.toUpperCase());
        if (pa) {
          entry.title = pa.title;
          entry.authors = pa.authors;
          entry.year = pa.year;
          entry.url = pa.webUrl;
        }
      }
    }

    const lib = loadLibrary();
    const { added } = upsertEntry(lib, entry);
    try {
      saveLibrary(lib);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error('library_add: failed to persist library:', message);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { added: false, error: `Failed to save library: ${message}` },
              null,
              2,
            ),
          },
        ],
      };
    }

    const output = {
      added,
      updated: !added,
      entry,
      librarySize: lib.entries.length,
      ...(entry.s2Id
        ? {}
        : {
            warning:
              'No Semantic Scholar id resolved, so this paper is a weak seed for `recommend`. It is still saved.',
          }),
    };

    return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
  },
);

// =============================================================================
// Tool 13: Remove a paper from the personal library
// =============================================================================
server.registerTool(
  'library_remove',
  {
    title: 'Remove from Library',
    description: 'Remove a saved paper from your personal library by id, S2 id, or DOI.',
    inputSchema: {
      paper_id: z.string().describe('The id, S2 id, or DOI of the paper to remove'),
    },
  },
  async ({ paper_id }) => {
    const lib = loadLibrary();
    const removed = removeEntry(lib, paper_id);
    if (removed) {
      try {
        saveLibrary(lib);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error('library_remove: failed to persist library:', message);
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                { removed: false, error: `Failed to save library: ${message}` },
                null,
                2,
              ),
            },
          ],
        };
      }
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ removed, librarySize: lib.entries.length }, null, 2),
        },
      ],
    };
  },
);

// =============================================================================
// Tool 14: Download Paper (fetch OA PDF → extract text → store as markdown)
// =============================================================================
server.registerTool(
  'download_paper',
  {
    title: 'Download Paper',
    description:
      'Resolve the best open-access PDF for a paper, fetch it, extract its text, and store it as ' +
      'markdown in the shared library (default ~/.arxiv-mcp-server/papers, override with ' +
      'ARXIV_MCP_STORAGE_PATH). Returns a paper_id (slug) to pass to read_paper. PhilArchive PDFs ' +
      'are browser-only (Cloudflare) and are not fetched — the URL is returned to open manually.',
    inputSchema: {
      paper_id: z.string().describe('A DOI, Semantic Scholar id, arXiv id, or PhilArchive code'),
      title: z
        .string()
        .optional()
        .describe('Paper title, used to resolve an OA PDF when no DOI/id match is found'),
    },
  },
  async ({ paper_id, title }) => {
    const result = await downloadPaper({ paperId: paper_id, title });
    const isError = 'error' in result;
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      ...(isError ? { isError: true } : {}),
    };
  },
);

// =============================================================================
// Tool 15: List the personal library
// =============================================================================
server.registerTool(
  'library_list',
  {
    title: 'List Library',
    description:
      'List the papers in your personal library, newest first, optionally filtered to a tag. Also reports the set of tags in use.',
    inputSchema: {
      tag: z.string().optional().describe('Only list papers carrying this tag'),
    },
  },
  async ({ tag }) => {
    const lib = loadLibrary();
    const entries = listEntries(lib, tag);

    const output = {
      tagFilter: tag ?? null,
      count: entries.length,
      tags: allTags(lib),
      papers: entries.map((e) => ({
        id: e.id,
        s2Id: e.s2Id,
        title: e.title,
        authors: e.authors,
        year: e.year,
        doi: e.doi,
        url: e.url,
        tags: e.tags,
        note: e.note,
        addedAt: e.addedAt,
      })),
    };

    return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
  },
);

// =============================================================================
// Tool 15: Recommend papers from the library ("more like these")
// =============================================================================
server.registerTool(
  'recommend',
  {
    title: 'Recommend Papers',
    description:
      'Recommend papers to read next, seeded by your library — the arxiv-sanity "more like these" feature. By default it uses your whole library as positive examples; pass `tag` to recommend from one reading-list bucket, or `paper_ids` to recommend ad hoc from specific papers. Powered by Semantic Scholar SPECTER2 embeddings; papers already in your library are excluded. Without a Semantic Scholar API key this may be rate-limited (HTTP 429).',
    inputSchema: {
      tag: z.string().optional().describe('Seed only from library papers carrying this tag'),
      paper_ids: z
        .array(z.string())
        .optional()
        .describe('Seed from these specific papers instead of the library'),
      limit: z.number().min(1).max(100).optional().describe('Max recommendations (default 20)'),
    },
  },
  async ({ tag, paper_ids, limit }) => {
    const lib = loadLibrary();

    let seeds: string[];
    let basis: Record<string, unknown>;
    if (paper_ids && paper_ids.length > 0) {
      // Normalize ad-hoc seeds (bare arXiv id / DOI URL) to S2's canonical id
      // form, exactly as library_add does — otherwise S2 recommendations return
      // nothing for e.g. `1706.03762` (it needs `ARXIV:1706.03762`). S2 hashes
      // and PhilArchive codes pass through unchanged. (philpapers-mcp#9, Codex P2)
      seeds = paper_ids.map((id) => toS2PaperId(id));
      basis = { source: 'paper_ids', seedCount: seeds.length };
    } else {
      const entries = listEntries(lib, tag);
      seeds = positiveIds(entries);
      basis = { source: 'library', tag: tag ?? null, seedCount: seeds.length };
    }

    if (seeds.length === 0) {
      const reason = tag ? `No library papers with tag "${tag}".` : 'Your library is empty.';
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ...basis,
                recommendations: [],
                count: 0,
                hint: `${reason} Add papers with library_add first.`,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    // Exclude papers already in the library (and the seeds themselves) so
    // recommendations are genuinely new.
    const exclude = new Set<string>();
    for (const e of lib.entries) {
      if (e.s2Id) exclude.add(e.s2Id);
      exclude.add(e.id);
      if (e.doi) exclude.add(e.doi.toLowerCase());
    }
    for (const s of seeds) exclude.add(s);

    const recs = await getRecommendationsFromLists(seeds, [], limit ?? 20);
    const fresh = recs.filter(
      (p) => !exclude.has(p.id) && !(p.doi && exclude.has(p.doi.toLowerCase())),
    );

    const output = {
      basedOn: basis,
      count: fresh.length,
      recommendations: fresh.map((p) => ({
        id: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        abstract: p.abstract,
        doi: p.doi,
        url: p.url,
        openAccessPdfUrl: p.openAccessPdfUrl ?? null,
        citationCount: p.citationCount,
      })),
      ...(fresh.length === 0
        ? {
            hint: 'No recommendations returned. Semantic Scholar may be rate-limited without an API key (set SEMANTIC_SCHOLAR_API_KEY), or the seed ids were not recognized.',
          }
        : {}),
    };

    return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
  },
);

// =============================================================================
// Tool 17: Read Paper (read back a stored paper, paginated)
// =============================================================================
server.registerTool(
  'read_paper',
  {
    title: 'Read Paper',
    description:
      'Read back the markdown text of a paper previously stored by download_paper. Supports ' +
      'pagination via start/max_chars. Reads {storageDir}/{paper_id}.md (shared with ' +
      'arxiv-mcp-server). If the paper is not stored, returns an error asking to download_paper first.',
    inputSchema: {
      paper_id: z.string().describe('The slug returned by download_paper'),
      start: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Character offset to start from (default 0)'),
      max_chars: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Maximum characters to return (default 50000)'),
    },
  },
  async ({ paper_id, start, max_chars }) => {
    const result = await readStoredPaper(paper_id, start ?? 0, max_chars ?? 50000);
    const isError = 'error' in result;
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      ...(isError ? { isError: true } : {}),
    };
  },
);

// =============================================================================
// Start Server
// =============================================================================
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    'Philosophy Papers MCP server running (Semantic Scholar + OpenAlex + Unpaywall + PhilArchive)',
  );
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
