/**
 * Semantic Scholar API Adapter
 *
 * Based on: RES-2026-01-22-002-semantic-scholar-api.md
 * API Docs: https://api.semanticscholar.org/api-docs/
 */

import { fetchWithRetry } from '../utils/http.js';
import { createRateLimiter } from '../utils/rate-limit.js';

// Types
export interface SemanticScholarPaper {
  id: string;
  title: string;
  authors: string[];
  year?: number;
  abstract?: string;
  citationCount?: number;
  influentialCitationCount?: number;
  tldr?: string;
  fieldsOfStudy?: string[];
  url?: string;
  openAccessPdfUrl?: string;
  doi?: string;
}

export interface SearchOptions {
  query: string;
  fieldsOfStudy?: string;
  yearFrom?: number;
  yearTo?: number;
  minCitationCount?: number;
  openAccessOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface SearchResult {
  papers: SemanticScholarPaper[];
  total: number;
  offset: number;
  error?: string;
}

// Constants
const GRAPH_API_BASE = 'https://api.semanticscholar.org/graph/v1';
const RECOMMENDATIONS_API_BASE = 'https://api.semanticscholar.org/recommendations/v1';

// Fields to request for search results
const SEARCH_FIELDS = [
  'paperId',
  'title',
  'authors',
  'year',
  'abstract',
  'citationCount',
  'influentialCitationCount',
  'tldr',
  'fieldsOfStudy',
  'url',
  'openAccessPdf',
  'externalIds',
].join(',');

// Fields for paper details (includes more)
const PAPER_FIELDS = [
  'paperId',
  'title',
  'authors',
  'year',
  'abstract',
  'citationCount',
  'influentialCitationCount',
  'referenceCount',
  'tldr',
  'fieldsOfStudy',
  'url',
  'openAccessPdf',
  'externalIds',
].join(',');

// Fields for citations/references/related
const CITATION_FIELDS = ['paperId', 'title', 'authors', 'year', 'citationCount'].join(',');

/**
 * Normalize an identifier to Semantic Scholar's canonical paper-id form:
 * - a bare DOI / doi.org URL → `DOI:<doi>` (S2 also resolves bare DOIs, so this
 *   is canonicalization);
 * - a bare arXiv id → `ARXIV:<id>` — REQUIRED: S2 404s on a bare arXiv id like
 *   `1706.03762` but resolves `ARXIV:1706.03762`. Covers new-style `YYMM.NNNNN`
 *   and legacy `archive/YYMMNNN` (with optional `vN`).
 * Everything else — S2 hashes, already-prefixed ids, PhilArchive codes — passes
 * through unchanged.
 */
export function toS2PaperId(raw: string): string {
  const trimmed = raw.trim();
  const bareDoi = trimmed.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
  if (/^10\.\d{4,9}\/\S+$/.test(bareDoi)) return `DOI:${bareDoi}`;
  if (/^\d{4}\.\d{4,5}(v\d+)?$/.test(trimmed)) return `ARXIV:${trimmed}`;
  if (/^[a-z-]+(\.[A-Z]{2,})?\/\d{7}(v\d+)?$/.test(trimmed)) return `ARXIV:${trimmed}`;
  return trimmed;
}

/** Get API key at runtime */
function getApiKey(): string | undefined {
  return process.env.SEMANTIC_SCHOLAR_API_KEY;
}

/**
 * Self-throttle to honor Semantic Scholar's rate limit: 1 request/second
 * CUMULATIVE across all endpoints (per the API-key grant email). A single
 * limiter shared by EVERY S2 call below spaces requests ~1.1s apart to stay
 * safely under the threshold — proactive, unlike `fetchWithRetry`'s reactive
 * 429 backoff. Override/tune (or set 0 to disable) with
 * SEMANTIC_SCHOLAR_MIN_INTERVAL_MS; auto-disabled under the unit-test runner.
 */
function s2MinIntervalMs(): number {
  const override = process.env.SEMANTIC_SCHOLAR_MIN_INTERVAL_MS;
  if (override !== undefined) {
    const n = Number(override);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  if (process.env.VITEST) return 0;
  return 1100;
}

const s2Limiter = createRateLimiter(s2MinIntervalMs);

/**
 * All Semantic Scholar HTTP goes through here: global throttle + shared retry.
 *
 * The limiter only spaces the START of consecutive scheduled calls. A 429/5xx
 * retry happens INSIDE a single slot via `fetchWithRetry`, whose default backoff
 * starts at 500ms — so without this floor a transient failure could fire a retry
 * <1.1s after the first request and breach the cumulative 1 req/s budget. We
 * therefore raise `fetchWithRetry`'s base backoff to the throttle interval so
 * every within-slot retry also respects it. (Re-scheduling each retry through
 * the limiter — the other obvious fix — would self-deadlock: `schedule()` chains
 * onto the tail promise that the running task itself is.) A server `Retry-After`
 * remains authoritative when present.
 */
function s2Fetch(url: string, init: RequestInit = {}): Promise<Response> {
  const intervalMs = s2MinIntervalMs();
  const retryOpts = intervalMs > 0 ? { baseDelayMs: intervalMs } : {};
  return s2Limiter.schedule(() => fetchWithRetry(url, init, retryOpts));
}

/** Build headers for API requests */
function buildHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  const apiKey = getApiKey();
  if (apiKey) {
    headers['x-api-key'] = apiKey;
  }

  return headers;
}

/** Parse API paper response into our format */
function parsePaper(data: Record<string, unknown>): SemanticScholarPaper {
  const authors = Array.isArray(data.authors)
    ? data.authors.map((a: { name?: string }) => a.name || 'Unknown')
    : [];

  const tldr = data.tldr as { text?: string } | undefined;
  const openAccessPdf = data.openAccessPdf as { url?: string } | undefined;
  const externalIds = data.externalIds as { DOI?: string } | undefined;

  return {
    id: String(data.paperId || ''),
    title: String(data.title || ''),
    authors,
    year: typeof data.year === 'number' ? data.year : undefined,
    abstract: typeof data.abstract === 'string' ? data.abstract : undefined,
    citationCount: typeof data.citationCount === 'number' ? data.citationCount : undefined,
    influentialCitationCount:
      typeof data.influentialCitationCount === 'number' ? data.influentialCitationCount : undefined,
    tldr: tldr?.text,
    fieldsOfStudy: Array.isArray(data.fieldsOfStudy) ? data.fieldsOfStudy : undefined,
    url: typeof data.url === 'string' ? data.url : undefined,
    openAccessPdfUrl: openAccessPdf?.url,
    doi: externalIds?.DOI,
  };
}

/**
 * Search for papers by keyword
 */
export async function searchSemanticScholar(options: SearchOptions): Promise<SearchResult> {
  try {
    const url = new URL(`${GRAPH_API_BASE}/paper/search`);
    url.searchParams.set('query', options.query);
    url.searchParams.set('fields', SEARCH_FIELDS);

    if (options.fieldsOfStudy) {
      url.searchParams.set('fieldsOfStudy', options.fieldsOfStudy);
    }

    if (options.yearFrom !== undefined || options.yearTo !== undefined) {
      const yearRange = `${options.yearFrom ?? ''}-${options.yearTo ?? ''}`;
      url.searchParams.set('year', yearRange);
    }

    if (options.minCitationCount !== undefined) {
      url.searchParams.set('minCitationCount', options.minCitationCount.toString());
    }

    if (options.openAccessOnly) {
      url.searchParams.set('openAccessPdf', 'true');
    }

    if (options.limit !== undefined) {
      url.searchParams.set('limit', Math.min(options.limit, 100).toString());
    }

    if (options.offset !== undefined) {
      url.searchParams.set('offset', options.offset.toString());
    }

    const response = await s2Fetch(url.toString(), {
      headers: buildHeaders(),
    });

    if (!response.ok) {
      if (response.status === 429) {
        return {
          papers: [],
          total: 0,
          offset: 0,
          error: 'Rate limit exceeded. Please try again later.',
        };
      }
      return {
        papers: [],
        total: 0,
        offset: 0,
        error: `API error: ${response.status} ${response.statusText}`,
      };
    }

    const data = (await response.json()) as {
      total?: number;
      offset?: number;
      data?: Record<string, unknown>[];
    };

    const papers = (data.data || []).map(parsePaper);

    return {
      papers,
      total: data.total ?? papers.length,
      offset: data.offset ?? 0,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('Semantic Scholar search failed:', message);
    return {
      papers: [],
      total: 0,
      offset: 0,
      error: message,
    };
  }
}

/**
 * Get details for a single paper by ID
 */
export async function getSemanticScholarPaper(
  paperId: string,
): Promise<SemanticScholarPaper | null> {
  try {
    const url = new URL(`${GRAPH_API_BASE}/paper/${encodeURIComponent(paperId)}`);
    url.searchParams.set('fields', PAPER_FIELDS);

    const response = await s2Fetch(url.toString(), {
      headers: buildHeaders(),
    });

    if (!response.ok) {
      if (response.status === 404) {
        return null;
      }
      console.error(`Semantic Scholar paper fetch failed: ${response.status}`);
      return null;
    }

    const data = (await response.json()) as Record<string, unknown>;
    return parsePaper(data);
  } catch (error) {
    console.error('Semantic Scholar paper fetch failed:', error);
    return null;
  }
}

/**
 * Get papers similar to a given paper (recommendations)
 */
export async function getRelatedPapers(
  paperId: string,
  limit: number = 10,
): Promise<SemanticScholarPaper[]> {
  try {
    const url = new URL(`${RECOMMENDATIONS_API_BASE}/papers/${encodeURIComponent(paperId)}/`);
    url.searchParams.set('fields', CITATION_FIELDS);
    url.searchParams.set('limit', Math.min(limit, 500).toString());

    const response = await s2Fetch(url.toString(), {
      headers: buildHeaders(),
    });

    if (!response.ok) {
      console.error(`Semantic Scholar recommendations failed: ${response.status}`);
      return [];
    }

    const data = (await response.json()) as {
      recommendedPapers?: Record<string, unknown>[];
    };

    return (data.recommendedPapers || []).map(parsePaper);
  } catch (error) {
    console.error('Semantic Scholar recommendations failed:', error);
    return [];
  }
}

/**
 * Recommend papers from a SET of seed papers ("more like these").
 *
 * Same SPECTER2-embedding engine as `getRelatedPapers`, but seeded by a whole
 * library / reading list via S2's multi-paper recommendations endpoint (POST
 * positive + optional negative ids → ranked candidates). This is the arxiv-sanity
 * pattern — positive examples in, ranked recommendations out — computed
 * server-side, so no local embedding index is needed. Returns [] for an empty
 * seed list or on any error (keyless S2 may 429).
 */
export async function getRecommendationsFromLists(
  positivePaperIds: string[],
  negativePaperIds: string[] = [],
  limit: number = 20,
): Promise<SemanticScholarPaper[]> {
  if (positivePaperIds.length === 0) return [];

  try {
    const url = new URL(`${RECOMMENDATIONS_API_BASE}/papers/`);
    url.searchParams.set('fields', SEARCH_FIELDS);
    url.searchParams.set('limit', Math.min(limit, 500).toString());

    const response = await s2Fetch(url.toString(), {
      method: 'POST',
      headers: { ...buildHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ positivePaperIds, negativePaperIds }),
    });

    if (!response.ok) {
      console.error(`Semantic Scholar list recommendations failed: ${response.status}`);
      return [];
    }

    const data = (await response.json()) as {
      recommendedPapers?: Record<string, unknown>[];
    };

    return (data.recommendedPapers || []).map(parsePaper);
  } catch (error) {
    console.error('Semantic Scholar list recommendations failed:', error);
    return [];
  }
}

/**
 * Get papers that cite the given paper
 */
export async function getCitations(
  paperId: string,
  limit: number = 100,
): Promise<SemanticScholarPaper[]> {
  try {
    const url = new URL(`${GRAPH_API_BASE}/paper/${encodeURIComponent(paperId)}/citations`);
    url.searchParams.set('fields', CITATION_FIELDS);
    url.searchParams.set('limit', Math.min(limit, 1000).toString());

    const response = await s2Fetch(url.toString(), {
      headers: buildHeaders(),
    });

    if (!response.ok) {
      console.error(`Semantic Scholar citations failed: ${response.status}`);
      return [];
    }

    const data = (await response.json()) as {
      data?: Array<{ citingPaper?: Record<string, unknown> }>;
    };

    return (data.data || [])
      .filter((item) => item.citingPaper)
      .map((item) => parsePaper(item.citingPaper!));
  } catch (error) {
    console.error('Semantic Scholar citations failed:', error);
    return [];
  }
}

/**
 * Get papers referenced by the given paper
 */
export async function getReferences(
  paperId: string,
  limit: number = 100,
): Promise<SemanticScholarPaper[]> {
  try {
    const url = new URL(`${GRAPH_API_BASE}/paper/${encodeURIComponent(paperId)}/references`);
    url.searchParams.set('fields', CITATION_FIELDS);
    url.searchParams.set('limit', Math.min(limit, 1000).toString());

    const response = await s2Fetch(url.toString(), {
      headers: buildHeaders(),
    });

    if (!response.ok) {
      console.error(`Semantic Scholar references failed: ${response.status}`);
      return [];
    }

    const data = (await response.json()) as {
      data?: Array<{ citedPaper?: Record<string, unknown> }>;
    };

    return (data.data || [])
      .filter((item) => item.citedPaper)
      .map((item) => parsePaper(item.citedPaper!));
  } catch (error) {
    console.error('Semantic Scholar references failed:', error);
    return [];
  }
}
