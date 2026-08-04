# Agent instructions

The operational guide for this repo lives in [CLAUDE.md](CLAUDE.md) —
architecture, module conventions, correctness contracts, and the verification
commands that define "done". It is harness-agnostic despite the name; read it
in full before editing anything.

Also binding:

- [CONTRIBUTING.md](CONTRIBUTING.md) — workflow, review process, and the
  claims discipline for PR descriptions (state only what was actually run).
- [docs/style-guide.md](docs/style-guide.md) — for any public-facing prose you
  write, including PR descriptions.

Two rules worth repeating because violations are silent: stdout is the MCP
transport (log to stderr only), and a transient upstream failure (429/5xx)
must never be reported as a genuine empty result.
