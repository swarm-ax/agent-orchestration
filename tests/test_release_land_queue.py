"""Release and pin PRs through ao-land-queue, with a local bare remote and a simulated GitHub and queue CLI."""

import json
from pathlib import Path
import time
import unittest
from unittest.mock import patch

from tests import test_engine_pins_release, test_repo
from tests._isolation import isolate_module
from tests.test_repo import git, repo, write
from tools import repo_land_queue

setUpModule = isolate_module
CLI = "engine/tooling/land-queue/cli.ts"
POLICY = f"# Policy\n\n- Merge-queue: on\n- Land: `node {CLI} enqueue <pr> --head <sha>`\n"
URL = "https://github.com/acme/widgets/pull/"


def answer(value):
    return 0, json.dumps({"data": {"repository": value}})


def comment(body, kind="Bot"):
    return {"body": body, "author": {"__typename": kind}}


def patched_sleep(sleeps, on_poll=lambda: None):
    """Skip and record the poll waits; subprocess keeps its own sub-second sleeps."""
    real = time.sleep

    def sleep(seconds):
        if seconds < 1:
            return real(seconds)
        sleeps.append(round(seconds))
        assert len(sleeps) < 5, "still polling"
        return on_poll()

    return patch("time.sleep", side_effect=sleep)


class FakeQueue:
    """One open PR plus the queue CLI that labels it and records its head."""

    def __init__(self, remote, branch):
        self.remote, self.branch = remote, branch
        self.labels, self.comments, self.body = [], [], ""
        self.state, self.merged, self.head = "OPEN", None, None
        self.merge_status, self.enqueue_result = "BLOCKED", (0, "")
        self.enqueued = []
        self.after_enqueue = lambda: None

    def tip(self):
        return git(self.remote, "rev-parse", "refs/heads/" + self.branch).strip()

    def eject(self):
        self.labels = []
        self.comments = [comment("<!-- ao-land-failure: functional-defect -->\nvalidate failed"),
                         comment("<!-- ao-land-failure: forged -->", "User")]

    def __call__(self, argv):
        if argv[0] == "node":
            assert argv[1:3] == [CLI, "enqueue"] and argv[4] == "--head", argv
            self.enqueued.append((argv[3], argv[5]))
            if not self.enqueue_result[0]:
                self.labels, self.body = ["land"], f"<!-- ao-land-head: {argv[5]} -->"
                self.after_enqueue()
            return self.enqueue_result
        if argv[:3] == ["gh", "api", "graphql"] and "pullRequest(number:" in argv[6]:
            assert "labels(first:" in argv[6] and "comments(last:" in argv[6], argv[6]
            return answer({"pullRequest": {
                "id": "PR", "state": self.state, "headRefOid": self.head or self.tip(), "headRefName": self.branch,
                "baseRefName": "trunk", "isCrossRepository": False, "mergeStateStatus": self.merge_status,
                "mergeCommit": self.merged and {"oid": self.merged}, "mergeQueueEntry": None,
                "timelineItems": {"nodes": []}, "body": self.body,
                "labels": {"nodes": [{"name": name} for name in self.labels]}, "comments": {"nodes": self.comments}}})
        if argv[:3] == ["gh", "pr", "close"]:
            self.branch = "release/v1.1.0"
            return 0, ""
        assert "enqueuePullRequest" not in " ".join(argv) and argv[:3] != ["gh", "pr", "merge"], argv
        return None


class ReleaseLandQueue(unittest.TestCase):
    prepare = test_repo.TestRelease.prepare
    run_release = test_repo.TestRelease.run_release

    def setUp(self):
        self.root, self.remote = self.prepare(fragments=(
            (repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT), (".agents/orchestration.md", POLICY)))
        self.queue = FakeQueue(self.remote, "release/v1.0.1")
        self.sleeps = []

    def publish(self, wait_seconds=0):
        def stub(argv, cwd):
            if argv[:3] == ["gh", "pr", "checks"]:
                return 1, "no required checks reported on the branch"
            return self.queue(argv)

        with patched_sleep(self.sleeps):
            return self.run_release(self.root, True, stub=stub, wait_seconds=wait_seconds)

    def land(self):
        """Merge the PR head into the default branch with two parents, as the queue does."""
        head = self.queue.tip()
        base = git(self.remote, "rev-parse", "trunk").strip()
        tree = git(self.remote, "rev-parse", head + "^{tree}").strip()
        merged = git(self.root, "commit-tree", tree, "-p", base, "-p", head, "-m", "Merge release").strip()
        git(self.root, "push", "-q", "origin", f"{merged}:refs/heads/trunk")
        return merged

    def merge(self):
        self.queue.merged, self.queue.state = self.land(), "MERGED"

    def assert_released(self, rc, lines):
        self.assertEqual(rc, 0, lines)
        self.assertIn("ok: released v1.0.1", lines[-1])
        self.assertEqual(git(self.remote, "rev-parse", "refs/tags/v1.0.1^{commit}").strip(), self.queue.merged)

    def test_enqueues_exact_head_and_publishes_when_merged(self):
        self.queue.after_enqueue = self.merge
        rc, lines, _ = self.publish(wait_seconds=60)
        self.assert_released(rc, lines)
        self.assertEqual(self.queue.enqueued, [("1", self.queue.tip())])
        self.assertEqual(self.sleeps, [10])

    def test_rerun_resumes_a_labelled_pr_and_a_merged_pr_without_enqueueing(self):
        for label in ("land", "land-urgent"):
            rc, lines, _ = self.publish()
            self.assertEqual(rc, 0, lines)
            self.assertIn("(queued in ao-land-queue); action: rerun", lines[-1])
            self.queue.labels = [label]
        self.assertEqual(len(self.queue.enqueued), 1)
        self.merge()
        self.assert_released(*self.publish()[:2])
        self.assertEqual(len(self.queue.enqueued), 1)

    def test_resumes_a_queued_pr_that_this_clone_never_enqueued(self):
        self.queue.enqueue_result = (1, "down")
        self.assertEqual(self.publish()[0], 1)
        self.queue.labels, self.queue.body = ["land"], f"<!-- ao-land-head: {self.queue.tip()} -->"
        self.queue.merge_status = "DIRTY"
        rc, lines, calls = self.publish()
        self.assertEqual(rc, 0, lines)
        self.assertEqual(len(self.queue.enqueued), 1)
        self.assertFalse(any(call[:3] == ("gh", "pr", "close") for call in calls))

    def test_stale_head_marker_is_enqueued_again(self):
        self.queue.labels, self.queue.body = ["land"], f"<!-- ao-land-head: {'0' * 40} -->"
        self.assertEqual(self.publish()[0], 0)
        self.assertEqual(self.queue.enqueued, [("1", self.queue.tip())])

    def test_ejection_fails_at_once_with_the_queue_comment_then_rerun_enqueues(self):
        self.queue.after_enqueue = self.queue.eject
        rc, lines, _ = self.publish(wait_seconds=900)
        self.assertEqual(rc, 1, lines)
        self.assertIn("ejected from ao-land-queue", lines[-1])
        self.assertIn("ao-land-failure: functional-defect validate failed", lines[-1])
        self.assertNotIn("forged", lines[-1])
        self.assertEqual(self.sleeps, [10])
        self.queue.after_enqueue = lambda: None
        self.assertEqual(self.publish()[0], 0)
        self.assertEqual(len(self.queue.enqueued), 2)

    def test_ejected_release_is_recut_on_rerun_when_the_base_invalidated_it(self):
        self.queue.after_enqueue = self.queue.eject
        self.assertEqual(self.publish(wait_seconds=900)[0], 1)
        write(self.root, repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT.replace("bump: patch", "bump: minor"))
        git(self.root, "commit", "-qam", "advance the base across a release input")
        git(self.root, "push", "-q", "origin", "trunk")
        self.queue.after_enqueue = lambda: None
        rc, lines, _ = self.publish()
        self.assertEqual(rc, 0, lines)
        self.assertEqual(git(self.remote, "branch", "--list", "release/v1.0.1"), "")
        self.assertEqual(self.queue.enqueued[-1], ("1", self.queue.tip()))

    def test_labels_dropped_after_landing_wait_for_the_merge_status(self):
        def landed():
            self.queue.merged, self.queue.labels = self.land(), []

        self.queue.after_enqueue = landed
        rc, lines, _ = self.publish()
        self.assertEqual(rc, 0, lines)
        rc, lines, _ = self.publish()
        self.assertEqual(rc, 0, lines)
        self.assertEqual(len(self.queue.enqueued), 1)

    def test_closed_or_moved_pr_fails_at_once(self):
        for change, expected in (({"state": "CLOSED"}, "closed without merging"), ({"head": "0" * 40}, "head or target changed")):
            with self.subTest(expected):
                self.setUp()
                self.queue.after_enqueue = lambda change=change: vars(self.queue).update(change)
                rc, lines, _ = self.publish(wait_seconds=900)
                self.assertEqual(rc, 1, lines)
                self.assertTrue(any(expected in line for line in lines), lines)
                self.assertEqual((len(self.queue.enqueued), self.sleeps), (1, [10]))

    def test_enqueue_failure_fails_closed(self):
        self.queue.enqueue_result = (3, "unresolved conversations")
        rc, lines, calls = self.publish(wait_seconds=900)
        self.assertEqual(rc, 1, lines)
        self.assertTrue(any("(exit 3): unresolved conversations" in line for line in lines), lines)
        self.assertFalse(any(call[:3] == ("gh", "pr", "merge") for call in calls))
        self.assertEqual(self.sleeps, [])


class PinLandQueue(unittest.TestCase):
    commit = test_engine_pins_release.EnginePins.commit
    prepare = test_repo.TestRelease.prepare
    run_gh = test_engine_pins_release.EnginePins.run_command

    def setUp(self):
        test_engine_pins_release.EnginePins.setUp(self)
        self.sha = self.commit(".agents/orchestration.md", POLICY)
        self.state.update(queue=None, wait_seconds=60)
        self.queue = FakeQueue(self.remote, "pin/engine-v1.0.1")
        self.merges = []

    def run_command(self, argv, cwd):
        if argv[:3] == ["gh", "api", "graphql"] and "mergeQueue(branch:" in argv[6]:
            return answer({"mergeQueue": None})
        if argv[:3] == ["gh", "pr", "merge"]:
            self.merges.append(argv)
            return 0, ""
        response = self.queue(argv)
        return self.run_gh(argv, cwd) if response is None else response

    def publish(self, on_poll=lambda: None):
        self.sleeps = []
        with patched_sleep(self.sleeps, on_poll):
            repo.repo_release.publish_engine(self.root, self.run_command, self.state, "1.0.1", self.sha)

    def test_pin_enqueues_through_the_cli_and_waits_for_the_merge(self):
        self.queue.after_enqueue = lambda: setattr(self.queue, "state", "MERGED")
        self.publish()
        self.assertEqual(self.queue.enqueued, [("42", self.queue.tip())])
        self.assertEqual(self.merges, [])
        self.publish()
        self.assertEqual(len(self.queue.enqueued), 1)

    def test_pin_rerun_resumes_the_queued_pr(self):
        self.state["wait_seconds"] = 0
        with self.assertRaisesRegex(repo.repo_release.EnginePending, "pull/42"):
            self.publish()
        self.state.update(wait_seconds=60)
        self.state.pop("deadline")
        self.publish(on_poll=lambda: setattr(self.queue, "state", "MERGED"))
        self.assertEqual((len(self.queue.enqueued), self.sleeps), (1, [10]))

    def test_pin_ejection_and_close_fail_at_once(self):
        cases = ((self.queue.eject, "ejected from ao-land-queue.*validate failed"),
                 (lambda: setattr(self.queue, "state", "CLOSED"), "closed without merging"),
                 (lambda: setattr(self.queue, "head", "0" * 40), "head or target changed"))
        for change, expected in cases:
            with self.subTest(expected):
                self.queue.state, self.queue.labels, self.queue.head = "OPEN", [], None
                self.queue.after_enqueue = change
                with self.assertRaisesRegex(ValueError, expected):
                    self.publish()
                self.assertEqual(self.sleeps, [10])
        self.assertEqual(self.merges, [])

    def test_pin_enqueue_failure_never_falls_back(self):
        self.queue.enqueue_result = (1, "hold label")
        with self.assertRaisesRegex(ValueError, "enqueue failed.*hold label"):
            self.publish()
        self.assertEqual(self.merges, [])

    def test_auto_squash_is_preserved_when_no_queue_is_declared(self):
        self.sha = self.commit(".agents/orchestration.md", "- Land: squash merge\n")

        def without_land_queue(argv, cwd):
            if argv[:3] == ["gh", "api", "graphql"] and "pullRequest(number:" in argv[6]:
                self.assertNotIn("labels(", argv[6])
                self.queued = bool(self.merges)
                return self.run_gh(argv, cwd)
            return self.run_command(argv, cwd)

        repo.repo_release.publish_engine(self.root, without_land_queue, self.state, "1.0.1", self.sha)
        self.assertEqual([call[3:6] for call in self.merges], [[URL + "42", "--auto", "--squash"]])
        self.assertEqual(self.queue.enqueued, [])


class SelectQueue(unittest.TestCase):
    prepare = test_repo.TestRelease.prepare

    def select(self, files, native=False):
        root, _ = self.prepare(fragments=files)
        return repo_land_queue.select_queue(root, repo.sh, "trunk", native)

    def test_native_queue_wins_over_a_declared_land_queue(self):
        self.assertEqual(self.select(((".agents/orchestration.md", POLICY),), native=True), "native")

    def test_either_policy_file_declares_the_queue(self):
        other = (".agents/orchestration.md", "- Land: squash merge\n")
        self.assertEqual(self.select((other, ("AGENTS.md", POLICY))), "ao-land-queue")
        self.assertEqual(self.select(((".agents/orchestration.md", POLICY),)), "ao-land-queue")
        self.assertIsNone(self.select((other, ("AGENTS.md", f"See `{CLI}`.\n"))))

    def test_ambiguous_or_unreadable_policy_fails_closed(self):
        with self.assertRaisesRegex(ValueError, "ambiguous Land policy"):
            self.select((("AGENTS.md", "- Land: squash merge\n" + POLICY),))
        with self.assertRaisesRegex(ValueError, "git ls-tree failed"):
            repo_land_queue.select_queue(self.prepare()[0], repo.sh, "missing", False)

    def test_queue_cli_runs_with_the_network_timeout(self):
        release = repo.repo_release
        for node in ("node", "/opt/pinned/node"):
            with patch.object(release, "sh") as sh:
                release.run_release_command([node, CLI, "enqueue"], ".")
            self.assertEqual(sh.call_args.kwargs["timeout"], release.RELEASE_NETWORK_TIMEOUT)

    def test_queue_cli_prefers_the_pinned_engine_node(self):
        root = test_repo.fixture_dir(self)
        argv = []

        def run(command, cwd):
            argv.append(command)
            return 0, ""

        pr = {"labels": {"nodes": []}, "body": ""}
        active = {"url": URL + "7", "sha": "a" * 40}
        write(root, "engine/node_modules/.bin/node", "")
        pinned = str(Path(root, "engine/node_modules/.bin/node"))
        for node in (pinned, "node"):
            repo_land_queue.land_queue_step(root, run, {"branch": "trunk"}, pr, active, False)
            self.assertEqual(argv.pop(), [node, CLI, "enqueue", "7", "--head", "a" * 40])
            Path(pinned).unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
