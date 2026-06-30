/**
 * OpenAlex Adapter
 *
 * Added 2026-06-05 (D-004) as a Cloudflare-free open-access discovery layer.
 * OpenAlex indexes ~35M works tagged Philosophy, ~11.5M with OA full text, and
 * — unlike philarchive.org — its API and the OA PDFs it points to are reachable
 * by automated clients.
 *
 * Docs: https://docs.openalex.org/  | Endpoint: https://api.openalex.org/works
 * Politeness: pass `mailto` (polite pool). An optional API key is supported for
 * the credit-based scheme OpenAlex has signalled; the adapter works keyless today.
 */

import { fetchWithRetry } from '../utils/http.js';

/** OpenAlex "Philosophy" concept id — handy default filter for philosophy queries. */
export const PHILOSOPHY_CONCEPT_ID = 'C138885662';

const OPENALEX_BASE = 'https://api.openalex.org/works';

// Limit payload to the fields we use.
const SELECT_FIELDS = [
  'id',
  'doi',
  'title',
  'display_name',
  'publication_year',
  'authorships',
  'cited_by_count',
  'open_access',
  'best_oa_location',
  'primary_location',
  'abstract_inverted_index',
].join(',');

export interface OpenAlexWork {
  id: string; // short id, e.g. "W2741809807"
  title: string;
  authors: string[];
  year?: number;
  abstract?: string;
  doi?: string; // bare DOI, e.g. "10.1007/s11019-014-9560-2"
  citationCount?: number;
  isOpenAccess: boolean;
  oaStatus?: string; // gold | green | hybrid | bronze | closed | diamond
  oaUrl?: string; // landing page or pdf (OpenAlex open_access.oa_url)
  pdfUrl?: string; // direct PDF when known (best_oa_location.pdf_url)
  landingPageUrl?: string;
  venue?: string;
  url?: string; // OpenAlex work URL
}

export interface OpenAlexSearchOptions {
  query: string;
  conceptId?: string; // e.g. PHILOSOPHY_CONCEPT_ID
  yearFrom?: number;
  yearTo?: number;
  openAccessOnly?: boolean;
  limit?: number; // 1-200 (OpenAlex per-page max 200)
  page?: number; // 1-based
}

export interface OpenAlexSearchResult {
  works: OpenAlexWork[];
  total: number;
  /** Set on ANY non-ok / network failure (so search handlers can surface it). */
  error?: string;
  /**
   * Narrows `error` to the RETRYABLE subset (429 / 5xx / network). A permanent
   * search 4xx (e.g. a malformed query) sets `error` but NOT `transient`, so PDF
   * resolution must gate its `upstreamUnavailable` on `transient` — never dress a
   * permanent search failure as a retryable outage (D-017). Unlike the single-item
   * getters (where error-presence already == transient), search keeps `error`
   * broad because a 4xx search failure is still worth surfacing to search callers.
   */
  transient?: boolean;
}

/**
 * A single-work lookup outcome plus an optional transient-failure signal (D-017).
 * `work: null` with no `error` is a genuine not-found (404); `work: null` WITH
 * `error` is a retryable outage (429/5xx/network) the PDF chain must not collapse
 * into "no PDF found".
 */
export interface OpenAlexWorkLookup {
  work: OpenAlexWork | null;
  error?: string;
}

/** Config read at runtime (so tests/env changes take effect). */
function politeParams(url: URL): void {
  const email = process.env.OPENALEX_EMAIL;
  if (email) url.searchParams.set('mailto', email);
  const apiKey = process.env.OPENALEX_API_KEY;
  if (apiKey) url.searchParams.set('api_key', apiKey);
}

/** Strip OpenAlex's "https://doi.org/" / "https://openalex.org/" URL prefixes. */
function shortId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.replace(/^https?:\/\/openalex\.org\//i, '').replace(/^https?:\/\/doi\.org\//i, '');
}

/** Reconstruct a plain-text abstract from OpenAlex's inverted index. */
export function reconstructAbstract(
  inverted?: Record<string, number[]> | null,
): string | undefined {
  if (!inverted) return undefined;
  const positions: Array<[number, string]> = [];
  for (const [word, idxs] of Object.entries(inverted)) {
    for (const i of idxs) positions.push([i, word]);
  }
  if (positions.length === 0) return undefined;
  positions.sort((a, b) => a[0] - b[0]);
  return positions.map(([, word]) => word).join(' ');
}

/** Map a raw OpenAlex work object into our shape. */
export function parseWork(data: Record<string, any>): OpenAlexWork {
  const authors = Array.isArray(data.authorships)
    ? data.authorships
        .map((a: any) => a?.author?.display_name)
        .filter((n: unknown): n is string => typeof n === 'string' && n.length > 0)
    : [];

  const oa = (data.open_access ?? {}) as Record<string, any>;
  const bestOa = (data.best_oa_location ?? null) as Record<string, any> | null;
  const primary = (data.primary_location ?? null) as Record<string, any> | null;

  return {
    id: shortId(data.id) ?? '',
    title: String(data.title ?? data.display_name ?? ''),
    authors,
    year: typeof data.publication_year === 'number' ? data.publication_year : undefined,
    abstract: reconstructAbstract(data.abstract_inverted_index),
    doi: shortId(data.doi),
    citationCount: typeof data.cited_by_count === 'number' ? data.cited_by_count : undefined,
    isOpenAccess: Boolean(oa.is_oa),
    oaStatus: typeof oa.oa_status === 'string' ? oa.oa_status : undefined,
    oaUrl: typeof oa.oa_url === 'string' ? oa.oa_url : undefined,
    pdfUrl: bestOa?.pdf_url ?? undefined,
    landingPageUrl: bestOa?.landing_page_url ?? primary?.landing_page_url ?? undefined,
    venue: primary?.source?.display_name ?? undefined,
    url: typeof data.id === 'string' ? data.id : undefined,
  };
}

/**
 * Search OpenAlex works.
 */
export async function searchOpenAlex(
  options: OpenAlexSearchOptions,
): Promise<OpenAlexSearchResult> {
  try {
    const url = new URL(OPENALEX_BASE);
    url.searchParams.set('search', options.query);
    url.searchParams.set('select', SELECT_FIELDS);
    url.searchParams.set('per-page', Math.min(Math.max(options.limit ?? 10, 1), 200).toString());
    if (options.page !== undefined)
      url.searchParams.set('page', Math.max(options.page, 1).toString());

    const filters: string[] = [];
    if (options.conceptId) filters.push(`concepts.id:${options.conceptId}`);
    if (options.openAccessOnly) filters.push('open_access.is_oa:true');
    if (options.yearFrom !== undefined)
      filters.push(`from_publication_date:${options.yearFrom}-01-01`);
    if (options.yearTo !== undefined) filters.push(`to_publication_date:${options.yearTo}-12-31`);
    if (filters.length) url.searchParams.set('filter', filters.join(','));

    politeParams(url);

    const response = await fetchWithRetry(url.toString(), {
      headers: { Accept: 'application/json' },
    });

    if (!response.ok) {
      return {
        works: [],
        total: 0,
        error: `OpenAlex API error: ${response.status} ${response.statusText}`,
        transient: response.status === 429 || response.status >= 500,
      };
    }

    const data = (await response.json()) as {
      meta?: { count?: number };
      results?: Record<string, any>[];
    };
    const works = (data.results ?? []).map(parseWork);
    return { works, total: data.meta?.count ?? works.length };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('OpenAlex search failed:', message);
    return { works: [], total: 0, error: message, transient: true };
  }
}

/**
 * Get a single OpenAlex work by OpenAlex id (W...) or DOI (10.x / doi URL).
 */
export async function getOpenAlexWork(idOrDoi: string): Promise<OpenAlexWorkLookup> {
  try {
    const trimmed = idOrDoi.trim();
    const isDoi = /^10\.\d{4,9}\//.test(trimmed) || /doi\.org\//i.test(trimmed);
    const path = isDoi
      ? `doi:${shortId(trimmed)}`
      : encodeURIComponent(shortId(trimmed) ?? trimmed);

    const url = new URL(`${OPENALEX_BASE}/${path}`);
    url.searchParams.set('select', SELECT_FIELDS);
    politeParams(url);

    const response = await fetchWithRetry(url.toString(), {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      // 404 = genuine not-found. A TRANSIENT outage (429/5xx) must stay
      // distinguishable so the PDF chain does not report it as "no PDF" (D-017).
      if (response.status === 404) return { work: null };
      const transient = response.status === 429 || response.status >= 500;
      console.error(`OpenAlex work fetch failed: ${response.status}`);
      return transient
        ? { work: null, error: `OpenAlex unavailable (HTTP ${response.status})` }
        : { work: null };
    }
    const data = (await response.json()) as Record<string, any>;
    return { work: parseWork(data) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('OpenAlex work fetch failed:', error);
    return { work: null, error: `OpenAlex work fetch failed: ${message}` };
  }
}
