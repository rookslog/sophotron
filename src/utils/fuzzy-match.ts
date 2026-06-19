/**
 * Fuzzy Matching Utility for Cross-Referencing Papers
 *
 * Based on: RES-2026-01-22-014-s2-philarchive-crossref.md
 *
 * Since PhilArchive OAI-PMH doesn't include DOIs, we need fuzzy matching
 * to cross-reference papers between Semantic Scholar and PhilArchive.
 */

import { distance as levenshtein } from 'fastest-levenshtein';
import type { SemanticScholarPaper } from '../adapters/semantic-scholar.js';
import type { PhilArchiveRecord } from '../adapters/philarchive.js';

// Match result
export interface MatchResult {
  philarchiveId: string;
  score: number;
  matchMethod: 'exact_title' | 'fuzzy_title' | 'fuzzy_combined';
  titleScore: number;
  authorScore: number;
  yearScore: number;
}

// Thresholds
const HIGH_CONFIDENCE_THRESHOLD = 0.85;
const MEDIUM_CONFIDENCE_THRESHOLD = 0.7;

// Function words stripped from *long* titles to normalize noise ("the", "of", …).
// Deliberately NOT applied to short titles — see normalizeTitle.
const STOPWORDS = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'for', 'to', 'with']);

// Minimum word count for stopword removal to apply. Below it, stripping does more
// harm than good: it collapses distinct short titles together ("knowledge in action"
// vs "knowledge and action" → "knowledge action") and removes signal where every word
// counts. On the live cache this affects ~1.6k short titles and un-merges 3 genuine
// false-matches; 0 titles actually normalized to empty (see DIAGNOSIS.md).
const MIN_WORDS_FOR_STOPWORD_REMOVAL = 5;

/**
 * Normalize a title for comparison: lowercase, strip punctuation, collapse to
 * single-spaced words, and — only for titles of {@link MIN_WORDS_FOR_STOPWORD_REMOVAL}
 * words or more — drop stopwords. Short titles are kept whole; `titleSimilarity`'s
 * substring/fuzzy logic still bridges e.g. "on happiness" ↔ "happiness".
 *
 * Stopwords are removed token-wise (then re-joined), not by an in-place regex: the
 * prior implementation collapsed whitespace *before* deleting stopwords, leaving a
 * double-space artifact in ~77% of cached titles (so two records of the same paper
 * could normalize to different spacing and fail to match).
 */
export function normalizeTitle(title: string): string {
  const words = title
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ') // punctuation → space
    .split(/\s+/)
    .filter(Boolean); // drop empties from leading/trailing space or runs

  // Short titles: every word carries signal — keep them all.
  if (words.length < MIN_WORDS_FOR_STOPWORD_REMOVAL) return words.join(' ');

  // Long titles: drop stopwords, but never collapse to empty (fall back to the whole title).
  const stripped = words.filter((w) => !STOPWORDS.has(w));
  return (stripped.length > 0 ? stripped : words).join(' ');
}

/**
 * Normalize author name for comparison
 * - Lowercase
 * - Extract last name (handles "Lastname, Firstname" and "Firstname Lastname")
 * - Remove accents
 */
export function normalizeAuthor(name: string): string {
  let normalized = name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, ''); // Remove accents

  // Handle "Lastname, Firstname" format
  if (normalized.includes(',')) {
    normalized = normalized.split(',')[0].trim();
  } else {
    // Handle "Firstname Lastname" - take last word
    const parts = normalized.split(/\s+/);
    normalized = parts[parts.length - 1];
  }

  return normalized.replace(/[^\w]/g, '');
}

/**
 * Calculate similarity between two strings using Levenshtein distance
 * Returns a score between 0 (no match) and 1 (exact match)
 */
export function stringSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;

  const dist = levenshtein(a, b);
  return 1 - dist / maxLen;
}

/**
 * Calculate title similarity score
 */
export function titleSimilarity(title1: string, title2: string): number {
  const norm1 = normalizeTitle(title1);
  const norm2 = normalizeTitle(title2);

  // Exact match after normalization
  if (norm1 === norm2) return 1.0;

  // Check if one is substring of other (for subtitle cases)
  if (norm1.includes(norm2) || norm2.includes(norm1)) {
    const shorter = norm1.length < norm2.length ? norm1 : norm2;
    const longer = norm1.length < norm2.length ? norm2 : norm1;
    // Bonus for substring match proportional to coverage
    return 0.8 + 0.2 * (shorter.length / longer.length);
  }

  return stringSimilarity(norm1, norm2);
}

/**
 * Calculate author list similarity score
 * Compares first authors (most important) and overall overlap
 */
export function authorSimilarity(authors1: string[], authors2: string[]): number {
  if (authors1.length === 0 || authors2.length === 0) {
    // Missing author info - neutral score
    return 0.5;
  }

  const norm1 = authors1.map(normalizeAuthor);
  const norm2 = authors2.map(normalizeAuthor);

  // First author match is most important (60% weight)
  const firstAuthorScore = stringSimilarity(norm1[0] || '', norm2[0] || '');

  // Overall author overlap (40% weight)
  let overlapCount = 0;
  for (const a1 of norm1) {
    for (const a2 of norm2) {
      if (stringSimilarity(a1, a2) > 0.8) {
        overlapCount++;
        break;
      }
    }
  }
  const overlapScore = overlapCount / Math.max(norm1.length, norm2.length);

  return firstAuthorScore * 0.6 + overlapScore * 0.4;
}

/**
 * Calculate year similarity score
 */
export function yearSimilarity(year1?: number, year2?: number): number {
  if (year1 === undefined || year2 === undefined) {
    // Missing year - neutral score
    return 0.5;
  }

  if (year1 === year2) return 1.0;

  const diff = Math.abs(year1 - year2);

  // Allow 1 year difference (publication delays)
  if (diff === 1) return 0.9;
  // 2 years might be preprint vs published
  if (diff === 2) return 0.7;
  // Beyond 2 years is suspicious
  if (diff <= 5) return 0.3;

  return 0;
}

/**
 * Calculate combined match score for two papers
 *
 * Weights:
 * - Title: 50%
 * - Author: 35%
 * - Year: 15%
 */
export function matchScore(
  paper1: { title: string; authors: string[]; year?: number },
  paper2: { title: string; authors: string[]; year?: number },
): { total: number; title: number; author: number; year: number } {
  const title = titleSimilarity(paper1.title, paper2.title);
  const author = authorSimilarity(paper1.authors, paper2.authors);
  const year = yearSimilarity(paper1.year, paper2.year);

  const total = title * 0.5 + author * 0.35 + year * 0.15;

  return { total, title, author, year };
}

/**
 * Find best matching PhilArchive record for a Semantic Scholar paper
 */
export function findBestMatch(
  s2Paper: SemanticScholarPaper,
  philarchiveRecords: PhilArchiveRecord[],
): MatchResult | null {
  if (philarchiveRecords.length === 0) return null;

  let bestMatch: MatchResult | null = null;
  let bestScore = 0;

  for (const paRecord of philarchiveRecords) {
    if (paRecord.deleted || !paRecord.title) continue;

    const scores = matchScore(
      { title: s2Paper.title, authors: s2Paper.authors, year: s2Paper.year },
      { title: paRecord.title, authors: paRecord.authors, year: paRecord.year },
    );

    if (scores.total > bestScore) {
      bestScore = scores.total;

      // Determine match method
      let matchMethod: 'exact_title' | 'fuzzy_title' | 'fuzzy_combined';
      if (scores.title >= 0.99) {
        matchMethod = 'exact_title';
      } else if (scores.title >= 0.8) {
        matchMethod = 'fuzzy_title';
      } else {
        matchMethod = 'fuzzy_combined';
      }

      bestMatch = {
        philarchiveId: paRecord.id,
        score: scores.total,
        matchMethod,
        titleScore: scores.title,
        authorScore: scores.author,
        yearScore: scores.year,
      };
    }
  }

  // Only return if meets minimum threshold
  if (bestMatch && bestMatch.score >= MEDIUM_CONFIDENCE_THRESHOLD) {
    return bestMatch;
  }

  return null;
}

/**
 * Check if a match is high confidence
 */
export function isHighConfidenceMatch(match: MatchResult): boolean {
  return match.score >= HIGH_CONFIDENCE_THRESHOLD;
}

/**
 * Check if a match is medium confidence (needs review)
 */
export function isMediumConfidenceMatch(match: MatchResult): boolean {
  return match.score >= MEDIUM_CONFIDENCE_THRESHOLD && match.score < HIGH_CONFIDENCE_THRESHOLD;
}

/**
 * Search PhilArchive records by normalized title for cross-reference candidates
 */
export function findCrossRefCandidates(
  title: string,
  philarchiveRecords: PhilArchiveRecord[],
  limit: number = 10,
): PhilArchiveRecord[] {
  const normalizedSearch = normalizeTitle(title);
  const candidates: Array<{ record: PhilArchiveRecord; score: number }> = [];

  for (const record of philarchiveRecords) {
    if (record.deleted || !record.title) continue;

    const normalizedRecord = normalizeTitle(record.title);

    // Quick pre-filter: check for any word overlap
    const searchWords = normalizedSearch.split(/\s+/).filter((w) => w.length > 3);
    const recordWords = normalizedRecord.split(/\s+/).filter((w) => w.length > 3);

    let hasOverlap = false;
    for (const sw of searchWords) {
      if (recordWords.some((rw) => rw.includes(sw) || sw.includes(rw))) {
        hasOverlap = true;
        break;
      }
    }

    if (!hasOverlap) continue;

    // Full similarity check for candidates with word overlap
    const score = titleSimilarity(title, record.title);
    if (score > 0.5) {
      candidates.push({ record, score });
    }
  }

  // Sort by score and return top matches
  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, limit).map((c) => c.record);
}
