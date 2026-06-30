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
const DEFAULT_EMAIL = 'sophotron@users.noreply.github.com';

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

/**
 * A lookup outcome plus an optional transient-failure signal (D-017). `result:
 * null` with no `error` is a genuine "no OA location" (404 unknown DOI / 422
 * invalid / not a DOI); `result: null` WITH `error` is a retryable outage
 * (429/5xx/network) that the PDF chain must not collapse into "no PDF found".
 */
export interface UnpaywallLookup {
  result: UnpaywallResult | null;
  error?: string;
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
export async function getUnpaywall(doi: string): Promise<UnpaywallLookup> {
  const normalized = normalizeDoi(doi);
  if (!/^10\.\d{4,9}\//.test(normalized)) {
    return { result: null }; // not a DOI — Unpaywall only resolves DOIs (genuine none)
  }

  try {
    const url = new URL(`${UNPAYWALL_BASE}/${encodeURIComponent(normalized)}`);
    url.searchParams.set('email', getEmail());

    const response = await fetchWithRetry(url.toString(), {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      // 404 (DOI unknown) / 422 (invalid DOI) are genuine "no OA location". A
      // TRANSIENT outage (429/5xx) must stay distinguishable so the PDF chain does
      // not report it as "no PDF found" (D-017).
      if (response.status === 404 || response.status === 422) return { result: null };
      const transient = response.status === 429 || response.status >= 500;
      console.error(`Unpaywall lookup failed: ${response.status}`);
      return transient
        ? { result: null, error: `Unpaywall unavailable (HTTP ${response.status})` }
        : { result: null };
    }

    const data = (await response.json()) as Record<string, any>;
    const best = (data.best_oa_location ?? null) as Record<string, any> | null;

    return {
      result: {
        doi: typeof data.doi === 'string' ? data.doi : normalized,
        isOpenAccess: Boolean(data.is_oa),
        oaStatus: typeof data.oa_status === 'string' ? data.oa_status : undefined,
        pdfUrl: best?.url_for_pdf ?? undefined,
        landingPageUrl: best?.url ?? undefined,
        hostType: best?.host_type ?? undefined,
        license: best?.license ?? undefined,
        title: typeof data.title === 'string' ? data.title : undefined,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Unpaywall lookup failed:', error);
    return { result: null, error: `Unpaywall lookup failed: ${message}` };
  }
}
