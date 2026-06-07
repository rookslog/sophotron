/**
 * Tests for the paper download + local store service.
 *
 * Network (`global.fetch` via fetchWithRetry) and `unpdf` are mocked so the
 * suite is deterministic and offline. A temp storage dir under os.tmpdir() is
 * wired via ARXIV_MCP_STORAGE_PATH and cleaned up afterward.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Mock unpdf BEFORE importing the module under test.
vi.mock('unpdf', () => ({
  getDocumentProxy: vi.fn(async () => ({ numPages: 1 })),
  extractText: vi.fn(async () => ({
    totalPages: 1,
    text: 'EXTRACTED BODY TEXT ' + 'x'.repeat(200),
  })),
}));

// Mock the resolver chain so download path is deterministic.
vi.mock('./pdf-resolver.js', () => ({ resolvePdf: vi.fn() }));
// Mock S2 + PhilArchive lookups used by the high-level downloadPaper.
vi.mock('../adapters/semantic-scholar.js', () => ({ getSemanticScholarPaper: vi.fn() }));
vi.mock('./crossref.js', () => ({
  getPhilArchiveById: vi.fn(() => null),
  enrichWithPhilArchive: vi.fn((p: unknown) => p),
}));
vi.mock('../adapters/philarchive.js', () => ({
  inferPdfUrl: vi.fn(() => 'https://philarchive.org/x.pdf'),
}));

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'philpapers-download-test-'));
process.env.ARXIV_MCP_STORAGE_PATH = TMP_DIR;

import {
  fetchAndStorePdf,
  readStoredPaper,
  slugify,
  resolveStorageDir,
  downloadPaper,
} from './paper-download.js';
import { resolvePdf } from './pdf-resolver.js';
import { getSemanticScholarPaper } from '../adapters/semantic-scholar.js';

const mockResolve = vi.mocked(resolvePdf);
const mockS2 = vi.mocked(getSemanticScholarPaper);

function mockPdfFetch(bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])) {
  global.fetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: async () => bytes.buffer,
  })) as unknown as typeof fetch;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockS2.mockResolvedValue(null);
});

afterAll(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('resolveStorageDir', () => {
  it('honors ARXIV_MCP_STORAGE_PATH', () => {
    expect(resolveStorageDir()).toBe(TMP_DIR);
  });
});

describe('slugify (b)', () => {
  it('makes a DOI filesystem-safe', () => {
    const slug = slugify('10.1007/s11019-014-9560-2');
    expect(slug).toBe('10.1007_s11019-014-9560-2');
    expect(slug).not.toContain('/');
  });

  it('strips a doi.org URL prefix and unsafe chars', () => {
    expect(slugify('https://doi.org/10.1000/Xyz Abc')).toBe('10.1000_xyz_abc');
  });

  it('falls back to "paper" for empty input', () => {
    expect(slugify('   ')).toBe('paper');
  });

  it('caps length', () => {
    expect(slugify('a'.repeat(300)).length).toBeLessThanOrEqual(180);
  });
});

describe('fetchAndStorePdf + readStoredPaper (a)', () => {
  it('fetches a PDF, extracts text, writes {slug}.md, and paginates on read', async () => {
    mockPdfFetch();
    const slug = 'test-paper-a';
    const result = await fetchAndStorePdf(
      'https://example.org/p.pdf',
      slug,
      { title: 'A Title', authors: ['Jane Doe'], doi: '10.1/x', source: 'unpaywall' },
      TMP_DIR,
    );
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.paper_id).toBe(slug);
    expect(result.storedPath).toBe(path.join(TMP_DIR, `${slug}.md`));
    expect(result.charCount).toBeGreaterThan(0);
    expect(result.hint).toContain('read_paper');

    const onDisk = fs.readFileSync(result.storedPath, 'utf-8');
    expect(onDisk).toContain('# A Title');
    expect(onDisk).toContain('Jane Doe');
    expect(onDisk).toContain('**DOI:** 10.1/x');
    expect(onDisk).toContain('EXTRACTED BODY TEXT');

    // read_paper full
    const full = await readStoredPaper(slug, 0, 50000);
    expect('error' in full).toBe(false);
    if ('error' in full) return;
    expect(full.totalChars).toBe(onDisk.length);
    expect(full.hasMore).toBe(false);
    expect(full.text).toBe(onDisk);

    // read_paper paginated: start + max_chars + hasMore
    const page1 = await readStoredPaper(slug, 0, 10);
    if ('error' in page1) throw new Error('unexpected error');
    expect(page1.returnedChars).toBe(10);
    expect(page1.start).toBe(0);
    expect(page1.hasMore).toBe(true);

    const page2 = await readStoredPaper(slug, 10, 10);
    if ('error' in page2) throw new Error('unexpected error');
    expect(page2.start).toBe(10);
    expect(page2.text).toBe(onDisk.slice(10, 20));
  });

  it('rejects an HTML landing page masquerading as a PDF without calling unpdf', async () => {
    const html = new TextEncoder().encode('\n\n<!DOCTYPE html>\n<html><body>landing</body></html>');
    mockPdfFetch(html);
    const result = await fetchAndStorePdf(
      'https://repo.example.org/record',
      'html-trap',
      {},
      TMP_DIR,
    );
    expect('error' in result).toBe(true);
    if ('error' in result) expect(result.error).toMatch(/HTML landing page|did not return a PDF/i);
  });

  it('returns {error} (no throw) when the fetch is not OK', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 404,
      headers: { get: () => null },
      arrayBuffer: async () => new ArrayBuffer(0),
    })) as unknown as typeof fetch;
    const result = await fetchAndStorePdf('https://example.org/missing.pdf', 'nope', {}, TMP_DIR);
    expect('error' in result).toBe(true);
  });
});

describe('read_paper missing file (d)', () => {
  it('returns the "download first" error mirroring arxiv-mcp wording', async () => {
    const result = await readStoredPaper('does-not-exist-xyz', 0, 100);
    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.error).toContain('not found');
    expect(result.error).toContain('download_paper');
  });
});

describe('downloadPaper unavailable paths (c)', () => {
  it('PhilArchive source: returns browser-only message WITHOUT fetching', async () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    mockS2.mockResolvedValueOnce({
      id: 'S2X',
      title: 'PA Paper',
      authors: [],
      doi: undefined,
    });
    mockResolve.mockResolvedValueOnce({
      pdfUrl: 'https://philarchive.org/archive/ABC.pdf',
      source: 'philarchive',
      agentFetchable: false,
    });
    const result = await downloadPaper({ paperId: 'S2X' });
    expect('unavailable' in result && result.unavailable).toBe(true);
    if ('unavailable' in result) {
      expect(result.source).toBe('philarchive');
      expect(result.message).toMatch(/browser-only|Cloudflare/i);
      expect(result.pdfUrl).toBe('https://philarchive.org/archive/ABC.pdf');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('no agent-fetchable PDF: returns no-PDF message WITHOUT fetching', async () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    mockS2.mockResolvedValueOnce({ id: 'S2Y', title: 'No PDF Paper', authors: [] });
    mockResolve.mockResolvedValueOnce({
      pdfUrl: null,
      source: 'none',
      agentFetchable: false,
    });
    const result = await downloadPaper({ paperId: 'S2Y' });
    expect('unavailable' in result && result.unavailable).toBe(true);
    if ('unavailable' in result) {
      expect(result.message).toMatch(/No agent-fetchable open-access PDF/i);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('happy path: resolves a fetchable PDF and stores it', async () => {
    mockPdfFetch();
    mockS2.mockResolvedValueOnce({
      id: 'S2Z',
      title: 'Fetchable Paper',
      authors: ['A. Author'],
      doi: '10.5555/abc',
    });
    mockResolve.mockResolvedValueOnce({
      pdfUrl: 'https://oa.example.org/full.pdf',
      source: 'unpaywall',
      agentFetchable: true,
    });
    const result = await downloadPaper({ paperId: 'S2Z' });
    expect('error' in result).toBe(false);
    expect('unavailable' in result).toBe(false);
    if ('paper_id' in result) {
      expect(result.paper_id).toBe('10.5555_abc'); // slug from DOI
      expect(result.source).toBe('unpaywall');
      expect(fs.existsSync(result.storedPath)).toBe(true);
    }
  });
});
