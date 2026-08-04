# Changelog

All notable changes to this project are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/); this project aims for
[semantic versioning](https://semver.org/). Trailing ids like `(D-013)` cite
the maintainer's internal decision ledger — provenance annotations, not links.

## [Unreleased]

### Added
- **`download_paper` / `read_paper`** — resolve an open-access PDF, extract its text, and store it as markdown (arxiv-mcp-server-compatible path; `ARXIV_MCP_STORAGE_PATH`), then read it back paginated. PhilArchive PDFs stay browser-only. (D-010)
- **`library_add` / `library_remove` / `library_list`** — a personal paper library (JSON-on-disk) with tags and notes. (D-011)
- **`recommend`** — "more like these" recommendations seeded by your library, via Semantic Scholar's hosted Recommendations API (SPECTER2; no local embeddings / Datasets download). (D-011)
- **Taxonomy→papers bridge — `category_papers` + a `category_id` lens** on `search_papers` / `get_related`. Each PhilPapers category is treated as an inferred SPECTER2 region; the lens reranks results by proximity to that region (membership-neutral nearer/farther/unplaceable tiers, relative rank/percentile, `placement: "inferred"`, honest `distinct`/`low` confidence). A semantic lens over an inferred mapping, not a classification claim. (D-016 / D-017)
- Server now exposes **18 tools** (was 11).

### Changed
- **Renamed the package/product to `sophotron`** (was `philosophy-papers-mcp`). The MCP server is now the `sophotron-mcp` bin; product-config env vars are `SOPHOTRON_*` (was `PHILPAPERS_*`); the library lives at `~/.sophotron/`. PhilPapers/PhilArchive *data-source* references (adapter, tools, taxonomy, harvest URL, keywords) are unchanged. (D-013)
- **Minimum Node bumped to `>=22`** (was `>=18`); drops EOL Node 18 and maintenance Node 20, aligns with active LTS 22 / current 24. CI matrix is now `22, 24`. (D-009)
- **Semantic Scholar calls self-throttle** to S2's 1 req/s cumulative cap via a shared serial rate limiter (`SEMANTIC_SCHOLAR_MIN_INTERVAL_MS`, default 1100), with retry backoff floored at the same interval. (D-012)
- **Upstream-failure honesty:** a transient upstream failure (429/5xx/network/parse) is kept distinguishable from a genuine negative — and vice-versa. Adapters signal the failure (an `error` channel, or an absent-vs-`null` map key) and handlers surface it (`unavailable` / retry `hint`), so a rate-limit is no longer reported as an empty/zero result; a permanent 4xx stays a real "none". (D-017)

## [0.3.0] — 2026-06-05

Revival + open-access expansion.

### Added
- **OpenAlex** adapter and `search_openalex` tool — Cloudflare-free open-access discovery (11 tools total).
- **`browse_taxonomy`** tool — restores browsing the expert-curated PhilPapers category hierarchy (6,134 categories) from the recovered `data/categories.json` snapshot; the original differentiator, served without the Cloudflare-blocked live API.
- **`search_papers` auto-falls back to OpenAlex** when Semantic Scholar is rate-limited (keyless S2 429s even at slow pace — globally shared pool), so keyless search always returns results; responses carry a `source` field.
- **Unpaywall** adapter — DOI → best open-access PDF location.
- **CrossRef** adapter (`api.crossref.org`) wired into `get_paper`: authoritative DOI metadata fallback when Semantic Scholar lacks a record (common for humanities DOIs).
- Dev ergonomics: issue templates, a PR template (verification + ledger checklist).
- **`get_pdf` resolver chain**: Semantic Scholar → Unpaywall → OpenAlex → PhilArchive (best-effort), each result flagged `agentFetchable`.
- Shared `utils/http.ts` with bounded retry + exponential backoff (jitter, `Retry-After`-aware, per-attempt timeout); wired into the Semantic Scholar adapter.
- `scripts/smoke-test.mjs` (MCP stdio smoke test) and `scripts/check-key.mjs` (key/sources preflight); `npm run smoke`, `npm run check-key`.
- Release/dev tooling: CI (Node 18/20/22), MCPB `manifest.json`, MIT `LICENSE`, Prettier, EditorConfig, Dependabot, this changelog.
- Project ledger, ADRs, and a contributor guide (`CLAUDE.md`).

### Changed
- **OAI-PMH harvest host** repointed from `philarchive.org/oai.pl` (now Cloudflare-403) to `philpapers.org/oai.pl`; override via `PHILPAPERS_OAI_ENDPOINT`.
- Cache directory is now package-relative (was `process.cwd()`-relative); override via `PHILPAPERS_DATA_DIR`.
- PhilArchive PDF URLs are returned as **best-effort, browser-only** (`agentFetchable: false`) since `philarchive.org` is Cloudflare-walled to automated clients.
- Cache writes are now **atomic** (temp file + rename) to prevent corruption.
- `normalizeTitle` no longer collapses all-stopword titles to empty (prevents phantom non-matches).
- Package renamed `@claude-enhanced/philpapers-mcp` → `philpapers-mcp`; clean publish build (`tsconfig.build.json` excludes tests/experiments); `files` whitelist; version 0.2.0 → 0.3.0.

### Fixed
- Removed a stale `dist/tools/*` legacy build and a dead-code block in `getPhilArchiveRecord`.

### Security
- `.env` (incl. the vestigial, now-inert PhilPapers API keys) is gitignored; `.env.example` documents configuration.

## [0.2.0] — 2026-01 (recovered)
Hybrid Semantic Scholar + PhilArchive server with fuzzy cross-referencing and a 14,474-record OAI-PMH harvest cache; 9 tools; 92 tests.

## [0.1.0] — 2026-01 (recovered)
Initial implementation. (Pre-pivot raw-PhilPapers code was removed when philpapers.org proved Cloudflare-blocked.)

[Unreleased]: https://github.com/loganrooks/sophotron/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/loganrooks/sophotron/releases/tag/v0.3.0
