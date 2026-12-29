"""Land pin PRs through ao-land-queue, with a local bare remote and a simulated GitHub and queue CLI.

The repository tool runs from its own private package, so the modules come from the instance the release code uses.
"""

import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

from tests import test_engine_pins_release, test_repo
from tests._isolation import isolate_module
from tests._release_forge import RATE_LIMITED, rest_answer
from tests.test_repo import git, repo, write

setUpModule = isolate_module
engine_release = sys.modules[repo.repo_release.publish_engine.__module__]
repo_land_queue = sys.modules[engine_release.land_queue_step.__module__]
CLI = "engine/tooling/land-queue/cli.ts"
VERIFIED, CERTIFIED = ("ao-land-verified", 15368), ("ao-land-certified", 6437517)
NATIVE = {"type": "merge_queue", "parameters": {"merge_method": "SQUASH"}}
URL = "https://github.com/acme/widgets/pull/42"
SHA = "a" * 40


def answer(value):
    return 0, json.dumps({"data": {"repository": value}})


def required(*checks):
    """A required_status_checks rule; a bare context has no integration_id, as GitHub returns it."""
    entries = [{"context": check} if isinstance(check, str) else dict(zip(("context", "integration_id"), check, strict=True))
               for check in checks]
    return {"type": "required_status_checks", "parameters": {"required_status_checks": entries}}


def marker(sha):
    return f"<!-- ao-land-head: {sha} -->"


def comment(body, kind="Bot"):
    return {"body": body, "author": {"__typename": kind}}


def failure(number, sha, batch="7"):
    """The marker the queue's failure summary starts with: pull request, head and batch."""
    return f"<!-- ao-land-failure: {number}:{sha}:{batch} -->"


class FakeQueue:
    """One open PR plus the queue CLI, which writes the head marker first and the label second."""

    def __init__(self, remote, branch):
        self.remote, self.branch = remote, branch
        self.labels, self.comments, self.body = [], {"nodes": []}, ""
        self.state, self.head = "OPEN", None
        self.enqueue_result, self.interrupted = (0, ""), False
        self.enqueued, self.reads, self.merge = [], [], {"oid": "c" * 40}
        self.after_enqueue = lambda: None

    def tip(self):
        return git(self.remote, "rev-parse", "refs/heads/" + self.branch).strip()

    def eject(self):
        self.labels = []
        self.comments = {"nodes": [comment(failure(42, self.tip()) + "\nvalidate failed"),
                                   comment(failure(42, self.tip(), "forged"), "User")]}

    def __call__(self, argv):
        if CLI in argv:
            assert argv[:2] == ["env", "GITHUB_REPOSITORY=acme/widgets"], argv
            assert argv[3:5] == [CLI, "enqueue"] and argv[6] == "--head", argv
            self.enqueued.append((argv[5], argv[7]))
            if self.enqueue_result[0]:
                return self.enqueue_result
            self.body = marker(argv[7])
            if self.interrupted:
                return 124, "env timed out after 60 seconds"
            self.labels = ["land"]
            self.after_enqueue()
            return self.enqueue_result
        if argv[:3] == ["gh", "api", "graphql"] and "pullRequest(number:" in argv[6]:
            return answer({"pullRequest": self.pull()})
        if argv[:2] == ["gh", "api"] and argv[2].startswith(("repos/acme/widgets/pulls/", "repos/acme/widgets/issues/")):
            self.reads.append(argv[2].removeprefix("repos/acme/widgets/"))
            return rest_answer(argv, {42: self.pull()})
        return None

    def pull(self):
        return {
            "id": "PR", "state": self.state, "headRefOid": self.head or self.tip(), "headRefName": self.branch,
            "baseRefName": "trunk", "isCrossRepository": False, "mergeStateStatus": "BLOCKED",
            "mergeCommit": self.merge if self.state == "MERGED" else None, "mergeQueueEntry": None,
            "timelineItems": {"nodes": []}, "body": self.body,
            "labels": {"nodes": [{"name": name} for name in self.labels]}, "comments": self.comments}


class PinLandQueue(unittest.TestCase):
    """The saved `queue=True` is stale in every case; only the live rules count."""

    commit = test_engine_pins_release.EnginePins.commit
    prepare = test_repo.TestRelease.prepare
    run_gh = test_engine_pins_release.EnginePins.run_command

    def setUp(self):
        test_engine_pins_release.EnginePins.setUp(self)
        self.rules = [[required(VERIFIED, CERTIFIED)]]
        self.state.update(queue=True, wait_seconds=60)
        self.queue = FakeQueue(self.remote, "pin/engine-v1.0.1")

    def run_command(self, argv, cwd):
        self.assertNotEqual(argv[:3], ["gh", "pr", "merge"])
        if argv[:3] == ["gh", "api", "graphql"] and [NATIVE] not in self.rules:
            return RATE_LIMITED
        response = self.queue(argv)
        return self.run_gh(argv, cwd) if response is None else response

    def publish(self, on_poll=lambda: None):
        """Skip and record the poll waits; subprocess keeps its own sub-second sleeps."""
        self.sleeps, real = [], time.sleep

        def sleep(seconds):
            if seconds < 1:
                return real(seconds)
            self.sleeps.append(round(seconds))
            self.assertLess(len(self.sleeps), 5, "still polling")
            return on_poll()

        with patch("time.sleep", side_effect=sleep):
            repo.repo_release.publish_engine(self.root, self.run_command, self.state, "1.0.1", self.sha)

    def publish_pending(self):
        self.state.update(wait_seconds=0, deadline=0)
        with self.assertRaisesRegex(repo.repo_release.EnginePending, "pull/42"):
            self.publish()

    def test_enqueues_the_exact_head_and_waits_for_the_merge(self):
        lines = []
        self.state["out"] = lines.append
        self.publish(on_poll=lambda: setattr(self.queue, "state", "MERGED"))
        self.assertEqual(self.queue.enqueued, [("42", self.queue.tip())])
        self.assertEqual(self.sleeps, [10])
        self.assertEqual(lines, [f"  engine pins {URL} queued in ao-land-queue at {self.queue.tip()}"])

    def native_run(self, admissions):
        """Serve the native queue's calls, which FakeQueue does not know."""
        base = self.run_command

        def run(argv, cwd):
            if argv[:3] == ["gh", "api", "graphql"] and "enqueuePullRequest" in argv[6]:
                admissions.append(argv)
                entry = {"id": "entry", "enqueuedAt": "2026-01-01T00:00:00Z"}
                return 0, json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": entry}}})
            rc, output = base(argv, cwd)
            return rc, output.replace('"BLOCKED"', '"CLEAN"')
        return run

    def test_l4_cutover_and_rollback_between_polls(self):
        land, native = [[required(VERIFIED, CERTIFIED)]], [[required(VERIFIED, CERTIFIED)], [NATIVE]]
        for first, second in ((land, native), (native, land)):
            with self.subTest(first=first):
                self.setUp()
                admissions, counts, self.rules = [], [], first
                run = self.native_run(admissions)

                def on_poll(second=second, admissions=admissions, counts=counts):
                    counts.append((len(self.queue.enqueued), len(admissions)))
                    if len(counts) == 2:
                        self.queue.state = "MERGED"
                    self.rules = second

                with patch.object(self, "run_command", run):
                    self.publish(on_poll=on_poll)
                self.assertEqual(counts, [(1, 0) if first is land else (0, 1), (1, 1)])

    def test_rules_that_stop_naming_a_queue_stop_the_release(self):
        with self.assertRaisesRegex(ValueError, "no merge_queue rule"):
            self.publish(on_poll=lambda: setattr(self, "rules", [[required("validate")]]))
        self.assertEqual((len(self.queue.enqueued), self.sleeps), (1, [10]))

    def test_rerun_resumes_a_queued_pr(self):
        self.publish_pending()
        for label in ("land", "land-urgent"):
            self.queue.labels = [label]
            self.publish_pending()
        self.assertEqual(len(self.queue.enqueued), 1)

    def test_c3_enqueue_interrupted_before_the_label_is_repeated(self):
        self.queue.interrupted = True
        with self.assertRaisesRegex(ValueError, "enqueue failed.*timed out"):
            self.publish()
        self.assertEqual((self.queue.body, self.queue.labels), (marker(self.queue.tip()), []))
        self.queue.interrupted = False
        self.publish_pending()
        self.assertEqual((len(self.queue.enqueued), self.queue.labels), (2, ["land"]))

    def test_c4_ejection_between_invocations_is_reported_not_enqueued(self):
        self.publish_pending()
        self.queue.eject()
        for _ in range(2):
            with self.assertRaises(repo_land_queue.LandQueueEjected) as raised:
                self.publish()
        self.assertIn(f"ao-land-failure: 42:{self.queue.tip()}:7 validate failed", str(raised.exception))
        self.assertIn(f"{CLI} enqueue 42 --head {self.queue.tip()}", str(raised.exception))
        self.assertEqual(len(self.queue.enqueued), 1)
        self.queue.labels = ["land"]
        self.publish_pending()

    def test_failure_of_an_earlier_head_does_not_block_a_new_one(self):
        self.queue.comments = {"nodes": [comment(failure(42, "b" * 40) + "\nvalidate failed")]}
        self.publish_pending()
        self.assertEqual(self.queue.enqueued, [("42", self.queue.tip())])

    def test_c4_ejection_while_polling_needs_no_comment(self):
        def drop_label():
            self.queue.labels = []

        for change in (self.queue.eject, drop_label):
            with self.subTest(change):
                self.queue.comments, self.queue.enqueued = {"nodes": []}, []
                self.queue.body, self.queue.labels = "", []
                with self.assertRaisesRegex(repo_land_queue.LandQueueEjected, "ejected from ao-land-queue"):
                    self.publish(on_poll=change)
                self.assertEqual((len(self.queue.enqueued), self.sleeps), (1, [10]))

    def test_c5_missing_comments_do_not_stop_the_landing(self):
        self.queue.comments = None
        self.publish_pending()
        self.assertEqual(len(self.queue.enqueued), 1)

    def test_label_without_one_matching_marker_is_enqueued_again(self):
        self.publish_pending()
        head = self.queue.tip()
        for body in ("", marker("0" * 40), marker(head) + marker("0" * 40), marker(head) + "<!-- ao-land-head: -->"):
            with self.subTest(body=body):
                self.queue.labels, self.queue.body, self.queue.enqueued = ["land"], body, []
                self.publish_pending()
                self.assertEqual(self.queue.enqueued, [("42", head)])

    def test_landed_head_waits_for_the_merge_status(self):
        self.publish_pending()
        head = self.queue.tip()
        active = {"url": URL, "sha": head, "target": self.queue.branch}
        git(self.remote, "update-ref", "refs/heads/trunk", head)
        self.queue.eject()
        lines = []
        self.state.update(out=lines.append)
        with self.assertRaises(repo.repo_release.EnginePending):
            engine_release.admit_pins(self.root, self.run_command, self.state, active)
        self.assertIn("landed; awaiting GitHub's merge status", lines[0])
        self.assertEqual(len(self.queue.enqueued), 1)

    def test_closed_or_moved_pr_fails_at_once(self):
        for change, expected in (({"state": "CLOSED"}, "closed without merging"),
                                 ({"head": "0" * 40}, "head or target changed")):
            with self.subTest(expected):
                self.setUp()
                with self.assertRaisesRegex(ValueError, expected):
                    self.publish(on_poll=lambda change=change: vars(self.queue).update(change))
                self.assertEqual((len(self.queue.enqueued), self.sleeps), (1, [10]))

    def test_enqueue_failure_never_falls_back(self):
        self.queue.enqueue_result = (1, "hold label")
        with self.assertRaisesRegex(ValueError, "enqueue failed.*hold label"):
            self.publish()
        self.assertEqual(len(self.queue.enqueued), 1)


class SelectQueue(unittest.TestCase):
    def select(self, output, rc=0, repository="acme/widgets", branch="trunk", root="."):
        self.calls = []

        def run(argv, cwd):
            self.calls.append(argv)
            return rc, output if isinstance(output, str) else json.dumps(output)

        return repo_land_queue.select_queue(root, run, repository, branch)

    def rejects(self, output, cause="", rc=0):
        with self.subTest(output=output), self.assertRaisesRegex(
                ValueError, f"{cause}.*action: inspect with gh api repos/acme/widgets/rules/branches/trunk --paginate --slurp"):
            self.select(output, rc)

    def test_l1_l2_native_queue_wins_on_any_page(self):
        both = required(VERIFIED, CERTIFIED)
        for pages in ([[NATIVE]], [[required("validate")], [NATIVE]], [[NATIVE], [{"type": "deletion"}]],
                      [[NATIVE, both]], [[both], [NATIVE]], [[NATIVE, required(VERIFIED)]]):
            with self.subTest(pages=pages):
                self.assertEqual(self.select(pages), "native")

    def test_l3_both_land_checks_select_the_land_queue(self):
        for pages in ([[required(VERIFIED, CERTIFIED)]], [[required("validate", VERIFIED)], [required(CERTIFIED)]],
                      [[{"type": "deletion"}, required(CERTIFIED), required(VERIFIED, "typescript")]]):
            with self.subTest(pages=pages):
                self.assertEqual(self.select(pages), "ao-land-queue")

    def test_l5_one_land_check_fails_closed(self):
        self.rejects([[required(VERIFIED)]], "missing required checks: ao-land-certified from app 6437517;")
        self.rejects([[required(CERTIFIED)]], "missing required checks: ao-land-verified from app 15368;")

    def test_l6_wrong_integration_fails_closed(self):
        for value in (6437517, 99999, None, True, "15368", 15368.0, [15368], {}):
            self.rejects([[required(("ao-land-verified", value), CERTIFIED)]], "missing required checks: ao-land-verified")
        for value in (15368, None, True, "6437517"):
            self.rejects([[required(VERIFIED, ("ao-land-certified", value))]], "missing required checks: ao-land-certified")
        self.rejects([[required("ao-land-verified", "ao-land-certified")]], "missing required checks")
        self.rejects([[required(("ao-land-verified", 6437517), ("ao-land-certified", 15368))]], "missing required checks")

    def test_l7_no_queue_fails_closed(self):
        self.rejects([[]], "the branch has no rules: no merge_queue rule and no required checks;")
        for pages in ([], [[], []], [[NATIVE], []], [[], [NATIVE]], [NATIVE]):
            self.rejects(pages, "non-empty rule pages")
        self.rejects([[required("validate", "typescript")]], "no merge_queue rule")

    def test_l8_unreadable_rules_fail_closed(self):
        self.rejects("gh: Not Found (HTTP 404)", "gh api exit 1: gh: Not Found", rc=1)
        self.rejects([[NATIVE]], "gh api exit 124", rc=124)
        for output in ("", "not json", json.dumps([[NATIVE]])[:-1]):
            self.rejects(output, "cannot select the merge queue of acme/widgets trunk")
        for output in (None, 1, "null", {}, {"message": "x"}, [NATIVE], [None], [[NATIVE], None], [[NATIVE], []]):
            self.rejects(output, "rule pages")
        for rule in (None, 1, "merge_queue", [], {}, {"type": None}, {"type": ["merge_queue"]}):
            self.rejects([[NATIVE, rule]], "malformed rule")
        name = "required_status_checks"
        for parameters in (None, [], "x", {}, {name: None}, {name: {}}, {name: [None]}, {name: ["validate"]},
                           {name: [{}]}, {name: [{"context": None}]}, {name: [{"context": ["x"]}]}):
            self.rejects([[NATIVE, {"type": name, "parameters": parameters}]], "malformed required_status_checks rule")
        self.rejects([[{"type": name}]], "malformed required_status_checks rule")

    def test_certifying_app_comes_from_the_release_settings(self):
        root = test_repo.fixture_dir(self)
        config = json.loads(Path(root, repo.VERSIONS_PATH).read_text(encoding="utf-8"))

        def configure(release):
            write(root, repo.VERSIONS_PATH, json.dumps({**config, "release": release}))

        other = ("ao-land-certified", 7654321)
        for release, accepted, refused in (({}, CERTIFIED, other), ({"land_queue_app_id": 7654321}, other, CERTIFIED)):
            with self.subTest(release=release):
                configure(release)
                self.assertEqual(self.select([[required(VERIFIED, accepted)]], root=root), "ao-land-queue")
                with self.assertRaisesRegex(ValueError, f"ao-land-certified from app {accepted[1]};"):
                    self.select([[required(VERIFIED, refused)]], root=root)
        for release in (*({"land_queue_app_id": value} for value in (True, "6437517", 0, -1, None, 6437517.0)), []):
            with self.subTest(release=release):
                configure(release)
                with self.assertRaisesRegex(ValueError, "invalid release.land_queue_app_id .*action: set it"):
                    self.select([[NATIVE]], root=root)
                self.assertEqual(self.calls, [])

    def test_query_escapes_the_branch_and_rejects_other_repositories(self):
        self.assertEqual(self.select([[NATIVE]], branch="release/1.x?a#b"), "native")
        self.assertEqual(self.calls, [["gh", "api", "repos/acme/widgets/rules/branches/release%2F1.x%3Fa%23b",
                                       "--paginate", "--slurp"]])
        for name in ("", "acme", "acme/", "/widgets", "a/b/c", "../widgets", "acme/..", "acme/.", "acme/w?x", "acme/w\n"):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "invalid GitHub repository.*action:"):
                self.select([[NATIVE]], repository=name)
            self.assertEqual(self.calls, [])


class QueueStep(unittest.TestCase):
    def step(self, root, run, **fields):
        pr = {"state": "OPEN", "labels": {"nodes": []}, "body": None, "comments": {"nodes": []}, **fields}
        state = {"branch": "trunk", "repo": "acme/widgets"}
        with (patch.object(repo_land_queue, "is_ancestor", return_value=False),
              patch.object(repo.repo_release, "fetch_release_base", return_value="b" * 40)):
            return repo_land_queue.land_queue_step(root, run, state, pr, {"url": URL, "sha": SHA}, False)

    def test_c5_queue_detail_accepts_missing_comments(self):
        ghost = {"body": None, "author": None}
        odd = {"body": 1, "author": "ghost"}
        for comments in (None, {}, {"nodes": None}, {"nodes": [None, 1]}, {"nodes": [ghost, odd, comment(None), {}]}):
            with self.subTest(comments=comments):
                self.assertEqual(repo_land_queue.queue_detail({"comments": comments}, 42, SHA), "")
        self.assertEqual(repo_land_queue.queue_detail({}, 42, SHA), "")

    def test_malformed_labels_or_comments_fail_closed(self):
        labels = (None, {}, [], {"nodes": None}, {"nodes": 1}, {"nodes": [None]}, {"nodes": [{}]}, {"nodes": [{"name": None}]})
        cases = [{"labels": value} for value in labels]
        cases += [{"comments": value} for value in ({"nodes": 1}, [{}], [], "x")]
        for fields in cases:
            with self.subTest(fields=fields), self.assertRaisesRegex(ValueError, "malformed pull request .*; action:"):
                self.step(".", lambda command, cwd: self.fail("enqueued"), **fields)
        for pr in (None, []):
            for read in (repo_land_queue.labelled_to_land, lambda pr: repo_land_queue.queue_detail(pr, 42, SHA)):
                with self.subTest(pr=pr), self.assertRaisesRegex(ValueError, "malformed pull request"):
                    read(pr)

    def test_only_a_failure_of_this_pull_request_and_head_is_an_ejection(self):
        for number, sha in ((42, "b" * 40), (41, SHA), (142, SHA), (42, SHA[:7])):
            with self.subTest(number=number, sha=sha):
                nodes = [comment(failure(number, sha))]
                self.assertEqual(self.step(".", lambda command, cwd: (0, ""), comments={"nodes": nodes}),
                                 "queued in ao-land-queue")
        nodes = [comment(failure(42, SHA)), comment(failure(42, "b" * 40))]
        with self.assertRaisesRegex(repo_land_queue.LandQueueEjected, f"ao-land-failure: 42:{SHA}:7"):
            self.step(".", lambda command, cwd: self.fail("enqueued"), comments={"nodes": nodes})

    def test_queue_detail_is_the_latest_bot_failure(self):
        nodes = [comment(failure(42, SHA, "6")), comment(failure(42, SHA, "7") + "\nvalidate failed"),
                 comment("<!-- ao-land-other -->\nnoise"), comment(failure(42, SHA, "8"), "User"), None]
        self.assertEqual(repo_land_queue.queue_detail({"comments": {"nodes": nodes}}, 42, SHA),
                         f": ao-land-failure: 42:{SHA}:7 validate failed")

    def test_queue_cli_prefers_the_pinned_engine_node(self):
        root = test_repo.fixture_dir(self)
        pinned = Path(root, "engine/node_modules/.bin/node")
        write(root, "engine/node_modules/.bin/node", "")
        argv = []
        for node in (str(pinned), "node"):
            self.assertEqual(self.step(root, lambda command, cwd: argv.append(command) or (0, "")), "queued in ao-land-queue")
            self.assertEqual(argv.pop(), ["env", "GITHUB_REPOSITORY=acme/widgets", node, CLI, "enqueue", "42",
                                          "--head", SHA, "--mechanical-release"])
            pinned.unlink(missing_ok=True)

    def test_hung_queue_cli_stops_at_the_network_timeout(self):
        release = repo.repo_release
        self.assertEqual(release.RELEASE_NETWORK_TIMEOUT, 60)
        root = test_repo.fixture_dir(self)
        write(root, "engine/node_modules/.bin/node", "#!/bin/sh\nexec sleep 20\n")
        Path(root, "engine/node_modules/.bin/node").chmod(0o755)
        with (patch.object(release, "RELEASE_NETWORK_TIMEOUT", 0.2),
              self.assertRaisesRegex(ValueError, r"exit 124\): env timed out after 0.2 seconds")):
            self.step(root, release.run_release_command)


if __name__ == "__main__":
    unittest.main()
