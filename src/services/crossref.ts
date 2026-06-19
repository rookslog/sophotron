/**
 * Cross-Reference Service
 *
 * Combines Semantic Scholar and PhilArchive to provide:
 * 1. Primary search via S2 (better API, metadata)
 * 2. PDF fallback via PhilArchive (when S2 lacks open access)
 * 3. Fuzzy matching to link papers across sources
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { SemanticScholarPaper } from '../adapters/semantic-scholar.js';
import {
  loadCache,
  saveCache,
  searchCachedRecords,
  getCachedRecord,
  inferPdfUrl,
  type PhilArchiveCache,
  type PhilArchiveRecord,
} from '../adapters/philarchive.js';
import {
  findBestMatch,
  findCrossRefCandidates,
  isHighConfidenceMatch,
  type MatchResult,
} from '../utils/fuzzy-match.js';

// Cross-reference cache
interface CrossRefEntry {
  s2PaperId: string;
  philarchiveId: string | null;
  matchMethod: string;
  matchScore: number;
  createdAt: string;
}

interface CrossRefCache {
  entries: Record<string, CrossRefEntry>;
  lastUpdated: string;
}

// Unified paper result
export interface UnifiedPaper {
  // Core metadata (from S2)
  id: string;
  title: string;
  authors: string[];
  year?: number;
  abstract?: string;

  // S2-specific
  s2?: {
    paperId: string;
    citationCount?: number;
    influentialCitationCount?: number;
    fieldsOfStudy?: string[];
    url?: string;
    openAccessPdfUrl?: string;
    doi?: string;
    tldr?: string;
  };

  // PhilArchive-specific
  philarchive?: {
    id: string;
    pdfUrl: string;
    webUrl: string;
    matchConfidence: number;
    matchMethod: string;
  };

  // Combined PDF access
  pdfUrl?: string;
  pdfSource?: 'semantic_scholar' | 'philarchive' | 'none';
}

// Paths — relative to the package so installs find the bundled caches; override
// with PHILPAPERS_DATA_DIR.
const DATA_DIR =
  process.env.PHILPAPERS_DATA_DIR ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');
const CROSSREF_CACHE_FILE = path.join(DATA_DIR, 'crossref-cache.json');

// In-memory caches
let philarchiveCache: PhilArchiveCache | null = null;
let crossRefCache: CrossRefCache | null = null;

/**
 * Initialize caches
 */
export function initializeCaches(): void {
  philarchiveCache = loadCache();
  crossRefCache = loadCrossRefCache();
}

/**
 * Load cross-reference cache
 */
function loadCrossRefCache(): CrossRefCache {
  try {
    if (fs.existsSync(CROSSREF_CACHE_FILE)) {
      const data = fs.readFileSync(CROSSREF_CACHE_FILE, 'utf-8');
      return JSON.parse(data) as CrossRefCache;
    }
  } catch (error) {
    console.error('Failed to load cross-ref cache:', error);
  }

  return {
    entries: {},
    lastUpdated: '',
  };
}

/**
 * Save cross-reference cache
 */
function saveCrossRefCache(): void {
  if (!crossRefCache) return;

  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    crossRefCache.lastUpdated = new Date().toISOString();
    // Atomic write (temp + rename) to avoid corrupting the cache on interruption.
    const tmpFile = `${CROSSREF_CACHE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(crossRefCache, null, 2));
    fs.renameSync(tmpFile, CROSSREF_CACHE_FILE);
  } catch (error) {
    console.error('Failed to save cross-ref cache:', error);
  }
}

/**
 * Get cached cross-reference for an S2 paper
 */
function getCachedCrossRef(s2PaperId: string): CrossRefEntry | null {
  if (!crossRefCache) return null;
  return crossRefCache.entries[s2PaperId] || null;
}

/**
 * Store cross-reference in cache
 */
function cacheCrossRef(s2PaperId: string, match: MatchResult | null): void {
  if (!crossRefCache) {
    crossRefCache = { entries: {}, lastUpdated: '' };
  }

  crossRefCache.entries[s2PaperId] = {
    s2PaperId,
    philarchiveId: match?.philarchiveId || null,
    matchMethod: match?.matchMethod || 'none',
    matchScore: match?.score || 0,
    createdAt: new Date().toISOString(),
  };

  saveCrossRefCache();
}

/**
 * Find PhilArchive match for an S2 paper
 */
export function findPhilArchiveMatch(s2Paper: SemanticScholarPaper): MatchResult | null {
  if (!philarchiveCache) {
    philarchiveCache = loadCache();
  }

  // Check cache first
  const cached = getCachedCrossRef(s2Paper.id);
  if (cached) {
    if (!cached.philarchiveId) return null;
    return {
      philarchiveId: cached.philarchiveId,
      score: cached.matchScore,
      matchMethod: cached.matchMethod as 'exact_title' | 'fuzzy_title' | 'fuzzy_combined',
      titleScore: 0,
      authorScore: 0,
      yearScore: 0,
    };
  }

  // Find candidates by title
  const records = Object.values(philarchiveCache.records);
  const candidates = findCrossRefCandidates(s2Paper.title, records, 20);

  if (candidates.length === 0) {
    cacheCrossRef(s2Paper.id, null);
    return null;
  }

  // Find best match among candidates
  const match = findBestMatch(s2Paper, candidates);

  // Cache result
  cacheCrossRef(s2Paper.id, match);

  return match;
}

/**
 * Enrich S2 paper with PhilArchive data
 */
export function enrichWithPhilArchive(s2Paper: SemanticScholarPaper): UnifiedPaper {
  // Start with S2 data
  const unified: UnifiedPaper = {
    id: s2Paper.id,
    title: s2Paper.title,
    authors: s2Paper.authors,
    year: s2Paper.year,
    abstract: s2Paper.abstract,
    s2: {
      paperId: s2Paper.id,
      citationCount: s2Paper.citationCount,
      influentialCitationCount: s2Paper.influentialCitationCount,
      fieldsOfStudy: s2Paper.fieldsOfStudy,
      url: s2Paper.url,
      openAccessPdfUrl: s2Paper.openAccessPdfUrl,
      doi: s2Paper.doi,
      tldr: s2Paper.tldr,
    },
  };

  // If S2 has open access PDF, use it
  if (s2Paper.openAccessPdfUrl) {
    unified.pdfUrl = s2Paper.openAccessPdfUrl;
    unified.pdfSource = 'semantic_scholar';
  } else {
    // Try to find PhilArchive match
    const match = findPhilArchiveMatch(s2Paper);

    if (match && isHighConfidenceMatch(match)) {
      if (!philarchiveCache) philarchiveCache = loadCache();
      const paRecord = getCachedRecord(philarchiveCache, match.philarchiveId);

      if (paRecord) {
        unified.philarchive = {
          id: paRecord.id,
          pdfUrl: inferPdfUrl(paRecord),
          webUrl: paRecord.webUrl,
          matchConfidence: match.score,
          matchMethod: match.matchMethod,
        };
        unified.pdfUrl = inferPdfUrl(paRecord);
        unified.pdfSource = 'philarchive';
      }
    }
  }

  if (!unified.pdfUrl) {
    unified.pdfSource = 'none';
  }

  return unified;
}

/**
 * Search and enrich papers
 */
export function enrichPapers(s2Papers: SemanticScholarPaper[]): UnifiedPaper[] {
  return s2Papers.map(enrichWithPhilArchive);
}

/**
 * Get PhilArchive record directly by ID
 */
export function getPhilArchiveById(id: string): PhilArchiveRecord | null {
  if (!philarchiveCache) {
    philarchiveCache = loadCache();
  }
  return getCachedRecord(philarchiveCache, id) || null;
}

/**
 * Heuristic: does `id` look like a PhilArchive handle, so a local-cache lookup
 * via {@link getPhilArchiveById} is worth attempting?
 *
 * PhilArchive handles are 3–8-character codes (e.g. `VAROAT`), optionally with a
 * `-<n>` disambiguation suffix when author-codes collide (e.g. `VERTRO-29`). The
 * suffixed form pushes past 8 chars, so a plain `{3,8}` length cap silently drops
 * every such id — 170 of 14,474 cached records (1.2%), incl. `VERTRO-29` /
 * `DEGTRO-13` — leaving blank title/authors. The second alternative admits the
 * suffixed form with no length ceiling (robust to `-1000`); the first preserves
 * every id the original cap accepted (incl. legacy oddities like `-6437`, `XU-2`)
 * so widening regresses nothing. DOI/arXiv shapes are excluded for free because
 * `.` and `/` fall outside the character classes. See philpapers-mcp#9 (Codex P2).
 */
export function looksLikePhilArchiveCode(id: string): boolean {
  return /^([A-Z0-9-]{3,8}|[A-Z0-9]{3,8}-\d+)$/i.test(id);
}

/**
 * Search PhilArchive directly (for papers not in S2)
 */
export function searchPhilArchive(query: string, limit: number = 10): PhilArchiveRecord[] {
  if (!philarchiveCache) {
    philarchiveCache = loadCache();
  }
  return searchCachedRecords(philarchiveCache, query, limit);
}

/**
 * Get cache statistics
 */
export function getCacheStatistics(): {
  philarchive: { totalRecords: number; lastHarvest: string };
  crossRef: { totalEntries: number; lastUpdated: string };
} {
  if (!philarchiveCache) philarchiveCache = loadCache();
  if (!crossRefCache) crossRefCache = loadCrossRefCache();

  return {
    philarchive: {
      totalRecords: Object.keys(philarchiveCache.records).length,
      lastHarvest: philarchiveCache.lastHarvest,
    },
    crossRef: {
      totalEntries: Object.keys(crossRefCache.entries).length,
      lastUpdated: crossRefCache.lastUpdated,
    },
  };
}

/**
 * Get PDF URL for a paper (S2 ID or PhilArchive ID)
 */
export async function getPdfUrl(paperId: string): Promise<{
  url: string | null;
  source: 'semantic_scholar' | 'philarchive' | 'none';
}> {
  // Try as PhilArchive ID first (5-letter codes)
  if (/^[A-Z0-9-]{3,8}$/i.test(paperId)) {
    const paRecord = getPhilArchiveById(paperId.toUpperCase());
    if (paRecord) {
      return {
        url: inferPdfUrl(paRecord),
        source: 'philarchive',
      };
    }
  }

  // For S2 paper IDs, we'd need to fetch the paper first
  // This is handled at the tool level
  return {
    url: null,
    source: 'none',
  };
}
