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
import { getOpenAlexWork, searchOpenAlex } from '../adapters/openalex.js';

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

  // 2. Unpaywall by DOI.
  if (input.doi) {
    const up = await getUnpaywall(input.doi);
    if (up?.pdfUrl) {
      return {
        pdfUrl: up.pdfUrl,
        landingPageUrl: up.landingPageUrl,
        source: 'unpaywall',
        agentFetchable: true,
        oaStatus: up.oaStatus,
      };
    }
  }

  // 3. OpenAlex by DOI, else by title search.
  const work = input.doi
    ? await getOpenAlexWork(input.doi)
    : input.title
      ? ((await searchOpenAlex({ query: input.title, limit: 1 })).works[0] ?? null)
      : null;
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
      // OA but only a landing page is known (no direct PDF link).
      return {
        pdfUrl: null,
        landingPageUrl: work.oaUrl ?? work.landingPageUrl,
        source: 'openalex',
        agentFetchable: true,
        oaStatus: work.oaStatus,
      };
    }
  }

  // 4. PhilArchive best-effort (browser-only).
  if (input.philarchiveUrl) {
    return {
      pdfUrl: input.philarchiveUrl,
      source: 'philarchive',
      agentFetchable: false,
      confidence: input.philarchiveConfidence,
    };
  }

  return NONE;
}
