/**
 * Tests for the personal library store (pure JSON storage, no network).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  loadLibrary,
  saveLibrary,
  upsertEntry,
  removeEntry,
  listEntries,
  allTags,
  positiveIds,
  resolveLibraryPath,
  type LibraryEntry,
} from './library.js';

const entry = (over: Partial<LibraryEntry>): LibraryEntry => ({
  id: 'x',
  tags: [],
  addedAt: '2020-01-01T00:00:00.000Z',
  ...over,
});

describe('library.ts', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `philpapers-lib-test-${process.pid}-${Date.now()}.json`);
    process.env.PHILPAPERS_LIBRARY_PATH = tmpFile;
  });

  afterEach(() => {
    delete process.env.PHILPAPERS_LIBRARY_PATH;
    // Sweep the temp file plus any .tmp / .corrupt-* siblings this test created.
    const dir = path.dirname(tmpFile);
    const base = path.basename(tmpFile);
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith(base)) fs.rmSync(path.join(dir, f), { force: true });
    }
  });

  it('resolveLibraryPath honors PHILPAPERS_LIBRARY_PATH', () => {
    expect(resolveLibraryPath()).toBe(tmpFile);
  });

  it('loadLibrary returns an empty library when no file exists', () => {
    const lib = loadLibrary();
    expect(lib.entries).toEqual([]);
    expect(lib.version).toBe(1);
  });

  it('loadLibrary backs up a corrupt file instead of clobbering it', () => {
    fs.writeFileSync(tmpFile, '{ this is not valid json ');
    const lib = loadLibrary();
    expect(lib.entries).toEqual([]); // starts fresh rather than throwing

    const dir = path.dirname(tmpFile);
    const base = path.basename(tmpFile);
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith(`${base}.corrupt-`));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, backups[0]), 'utf-8')).toContain('not valid json');
    // Original path freed, so a subsequent save can't clobber real data.
    expect(fs.existsSync(tmpFile)).toBe(false);
  });

  it('saveLibrary then loadLibrary round-trips and stamps updatedAt', () => {
    const lib = loadLibrary();
    upsertEntry(lib, entry({ id: 'p1', title: 'A', tags: ['t1'] }));
    saveLibrary(lib);

    const reloaded = loadLibrary();
    expect(reloaded.entries).toHaveLength(1);
    expect(reloaded.entries[0].title).toBe('A');
    expect(reloaded.updatedAt).not.toBe('');
  });

  it('upsertEntry adds a new entry', () => {
    const lib = loadLibrary();
    const { added } = upsertEntry(lib, entry({ id: 'p1' }));
    expect(added).toBe(true);
    expect(lib.entries).toHaveLength(1);
  });

  it('upsertEntry dedupes by S2 id, unioning tags and refreshing metadata', () => {
    const lib = loadLibrary();
    upsertEntry(lib, entry({ id: 'p1', s2Id: 's2-1', tags: ['a'] }));
    const { added } = upsertEntry(
      lib,
      entry({ id: 'different-id', s2Id: 's2-1', title: 'Resolved Title', tags: ['b'] }),
    );
    expect(added).toBe(false);
    expect(lib.entries).toHaveLength(1);
    expect(lib.entries[0].tags.sort()).toEqual(['a', 'b']);
    expect(lib.entries[0].title).toBe('Resolved Title');
  });

  it('upsertEntry dedupes by DOI regardless of URL prefix/case', () => {
    const lib = loadLibrary();
    upsertEntry(lib, entry({ id: 'p1', doi: '10.1234/ABC' }));
    const { added } = upsertEntry(lib, entry({ id: 'p2', doi: 'https://doi.org/10.1234/abc' }));
    expect(added).toBe(false);
    expect(lib.entries).toHaveLength(1);
  });

  it('removeEntry removes by id and by DOI, and reports misses', () => {
    const lib = loadLibrary();
    upsertEntry(lib, entry({ id: 'p1', doi: '10.1/a' }));
    upsertEntry(lib, entry({ id: 'p2', doi: '10.2/b' }));

    expect(removeEntry(lib, 'p1')).toBe(true);
    expect(removeEntry(lib, 'https://doi.org/10.2/b')).toBe(true);
    expect(removeEntry(lib, 'nope')).toBe(false);
    expect(lib.entries).toHaveLength(0);
  });

  it('listEntries filters by tag and returns newest first', () => {
    const lib = loadLibrary();
    upsertEntry(lib, entry({ id: 'old', tags: ['x'], addedAt: '2020-01-01T00:00:00.000Z' }));
    upsertEntry(lib, entry({ id: 'new', tags: ['x'], addedAt: '2022-01-01T00:00:00.000Z' }));
    upsertEntry(lib, entry({ id: 'other', tags: ['y'], addedAt: '2021-01-01T00:00:00.000Z' }));

    const xs = listEntries(lib, 'x');
    expect(xs.map((e) => e.id)).toEqual(['new', 'old']);

    const all = listEntries(lib);
    expect(all.map((e) => e.id)).toEqual(['new', 'other', 'old']);
  });

  it('allTags returns distinct sorted tags', () => {
    const lib = loadLibrary();
    upsertEntry(lib, entry({ id: 'p1', tags: ['b', 'a'] }));
    upsertEntry(lib, entry({ id: 'p2', tags: ['a', 'c'] }));
    expect(allTags(lib)).toEqual(['a', 'b', 'c']);
  });

  it('positiveIds prefers the S2 id, falls back to the raw id', () => {
    const entries = [entry({ id: 'p1', s2Id: 's2-1' }), entry({ id: 'p2' })];
    expect(positiveIds(entries)).toEqual(['s2-1', 'p2']);
  });
});
