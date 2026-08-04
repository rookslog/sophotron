/**
 * Paper download + local store service.
 *
 * Moves the server toward the "download → read the paper" capability of
 * blazickjp/arxiv-mcp-server, and INTEROPERATES with it: arxiv-mcp's
 * `read_paper(paper_id)` does `Path(STORAGE_PATH, f"{paper_id}.md").read_text()`,
 * so by writing `{slug}.md` into the SAME storage dir (default
 * `~/.arxiv-mcp-server/papers`, overridable via `ARXIV_MCP_STORAGE_PATH`) its
 * reader can read our papers — and we ship our own reader too.
 *
 * Pipeline:
 *   1. Resolve the best open-access PDF via the shared resolver chain
 *      (S2 → Unpaywall → OpenAlex → PhilArchive) — see `pdf-resolver.ts`.
 *   2. If not agent-fetchable (e.g. Cloudflare-walled PhilArchive) or no PDF
 *      URL exists, return a clear message instead of fetching.
 *   3. Else fetch bytes with `fetchWithRetry`, extract text with `unpdf`
 *      (pure-JS, no native dep), and write `{slug}.md` atomically (temp+rename).
 *
 * Services NEVER throw to callers: errors are caught, logged to stderr (never
 * stdout — that is the MCP transport), and returned as a typed `{ error }`.
 */

// MUST precede the `unpdf` import: static ESM evaluates imports in declaration
// order, and unpdf 1.8's pdf.js needs `Math.sumPrecise` defined at call time or
// it silently drops glyphs from extracted text. See the module's header.
import '../utils/sum-precise-polyfill.js';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractText, getDocumentProxy } from 'unpdf';

import { fetchWithRetry } from '../utils/http.js';
import { resolvePdf, type PdfSource } from './pdf-resolver.js';
import { getSemanticScholarPaper } from '../adapters/semantic-scholar.js';
import { getPhilArchiveById, enrichWithPhilArchive } from './crossref.js';
import { inferPdfUrl } from '../adapters/philarchive.js';

/** Metadata embedded into the markdown header of a stored paper. */
export interface PaperMeta {
  title?: string;
  authors?: string[];
  sourceUrl?: string;
  doi?: string;
  source?: PdfSource;
}

/** Successful download result (slug + where it landed). */
export interface DownloadSuccess {
  paper_id: string;
  storedPath: string;
  source: PdfSource;
  charCount: number;
  hint: string;
}

/** A non-fetch outcome (browser-only / no OA PDF found). Not an error per se. */
export interface DownloadUnavailable {
  unavailable: true;
  message: string;
  agentFetchable: boolean;
  source: PdfSource;
  landingPageUrl?: string;
  pdfUrl?: string | null;
  /**
   * Set when "no PDF" is actually an UNCONFIRMED negative because an OA source
   * failed transiently during resolution — a retryable outage, not a real "no OA
   * PDF exists" (D-017).
   */
  upstreamUnavailable?: string;
}

export interface ServiceError {
  error: string;
}

export type DownloadResult = DownloadSuccess | DownloadUnavailable | ServiceError;

/** Read result with pagination metadata. */
export interface ReadResult {
  paper_id: string;
  text: string;
  totalChars: number;
  start: number;
  returnedChars: number;
  hasMore: boolean;
}

/**
 * Resolve the shared storage directory once. Matches arxiv-mcp-server's default
 * (`~/.arxiv-mcp-server/papers`) so the two servers can share a library.
 */
export function resolveStorageDir(): string {
  return (
    process.env.ARXIV_MCP_STORAGE_PATH || path.join(os.homedir(), '.arxiv-mcp-server', 'papers')
  );
}

/**
 * Turn an identifier (DOI / S2 id / arXiv id / PhilArchive code) or a title into
 * a filesystem-safe slug. DOIs and other ids get their unsafe chars collapsed to
 * '_'; the result is lowercased and length-capped so it is a safe file stem.
 */
export function slugify(id: string): string {
  const slug = id
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, '') // bare DOI from a doi.org URL
    .replace(/[^a-z0-9._-]+/g, '_') // unsafe → underscore
    .replace(/^[._-]+|[._-]+$/g, '') // trim leading/trailing separators
    .replace(/_{2,}/g, '_'); // collapse runs
  return (slug || 'paper').slice(0, 180);
}

/** Build the markdown header prepended to extracted text. */
function buildHeader(slug: string, meta: PaperMeta): string {
  const lines: string[] = [];
  lines.push(`# ${meta.title?.trim() || slug}`);
  lines.push('');
  if (meta.authors && meta.authors.length > 0) {
    lines.push(`**Authors:** ${meta.authors.join(', ')}`);
  }
  if (meta.doi) lines.push(`**DOI:** ${meta.doi}`);
  if (meta.source) lines.push(`**Source:** ${meta.source}`);
  if (meta.sourceUrl) lines.push(`**Source URL:** ${meta.sourceUrl}`);
  lines.push(`**Paper ID:** ${slug}`);
  lines.push('');
  lines.push('---');
  lines.push('');
  return lines.join('\n');
}

/**
 * Cheap PDF sniff: a real PDF begins with the `%PDF-` magic (optionally after a
 * few leading bytes). HTML landing pages start with `<` / whitespace + `<`.
 * Trusts the `%PDF` magic over a misleading content-type header.
 */
function looksLikePdf(bytes: Uint8Array, contentType?: string | null): boolean {
  // Check the first ~1KB for the %PDF signature (some servers prepend a BOM/whitespace).
  const head = bytes.subarray(0, Math.min(bytes.length, 1024));
  for (let i = 0; i + 4 < head.length; i++) {
    if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46) {
      return true; // "%PDF"
    }
  }
  if (contentType && /application\/pdf/i.test(contentType)) return true;
  // First non-whitespace byte is '<' → almost certainly HTML/XML, not a PDF.
  for (const b of head) {
    if (
      b === 0x20 ||
      b === 0x09 ||
      b === 0x0a ||
      b === 0x0d ||
      b === 0xef ||
      b === 0xbb ||
      b === 0xbf
    ) {
      continue; // whitespace / UTF-8 BOM
    }
    return b !== 0x3c; // 0x3c === '<'
  }
  return false;
}

/** Atomic write (temp + rename), consistent with the cache writers in philarchive.ts. */
function writeAtomic(filePath: string, contents: string): void {
  const tmpFile = `${filePath}.tmp`;
  fs.writeFileSync(tmpFile, contents);
  fs.renameSync(tmpFile, filePath);
}

/**
 * Low-level: fetch a PDF, extract its text, and store it as `{slug}.md`.
 * Never throws — returns `{ error }` on any network/parse/IO failure.
 */
export async function fetchAndStorePdf(
  pdfUrl: string,
  slug: string,
  meta: PaperMeta,
  storageDir: string,
): Promise<DownloadSuccess | ServiceError> {
  try {
    const response = await fetchWithRetry(pdfUrl, {
      headers: {
        // Some OA hosts gate on a UA / Accept; be polite and explicit.
        'User-Agent': 'sophotron/0.3 (+https://github.com/loganrooks/sophotron)',
        Accept: 'application/pdf,*/*',
      },
    });
    if (!response.ok) {
      return { error: `Failed to fetch PDF (HTTP ${response.status}) from ${pdfUrl}` };
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0) {
      return { error: `Fetched empty body from ${pdfUrl}` };
    }

    // Some OA "pdf" URLs actually serve an HTML landing page (e.g. OpenAlex
    // pdf_url pointing at a repository record). Detect that before handing bytes
    // to unpdf so the caller gets a clear message instead of "Invalid PDF structure".
    if (!looksLikePdf(bytes, response.headers?.get?.('content-type'))) {
      return {
        error:
          `The URL did not return a PDF (looks like an HTML landing page): ${pdfUrl}. ` +
          'Open it in a browser to download the full text.',
      };
    }

    const pdf = await getDocumentProxy(bytes);
    let body: string;
    try {
      // `mergePages: true` yields a single string; be defensive if a page array slips through.
      const extracted = await extractText(pdf, { mergePages: true });
      const text = extracted.text as string | string[];
      body = Array.isArray(text) ? text.join('\n') : (text ?? '');
    } finally {
      // Release the PDF.js document so workers/caches don't accumulate across
      // many downloads in this long-running MCP process. unpdf ≥1.7 exposes
      // teardown via loadingTask rather than a destroy() on the proxy itself.
      await pdf.loadingTask?.destroy?.();
    }

    const markdown = buildHeader(slug, meta) + body;

    fs.mkdirSync(storageDir, { recursive: true });
    const storedPath = path.join(storageDir, `${slug}.md`);
    writeAtomic(storedPath, markdown);

    return {
      paper_id: slug,
      storedPath,
      source: meta.source ?? 'none',
      charCount: markdown.length,
      hint: 'call read_paper with this paper_id',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`fetchAndStorePdf failed for ${pdfUrl}:`, message);
    return { error: `Failed to download/extract PDF: ${message}` };
  }
}

/**
 * Read a stored paper back, sliced for pagination.
 * Returns `{ error }` with arxiv-mcp-compatible wording if the file is missing.
 */
export async function readStoredPaper(
  slug: string,
  start = 0,
  maxChars = 50000,
): Promise<ReadResult | ServiceError> {
  const storageDir = resolveStorageDir();
  // `read_paper` is a public tool callable independently of `download_paper`, so
  // a client could pass a path-traversal id (e.g. "../../secrets"). Slugify the
  // input the same way the write path does — this both maps to the stored file
  // and strips '/' + leading dots, so the result can only ever live directly
  // under storageDir. A resolved-path containment check backs that up.
  const safeSlug = slugify(slug);
  const storedPath = path.join(storageDir, `${safeSlug}.md`);
  const resolvedDir = path.resolve(storageDir);
  if (
    path.resolve(storedPath) !== path.join(resolvedDir, `${safeSlug}.md`) ||
    !path.resolve(storedPath).startsWith(resolvedDir + path.sep)
  ) {
    return { error: `Invalid paper_id: ${slug}` };
  }
  try {
    const full = await fs.promises.readFile(storedPath, 'utf-8');
    const totalChars = full.length;
    const begin = Math.max(0, Math.min(start, totalChars));
    const slice = full.slice(begin, begin + Math.max(0, maxChars));
    return {
      paper_id: safeSlug,
      text: slice,
      totalChars,
      start: begin,
      returnedChars: slice.length,
      hasMore: begin + slice.length < totalChars,
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === 'ENOENT') {
      // Mirror arxiv-mcp-server's wording so this is a drop-in for its read_paper.
      return {
        error: `Paper ${safeSlug} not found. Please download it first using download_paper.`,
      };
    }
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`readStoredPaper failed for ${safeSlug}:`, message);
    return { error: `Failed to read paper ${safeSlug}: ${message}` };
  }
}

/**
 * High-level: resolve the best OA PDF for an identifier (mirrors the `get_pdf`
 * tool's identifier handling) and, if agent-fetchable, fetch + store it.
 */
export async function downloadPaper(params: {
  paperId: string;
  title?: string;
}): Promise<DownloadResult> {
  const { paperId, title } = params;
  const storageDir = resolveStorageDir();

  try {
    let resolution: Awaited<ReturnType<typeof resolvePdf>>;
    const meta: PaperMeta = { title };
    let preferredSlugSeed = paperId;

    // 1. PhilArchive-looking ids resolve from the local cache first (mirrors get_pdf).
    const looksLikePhilArchive = /^[A-Z0-9-]{3,8}$/i.test(paperId) && !paperId.includes('.');
    let handled = false;

    if (looksLikePhilArchive) {
      const paRecord = getPhilArchiveById(paperId.toUpperCase());
      if (paRecord) {
        // PhilArchive PDFs are browser-only (Cloudflare). Don't fetch.
        return browserOnlyUnavailable(inferPdfUrl(paRecord) ?? undefined, paRecord.title);
      }
    }

    // 2. Anchor metadata via S2, then run the full resolver chain — like get_pdf.
    const { paper: s2Paper, error: s2Error } = await getSemanticScholarPaper(paperId);
    if (s2Paper) {
      handled = true;
      const enriched = enrichWithPhilArchive(s2Paper);
      meta.title = meta.title || s2Paper.title;
      meta.authors = s2Paper.authors;
      meta.doi = s2Paper.doi;
      preferredSlugSeed = s2Paper.doi || paperId;
      resolution = await resolvePdf({
        doi: s2Paper.doi,
        openAccessPdfUrl: s2Paper.openAccessPdfUrl,
        title: s2Paper.title,
        philarchiveUrl: enriched.philarchive?.pdfUrl,
        philarchiveConfidence: enriched.philarchive?.matchConfidence,
      });
    } else {
      // 3. No S2 record. If it looks like a DOI, resolve by DOI; else by title.
      const looksLikeDoi = /^10\.\d{4,9}\//.test(paperId);
      if (looksLikeDoi) {
        handled = true;
        meta.doi = paperId;
        preferredSlugSeed = paperId;
        resolution = await resolvePdf({ doi: paperId, title });
      } else if (title) {
        handled = true;
        resolution = await resolvePdf({ title });
      } else {
        // No S2 record and no DOI/title to fall back on. If S2 failed TRANSIENTLY,
        // this is a retryable outage, not a confident "paper not found" (D-017).
        if (s2Error) {
          return {
            error: `Semantic Scholar was unavailable (${s2Error}) and no DOI/title was provided to fall back on — a retryable outage, NOT a confirmed "paper not found". Retry; keyless S2 commonly rate-limits.`,
          };
        }
        return {
          error: `Paper not found: ${paperId}. Provide a DOI, a known Semantic Scholar id, or a title.`,
        };
      }
    }

    if (!handled) {
      return { error: `Could not resolve an OA PDF for: ${paperId}` };
    }

    meta.source = resolution.source;
    meta.sourceUrl = resolution.pdfUrl ?? resolution.landingPageUrl ?? meta.sourceUrl;

    // 4. Gate on fetchability. Browser-only or no-PDF → return a message, no fetch.
    if (resolution.source === 'philarchive' && !resolution.agentFetchable) {
      return browserOnlyUnavailable(resolution.pdfUrl ?? undefined, meta.title, resolution);
    }
    if (!resolution.agentFetchable || !resolution.pdfUrl) {
      // A transient outage must not be reported as a confident "no OA PDF found".
      // Fold in s2Error: if S2 itself 429'd and we fell back to a DOI/title resolve
      // that found nothing, the negative is still unproven — S2's own OA copy was
      // never checked (D-017; review F-β). upstreamUnavailable (the OA chain) wins
      // when both are present.
      const outage = resolution.upstreamUnavailable ?? s2Error;
      return {
        unavailable: true,
        message: outage
          ? `Could not confirm open-access availability — an upstream source was unavailable (${outage}). This is NOT a confident "no OA PDF"; retry.`
          : 'No agent-fetchable open-access PDF was found via Semantic Scholar, Unpaywall, OpenAlex, or PhilArchive.' +
            (resolution.landingPageUrl ? ' A landing page is available to open manually.' : ''),
        agentFetchable: resolution.agentFetchable,
        source: resolution.source,
        landingPageUrl: resolution.landingPageUrl,
        pdfUrl: resolution.pdfUrl,
        ...(outage ? { upstreamUnavailable: outage } : {}),
      };
    }

    // 5. Fetch + store.
    const slug = slugify(preferredSlugSeed || title || paperId);
    return await fetchAndStorePdf(resolution.pdfUrl, slug, meta, storageDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`downloadPaper failed for ${paperId}:`, message);
    return { error: `Failed to download paper ${paperId}: ${message}` };
  }
}

/** Shared "browser-only" (Cloudflare-walled PhilArchive) unavailable result. */
function browserOnlyUnavailable(
  pdfUrl: string | undefined,
  _title?: string,
  resolution?: { landingPageUrl?: string; upstreamUnavailable?: string },
): DownloadUnavailable {
  // A transient OA outage during resolution rode in on the resolution: a browser-only
  // PhilArchive fallback is NOT an agent-fetchable PDF, so carry the outage through so
  // the handler marks it isError/retryable instead of a confirmed browser-only result
  // (D-017; codex P2). browserOnlyUnavailable is also called with no resolution for a
  // genuine PhilArchive-direct record, where there is no outage to carry.
  const outage = resolution?.upstreamUnavailable;
  return {
    unavailable: true,
    message:
      'This PDF is on PhilArchive, which is browser-only: philarchive.org is behind Cloudflare for ' +
      'automated clients, so the bytes cannot be fetched here. Open the URL in a browser to download it.' +
      (outage
        ? ` Note: an OA source was unavailable (${outage}); a direct, agent-fetchable PDF may exist on retry.`
        : ''),
    agentFetchable: false,
    source: 'philarchive',
    landingPageUrl: resolution?.landingPageUrl,
    pdfUrl: pdfUrl ?? null,
    ...(outage ? { upstreamUnavailable: outage } : {}),
  };
}
