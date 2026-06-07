/**
 * Personal library store — the arxiv-sanity "library" primitive.
 *
 * A small, user-writable JSON file of saved papers with tags and notes. Unlike
 * the read-only PhilArchive harvest cache, this is *mutable user state*, so it
 * lives in a per-user location that stays writable after a global/MCPB install
 * (NOT the package-relative data dir). Override with PHILPAPERS_LIBRARY_PATH.
 *
 * Storage is intentionally JSON: single-user and modest size — even thousands of
 * saved papers is a tiny file — so a database would add a dependency for no gain
 * (see DECISIONS D-008). This module is pure storage: no network calls, so the
 * MCP handlers own metadata resolution and feed plain entries in here.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface LibraryEntry {
  /** The id the user added (S2 id, DOI, arXiv id, or PhilArchive code). */
  id: string;
  /** Resolved Semantic Scholar paperId, when known — seeds recommendations. */
  s2Id?: string;
  doi?: string;
  title?: string;
  authors?: string[];
  year?: number;
  url?: string;
  tags: string[];
  note?: string;
  /** ISO timestamp when the paper was added. */
  addedAt: string;
}

export interface Library {
  version: 1;
  updatedAt: string;
  entries: LibraryEntry[];
}

/** Resolve the library file path (override via PHILPAPERS_LIBRARY_PATH). */
export function resolveLibraryPath(): string {
  return (
    process.env.PHILPAPERS_LIBRARY_PATH ||
    path.join(os.homedir(), '.philosophy-papers-mcp', 'library.json')
  );
}

function emptyLibrary(): Library {
  return { version: 1, updatedAt: '', entries: [] };
}

/** Load the library from disk (returns an empty library if none exists). */
export function loadLibrary(): Library {
  const file = resolveLibraryPath();
  if (!fs.existsSync(file)) return emptyLibrary();
  try {
    const data = fs.readFileSync(file, 'utf-8');
    const parsed = JSON.parse(data) as Partial<Library>;
    return {
      version: 1,
      updatedAt: parsed.updatedAt || '',
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    };
  } catch (error) {
    // The file EXISTS but is unreadable/corrupt (truncated, invalid JSON, …).
    // Do NOT silently return an empty library — the next saveLibrary() would
    // overwrite the user's saved papers with that empty state. Back the file up
    // so it can be recovered, then start fresh.
    const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.renameSync(file, backup);
      console.error(`Library file at ${file} was unreadable; backed it up to ${backup}:`, error);
    } catch (renameError) {
      console.error(
        `Library file at ${file} was unreadable and could not be backed up:`,
        renameError,
      );
    }
    return emptyLibrary();
  }
}

/**
 * Persist the library to disk (atomic temp + rename, like the cache writers).
 *
 * THROWS on IO failure (unwritable path, full disk, rename failure) rather than
 * swallowing it — otherwise a tool handler would report `added: true` while the
 * write silently failed and the user lost the save. Callers must surface the
 * error to the MCP client.
 */
export function saveLibrary(lib: Library): void {
  const file = resolveLibraryPath();
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  lib.updatedAt = new Date().toISOString();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(lib, null, 2));
  fs.renameSync(tmp, file);
}

function normalizeDoi(doi?: string): string | undefined {
  return doi
    ? doi
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\/(dx\.)?doi\.org\//, '')
    : undefined;
}

/** Two entries are "the same paper" if they share an S2 id, a DOI, or an id. */
function samePaper(a: LibraryEntry, b: LibraryEntry): boolean {
  if (a.s2Id && b.s2Id && a.s2Id === b.s2Id) return true;
  const ad = normalizeDoi(a.doi);
  const bd = normalizeDoi(b.doi);
  if (ad && bd && ad === bd) return true;
  return a.id === b.id;
}

/**
 * Insert or update an entry. If a matching paper already exists, its tags are
 * unioned and known metadata/notes are refreshed. Returns whether a NEW entry
 * was added (false = updated an existing one).
 */
export function upsertEntry(lib: Library, entry: LibraryEntry): { added: boolean } {
  const existing = lib.entries.find((e) => samePaper(e, entry));
  if (existing) {
    existing.s2Id = entry.s2Id ?? existing.s2Id;
    existing.doi = entry.doi ?? existing.doi;
    existing.title = entry.title ?? existing.title;
    existing.authors = entry.authors ?? existing.authors;
    existing.year = entry.year ?? existing.year;
    existing.url = entry.url ?? existing.url;
    if (entry.note) existing.note = entry.note;
    existing.tags = Array.from(new Set([...existing.tags, ...entry.tags]));
    return { added: false };
  }
  lib.entries.push(entry);
  return { added: true };
}

/** Remove an entry matching the given id, S2 id, or DOI. Returns whether one was removed. */
export function removeEntry(lib: Library, idOrDoi: string): boolean {
  const key = idOrDoi.trim();
  const nd = normalizeDoi(key);
  const idx = lib.entries.findIndex(
    (e) => e.id === key || e.s2Id === key || (nd !== undefined && normalizeDoi(e.doi) === nd),
  );
  if (idx === -1) return false;
  lib.entries.splice(idx, 1);
  return true;
}

/** List entries, optionally filtered to a tag, newest first. */
export function listEntries(lib: Library, tag?: string): LibraryEntry[] {
  const entries = tag ? lib.entries.filter((e) => e.tags.includes(tag)) : lib.entries.slice();
  return entries.sort((a, b) => (a.addedAt < b.addedAt ? 1 : -1));
}

/** The distinct tags used across the library, sorted. */
export function allTags(lib: Library): string[] {
  return Array.from(new Set(lib.entries.flatMap((e) => e.tags))).sort();
}

/** Seed ids for recommendations: prefer the resolved S2 id, else the raw id. */
export function positiveIds(entries: LibraryEntry[]): string[] {
  return entries.map((e) => e.s2Id ?? e.id).filter((x): x is string => x.length > 0);
}
