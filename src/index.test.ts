import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { SemanticScholarPaper } from './adapters/semantic-scholar.js';

const transportState = vi.hoisted(() => ({
  clientTransport: undefined as InMemoryTransport | undefined,
}));

const semanticScholarMocks = vi.hoisted(() => ({
  getSemanticScholarPaper: vi.fn(),
  getRecommendationsFromLists: vi.fn(),
  getCitations: vi.fn(),
  getReferences: vi.fn(),
  getRelatedPapers: vi.fn(),
}));

const crossrefMocks = vi.hoisted(() => ({
  initializeCaches: vi.fn(),
  enrichPapers: vi.fn(),
}));

const paperDownloadMocks = vi.hoisted(() => ({
  readStoredPaper: vi.fn(),
}));

const libraryMocks = vi.hoisted(() => ({
  loadLibrary: vi.fn(),
}));

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', async () => {
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

  return {
    StdioServerTransport: class {
      constructor() {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        transportState.clientTransport = clientTransport;
        return serverTransport;
      }
    },
  };
});

vi.mock('./adapters/semantic-scholar.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./adapters/semantic-scholar.js')>();
  return {
    ...actual,
    getSemanticScholarPaper: semanticScholarMocks.getSemanticScholarPaper,
    getRecommendationsFromLists: semanticScholarMocks.getRecommendationsFromLists,
    getCitations: semanticScholarMocks.getCitations,
    getReferences: semanticScholarMocks.getReferences,
    getRelatedPapers: semanticScholarMocks.getRelatedPapers,
  };
});

vi.mock('./services/library.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/library.js')>();
  return {
    ...actual,
    loadLibrary: libraryMocks.loadLibrary,
  };
});

vi.mock('./services/crossref.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/crossref.js')>();
  return {
    ...actual,
    initializeCaches: crossrefMocks.initializeCaches,
    enrichPapers: crossrefMocks.enrichPapers,
  };
});

vi.mock('./services/paper-download.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/paper-download.js')>();
  return {
    ...actual,
    readStoredPaper: paperDownloadMocks.readStoredPaper,
  };
});

const client = new Client({ name: 'sophotron-handler-tests', version: '1.0.0' });
type ClientToolResult = Awaited<ReturnType<typeof client.callTool>>;

function textContent(result: ClientToolResult): string {
  const content = CallToolResultSchema.parse(result).content[0];
  expect(content?.type).toBe('text');
  if (!content || content.type !== 'text') throw new Error('Expected a text tool response');
  return content.text;
}

function expectJsonResponse(result: ClientToolResult, expected: Record<string, unknown>): void {
  expect(CallToolResultSchema.parse(result).content).toEqual([
    { type: 'text', text: JSON.stringify(expected, null, 2) },
  ]);
}

beforeAll(async () => {
  await import('./index.js');

  if (!transportState.clientTransport) {
    throw new Error('The server did not create its mocked stdio transport');
  }
  await client.connect(transportState.clientTransport);
});

beforeEach(() => {
  vi.clearAllMocks();
  libraryMocks.loadLibrary.mockReturnValue({ version: 1, updatedAt: '', entries: [] });
  crossrefMocks.enrichPapers.mockImplementation((papers: SemanticScholarPaper[]) =>
    papers.map((paper) => ({
      id: paper.id,
      title: paper.title,
      authors: paper.authors,
      year: paper.year,
      s2: paper,
      pdfUrl: undefined,
      pdfSource: 'none',
    })),
  );
});

afterAll(async () => {
  await client.close();
});

describe('MCP tool registry', () => {
  it('registers the exact 18-tool surface', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    const expectedNames = [
      'search_papers',
      'get_paper',
      'get_citations',
      'get_references',
      'get_related',
      'get_pdf',
      'search_philarchive',
      'harvest_philarchive',
      'get_cache_stats',
      'search_openalex',
      'browse_taxonomy',
      'category_papers',
      'library_add',
      'library_remove',
      'download_paper',
      'library_list',
      'recommend',
      'read_paper',
    ];

    expect(names).toHaveLength(18);
    expect(new Set(names).size).toBe(18);
    expect([...names].sort()).toEqual([...expectedNames].sort());
  });
});

describe('SDK argument validation', () => {
  const cases = [
    {
      name: 'rejects a missing required paper_id',
      tool: 'get_citations',
      arguments: {},
      handler: semanticScholarMocks.getCitations,
    },
    {
      name: 'rejects a limit below the allowed range',
      tool: 'get_related',
      arguments: { paper_id: 'paper-1', limit: 0 },
      handler: semanticScholarMocks.getRelatedPapers,
    },
    {
      name: 'rejects a limit above the allowed range',
      tool: 'get_related',
      arguments: { paper_id: 'paper-1', limit: 101 },
      handler: semanticScholarMocks.getRelatedPapers,
    },
    {
      name: 'rejects a non-integer read offset',
      tool: 'read_paper',
      arguments: { paper_id: 'paper-1', start: 1.5 },
      handler: paperDownloadMocks.readStoredPaper,
    },
  ];

  it.each(cases)('$name before invoking the handler', async (testCase) => {
    const { tool, handler } = testCase;
    const result = await client.callTool({ name: tool, arguments: testCase.arguments });

    expect(result.isError).toBe(true);
    expect(textContent(result)).toContain(`Invalid arguments for tool ${tool}`);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe.each([
  {
    tool: 'get_citations',
    listKey: 'citations',
    mock: semanticScholarMocks.getCitations,
    defaultLimit: 50,
    note: 'Semantic Scholar was unavailable (HTTP 429) — this is NOT a claim that the paper has no citations. Retry; keyless S2 commonly rate-limits.',
  },
  {
    tool: 'get_references',
    listKey: 'references',
    mock: semanticScholarMocks.getReferences,
    defaultLimit: 50,
    note: 'Semantic Scholar was unavailable (HTTP 429) — this is NOT a claim that the paper has no references. Retry; keyless S2 commonly rate-limits.',
  },
  {
    tool: 'get_related',
    listKey: 'related',
    mock: semanticScholarMocks.getRelatedPapers,
    defaultLimit: 10,
    note: 'Semantic Scholar (recommendations) was unavailable (HTTP 429) — this is NOT a claim that the paper has no related papers. Retry; keyless S2 commonly rate-limits.',
  },
])('$tool transient and empty results', ({ tool, listKey, mock, defaultLimit, note }) => {
  it('surfaces a transient 429 as retryable rather than genuine empty', async () => {
    mock.mockResolvedValue({ papers: [], error: 'HTTP 429' });

    const result = await client.callTool({ name: tool, arguments: { paper_id: 'paper-1' } });

    expectJsonResponse(result, {
      [listKey]: [],
      count: 0,
      unavailable: 'HTTP 429',
      note,
    });
    expect(result.isError).toBe(true);
    expect(mock).toHaveBeenCalledOnce();
    expect(mock).toHaveBeenCalledWith('paper-1', defaultLimit);
  });

  it('preserves a genuine empty result without an outage label', async () => {
    mock.mockResolvedValue({ papers: [] });

    const result = await client.callTool({ name: tool, arguments: { paper_id: 'paper-1' } });

    expectJsonResponse(result, { [listKey]: [], count: 0 });
    expect(result.isError).toBeUndefined();
    expect(mock).toHaveBeenCalledOnce();
    expect(mock).toHaveBeenCalledWith('paper-1', defaultLimit);
  });
});

describe('get_paper transient and not-found results', () => {
  it('surfaces a transient 429 as retryable rather than paper-not-found', async () => {
    semanticScholarMocks.getSemanticScholarPaper.mockResolvedValue({
      paper: null,
      error: 'HTTP 429',
    });

    const result = await client.callTool({
      name: 'get_paper',
      arguments: { paper_id: 'missing/paper' },
    });

    expectJsonResponse(result, {
      paper_id: 'missing/paper',
      unavailable: 'HTTP 429',
      note: 'Semantic Scholar was unavailable (HTTP 429) — this is NOT a claim that the paper does not exist. Retry; keyless S2 commonly rate-limits.',
    });
    expect(result.isError).toBe(true);
    expect(semanticScholarMocks.getSemanticScholarPaper).toHaveBeenCalledOnce();
    expect(semanticScholarMocks.getSemanticScholarPaper).toHaveBeenCalledWith('missing/paper');
  });

  it('reports a genuine not-found without an outage label', async () => {
    semanticScholarMocks.getSemanticScholarPaper.mockResolvedValue({ paper: null });

    const result = await client.callTool({
      name: 'get_paper',
      arguments: { paper_id: 'missing/paper' },
    });

    expect(CallToolResultSchema.parse(result).content).toEqual([
      { type: 'text', text: 'Paper not found: missing/paper' },
    ]);
    expect(result.isError).toBe(true);
    expect(semanticScholarMocks.getSemanticScholarPaper).toHaveBeenCalledOnce();
    expect(semanticScholarMocks.getSemanticScholarPaper).toHaveBeenCalledWith('missing/paper');
  });
});

describe('recommend transient and empty results', () => {
  it('surfaces a transient 429 as retryable rather than no recommendations', async () => {
    semanticScholarMocks.getRecommendationsFromLists.mockResolvedValue({
      papers: [],
      error: 'HTTP 429',
    });

    const result = await client.callTool({
      name: 'recommend',
      arguments: { paper_ids: ['seed-1'] },
    });

    expectJsonResponse(result, {
      basedOn: { source: 'paper_ids', seedCount: 1 },
      recommendations: [],
      count: 0,
      unavailable: 'HTTP 429',
      note: 'Semantic Scholar (recommendations) was unavailable (HTTP 429) — this is NOT a claim that there is nothing to recommend from your library. Retry; keyless S2 commonly rate-limits.',
    });
    expect(result.isError).toBe(true);
    expect(libraryMocks.loadLibrary).toHaveBeenCalledOnce();
    expect(semanticScholarMocks.getRecommendationsFromLists).toHaveBeenCalledOnce();
    expect(semanticScholarMocks.getRecommendationsFromLists).toHaveBeenCalledWith(
      ['seed-1'],
      [],
      20,
    );
  });

  it('preserves a genuine empty result without an outage label', async () => {
    semanticScholarMocks.getRecommendationsFromLists.mockResolvedValue({ papers: [] });

    const result = await client.callTool({
      name: 'recommend',
      arguments: { paper_ids: ['seed-1'] },
    });

    expectJsonResponse(result, {
      basedOn: { source: 'paper_ids', seedCount: 1 },
      count: 0,
      recommendations: [],
      hint: 'No recommendations returned — Semantic Scholar was reachable, so this is a genuine empty (the seed ids may not be recognized, or all candidates were already in your library), not a rate-limit.',
    });
    expect(result.isError).toBeUndefined();
    expect(libraryMocks.loadLibrary).toHaveBeenCalledOnce();
    expect(semanticScholarMocks.getRecommendationsFromLists).toHaveBeenCalledOnce();
    expect(semanticScholarMocks.getRecommendationsFromLists).toHaveBeenCalledWith(
      ['seed-1'],
      [],
      20,
    );
  });
});

describe('get_citations shaping', () => {
  it('returns the public citation fields and count for a non-empty result', async () => {
    semanticScholarMocks.getCitations.mockResolvedValue({
      papers: [
        {
          id: 'citing-1',
          title: 'A Citing Paper',
          authors: ['Ada Author', 'Ben Writer'],
          year: 2024,
          abstract: 'Not part of the citation-list response.',
          citationCount: 12,
          doi: '10.1000/hidden',
        },
      ],
    });

    const result = await client.callTool({
      name: 'get_citations',
      arguments: { paper_id: 'paper-1', limit: 7 },
    });

    expectJsonResponse(result, {
      citations: [
        {
          id: 'citing-1',
          title: 'A Citing Paper',
          authors: ['Ada Author', 'Ben Writer'],
          year: 2024,
          citationCount: 12,
        },
      ],
      count: 1,
    });
    expect(result.isError).toBeUndefined();
    expect(semanticScholarMocks.getCitations).toHaveBeenCalledWith('paper-1', 7);
  });
});
