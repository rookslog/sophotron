/**
 * Taxonomy→Papers Bridge — Phase B (coarse atlas).
 *
 * sophotron as a "discourse cartographer" (D-016): each PhilPapers category is
 * modeled as an inferred SPECTER2 centroid (a "semantic region") so papers can
 * be navigated relative to a category coordinate. Design:
 * `.planning/docs/design/taxonomy-papers-bridge.md`.
 *
 * HONESTY (spec §3): nothing here is authoritative. Centroids are name-bootstrap
 * inferred — reliable for distinct/coarse categories (depth ≤2, Spike 3) but a
 * deep leaf can be chance-level when the category NAME doesn't match its member
 * distribution (collective-epistemology, AUC 0.498). Phase B therefore SERVES
 * deep categories but flags them low-confidence (maintainer decision 2026-06-26);
 * the validated per-category quality signal arrives with browser-fetched
 * canonical anchors in Phase C (regionQuality = cos(nameSeed, anchor)). We keep
 * `nameSeedVector` separate from `anchorVector` so that upgrade never destroys
 * the name seed.
 *
 * CORPUS is pluggable (decision 3): S2 name-search ships; an OAI/hybrid path is
 * a seam to explore later — it needs the Spike-4 spam filter on the OAI side, so
 * it is intentionally not wired into Phase B.
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { getCategoryById, getCategoryDepth } from '../adapters/taxonomy.js';
import {
  searchSemanticScholar,
  getPaperEmbeddings,
  type SemanticScholarPaper,
} from '../adapters/semantic-scholar.js';
import { meanCentroid, cosine, rankByProximity, type Vector } from '../utils/vector.js';

/** Where a category centroid's seed corpus comes from. Only 's2' is implemented in Phase B. */
export type CorpusSource = 's2' | 'oai' | 'hybrid';

/** Confidence tier for an inferred region (relative — never an absolute cosine). */
export type ConfidenceTier = 'distinct' | 'low';

export interface CategoryCentroid {
  categoryId: string;
  categoryName: string;
  depth: number;
  corpus: CorpusSource;
  seedType: 'name' | 'anchor';
  /** Name-bootstrap centroid; preserved across the Phase-C anchor upgrade. */
  nameSeedVector: Vector;
  /** Canonical-anchor centroid (Phase C); null until anchors are fetched. */
  anchorVector: Vector | null;
  /** How many seed papers resolved to an embedding, of how many requested. */
  coverage: { embedded: number; requested: number };
  /** Mean seed→centroid cosine — a Phase-B name-only cohesion proxy (a relative hint, not a threshold). */
  cohesion: number | null;
  confidence: ConfidenceTier;
  /** Human-readable honesty note for clients. */
  caveat: string;
  builtAt: string;
}

const DEFAULT_SEED_LIMIT = 40;

/** The active centroid to rank against: anchors (Phase C) take precedence over the name seed. */
export function activeVector(c: CategoryCentroid): Vector {
  return c.anchorVector ?? c.nameSeedVector;
}

function cacheFile(): string {
  const dir =
    process.env.SOPHOTRON_DATA_DIR ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');
  return path.join(dir, 'category-centroids.json');
}

let cache: Map<string, CategoryCentroid> | null = null;

function loadCache(): Map<string, CategoryCentroid> {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile(), 'utf-8')) as Record<
      string,
      CategoryCentroid
    >;
    cache = new Map(Object.entries(raw));
  } catch {
    cache = new Map();
  }
  return cache;
}

function saveCache(): void {
  const c = loadCache();
  try {
    // Atomic write (temp + rename) to avoid corrupting the cache on interruption.
    const tmp = `${cacheFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(c)));
    fs.renameSync(tmp, cacheFile());
  } catch (error) {
    console.error('Failed to write category-centroids cache:', error);
  }
}

/** Test seam: drop the in-memory cache so the next call reloads from disk. */
export function resetCentroidCache(): void {
  cache = null;
}

/**
 * Out-param the build path fills so a caller can tell a TRANSIENT upstream
 * failure (retryable — set `unavailable`) apart from a permanent null (unknown
 * category / genuine coverage hole). PR #20 review: a 429 must not masquerade as
 * an empty region or an unknown category.
 */
export interface BuildDiagnostics {
  unavailable?: string;
}

/**
 * Seed paper ids for a category name (+ the search error, if any, so a failed
 * seed search is distinguishable from a category with no hits). Only S2 is
 * implemented; oai/hybrid are exploration seams.
 */
async function seedPaperIds(
  corpus: CorpusSource,
  categoryName: string,
  limit: number,
): Promise<{ ids: string[]; error?: string }> {
  if (corpus !== 's2') {
    throw new Error(
      `corpus "${corpus}" is a planned exploration seam (needs the Spike-4 spam filter on the OAI side); Phase B ships S2 only`,
    );
  }
  const result = await searchSemanticScholar({
    query: categoryName,
    fieldsOfStudy: 'Philosophy', // never poison the centroid with non-philosophy hits
    limit,
  });
  return { ids: result.papers.map((p) => p.id).filter(Boolean), error: result.error };
}

/**
 * A centroid needs enough embedded seed papers to be a REGION, not a point. Below
 * this floor cohesion is degenerate (a single seed scores 1.0 against itself — the
 * lone computed quality signal becomes anti-informative exactly where the region
 * is weakest) and the inferred region rests on too few exemplars to trust as
 * `distinct`. Well below the ~26–33 a healthy category embeds out of
 * DEFAULT_SEED_LIMIT=40, so it only catches thin / poisoned name-searches.
 * (PR #20 honesty sweep.)
 */
const MIN_SEEDS_FOR_DISTINCT = 3;

/**
 * Uninformative / non-topical category names. A name-bootstrap over a grab-bag or
 * a structural-container label can't yield a coherent region, so these are never
 * `distinct` regardless of depth (PR #20 codex + honesty sweep). Covers the
 * PhilPapers residual "*, Misc"/"Miscellaneous" buckets (1072 of 6134 categories)
 * plus the structural/format containers. Deliberately NOT extended to era names
 * (e.g. "19th Century Philosophy") — a Philosophy-filtered search there can return
 * coherent history-of-philosophy scholarship, so downgrading them is underdetermined.
 */
function isUninformativeBucket(name: string): boolean {
  const n = name.trim();
  return (
    /(^|,\s*)misc(ellaneous)?$/i.test(n) ||
    /^(general works|introductions and anthologies|other academic areas|professional areas)$/i.test(
      n,
    )
  );
}

/**
 * The honesty gate. A region is `distinct` only when ALL of: a coherent topical
 * name (not a misc/structural bucket), a coarse depth (1–2, where name-bootstrap
 * is reliable per Spike 3), AND enough embedded seeds to be a region. Anything
 * else is `low`. `embeddedSeeds` is omitted only when the build failed and we
 * report the structural confidence alongside an `unavailable` flag.
 */
function confidenceFor(
  depth: number,
  name: string,
  embeddedSeeds?: number,
): { tier: ConfidenceTier; caveat: string } {
  // An uninformative / structural name has no coherent region to bootstrap from,
  // so it is `low` regardless of depth — the depth gate alone wrongly calls e.g.
  // depth-1 "Philosophy, Misc" or "Other Academic Areas" distinct (PR #20).
  if (isUninformativeBucket(name)) {
    return {
      tier: 'low',
      caveat:
        'Inferred region for a MISCELLANEOUS / structural catch-all category — a residual "*, Misc" or container bucket is not a coherent area, so name-bootstrap produces a low-quality region regardless of depth. Treat as a weak suggestion, not a distinct region.',
    };
  }
  // Fine-grained leaves (and the degenerate depth-0) are low regardless of seeds —
  // depth is the primary reliability signal there.
  if (depth <= 0 || depth > 2) {
    return {
      tier: 'low',
      caveat:
        'Inferred region for a fine-grained category; name-bootstrap is UNVALIDATED here and can be unreliable when the category name does not match its members. Canonical anchors (Phase C) are not yet fetched — treat as a weak suggestion.',
    };
  }
  // Coarse (depth 1–2) categories name-bootstrap reliably (Spike 3) — but only if
  // the region rests on enough embedded seeds. A thin centroid (1–2 seeds) is a
  // point, not a coordinate, and must not be tiered `distinct` (PR #20 honesty sweep).
  if (embeddedSeeds != null && embeddedSeeds < MIN_SEEDS_FOR_DISTINCT) {
    return {
      tier: 'low',
      caveat: `Inferred region built from only ${embeddedSeeds} embedded seed paper(s) — too few to be a reliable region (a handful of papers is a point, not a coordinate); name-bootstrap here is a weak suggestion, not a distinct region.`,
    };
  }
  return {
    tier: 'distinct',
    caveat:
      'Inferred semantic region (name-bootstrap over Semantic Scholar) for a distinct/coarse category — more trustworthy than a fine-grained leaf, but an UNVALIDATED per-category inference (not individually checked, and not an authoritative PhilPapers classification).',
  };
}

/**
 * Build a category's centroid from scratch (name-bootstrap over the chosen
 * corpus). Returns null for an unknown category, a seed-search failure, or a
 * total embedding miss — never a fabricated region. When the null is caused by a
 * TRANSIENT upstream failure (seed search or embedding batch failed), it sets
 * `diag.unavailable` so the caller can report "retryable" rather than mistaking
 * it for an unknown category or a real coverage hole.
 */
export async function buildCentroid(
  categoryId: string,
  opts: { corpus?: CorpusSource; seedLimit?: number } = {},
  diag?: BuildDiagnostics,
): Promise<CategoryCentroid | null> {
  const corpus = opts.corpus ?? 's2';
  const seedLimit = opts.seedLimit ?? DEFAULT_SEED_LIMIT;

  const category = getCategoryById(categoryId);
  if (!category) return null; // unknown category — a permanent null, not transient
  const depth = getCategoryDepth(categoryId);

  const seed = await seedPaperIds(corpus, category.name, seedLimit);
  if (seed.ids.length === 0) {
    // No seeds: a transient search failure (set unavailable) vs. a name that
    // genuinely matched nothing (permanent null).
    if (seed.error && diag) diag.unavailable = seed.error;
    return null;
  }
  const ids = seed.ids;

  const embeddings = await getPaperEmbeddings(ids);
  const vectors = ids
    .map((id) => embeddings.get(id))
    .filter((v): v is Vector => Array.isArray(v) && v.length > 0);

  const centroid = meanCentroid(vectors);
  if (!centroid) {
    // No vector built. Distinguish a failed embedding fetch (every id absent →
    // transient) from a genuine coverage hole (ids present but null).
    if (diag && ids.every((id) => !embeddings.has(id))) {
      diag.unavailable = 'Semantic Scholar embeddings were unavailable (batch fetch failed).';
    }
    return null;
  }

  const cohesion =
    vectors.length > 0
      ? vectors.reduce((sum, v) => sum + cosine(v, centroid), 0) / vectors.length
      : null;

  const { tier, caveat } = confidenceFor(depth, category.name, vectors.length);

  return {
    categoryId: String(categoryId),
    categoryName: category.name,
    depth,
    corpus,
    seedType: 'name',
    nameSeedVector: centroid,
    anchorVector: null,
    coverage: { embedded: vectors.length, requested: ids.length },
    cohesion,
    confidence: tier,
    caveat,
    builtAt: new Date().toISOString(),
  };
}

/**
 * Get a category's centroid, building and caching it on first touch (lazy — we
 * never pre-build all 6,134). Returns null if the category is unknown or has no
 * embeddable seeds. Pass `rebuild: true` to force a fresh build, and a `diag`
 * out-param to learn whether a null was caused by a transient upstream failure
 * (only populated on a cache-miss build).
 */
export async function getCategoryCentroid(
  categoryId: string,
  opts: { corpus?: CorpusSource; seedLimit?: number; rebuild?: boolean } = {},
  diag?: BuildDiagnostics,
): Promise<CategoryCentroid | null> {
  const c = loadCache();
  const key = String(categoryId);
  if (!opts.rebuild) {
    const hit = c.get(key);
    if (hit) return hit;
  }
  const built = await buildCentroid(categoryId, opts, diag);
  if (built) {
    c.set(key, built);
    saveCache();
  }
  return built;
}

// ===========================================================================
// Navigation (Phase B2): use a category centroid as a *semantic lens*.
// Nothing here is an authoritative classification — it is a relative, inferred
// ordering of papers around a category coordinate. Confidence rides along from
// the centroid (distinct/coarse vs. low/fine), and the per-paper proximity is
// always RELATIVE (rank/percentile within the set), never an absolute cosine
// (spec §3: SPECTER2 is anisotropic). Unplaceable papers are surfaced, never
// silently dropped.
// ===========================================================================

/**
 * Relative placement of a paper against a category's inferred centroid. The tier
 * names are deliberately membership-NEUTRAL (a within-set proximity ordering, not
 * a "member of [C]" claim — the category-level `confidence` guards the region):
 *   - `nearer`      — upper half of the placeable set by proximity rank
 *   - `farther`     — lower half of the placeable set
 *   - `unplaceable` — no SPECTER2 embedding (the coverage hole); proximity null
 */
export type PlacementTier = 'nearer' | 'farther' | 'unplaceable';

/** A paper placed relative to a category's inferred centroid. */
export interface PlacedPaper<T> {
  paper: T;
  /** 1-based proximity rank among placeable papers; null when unplaceable. */
  rank: number | null;
  /** Relative position in [0,1] (1 = closest); null when unplaceable. */
  percentile: number | null;
  tier: PlacementTier;
}

/** A result set re-ordered as an inferred semantic lens over a category. */
export interface CategoryLensResult<T> {
  category: { id: string; name: string; depth: number };
  confidence: ConfidenceTier;
  caveat: string;
  /** `embedded` of `considered` input papers carried a usable SPECTER2 embedding. */
  coverage: { embedded: number; considered: number };
  placed: PlacedPaper<T>[];
}

/**
 * Re-order an existing result set as a semantic lens over a category's inferred
 * region: embed each paper, rank by proximity to the category centroid, and
 * place each into a membership-neutral `nearer`/`farther`/`unplaceable` frame.
 * Never drops a paper (unplaceable papers are surfaced last). Returns null only
 * when the category is unknown or its centroid cannot be built (coverage hole) —
 * the caller should then fall back to the unranked results. Pass a `diag`
 * out-param to learn whether a null was a *transient* upstream failure (a cold
 * centroid whose S2 seed search/embeddings were rate-limited sets
 * `diag.unavailable`) rather than a permanent unknown-id/coverage-hole miss, so
 * the caller can say "retryable" instead of "no such region" (PR #20 codex).
 */
export async function categoryLens<T>(
  categoryId: string,
  papers: T[],
  getId: (paper: T) => string,
  opts: { corpus?: CorpusSource } = {},
  diag?: BuildDiagnostics,
): Promise<CategoryLensResult<T> | null> {
  const centroid = await getCategoryCentroid(categoryId, opts, diag);
  if (!centroid) return null;

  const ids = papers.map(getId).filter(Boolean);
  const embeddings =
    ids.length > 0 ? await getPaperEmbeddings(ids) : new Map<string, Vector | null>();

  // If the WHOLE result-set embedding batch failed transiently, every id is
  // ABSENT from the map (not present-with-null). Don't dress that outage as a
  // successful lens where every paper is "unplaceable" (a coverage hole) — skip
  // the lens and report it as retryable, symmetric with categoryRegionPapers'
  // candidate-embedding check (PR #20 codex finding 4). present-with-null (a
  // genuine no-embedding coverage hole) still flows through and is surfaced as
  // unplaceable by the caller.
  if (ids.length > 0 && ids.every((id) => !embeddings.has(id))) {
    if (diag)
      diag.unavailable = 'Semantic Scholar embeddings were unavailable (batch fetch failed).';
    return null;
  }

  const ranked = rankByProximity(activeVector(centroid), papers, (p) => {
    const id = getId(p);
    return id ? (embeddings.get(id) ?? null) : null;
  });

  const placeableCount = ranked.filter((r) => r.rank !== null).length;
  const half = Math.ceil(placeableCount / 2); // upper half (by proximity rank) is "nearer"

  const placed: PlacedPaper<T>[] = ranked.map((r) => ({
    paper: r.item,
    rank: r.rank,
    percentile: r.percentile,
    tier: r.rank === null ? 'unplaceable' : r.rank <= half ? 'nearer' : 'farther',
  }));

  return {
    category: { id: centroid.categoryId, name: centroid.categoryName, depth: centroid.depth },
    confidence: centroid.confidence,
    caveat: centroid.caveat,
    coverage: { embedded: placeableCount, considered: papers.length },
    placed,
  };
}

/** An influence-ranked paper near a category's inferred region. */
export interface RegionPaper {
  id: string;
  title: string;
  authors: string[];
  year?: number;
  citationCount?: number;
  influentialCitationCount?: number;
  /** Proximity to the inferred centroid — relative (rank/percentile), not a threshold. */
  rank: number | null;
  percentile: number | null;
}

/** Papers near a category's inferred region, ranked by influence. */
export interface CategoryRegionResult {
  category: { id: string; name: string; depth: number };
  confidence: ConfidenceTier;
  caveat: string;
  /** `embedded` of `considered` name-matched candidates were placeable (embedded). */
  coverage: { embedded: number; considered: number };
  papers: RegionPaper[];
  /**
   * Set when a TRANSIENT Semantic Scholar failure (seed search, candidate search,
   * or embedding batch — commonly a keyless 429) left us with nothing — so an
   * empty `papers` is honestly reported as "upstream unavailable, retryable", NOT
   * a confident "this region is empty / unembeddable". Absent on success.
   */
  unavailable?: string;
}

/**
 * List influential papers near a category's inferred region. Builds (or reuses)
 * the centroid, name-searches a candidate pool restricted to Philosophy, keeps
 * the candidates that carry an embedding (so "near the region" is verifiable),
 * and returns them ranked by `influentialCitationCount` with their relative
 * proximity attached. Candidates with no embedding are NOT presented as region
 * members (we cannot confirm nearness) but ARE surfaced in `coverage`.
 *
 * Returns null only for a PERMANENT miss (unknown category, or a genuine coverage
 * hole). Any TRANSIENT upstream failure — at the centroid build (seed search /
 * embedding batch), the candidate search, or the candidate embedding batch — is
 * reported with `unavailable` set rather than faked as an empty region (PR #20
 * review, codex findings 1+2).
 */
export async function categoryRegionPapers(
  categoryId: string,
  opts: { limit?: number; corpus?: CorpusSource } = {},
): Promise<CategoryRegionResult | null> {
  const limit = opts.limit ?? 20;
  const diag: BuildDiagnostics = {};
  const centroid = await getCategoryCentroid(categoryId, { corpus: opts.corpus }, diag);
  if (!centroid) {
    // Centroid build failed. For a KNOWN category whose build hit a transient
    // upstream failure, report unavailable (retryable) instead of letting the
    // null read as unknown/coverage-hole (codex finding 2).
    const category = getCategoryById(categoryId);
    if (diag.unavailable && category) {
      const depth = getCategoryDepth(categoryId);
      const { tier, caveat } = confidenceFor(depth, category.name);
      return {
        category: { id: String(categoryId), name: category.name, depth },
        confidence: tier,
        caveat,
        coverage: { embedded: 0, considered: 0 },
        papers: [],
        unavailable: diag.unavailable,
      };
    }
    return null; // unknown category or genuine coverage hole — permanent
  }

  // A pool at least as large as the request (and the seed default) so the
  // influence ranking has room after the coverage hole is removed.
  const pool = Math.min(Math.max(limit, DEFAULT_SEED_LIMIT), 100);
  const search = await searchSemanticScholar({
    query: centroid.categoryName,
    fieldsOfStudy: 'Philosophy',
    limit: pool,
  });
  const candidates = search.papers.filter((p) => p.id);

  const base = {
    category: { id: centroid.categoryId, name: centroid.categoryName, depth: centroid.depth },
    confidence: centroid.confidence,
    caveat: centroid.caveat,
  };

  // A transient candidate-search failure (keyless S2 commonly 429s) must NOT be
  // dressed up as a confident empty region — name the cause instead (review B2,
  // honesty: an inference must not wear the clothes of an observation).
  if (candidates.length === 0 && search.error) {
    return {
      ...base,
      coverage: { embedded: 0, considered: 0 },
      papers: [],
      unavailable: search.error,
    };
  }

  const embeddings =
    candidates.length > 0
      ? await getPaperEmbeddings(candidates.map((p) => p.id))
      : new Map<string, Vector | null>();

  // Candidate search succeeded but the embedding batch failed ENTIRELY (every id
  // absent from the map = fetch failure, distinct from a present-null coverage
  // hole) → report unavailable, not a deceptive "empty/unembeddable region"
  // (codex finding 1).
  if (candidates.length > 0 && candidates.every((p) => !embeddings.has(p.id))) {
    return {
      ...base,
      coverage: { embedded: 0, considered: candidates.length },
      papers: [],
      unavailable: 'Semantic Scholar embeddings were unavailable (batch fetch failed).',
    };
  }

  const ranked = rankByProximity(
    activeVector(centroid),
    candidates,
    (p: SemanticScholarPaper) => embeddings.get(p.id) ?? null,
  );

  const placeable = ranked.filter((r): r is typeof r & { rank: number } => r.rank !== null);
  const papers: RegionPaper[] = placeable
    .map((r) => ({
      id: r.item.id,
      title: r.item.title,
      authors: r.item.authors,
      year: r.item.year,
      citationCount: r.item.citationCount,
      influentialCitationCount: r.item.influentialCitationCount,
      rank: r.rank,
      percentile: r.percentile,
    }))
    .sort((a, b) => (b.influentialCitationCount ?? 0) - (a.influentialCitationCount ?? 0))
    .slice(0, limit);

  return {
    ...base,
    coverage: { embedded: placeable.length, considered: candidates.length },
    papers,
  };
}
