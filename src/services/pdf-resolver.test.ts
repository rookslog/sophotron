/**
 * Tests for the PDF fallback-chain resolver.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolvePdf } from './pdf-resolver.js';
import { getUnpaywall } from '../adapters/unpaywall.js';
import { getOpenAlexWork, searchOpenAlex } from '../adapters/openalex.js';

vi.mock('../adapters/unpaywall.js');
vi.mock('../adapters/openalex.js');

const mockUnpaywall = vi.mocked(getUnpaywall);
const mockGetWork = vi.mocked(getOpenAlexWork);
const mockSearch = vi.mocked(searchOpenAlex);

const work = (over: Record<string, unknown> = {}) =>
  ({
    id: 'W1',
    title: 'T',
    authors: [],
    isOpenAccess: false,
    ...over,
  }) as any;

describe('pdf-resolver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUnpaywall.mockResolvedValue({ result: null });
    mockGetWork.mockResolvedValue({ work: null });
    mockSearch.mockResolvedValue({ works: [], total: 0 });
  });

  it('1. prefers the S2 open-access PDF and skips network', async () => {
    const r = await resolvePdf({ openAccessPdfUrl: 'https://s2/p.pdf', doi: '10.1/x' });
    expect(r).toMatchObject({
      source: 'semantic_scholar',
      pdfUrl: 'https://s2/p.pdf',
      agentFetchable: true,
    });
    expect(mockUnpaywall).not.toHaveBeenCalled();
    expect(mockGetWork).not.toHaveBeenCalled();
  });

  it('2. falls back to Unpaywall by DOI', async () => {
    mockUnpaywall.mockResolvedValueOnce({
      result: {
        doi: '10.1/x',
        isOpenAccess: true,
        pdfUrl: 'https://up/p.pdf',
        oaStatus: 'green',
      },
    });
    const r = await resolvePdf({ doi: '10.1/x' });
    expect(r).toMatchObject({
      source: 'unpaywall',
      pdfUrl: 'https://up/p.pdf',
      agentFetchable: true,
      oaStatus: 'green',
    });
    expect(mockGetWork).not.toHaveBeenCalled();
  });

  it('3. falls back to OpenAlex by DOI when Unpaywall has nothing', async () => {
    mockGetWork.mockResolvedValueOnce({
      work: work({ pdfUrl: 'https://oa/p.pdf', isOpenAccess: true, oaStatus: 'gold' }),
    });
    const r = await resolvePdf({ doi: '10.1/x' });
    expect(mockUnpaywall).toHaveBeenCalledWith('10.1/x');
    expect(r).toMatchObject({
      source: 'openalex',
      pdfUrl: 'https://oa/p.pdf',
      agentFetchable: true,
    });
  });

  it('4. searches OpenAlex by title when there is no DOI', async () => {
    mockSearch.mockResolvedValueOnce({
      works: [work({ pdfUrl: 'https://oa/t.pdf', isOpenAccess: true })],
      total: 1,
    });
    const r = await resolvePdf({ title: 'Some Paper' });
    expect(mockSearch).toHaveBeenCalled();
    expect(r).toMatchObject({ source: 'openalex', pdfUrl: 'https://oa/t.pdf' });
  });

  it('4b. returns an OpenAlex OA landing page when no direct PDF is known', async () => {
    mockGetWork.mockResolvedValueOnce({
      work: work({ isOpenAccess: true, oaUrl: 'https://oa/landing' }),
    });
    const r = await resolvePdf({ doi: '10.1/x' });
    expect(r).toMatchObject({
      source: 'openalex',
      pdfUrl: null,
      landingPageUrl: 'https://oa/landing',
      agentFetchable: true,
    });
  });

  it('5. uses the best-effort PhilArchive URL last and flags it not agent-fetchable', async () => {
    const r = await resolvePdf({
      doi: '10.1/x',
      philarchiveUrl: 'https://philarchive.org/archive/ABCDEF',
      philarchiveConfidence: 0.9,
    });
    expect(r).toMatchObject({
      source: 'philarchive',
      pdfUrl: 'https://philarchive.org/archive/ABCDEF',
      agentFetchable: false,
      confidence: 0.9,
    });
  });

  it('6. returns none (no upstreamUnavailable) when sources genuinely have no PDF', async () => {
    const r = await resolvePdf({ doi: '10.1/x', title: 'X' });
    expect(r).toMatchObject({ source: 'none', pdfUrl: null, agentFetchable: false });
    // Genuine empty — NOT a transient outage, so no retryable signal.
    expect(r.upstreamUnavailable).toBeUndefined();
  });

  it('7. flags upstreamUnavailable when Unpaywall fails transiently and nothing else resolves', async () => {
    // A transient OA outage must not be reported as a confident "no open-access
    // PDF" (D-017) — resolvePdf carries the retryable signal up.
    mockUnpaywall.mockResolvedValueOnce({
      result: null,
      error: 'Unpaywall unavailable (HTTP 503)',
    });
    const r = await resolvePdf({ doi: '10.1/x' });
    expect(r.source).toBe('none');
    expect(r.upstreamUnavailable).toMatch(/Unpaywall unavailable/);
  });

  it('7b. flags upstreamUnavailable when OpenAlex-by-DOI fails transiently', async () => {
    mockGetWork.mockResolvedValueOnce({ work: null, error: 'OpenAlex unavailable (HTTP 429)' });
    const r = await resolvePdf({ doi: '10.1/x' });
    expect(r.source).toBe('none');
    expect(r.upstreamUnavailable).toMatch(/OpenAlex unavailable/);
  });

  it('7c. flags upstreamUnavailable when the OpenAlex title search fails TRANSIENTLY', async () => {
    mockSearch.mockResolvedValueOnce({
      works: [],
      total: 0,
      error: 'OpenAlex API error: 500 err',
      transient: true,
    });
    const r = await resolvePdf({ title: 'No DOI Paper' });
    expect(r.source).toBe('none');
    expect(r.upstreamUnavailable).toMatch(/OpenAlex API error/);
  });

  it('7d. does NOT flag upstreamUnavailable on a PERMANENT title-search 4xx', async () => {
    // searchOpenAlex sets `error` on any non-ok, but only `transient` (429/5xx/net)
    // is retryable. A permanent search 400 must stay a genuine empty, not a
    // retryable outage (D-017, review F-α — the inverse-collapse the diff introduced).
    mockSearch.mockResolvedValueOnce({
      works: [],
      total: 0,
      error: 'OpenAlex API error: 400 Bad Request',
      transient: false,
    });
    const r = await resolvePdf({ title: 'Bad Query Paper' });
    expect(r.source).toBe('none');
    expect(r.upstreamUnavailable).toBeUndefined();
  });

  it('8. does NOT flag upstreamUnavailable when a later source recovers a PDF', async () => {
    // Unpaywall 429s, but OpenAlex finds the PDF — we got an answer, so the earlier
    // transient must NOT leak into the result (it would falsely warn on a success).
    mockUnpaywall.mockResolvedValueOnce({
      result: null,
      error: 'Unpaywall unavailable (HTTP 429)',
    });
    mockGetWork.mockResolvedValueOnce({
      work: work({ pdfUrl: 'https://oa/p.pdf', isOpenAccess: true }),
    });
    const r = await resolvePdf({ doi: '10.1/x' });
    expect(r).toMatchObject({ source: 'openalex', pdfUrl: 'https://oa/p.pdf' });
    expect(r.upstreamUnavailable).toBeUndefined();
  });

  it('8b. carries upstreamUnavailable through an OpenAlex landing-page-only result', async () => {
    // Unpaywall 503s (transient), then OpenAlex recovers only a LANDING PAGE (no
    // direct PDF). The landing-page early return must still carry the outage — a
    // pdfUrl:null landing page after a transient outage is an UNPROVEN "no direct PDF",
    // not a confident one (D-017; codex P2 — the leak this fix closes was: the outage
    // was attached only to the final source:'none' return, never to this branch).
    mockUnpaywall.mockResolvedValueOnce({
      result: null,
      error: 'Unpaywall unavailable (HTTP 503)',
    });
    mockGetWork.mockResolvedValueOnce({
      work: work({ isOpenAccess: true, oaUrl: 'https://oa/landing' }),
    });
    const r = await resolvePdf({ doi: '10.1/x' });
    expect(r).toMatchObject({
      source: 'openalex',
      pdfUrl: null,
      landingPageUrl: 'https://oa/landing',
    });
    expect(r.upstreamUnavailable).toMatch(/Unpaywall unavailable/);
  });

  it('8c. carries upstreamUnavailable through the browser-only PhilArchive fallback', async () => {
    // Unpaywall 503s (transient), OpenAlex finds nothing, and we fall back to a
    // browser-only PhilArchive URL. That fallback is NOT an agent-fetchable PDF, so the
    // transient outage must ride along — a retry might still surface a direct OA PDF
    // (D-017; codex P2 — the leak here was the philarchive return dropping the signal).
    mockUnpaywall.mockResolvedValueOnce({
      result: null,
      error: 'Unpaywall unavailable (HTTP 503)',
    });
    mockGetWork.mockResolvedValueOnce({ work: null });
    const r = await resolvePdf({
      doi: '10.1/x',
      philarchiveUrl: 'https://philarchive.org/archive/ABCDEF',
    });
    expect(r).toMatchObject({ source: 'philarchive', agentFetchable: false });
    expect(r.upstreamUnavailable).toMatch(/Unpaywall unavailable/);
  });
});
