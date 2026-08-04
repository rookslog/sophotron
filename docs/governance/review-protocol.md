# Review protocol — Codex connector gate + comment triage

This repo gates PRs on a **Codex connector review of the current head**, and triages every
actionable review comment before merge. Two parts: the **gate** (tooling) and the **triage
discipline** (the `pr-review-journal` skill). Adapted from `loganrooks/lectern`; this version is
deliberately thinner — it leans on the installed skill instead of re-stating a triage vocabulary.

> **Scope for external contributors:** everything below is maintainer-side automation and
> discipline. You do not need the `pr-review-journal` skill or Codex access to contribute — CI
> plus maintainer review is the bar for your PR, and the `codex review` check is advisory: a red
> there does not block or discredit your change.

## 1. The gate (`tools/check_codex_review.py`)

CI job `codex review` passes **only** when, at the **current PR head SHA**, there is a
**commit-bound** Codex artifact whose author is the Codex **bot** account (verified via GraphQL
`__typename == "Bot"`, not a login string alone — a colliding non-bot login cannot pass):

- the **most recent** head-bound review object is `APPROVED` / `COMMENTED` (`commit.oid` == head).
  *Latest-review-wins:* a newer head-bound `CHANGES_REQUESTED` **vetoes** an older `COMMENTED` /
  `APPROVED` on the same head. A `COMMENTED`-with-findings review still passes — findings-triage is
  delegated to §2 (D-014); only `CHANGES_REQUESTED` blocks. **Or**
- a comment matching *"didn't find any major issues"* whose `Reviewed commit: \`<sha>\`` line == head.

It is **advisory** today (runs and shows red/green, but is not a required check — promote it in
branch protection once trusted). On a non-pass it classifies *why*, so the failure names the fix:

| State | Meaning | Action |
|---|---|---|
| `STALE` | Codex reviewed an **earlier** commit, not head (the connector does **not** auto-re-review on push) | `@codex review` again |
| `CHANGES_REQUESTED` | The **latest** head-bound Codex review asked for changes (vetoes any older head-bound pass) | triage (§2); gate stays red until a newer head-bound `COMMENTED`/`APPROVED` review supersedes it |
| `REACTION_ONLY` | Codex left a 👍/👀 **reaction** but no commit-bound review at head | `@codex review` for a hard pass |
| `NONE` | No Codex review, comment, or reaction at all | `@codex review`, or enable Automatic reviews in Codex settings |

When Codex later posts its review comment, the `refresh codex review` job re-runs the stale red
`codex review` job so it flips green without a human push.

### Why the gate ignores emoji reactions (the load-bearing design rule)

**A reaction never satisfies the gate — only a commit-bound review artifact does.** A reaction
(👍/👀) is attached to the PR/comment, **not to a commit**, so it cannot prove *this head* was
reviewed; honoring it would silently break the gate's one guarantee. The taxonomy *reports* a
reaction (`REACTION_ONLY`) so you know Codex engaged — it does not *honor* it.

Reaction semantics, by warrant (verified 2026-06-21). The bracket tags grade each claim's
evidence: **CONFIRMED** = stated by an official source; **INFERRED** = our reading, not stated;
**REPORTED** = secondhand, unofficial:

- 👀 **eyes = review acknowledged / in progress** — what the source actually states is that Codex
  *reacts (👀) then posts a review*: **[CONFIRMED, official]** OpenAI docs,
  *"wait for Codex to react (👀) and post a review"* (developers.openai.com/codex/integrations/github).
  That the 👀 is **transient** (cleared when the review posts, so a lingering 👀 signals a stuck run)
  is a reasonable reading of that wording but **not stated in the doc** — **[INFERRED]**, not confirmed.
- 👍 **thumbs-up = reviewed, no major issues** (a clean pass — **not** "declined to review") —
  **[REPORTED, not official]** (Gabor Cselle, 2025-11-18; codex-review-loop tools poll it). Undocumented
  and rolled out ~Nov 2025; could change silently. This is *why* a bare 👍 is `REACTION_ONLY`, not a pass.

> Do **not** loosen the gate to pass on a 👍. The right response to a 👍-only PR is `@codex review`
> to produce a commit-bound review object the gate can verify.

## 2. Comment triage — use the `pr-review-journal` skill

For every actionable Codex (or human) review comment, run the **`/pr-review-journal:pr-review-triage`**
skill and follow it: verify the finding against current code, find the real root cause, weigh blast
radius, pick the right scope, then post a fenced `review-verdict` block and **resolve the thread**.

The skill owns the verdict vocabulary (`ACCEPTED`, `ACCEPTED_MODIFIED`, `DEFERRED`,
`REJECTED_FALSE_POSITIVE`, `REJECTED_BAD_FIT`, `REJECTED_REGRESSION`, `OBSOLETE`, `DUPLICATE`) and the
resolve-thread mechanics. This doc does not duplicate it. React 👍/👎 on each connector comment for
usefulness; pushing back with evidence is allowed and expected.

A PR is ready to merge when: the `codex review` gate is green at head, every actionable comment has a
verdict block and a resolved thread, and `unresolvedThreadCount` is zero.

## 3. Triggering a review

Codex review is **trigger-required** unless *Automatic reviews* is enabled in Codex settings. To
request: comment `@codex review` on the PR. After a push, assume the prior review is **stale** (the
hosted connector does not reliably auto-re-review per push) and re-trigger.

## Deferred (not built — re-justify on a real need)

- A guarded auto-`@codex review` trigger tool (lectern's `codex_connector_status.py`) — manual
  `@codex review` covers it today; add only if re-triggering becomes recurring friction.
