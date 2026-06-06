# Release Guide

Two distribution targets: **npm** (for CLI / `npx` and stdio MCP clients) and an **MCPB bundle** (for Claude Desktop / Cowork). Both build from the same `dist/`.

## One-time decisions before the first publish

- [ ] **Package name / scope.** Currently `philpapers-mcp` (unscoped). Confirm it's available (`npm view philpapers-mcp`) or switch to a scope you own (e.g. `@yourname/philpapers-mcp`) — note "PhilPapers" is a third-party service, so a scoped or clearly-"unofficial" name is safest.
- [ ] **`repository` / `homepage` / `bugs`** in `package.json` — set these once the GitHub remote exists (also fixes the placeholder links in `CHANGELOG.md`).
- [ ] **Bundled cache size.** The package ships `data/philarchive-cache.json` (~11M) so PhilArchive search works offline. Decide keep-as-is vs. lazy-download on first harvest. To drop it, remove `data` from `files` in `package.json`.
- [ ] **npm 2FA / `NPM_TOKEN`** — for the automated release workflow, add an `NPM_TOKEN` repo secret (Automation token).

## Pre-flight (every release)

```bash
npm ci
npm run typecheck && npm run build
SKIP_INTEGRATION=true npm test
npm run smoke
npm run format:check
npm pack --dry-run     # review exactly what will be published
```

Bump the version (`npm version patch|minor|major`) and update `CHANGELOG.md`.

## Publish to npm

Manual:
```bash
npm publish            # publishConfig.access=public is set; prepublishOnly runs the build
```

Automated (preferred): push a tag and let `.github/workflows/release.yml` publish:
```bash
git push origin main --follow-tags
```

## Build the MCPB bundle

```bash
npm run build
npx @anthropic-ai/mcpb pack    # produces philosophy-papers-mcp.mcpb from manifest.json
```

Install the resulting `.mcpb` in Claude Desktop/Cowork. `manifest.json` exposes optional `user_config` for the Semantic Scholar key and a polite-pool email.

> If a maintained MCPB template exists in the agentic-harness lab (`setup/arxiv-mcpb/`), reconcile `manifest.json` against it before publishing the bundle.

## Post-release

- [ ] Verify `npx philpapers-mcp` starts and `tools/list` returns 10 tools (or run `npm run smoke` against the published build).
- [ ] Tag the release notes from `CHANGELOG.md`.
- [ ] Run `npm run check-key` in a clean install to confirm keyless operation works for users.
