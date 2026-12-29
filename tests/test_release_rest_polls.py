"""Poll releases through REST while the GraphQL quota is spent, fail closed on bad answers, and slow down."""

import json
import sys
import unittest

from tests import test_release_land_queue
from tests._isolation import isolate_module
from tests._release_forge import rest_pull
from tests.test_release_dual_queue import LAND_RULES, NATIVE_RULES, Forge, url
from tests.test_release_land_queue import SHA, URL, comment, marker
from tests.test_repo import repo

setUpModule = isolate_module
release = repo.repo_release
land_queue = sys.modules[release.observe_queue.__module__]
BRANCH = "release/v1.0.1"
UNREADABLE = 1, "HTTP 502"


def pull(**fields):
    """A valid REST pull request; `fields` replace its top-level values."""
    return {**rest_pull(42, {
        "state": "OPEN", "mergeCommit": None, "headRefOid": SHA, "headRefName": BRANCH, "baseRefName": "trunk",
        "isCrossRepository": False, "mergeStateStatus": "CLEAN", "body": marker(SHA),
        "labels": {"nodes": [{"name": "land"}]}}), **fields}


def head(**fields):
    return {**pull()["head"], **fields}


class ReadPullRequest(unittest.TestCase):
    def status(self, answer, rc=0):
        self.calls = []

        def run(argv, cwd):
            self.calls.append(argv)
            return rc, answer if isinstance(answer, str) else json.dumps(answer)

        state = {"repo": "acme/widgets", "branch": "trunk", "queue": land_queue.LAND_QUEUE}
        return release.release_pr_status(".", run, state, {"url": URL, "sha": SHA, "target": BRANCH})

    def test_open_pull_request_has_the_graphql_shape(self):
        self.assertEqual(self.status(pull()), {
            "state": "OPEN", "headRefOid": SHA, "headRefName": BRANCH, "baseRefName": "trunk",
            "isCrossRepository": False, "mergeStateStatus": "CLEAN", "mergeCommit": None, "body": marker(SHA),
            "labels": {"nodes": [{"name": "land"}]}, "mergeQueueEntry": {"id": "ao-land-queue"},
            "timelineItems": {"nodes": []}})
        self.assertEqual(self.calls, [["gh", "api", "repos/acme/widgets/pulls/42"]])

    def test_only_an_open_labelled_and_marked_pull_request_is_queued(self):
        for fields in ({"labels": []}, {"body": None}, {"body": marker("0" * 40)}, {"state": "closed"}):
            with self.subTest(fields=fields):
                self.assertIsNone(self.status(pull(**fields))["mergeQueueEntry"])

    def test_merge_needs_the_flag_and_a_commit(self):
        for fields, expected in (({"merged": True, "merge_commit_sha": "c" * 40}, ("MERGED", {"oid": "c" * 40})),
                                 ({"merged": False, "merge_commit_sha": "c" * 40}, ("CLOSED", None)),
                                 *(({"merged": True, "merge_commit_sha": sha}, ("MERGED", None))
                                   for sha in (None, "", "c" * 39, "C" * 40, "c" * 40 + "\n", 1))):
            with self.subTest(fields=fields):
                pr = self.status(pull(state="closed", **fields))
                self.assertEqual((pr["state"], pr["mergeCommit"]), expected)

    def test_unknown_merge_state(self):
        for value, expected in ((None, "UNKNOWN"), ("unknown", "UNKNOWN"), ("dirty", "DIRTY"), ("has_hooks", "HAS_HOOKS")):
            self.assertEqual(self.status(pull(mergeable_state=value))["mergeStateStatus"], expected)

    def test_malformed_pull_requests_fail_closed(self):
        without_merged = {key: value for key, value in pull().items() if key != "merged"}
        cases = [None, [], 1, {}, {"message": "ok"}, without_merged, pull(number=41), pull(state="OPEN"),
                 pull(state=None), pull(state="merged"), pull(merged=None), pull(merged="false"), pull(merged=True),
                 pull(state="closed", merged=1), pull(head=None), pull(head=head(sha=None)), pull(head=head(sha="abc")),
                 pull(head=head(ref=1)), pull(head=head(repo="acme/widgets")), pull(head=head(repo={})), pull(base=None),
                 pull(base={"ref": None}), pull(mergeable_state=True), pull(body=1), pull(labels=None), pull(labels={}),
                 pull(labels=["land"]), pull(labels=[{"name": None}])]
        for answer in cases:
            with self.subTest(answer=answer), self.assertRaisesRegex(ValueError, "malformed pull request.*; action:"):
                self.status(answer)
        for text in ("", "not json", json.dumps(pull())[:-1]):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, "malformed JSON.*; action:"):
                self.status(text)

    def test_forks_and_moved_heads_are_not_the_release(self):
        for fields in ({"head": head(repo=None)}, {"head": {"sha": SHA, "ref": BRANCH}},
                       {"head": head(repo={"full_name": "evil/widgets"})}, {"head": head(sha="0" * 40)},
                       {"head": head(ref="other")}, {"base": {"ref": "other"}}):
            with self.subTest(fields=fields), self.assertRaisesRegex(release.SavedQueueReleaseError, "head or target changed"):
                self.status(pull(**fields))

    def test_a_missing_pull_request_is_not_a_failed_read(self):
        with self.assertRaisesRegex(release.SavedQueueReleaseError, "cannot find the saved release PR"):
            self.status("gh: Not Found (HTTP 404)", rc=1)
        with self.assertRaisesRegex(ValueError, "HTTP 502") as raised:
            self.status("HTTP 502", rc=1)
        self.assertNotIsInstance(raised.exception, release.SavedQueueReleaseError)


class ReadComments(unittest.TestCase):
    def comments(self, pages, **fields):
        self.calls = []

        def run(argv, cwd):
            self.calls.append(argv)
            return 0, json.dumps(pages)

        pr = {"state": "OPEN", "labels": {"nodes": []}, **fields}
        land_queue.read_land_comments(".", run, {"repo": "acme/widgets"}, URL, pr)
        return pr.get("comments")

    def test_every_page_is_read_and_only_bots_are_bots(self):
        pages = [[{"body": "a", "user": {"type": "Bot"}}],
                 [{"body": None, "user": {"type": "User"}}, {"body": "c", "user": None}]]
        self.assertEqual(self.comments(pages), {"nodes": [
            comment("a"), comment(None, "User"), {"body": "c", "author": None}]})
        self.assertEqual(self.calls, [["gh", "api", "repos/acme/widgets/issues/42/comments?per_page=100",
                                       "--paginate", "--slurp"]])

    def test_comments_are_read_only_for_an_ejection(self):
        for state, name, reads in (("OPEN", "land", 0), ("OPEN", "LAND-urgent", 0), ("OPEN", "bug", 1),
                                   ("CLOSED", "land", 1), ("MERGED", "bug", 0)):
            with self.subTest(state=state, name=name):
                self.comments([[]], state=state, labels={"nodes": [{"name": name}]})
                self.assertEqual(len(self.calls), reads)

    def test_malformed_comments_fail_closed(self):
        user = {"type": "Bot"}
        for pages in (None, {}, [], [None], [{}], [[None]], [[], [1]], [[{}]], [[{"body": 1, "user": user}]],
                      [[{"body": "x"}]], [[{"body": "x", "user": "ghost"}]], [[{"body": "x", "user": {}}]]):
            with self.subTest(pages=pages), self.assertRaisesRegex(ValueError, "malformed.*; action:"):
                self.comments(pages)


class FindOpenPullRequest(unittest.TestCase):
    def find(self, pages, target=BRANCH):
        self.calls = []

        def run(argv, cwd):
            self.calls.append(argv)
            return 0, json.dumps(pages)

        return release.find_open_release_pr(".", run, {"repo": "acme/widgets", "branch": "trunk"}, target)

    def test_first_pull_request_of_this_repository_branch_and_base(self):
        wrong = [pull(head=head(repo=None)), pull(head=head(repo={"full_name": "evil/widgets"})),
                 pull(head=head(ref="release/v1.0.10")), pull(base={"ref": "other"})]
        self.assertEqual(self.find([wrong, [pull(html_url=url(7)), pull()]]), url(7))
        self.assertEqual(self.calls, [[
            "gh", "api", "repos/acme/widgets/pulls?state=open&head=acme%3Arelease%2Fv1.0.1&base=trunk&per_page=100",
            "--paginate", "--slurp"]])
        self.assertEqual((self.find([wrong]), self.find([[]])), ("", ""))

    def test_malformed_lists_fail_closed(self):
        for pages in (None, {}, {"message": "x"}, [], [None], [{}], [[None]], [[pull(), 1]], [[pull(html_url=None)]],
                      [[pull(html_url="")]], [[pull(head=None)]], [[pull(base=None)]], [[pull(state="closed")]]):
            with self.subTest(pages=pages), self.assertRaisesRegex(ValueError, "malformed.*; action:"):
                self.find(pages)


class SpentGraphqlQuota(unittest.TestCase):
    """The forge refuses every GraphQL call unless the live rules name the native queue."""

    def setUp(self):
        self.forge = Forge(self)

    def reads(self, *prefix):
        return [argv for argv in self.forge.calls if argv[:len(prefix)] == list(prefix)]

    def test_lifecycle_uses_no_graphql_and_reads_no_comments_while_queued(self):
        forge = self.forge
        self.assertEqual(forge.release(lambda: None, lambda: None, wait=20), 0, forge.lines)
        comments = ["gh", "api", "repos/acme/widgets/issues/1/comments?per_page=100", "--paginate", "--slurp"]
        self.assertEqual(forge.calls.count(comments), 1, "only before the first admission")
        self.assertEqual(forge.release(forge.land, forge.merged), 0, forge.lines)
        self.assertEqual(forge.tag(), forge.merge)
        self.assertEqual((self.reads("gh", "api", "graphql"), self.reads("gh", "pr", "list")), ([], []))

    def test_native_queue_still_reads_graphql(self):
        self.forge.rules = NATIVE_RULES
        self.assertEqual(self.forge.release(), 0, self.forge.lines)
        self.assertEqual(self.reads("gh", "api", "repos/acme/widgets/pulls/1"), [])
        self.assertTrue(self.reads("gh", "api", "graphql"))

    def test_a_closed_pull_request_that_kept_its_label_is_replaced(self):
        forge = self.forge
        forge.release()
        forge.commit(repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT.replace("bump: patch", "bump: minor"))
        forge.prs[1]["state"] = "CLOSED"
        self.assertEqual(forge.release(), 0, forge.lines)
        self.assertEqual((len(forge.prs), forge.saved()["version"]), (2, "1.1.0"))

    def test_unreadable_rules_do_not_hide_a_finished_pull_request(self):
        for rules in (LAND_RULES, NATIVE_RULES):
            with self.subTest(rules=rules):
                self.forge = forge = Forge(self)
                forge.rules = rules

                def merge(forge=forge, rules=rules):
                    forge.land()
                    forge.merged()
                    forge.rules = UNREADABLE
                    forge.graphql_open = rules == NATIVE_RULES

                self.assertEqual(forge.release(merge), 0, forge.lines)
                self.assertEqual(forge.tag(), forge.merge)

    def test_polls_slow_down_and_restart_on_a_change(self):
        forge = self.forge
        waits = []
        steps = [lambda: None] * 7 + [forge.land] + [lambda: None] * 2
        self.assertEqual(forge.release(*steps, wait=375, waits=waits), 0, forge.lines)
        self.assertEqual(waits, [10, 15, 22, 33, 50, 60, 60, 60, 10, 15, 22, 18])


class PinPolls(test_release_land_queue.PinLandQueue):
    """Pins through the same queue; the inherited cases run in their own module."""

    def test_merged_without_a_commit_keeps_waiting(self):
        self.queue.merge = None

        def on_poll():
            if len(self.sleeps) == 2:
                self.queue.merge = {"oid": "c" * 40}
            self.queue.state = "MERGED"

        self.publish(on_poll=on_poll)
        self.assertEqual(self.sleeps, [10, 10])

    def test_queued_polls_slow_down_and_read_no_comments(self):
        self.state.update(wait_seconds=1000)

        def on_poll():
            if len(self.sleeps) == 4:
                self.queue.state = "MERGED"

        self.publish(on_poll=on_poll)
        self.assertEqual(self.sleeps, [10, 15, 22, 33])
        self.assertEqual(self.queue.reads, ["pulls/42", "issues/42/comments?per_page=100"] + ["pulls/42"] * 4)

    def test_closed_pin_reports_the_failure_comment(self):
        def close():
            self.queue.eject()
            self.queue.state, self.queue.labels = "CLOSED", ["land"]

        with self.assertRaisesRegex(ValueError, "closed without merging: ao-land-failure: 42:[0-9a-f]{40}:7 validate failed"):
            self.publish(on_poll=close)

    def test_waiting_for_the_engine_build_slows_down(self):
        self.ready, self.state["wait_seconds"] = False, 1000

        def on_poll():
            self.ready = len(self.sleeps) >= 3
            if len(self.sleeps) == 4:
                self.queue.state = "MERGED"

        self.publish(on_poll=on_poll)
        self.assertEqual(self.sleeps, [10, 15, 22, 10])


for name in dir(test_release_land_queue.PinLandQueue):
    if name.startswith("test_") and name not in vars(PinPolls):
        setattr(PinPolls, name, None)


if __name__ == "__main__":
    unittest.main()
