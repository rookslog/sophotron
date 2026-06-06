# Changelog

All notable changes to this project are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/); this project aims for
[semantic versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] — 2026-06-05

Revival + open-access expansion. See `DIAGNOSIS.md`, `INTENT.md`, and `DECISIONS.md`.

### Added
- **OpenAlex** adapter and `search_openalex` tool — Cloudflare-free open-access discovery (10 tools total).
- **Unpaywall** adapter — DOI → best open-access PDF location.
- **`get_pdf` resolver chain**: Semantic Scholar → Unpaywall → OpenAlex → PhilArchive (best-effort), each result flagged `agentFetchable`.
- Shared `utils/http.ts` with bounded retry + exponential backoff (jitter, `Retry-After`-aware, per-attempt timeout); wired into the Semantic Scholar adapter.
- `scripts/smoke-test.mjs` (MCP stdio smoke test) and `scripts/check-key.mjs` (key/sources preflight); `npm run smoke`, `npm run check-key`.
- Release/dev tooling: CI (Node 18/20/22), MCPB `manifest.json`, MIT `LICENSE`, Prettier, EditorConfig, Dependabot, this changelog.
- Project ledger and guides: `DECISIONS.md`, `ACTIVITY-LOG.md`, `CLAUDE.md`, `DIAGNOSIS.md`, `INTENT.md`, `STATUS.md`.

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

[Unreleased]: https://example.com/compare/v0.3.0...HEAD
[0.3.0]: https://example.com/releases/v0.3.0
