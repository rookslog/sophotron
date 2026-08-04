<!-- Conventions and correctness contracts: CLAUDE.md. Prose style: docs/style-guide.md. -->

## What & why

Briefly: what changes and the motivation. Link any issue.

## Verification (the spine)

- [ ] `npm run format:check` clean
- [ ] `npm run build` clean
- [ ] `npm run typecheck` clean
- [ ] `SKIP_INTEGRATION=true npm test` passes
- [ ] `npm run smoke` passes locally (hard live checks)
- [ ] New/changed modules have `*.test.ts` with mocked `fetch`

Check only what you actually ran — an unchecked box with a reason beats a
checked box that didn't happen.

## Access reality (if touching a data source)

- [ ] Re-verified the source is reachable today (access changes — see
      "Live-access reality" in CLAUDE.md), and noted whether PDFs are
      `agentFetchable`.

## Notes

Anything reviewers should know: risk, follow-ups, deferred items.
