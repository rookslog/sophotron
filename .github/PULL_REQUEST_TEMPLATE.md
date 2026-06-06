<!-- See CLAUDE.md for conventions and the ledger discipline. -->

## What & why
Briefly: what changes and the motivation. Link any issue.

## Decision record
- [ ] No architectural decision, OR added/updated a `DECISIONS.md` entry (D-NNN).
- [ ] Added an `ACTIVITY-LOG.md` line.

## Verification (the spine)
- [ ] `npm run typecheck` clean
- [ ] `npm run build` clean
- [ ] `npm run format:check` clean
- [ ] `SKIP_INTEGRATION=true npm test` passes
- [ ] `npm run smoke` passes locally (hard live checks)
- [ ] New/changed modules have `*.test.ts` with mocked `fetch`

## Access reality (if touching a data source)
- [ ] Re-verified the source is reachable today (it changes — see `DIAGNOSIS.md`), and noted whether PDFs are `agentFetchable`.

## Notes
Anything reviewers should know (risk, follow-ups, deferred items).
