/**
 * Tests for the Unpaywall adapter.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getUnpaywall } from './unpaywall.js';

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: { get: () => null },
  json: async () => body,
});

describe('unpaywall.ts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.UNPAYWALL_EMAIL;
    delete process.env.OPENALEX_EMAIL;
  });
  afterEach(() => vi.restoreAllMocks());

  it('resolves the best OA location for a DOI', async () => {
    mockFetch.mockResolvedValueOnce(
      ok({
        doi: '10.1007/s11019-014-9560-2',
        is_oa: true,
        oa_status: 'green',
        title: 'Epistemic injustice in healthcare',
        best_oa_location: {
          url: 'https://repo.example/landing',
          url_for_pdf: 'https://repo.example/paper.pdf',
          host_type: 'repository',
          license: 'cc-by',
        },
      }),
    );

    const r = await getUnpaywall('10.1007/s11019-014-9560-2');
    expect(r?.isOpenAccess).toBe(true);
    expect(r?.pdfUrl).toBe('https://repo.example/paper.pdf');
    expect(r?.landingPageUrl).toBe('https://repo.example/landing');
    expect(r?.hostType).toBe('repository');
    expect(r?.oaStatus).toBe('green');

    const url = String(mockFetch.mock.calls[0][0]);
    expect(url).toContain('api.unpaywall.org/v2/');
    expect(url).toContain('email=');
  });

  it('strips a doi.org URL prefix before querying', async () => {
    mockFetch.mockResolvedValueOnce(ok({ doi: '10.1234/x', is_oa: false }));
    await getUnpaywall('https://doi.org/10.1234/x');
    expect(String(mockFetch.mock.calls[0][0])).toContain('/v2/10.1234');
  });

  it('returns null for a non-DOI input without calling the API', async () => {
    const r = await getUnpaywall('not-a-doi');
    expect(r).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns null on 404 (DOI unknown to Unpaywall)', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: 'NF',
      headers: { get: () => null },
    });
    expect(await getUnpaywall('10.1234/unknown')).toBeNull();
  });

  it('uses UNPAYWALL_EMAIL when set', async () => {
    process.env.UNPAYWALL_EMAIL = 'someone@uni.edu';
    mockFetch.mockResolvedValueOnce(ok({ doi: '10.1234/x', is_oa: false }));
    await getUnpaywall('10.1234/x');
    expect(decodeURIComponent(String(mockFetch.mock.calls[0][0]))).toContain(
      'email=someone@uni.edu',
    );
  });
});
