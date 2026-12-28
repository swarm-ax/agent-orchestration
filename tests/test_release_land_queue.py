"""Release and pin PRs through ao-land-queue, with a local bare remote and a simulated GitHub and queue CLI."""

import json
from pathlib import Path
import shutil
import tempfile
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


def marker(sha):
    return f"<!-- ao-land-head: {sha} -->"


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
        if CLI in argv:
            env, repository, _, *command = argv
            assert [env, repository] == ["env", "GITHUB_REPOSITORY=acme/widgets"], argv
            assert command[:2] == [CLI, "enqueue"] and command[3] == "--head", argv
            self.enqueued.append((command[2], command[4]))
            if not self.enqueue_result[0]:
                self.labels, self.body = ["land"], marker(command[4])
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
        self.open_url = ""

    def publish(self, wait_seconds=0):
        def stub(argv, cwd):
            if argv[:3] == ["gh", "pr", "list"]:
                return 0, self.open_url
            if argv[:3] == ["gh", "pr", "checks"]:
                return 1, "no required checks reported on the branch"
            return self.queue(argv)

        with patched_sleep(self.sleeps):
            return self.run_release(self.root, True, stub=stub, wait_seconds=wait_seconds)

    def land(self):
        """Merge the PR head into the default branch with two parents, as the queue does."""
        head = self.queue.tip()
        base = git(self.remote, "rev-parse", "trunk").strip()
        tree = git(self.remote, "merge-tree", "--write-tree", base, head).strip()
        merged = git(self.remote, "-c", "user.name=queue", "-c", "user.email=queue@example.com",
                     "commit-tree", tree, "-p", base, "-p", head, "-m", "Merge release").strip()
        git(self.remote, "update-ref", "refs/heads/trunk", merged)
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
        self.queue.labels, self.queue.body = ["land"], marker(self.queue.tip())
        self.queue.merge_status = "DIRTY"
        rc, lines, calls = self.publish()
        self.assertEqual(rc, 0, lines)
        self.assertEqual(len(self.queue.enqueued), 1)
        self.assertFalse(any(call[:3] == ("gh", "pr", "close") for call in calls))

    def test_a_label_without_one_matching_marker_is_enqueued_again(self):
        self.assertEqual(self.publish()[0], 0)
        head = self.queue.tip()
        bodies = ("", marker("0" * 40), marker(head) + marker("0" * 40), marker(head) + "<!-- ao-land-head: -->")
        for admitted in (True, False):
            for body in bodies:
                with self.subTest(admitted=admitted, body=body):
                    if not admitted:
                        self.forget_admission()
                    self.queue.labels, self.queue.body, self.queue.enqueued = ["land"], body, []
                    self.assertEqual(self.publish()[0], 0)
                    self.assertEqual(self.queue.enqueued, [("1", head)])

    def forget_admission(self):
        key = repo.repo_release.ACTIVE_RELEASE_KEY
        active = json.loads(git(self.root, "config", "--get", key))
        active.pop("land_admitted")
        git(self.root, "config", "--local", key, json.dumps(active))

    def test_another_clone_resumes_the_queued_pr_after_the_base_advances(self):
        self.assertEqual(self.publish()[0], 0)
        head = self.queue.tip()
        write(self.root, "unrelated.txt", "outside the cut")
        git(self.root, "add", "-A")
        git(self.root, "commit", "-qm", "advance the base")
        git(self.root, "push", "-q", "origin", "trunk")
        self.root, self.open_url = self.clone(), URL + "1"
        rc, lines, calls = self.publish()
        self.assertEqual(rc, 0, lines)
        self.assertIn("(queued in ao-land-queue)", lines[-1])
        self.assertEqual((self.queue.tip(), len(self.queue.enqueued)), (head, 1))
        self.assertFalse(any(call[:3] == ("gh", "pr", "create") for call in calls))
        self.merge()
        self.assert_released(*self.publish()[:2])

    def test_another_clone_never_adopts_a_pr_outside_the_queue(self):
        self.assertEqual(self.publish()[0], 0)
        self.queue.labels = []
        write(self.root, "unrelated.txt", "outside the cut")
        git(self.root, "add", "-A")
        git(self.root, "commit", "-qm", "advance the base")
        git(self.root, "push", "-q", "origin", "trunk")
        self.root, self.open_url = self.clone(), URL + "1"
        rc, lines, _ = self.publish()
        self.assertEqual(rc, 1, lines)
        self.assertTrue(any("differs from the planned release" in line for line in lines), lines)

    def test_another_clone_reports_an_ejection_before_enqueueing(self):
        self.assertEqual(self.publish()[0], 0)
        self.queue.eject()
        self.root, self.open_url = self.clone(), URL + "1"
        rc, lines, _ = self.publish()
        self.assertEqual((rc, len(self.queue.enqueued)), (1, 1), lines)
        self.assertIn("ejected from ao-land-queue", lines[-1])
        self.assertEqual(self.publish()[0], 0)
        self.assertEqual(len(self.queue.enqueued), 2)

    def clone(self):
        root = tempfile.mkdtemp(prefix="test-release-clone-")
        self.addCleanup(shutil.rmtree, root, True)
        git(root, "clone", "-q", self.remote, ".")
        for key, value in (("user.name", "fixture"), ("user.email", "fixture@example.com"), ("commit.gpgsign", "false")):
            git(root, "config", key, value)
        return root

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

    def test_landed_release_waits_for_the_merge_status_without_publishing(self):
        self.assertEqual(self.publish()[0], 0)
        self.queue.labels, merged = [], self.land()
        finish = repo.repo_release.finish_queue_release
        for admitted, labels, state in ((True, [], "OPEN"), (False, [], "OPEN"), (True, ["land"], "OPEN"),
                                        (True, [], "MERGED")):
            with (self.subTest(admitted=admitted, labels=labels, state=state),
                  patch.object(repo.repo_release, "finish_queue_release", side_effect=finish) as finished):
                if not admitted:
                    self.forget_admission()
                self.queue.labels, self.queue.state = labels, state
                rc, lines, calls = self.publish()
                self.assertEqual(rc, 0, lines)
                self.assertIn("action: rerun", lines[-1])
                finished.assert_not_called()
                self.assertEqual(git(self.remote, "tag", "--list").split(), ["v1.0.0"])
                self.assertFalse(any(call[:3] in (("gh", "pr", "close"), ("gh", "release", "create")) for call in calls))
        self.assertEqual(len(self.queue.enqueued), 1)
        self.queue.merged, self.queue.state = merged, "MERGED"
        self.assert_released(*self.publish()[:2])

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
        self.state.update(queue="native", wait_seconds=60)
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
                self.queue.state, self.queue.labels, self.queue.head, self.queue.body = "OPEN", [], None, ""
                self.queue.after_enqueue = change
                with self.assertRaisesRegex(ValueError, expected):
                    self.publish()
                self.assertEqual(self.sleeps, [10])
        self.assertEqual(self.merges, [])

    def test_pin_ejected_between_invocations_is_reported_not_enqueued(self):
        self.state["wait_seconds"] = 0
        with self.assertRaises(repo.repo_release.EnginePending):
            self.publish()
        self.queue.eject()
        ejected = repo.repo_release.publish_engine.__globals__["LandQueueEjected"]
        for _ in range(2):
            with self.assertRaises(ejected) as raised:
                self.publish()
        self.assertIn("validate failed", str(raised.exception))
        self.assertIn(f"{CLI} enqueue 42 --head {self.queue.tip()}", str(raised.exception))
        self.assertEqual(len(self.queue.enqueued), 1)
        self.queue.labels = ["land"]
        self.state.pop("deadline")
        with self.assertRaises(repo.repo_release.EnginePending):
            self.publish()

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
        for text in (f"See `{CLI}`.\n", f"- Land: node {CLI} status\n", f"<!--\n{POLICY}-->\n", f"```\n{POLICY}```\n"):
            with self.subTest(text=text):
                self.assertIsNone(self.select((other, ("AGENTS.md", text))))
        literal = "Text `<!--` is not a comment.\n" + POLICY + "<!-- note -->\n"
        self.assertEqual(self.select((other, ("AGENTS.md", literal))), "ao-land-queue")

    def test_ambiguous_or_unreadable_policy_fails_closed(self):
        for text in ("- Land: squash merge\n" + POLICY, POLICY + "- Land: squash merge\n"):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, "ambiguous Land policy"):
                self.select((("AGENTS.md", text),))
        with self.assertRaisesRegex(ValueError, "git ls-tree failed"):
            repo_land_queue.select_queue(self.prepare()[0], repo.sh, "missing", False)

    def test_queue_detail_skips_missing_comments_and_other_markers(self):
        failure = comment("<!-- ao-land-failure: 7 -->\nvalidate failed")
        nodes = [None, failure, comment("<!-- ao-land-other -->\nnoise"), None]
        self.assertEqual(repo_land_queue.queue_detail({"comments": {"nodes": nodes}}),
                         ": ao-land-failure: 7 validate failed")
        self.assertEqual(repo_land_queue.queue_detail({"comments": {"nodes": [None]}}), "")

    def test_queue_cli_runs_with_the_network_timeout(self):
        release = repo.repo_release
        for prefix in (["node"], ["env", "GITHUB_REPOSITORY=acme/widgets", "/opt/pinned/node"]):
            with patch.object(release, "sh") as sh:
                release.run_release_command([*prefix, CLI, "enqueue"], ".")
            self.assertEqual(sh.call_args.kwargs["timeout"], release.RELEASE_NETWORK_TIMEOUT)

    def test_queue_cli_prefers_the_pinned_engine_node(self):
        root = test_repo.fixture_dir(self)
        argv = []

        def run(command, cwd):
            argv.append(command)
            return 0, ""

        pr = {"state": "OPEN", "labels": {"nodes": []}, "body": ""}
        active = {"url": URL + "7", "sha": "a" * 40}
        write(root, "engine/node_modules/.bin/node", "")
        pinned = str(Path(root, "engine/node_modules/.bin/node"))
        for node in (pinned, "node"):
            state = {"branch": "trunk", "repo": "acme/widgets"}
            with patch.object(repo_land_queue, "is_ancestor", return_value=False):
                repo_land_queue.land_queue_step(root, run, state, pr, active, False)
            self.assertEqual(argv.pop(), ["env", "GITHUB_REPOSITORY=acme/widgets", node, CLI, "enqueue", "7",
                                          "--head", "a" * 40])
            Path(pinned).unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
