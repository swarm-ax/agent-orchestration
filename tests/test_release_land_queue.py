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
from tests.test_repo import git, repo, write

setUpModule = isolate_module
engine_release = sys.modules[repo.repo_release.publish_engine.__module__]
repo_land_queue = sys.modules[engine_release.land_queue_step.__module__]
CLI = "engine/tooling/land-queue/cli.ts"
LAND = f"- Land: `node {CLI} enqueue <pr> --head <sha>`\n"
POLICY = f"# Policy\n\n- Merge-queue: on\n{LAND}"
SQUASH = "- Land: squash merge\n"
URL = "https://github.com/acme/widgets/pull/42"
SHA = "a" * 40


def answer(value):
    return 0, json.dumps({"data": {"repository": value}})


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
        self.enqueued = []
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
            return answer({"pullRequest": {
                "id": "PR", "state": self.state, "headRefOid": self.head or self.tip(), "headRefName": self.branch,
                "baseRefName": "trunk", "isCrossRepository": False, "mergeStateStatus": "BLOCKED",
                "mergeCommit": None, "mergeQueueEntry": None, "timelineItems": {"nodes": []}, "body": self.body,
                "labels": {"nodes": [{"name": name} for name in self.labels]}, "comments": self.comments}})
        return None


class PinLandQueue(unittest.TestCase):
    """The saved `queue=True` is stale in every case; only the live queue counts."""

    commit = test_engine_pins_release.EnginePins.commit
    prepare = test_repo.TestRelease.prepare
    run_gh = test_engine_pins_release.EnginePins.run_command

    def setUp(self):
        test_engine_pins_release.EnginePins.setUp(self)
        self.native_queue = None
        self.sha = self.commit(".agents/orchestration.md", POLICY)
        self.state.update(queue=True, wait_seconds=60)
        self.queue = FakeQueue(self.remote, "pin/engine-v1.0.1")

    def run_command(self, argv, cwd):
        self.assertNotEqual(argv[:3], ["gh", "pr", "merge"])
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
    prepare = test_repo.TestRelease.prepare

    def select(self, text, native=False, other=None):
        """Select with `text` as AGENTS.md and `other` as the orchestration policy, both read from the remote ref."""
        files = {"AGENTS.md": text, **({".agents/orchestration.md": other} if other else {})}

        def run(argv, cwd):
            if argv[1] == "ls-tree":
                return 0, "\n".join(files)
            self.assertEqual(argv[:2], ["git", "show"])
            return 0, files[argv[2].removeprefix("refs/remotes/origin/trunk:")]

        return repo_land_queue.select_queue(".", run, "trunk", native)

    def test_native_queue_wins_over_a_declared_land_queue(self):
        self.assertEqual(self.select(POLICY, native=True), "native")

    def test_either_policy_file_declares_the_queue(self):
        self.assertEqual(self.select(POLICY, other=SQUASH), "ao-land-queue")
        self.assertEqual(self.select("", other=POLICY), "ao-land-queue")
        self.assertIsNone(self.select(SQUASH))

    def test_c1_comment_opener_in_code_is_not_a_comment(self):
        note = "<!-- comment -->\n"
        for text in ("Text `a\n<!--\nb` end.\n", "Text `<!--` end.\n", "``a ` <!--\nb`` end.\n", "```\n<!--\n```\n",
                     "~~~~ `x`\n```\n~~~\n<!--\n~~~~\n", "\\<!-- escaped\n", "```a``` starts a line\n",
                     "Unmatched ` tick <!-- in one paragraph\n", "<!-- one --> <!-- two\n", "<!-->\n"):
            for source in (text + LAND + note, (text + "\n" + LAND + "\n" + note).replace("\n", "\r\n")):
                with self.subTest(source=source):
                    self.assertEqual(self.select(source), "ao-land-queue")
        self.assertEqual(self.select(f"- Land: `node {CLI}\n  enqueue <pr>` <!-- x\n  y --> now\n"), "ao-land-queue")

    def test_c2_hidden_or_other_land_commands_do_not_declare_the_queue(self):
        for text in (f"See `{CLI} enqueue`.\n", f"- Land: node {CLI} status\n", f"- Land: node {CLI}\n",
                     f"<!--\n{LAND}-->\n", f"<!--\n\n{LAND}", f"```\n{LAND}```\n", f"~~~\n```\n{LAND}~~~\n",
                     f"````\n```\n{LAND}````\n", f"```\n{LAND}", f"<!-- x -->{LAND}",
                     f"Stray ` tick\n\n<!--\n{LAND}-->\nand ` another\n", f"Stray ` tick\n<!--\n{LAND}-->\nend `\n",
                     f"Escaped \\` tick\n<!--\n{LAND}-->\n`\n", f"- Land: squash <!-- {CLI} enqueue -->\n"):
            with self.subTest(text=text):
                self.assertIsNone(self.select(text))
        self.assertIsNone(self.select(f"<!--\n{LAND}-->\n{SQUASH}"))

    def test_c2_duplicate_land_fields_fail_closed_in_any_order(self):
        for text in (SQUASH + LAND, LAND + SQUASH, LAND + LAND, SQUASH + SQUASH, f"{LAND}<!-- x -->\n{SQUASH}"):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, "ambiguous Land policy in AGENTS.md"):
                self.select(text)

    def test_unreadable_policy_fails_closed(self):
        with self.assertRaisesRegex(ValueError, "git ls-tree failed"):
            repo_land_queue.select_queue(self.prepare()[0], repo.sh, "missing", False)


    def test_fence_inside_a_container_ends_with_it(self):
        visible = (
            "- ~~~sh\n  echo hi\n  ~~~\n\n", "- ```sh\n  echo hi\n  ```\n\n", "1. ```sh\n   echo hi\n   ```\n",
            "10. ~~~\n    <!--\n    ~~~\n", "* ~~~\n  ```\n  ~~~\n", "> ```sh\n> echo hi\n> ```\n",
            "> - ~~~sh\n>   echo hi\n>   ~~~\n", "- > ~~~\n  > <!--\n  > ~~~\n", "- a\n\n  ~~~\n  <!--\n  ~~~\n",
            "- ~~~sh\n  echo hi\n", "- a\n  ```\n", "> ~~~\n", "- a\n  <!-- open\n", "- ~~~\n  ```\n\n  ~~~~\n",
            "    ```sh\n    echo hi\n    ```\n\n", "-     ```sh\n", "- a\n\n      ~~~\n", "text\n===\n- \n  ```\n",
        )
        for text in visible:
            with self.subTest(text=text):
                self.assertEqual(self.select(text + LAND), "ao-land-queue")

    def test_land_inside_a_container_or_its_fence_stays_hidden(self):
        hidden = (
            f"- ~~~sh\n  {LAND}  ~~~\n", f"> ```sh\n> {LAND}> ```\n", f"> {LAND}", f"- a\n  {LAND}", f"    {LAND}",
            f"- ~~~sh\n  echo hi\n~~~\n{LAND}", f"> ~~~\n~~~\n{LAND}~~~\n", f"- a\n\n ~~~\n{LAND}",
            f"- ~~~\n  x\ntext\n  ~~~\n{LAND}", f"-\n\n  ~~~\n{LAND}", f"* * *\n  ~~~\n{LAND}",
        )
        for text in hidden:
            with self.subTest(text=text):
                self.assertIsNone(self.select(text))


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

    def test_missing_pull_request_fails_closed(self):
        with self.assertRaisesRegex(ValueError, "cannot find pull request"):
            repo_land_queue.land_fields(".", lambda argv, cwd: answer({"pullRequest": None}), {"repo": "acme/widgets"}, URL)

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
                                          "--head", SHA])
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
