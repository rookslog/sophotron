# Documentation style guide

Applies to every public-facing document in this repo: README, CHANGELOG,
CONTRIBUTING, RELEASE, `docs/`, issue and PR templates, and user-visible
strings in `manifest.json` / `package.json`. Much of this prose is
agent-written; this guide exists so that agent-written and human-written text
are indistinguishable in quality and voice. It applies to PR descriptions and
issue bodies too.

## Voice

- **Plain and declarative.** Say what the thing is and does. No marketing
  register, no enthusiasm padding, no exclamation marks.
- **Claims match reality.** Every count (tools, tests, records), version, and
  date in the docs must be true of the current tree — if you change the
  number of tools, the README changes in the same PR. Never write "currently"
  or "recently"; give the number or the date.
- **State what was verified, not what should be true.** "Passes the unit
  suite" is a claim about a run, so only write it about a run that happened.
- **Facts a reader can't verify carry their source.** Upstream API behavior,
  rate limits, coverage numbers: link the source or say how it was measured.

## Patterns to avoid

These read as generated filler and are edited out on sight:

- Intensity adjectives doing no work: *robust, comprehensive, seamless,
  powerful, cutting-edge, blazing-fast*. Describe the property instead
  ("retries with exponential backoff" beats "robust error handling").
- The *"it's not just X — it's Y"* reversal, and rhetorical questions as
  section openers.
- Bullet lists where the items are really sentences of an argument. Bullets
  are for enumerable facts; reasoning is prose.
- Dense **bold** sprinkled through paragraphs, emoji in headings, "Let's…"
  narration, and self-congratulation ("this powerful feature…").
- Em-dash chains. One per sentence is punctuation; three is a tell.
- Summaries that restate the section just read.

## Structure

- Order sections by what a first-time reader needs: what it is → install →
  use → configure → how it works. Reference material goes last.
- Define every term of art at first use. Internal decision ids (`D-016`,
  `F1–F6`) are meaningless to the public: either expand them inline into the
  actual decision, or leave them out. They may remain in code comments and
  CHANGELOG entries where they annotate history, but never as a load-bearing
  reference a reader must resolve.
- Never reference private infrastructure: local paths, private repos,
  planning documents, or tooling a contributor cannot install. If a workflow
  depends on something optional, say what to do without it.
- Links must resolve for an outside reader. No links into private repos.

## Maintenance rules

- Every number lives in as few places as possible; when a fact must appear in
  several files (e.g. tool count), the PR that changes it updates all of them.
- CHANGELOG follows [Keep a Changelog](https://keepachangelog.com/): entries
  say what changed for a user, not which internal decision motivated it
  (the decision id may trail in parentheses).
- When in doubt, cut. A shorter true document beats a longer impressive one.
