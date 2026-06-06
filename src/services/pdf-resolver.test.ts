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
    mockUnpaywall.mockResolvedValue(null);
    mockGetWork.mockResolvedValue(null);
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
      doi: '10.1/x',
      isOpenAccess: true,
      pdfUrl: 'https://up/p.pdf',
      oaStatus: 'green',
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
    mockGetWork.mockResolvedValueOnce(
      work({ pdfUrl: 'https://oa/p.pdf', isOpenAccess: true, oaStatus: 'gold' }),
    );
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
    mockGetWork.mockResolvedValueOnce(work({ isOpenAccess: true, oaUrl: 'https://oa/landing' }));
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

  it('6. returns none when nothing resolves', async () => {
    const r = await resolvePdf({ doi: '10.1/x', title: 'X' });
    expect(r).toMatchObject({ source: 'none', pdfUrl: null, agentFetchable: false });
  });
});
