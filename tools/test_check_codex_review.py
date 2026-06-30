"""Tests for check_codex_review (stdlib unittest; no pip deps).

Ported from lectern's pytest suite and adapted to unittest, plus new tests for the
sophotron failure-taxonomy delta (classify_failure + the REACTION_ONLY main path).
Run: python3 -m unittest discover -s tools -p 'test_*.py'
"""

from __future__ import annotations

import contextlib
import io
import os
import sys
import unittest
from typing import Any
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import check_codex_review  # noqa: E402

Review = check_codex_review.Review
ReviewComment = check_codex_review.ReviewComment
Reaction = check_codex_review.Reaction
classify_failure = check_codex_review.classify_failure
comment_reviews_head = check_codex_review.comment_reviews_head
comments_from_payload = check_codex_review.comments_from_payload
has_required_review = check_codex_review.has_required_review
has_required_review_comment = check_codex_review.has_required_review_comment
reviews_from_payload = check_codex_review.reviews_from_payload


def payload(
    review_nodes: list[dict[str, Any]],
    comment_nodes: list[dict[str, Any]] | None = None,
    reaction_nodes: list[dict[str, Any]] | None = None,
    *,
    head_sha: str = "abc123456789",
    has_previous_page: bool = False,
    start_cursor: str | None = "cursor-0",
    comment_has_previous_page: bool = False,
    comment_start_cursor: str | None = "comment-cursor-0",
) -> dict[str, Any]:
    return {
        "data": {
            "repository": {
                "pullRequest": {
                    "headRefOid": head_sha,
                    "reviews": {
                        "pageInfo": {
                            "hasPreviousPage": has_previous_page,
                            "startCursor": start_cursor,
                        },
                        "nodes": review_nodes,
                    },
                    "comments": {
                        "pageInfo": {
                            "hasPreviousPage": comment_has_previous_page,
                            "startCursor": comment_start_cursor,
                        },
                        "nodes": comment_nodes or [],
                    },
                    "reactions": {"nodes": reaction_nodes or []},
                }
            }
        }
    }


def review_node(
    author: str | None = "chatgpt-codex-connector",
    state: str = "COMMENTED",
    commit_oid: str | None = "abc123",
    typename: str = "Bot",
) -> dict[str, Any]:
    return {
        "author": {"login": author, "__typename": typename} if author is not None else None,
        "state": state,
        "commit": {"oid": commit_oid} if commit_oid is not None else None,
    }


def comment_node(
    body: str,
    author: str | None = "chatgpt-codex-connector[bot]",
    typename: str = "Bot",
) -> dict[str, Any]:
    author_obj = {"login": author, "__typename": typename} if author is not None else None
    return {"author": author_obj, "body": body}


def reaction_node(
    content: str, author: str = "chatgpt-codex-connector", typename: str = "Bot"
) -> dict[str, Any]:
    return {"content": content, "user": {"login": author, "__typename": typename}}


def clean_review_body(commit: str) -> str:
    return f"Codex Review: Didn't find any major issues.\n\nReviewed commit: `{commit}`"


def markdown_clean_review_body(commit: str) -> str:
    return (
        "Codex Review: Didn't find any major issues. Chef's kiss.\n\n"
        f"**Reviewed commit:** `{commit}`"
    )


def resolve_to_head(ref: str) -> str | None:
    del ref
    return "abc123456789"


def base_env(**overrides: str) -> dict[str, str]:
    env = {
        "GITHUB_TOKEN": "token",
        "GITHUB_REPOSITORY": "loganrooks/sophotron",
        "PR_NUMBER": "18",
        "HEAD_SHA": "abc123456789",
    }
    env.update(overrides)
    return env


class PureFunctionTests(unittest.TestCase):
    def test_review_on_current_head_passes(self) -> None:
        reviews = [Review("chatgpt-codex-connector", "COMMENTED", "abc123", author_is_bot=True)]
        self.assertTrue(has_required_review(reviews, "chatgpt-codex-connector", "abc123"))

    def test_review_on_old_head_fails(self) -> None:
        reviews = [Review("chatgpt-codex-connector", "COMMENTED", "old123", author_is_bot=True)]
        self.assertFalse(has_required_review(reviews, "chatgpt-codex-connector", "abc123"))

    def test_review_from_bot_suffix_passes(self) -> None:
        reviews = [Review("chatgpt-codex-connector[bot]", "COMMENTED", "abc123", author_is_bot=True)]
        self.assertTrue(has_required_review(reviews, "chatgpt-codex-connector", "abc123"))

    def test_changes_requested_does_not_pass(self) -> None:
        reviews = [
            Review("chatgpt-codex-connector", "CHANGES_REQUESTED", "abc123", author_is_bot=True)
        ]
        self.assertFalse(has_required_review(reviews, "chatgpt-codex-connector", "abc123"))

    def test_non_bot_author_with_matching_login_does_not_pass(self) -> None:
        # Fix #3: identity must not rest on the login string alone. A non-bot account
        # (author_is_bot False) with a colliding login does NOT satisfy the gate.
        reviews = [Review("chatgpt-codex-connector", "COMMENTED", "abc123", author_is_bot=False)]
        self.assertFalse(has_required_review(reviews, "chatgpt-codex-connector", "abc123"))

    def test_latest_changes_requested_vetoes_earlier_commented(self) -> None:
        # Fix #2: same head, COMMENTED then a NEWER CHANGES_REQUESTED (last = latest).
        reviews = [
            Review("chatgpt-codex-connector", "COMMENTED", "abc123", author_is_bot=True),
            Review("chatgpt-codex-connector", "CHANGES_REQUESTED", "abc123", author_is_bot=True),
        ]
        self.assertFalse(has_required_review(reviews, "chatgpt-codex-connector", "abc123"))

    def test_latest_commented_overrides_earlier_changes_requested(self) -> None:
        # Fix #2: same head, CHANGES_REQUESTED then a NEWER COMMENTED -> latest-wins pass.
        reviews = [
            Review("chatgpt-codex-connector", "CHANGES_REQUESTED", "abc123", author_is_bot=True),
            Review("chatgpt-codex-connector", "COMMENTED", "abc123", author_is_bot=True),
        ]
        self.assertTrue(has_required_review(reviews, "chatgpt-codex-connector", "abc123"))

    def test_clean_review_comment_on_current_head_passes_with_resolver(self) -> None:
        comments = [
            ReviewComment(
                "chatgpt-codex-connector[bot]",
                markdown_clean_review_body("abc1234"),
                author_is_bot=True,
            )
        ]
        self.assertTrue(
            has_required_review_comment(
                comments, "chatgpt-codex-connector", "abc123456789", resolve_to_head
            )
        )

    def test_clean_review_comment_requires_unambiguous_prefix(self) -> None:
        def resolve_to_different_commit(ref: str) -> str:
            del ref
            return "abc1234different"

        self.assertFalse(comment_reviews_head(markdown_clean_review_body("abc1234"), "abc123456789"))
        self.assertFalse(
            comment_reviews_head(
                markdown_clean_review_body("abc1234"),
                "abc123456789",
                resolve_to_different_commit,
            )
        )

    def test_clean_review_comment_accepts_full_head_without_resolver(self) -> None:
        self.assertTrue(comment_reviews_head(clean_review_body("abc123456789"), "abc123456789"))

    def test_clean_review_comment_on_old_head_fails(self) -> None:
        comments = [
            ReviewComment(
                "chatgpt-codex-connector[bot]", clean_review_body("old1234"), author_is_bot=True
            )
        ]
        self.assertFalse(
            has_required_review_comment(
                comments, "chatgpt-codex-connector", "abc123456789", resolve_to_head
            )
        )

    def test_clean_review_comment_requires_connector_author(self) -> None:
        comments = [
            ReviewComment("loganrooks", clean_review_body("abc123456789"), author_is_bot=True)
        ]
        self.assertFalse(
            has_required_review_comment(comments, "chatgpt-codex-connector", "abc123456789")
        )

    def test_clean_review_comment_requires_bot_author(self) -> None:
        # Fix #3: a clean comment with the right login but a non-bot author does not pass.
        comments = [
            ReviewComment(
                "chatgpt-codex-connector",
                clean_review_body("abc123456789"),
                author_is_bot=False,
            )
        ]
        self.assertFalse(
            has_required_review_comment(comments, "chatgpt-codex-connector", "abc123456789")
        )

    def test_clean_review_comment_requires_reviewed_commit_line(self) -> None:
        self.assertFalse(comment_reviews_head("Codex Review: all clear", "abc123456789"))

    def test_clean_review_comment_requires_clean_review_marker(self) -> None:
        comments = [
            ReviewComment(
                "chatgpt-codex-connector",
                "Found issues.\n\nReviewed commit: `abc123456789`",
                author_is_bot=True,
            )
        ]
        self.assertFalse(
            has_required_review_comment(comments, "chatgpt-codex-connector", "abc123456789")
        )

    def test_reviews_from_payload_parses_review_nodes(self) -> None:
        reviews = reviews_from_payload(payload([review_node()]))
        self.assertEqual(
            reviews, [Review("chatgpt-codex-connector", "COMMENTED", "abc123", author_is_bot=True)]
        )

    def test_reviews_from_payload_sets_author_is_bot_false_for_user_typename(self) -> None:
        # Fix #3: __typename other than "Bot" -> author_is_bot False -> gate not satisfied.
        reviews = reviews_from_payload(payload([review_node(typename="User")]))
        self.assertEqual(
            reviews, [Review("chatgpt-codex-connector", "COMMENTED", "abc123", author_is_bot=False)]
        )
        self.assertFalse(has_required_review(reviews, "chatgpt-codex-connector", "abc123"))

    def test_reviews_from_payload_treats_null_author_as_non_match(self) -> None:
        reviews = reviews_from_payload(payload([review_node(author=None)]))
        self.assertEqual(reviews, [Review("", "COMMENTED", "abc123")])

    def test_comments_from_payload_parses_comment_nodes(self) -> None:
        comments = comments_from_payload(payload([], [comment_node(clean_review_body("abc1234"))]))
        self.assertEqual(
            comments,
            [
                ReviewComment(
                    "chatgpt-codex-connector[bot]",
                    clean_review_body("abc1234"),
                    author_is_bot=True,
                )
            ],
        )

    def test_comments_from_payload_treats_null_author_as_non_match(self) -> None:
        comments = comments_from_payload(payload([], [comment_node("body", author=None)]))
        self.assertEqual(comments, [ReviewComment("", "body")])


class ClassifyFailureTests(unittest.TestCase):
    """The sophotron delta: name the failure state and the action that clears it."""

    HEAD = "abc123456789"

    def test_changes_requested_at_head(self) -> None:
        reviews = [Review("chatgpt-codex-connector", "CHANGES_REQUESTED", self.HEAD)]
        state, _ = classify_failure(reviews, [], [], "chatgpt-codex-connector", self.HEAD)
        self.assertEqual(state, "CHANGES_REQUESTED")

    def test_stale_from_review_on_old_sha(self) -> None:
        reviews = [Review("chatgpt-codex-connector", "COMMENTED", "deadbee1")]
        state, msg = classify_failure(reviews, [], [], "chatgpt-codex-connector", self.HEAD)
        self.assertEqual(state, "STALE")
        self.assertIn("deadbee", msg)

    def test_stale_from_clean_comment_on_old_sha(self) -> None:
        comments = [ReviewComment("chatgpt-codex-connector[bot]", clean_review_body("deadbeef"))]
        state, _ = classify_failure([], comments, [], "chatgpt-codex-connector", self.HEAD)
        self.assertEqual(state, "STALE")

    def test_reaction_only(self) -> None:
        reactions = [Reaction("chatgpt-codex-connector", "THUMBS_UP")]
        state, msg = classify_failure([], [], reactions, "chatgpt-codex-connector", self.HEAD)
        self.assertEqual(state, "REACTION_ONLY")
        self.assertIn("\U0001f44d", msg)  # 👍

    def test_none_when_no_codex_activity(self) -> None:
        # A human reaction must not count as codex engagement.
        reactions = [Reaction("loganrooks", "THUMBS_UP")]
        state, _ = classify_failure([], [], reactions, "chatgpt-codex-connector", self.HEAD)
        self.assertEqual(state, "NONE")

    def test_changes_requested_takes_priority_over_reaction(self) -> None:
        reviews = [Review("chatgpt-codex-connector", "CHANGES_REQUESTED", self.HEAD)]
        reactions = [Reaction("chatgpt-codex-connector", "THUMBS_UP")]
        state, _ = classify_failure(reviews, [], reactions, "chatgpt-codex-connector", self.HEAD)
        self.assertEqual(state, "CHANGES_REQUESTED")

    def test_stale_takes_priority_over_reaction(self) -> None:
        # A stale (commit-bound, earlier-SHA) review outranks a bare reaction: the more specific
        # diagnosis wins so the message names the re-trigger fix, not just "it reacted".
        reviews = [Review("chatgpt-codex-connector", "COMMENTED", "deadbee1")]
        reactions = [Reaction("chatgpt-codex-connector", "THUMBS_UP")]
        state, _ = classify_failure(reviews, [], reactions, "chatgpt-codex-connector", self.HEAD)
        self.assertEqual(state, "STALE")

    def test_changes_requested_at_head_takes_priority_over_stale(self) -> None:
        # Changes requested at head is the most actionable state; an additional stale review on an
        # older SHA must not mask it.
        reviews = [
            Review("chatgpt-codex-connector", "CHANGES_REQUESTED", self.HEAD),
            Review("chatgpt-codex-connector", "COMMENTED", "deadbee1"),
        ]
        state, _ = classify_failure(reviews, [], [], "chatgpt-codex-connector", self.HEAD)
        self.assertEqual(state, "CHANGES_REQUESTED")

    def test_none_acknowledges_nonqualifying_codex_activity(self) -> None:
        # A non-clean codex comment is not a pass, not stale, not a reaction -> state is NONE, but
        # the message must not claim codex never engaged (the over-claim the old text made).
        comments = [ReviewComment("chatgpt-codex-connector", "A few things to consider.")]
        state, msg = classify_failure([], comments, [], "chatgpt-codex-connector", self.HEAD)
        self.assertEqual(state, "NONE")
        self.assertIn("has engaged", msg)
        self.assertNotIn("No chatgpt-codex-connector review, comment, or reaction found", msg)


class MainTests(unittest.TestCase):
    def test_main_accepts_paginated_review(self) -> None:
        before_values: list[object] = []

        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token, query
            before_values.append(variables["before"])
            if variables["before"] is None:
                return payload([], has_previous_page=True, start_cursor="cursor-1")
            return payload([review_node()])

        with mock.patch.dict(os.environ, base_env(HEAD_SHA="abc123"), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                self.assertEqual(check_codex_review.main(), 0)
        self.assertEqual(before_values, [None, "cursor-1"])

    def test_main_accepts_clean_review_comment(self) -> None:
        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token, query, variables
            return payload([], [comment_node(markdown_clean_review_body("abc1234"))])

        def fake_commit_oid_for_ref(token: str, repository: str, ref: str) -> str:
            del token, repository, ref
            return "abc123456789"

        with mock.patch.dict(os.environ, base_env(), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                with mock.patch.object(
                    check_codex_review, "commit_oid_for_ref", fake_commit_oid_for_ref
                ):
                    self.assertEqual(check_codex_review.main(), 0)

    def test_main_paginates_clean_review_comments(self) -> None:
        before_values: list[object] = []

        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token
            if "reviews(last: 100" in query:
                return payload([])
            before_values.append(variables["before"])
            if variables["before"] is None:
                return payload(
                    [],
                    comment_has_previous_page=True,
                    comment_start_cursor="comment-cursor-1",
                )
            return payload([], [comment_node(markdown_clean_review_body("abc1234"))])

        def fake_commit_oid_for_ref(token: str, repository: str, ref: str) -> str:
            del token, repository, ref
            return "abc123456789"

        with mock.patch.dict(os.environ, base_env(), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                with mock.patch.object(
                    check_codex_review, "commit_oid_for_ref", fake_commit_oid_for_ref
                ):
                    self.assertEqual(check_codex_review.main(), 0)
        self.assertEqual(before_values, [None, "comment-cursor-1"])

    def test_main_uses_pr_head_when_env_head_sha_is_missing(self) -> None:
        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token, query, variables
            return payload([review_node(commit_oid="abc123456789")])

        env = base_env()
        env.pop("HEAD_SHA")
        with mock.patch.dict(os.environ, env, clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                self.assertEqual(check_codex_review.main(), 0)

    def test_main_fails_stale_with_taxonomy_message(self) -> None:
        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token, variables
            if "reactions(first" in query:
                return payload([], [], [])
            # reviews + comments both empty for head, but a stale clean comment exists
            if "comments(last" in query:
                return payload([], [comment_node(clean_review_body("deadbeef"))])
            return payload([])

        stderr = io.StringIO()
        with mock.patch.dict(os.environ, base_env(), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                with contextlib.redirect_stderr(stderr):
                    self.assertEqual(check_codex_review.main(), 1)
        self.assertIn("[STALE]", stderr.getvalue())

    def test_main_fails_reaction_only_with_taxonomy_message(self) -> None:
        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token, variables
            if "reactions(first" in query:
                return payload([], [], [reaction_node("THUMBS_UP")])
            return payload([])

        stderr = io.StringIO()
        with mock.patch.dict(os.environ, base_env(), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                with contextlib.redirect_stderr(stderr):
                    self.assertEqual(check_codex_review.main(), 1)
        self.assertIn("[REACTION_ONLY]", stderr.getvalue())

    def test_main_fails_none_when_no_activity(self) -> None:
        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token, query, variables
            return payload([], [], [])

        stderr = io.StringIO()
        with mock.patch.dict(os.environ, base_env(), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                with contextlib.redirect_stderr(stderr):
                    self.assertEqual(check_codex_review.main(), 1)
        self.assertIn("[NONE]", stderr.getvalue())

    def test_main_fails_when_newer_changes_requested_at_head(self) -> None:
        # Fix #2 (i): one page, COMMENTED then a NEWER CHANGES_REQUESTED at head. The
        # latest-wins veto fails the gate and classify_failure names CHANGES_REQUESTED.
        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token, variables
            if "reactions(first" in query:
                return payload([], [], [])
            if "comments(last" in query:
                return payload([])
            return payload(
                [
                    review_node(state="COMMENTED", commit_oid="abc123456789"),
                    review_node(state="CHANGES_REQUESTED", commit_oid="abc123456789"),
                ]
            )

        stderr = io.StringIO()
        with mock.patch.dict(os.environ, base_env(), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                with contextlib.redirect_stderr(stderr):
                    self.assertEqual(check_codex_review.main(), 1)
        self.assertIn("[CHANGES_REQUESTED]", stderr.getvalue())

    def test_main_passes_when_newer_commented_supersedes_changes_requested(self) -> None:
        # Fix #2 (ii): one page, CHANGES_REQUESTED then a NEWER COMMENTED at head -> pass.
        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token, query, variables
            return payload(
                [
                    review_node(state="CHANGES_REQUESTED", commit_oid="abc123456789"),
                    review_node(state="COMMENTED", commit_oid="abc123456789"),
                ]
            )

        with mock.patch.dict(os.environ, base_env(), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                self.assertEqual(check_codex_review.main(), 0)

    def test_main_pagination_veto_newer_changes_requested_on_earlier_page(self) -> None:
        # Fix #2 (iii): the NEWER CHANGES_REQUESTED is on the earlier-fetched (newest)
        # page; the older COMMENTED is on a later page. The gate must FAIL and must NOT
        # early-return on the older passing review.
        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token
            if "reactions(first" in query:
                return payload([], [], [])
            if "comments(last" in query:
                return payload([])
            if variables["before"] is None:
                return payload(
                    [review_node(state="CHANGES_REQUESTED", commit_oid="abc123456789")],
                    has_previous_page=True,
                    start_cursor="cursor-1",
                )
            return payload([review_node(state="COMMENTED", commit_oid="abc123456789")])

        stderr = io.StringIO()
        with mock.patch.dict(os.environ, base_env(), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                with contextlib.redirect_stderr(stderr):
                    self.assertEqual(check_codex_review.main(), 1)
        self.assertIn("[CHANGES_REQUESTED]", stderr.getvalue())

    def test_main_caps_runaway_pagination(self) -> None:
        # Fix #4: a non-advancing cursor with hasPreviousPage=True must not loop forever.
        # Both review and comment loops cap at MAX_PAGES; the call count proves termination.
        calls = {"n": 0}

        def fake_graphql_request(token: str, query: str, variables: dict[str, object]) -> object:
            del token, variables
            calls["n"] += 1
            if "reactions(first" in query:
                return payload([], [], [])
            if "comments(last" in query:
                return payload(
                    [], comment_has_previous_page=True, comment_start_cursor="stuck"
                )
            return payload([], has_previous_page=True, start_cursor="stuck")

        with mock.patch.dict(os.environ, base_env(), clear=True):
            with mock.patch.object(check_codex_review, "graphql_request", fake_graphql_request):
                with contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(check_codex_review.main(), 1)
        self.assertLessEqual(calls["n"], 2 * check_codex_review.MAX_PAGES + 1)


if __name__ == "__main__":
    unittest.main()
