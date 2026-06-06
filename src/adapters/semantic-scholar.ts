/**
 * Semantic Scholar API Adapter
 *
 * Based on: RES-2026-01-22-002-semantic-scholar-api.md
 * API Docs: https://api.semanticscholar.org/api-docs/
 */

import { fetchWithRetry } from '../utils/http.js';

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

/** Get API key at runtime */
function getApiKey(): string | undefined {
  return process.env.SEMANTIC_SCHOLAR_API_KEY;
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

    const response = await fetchWithRetry(url.toString(), {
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

    const response = await fetchWithRetry(url.toString(), {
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

    const response = await fetchWithRetry(url.toString(), {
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

    const response = await fetchWithRetry(url.toString(), {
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

    const response = await fetchWithRetry(url.toString(), {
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
