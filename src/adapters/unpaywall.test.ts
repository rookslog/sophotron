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

    const { result, error } = await getUnpaywall('10.1007/s11019-014-9560-2');
    expect(error).toBeUndefined();
    expect(result?.isOpenAccess).toBe(true);
    expect(result?.pdfUrl).toBe('https://repo.example/paper.pdf');
    expect(result?.landingPageUrl).toBe('https://repo.example/landing');
    expect(result?.hostType).toBe('repository');
    expect(result?.oaStatus).toBe('green');

    const url = String(mockFetch.mock.calls[0][0]);
    expect(url).toContain('api.unpaywall.org/v2/');
    expect(url).toContain('email=');
  });

  it('strips a doi.org URL prefix before querying', async () => {
    mockFetch.mockResolvedValueOnce(ok({ doi: '10.1234/x', is_oa: false }));
    await getUnpaywall('https://doi.org/10.1234/x');
    expect(String(mockFetch.mock.calls[0][0])).toContain('/v2/10.1234');
  });

  it('returns a genuine null (no error) for a non-DOI input without calling the API', async () => {
    const { result, error } = await getUnpaywall('not-a-doi');
    expect(result).toBeNull();
    expect(error).toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns a genuine null (no error) on 404 (DOI unknown to Unpaywall)', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: 'NF',
      headers: { get: () => null },
    });
    const { result, error } = await getUnpaywall('10.1234/unknown');
    // 404 = DOI unknown to Unpaywall — a genuine "no OA location", not retryable.
    expect(result).toBeNull();
    expect(error).toBeUndefined();
  });

  it('carries an error (not a bare null) on a transient 5xx outage', async () => {
    // A retryable Unpaywall outage must stay distinguishable so the PDF chain does
    // not report it as a confident "no PDF" (D-017). 500 is not in fetchWithRetry's
    // retry set, so it returns immediately (no backoff).
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'err',
      headers: { get: () => null },
    });
    const { result, error } = await getUnpaywall('10.1234/x');
    expect(result).toBeNull();
    expect(error).toMatch(/HTTP 500/);
  });

  it('carries an error on a network failure', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Network down'));
    const { result, error } = await getUnpaywall('10.1234/x');
    expect(result).toBeNull();
    expect(error).toContain('Network down');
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
