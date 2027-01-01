import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchSemanticScholar } from './adapters/semantic-scholar.js';

// Exercise the stdio check logic without starting a server or using the network.
const script = '../scripts/smoke-test.mjs';
const { runChecks, EXPECTED_TOOLS } = await import(script);
const paper = { id: 'p', title: 'Test' };
const region = { papers: [], count: 0, confidence: 'distinct' };

function result(value: unknown, isError = false) {
  return {
    isError,
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  };
}

function client(overrides: Record<string, ReturnType<typeof result>> = {}) {
  const responses: Record<string, ReturnType<typeof result>> = {
    search_philarchive: result({ count: 1, papers: [paper] }),
    get_cache_stats: result({ philarchive: { totalRecords: 1 } }),
    browse_taxonomy: result({ totalCategories: 1, topLevel: [{ id: '1', name: 'Logic' }] }),
    category_papers: result({ papers: [paper], count: 1, confidence: 'distinct' }),
    search_openalex: result({ papers: [paper] }),
    get_pdf: result({ source: 'openalex' }),
    download_paper: result({ storedPath: 'p.md', paper_id: 'p', charCount: 1 }),
    read_paper: result({ totalChars: 1, returnedChars: 1 }),
    search_papers: result({ source: 'semantic_scholar', papers: [paper] }),
    ...overrides,
  };
  return {
    listTools: async () => ({ tools: EXPECTED_TOOLS.map((name: string) => ({ name })) }),
    callTool: vi.fn(async ({ name }: { name: string }) => responses[name]),
  };
}

describe('MCP smoke outcomes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('only calls local tools offline and still fails a broken cache', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const local = client({ get_cache_stats: result({}) });
    expect(await runChecks(local, true)).toEqual({ failures: 1, inconclusive: 0 });
    expect(local.callTool.mock.calls.map(([req]) => req.name)).toEqual([
      'search_philarchive',
      'browse_taxonomy',
      'get_cache_stats',
    ]);
    expect(log).toHaveBeenCalledWith('LIVE CHECKS SKIPPED');
  });

  it.each(['HTTP 429', 'API error: 503', 'Rate limit exceeded. Please try again later.'])(
    'reports %s without claiming a live result',
    async (unavailable) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const upstream = client({ category_papers: result({ ...region, unavailable }, true) });
      expect(await runChecks(upstream)).toEqual({ failures: 0, inconclusive: 1 });
      expect(log).toHaveBeenCalledWith(`INCONCLUSIVE category_papers: ${unavailable}`);
      expect(log).not.toHaveBeenCalledWith('LIVE CHECKS PASSED');
    },
  );

  it.each(['{"data":', '<html>Service unavailable</html>'])(
    'reports undecodable upstream data (%#) as inconclusive',
    async (body) => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(body)),
      );
      const { error } = await searchSemanticScholar({ query: 'ethics' });
      expect(error).toBeTruthy();
      const upstream = client({ category_papers: result({ ...region, unavailable: error }, true) });
      expect(await runChecks(upstream)).toEqual({ failures: 0, inconclusive: 1 });
    },
  );

  it.each([
    result(region),
    result({ ...region, unavailable: 'HTTP 429' }),
    result({ ...region, unavailable: 'HTTP 400' }, true),
    result({ unavailable: 'HTTP 503' }, true),
    result('handler failed', true),
    result('Unexpected end of JSON input', true),
  ])('fails empty, malformed or permanent category responses (%#)', async (response) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runChecks(client({ category_papers: response }))).toEqual({
      failures: 1,
      inconclusive: 0,
    });
  });

  it('keeps a search regression visible during another source outage', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const mixed = client({
      search_openalex: result('OpenAlex error: OpenAlex API error: 503', true),
      search_papers: result(
        'Search error (Semantic Scholar: HTTP 429; OpenAlex fallback: bad request)',
        true,
      ),
    });
    expect(await runChecks(mixed)).toEqual({ failures: 1, inconclusive: 1 });
  });

  it('does not count a landing page or fallback as a successful primary query', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const partial = client({
      get_pdf: result(
        { source: 'openalex', landingPageUrl: 'https://example.org', unavailable: 'HTTP 429' },
        true,
      ),
      download_paper: result(
        { unavailable: true, message: 'No PDF', upstreamUnavailable: 'HTTP 503' },
        true,
      ),
      read_paper: result({ error: 'Call download_paper first' }, true),
      search_papers: result({ source: 'openalex', papers: [paper] }),
    });
    expect(await runChecks(partial)).toEqual({ failures: 0, inconclusive: 3 });
  });

  it('reports complete live responses separately', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runChecks(client())).toEqual({ failures: 0, inconclusive: 0 });
    expect(log).toHaveBeenCalledWith('LIVE CHECKS PASSED');
  });
});
