"""Require Codex connector review evidence on the current PR head.

Ported from lectern (loganrooks/lectern tools/check_codex_review.py). The gate passes
only on a COMMIT-BOUND artifact at the current head SHA, authored by the Codex *bot*
account (verified via GraphQL `__typename == "Bot"`, not a login string alone) — either
the most recent head-bound review object is APPROVED/COMMENTED, or a "didn't find any
major issues" comment whose `Reviewed commit:` line == head. Emoji reactions are
intentionally NOT a pass signal: a reaction is not tied to a commit, so it cannot prove
THIS head was reviewed.

Latest-review-wins at head: a newer head-bound CHANGES_REQUESTED review vetoes an older
head-bound COMMENTED/APPROVED one (the review-object pass path requires the MOST RECENT
head-bound Codex review to be APPROVED/COMMENTED). A head-bound COMMENTED review still
passes — findings-triage is delegated elsewhere (D-014); only CHANGES_REQUESTED blocks.

Sophotron delta over lectern: on a non-pass, classify *why* (STALE / CHANGES_REQUESTED /
REACTION_ONLY / NONE) so the failure message names the actual state and the action that
clears it.
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from typing import cast

SUBMITTED_STATES = {"APPROVED", "COMMENTED"}
# Bound the backward pagination loops: a non-advancing cursor with hasPreviousPage=True
# must not spin forever. 50 pages * 100 nodes covers any realistic PR review history.
MAX_PAGES = 50
REVIEWED_COMMIT_PATTERN = re.compile(r"(?:\*\*)?Reviewed commit:(?:\*\*)?\s*`([0-9a-fA-F]{7,40})`")
CLEAN_REVIEW_PATTERN = re.compile(r"\b(?:didn't|did not) find any major issues\b", re.IGNORECASE)

# GraphQL ReactionContent enum -> emoji (for human-readable failure messages).
REACTION_EMOJI = {
    "THUMBS_UP": "\U0001f44d",
    "THUMBS_DOWN": "\U0001f44e",
    "LAUGH": "\U0001f604",
    "HOORAY": "\U0001f389",
    "CONFUSED": "\U0001f615",
    "HEART": "❤️",
    "ROCKET": "\U0001f680",
    "EYES": "\U0001f440",
}

CommitResolver = Callable[[str], str | None]


@dataclass(frozen=True)
class Review:
    author: str
    state: str
    commit_oid: str | None
    author_is_bot: bool = False


@dataclass(frozen=True)
class ReviewComment:
    author: str
    body: str
    author_is_bot: bool = False


@dataclass(frozen=True)
class Reaction:
    author: str
    content: str
    author_is_bot: bool = False


@dataclass(frozen=True)
class ReviewPage:
    head_sha: str
    reviews: list[Review]
    has_previous_page: bool
    start_cursor: str | None


@dataclass(frozen=True)
class CommentPage:
    head_sha: str
    comments: list[ReviewComment]
    has_previous_page: bool
    start_cursor: str | None


def as_dict(value: object) -> dict[str, object]:
    if isinstance(value, dict):
        return cast(dict[str, object], value)
    raise RuntimeError(f"expected object, got {type(value).__name__}")


def as_list(value: object) -> list[object]:
    if isinstance(value, list):
        return cast(list[object], value)
    raise RuntimeError(f"expected list, got {type(value).__name__}")


def as_str(value: object) -> str:
    if isinstance(value, str):
        return value
    raise RuntimeError(f"expected string, got {type(value).__name__}")


def author_login(value: object) -> str:
    if value is None:
        return ""
    return as_str(as_dict(value).get("login", ""))


def is_bot_author(value: object) -> bool:
    """True iff the GraphQL actor node is a Bot (`__typename == "Bot"`).

    Identity must not rest on the login string alone: a non-bot account with a colliding
    login would otherwise satisfy the gate. The author selections request `__typename`.
    """
    if value is None:
        return False
    return as_str(as_dict(value).get("__typename", "")) == "Bot"


def raise_for_graphql_errors(payload: object) -> None:
    root = as_dict(payload)
    errors = root.get("errors")
    if errors:
        raise RuntimeError(f"GitHub GraphQL errors: {errors}")


def pull_request_from_payload(payload: object) -> dict[str, object]:
    root = as_dict(payload)
    data = as_dict(root.get("data", {}))
    repository = as_dict(data.get("repository", {}))
    return as_dict(repository.get("pullRequest", {}))


def head_sha_from_pull_request(pull_request: dict[str, object]) -> str:
    return as_str(pull_request.get("headRefOid", ""))


def head_sha_from_payload(payload: object) -> str:
    return head_sha_from_pull_request(pull_request_from_payload(payload))


def reviews_from_pull_request(pull_request: dict[str, object]) -> list[Review]:
    reviews_payload = as_dict(pull_request.get("reviews", {}))
    nodes = as_list(reviews_payload.get("nodes", []))
    reviews: list[Review] = []
    for node in nodes:
        review = as_dict(node)
        commit = review.get("commit")
        commit_oid = as_str(as_dict(commit).get("oid", "")) if commit is not None else None
        reviews.append(
            Review(
                author=author_login(review.get("author")),
                state=as_str(review.get("state", "")),
                commit_oid=commit_oid,
                author_is_bot=is_bot_author(review.get("author")),
            )
        )
    return reviews


def reviews_from_payload(payload: object) -> list[Review]:
    return reviews_from_pull_request(pull_request_from_payload(payload))


def comments_from_pull_request(pull_request: dict[str, object]) -> list[ReviewComment]:
    comments_payload = as_dict(pull_request.get("comments", {}))
    nodes = as_list(comments_payload.get("nodes", []))
    comments: list[ReviewComment] = []
    for node in nodes:
        comment = as_dict(node)
        comments.append(
            ReviewComment(
                author=author_login(comment.get("author")),
                body=as_str(comment.get("body", "")),
                author_is_bot=is_bot_author(comment.get("author")),
            )
        )
    return comments


def comments_from_payload(payload: object) -> list[ReviewComment]:
    return comments_from_pull_request(pull_request_from_payload(payload))


def reactions_from_payload(payload: object) -> list[Reaction]:
    pull_request = pull_request_from_payload(payload)
    reactions_payload = as_dict(pull_request.get("reactions", {}))
    nodes = as_list(reactions_payload.get("nodes", []))
    reactions: list[Reaction] = []
    for node in nodes:
        reaction = as_dict(node)
        reactions.append(
            Reaction(
                author=author_login(reaction.get("user")),
                content=as_str(reaction.get("content", "")),
                author_is_bot=is_bot_author(reaction.get("user")),
            )
        )
    return reactions


def review_page_from_payload(payload: object) -> ReviewPage:
    pull_request = pull_request_from_payload(payload)
    reviews_payload = as_dict(pull_request.get("reviews", {}))
    page_info = as_dict(reviews_payload.get("pageInfo", {}))
    return ReviewPage(
        head_sha=head_sha_from_pull_request(pull_request),
        reviews=reviews_from_pull_request(pull_request),
        has_previous_page=bool(page_info.get("hasPreviousPage")),
        start_cursor=(as_str(page_info["startCursor"]) if page_info.get("startCursor") else None),
    )


def comment_page_from_payload(payload: object) -> CommentPage:
    pull_request = pull_request_from_payload(payload)
    comments_payload = as_dict(pull_request.get("comments", {}))
    page_info = as_dict(comments_payload.get("pageInfo", {}))
    return CommentPage(
        head_sha=head_sha_from_pull_request(pull_request),
        comments=comments_from_pull_request(pull_request),
        has_previous_page=bool(page_info.get("hasPreviousPage")),
        start_cursor=(as_str(page_info["startCursor"]) if page_info.get("startCursor") else None),
    )


def normalize_login(login: str) -> str:
    return login.removesuffix("[bot]")


def reviewer_login_matches(author: str, reviewer_login: str) -> bool:
    return normalize_login(author) == normalize_login(reviewer_login)


def latest_head_review_state(
    reviews: list[Review], reviewer_login: str, head_sha: str
) -> str | None:
    """State of the MOST RECENT head-bound Codex review, or None if there is none.

    GitHub returns review nodes oldest-first within a page, so the last matching node is
    the latest. The author must be the Codex *bot* (a colliding non-bot login does not
    count — see is_bot_author). Callers implement latest-review-wins with this: a
    CHANGES_REQUESTED here vetoes an older COMMENTED/APPROVED on the same head.
    """
    latest: str | None = None
    for review in reviews:
        if (
            review.author_is_bot
            and reviewer_login_matches(review.author, reviewer_login)
            and review.commit_oid == head_sha
        ):
            latest = review.state
    return latest


def has_required_review(reviews: list[Review], reviewer_login: str, head_sha: str) -> bool:
    """Review-object pass path: the latest head-bound Codex review is APPROVED/COMMENTED.

    Returns False when the latest such review is CHANGES_REQUESTED (veto) or when there is
    no head-bound Codex *bot* review at all.
    """
    return latest_head_review_state(reviews, reviewer_login, head_sha) in SUBMITTED_STATES


def comment_reviews_head(
    body: str, head_sha: str, resolve_commit: CommitResolver | None = None
) -> bool:
    head = head_sha.casefold()
    for match in REVIEWED_COMMIT_PATTERN.finditer(body):
        reviewed_commit = match.group(1).casefold()
        if reviewed_commit == head:
            return True
        if not head.startswith(reviewed_commit):
            continue
        if resolve_commit is None:
            continue
        resolved_commit = resolve_commit(reviewed_commit)
        if resolved_commit is not None and resolved_commit.casefold() == head:
            return True
    return False


def comment_is_clean_review(body: str) -> bool:
    return bool(CLEAN_REVIEW_PATTERN.search(body))


def has_required_review_comment(
    comments: list[ReviewComment],
    reviewer_login: str,
    head_sha: str,
    resolve_commit: CommitResolver | None = None,
) -> bool:
    return any(
        comment.author_is_bot
        and reviewer_login_matches(comment.author, reviewer_login)
        and comment_is_clean_review(comment.body)
        and comment_reviews_head(comment.body, head_sha, resolve_commit)
        for comment in comments
    )


def short(sha: str) -> str:
    return sha[:7] if sha else "(unknown)"


def reviewed_commit_shas(body: str) -> set[str]:
    return {match.group(1) for match in REVIEWED_COMMIT_PATTERN.finditer(body)}


def classify_failure(
    reviews: list[Review],
    comments: list[ReviewComment],
    reactions: list[Reaction],
    reviewer_login: str,
    head_sha: str,
) -> tuple[str, str]:
    """Classify why the gate did not pass. Caller has already established NO pass exists.

    Returns (state, message). State is one of STALE, CHANGES_REQUESTED, REACTION_ONLY, NONE.
    This is diagnostics only — it never makes the gate pass.
    """
    codex_reviews = [r for r in reviews if reviewer_login_matches(r.author, reviewer_login)]

    # CHANGES_REQUESTED at head: codex reviewed THIS commit and asked for changes.
    if any(r.commit_oid == head_sha and r.state == "CHANGES_REQUESTED" for r in codex_reviews):
        return (
            "CHANGES_REQUESTED",
            f"{reviewer_login} requested changes at the current head ({short(head_sha)}). "
            "Triage the findings (pr-review-journal skill); the gate stays red until a clean "
            "review lands on head.",
        )

    # STALE: codex reviewed/cleared an EARLIER commit but not head. (Any reviewed SHA reaching
    # here is non-head by construction — a head match would already have passed.)
    reviewed: set[str] = {
        r.commit_oid for r in codex_reviews if r.commit_oid and r.state in SUBMITTED_STATES
    }
    for comment in comments:
        if reviewer_login_matches(comment.author, reviewer_login) and comment_is_clean_review(
            comment.body
        ):
            reviewed |= reviewed_commit_shas(comment.body)
    if reviewed:
        shas = ", ".join(short(s) for s in sorted(reviewed))
        return (
            "STALE",
            f"{reviewer_login} reviewed an earlier commit ({shas}), not the current head "
            f"({short(head_sha)}). The hosted connector does not re-review on push "
            "automatically — re-trigger with `@codex review`.",
        )

    # REACTION_ONLY: codex left a reaction but no commit-bound review (the bare-thumbs-up case).
    codex_reactions = sorted(
        {r.content for r in reactions if reviewer_login_matches(r.author, reviewer_login)}
    )
    if codex_reactions:
        emojis = ", ".join(REACTION_EMOJI.get(c, c) for c in codex_reactions)
        return (
            "REACTION_ONLY",
            f"{reviewer_login} reacted ({emojis}) but posted no commit-bound review at head "
            f"({short(head_sha)}). A reaction is not tied to a commit, so it cannot satisfy the "
            "gate — re-trigger `@codex review` for a hard pass.",
        )

    # NONE: nothing the gate can honor. Distinguish "codex never engaged" from "codex engaged,
    # but not with a commit-bound artifact at head" — the old message asserted the former
    # unconditionally, over-claiming whenever a non-qualifying review or comment existed
    # (a DISMISSED review, an old CHANGES_REQUESTED, or a non-clean comment all reach here).
    codex_comments = [c for c in comments if reviewer_login_matches(c.author, reviewer_login)]
    if codex_reviews or codex_comments:
        return (
            "NONE",
            f"{reviewer_login} has engaged on this PR, but with no commit-bound review, "
            f"clean-review comment, or reaction at head ({short(head_sha)}). Re-trigger "
            "`@codex review` for an artifact the gate can verify.",
        )
    return (
        "NONE",
        f"No {reviewer_login} review, comment, or reaction found on this PR. Trigger "
        "`@codex review`, or enable Automatic reviews in Codex settings.",
    )


def graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
    body = json.dumps({"query": query, "variables": variables}).encode("utf-8")
    request = urllib.request.Request(
        "https://api.github.com/graphql",
        data=body,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            payload = json.loads(response.read().decode("utf-8"))
            raise_for_graphql_errors(payload)
            return payload
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"GitHub GraphQL request failed: {detail}") from error
    except urllib.error.URLError as error:
        raise RuntimeError(f"GitHub GraphQL request failed: {error}") from error


def rest_request(token: str, path: str) -> object:
    request = urllib.request.Request(
        f"https://api.github.com{path}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"GitHub REST request failed: {detail}") from error
    except urllib.error.URLError as error:
        raise RuntimeError(f"GitHub REST request failed: {error}") from error


def commit_oid_for_ref(token: str, repository: str, ref: str) -> str | None:
    try:
        payload = rest_request(token, f"/repos/{repository}/commits/{ref}")
    except RuntimeError:
        return None
    return as_str(as_dict(payload).get("sha", ""))


REACTIONS_QUERY = """
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reactions(first: 100) {
        nodes {
          content
          user { login __typename }
        }
      }
    }
  }
}
"""


def fetch_reactions(token: str, owner: str, repo: str, number: int) -> list[Reaction]:
    payload = graphql_request(
        token, REACTIONS_QUERY, {"owner": owner, "repo": repo, "number": number}
    )
    return reactions_from_payload(payload)


def main() -> int:
    token = os.environ.get("GITHUB_TOKEN", "")
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    pr_number = os.environ.get("PR_NUMBER", "")
    head_sha = os.environ.get("HEAD_SHA", "")
    reviewer_login = os.environ.get("CODEX_REVIEWER_LOGIN", "chatgpt-codex-connector")

    missing = [
        name
        for name, value in {
            "GITHUB_TOKEN": token,
            "GITHUB_REPOSITORY": repository,
            "PR_NUMBER": pr_number,
        }.items()
        if not value
    ]
    if missing:
        print(f"missing required env vars: {', '.join(missing)}", file=sys.stderr)
        return 1

    try:
        owner, repo = repository.split("/", 1)
        number = int(pr_number)
    except ValueError:
        print("invalid GITHUB_REPOSITORY or PR_NUMBER", file=sys.stderr)
        return 1

    reviews_query = """
    query($owner: String!, $repo: String!, $number: Int!, $before: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          headRefOid
          reviews(last: 100, before: $before) {
            pageInfo {
              hasPreviousPage
              startCursor
            }
            nodes {
              author { login __typename }
              state
              commit { oid }
            }
          }
        }
      }
    }
    """
    comments_query = """
    query($owner: String!, $repo: String!, $number: Int!, $before: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          headRefOid
          comments(last: 100, before: $before) {
            pageInfo {
              hasPreviousPage
              startCursor
            }
            nodes {
              author { login __typename }
              body
            }
          }
        }
      }
    }
    """

    all_reviews: list[Review] = []
    all_comments: list[ReviewComment] = []
    current_head_sha = head_sha

    review_before: str | None = None
    try:
        for _ in range(MAX_PAGES):
            payload = graphql_request(
                token,
                reviews_query,
                {"owner": owner, "repo": repo, "number": number, "before": review_before},
            )
            review_page = review_page_from_payload(payload)
            current_head_sha = head_sha or review_page.head_sha
            if not current_head_sha:
                print("codex review: missing PR head sha", file=sys.stderr)
                return 1

            all_reviews.extend(review_page.reviews)
            # Latest-review-wins: pages are fetched newest-first, so the first page that
            # carries a head-bound Codex review holds the latest one. Decide the
            # review-object path on it — pass on APPROVED/COMMENTED, otherwise (e.g. a
            # CHANGES_REQUESTED veto) stop scanning so an older passing review on a
            # subsequent (older) page cannot override the newer veto.
            latest_state = latest_head_review_state(
                review_page.reviews, reviewer_login, current_head_sha
            )
            if latest_state is not None:
                if latest_state in SUBMITTED_STATES:
                    print(f"codex review: found {reviewer_login} review for {current_head_sha}")
                    return 0
                break

            if not review_page.has_previous_page:
                break
            review_before = review_page.start_cursor
            if review_before is None:
                break

        comment_before: str | None = None
        for _ in range(MAX_PAGES):
            payload = graphql_request(
                token,
                comments_query,
                {"owner": owner, "repo": repo, "number": number, "before": comment_before},
            )
            comment_page = comment_page_from_payload(payload)
            current_head_sha = head_sha or comment_page.head_sha
            if not current_head_sha:
                print("codex review: missing PR head sha", file=sys.stderr)
                return 1

            def resolve_commit(ref: str) -> str | None:
                return commit_oid_for_ref(token, repository, ref)

            all_comments.extend(comment_page.comments)
            if has_required_review_comment(
                comment_page.comments, reviewer_login, current_head_sha, resolve_commit
            ):
                print(
                    f"codex review: found {reviewer_login} clean-review comment "
                    f"for {current_head_sha}"
                )
                return 0
            if not comment_page.has_previous_page:
                break
            comment_before = comment_page.start_cursor
            if comment_before is None:
                break

        reactions = fetch_reactions(token, owner, repo, number)
    except RuntimeError as error:
        print(f"codex review: {error}", file=sys.stderr)
        return 1

    state, detail = classify_failure(
        all_reviews, all_comments, reactions, reviewer_login, current_head_sha
    )
    print(f"codex review: NOT SATISFIED [{state}] — {detail}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
