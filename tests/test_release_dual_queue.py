"""Land release PRs through the queue GitHub's live rules enforce, with a local bare remote and a simulated GitHub."""

import json
import os
import shutil
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tests import test_repo
from tests._isolation import isolate_module
from tests._release_forge import RATE_LIMITED, RULES, lists_pulls, rest_answer
from tests.test_release_land_queue import CERTIFIED, CLI, NATIVE, VERIFIED, answer, comment, failure, marker, required
from tests.test_repo import git, repo, write

setUpModule = isolate_module
LAND_RULES, NATIVE_RULES = [[required(VERIFIED, CERTIFIED)]], [[NATIVE]]


def url(number):
    return f"https://github.com/acme/widgets/pull/{number}"


class Forge:
    """GitHub, both merge queues and the queue CLI for release PRs of a local bare remote."""

    def __init__(self, test):
        self.test = test
        self.root, self.remote = test_repo.TestRelease.prepare(test)
        self.commit(repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT)
        self.rules, self.prs, self.calls, self.lines = LAND_RULES, {}, [], []
        self.enqueued, self.admitted, self.releases, self.list_fails = [], [], [], False
        self.graphql_open = False

    def pull(self, number):
        pr = self.prs[number]
        pr["headRefOid"] = git(self.remote, "for-each-ref", "--format=%(objectname)",
                               "refs/heads/" + pr["headRefName"]).strip() or pr["headRefOid"]
        return pr

    def graphql(self, argv):
        if "enqueuePullRequest" in argv[6]:
            number = int(next(arg for arg in argv if arg.startswith("id=PR")).removeprefix("id=PR"))
            entry = {"id": "entry", "enqueuedAt": f"2026-12-14T00:0{len(self.admitted)}:00Z"}
            self.admitted.append(number)
            self.prs[number]["mergeQueueEntry"] = entry
            return 0, json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": entry}}})
        number = int(next(arg for arg in argv if arg.startswith("number=")).removeprefix("number="))
        return answer({"pullRequest": self.pull(number)})

    def create(self, branch):
        number = len(self.prs) + 1
        self.prs[number] = {
            "id": f"PR{number}", "state": "OPEN", "headRefOid": "", "headRefName": branch, "baseRefName": "trunk",
            "isCrossRepository": False, "mergeStateStatus": "CLEAN", "mergeCommit": None, "mergeQueueEntry": None,
            "timelineItems": {"nodes": []}, "labels": {"nodes": []}, "body": "", "comments": {"nodes": []}}
        self.pull(number)
        return 0, url(number)

    def run(self, argv, cwd):
        self.calls.append(argv)
        if argv == ["git", "remote", "get-url", "origin"]:
            return 0, "https://github.com/acme/widgets.git\n"
        if argv == RULES:
            return self.rules if isinstance(self.rules, tuple) else (0, json.dumps(self.rules))
        if argv[:3] == ["gh", "api", "graphql"]:
            return self.graphql(argv) if self.graphql_open or self.rules == NATIVE_RULES else RATE_LIMITED
        if lists_pulls(argv) and self.list_fails:
            return 1, "HTTP 502"
        for number in self.prs:
            self.pull(number)
        if (response := rest_answer(argv, self.prs)) is not None:
            return response
        if CLI in argv:
            self.test.assertEqual((argv[:2], argv[4], argv[6]), (["env", "GITHUB_REPOSITORY=acme/widgets"], "enqueue", "--head"))
            number = int(argv[5])
            if "hold" in [label["name"] for label in self.prs[number]["labels"]["nodes"]]:
                return 1, f"rejected: #{number} hold-label"
            self.enqueued.append((number, argv[7]))
            self.prs[number].update(body=marker(argv[7]), labels={"nodes": [{"name": "land"}]})
            return 0, ""
        if argv[:3] == ["gh", "pr", "create"]:
            return self.create(argv[argv.index("--head") + 1])
        if argv[:3] == ["gh", "pr", "close"]:
            self.prs[int(argv[3].rsplit("/", 1)[1])]["state"] = "CLOSED"
            return 0, ""
        if argv[:3] == ["gh", "pr", "checks"]:
            return 0, '[{"bucket": "pass"}]'
        if argv[:3] == ["gh", "release", "view"]:
            return (0, "published") if argv[3] in self.releases else (1, "release not found")
        if argv[:3] == ["gh", "release", "create"]:
            self.releases.append(argv[3])
            return 0, ""
        return (0, "") if argv[:2] == ["env", "GOLDEN_UPDATE=1"] else repo.sh(argv, cwd)

    def release(self, *steps, wait=None, root=None, waits=None, **options):
        """Run `release --publish`; each step happens during one poll wait."""
        now, pending, self.lines = [0.0], list(steps), []

        def sleep(seconds):
            now[0] += seconds
            if waits is not None:
                waits.append(round(seconds))
            if pending:
                pending.pop(0)()

        clock = SimpleNamespace(monotonic=lambda: now[0], sleep=sleep)
        with (patch.object(repo.repo_release, "time", clock),
              patch.object(repo.repo_release, "release_notice_lines", return_value=[])):
            rc = repo.cmd_release(root or self.root, True, self.run, lambda _: repo.Report(), out=self.lines.append,
                                  wait_seconds=10 * len(steps) if wait is None else wait, **options)
        self.test.assertEqual(pending, [], self.lines)
        return rc

    def commit(self, path, text):
        write(self.root, path, text)
        git(self.root, "add", "-A")
        git(self.root, "commit", "-qm", f"Change {path}")
        git(self.root, "push", "-q", "origin", "trunk")

    def land(self, number=1):
        """Push the queue's two-parent merge; GitHub still reports the PR open and the queue drops the label."""
        head = self.pull(number)["headRefOid"]
        git(self.root, "fetch", "-q", "origin", "refs/heads/" + self.prs[number]["headRefName"])
        git(self.root, "merge", "-q", "--no-ff", "-m", f"Merge #{number}", head)
        git(self.root, "push", "-q", "origin", "trunk")
        self.merge = git(self.root, "rev-parse", "HEAD").strip()
        self.test.assertEqual(git(self.root, "rev-parse", "HEAD^2").strip(), head)
        self.prs[number].update(labels={"nodes": []}, mergeQueueEntry=None, mergeStateStatus="DIRTY")

    def merged(self, number=1):
        self.prs[number].update(state="MERGED", mergeCommit={"oid": self.merge})

    def eject(self, detail=None, number=1, labels=()):
        self.prs[number]["labels"] = {"nodes": [{"name": name} for name in labels]}
        if detail:
            head = self.pull(number)["headRefOid"]
            self.prs[number]["comments"] = {"nodes": [comment(f"{failure(number, head)}\n{detail}")]}

    def saved(self):
        rc, text = repo.sh(["git", "config", "--local", "--get", repo.repo_release.ACTIVE_RELEASE_KEY], self.root)
        return json.loads(text) if rc == 0 else None

    def tag(self):
        rc, text = repo.sh(["git", "rev-parse", "refs/tags/v1.0.1^{commit}"], self.remote)
        return text.strip() if rc == 0 else None

    def fresh_clone(self):
        """Another clone: no saved attempt, on the current default branch."""
        root = test_repo.fixture_dir(self.test)
        shutil.rmtree(root)
        git(self.root, "clone", "-q", self.remote, root)
        for name, value in (("name", "fixture"), ("email", "fixture@example.com")):
            git(root, "config", f"user.{name}", value)
        return root


class ReleaseLandQueue(unittest.TestCase):
    """`release --publish` through ao-land-queue."""

    def setUp(self):
        env = patch.dict(os.environ, CI="")
        env.start()
        self.addCleanup(env.stop)
        self.forge = Forge(self)

    def says(self, text):
        self.assertIn(text, "\n".join(self.forge.lines))

    def advance(self, bump=None):
        """Move the default branch, compatibly or across the release's own fragment."""
        if bump:
            self.forge.commit(repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT.replace("bump: patch", f"bump: {bump}"))
        else:
            self.forge.commit("unrelated.txt", "Later work\n")

    def test_lifecycle_publishes_only_after_github_reports_the_merge(self):
        forge, seen = self.forge, []

        def landed():
            forge.land()
            seen.append(forge.tag())

        self.assertEqual(forge.release(lambda: seen.append(forge.saved()), landed,
                                       lambda: (seen.append(forge.tag()), forge.merged())), 0, forge.lines)
        self.assertTrue(seen[0]["land_admitted"])
        self.assertEqual(seen[1:], [None, None])
        self.assertEqual(forge.enqueued, [(1, forge.prs[1]["headRefOid"])])
        self.assertEqual((forge.tag(), forge.releases, forge.admitted), (forge.merge, ["v1.0.1"], []))
        self.assertEqual((len(forge.prs), forge.saved()), (1, None))
        self.says("ok: released v1.0.1")

    def test_own_landed_merge_waits_across_runs(self):
        forge = self.forge
        self.assertEqual(forge.release(), 0, forge.lines)
        self.says("(queued in ao-land-queue); action: rerun")
        forge.land()
        for rules in (LAND_RULES, NATIVE_RULES, LAND_RULES):
            forge.rules = rules
            self.assertEqual(forge.release(lambda: None), 0, forge.lines)
            self.says("landed; awaiting GitHub's merge status")
        forge.prs[1]["state"] = "MERGED"
        self.assertEqual(forge.release(), 0, forge.lines)
        self.says("landed; awaiting GitHub's merge status")
        self.assertEqual((forge.tag(), forge.releases, forge.admitted, len(forge.prs)), (None, [], [], 1))
        self.assertNotIn(["gh", "pr", "close", url(1)], forge.calls)
        forge.merged()
        self.assertEqual(forge.release(), 0, forge.lines)
        self.assertEqual(forge.tag(), forge.merge)

    def test_f1_native_squash_waits_for_the_merge_commit(self):
        for wait in (0, 10):
            with self.subTest(wait=wait):
                self.forge = forge = Forge(self)
                forge.rules = NATIVE_RULES
                forge.release()
                forge.merge = self.compete()
                forge.prs[1].update(state="MERGED", mergeQueueEntry=None)
                if wait:
                    seen = []
                    self.assertEqual(forge.release(lambda forge=forge, seen=seen: (
                        seen.append((forge.tag(), forge.releases[:])), forge.merged())), 0, forge.lines)
                    self.assertEqual(seen, [(None, [])])
                else:
                    self.assertEqual(forge.release(), 0, forge.lines)
                    self.says(f"ok: release PR {url(1)} (landed; awaiting GitHub's merge status)")
                    self.assertEqual((forge.tag(), forge.releases, forge.saved()["url"]), (None, [], url(1)))
                    forge.merged()
                    self.assertEqual(forge.release(), 0, forge.lines)
                self.assertEqual((forge.tag(), forge.releases, forge.saved()), (forge.merge, ["v1.0.1"], None))
                self.assertEqual((len(forge.prs), forge.admitted), (1, [1]))

    def test_f3_landed_head_is_reported_with_or_without_the_land_label(self):
        fetch = ["git", "fetch", "--quiet", "origin", "+refs/heads/trunk:refs/remotes/origin/trunk"]
        for labels in ([{"name": "land"}], []):
            with self.subTest(labels=labels):
                self.forge = forge = Forge(self)
                forge.release()
                forge.land()
                forge.prs[1]["labels"] = {"nodes": labels}
                saved = {key: value for key, value in forge.saved().items() if key != "land_admitted"}
                repo.repo_release.save_queue_release(forge.root, repo.sh, saved)
                forge.calls = []
                self.assertEqual(forge.release(), 0, forge.lines)
                self.says("(landed; awaiting GitHub's merge status)")
                self.assertEqual(forge.saved(), saved)
                self.assertEqual(forge.calls.count(fetch), 3, "one for the plan, one at the start and one for the poll")

    def test_own_merge_of_a_closed_pr_is_published_not_repeated(self):
        forge = self.forge
        forge.release()
        forge.land()
        forge.prs[1]["state"] = "CLOSED"
        self.assertEqual(forge.release(), 0, forge.lines)
        self.assertEqual((forge.tag(), len(forge.prs), forge.saved()), (forge.merge, 1, None))

    def test_cutover_between_polls_in_both_directions(self):
        for first, second in ((NATIVE_RULES, LAND_RULES), (LAND_RULES, NATIVE_RULES)):
            with self.subTest(first=first):
                forge, saved = Forge(self), []
                forge.rules = first

                def switch(forge=forge, saved=saved, second=second):
                    saved.append(forge.saved())
                    forge.rules = second
                    forge.prs[1]["mergeQueueEntry"] = None

                self.assertEqual(forge.release(switch, lambda forge=forge: forge.land(),
                                               lambda forge=forge: forge.merged()), 0, forge.lines)
                self.assertEqual((len(forge.enqueued), forge.admitted, len(forge.prs)), (1, [1], 1))
                self.assertEqual(forge.tag(), forge.merge)
                self.assertEqual("land_admitted" in saved[0], first is LAND_RULES)

    def test_cutover_clears_only_the_state_of_the_other_queue(self):
        forge = self.forge
        forge.rules = NATIVE_RULES
        forge.release()
        native = forge.saved()
        self.assertIn("enqueued_at", native)
        forge.rules, forge.prs[1]["mergeQueueEntry"] = LAND_RULES, None
        forge.release()
        land = forge.saved()
        self.assertEqual(land, {**{k: v for k, v in native.items() if k != "enqueued_at"}, "land_admitted": True})
        forge.eject()
        forge.rules = NATIVE_RULES
        self.assertEqual(forge.release(), 0, forge.lines)
        self.assertEqual(forge.saved(), {**native, "enqueued_at": "2026-12-14T00:01:00Z"})

    def test_ejection_recuts_a_stale_release(self):
        cases = (("main-conflict", None, "CLEAN", None), (None, None, "DIRTY", None), ("validate failed", "minor", "CLEAN", None),
                 ("main-conflict", None, "CLEAN", "cut"))
        for detail, bump, status, pinned in cases:
            with self.subTest(detail=detail, bump=bump, status=status, pinned=pinned):
                self.forge = forge = Forge(self)
                options = {"cut": git(forge.root, "rev-parse", "HEAD").strip()} if pinned else {}
                forge.release(**options)
                self.advance(bump)
                forge.eject(detail)
                forge.prs[1]["mergeStateStatus"] = status
                self.assertEqual(forge.release(**options), 0, forge.lines)
                self.says(f"{url(2)} (queued in ao-land-queue)")
                self.assertEqual([pr["state"] for pr in forge.prs.values()], ["CLOSED", "OPEN"])
                self.assertEqual([number for number, _ in forge.enqueued], [1, 2])
                cut = options.get("cut") or git(forge.root, "rev-parse", "HEAD").strip()
                self.assertEqual((forge.saved()["cut"], forge.saved().get("pinned_cut")), (cut, True if pinned else None))
                if pinned:
                    forge.eject(detail, number=2)
                    self.assertEqual(forge.release(**options), 1, forge.lines)
                    self.says("still conflicts with")
                    self.assertEqual(len(forge.prs), 2)

    def test_other_ejections_stop_with_the_cause_and_keep_the_attempt(self):
        cases = (("validate failed", False, ()), ("main-conflict", False, ()), ("validate failed", True, ()), (None, False, ()),
                 ("unresolved-threads", True, ()), ("main-conflict", True, ("hold",)))
        for detail, moved, labels in cases:
            with self.subTest(detail=detail, moved=moved, labels=labels):
                self.forge = forge = Forge(self)
                forge.release()
                saved = forge.saved()
                if moved:
                    self.advance()
                forge.eject(detail, labels=labels)
                for _ in range(2):
                    self.assertEqual(forge.release(), 1, forge.lines)
                    self.says(f"{url(1)} was ejected from ao-land-queue at {saved['sha']}")
                    self.says(f"{CLI} enqueue 1 --head {saved['sha']}")
                    self.says(detail or "ejected")
                    self.assertNotIn("unset-all", "\n".join(forge.lines))
                self.assertEqual((forge.saved(), len(forge.enqueued), len(forge.prs)), (saved, 1, 1))
                forge.prs[1]["labels"] = {"nodes": [{"name": "land"}]}
                self.assertEqual(forge.release(), 0, forge.lines)

    def test_hold_on_a_conflicting_release_is_not_replaced(self):
        forge = self.forge
        forge.release()
        self.advance("minor")
        forge.eject(labels=("hold",))
        forge.prs[1]["mergeStateStatus"] = "DIRTY"
        self.assertEqual(forge.release(), 1, forge.lines)
        self.assertEqual((len(forge.prs), forge.prs[1]["state"]), (1, "OPEN"))

    def test_pinned_cut_resumes_and_publishes(self):
        forge = self.forge
        cut = git(forge.root, "rev-parse", "HEAD").strip()
        self.advance()
        self.assertEqual(forge.release(cut=cut), 0, forge.lines)
        self.assertEqual((forge.saved()["cut"], forge.saved()["pinned_cut"]), (cut, True))
        self.assertEqual(forge.release(forge.land, forge.merged, cut=cut), 0, forge.lines)
        self.assertEqual((forge.tag(), len(forge.enqueued)), (forge.merge, 1))

    def compete(self):
        """Another PR squashes the same release onto the default branch."""
        forge = self.forge
        git(forge.root, "fetch", "-q", "origin", "refs/heads/release/v1.0.1")
        git(forge.root, "merge", "-q", "--squash", "FETCH_HEAD")
        git(forge.root, "commit", "-qm", "A different PR releases v1.0.1")
        git(forge.root, "push", "-q", "origin", "trunk")
        return git(forge.root, "rev-parse", "HEAD").strip()

    def test_genuine_competitor_wins_and_the_obsolete_pr_is_retired(self):
        forge = self.forge
        forge.release()
        winner = self.compete()
        self.assertEqual(forge.release(), 0, forge.lines)
        self.assertEqual(forge.tag(), winner)
        self.says(f"after {url(1)} leaves the queue")
        self.assertEqual(forge.prs[1]["state"], "OPEN")
        forge.eject("main-conflict")
        self.assertEqual(forge.release(), 0, forge.lines)
        self.assertEqual((forge.prs[1]["state"], forge.saved(), len(forge.prs)), ("CLOSED", None, 1))
        self.assertEqual(git(forge.remote, "branch", "--list", "release/v1.0.1"), "")

    def test_competing_release_is_never_our_own_merge(self):
        forge, competing = self.forge, repo.repo_release.competing_release
        forge.release()
        active = forge.saved()
        forge.land()
        self.assertIsNone(competing(forge.root, repo.sh, active, forge.merge))
        self.assertEqual(competing(forge.root, repo.sh, {**active, "sha": None}, forge.merge),
                         (forge.merge, "1.0.1"))

    def test_c6_fresh_clone_adopts_the_queued_pr_only_after_finding_it(self):
        forge = self.forge
        forge.release()
        first = forge.saved()
        self.advance()
        forge.root = forge.fresh_clone()
        forge.list_fails = True
        self.assertEqual(forge.release(), 1, forge.lines)
        self.assertIsNone(forge.saved())
        forge.list_fails = False
        self.assertEqual(forge.release(), 0, forge.lines)
        self.assertEqual(forge.saved(), first)
        self.assertEqual((len(forge.prs), len(forge.enqueued)), (1, 1))

    def test_f2_fresh_clone_adopts_a_queued_release_of_a_lower_bump(self):
        for bump in ("minor", "major"):
            with self.subTest(bump=bump):
                self.forge = forge = Forge(self)
                forge.release()
                first = forge.saved()
                forge.commit("changes/next.md", repo.FIX_FRAGMENT.replace("bump: patch", f"bump: {bump}"))
                forge.root = forge.fresh_clone()
                self.assertEqual(forge.release(), 0, forge.lines)
                self.assertEqual((forge.saved(), len(forge.prs), len(forge.enqueued)), (first, 1, 1))

    def test_f2_explicit_cut_never_adopts_another_release(self):
        forge = self.forge
        forge.release()
        first = forge.saved()
        forge.commit("changes/next.md", repo.FIX_FRAGMENT)
        same_version = git(forge.root, "rev-parse", "HEAD").strip()
        forge.commit("changes/later.md", repo.FIX_FRAGMENT.replace("bump: patch", "bump: minor"))
        other_version = git(forge.root, "rev-parse", "HEAD").strip()
        forge.root = forge.fresh_clone()
        self.assertEqual(forge.release(cut=same_version), 1, forge.lines)
        self.says(f"existing release was cut from {first['cut']}")
        self.assertEqual((forge.saved(), len(forge.prs)), (None, 1))
        self.assertEqual(forge.release(cut=other_version), 0, forge.lines)
        saved = forge.saved()
        self.assertEqual((saved["cut"], saved["version"], saved["url"]), (other_version, "1.1.0", url(2)))

    def test_f2_unverified_release_branches_are_not_adopted(self):
        forge = self.forge
        forge.create("release/v2.0.0")
        git(forge.root, "push", "-q", "origin", "HEAD:refs/heads/release/v2.0.0")
        self.assertEqual(forge.release(), 0, forge.lines)
        self.assertEqual((forge.saved()["version"], forge.saved()["url"]), ("1.0.1", url(2)))

    def test_c7_landed_release_without_a_saved_url_waits_for_the_merge(self):
        for partial in (False, True):
            with self.subTest(partial=partial):
                self.forge = forge = Forge(self)
                forge.release()
                saved = {key: value for key, value in forge.saved().items() if key not in ("url", "sha", "land_admitted")}
                forge.land()
                forge.root = forge.fresh_clone()
                if partial:
                    repo.repo_release.save_queue_release(forge.root, repo.sh, saved)
                self.assertEqual(forge.release(), 0, forge.lines)
                self.says("landed; awaiting GitHub's merge status")
                self.assertIsNone(forge.tag())
                forge.merged()
                self.assertEqual(forge.release(), 0, forge.lines)
                self.assertEqual((forge.tag(), len(forge.prs)), (forge.merge, 1))

    def test_unclear_rules_stop_the_release_before_any_write(self):
        cases = ([[required(VERIFIED)]], [[required("ao-land-verified", "ao-land-certified")]], [[required("validate")]],
                 [[]], [], (1, "HTTP 502"), (0, "not json"))
        for rules in cases:
            with self.subTest(rules=rules):
                self.forge.rules = rules
                self.assertEqual(self.forge.release(), 1, self.forge.lines)
                self.says("action: inspect with gh api repos/acme/widgets/rules/branches/trunk --paginate --slurp")
        self.assertEqual((self.forge.prs, self.forge.saved()), ({}, None))
        self.assertEqual(git(self.forge.remote, "branch", "--list", "release/*"), "")

    def test_rules_that_break_while_polling_keep_the_attempt(self):
        forge = self.forge
        self.assertEqual(forge.release(lambda: setattr(forge, "rules", [[required(VERIFIED)]])), 1, forge.lines)
        self.says("missing required checks: ao-land-certified")
        self.assertNotIn("unset-all", "\n".join(forge.lines))
        self.assertEqual((forge.saved()["url"], forge.admitted), (url(1), []))

    def test_queue_cli_gets_the_network_timeout(self):
        release = repo.repo_release
        with patch.object(release, "sh", return_value=(0, "")) as sh:
            for argv in (["env", "GITHUB_REPOSITORY=acme/widgets", "node", CLI, "enqueue"], ["node", "other.ts"]):
                release.run_release_command(argv, ".")
        self.assertEqual([call.kwargs["timeout"] for call in sh.call_args_list], [release.RELEASE_NETWORK_TIMEOUT, None])


if __name__ == "__main__":
    unittest.main()
