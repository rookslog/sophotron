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
  categoryLens,
  categoryRegionPapers,
  type CategoryLensResult,
  type BuildDiagnostics,
} from './services/taxonomy-bridge.js';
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
  name: 'sophotron',
  version: '0.3.0',
});

/**
 * Shape a category-lens result (Phase B2) for a tool response. The lens is an
 * INFERRED semantic ordering (D-016) — these strings are an acceptance criterion
 * (BUILD-PLAN B2): they must read as "a semantic lens over an inferred mapping,
 * not an authoritative index."
 *
 * Contract-preserving by design (review B2): the re-ranked papers stay under the
 * tool's CANONICAL key (`papers` / `related`) as ONE flat, proximity-ordered list
 * — a naive client that reads `result.papers` keeps working when the lens fires.
 * Each paper gains a RELATIVE proximity frame (rank/percentile — never an absolute
 * cosine, SPECTER2 is anisotropic), a membership-neutral `tier`
 * (`nearer`/`farther`/`unplaceable`), and `placement:"inferred"`. Unplaceable
 * (no-embedding) papers are surfaced last, never dropped. `tierCounts` is the
 * at-a-glance two-tier summary.
 */
function lensResponse<T extends { id: string }>(
  lens: CategoryLensResult<T>,
  listKey: 'papers' | 'related',
  base: Record<string, unknown>,
) {
  const placedPapers = lens.placed.map((p) => ({
    ...p.paper,
    placement: 'inferred' as const,
    tier: p.tier,
    proximityRank: p.rank,
    proximityPercentile: p.percentile,
  }));
  const tierCounts = {
    nearer: lens.placed.filter((p) => p.tier === 'nearer').length,
    farther: lens.placed.filter((p) => p.tier === 'farther').length,
    unplaceable: lens.placed.filter((p) => p.tier === 'unplaceable').length,
  };

  // coverage gloss + tier definitions ride in `note`; `caveat` carries the
  // category-level reliability statement (kept machine-distinct, review B2).
  const tierGloss =
    'Papers stay under the standard key, ordered by proximity to the inferred region and tagged tier: "nearer" (upper half by proximity rank), "farther" (lower half), "unplaceable" (no SPECTER2 embedding — the coverage hole, surfaced not dropped). coverage = embedded of considered (the result set). Relative ranking only, not a membership claim.';
  let note: string;
  if (lens.coverage.considered > 0 && lens.coverage.embedded === 0) {
    // A wholly-failed result-set embedding batch is caught upstream (categoryLens
    // returns null + `unavailable`), so reaching here with embedded===0 means the
    // result papers genuinely carry NO SPECTER2 embedding — a coverage hole, not a
    // transient outage. Label it as such, not "rate-limited" (PR #20 finding).
    note = `Could not place any result against "${lens.category.name}" — these papers carry no SPECTER2 embedding (a genuine coverage hole, common for older / humanities papers; a transient S2 outage would have been reported as "unavailable" instead). Order is unchanged and every paper is tier:"unplaceable". Not evidence that nothing is near the category.`;
  } else if (lens.confidence === 'low') {
    note = `LOW CONFIDENCE: "${lens.category.name}" is a fine-grained category whose inferred region is UNVALIDATED — treat this ordering as a weak suggestion. A semantic lens over an inferred mapping, not an authoritative index. ${tierGloss}`;
  } else {
    note = `Re-ranked as a semantic lens over an inferred mapping (category name → SPECTER2 region), not an authoritative PhilPapers index. ${tierGloss}`;
  }

  return {
    ...base,
    [listKey]: placedPapers,
    category: lens.category,
    lens: 'inferred-semantic-region',
    confidence: lens.confidence,
    caveat: lens.caveat,
    coverage: lens.coverage,
    tierCounts,
    note,
  };
}

// =============================================================================
// Tool 1: Search Papers (via Semantic Scholar)
// =============================================================================
server.registerTool(
  'search_papers',
  {
    title: 'Search Philosophy Papers',
    description:
      'Search for philosophy papers using Semantic Scholar. Returns metadata, abstracts, and PDF URLs where available. Pass category_id (from browse_taxonomy) to re-rank results as a semantic lens over an inferred PhilPapers-category region — papers stay under "papers", each tagged with a relative proximity tier ("nearer"/"farther"/"unplaceable"); this is a "near category C" ordering, not an authoritative classification.',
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
      category_id: z
        .string()
        .optional()
        .describe(
          'PhilPapers category id (from browse_taxonomy). When set, re-ranks "papers" as a SEMANTIC LENS over an inferred category region — each paper gains a relative proximity tier ("nearer"/"farther"/"unplaceable") + proximityRank; NOT an authoritative classification. Coarse/distinct categories are more reliable; fine-grained leaves are flagged low-confidence. Skipped on the OpenAlex fallback (needs Semantic Scholar ids).',
        ),
    },
  },
  async ({
    query,
    fields_of_study,
    year_from,
    year_to,
    open_access_only,
    limit,
    offset,
    category_id,
  }) => {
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

      const note = category_id
        ? `Semantic Scholar was unavailable (${result.error}); results from OpenAlex. The category lens was skipped — it needs Semantic Scholar ids.`
        : `Semantic Scholar was unavailable (${result.error}); results from OpenAlex.`;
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
        note,
      };
      return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
    }

    // Enrich with PhilArchive data for PDF fallback
    const enrichedPapers = enrichPapers(result.papers);
    const mapped = enrichedPapers.map((p) => ({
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
    }));

    // Category lens (Phase B2): re-rank as an inferred semantic region, not a
    // classification. A null lens (unknown category / coverage hole) degrades to
    // the unranked results with a note — never an error on a search.
    // Skip the lens entirely when there are no base results to rank: building a
    // centroid (an S2 call) to "re-rank" zero papers is wasted work and emits a
    // vacuous lens. Empty results fall through to the plain return (PR #20 codex).
    if (category_id && mapped.length > 0) {
      const diag: BuildDiagnostics = {};
      const lens = await categoryLens(category_id, mapped, (p) => p.id, {}, diag);
      if (lens) {
        const output = lensResponse(lens, 'papers', {
          query,
          total: result.total,
          offset: result.offset,
          source: 'semantic_scholar',
        });
        return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
      }
      // A null lens degrades to unranked results. Distinguish a transient S2
      // outage (retryable) from a permanent unknown-id/coverage-hole miss so we
      // don't report a rate-limit as "no such region" (PR #20 codex finding).
      const output = {
        papers: mapped,
        total: result.total,
        offset: result.offset,
        source: 'semantic_scholar',
        ...(diag.unavailable ? { unavailable: diag.unavailable } : {}),
        note: diag.unavailable
          ? `Semantic Scholar was unavailable (${diag.unavailable}) while building the "${category_id}" region — the category lens was skipped (retryable; keyless S2 commonly rate-limits). Returning unranked results; retry to get the category ordering.`
          : `No inferred region for category "${category_id}" (unknown id or no embeddable seeds); returning unranked results.`,
      };
      return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
    }

    const output = {
      papers: mapped,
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
    const { paper: s2Paper, error: s2Error } = await getSemanticScholarPaper(paper_id);

    if (!s2Paper) {
      // S2 has no record (or was unavailable). For a DOI, fall back to CrossRef for
      // authoritative metadata (philosophy/humanities DOIs are often missing from S2)
      // and resolve an open-access PDF via the chain — this also RECOVERS from a
      // transient S2 outage whenever CrossRef is reachable.
      if (/^10\.\d{4,9}\//.test(paper_id)) {
        const cr = await getCrossRefWork(paper_id);
        if (cr) {
          const resolution = await resolvePdf({ doi: paper_id, title: cr.title });
          // Surface an UNCONFIRMED-negative note only when no real PDF resolved: if
          // EITHER S2 (the DOI lookup) or the OA chain failed transiently AND we still
          // have no pdfUrl, the negative is unproven (D-017; codex P2 extends F-γ). A
          // recovered direct PDF makes any S2 429 moot — no false warning then.
          const crPdfOutage = resolution.pdfUrl
            ? undefined
            : (resolution.upstreamUnavailable ?? s2Error);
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
              // The metadata resolved (via CrossRef), but if an upstream source hit a
              // transient outage, pdfUrl:null / pdfSource:'none' is an UNCONFIRMED
              // negative, not a confident "no PDF" — say so (D-017; review F-γ + codex P2).
              // No isError: the paper lookup itself succeeded.
              ...(crPdfOutage
                ? {
                    pdfNote: `Open-access availability could not be confirmed — an upstream source was unavailable (${crPdfOutage}); retry. pdfUrl/pdfSource reflect only what resolved.`,
                  }
                : {}),
              url: cr.url,
              source: 'crossref',
            },
          };
          return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
        }
      }
      // Nothing recovered. If S2 failed TRANSIENTLY (vs a genuine 404), a rate-limit
      // must not masquerade as "paper not found" — surface it as retryable (D-017).
      if (s2Error) {
        const output = {
          paper_id,
          unavailable: s2Error,
          note: `Semantic Scholar was unavailable (${s2Error}) — this is NOT a claim that the paper does not exist. Retry; keyless S2 commonly rate-limits.`,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          isError: true,
        };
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
    const result = await getCitations(paper_id, limit ?? 50);

    // A transient S2 outage must not be reported as `count: 0` ("this paper has no
    // citations") — surface it as retryable, mirroring get_related / search_papers
    // (D-017, the F1–F6 follow-up).
    if (result.error && result.papers.length === 0) {
      const output = {
        citations: [],
        count: 0,
        unavailable: result.error,
        note: `Semantic Scholar was unavailable (${result.error}) — this is NOT a claim that the paper has no citations. Retry; keyless S2 commonly rate-limits.`,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        isError: true,
      };
    }

    const output = {
      citations: result.papers.map((p) => ({
        id: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        citationCount: p.citationCount,
      })),
      count: result.papers.length,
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
    const result = await getReferences(paper_id, limit ?? 50);

    // A transient S2 outage must not be reported as `count: 0` ("this paper cites
    // nothing") — surface it as retryable, mirroring get_related (D-017).
    if (result.error && result.papers.length === 0) {
      const output = {
        references: [],
        count: 0,
        unavailable: result.error,
        note: `Semantic Scholar was unavailable (${result.error}) — this is NOT a claim that the paper has no references. Retry; keyless S2 commonly rate-limits.`,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        isError: true,
      };
    }

    const output = {
      references: result.papers.map((p) => ({
        id: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        citationCount: p.citationCount,
      })),
      count: result.papers.length,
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
      'Get papers similar to a given paper (recommendations based on SPECTER embeddings). Pass category_id (from browse_taxonomy) to re-rank the related set as a semantic lens over an inferred PhilPapers-category region — papers stay under "related", each tagged with a relative proximity tier; a "related, and near category C" ordering, not an authoritative classification.',
    inputSchema: {
      paper_id: z.string().describe('Paper ID (S2 ID or DOI)'),
      limit: z.number().min(1).max(100).optional().describe('Max results (default: 10)'),
      category_id: z
        .string()
        .optional()
        .describe(
          'PhilPapers category id (from browse_taxonomy). When set, re-ranks "related" as a SEMANTIC LENS over an inferred category region — each paper gains a relative proximity tier ("nearer"/"farther"/"unplaceable") + proximityRank; not an authoritative classification. Coarse categories are more reliable; fine-grained leaves are flagged low-confidence.',
        ),
    },
  },
  async ({ paper_id, limit, category_id }) => {
    const relatedResult = await getRelatedPapers(paper_id, limit ?? 10);

    // A transient recommendations-endpoint outage must not masquerade as "no
    // related papers" — nor, with a category_id, as a confident empty lens (the
    // recommendations API 429s independently of the graph API). Surface it as
    // retryable, mirroring search_papers' error-divert (PR #20 5th instance).
    if (relatedResult.error && relatedResult.papers.length === 0) {
      const output = {
        related: [],
        count: 0,
        unavailable: relatedResult.error,
        note: `Semantic Scholar (recommendations) was unavailable (${relatedResult.error}) — this is NOT a claim that the paper has no related papers. Retry; keyless S2 commonly rate-limits.`,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        isError: true,
      };
    }
    const related = relatedResult.papers;

    // Enrich with PhilArchive for PDF access
    const enrichedRelated = enrichPapers(related);
    const mapped = enrichedRelated.map((p) => ({
      id: p.id,
      title: p.title,
      authors: p.authors,
      year: p.year,
      citationCount: p.s2?.citationCount,
      pdfUrl: p.pdfUrl,
      pdfSource: p.pdfSource,
    }));

    // Skip the lens entirely when there are no base results to rank: building a
    // centroid (an S2 call) to "re-rank" zero papers is wasted work and emits a
    // vacuous lens. Empty results fall through to the plain return (PR #20 codex).
    if (category_id && mapped.length > 0) {
      const diag: BuildDiagnostics = {};
      const lens = await categoryLens(category_id, mapped, (p) => p.id, {}, diag);
      if (lens) {
        const output = lensResponse(lens, 'related', { count: mapped.length });
        return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
      }
      // Null lens → unranked fallback; a transient S2 outage is reported as
      // retryable, not as a permanent no-region miss (PR #20 codex finding).
      const output = {
        related: mapped,
        count: mapped.length,
        ...(diag.unavailable ? { unavailable: diag.unavailable } : {}),
        note: diag.unavailable
          ? `Semantic Scholar was unavailable (${diag.unavailable}) while building the "${category_id}" region — the category lens was skipped (retryable; keyless S2 commonly rate-limits). Returning unranked results; retry to get the category ordering.`
          : `No inferred region for category "${category_id}" (unknown id or no embeddable seeds); returning unranked results.`,
      };
      return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
    }

    const output = {
      related: mapped,
      count: mapped.length,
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
    const { paper: s2Paper, error: s2Error } = await getSemanticScholarPaper(paper_id);

    if (!s2Paper) {
      // No S2 record (or S2 was unavailable). If the id looks like a DOI, still try
      // OA resolution by DOI — recovers a PDF even when S2 itself 429'd.
      const looksLikeDoi = /^10\.\d{4,9}\//.test(paper_id);
      let doiResolution: Awaited<ReturnType<typeof resolvePdf>> | undefined;
      if (looksLikeDoi) {
        doiResolution = await resolvePdf({ doi: paper_id });
        if (doiResolution.pdfUrl || doiResolution.landingPageUrl) {
          // If we recovered only a landing page (no direct PDF), the "no direct PDF"
          // half is UNPROVEN whenever an upstream source was unavailable — S2 (its
          // openAccessPdf went unchecked when S2 429'd) OR the OA chain (the resolver
          // carries upstreamUnavailable through landing-only results). Flag it so a
          // landing page isn't mistaken for the confirmed best (D-017; codex P2). A real
          // pdfUrl makes any outage moot — no note then.
          const landingOnlyOutage = !doiResolution.pdfUrl
            ? (s2Error ?? doiResolution.upstreamUnavailable)
            : undefined;
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    ...doiResolution,
                    paperId: paper_id,
                    ...(landingOnlyOutage
                      ? {
                          unavailable: landingOnlyOutage,
                          note: `Resolved a landing page, but an upstream source was unavailable (${landingOnlyOutage}) so a direct PDF could not be confirmed — retry for a possible direct link.`,
                        }
                      : {}),
                  },
                  null,
                  2,
                ),
              },
            ],
            // A landing-page-only result with an unconfirmed direct-PDF negative is
            // retryable — surface isError so clients don't cache it as a confirmed PDF
            // lookup, consistent with the main get_pdf path (D-017; codex P2).
            ...(landingOnlyOutage ? { isError: true } : {}),
          };
        }
      }
      // Nothing recovered. If an upstream source failed TRANSIENTLY (S2 here, plus
      // the OA chain once Tier 2 threads it through), this is a retryable outage,
      // NOT a confident "paper not found" (D-017).
      const upstreamError = s2Error ?? doiResolution?.upstreamUnavailable;
      if (upstreamError) {
        const output = {
          paperId: paper_id,
          unavailable: upstreamError,
          note: `An upstream source was unavailable (${upstreamError}) — this is NOT a confident "not found / no PDF". Retry; keyless S2 commonly rate-limits.`,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          isError: true,
        };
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

    // A transient OA-source outage during resolution must not be reported as a
    // confident "no open access PDF found" (D-017) — say it's unconfirmed/retryable.
    const note =
      resolution.source === 'philarchive'
        ? 'PhilArchive URL is best-effort and may require opening in a browser (philarchive.org is behind Cloudflare for automated clients).'
        : resolution.source === 'none'
          ? resolution.upstreamUnavailable
            ? `Could not confirm open-access availability — an OA source was unavailable (${resolution.upstreamUnavailable}). This is NOT a confident "no PDF"; retry.`
            : 'No open access PDF found via Semantic Scholar, Unpaywall, OpenAlex, or PhilArchive.'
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
              ...(resolution.upstreamUnavailable
                ? { unavailable: resolution.upstreamUnavailable }
                : {}),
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
      ...(resolution.upstreamUnavailable ? { isError: true } : {}),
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
      'Browse the expert-curated PhilPapers category hierarchy (6,134 categories from a cached snapshot — the live PhilPapers API is Cloudflare-blocked). Omit category_id for the top-level areas; pass category_id to list its subcategories; pass query to find categories by name. With a category_id you can: call category_papers to list influential papers near that category region, or pass it as the category_id param to search_papers / get_related to re-rank by category proximity. (Those are an inferred semantic lens, not an authoritative classification.)',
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
              hint: 'Pass a category_id to drill down, query to search categories by name, or category_papers(category_id) to see influential papers near a category region.',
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
// Tool 18: Papers near a Category Region (inferred — Phase B2)
// =============================================================================
server.registerTool(
  'category_papers',
  {
    title: 'Papers in a Category Region (inferred)',
    description:
      'List influential papers near an INFERRED semantic region for a PhilPapers category. This is a semantic lens over an inferred mapping (category name → SPECTER2 centroid → nearby papers), NOT an authoritative PhilPapers classification or a canonical reading list. Pass a category_id from browse_taxonomy. Coarse/distinct categories (top-level areas, subfields) are MORE reliable but still an unvalidated per-category inference; fine-grained leaves — and miscellaneous/structural buckets and thin regions — are flagged low-confidence. Papers are ranked by influential citation count, each tagged with its relative proximity to the region.',
    inputSchema: {
      category_id: z.string().describe('PhilPapers category id (from browse_taxonomy)'),
      limit: z.number().min(1).max(100).optional().describe('Max papers (default: 20)'),
    },
  },
  async ({ category_id, limit }) => {
    const region = await categoryRegionPapers(category_id, { limit: limit ?? 20 });
    if (!region) {
      // A null region is now a PERMANENT miss: an unknown id, or a genuine
      // coverage hole (seeds found but none carry a SPECTER2 embedding).
      // Transient upstream failures arrive separately as `region.unavailable`.
      return {
        content: [
          {
            type: 'text',
            text: `No inferred region for category "${category_id}": either an unknown id, or a genuine coverage hole (its seed papers carry no SPECTER2 embeddings — common for older/humanities-heavy categories). Use browse_taxonomy to confirm the id.`,
          },
        ],
        isError: true,
      };
    }

    // A transient candidate-search failure is reported honestly as "unavailable",
    // NOT as a confident empty region.
    if (region.unavailable) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                category: region.category,
                lens: 'inferred-semantic-region',
                confidence: region.confidence,
                count: 0,
                papers: [],
                unavailable: region.unavailable,
                note: `Semantic Scholar was unavailable (${region.unavailable}) while listing this region's papers — this is NOT a claim that the region is empty. Retry; keyless S2 commonly rate-limits.`,
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }

    const output = {
      category: region.category,
      lens: 'inferred-semantic-region',
      confidence: region.confidence,
      caveat: region.caveat,
      coverage: region.coverage,
      count: region.papers.length,
      papers: region.papers.map((p) => ({
        id: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        citationCount: p.citationCount,
        influentialCitationCount: p.influentialCitationCount,
        proximityRank: p.rank,
        proximityPercentile: p.percentile,
        placement: 'inferred',
      })),
      note:
        region.confidence === 'low'
          ? `LOW CONFIDENCE: "${region.category.name}" is a fine-grained category whose inferred region is UNVALIDATED — treat as a weak suggestion. A semantic lens over an inferred mapping, not an authoritative index. coverage = embedded of considered (name-matched candidates that carried a SPECTER2 embedding and are shown).`
          : 'Influential papers near an inferred semantic region (category name → SPECTER2 centroid). A semantic lens over an inferred mapping, not an authoritative PhilPapers index. coverage = embedded of considered (name-matched candidates that carried an embedding and are shown).',
    };

    return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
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
    const { paper: s2, error: s2Error } = await getSemanticScholarPaper(toS2PaperId(paper_id));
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
        : s2Error
          ? {
              // S2 was unavailable (429/5xx/network) — the S2 id is UNKNOWN, not
              // absent. Re-adding once S2 is reachable will resolve it. A transient
              // outage must not be reported as a permanent "no S2 id" gap (D-017).
              warning: `Semantic Scholar was unavailable (${s2Error}), so no S2 id was resolved — saved, but a WEAK seed for \`recommend\` until you re-add it (which will resolve the id). Retryable outage, not a permanent gap; keyless S2 commonly rate-limits.`,
            }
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
    // A retryable upstream outage (upstreamUnavailable) must surface as isError too,
    // not just a hard {error}: otherwise download_paper returns a 503-driven "no PDF"
    // as a SUCCESS that a client caches like a genuine negative (D-017; codex P2).
    // Matches get_pdf/get_paper, which also treat upstreamUnavailable as retryable.
    const isError = 'error' in result || 'upstreamUnavailable' in result;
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
      // and PhilArchive codes pass through unchanged. (sophotron#9, Codex P2)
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

    const recsResult = await getRecommendationsFromLists(seeds, [], limit ?? 20);

    // A transient S2 (recommendations) outage must not be reported as "no
    // recommendations" — surface it as retryable, mirroring get_related (D-017).
    if (recsResult.error && recsResult.papers.length === 0) {
      const output = {
        basedOn: basis,
        recommendations: [],
        count: 0,
        unavailable: recsResult.error,
        note: `Semantic Scholar (recommendations) was unavailable (${recsResult.error}) — this is NOT a claim that there is nothing to recommend from your library. Retry; keyless S2 commonly rate-limits.`,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        isError: true,
      };
    }

    const fresh = recsResult.papers.filter(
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
            // Genuine empty: a transient outage would have diverted above, so this
            // is NOT a rate-limit — the seed ids simply yielded nothing (D-017).
            hint: 'No recommendations returned — Semantic Scholar was reachable, so this is a genuine empty (the seed ids may not be recognized, or all candidates were already in your library), not a rate-limit.',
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
