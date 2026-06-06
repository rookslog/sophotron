/**
 * Tests for the external CrossRef metadata adapter.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getCrossRefWork } from './crossref-api.js';

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const ok = (message: unknown) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: { get: () => null },
  json: async () => ({ message }),
});

describe('crossref-api.ts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CROSSREF_EMAIL;
    delete process.env.OPENALEX_EMAIL;
  });
  afterEach(() => vi.restoreAllMocks());

  it('parses authoritative DOI metadata', async () => {
    mockFetch.mockResolvedValueOnce(
      ok({
        DOI: '10.2307/2183914',
        title: ['What Is It Like to Be a Bat?'],
        author: [{ given: 'Thomas', family: 'Nagel' }],
        published: { 'date-parts': [[1974, 10]] },
        'container-title': ['The Philosophical Review'],
        publisher: 'Duke University Press',
        type: 'journal-article',
        'is-referenced-by-count': 4270,
        URL: 'https://doi.org/10.2307/2183914',
        license: [{ URL: 'https://example.com/license' }],
        abstract: '<jats:p>A classic <jats:italic>paper</jats:italic>.</jats:p>',
      }),
    );

    const w = await getCrossRefWork('10.2307/2183914');
    expect(w?.title).toBe('What Is It Like to Be a Bat?');
    expect(w?.authors).toEqual(['Thomas Nagel']);
    expect(w?.year).toBe(1974);
    expect(w?.journal).toBe('The Philosophical Review');
    expect(w?.type).toBe('journal-article');
    expect(w?.citationCount).toBe(4270);
    expect(w?.license).toBe('https://example.com/license');
    expect(w?.abstract).toBe('A classic paper.'); // JATS tags stripped

    const url = String(mockFetch.mock.calls[0][0]);
    expect(url).toContain('api.crossref.org/works/');
    expect(url).toContain('mailto=');
  });

  it('falls back to issued date when published is absent', async () => {
    mockFetch.mockResolvedValueOnce(
      ok({ DOI: '10.1/x', title: ['X'], issued: { 'date-parts': [[2003]] } }),
    );
    const w = await getCrossRefWork('10.1234/x');
    expect(w?.year).toBe(2003);
  });

  it('handles organizational (name) authors', async () => {
    mockFetch.mockResolvedValueOnce(ok({ DOI: '10.1/x', author: [{ name: 'Some Committee' }] }));
    const w = await getCrossRefWork('10.1234/x');
    expect(w?.authors).toEqual(['Some Committee']);
  });

  it('returns null for a non-DOI without calling the API', async () => {
    expect(await getCrossRefWork('not-a-doi')).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns null on 404', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: 'NF',
      headers: { get: () => null },
    });
    expect(await getCrossRefWork('10.1234/unknown')).toBeNull();
  });
});
