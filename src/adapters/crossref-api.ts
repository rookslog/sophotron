/**
 * CrossRef REST API Adapter (external api.crossref.org)
 *
 * Authoritative DOI metadata — title, authors, journal, year, type, citation
 * count. Useful for the many humanities/philosophy DOIs that Semantic Scholar
 * lacks (philosophy's DOI-assignment rate is ~60%, and S2's philosophy coverage
 * is partial). Open, no auth; we pass a polite-pool mailto.
 *
 * NOTE: this is the *external* CrossRef metadata API. It is distinct from
 * `src/services/crossref.ts`, which is the internal S2↔PhilArchive matcher.
 *
 * Docs: https://api.crossref.org/  | Endpoint: https://api.crossref.org/works/{doi}
 */

import { fetchWithRetry } from '../utils/http.js';

const CROSSREF_BASE = 'https://api.crossref.org/works';
const DEFAULT_EMAIL = 'philpapers-mcp@users.noreply.github.com';

export interface CrossRefWork {
  doi: string;
  title?: string;
  authors: string[];
  year?: number;
  journal?: string;
  publisher?: string;
  type?: string; // journal-article | book-chapter | ...
  citationCount?: number;
  url?: string;
  license?: string;
  abstract?: string;
}

function getEmail(): string {
  return (
    process.env.CROSSREF_EMAIL ||
    process.env.OPENALEX_EMAIL ||
    process.env.UNPAYWALL_EMAIL ||
    DEFAULT_EMAIL
  );
}

function normalizeDoi(doi: string): string {
  return doi.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
}

/** Extract a 4-digit year from CrossRef's nested date-parts structures. */
function extractYear(message: Record<string, any>): number | undefined {
  for (const key of ['published', 'issued', 'published-online', 'published-print', 'created']) {
    const year = message?.[key]?.['date-parts']?.[0]?.[0];
    if (typeof year === 'number') return year;
  }
  return undefined;
}

/** CrossRef abstracts are JATS XML; strip tags to plain text. */
function cleanAbstract(abstract: unknown): string | undefined {
  if (typeof abstract !== 'string') return undefined;
  const text = abstract
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1') // tidy spaces left before punctuation by tag removal
    .trim();
  return text.length > 0 ? text : undefined;
}

/**
 * Look up authoritative metadata for a DOI. Returns null for non-DOIs, unknown
 * DOIs (404), or errors.
 */
export async function getCrossRefWork(doi: string): Promise<CrossRefWork | null> {
  const normalized = normalizeDoi(doi);
  if (!/^10\.\d{4,9}\//.test(normalized)) return null;

  try {
    const url = new URL(`${CROSSREF_BASE}/${encodeURIComponent(normalized)}`);
    url.searchParams.set('mailto', getEmail());

    const response = await fetchWithRetry(url.toString(), {
      headers: {
        Accept: 'application/json',
        'User-Agent': `philosophy-papers-mcp (mailto:${getEmail()})`,
      },
    });

    if (!response.ok) {
      if (response.status === 404) return null;
      console.error(`CrossRef lookup failed: ${response.status}`);
      return null;
    }

    const body = (await response.json()) as { message?: Record<string, any> };
    const m = body.message;
    if (!m) return null;

    const authors = Array.isArray(m.author)
      ? m.author
          .map((a: any) =>
            a?.name ? String(a.name) : `${a?.given ?? ''} ${a?.family ?? ''}`.trim(),
          )
          .filter((n: string) => n.length > 0)
      : [];

    return {
      doi: typeof m.DOI === 'string' ? m.DOI : normalized,
      title: Array.isArray(m.title) ? m.title[0] : undefined,
      authors,
      year: extractYear(m),
      journal: Array.isArray(m['container-title']) ? m['container-title'][0] : undefined,
      publisher: typeof m.publisher === 'string' ? m.publisher : undefined,
      type: typeof m.type === 'string' ? m.type : undefined,
      citationCount:
        typeof m['is-referenced-by-count'] === 'number' ? m['is-referenced-by-count'] : undefined,
      url: typeof m.URL === 'string' ? m.URL : undefined,
      license: Array.isArray(m.license) && m.license[0]?.URL ? m.license[0].URL : undefined,
      abstract: cleanAbstract(m.abstract),
    };
  } catch (error) {
    console.error('CrossRef lookup failed:', error);
    return null;
  }
}
