# Contributing to Sophotron

Contributions are welcome — bug reports, fixes, new sources, better tests, doc
improvements. This project is largely built by AI agents working under human
direction, and it is set up so that agent-led contributions are first-class:
the conventions below apply identically whether a human or an agent wrote the
code.

## Where to start

- [Issues labeled `good first issue`](../../issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
  are scoped, self-contained, and verifiable locally.
- For anything larger, open an issue first and describe the change you have in
  mind. Small, focused PRs get reviewed fast; sprawling ones don't.

## Development setup

```bash
npm install
npm run build
npm run smoke   # optional: live end-to-end check over the MCP stdio transport
```

Node.js ≥ 22. No API keys are required — see the README for optional ones.

## Definition of done

A change is done when all five of these pass:

```bash
npm run format:check                 # Prettier (run `npm run format` to fix)
npm run build                        # tsc, production config
npm run typecheck                    # tsc --noEmit, everything incl. tests
SKIP_INTEGRATION=true npm test       # unit suite (fast, no network)
npm run smoke                        # MCP stdio smoke test (live network)
```

CI runs the same five, so running them locally first saves a round-trip. New
modules need a `*.test.ts` beside them with mocked `global.fetch`;
network-dependent assertions belong in the integration suite (which
`SKIP_INTEGRATION=true` skips).

## Project conventions

[CLAUDE.md](CLAUDE.md) is the operational guide — architecture, module layout,
and the correctness contracts. It is written for AI agents but it is the
contributor documentation too; read it before touching `src/`. The two
conventions most often missed:

- **stdout is the MCP transport.** Log to stderr only.
- **Transient failures never masquerade as genuine negatives.** A 429 or
  network failure must stay distinguishable from a real "no results" all the
  way to the tool response. CLAUDE.md documents the pattern.

## If you work with an AI agent

- Point the agent at [CLAUDE.md](CLAUDE.md) before it edits anything; it is
  written to be consumed as agent context.
- The PR description must state what was actually run. "All five verification
  commands pass locally" is a useful claim; an agent's summary asserting
  success for commands it never executed is the single most common failure
  mode we review for. Re-run the verification yourself before opening the PR.
- Agent-generated prose in docs and PR bodies should follow the
  [documentation style guide](docs/style-guide.md).

## Review process

Every PR runs CI plus an automated review pass (the `codex review` check).
That check is **advisory**: it shows red until a review has run, and a red
there does not block merge or mean your change is wrong. A maintainer reviews
and merges; review findings are triaged with a reasoned disposition, not
auto-applied.

## Documentation changes

Public-facing prose (README, CHANGELOG, docs/) follows
[docs/style-guide.md](docs/style-guide.md) — plain declarative style, claims
matched to what is actually verified, no generated-sounding filler.

## License

MIT. By contributing you agree your contributions are licensed under the same
terms. No CLA.
