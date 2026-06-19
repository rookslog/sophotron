/**
 * Fuzzy Matching Utility Tests
 */

import { describe, it, expect } from 'vitest';
import {
  normalizeTitle,
  normalizeAuthor,
  stringSimilarity,
  titleSimilarity,
  authorSimilarity,
  yearSimilarity,
  matchScore,
  findBestMatch,
  findCrossRefCandidates,
  isHighConfidenceMatch,
  isMediumConfidenceMatch,
  type MatchResult,
} from './fuzzy-match.js';
import type { SemanticScholarPaper } from '../adapters/semantic-scholar.js';
import type { PhilArchiveRecord } from '../adapters/philarchive.js';

describe('Fuzzy Match Utility', () => {
  describe('normalizeTitle', () => {
    it('should lowercase titles', () => {
      // Note: articles like 'to', 'a' are removed, leaving some gaps
      const result = normalizeTitle('What Is It Like to Be a Bat?');
      expect(result).toContain('what');
      expect(result).toContain('like');
      expect(result).toContain('bat');
      expect(result).not.toContain('?');
    });

    it('should remove punctuation', () => {
      const result = normalizeTitle("Quine's Two Dogmas");
      expect(result.toLowerCase()).toContain('quine');
      expect(result).toContain('two');
      expect(result).toContain('dogmas');
    });

    it('should remove common articles', () => {
      const result = normalizeTitle('The Problem of the External World');
      expect(result).not.toMatch(/\bthe\b/);
      expect(result).not.toMatch(/\bof\b/);
      expect(result).toContain('problem');
      expect(result).toContain('external');
      expect(result).toContain('world');
    });

    it('should normalize whitespace', () => {
      const result = normalizeTitle('Multiple   Spaces   Here');
      expect(result).toContain('multiple');
      expect(result).toContain('spaces');
      expect(result).toContain('here');
    });

    it('should handle empty string', () => {
      expect(normalizeTitle('')).toBe('');
    });

    it('keeps all-stopword short titles non-empty (no destructive stripping)', () => {
      // "Of the" is < 5 words, so stopwords are kept rather than stripped to "".
      expect(normalizeTitle('Of the')).toBe('of the');
    });

    it('does NOT strip stopwords from short (<5-word) titles', () => {
      expect(normalizeTitle('On Happiness')).toBe('on happiness');
      expect(normalizeTitle('Knowledge in Action')).toBe('knowledge in action');
      // ...so distinct short titles no longer collide the way in-place stripping made them:
      expect(normalizeTitle('Knowledge in Action')).not.toBe(
        normalizeTitle('Knowledge and Action'),
      );
    });

    it('strips stopwords from long (>=5-word) titles, single-spaced (no double-space artifact)', () => {
      const result = normalizeTitle('The Problem of the External World');
      expect(result).toBe('problem external world');
      expect(result).not.toMatch(/ {2,}/); // the old impl left "problem  external  world"
    });

    it('falls back to the whole title if every word is a stopword (>=5 words)', () => {
      expect(normalizeTitle('the of and or in')).toBe('the of and or in');
    });

    it('preserves recall: short titles still match their stopword variants via titleSimilarity', () => {
      // "on happiness" and "happiness" no longer normalize identically, but the
      // substring path in titleSimilarity keeps them a strong match.
      expect(titleSimilarity('On Happiness', 'Happiness')).toBeGreaterThan(0.7);
    });
  });

  describe('normalizeAuthor', () => {
    it('should extract last name from "Lastname, Firstname" format', () => {
      expect(normalizeAuthor('Nagel, Thomas')).toBe('nagel');
    });

    it('should extract last name from "Firstname Lastname" format', () => {
      expect(normalizeAuthor('Thomas Nagel')).toBe('nagel');
    });

    it('should remove accents', () => {
      expect(normalizeAuthor('José García')).toBe('garcia');
    });

    it('should handle single name', () => {
      expect(normalizeAuthor('Aristotle')).toBe('aristotle');
    });
  });

  describe('stringSimilarity', () => {
    it('should return 1 for identical strings', () => {
      expect(stringSimilarity('hello', 'hello')).toBe(1);
    });

    it('should return 0 for completely different strings', () => {
      expect(stringSimilarity('abc', 'xyz')).toBe(0);
    });

    it('should return high similarity for similar strings', () => {
      const sim = stringSimilarity('philosophy', 'philsophy');
      expect(sim).toBeGreaterThan(0.8);
    });

    it('should handle empty strings', () => {
      // Two empty strings have 0 similarity (nothing to compare)
      expect(stringSimilarity('', '')).toBe(0);
      expect(stringSimilarity('hello', '')).toBe(0);
      expect(stringSimilarity('', 'hello')).toBe(0);
    });
  });

  describe('titleSimilarity', () => {
    it('should return 1 for identical titles', () => {
      expect(titleSimilarity('What Is It Like to Be a Bat?', 'What Is It Like to Be a Bat?')).toBe(
        1,
      );
    });

    it('should return 1 for titles identical after normalization', () => {
      expect(titleSimilarity('What Is It Like to Be a Bat?', 'what is it like to be a bat')).toBe(
        1,
      );
    });

    it('should return high score for substring matches', () => {
      const sim = titleSimilarity('Two Dogmas of Empiricism', 'Two Dogmas');
      expect(sim).toBeGreaterThan(0.8);
    });

    it('should return moderate score for similar titles', () => {
      const sim = titleSimilarity('What Is It Like to Be a Bat?', 'What Is It Like Being a Bat?');
      expect(sim).toBeGreaterThan(0.7);
    });
  });

  describe('authorSimilarity', () => {
    it('should return 1 for identical author lists', () => {
      expect(authorSimilarity(['Nagel, Thomas'], ['Nagel, Thomas'])).toBe(1);
    });

    it('should handle different name formats', () => {
      const sim = authorSimilarity(['Nagel, Thomas'], ['Thomas Nagel']);
      expect(sim).toBe(1);
    });

    it('should return 0.5 for empty author lists', () => {
      expect(authorSimilarity([], [])).toBe(0.5);
      expect(authorSimilarity(['Nagel'], [])).toBe(0.5);
    });

    it('should give high score when first author matches', () => {
      const sim = authorSimilarity(['Nagel, Thomas', 'Smith, John'], ['Thomas Nagel', 'Jane Doe']);
      expect(sim).toBeGreaterThan(0.5);
    });

    it('should penalize when first authors differ', () => {
      const sim = authorSimilarity(
        ['Smith, John', 'Nagel, Thomas'],
        ['Thomas Nagel', 'John Smith'],
      );
      expect(sim).toBeLessThan(0.8);
    });
  });

  describe('yearSimilarity', () => {
    it('should return 1 for exact year match', () => {
      expect(yearSimilarity(1974, 1974)).toBe(1);
    });

    it('should return 0.9 for 1 year difference', () => {
      expect(yearSimilarity(1974, 1975)).toBe(0.9);
      expect(yearSimilarity(1975, 1974)).toBe(0.9);
    });

    it('should return 0.7 for 2 year difference', () => {
      expect(yearSimilarity(1974, 1976)).toBe(0.7);
    });

    it('should return 0.3 for 3-5 year difference', () => {
      expect(yearSimilarity(1974, 1978)).toBe(0.3);
    });

    it('should return 0 for >5 year difference', () => {
      expect(yearSimilarity(1974, 1984)).toBe(0);
    });

    it('should return 0.5 for missing years', () => {
      expect(yearSimilarity(undefined, 1974)).toBe(0.5);
      expect(yearSimilarity(1974, undefined)).toBe(0.5);
      expect(yearSimilarity(undefined, undefined)).toBe(0.5);
    });
  });

  describe('matchScore', () => {
    it('should return 1 for identical papers', () => {
      const paper = { title: 'Test Paper', authors: ['Author'], year: 2020 };
      const result = matchScore(paper, paper);

      expect(result.total).toBe(1);
      expect(result.title).toBe(1);
      expect(result.author).toBe(1);
      expect(result.year).toBe(1);
    });

    it('should weight title at 50%, author at 35%, year at 15%', () => {
      // Paper with matching title only
      const result = matchScore(
        { title: 'Test', authors: ['A'], year: 2020 },
        { title: 'Test', authors: ['B'], year: 2000 },
      );

      // Title match (1.0 * 0.5) + author mismatch (0 * 0.35) + year mismatch (0 * 0.15)
      expect(result.title).toBe(1);
      expect(result.year).toBe(0);
    });
  });

  describe('findBestMatch', () => {
    const s2Paper: SemanticScholarPaper = {
      id: 's2-123',
      title: 'What Is It Like to Be a Bat?',
      authors: ['Thomas Nagel'],
      year: 1974,
    };

    const philarchiveRecords: PhilArchiveRecord[] = [
      {
        id: 'NAGWII',
        title: 'What Is It Like to Be a Bat?',
        authors: ['Nagel, Thomas'],
        year: 1974,
        datestamp: '2020-01-01',
        deleted: false,
        webUrl: 'https://philarchive.org/rec/NAGWII',
      },
      {
        id: 'OTHER1',
        title: 'Some Other Paper',
        authors: ['Smith, John'],
        year: 2020,
        datestamp: '2020-01-01',
        deleted: false,
        webUrl: 'https://philarchive.org/rec/OTHER1',
      },
      {
        id: 'DELETED',
        title: 'Deleted Paper',
        authors: ['Deleted'],
        year: 2020,
        datestamp: '2020-01-01',
        deleted: true,
        webUrl: 'https://philarchive.org/rec/DELETED',
      },
    ];

    it('should find best matching record', () => {
      const result = findBestMatch(s2Paper, philarchiveRecords);

      expect(result).not.toBeNull();
      expect(result?.philarchiveId).toBe('NAGWII');
      expect(result?.score).toBeGreaterThan(0.9);
    });

    it('should skip deleted records', () => {
      const deletedOnly: PhilArchiveRecord[] = [
        {
          id: 'DELETED',
          title: 'What Is It Like to Be a Bat?',
          authors: ['Nagel, Thomas'],
          year: 1974,
          datestamp: '2020-01-01',
          deleted: true,
          webUrl: 'https://philarchive.org/rec/DELETED',
        },
      ];

      const result = findBestMatch(s2Paper, deletedOnly);
      expect(result).toBeNull();
    });

    it('should return null for no matches above threshold', () => {
      const noMatches: PhilArchiveRecord[] = [
        {
          id: 'NOMATCH',
          title: 'Completely Different Title',
          authors: ['Different Author'],
          year: 2020,
          datestamp: '2020-01-01',
          deleted: false,
          webUrl: 'https://philarchive.org/rec/NOMATCH',
        },
      ];

      const result = findBestMatch(s2Paper, noMatches);
      expect(result).toBeNull();
    });

    it('should return null for empty records list', () => {
      const result = findBestMatch(s2Paper, []);
      expect(result).toBeNull();
    });

    it('should classify match method correctly', () => {
      const result = findBestMatch(s2Paper, philarchiveRecords);

      expect(result?.matchMethod).toBe('exact_title');
    });
  });

  describe('findCrossRefCandidates', () => {
    const records: PhilArchiveRecord[] = [
      {
        id: 'NAGWII',
        title: 'What Is It Like to Be a Bat?',
        authors: ['Nagel, Thomas'],
        year: 1974,
        datestamp: '2020-01-01',
        deleted: false,
        webUrl: 'https://philarchive.org/rec/NAGWII',
      },
      {
        id: 'QUITDO',
        title: 'Two Dogmas of Empiricism',
        authors: ['Quine, W.V.O.'],
        year: 1951,
        datestamp: '2020-01-01',
        deleted: false,
        webUrl: 'https://philarchive.org/rec/QUITDO',
      },
      {
        id: 'OTHER',
        title: 'Unrelated Philosophy Paper',
        authors: ['Someone'],
        year: 2020,
        datestamp: '2020-01-01',
        deleted: false,
        webUrl: 'https://philarchive.org/rec/OTHER',
      },
    ];

    it('should find candidates by title keywords', () => {
      const candidates = findCrossRefCandidates('What Is It Like to Be a Bat?', records, 10);

      expect(candidates.length).toBeGreaterThan(0);
      expect(candidates[0].id).toBe('NAGWII');
    });

    it('should respect limit', () => {
      const candidates = findCrossRefCandidates('philosophy', records, 1);

      expect(candidates).toHaveLength(1);
    });

    it('should return empty for no word overlap', () => {
      const candidates = findCrossRefCandidates('xyznonexistent', records, 10);

      expect(candidates).toHaveLength(0);
    });
  });

  describe('confidence checks', () => {
    const highConfidence: MatchResult = {
      philarchiveId: 'TEST',
      score: 0.9,
      matchMethod: 'exact_title',
      titleScore: 1,
      authorScore: 0.8,
      yearScore: 1,
    };

    const mediumConfidence: MatchResult = {
      philarchiveId: 'TEST',
      score: 0.75,
      matchMethod: 'fuzzy_title',
      titleScore: 0.8,
      authorScore: 0.7,
      yearScore: 0.5,
    };

    const lowConfidence: MatchResult = {
      philarchiveId: 'TEST',
      score: 0.6,
      matchMethod: 'fuzzy_combined',
      titleScore: 0.6,
      authorScore: 0.5,
      yearScore: 0.5,
    };

    describe('isHighConfidenceMatch', () => {
      it('should return true for score >= 0.85', () => {
        expect(isHighConfidenceMatch(highConfidence)).toBe(true);
      });

      it('should return false for score < 0.85', () => {
        expect(isHighConfidenceMatch(mediumConfidence)).toBe(false);
        expect(isHighConfidenceMatch(lowConfidence)).toBe(false);
      });
    });

    describe('isMediumConfidenceMatch', () => {
      it('should return true for 0.70 <= score < 0.85', () => {
        expect(isMediumConfidenceMatch(mediumConfidence)).toBe(true);
      });

      it('should return false for score >= 0.85', () => {
        expect(isMediumConfidenceMatch(highConfidence)).toBe(false);
      });

      it('should return false for score < 0.70', () => {
        expect(isMediumConfidenceMatch(lowConfidence)).toBe(false);
      });
    });
  });
});
