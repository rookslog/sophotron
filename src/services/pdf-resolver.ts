/**
 * PDF Resolver — open-access full-text fallback chain (D-004, 2026-06-05).
 *
 * Tries sources in order of reliability/directness and stops at the first hit:
 *   1. Semantic Scholar `openAccessPdf`     (agent-fetchable)
 *   2. Unpaywall by DOI                      (agent-fetchable)
 *   3. OpenAlex by DOI, else by title search (agent-fetchable)
 *   4. PhilArchive best-effort URL           (browser-only — philarchive.org is
 *                                             behind Cloudflare for automated clients)
 *
 * Every resolution reports `agentFetchable` so callers/clients know whether an
 * automated `fetch` will work or whether the link needs a human browser.
 */

import { getUnpaywall } from '../adapters/unpaywall.js';
import { getOpenAlexWork, searchOpenAlex, type OpenAlexWork } from '../adapters/openalex.js';

export type PdfSource = 'semantic_scholar' | 'unpaywall' | 'openalex' | 'philarchive' | 'none';

export interface PdfResolution {
  pdfUrl: string | null;
  landingPageUrl?: string;
  source: PdfSource;
  /** Whether an automated client can fetch the bytes (false for Cloudflare-walled PhilArchive). */
  agentFetchable: boolean;
  oaStatus?: string;
  /** Match confidence for the fuzzy PhilArchive fallback (0-1). */
  confidence?: number;
  /**
   * Set when the chain returned NO pdf (`source: 'none'`) but at least one OA
   * source it consulted failed TRANSIENTLY (429/5xx/network) rather than genuinely
   * having no PDF. A confident "no open-access PDF" must not be reported when this
   * is set — the negative is unproven (D-017). Never set when a PDF was found.
   */
  upstreamUnavailable?: string;
}

export interface PdfResolverInput {
  doi?: string;
  /** S2 open-access PDF URL, if the caller already has it. */
  openAccessPdfUrl?: string;
  /** Title, used for an OpenAlex search when no DOI is available. */
  title?: string;
  /** Best-effort PhilArchive PDF URL from cross-referencing. */
  philarchiveUrl?: string;
  philarchiveConfidence?: number;
}

const NONE: PdfResolution = { pdfUrl: null, source: 'none', agentFetchable: false };

/**
 * Resolve the best available open-access PDF for a paper.
 */
export async function resolvePdf(input: PdfResolverInput): Promise<PdfResolution> {
  // 1. Semantic Scholar open-access PDF (already known to the caller).
  if (input.openAccessPdfUrl) {
    return { pdfUrl: input.openAccessPdfUrl, source: 'semantic_scholar', agentFetchable: true };
  }

  // Track whether any OA source we consult fails TRANSIENTLY. If the chain ends
  // with no PDF, this turns a confident "no open-access PDF" into an honest
  // "couldn't confirm — a source was unavailable" (D-017). First transient wins.
  let upstreamUnavailable: string | undefined;

  // 2. Unpaywall by DOI.
  if (input.doi) {
    const up = await getUnpaywall(input.doi);
    if (up.error) upstreamUnavailable = up.error;
    if (up.result?.pdfUrl) {
      return {
        pdfUrl: up.result.pdfUrl,
        landingPageUrl: up.result.landingPageUrl,
        source: 'unpaywall',
        agentFetchable: true,
        oaStatus: up.result.oaStatus,
      };
    }
  }

  // 3. OpenAlex by DOI, else by title search.
  let work: OpenAlexWork | null = null;
  if (input.doi) {
    const r = await getOpenAlexWork(input.doi);
    if (r.error) upstreamUnavailable = upstreamUnavailable ?? r.error;
    work = r.work;
  } else if (input.title) {
    const r = await searchOpenAlex({ query: input.title, limit: 1 });
    // Gate on `transient`, NOT `error`: searchOpenAlex sets `error` on any non-ok,
    // but only a 429/5xx/network failure is a retryable outage. A permanent search
    // 4xx must not be dressed as `upstreamUnavailable` (D-017; review F-α).
    if (r.transient && r.error) upstreamUnavailable = upstreamUnavailable ?? r.error;
    work = r.works[0] ?? null;
  }
  if (work) {
    if (work.pdfUrl) {
      return {
        pdfUrl: work.pdfUrl,
        landingPageUrl: work.landingPageUrl,
        source: 'openalex',
        agentFetchable: true,
        oaStatus: work.oaStatus,
      };
    }
    if (work.isOpenAccess && (work.oaUrl || work.landingPageUrl)) {
      // OA but only a landing page is known (no direct PDF link). If an earlier OA
      // source (e.g. Unpaywall) failed transiently, the "no direct PDF" half is
      // UNCONFIRMED — carry the outage through so a landing-page-only result stays
      // honest (D-017; codex P2), not only the final source:'none' return below.
      return {
        pdfUrl: null,
        landingPageUrl: work.oaUrl ?? work.landingPageUrl,
        source: 'openalex',
        agentFetchable: true,
        oaStatus: work.oaStatus,
        ...(upstreamUnavailable ? { upstreamUnavailable } : {}),
      };
    }
  }

  // 4. PhilArchive best-effort (browser-only). This is NOT an agent-fetchable direct
  // PDF, so if an OA source failed transiently the "no direct PDF" half is still
  // UNPROVEN — carry the outage so callers don't treat a browser-only fallback as a
  // confirmed result when a retry might surface a direct OpenAlex PDF (D-017; codex P2).
  if (input.philarchiveUrl) {
    return {
      pdfUrl: input.philarchiveUrl,
      source: 'philarchive',
      agentFetchable: false,
      confidence: input.philarchiveConfidence,
      ...(upstreamUnavailable ? { upstreamUnavailable } : {}),
    };
  }

  // No PDF anywhere. If an OA source failed transiently, the negative is unproven —
  // surface it so callers don't report a confident "no open-access PDF" (D-017).
  return upstreamUnavailable ? { ...NONE, upstreamUnavailable } : NONE;
}
