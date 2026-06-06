/**
 * Unpaywall Adapter
 *
 * Added 2026-06-05 (D-004). Given a DOI, Unpaywall returns the best open-access
 * location (often a direct PDF) aggregated from repositories and publishers.
 * Used as the second link in the PDF fallback chain (after S2's own openAccessPdf).
 *
 * Docs: https://unpaywall.org/products/api
 * Endpoint: https://api.unpaywall.org/v2/<doi>?email=<email>  (email is required)
 */

import { fetchWithRetry } from '../utils/http.js';

const UNPAYWALL_BASE = 'https://api.unpaywall.org/v2';
const DEFAULT_EMAIL = 'philpapers-mcp@users.noreply.github.com';

export interface UnpaywallResult {
  doi: string;
  isOpenAccess: boolean;
  oaStatus?: string; // gold | green | hybrid | bronze | closed
  pdfUrl?: string; // best_oa_location.url_for_pdf
  landingPageUrl?: string; // best_oa_location.url
  hostType?: string; // publisher | repository
  license?: string;
  title?: string;
}

/** Email for the polite API (Unpaywall requires it). Configurable; non-personal default. */
function getEmail(): string {
  return process.env.UNPAYWALL_EMAIL || process.env.OPENALEX_EMAIL || DEFAULT_EMAIL;
}

/** Bare-DOI normalization (strip any doi.org URL prefix). */
function normalizeDoi(doi: string): string {
  return doi.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
}

/**
 * Look up the best open-access location for a DOI.
 * Returns null when the DOI is unknown to Unpaywall (404) or invalid (422).
 */
export async function getUnpaywall(doi: string): Promise<UnpaywallResult | null> {
  const normalized = normalizeDoi(doi);
  if (!/^10\.\d{4,9}\//.test(normalized)) {
    return null; // not a DOI — Unpaywall only resolves DOIs
  }

  try {
    const url = new URL(`${UNPAYWALL_BASE}/${encodeURIComponent(normalized)}`);
    url.searchParams.set('email', getEmail());

    const response = await fetchWithRetry(url.toString(), {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      if (response.status === 404 || response.status === 422) return null;
      console.error(`Unpaywall lookup failed: ${response.status}`);
      return null;
    }

    const data = (await response.json()) as Record<string, any>;
    const best = (data.best_oa_location ?? null) as Record<string, any> | null;

    return {
      doi: typeof data.doi === 'string' ? data.doi : normalized,
      isOpenAccess: Boolean(data.is_oa),
      oaStatus: typeof data.oa_status === 'string' ? data.oa_status : undefined,
      pdfUrl: best?.url_for_pdf ?? undefined,
      landingPageUrl: best?.url ?? undefined,
      hostType: best?.host_type ?? undefined,
      license: best?.license ?? undefined,
      title: typeof data.title === 'string' ? data.title : undefined,
    };
  } catch (error) {
    console.error('Unpaywall lookup failed:', error);
    return null;
  }
}
