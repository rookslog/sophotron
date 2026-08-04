# CLAUDE.md — Project Guide for Agents

This file orients an agent (or human) working on this repo: what it is, where things live, the conventions, and how to verify a change.

> Parenthetical ids like `(D-016)` cite the maintainer's internal decision ledger. They annotate provenance for history's sake and are not resolvable from the public tree — the decision's substance is always restated where it matters.

## What this is

**Sophotron** — an MCP server for philosophy-paper search/retrieval over four open sources — **Semantic Scholar** (backbone), **OpenAlex** + **Unpaywall** (open-access/PDF layer), and a cached **PhilArchive** OAI-PMH harvest. 18 MCP tools, TypeScript, `@modelcontextprotocol/sdk` + `zod`. Single-user, interactive research is the design target — not high-scale serving. (Name = *sopho-* "wisdom" + *-tron* "instrument"; **MCP is the current interface, not the identity** — the `adapters/`+`services/` core never imports MCP, so a CLI or other frontend can be added over it without a refactor. See D-013. "PhilPapers/PhilArchive" still names the *data source*, not the product.)

## Architecture (where things live)

- `src/index.ts` — the MCP server frontend: registers all 18 tools, wires adapters→services→tools. Start here to understand the surface.
- `src/adapters/*` — one module per external API (`semantic-scholar`, `openalex`, `unpaywall`, `philarchive`). Adapters own URL building, parsing, and per-source quirks. **They never throw to callers**: return `{error}` / `null` / `[]`.
- `src/services/*` — cross-source logic: `crossref.ts` (S2↔PhilArchive fuzzy matching + caches), `pdf-resolver.ts` (the OA fallback chain), and `taxonomy-bridge.ts` (the taxonomy→papers semantic bridge — lazy SPECTER2 category centroids + the `category_id` lens on `search_papers`/`get_related` + `category_papers`; D-016).
- `src/utils/http.ts` — **shared `fetchWithRetry`** (bounded exponential backoff + jitter on 429/5xx, `Retry-After`-aware, per-attempt timeout). New network calls should use it.
- `src/utils/fuzzy-match.ts` — title/author similarity for DOI-less cross-referencing.
- `data/*.json` — JSON caches (PhilArchive records, S2↔PhilArchive map). Resolved via `SOPHOTRON_DATA_DIR` or package-relative.

## Conventions

- **TypeScript, ESM, `.js` import specifiers** (NodeNext): import sibling modules as `'./foo.js'` even though the source is `.ts`.
- **Strict mode.** Keep `npm run typecheck` clean (it checks *everything*, including tests).
- **Adapters degrade gracefully** — catch network/parse errors, log to `stderr` (never stdout — stdout is the MCP transport), return an empty/typed result.
- **A transient failure must never wear the clothes of a genuine negative** (the honesty rule, hardened across PR #20). A retryable upstream failure — 429/5xx/network/JSON-parse — must stay *distinguishable* from a real "none" all the way to the user, never collapsed into the same `[]` / `null` / `count: 0` / "not found" that means "genuinely zero". Two halves: **(a) adapters signal** the failure rather than swallow it — carry an `error` field on the result (S2/OpenAlex/PhilArchive search results do), or leave a map key *absent* vs. present-with-`null` (`getPaperEmbeddings`: absent = fetch failed, present-null = genuine coverage hole). A bare `console.error(...); return []` is the anti-pattern — the caller can't tell a 429 from real emptiness. **(b) handlers surface it** — the MCP tool response says "retryable; S2 commonly rate-limits without a key", e.g. a `hint`/`note`/`unavailable` field. Good examples (each carries an `unavailable`/`hint`/`note` on a retryable outage, kept distinct from a genuine empty): `category_papers` / the `category_id` lens, `get_related`, and — as of the follow-up hardening pass (PR #22) — `get_citations`, `get_references`, `get_paper`, `get_pdf`, `library_add`, `recommend`, and the PDF chain. Adapter signals added there: `getCitations`/`getReferences`/`getRecommendationsFromLists` return `{papers, error?}`; `getSemanticScholarPaper` returns `{paper, error?}` (404 = genuine null, 429/5xx = `error`); `getUnpaywall`/`getOpenAlexWork` carry an `error` channel; `searchOpenAlex` gains a narrow `transient` flag (its `error` stays broad for search callers, but `resolvePdf` only treats a *transient* search failure as retryable); `resolvePdf` surfaces `upstreamUnavailable` when the chain comes up empty *after* a transient OA outage. The full tool surface now keeps a 429/5xx distinguishable from a genuine `count: 0` / "not found" in both directions.
- **Match the surrounding style**: small focused functions; JSDoc headers cite the research/design note that motivated the code where one exists.
- **Public-facing prose** (README, CHANGELOG, docs/, templates, PR descriptions) follows `docs/style-guide.md` — plain declarative voice, counts/dates that match the tree, no generated-sounding filler.
- **Every new module gets a `*.test.ts`** with mocked `global.fetch`. Network-dependent assertions go in the integration suite (gated by `SKIP_INTEGRATION`/`CI`).
- **Code discovery is graph-first where a graph exists.** If you have a code-graph index (e.g. `codebase-memory-mcp`), reach for `search_graph` / `search_code` / `trace_path` before grep when locating TS definitions, call-chains, or "who calls X"; without one, plain Grep/Read works fine. Either way, use plain Read/Grep for prose, configs, and JSON. `.cbmignore` (repo root) scopes such an index to code (`src/` + `scripts/`); the file documents what it excludes and why. After editing `.cbmignore` — or after large code changes — refresh with `delete_project` + `index_repository` (a plain reindex won't drop now-ignored nodes).

## Build / test / verify (the verification spine)

```bash
npm run format:check # prettier --check (CI gates on this — run `npm run format` to fix)
npm run build        # tsc -p tsconfig.build.json  (dist excludes tests/experiments)
npm run typecheck    # tsc --noEmit  (full)
npm test             # vitest; SKIP_INTEGRATION=true for unit-only (fast)
npm run smoke        # MCP stdio smoke test — handshake + tools/list + live calls
python3 -m unittest discover -s tools -p 'test_*.py'  # CI tooling (codex-review gate); stdlib, no pip deps
```

A change isn't done until **`npm run format:check` + build + typecheck + `SKIP_INTEGRATION=true npm test` + `npm run smoke` all pass.** `format:check` is listed first because CI gates on it too: code that builds/typechecks/tests/smokes clean will still fail CI on a Prettier diff — run `npm run format` before pushing. The smoke test (`scripts/smoke-test.mjs`) is the closest thing to "does the server actually work for a client" and runs in CI.

## Live-access reality (re-verify periodically — it moves)

The single most important moving part (as of **2026-06-05**):

- `philarchive.org` (OAI **and** `/archive/` PDFs) is **Cloudflare-403 to agents**. PhilArchive PDF URLs are best-effort, browser-only (`agentFetchable: false`).
- `philpapers.org/oai.pl` is **open** and is the current harvest host (`SOPHOTRON_OAI_ENDPOINT`).
- The PhilPapers JSON API + the recovered `PHILPAPERS_*` keys are **dead** (Cloudflare).
- Semantic Scholar **429s hard without a key**; OpenAlex/Unpaywall/CrossRef are open.

Which host is open vs blocked has **flipped before** (philarchive was open in Jan 2026). If something 403s, re-run the access preflight (`npm run check-key`) before assuming the code is broken.

## Known issues / good first tasks

High-value, well-scoped:

- Spam/deleted-record filtering for the broader `philpapers.org/oai.pl` harvest feed; re-harvest/relabel the cache for provenance.
- Storage stays JSON — SQLite deferred with a measurable revisit trigger (D-008).
