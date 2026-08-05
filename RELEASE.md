# Release Guide

Two distribution targets: **npm** (for CLI / `npx` and stdio MCP clients) and an **MCPB bundle** (for Claude Desktop / Cowork). Both build from the same `dist/`.

## One-time decisions before the first publish

- [ ] **Package name / scope.** Currently `sophotron` (unscoped; bare name confirmed available on npm 2026-06-19). Sophotron is an independent name — it does **not** imply the third-party PhilPapers service — so no scoping is needed on that account. (D-013)
- [x] **`repository` / `homepage` / `bugs`** in `package.json` — resolved 2026-08-04: the canonical home is `github.com/rookslog/sophotron` (`rookslog` is the account's current username). `loganrooks` is a **dead former username** — the freed name has been re-registered by an unknown third party, so it must never appear in package metadata or any other URL.
- [ ] **Bundled cache size.** The package ships `data/philarchive-cache.json` (~11M) so PhilArchive search works offline. Decide keep-as-is vs. lazy-download on first harvest. To drop it, remove `data` from `files` in `package.json`.
- [ ] **npm trusted publishing.** The release workflow authenticates by OIDC, not by a stored token, so there is no `NPM_TOKEN` secret to create or rotate. Every registry-side rule below comes from npm's [trusted publishers documentation](https://docs.npmjs.com/trusted-publishers/), which moves — re-read it at setup time. Two steps, in this order, because a trusted publisher can only be attached to a package that already exists on the registry:
  1. Publish the first version by hand — `npm login` then `npm publish` from a clean checkout. No token needs to be created for this.
  2. Register the trusted publisher at `npmjs.com/package/sophotron/access`: GitHub Actions, "Organization or user" `rookslog`, "Repository" `sophotron`, "Workflow filename" `release.yml`, "Allowed actions" `npm publish`. Two fields bite here. The workflow field takes the bare filename, not a path — npm assumes `.github/workflows/`, and a full path fails authentication with the workflow itself correct. "Allowed actions" is required for publishers created after 2026-05-20 and defaults to nothing; leave it unselected and owner, repository and workflow can all match while the publish step is still denied. From the next tag onward the workflow publishes on its own.

  The `repository` field in `package.json` must match the registered repository or the publish is rejected.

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

The workflow authenticates by OIDC against the registered trusted publisher, and attests
provenance from the same token. It needs no secrets. If it fails at the publish step with an
authentication error, the trusted publisher is missing or its repository and workflow path do
not match this repo.

## Build the MCPB bundle

```bash
npm run build
npx @anthropic-ai/mcpb pack    # produces sophotron.mcpb from manifest.json
```

Install the resulting `.mcpb` in Claude Desktop/Cowork. `manifest.json` exposes optional `user_config` for the Semantic Scholar key and a polite-pool email.

> Before publishing the bundle, check `manifest.json` against the current [MCPB manifest spec](https://github.com/anthropics/mcpb) — the format is young and moves.

## Post-release

- [ ] Verify `npx sophotron-mcp` starts and `tools/list` returns 18 tools (or run `npm run smoke` against the published build).
- [ ] Tag the release notes from `CHANGELOG.md`.
- [ ] Run `npm run check-key` in a clean install to confirm keyless operation works for users.
