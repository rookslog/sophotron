/**
 * PhilPapers Taxonomy Adapter
 *
 * Restores the project's original differentiator — browsing the expert-curated
 * PhilPapers category hierarchy — from the recovered `data/categories.json`
 * snapshot (6,134 categories, ~993 volunteer editors). No live API: the raw
 * PhilPapers JSON API is Cloudflare-blocked (see DIAGNOSIS.md), so we serve the
 * cached taxonomy and let callers search a category's papers via OpenAlex/S2.
 *
 * Raw entry shape: [name, id(number), parentIds(comma-separated string), primaryParent(number)].
 * The hierarchy is a DAG (a category may have multiple parents); root is id "1".
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const DATA_DIR =
  process.env.SOPHOTRON_DATA_DIR ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');
const TAXONOMY_FILE = path.join(DATA_DIR, 'categories.json');

export const ROOT_ID = '1';

export interface Category {
  id: string;
  name: string;
  parentIds: string[];
  childCount: number;
}

type RawEntry = [string, number, string, number];

interface TaxonomyIndex {
  raw: RawEntry[];
  byId: Map<string, RawEntry>;
  childrenByParent: Map<string, string[]>;
}

let index: TaxonomyIndex | null = null;

function load(): TaxonomyIndex {
  if (index) return index;
  let raw: RawEntry[] = [];
  try {
    raw = JSON.parse(fs.readFileSync(TAXONOMY_FILE, 'utf-8')) as RawEntry[];
  } catch (error) {
    console.error('Failed to load taxonomy:', error);
    raw = [];
  }

  const byId = new Map<string, RawEntry>();
  const childrenByParent = new Map<string, string[]>();
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 3) continue;
    const id = String(entry[1]);
    byId.set(id, entry);
    const parents = String(entry[2])
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const parent of parents) {
      const list = childrenByParent.get(parent) ?? [];
      list.push(id);
      childrenByParent.set(parent, list);
    }
  }

  index = { raw, byId, childrenByParent };
  return index;
}

/** Test seam: drop the in-memory index so the next call reloads. */
export function resetTaxonomyCache(): void {
  index = null;
}

function toCategory(entry: RawEntry, childrenByParent: Map<string, string[]>): Category {
  const id = String(entry[1]);
  return {
    id,
    name: entry[0],
    parentIds: String(entry[2])
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    childCount: (childrenByParent.get(id) ?? []).length,
  };
}

/** Children of a category (by id). Use ROOT_ID for the top-level areas. */
export function getChildCategories(parentId: string): Category[] {
  const { byId, childrenByParent } = load();
  const childIds = childrenByParent.get(String(parentId)) ?? [];
  return childIds
    .map((id) => byId.get(id))
    .filter((e): e is RawEntry => Boolean(e))
    .map((e) => toCategory(e, childrenByParent));
}

/** The top-level philosophy areas. */
export function getTopLevelCategories(): Category[] {
  return getChildCategories(ROOT_ID);
}

export function getCategoryById(id: string): Category | null {
  const { byId, childrenByParent } = load();
  const entry = byId.get(String(id));
  return entry ? toCategory(entry, childrenByParent) : null;
}

/**
 * Depth of a category below the root (id "1"): top-level areas = 1, their
 * subfields = 2, and so on — the SHORTEST path to root (the hierarchy is a DAG,
 * so a node may have several parents). Root itself = 0; an unknown id = -1. The
 * taxonomy→papers bridge uses this to decide where name-bootstrap seeding is
 * trusted (depth ≤2 = distinct/coarse) vs. flagged low-confidence (deeper).
 */
export function getCategoryDepth(id: string): number {
  const { byId } = load();
  const start = String(id);
  if (start === ROOT_ID) return 0;
  if (!byId.has(start)) return -1;

  const visited = new Set<string>([start]);
  let frontier = [start];
  let depth = 0;
  while (frontier.length > 0 && depth < 1000) {
    depth++;
    const next: string[] = [];
    for (const node of frontier) {
      const entry = byId.get(node);
      const parents = entry
        ? String(entry[2])
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      for (const parent of parents) {
        if (parent === ROOT_ID) return depth;
        if (!visited.has(parent)) {
          visited.add(parent);
          next.push(parent);
        }
      }
    }
    frontier = next;
  }
  return -1; // disconnected from root (shouldn't happen for valid data)
}

/** Case-insensitive substring search over category names. */
export function findCategories(query: string, limit = 20): Category[] {
  const { raw, childrenByParent } = load();
  const q = query.toLowerCase();
  const out: Category[] = [];
  for (const entry of raw) {
    if (String(entry[0]).toLowerCase().includes(q)) {
      out.push(toCategory(entry, childrenByParent));
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function getTaxonomyStats(): { totalCategories: number } {
  return { totalCategories: load().raw.length };
}
