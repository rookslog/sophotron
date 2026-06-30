"""Tests for refresh_codex_review_check (stdlib unittest; no pip deps).

Run: python3 -m unittest discover -s tools -p 'test_*.py'
"""

from __future__ import annotations

import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import check_codex_review  # noqa: E402
import refresh_codex_review_check as refresh  # noqa: E402

WorkflowRun = refresh.WorkflowRun
WorkflowJob = refresh.WorkflowJob


def run(
    *,
    head_sha: str = "abc123",
    event: str = "pull_request",
    status: str = "completed",
    conclusion: str | None = "failure",
    run_id: int = 1,
    created_at: str = "2026-06-21T00:00:00Z",
) -> WorkflowRun:
    return WorkflowRun(
        run_id=run_id,
        event=event,
        head_sha=head_sha,
        status=status,
        conclusion=conclusion,
        created_at=created_at,
    )


def job(
    job_id: int = 1,
    *,
    name: str = "codex review",
    status: str = "completed",
    conclusion: str | None = "failure",
) -> WorkflowJob:
    return WorkflowJob(job_id=job_id, name=name, status=status, conclusion=conclusion)


class RerunnableRunsTests(unittest.TestCase):
    def test_keeps_failed_completed_pr_run_on_head(self) -> None:
        runs = [run()]
        self.assertEqual(refresh.rerunnable_runs(runs, "abc123", {"pull_request"}), runs)

    def test_drops_run_on_other_head(self) -> None:
        runs = [run(head_sha="other")]
        self.assertEqual(refresh.rerunnable_runs(runs, "abc123", {"pull_request"}), [])

    def test_drops_non_failure_conclusion(self) -> None:
        runs = [run(conclusion="success")]
        self.assertEqual(refresh.rerunnable_runs(runs, "abc123", {"pull_request"}), [])

    def test_drops_disallowed_event(self) -> None:
        runs = [run(event="schedule")]
        self.assertEqual(refresh.rerunnable_runs(runs, "abc123", {"pull_request"}), [])

    def test_drops_pending_run(self) -> None:
        # An in-progress (not-yet-completed) run must not be re-run — it has not failed yet.
        runs = [run(status="in_progress", conclusion=None)]
        self.assertEqual(refresh.rerunnable_runs(runs, "abc123", {"pull_request"}), [])

    def test_sorts_newest_first(self) -> None:
        older = run(run_id=1, created_at="2026-06-20T00:00:00Z")
        newer = run(run_id=2, created_at="2026-06-21T00:00:00Z")
        result = refresh.rerunnable_runs([older, newer], "abc123", {"pull_request"})
        self.assertEqual([r.run_id for r in result], [2, 1])


class FailedReviewJobsTests(unittest.TestCase):
    def test_keeps_named_failed_job(self) -> None:
        jobs = [WorkflowJob(10, "codex review", "completed", "failure")]
        self.assertEqual(refresh.failed_review_jobs(jobs, "codex review"), jobs)

    def test_drops_other_name(self) -> None:
        jobs = [WorkflowJob(10, "build", "completed", "failure")]
        self.assertEqual(refresh.failed_review_jobs(jobs, "codex review"), [])

    def test_drops_successful_job(self) -> None:
        jobs = [WorkflowJob(10, "codex review", "completed", "success")]
        self.assertEqual(refresh.failed_review_jobs(jobs, "codex review"), [])

    def test_drops_in_progress_job(self) -> None:
        # A job still running (no terminal failure) is not a stale red check to re-run.
        jobs = [WorkflowJob(10, "codex review", "in_progress", None)]
        self.assertEqual(refresh.failed_review_jobs(jobs, "codex review"), [])


class AllowedEventsTests(unittest.TestCase):
    def test_default_when_unset(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(
                refresh.allowed_events_from_env(), set(refresh.DEFAULT_RERUN_EVENTS)
            )

    def test_parses_csv(self) -> None:
        with mock.patch.dict(os.environ, {"CODEX_REVIEW_RERUN_EVENTS": "pull_request, push"}):
            self.assertEqual(refresh.allowed_events_from_env(), {"pull_request", "push"})


class MainShortCircuitTests(unittest.TestCase):
    def test_propagates_red_gate_exit_and_skips_rerun(self) -> None:
        # A non-zero from check_codex_review.main() (a genuinely-red gate OR an error inside
        # it) is propagated, not masked as 0 — masking would hide a real error as a clean
        # no-op (D-017). Either way there is nothing to rerun, so the rerun path is untouched.
        with mock.patch.object(check_codex_review, "main", return_value=1):
            with mock.patch.object(refresh, "pull_request_head_sha") as head_sha:
                with mock.patch.object(refresh, "workflow_runs") as workflow_runs:
                    self.assertEqual(refresh.main(), 1)
        head_sha.assert_not_called()
        workflow_runs.assert_not_called()


class MainRerunTests(unittest.TestCase):
    """The happy path: gate passes, so the stale failed `codex review` jobs get re-run."""

    BASE_ENV = {
        "GITHUB_TOKEN": "token",
        "GITHUB_REPOSITORY": "loganrooks/sophotron",
        "PR_NUMBER": "4",
    }

    def test_reruns_failed_review_jobs_after_verifying(self) -> None:
        calls: list[tuple[str, str, int | None]] = []

        def fake_check() -> int:
            calls.append(("check", "", None))
            return 0

        def fake_head_sha(token: str, repository: str, pr_number: int) -> str:
            calls.append((token, repository, pr_number))
            return "abc123"

        def fake_workflow_runs(
            token: str, repository: str, workflow_id: str, head_sha: str
        ) -> list[WorkflowRun]:
            calls.append((token, f"{repository}:{workflow_id}:{head_sha}", None))
            return [run(run_id=10), run(run_id=11, event="pull_request_review")]

        def fake_workflow_jobs(token: str, repository: str, run_id: int) -> list[WorkflowJob]:
            calls.append((token, f"{repository}:jobs", run_id))
            return [job(run_id * 10, name="verify"), job(run_id * 10 + 1)]

        def fake_rerun_job(token: str, repository: str, job_id: int) -> None:
            calls.append((token, repository, job_id))

        with mock.patch.dict(os.environ, self.BASE_ENV, clear=True):
            with mock.patch.object(check_codex_review, "main", fake_check):
                with mock.patch.object(refresh, "pull_request_head_sha", fake_head_sha):
                    with mock.patch.object(refresh, "workflow_runs", fake_workflow_runs):
                        with mock.patch.object(refresh, "workflow_jobs", fake_workflow_jobs):
                            with mock.patch.object(refresh, "rerun_job", fake_rerun_job):
                                self.assertEqual(refresh.main(), 0)

        self.assertEqual(
            calls,
            [
                ("check", "", None),
                ("token", "loganrooks/sophotron", 4),
                ("token", "loganrooks/sophotron:ci.yml:abc123", None),
                ("token", "loganrooks/sophotron:jobs", 10),
                ("token", "loganrooks/sophotron", 101),
                ("token", "loganrooks/sophotron:jobs", 11),
                ("token", "loganrooks/sophotron", 111),
            ],
        )

    def test_passes_without_rerun_when_no_stale_failed_run(self) -> None:
        reruns: list[int] = []

        def fake_workflow_runs(
            token: str, repository: str, workflow_id: str, head_sha: str
        ) -> list[WorkflowRun]:
            return []  # no failed runs at head -> nothing to refresh

        def fake_rerun_job(token: str, repository: str, job_id: int) -> None:
            reruns.append(job_id)

        with mock.patch.dict(os.environ, self.BASE_ENV, clear=True):
            with mock.patch.object(check_codex_review, "main", return_value=0):
                with mock.patch.object(refresh, "pull_request_head_sha", return_value="abc123"):
                    with mock.patch.object(refresh, "workflow_runs", fake_workflow_runs):
                        with mock.patch.object(refresh, "rerun_job", fake_rerun_job):
                            self.assertEqual(refresh.main(), 0)
        self.assertEqual(reruns, [])


if __name__ == "__main__":
    unittest.main()
