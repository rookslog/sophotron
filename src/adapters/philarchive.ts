/**
 * PhilArchive OAI-PMH Adapter
 *
 * Based on: RES-2026-01-22-008-philarchive-api.md
 *           RES-2026-01-22-012-philarchive-oai-empirical.md
 *
 * OAI-PMH endpoint: https://philarchive.org/oai.pl
 * Rate limit: 2 req/sec (enforced via delay)
 */

import { XMLParser } from 'fast-xml-parser';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createRateLimiter } from '../utils/rate-limit.js';

// Types
export interface PhilArchiveRecord {
  id: string; // e.g., "NAGWII"
  title: string;
  authors: string[];
  year?: number;
  abstract?: string;
  language?: string;
  recordType?: string; // article, book, etc.
  datestamp: string;
  deleted: boolean;
  pdfUrl?: string;
  webUrl: string;
}

export interface HarvestResult {
  records: PhilArchiveRecord[];
  resumptionToken?: string;
  completeListSize?: number;
  error?: string;
}

export interface PhilArchiveCache {
  lastHarvest: string;
  lastDatestamp: string;
  records: Record<string, PhilArchiveRecord>;
}

// Constants
// D-003 (2026-06-05): philarchive.org/oai.pl is now behind Cloudflare (HTTP 403
// to automated clients). philpapers.org/oai.pl is the open OAI-PMH endpoint and
// resolves the same record codes (a superset of PhilArchive's OA content).
// Override via SOPHOTRON_OAI_ENDPOINT if Cloudflare behavior changes again.
const OAI_ENDPOINT = process.env.SOPHOTRON_OAI_ENDPOINT || 'https://philpapers.org/oai.pl';
const MIN_REQUEST_INTERVAL_MS = 500; // 2 req/sec max
// Resolve the data dir relative to the package (works regardless of cwd, e.g.
// global/MCPB installs); override with SOPHOTRON_DATA_DIR.
const DATA_DIR =
  process.env.SOPHOTRON_DATA_DIR ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');
const CACHE_FILE = path.join(DATA_DIR, 'philarchive-cache.json');

/**
 * Self-throttle to honor PhilPapers' OAI-PMH rate limit (~2 req/sec). A single
 * limiter shared by EVERY OAI call below serializes requests and spaces their
 * starts >= MIN_REQUEST_INTERVAL_MS apart — proactive AND concurrency-safe,
 * unlike a bare `lastRequestTime` check, which races when callers overlap (e.g.
 * a harvest and a GetRecord in the same `Promise.all`) and lets both burst past
 * the quota. Override/tune (or set 0 to disable) with PHILARCHIVE_MIN_INTERVAL_MS;
 * auto-disabled under the unit-test runner.
 */
function philArchiveMinIntervalMs(): number {
  const override = process.env.PHILARCHIVE_MIN_INTERVAL_MS;
  if (override !== undefined) {
    const n = Number(override);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  if (process.env.VITEST) return 0;
  return MIN_REQUEST_INTERVAL_MS;
}

const philLimiter = createRateLimiter(philArchiveMinIntervalMs);

/** Parse OAI identifier to extract record ID */
function parseOaiIdentifier(identifier: string): string {
  // Format: oai:philarchive.org/rec/XXXXX
  const match = identifier.match(/\/rec\/([A-Z0-9-]+)$/i);
  return match ? match[1] : identifier;
}

/** Parse Dublin Core date to year */
function parseDcDate(date: string | undefined): number | undefined {
  if (!date) return undefined;
  if (date === 'manuscript') return undefined;
  const year = parseInt(date, 10);
  return isNaN(year) ? undefined : year;
}

/** Parse Dublin Core type to record type */
function parseDcType(type: string | undefined): string | undefined {
  if (!type) return undefined;
  // Format: info:eu-repo/semantics/article
  const match = type.match(/semantics\/(\w+)$/);
  return match ? match[1] : type;
}

/** Parse authors from dc:creator */
function parseAuthors(creators: unknown): string[] {
  if (!creators) return [];
  if (Array.isArray(creators)) {
    return creators.map((c) => String(c)).filter((c) => c.length > 0);
  }
  return [String(creators)];
}

/** Initialize XML parser */
function createParser(): XMLParser {
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    removeNSPrefix: true,
  });
}

/** Parse OAI-PMH ListRecords response */
function parseListRecords(xmlData: string): HarvestResult {
  const parser = createParser();
  const result = parser.parse(xmlData);

  // Check for OAI-PMH errors
  const oaiPmh = result['OAI-PMH'];
  if (!oaiPmh) {
    return { records: [], error: 'Invalid OAI-PMH response' };
  }

  if (oaiPmh.error) {
    const code = oaiPmh.error['@_code'] || 'unknown';
    const message = typeof oaiPmh.error === 'string' ? oaiPmh.error : code;
    return { records: [], error: `OAI-PMH error: ${message}` };
  }

  const listRecords = oaiPmh.ListRecords;
  if (!listRecords) {
    return { records: [], error: 'No ListRecords in response' };
  }

  // Parse records
  const rawRecords = listRecords.record;
  if (!rawRecords) {
    return { records: [] };
  }

  const recordList = Array.isArray(rawRecords) ? rawRecords : [rawRecords];
  const records: PhilArchiveRecord[] = [];

  for (const record of recordList) {
    const header = record.header;
    if (!header) continue;

    const id = parseOaiIdentifier(header.identifier || '');
    const datestamp = header.datestamp || '';
    const deleted = header['@_status'] === 'deleted';

    // Skip deleted records without metadata
    const metadata = record.metadata;
    const dc = metadata?.dc;

    if (!dc && deleted) {
      // Still track deleted records for cache management
      records.push({
        id,
        title: '',
        authors: [],
        datestamp,
        deleted: true,
        webUrl: `https://philarchive.org/rec/${id}`,
      });
      continue;
    }

    if (!dc) continue;

    // Parse Dublin Core fields
    const title = dc.title || '';
    const authors = parseAuthors(dc.creator);
    const year = parseDcDate(dc.date);
    const abstract = dc.description;
    const language = dc.language;
    const recordType = parseDcType(dc.type);

    // dc:identifier contains the web URL (not PDF URL or DOI in OAI)
    let webUrl = `https://philarchive.org/rec/${id}`;
    const identifiers = dc.identifier;
    if (identifiers) {
      const idList = Array.isArray(identifiers) ? identifiers : [identifiers];
      for (const idValue of idList) {
        if (typeof idValue === 'string' && idValue.includes('philarchive.org')) {
          webUrl = idValue;
          break;
        }
      }
    }

    records.push({
      id,
      title: typeof title === 'string' ? title : String(title),
      authors,
      year,
      abstract: typeof abstract === 'string' ? abstract : undefined,
      language,
      recordType,
      datestamp,
      deleted,
      webUrl,
    });
  }

  // Parse resumption token
  let resumptionToken: string | undefined;
  let completeListSize: number | undefined;

  if (listRecords.resumptionToken) {
    const token = listRecords.resumptionToken;
    if (typeof token === 'string') {
      resumptionToken = token;
    } else if (typeof token === 'object') {
      resumptionToken = token['#text'] || undefined;
      completeListSize = parseInt(token['@_completeListSize'], 10) || undefined;
    }
  }

  return { records, resumptionToken, completeListSize };
}

/**
 * Fetch OAI-PMH records with pagination
 */
export async function harvestPhilArchive(options: {
  from?: string; // ISO date string for incremental harvest
  resumptionToken?: string;
}): Promise<HarvestResult> {
  try {
    const url = new URL(OAI_ENDPOINT);

    if (options.resumptionToken) {
      url.searchParams.set('verb', 'ListRecords');
      url.searchParams.set('resumptionToken', options.resumptionToken);
    } else {
      url.searchParams.set('verb', 'ListRecords');
      url.searchParams.set('metadataPrefix', 'oai_dc');
      if (options.from) {
        url.searchParams.set('from', options.from);
      }
    }

    const response = await philLimiter.schedule(() =>
      fetch(url.toString(), {
        headers: {
          'User-Agent': 'PhilPapers-MCP-Server/0.1.0 (personal research tool)',
          Accept: 'application/xml',
        },
      }),
    );

    if (!response.ok) {
      return {
        records: [],
        error: `HTTP error: ${response.status} ${response.statusText}`,
      };
    }

    const xmlData = await response.text();
    return parseListRecords(xmlData);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('PhilArchive harvest failed:', message);
    return { records: [], error: message };
  }
}

/**
 * Get a single record by ID
 */
export async function getPhilArchiveRecord(id: string): Promise<PhilArchiveRecord | null> {
  try {
    const url = new URL(OAI_ENDPOINT);
    url.searchParams.set('verb', 'GetRecord');
    url.searchParams.set('identifier', `oai:philarchive.org/rec/${id}`);
    url.searchParams.set('metadataPrefix', 'oai_dc');

    const response = await philLimiter.schedule(() =>
      fetch(url.toString(), {
        headers: {
          'User-Agent': 'PhilPapers-MCP-Server/0.1.0 (personal research tool)',
          Accept: 'application/xml',
        },
      }),
    );

    if (!response.ok) {
      if (response.status === 404) return null;
      console.error(`PhilArchive GetRecord failed: ${response.status}`);
      return null;
    }

    const xmlData = await response.text();
    const parser = createParser();
    const result = parser.parse(xmlData);

    const oaiPmh = result['OAI-PMH'];
    if (!oaiPmh || oaiPmh.error) {
      return null;
    }

    const record = oaiPmh.GetRecord?.record;
    if (!record) return null;

    // Parse the single record's fields directly.
    const header = record.header;
    if (!header) return null;

    const recordId = parseOaiIdentifier(header.identifier || '');
    const datestamp = header.datestamp || '';
    const deleted = header['@_status'] === 'deleted';

    const metadata = record.metadata;
    const dc = metadata?.dc;

    if (!dc) {
      return {
        id: recordId,
        title: '',
        authors: [],
        datestamp,
        deleted,
        webUrl: `https://philarchive.org/rec/${recordId}`,
      };
    }

    return {
      id: recordId,
      title: typeof dc.title === 'string' ? dc.title : String(dc.title || ''),
      authors: parseAuthors(dc.creator),
      year: parseDcDate(dc.date),
      abstract: typeof dc.description === 'string' ? dc.description : undefined,
      language: dc.language,
      recordType: parseDcType(dc.type),
      datestamp,
      deleted,
      webUrl: `https://philarchive.org/rec/${recordId}`,
    };
  } catch (error) {
    console.error('PhilArchive GetRecord failed:', error);
    return null;
  }
}

/**
 * Load cache from disk
 */
export function loadCache(): PhilArchiveCache {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const data = fs.readFileSync(CACHE_FILE, 'utf-8');
      return JSON.parse(data) as PhilArchiveCache;
    }
  } catch (error) {
    console.error('Failed to load PhilArchive cache:', error);
  }

  return {
    lastHarvest: '',
    lastDatestamp: '',
    records: {},
  };
}

/**
 * Save cache to disk
 */
export function saveCache(cache: PhilArchiveCache): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    // Atomic write: write to a temp file then rename, so an interrupted write
    // can't corrupt the existing cache.
    const tmpFile = `${CACHE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(cache, null, 2));
    fs.renameSync(tmpFile, CACHE_FILE);
  } catch (error) {
    console.error('Failed to save PhilArchive cache:', error);
  }
}

/**
 * Update cache with harvested records
 */
export function updateCache(cache: PhilArchiveCache, records: PhilArchiveRecord[]): void {
  for (const record of records) {
    if (record.deleted) {
      delete cache.records[record.id];
    } else if (record.title) {
      // Only cache records with actual content
      cache.records[record.id] = record;
    }

    // Track latest datestamp
    if (record.datestamp > cache.lastDatestamp) {
      cache.lastDatestamp = record.datestamp;
    }
  }
  cache.lastHarvest = new Date().toISOString();
}

/**
 * Search cached records by title
 */
export function searchCachedRecords(
  cache: PhilArchiveCache,
  query: string,
  limit: number = 10,
): PhilArchiveRecord[] {
  const normalizedQuery = query.toLowerCase();
  const results: PhilArchiveRecord[] = [];

  for (const record of Object.values(cache.records)) {
    if (record.deleted) continue;

    const titleMatch = record.title.toLowerCase().includes(normalizedQuery);
    const abstractMatch = record.abstract?.toLowerCase().includes(normalizedQuery);

    if (titleMatch || abstractMatch) {
      results.push(record);
      if (results.length >= limit) break;
    }
  }

  return results;
}

/**
 * Get cached record by ID
 */
export function getCachedRecord(
  cache: PhilArchiveCache,
  id: string,
): PhilArchiveRecord | undefined {
  return cache.records[id];
}

/**
 * Get cache statistics
 */
export function getCacheStats(cache: PhilArchiveCache): {
  totalRecords: number;
  lastHarvest: string;
  lastDatestamp: string;
} {
  return {
    totalRecords: Object.keys(cache.records).length,
    lastHarvest: cache.lastHarvest,
    lastDatestamp: cache.lastDatestamp,
  };
}

/**
 * Construct probable PDF URL from record
 * Note: This is inferred - OAI-PMH doesn't include PDF URLs directly
 */
export function inferPdfUrl(record: PhilArchiveRecord): string {
  // PhilArchive PDF URL pattern: https://philarchive.org/archive/XXXXX
  // The actual download redirects to the file
  return `https://philarchive.org/archive/${record.id}`;
}

/**
 * Download PDF content (returns URL, actual download done by caller)
 */
export async function getPdfDownloadUrl(id: string): Promise<string | null> {
  // PhilArchive serves PDFs at /archive/ID - this URL redirects to the actual file
  // We return the URL; the MCP tool will handle the actual fetch
  const url = `https://philarchive.org/archive/${id}`;

  // Optionally verify the URL exists
  try {
    const response = await philLimiter.schedule(() =>
      fetch(url, {
        method: 'HEAD',
        headers: {
          'User-Agent': 'PhilPapers-MCP-Server/0.1.0 (personal research tool)',
        },
      }),
    );

    if (response.ok || response.status === 302 || response.status === 301) {
      return url;
    }

    console.error(`PhilArchive PDF not found for ${id}: ${response.status}`);
    return null;
  } catch (error) {
    console.error('PhilArchive PDF check failed:', error);
    return null;
  }
}
