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

/**
 * A list of papers plus an optional transient-failure signal (D-017). An empty
 * `papers` with `error` set means the upstream call FAILED retryably (429/5xx/
 * network) — NOT a genuine "this paper has no citations/references". An empty
 * `papers` with no `error` is a genuine empty (permanent 4xx). Mirrors
 * `getRelatedPapers`'s shape so handlers can divert uniformly.
 */
export interface PaperListResult {
  papers: SemanticScholarPaper[];
  error?: string;
}

/**
 * A single paper (or a genuine `null`) plus an optional transient-failure signal
 * (D-017). `paper: null` with no `error` is a genuine not-found (404/permanent
 * 4xx); `paper: null` WITH `error` is a retryable outage (429/5xx/network) that
 * must NOT be reported to the user as "paper not found".
 */
export interface PaperResult {
  paper: SemanticScholarPaper | null;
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
export async function getSemanticScholarPaper(paperId: string): Promise<PaperResult> {
  try {
    const url = new URL(`${GRAPH_API_BASE}/paper/${encodeURIComponent(paperId)}`);
    url.searchParams.set('fields', PAPER_FIELDS);

    const response = await s2Fetch(url.toString(), {
      headers: buildHeaders(),
    });

    if (!response.ok) {
      // Distinguish a TRANSIENT outage (429/5xx) — retryable, must not be reported
      // as a genuine not-found — from a PERMANENT 4xx (404 unknown id, 400
      // malformed), which is a real "no such paper". (D-017; mirrors
      // getRelatedPapers. The inverse error — dressing a 429 as a 404 "not found" —
      // is exactly the F1–F6 collapse this fixes.)
      const transient = response.status === 429 || response.status >= 500;
      if (transient) {
        console.error(`Semantic Scholar paper fetch failed: ${response.status}`);
        return {
          paper: null,
          error: `Semantic Scholar paper fetch failed (HTTP ${response.status}); keyless S2 commonly rate-limits.`,
        };
      }
      return { paper: null };
    }

    const data = (await response.json()) as Record<string, unknown>;
    return { paper: parsePaper(data) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Semantic Scholar paper fetch failed:', error);
    return { paper: null, error: `Semantic Scholar paper fetch failed: ${message}` };
  }
}

/**
 * Get papers similar to a given paper (recommendations)
 */
export async function getRelatedPapers(
  paperId: string,
  limit: number = 10,
): Promise<PaperListResult> {
  try {
    const url = new URL(`${RECOMMENDATIONS_API_BASE}/papers/${encodeURIComponent(paperId)}/`);
    url.searchParams.set('fields', CITATION_FIELDS);
    url.searchParams.set('limit', Math.min(limit, 500).toString());

    const response = await s2Fetch(url.toString(), {
      headers: buildHeaders(),
    });

    if (!response.ok) {
      // Carry an error channel (like searchSemanticScholar) so a TRANSIENT failure
      // stays distinguishable from a genuine "no recommendations" — callers must
      // not dress an outage as an empty result (PR #20, the 5th instance). But a
      // PERMANENT 4xx (404/400 for an unknown/unsupported paper_id) is genuinely
      // "no recommendations", NOT a retryable outage — labeling it retryable is the
      // inverse error (PR #20 codex). Only 429 + 5xx are transient/retryable.
      const transient = response.status === 429 || response.status >= 500;
      if (transient) {
        console.error(`Semantic Scholar recommendations failed: ${response.status}`);
        return {
          papers: [],
          error: `Semantic Scholar recommendations failed (HTTP ${response.status}); keyless S2 commonly rate-limits.`,
        };
      }
      // Permanent client error (e.g. 404/400): the id has no recommendations.
      return { papers: [] };
    }

    const data = (await response.json()) as {
      recommendedPapers?: Record<string, unknown>[];
    };

    return { papers: (data.recommendedPapers || []).map(parsePaper) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Semantic Scholar recommendations failed:', error);
    return { papers: [], error: `Semantic Scholar recommendations failed: ${message}` };
  }
}

/**
 * Recommend papers from a SET of seed papers ("more like these").
 *
 * Same SPECTER2-embedding engine as `getRelatedPapers`, but seeded by a whole
 * library / reading list via S2's multi-paper recommendations endpoint (POST
 * positive + optional negative ids → ranked candidates). This is the arxiv-sanity
 * pattern — positive examples in, ranked recommendations out — computed
 * server-side, so no local embedding index is needed. Returns `{papers:[]}` for an
 * empty seed list or a genuine empty; a TRANSIENT failure (429/5xx/network) carries
 * an `error` so the `recommend` handler can surface a retryable outage instead of
 * reporting "no recommendations" (D-017; permanent 4xx stays a genuine empty).
 */
export async function getRecommendationsFromLists(
  positivePaperIds: string[],
  negativePaperIds: string[] = [],
  limit: number = 20,
): Promise<PaperListResult> {
  if (positivePaperIds.length === 0) return { papers: [] };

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
      const transient = response.status === 429 || response.status >= 500;
      if (transient) {
        console.error(`Semantic Scholar list recommendations failed: ${response.status}`);
        return {
          papers: [],
          error: `Semantic Scholar recommendations failed (HTTP ${response.status}); keyless S2 commonly rate-limits.`,
        };
      }
      return { papers: [] };
    }

    const data = (await response.json()) as {
      recommendedPapers?: Record<string, unknown>[];
    };

    return { papers: (data.recommendedPapers || []).map(parsePaper) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Semantic Scholar list recommendations failed:', error);
    return { papers: [], error: `Semantic Scholar recommendations failed: ${message}` };
  }
}

/** Pull the 768-dim SPECTER2 vector out of a batch item, or null if absent. */
function extractSpecterVector(item: Record<string, unknown> | null | undefined): number[] | null {
  if (!item) return null;
  const embedding = item.embedding as { vector?: unknown } | undefined;
  const vector = embedding?.vector;
  if (Array.isArray(vector) && vector.length > 0 && vector.every((n) => typeof n === 'number')) {
    return vector as number[];
  }
  return null;
}

/**
 * Fetch SPECTER2 (`specter_v2`, 768-dim) embeddings for many papers in one shot
 * via `POST /graph/v1/paper/batch?fields=embedding.specter_v2` (verified live to
 * return `{model:"specter_v2", vector:[768]}` per paper, 2026-06-26). This is the
 * vector foundation for the taxonomy→papers bridge (D-016): category centroids
 * and category-aware reranking are built from these embeddings.
 *
 * Two distinct "no vector" outcomes, deliberately distinguishable by the caller
 * (PR #20 review — a transient outage must not look like a real coverage hole):
 *   - **present with `null`** → the batch fetch SUCCEEDED but Semantic Scholar has
 *     no embedding for this paper (~18–35%, skewed to older / humanities works) —
 *     a genuine coverage hole, reported per id, never silently dropped (spec §3).
 *   - **absent from the map** → the batch this id was in FAILED to fetch (non-ok
 *     response or network error); the embedding status is unknown, not "missing".
 * Callers that only need a vector can keep using `map.get(id) ?? null` (both
 * outcomes read as unplaceable). Callers that must tell a 429 from a coverage hole
 * check `map.has(id)`. Ids are chunked into batches of 500 (the endpoint cap)
 * issued serially through the shared `s2Fetch` throttle; a failed chunk never
 * throws — its ids are simply left absent.
 */
export async function getPaperEmbeddings(ids: string[]): Promise<Map<string, number[] | null>> {
  const out = new Map<string, number[] | null>();
  const BATCH_LIMIT = 500;

  for (let i = 0; i < ids.length; i += BATCH_LIMIT) {
    const chunk = ids.slice(i, i + BATCH_LIMIT);
    try {
      const url = `${GRAPH_API_BASE}/paper/batch?fields=embedding.specter_v2`;
      const response = await s2Fetch(url, {
        method: 'POST',
        headers: { ...buildHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: chunk }),
      });

      if (!response.ok) {
        // Leave the chunk's ids ABSENT (not null) so the caller can tell this
        // fetch failure apart from a genuine no-embedding coverage hole.
        console.error(`Semantic Scholar batch embeddings failed: ${response.status}`);
        continue;
      }

      const data = (await response.json()) as Array<Record<string, unknown> | null>;
      chunk.forEach((id, idx) => {
        out.set(id, extractSpecterVector(Array.isArray(data) ? data[idx] : null));
      });
    } catch (error) {
      // Network/parse error → also a fetch failure → leave ids absent.
      console.error('Semantic Scholar batch embeddings failed:', error);
    }
  }

  return out;
}

/**
 * Get papers that cite the given paper
 */
export async function getCitations(paperId: string, limit: number = 100): Promise<PaperListResult> {
  try {
    const url = new URL(`${GRAPH_API_BASE}/paper/${encodeURIComponent(paperId)}/citations`);
    url.searchParams.set('fields', CITATION_FIELDS);
    url.searchParams.set('limit', Math.min(limit, 1000).toString());

    const response = await s2Fetch(url.toString(), {
      headers: buildHeaders(),
    });

    if (!response.ok) {
      // Transient (429/5xx) → carry an error so the handler doesn't report it as
      // `count: 0` (a genuine "no citations"). Permanent 4xx → genuine empty. (D-017.)
      const transient = response.status === 429 || response.status >= 500;
      if (transient) {
        console.error(`Semantic Scholar citations failed: ${response.status}`);
        return {
          papers: [],
          error: `Semantic Scholar citations failed (HTTP ${response.status}); keyless S2 commonly rate-limits.`,
        };
      }
      return { papers: [] };
    }

    const data = (await response.json()) as {
      data?: Array<{ citingPaper?: Record<string, unknown> }>;
    };

    return {
      papers: (data.data || [])
        .filter((item) => item.citingPaper)
        .map((item) => parsePaper(item.citingPaper!)),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Semantic Scholar citations failed:', error);
    return { papers: [], error: `Semantic Scholar citations failed: ${message}` };
  }
}

/**
 * Get papers referenced by the given paper
 */
export async function getReferences(
  paperId: string,
  limit: number = 100,
): Promise<PaperListResult> {
  try {
    const url = new URL(`${GRAPH_API_BASE}/paper/${encodeURIComponent(paperId)}/references`);
    url.searchParams.set('fields', CITATION_FIELDS);
    url.searchParams.set('limit', Math.min(limit, 1000).toString());

    const response = await s2Fetch(url.toString(), {
      headers: buildHeaders(),
    });

    if (!response.ok) {
      // Transient (429/5xx) → carry an error so the handler doesn't report it as
      // `count: 0` (a genuine "no references"). Permanent 4xx → genuine empty. (D-017.)
      const transient = response.status === 429 || response.status >= 500;
      if (transient) {
        console.error(`Semantic Scholar references failed: ${response.status}`);
        return {
          papers: [],
          error: `Semantic Scholar references failed (HTTP ${response.status}); keyless S2 commonly rate-limits.`,
        };
      }
      return { papers: [] };
    }

    const data = (await response.json()) as {
      data?: Array<{ citedPaper?: Record<string, unknown> }>;
    };

    return {
      papers: (data.data || [])
        .filter((item) => item.citedPaper)
        .map((item) => parsePaper(item.citedPaper!)),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Semantic Scholar references failed:', error);
    return { papers: [], error: `Semantic Scholar references failed: ${message}` };
  }
}
