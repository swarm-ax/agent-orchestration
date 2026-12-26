"""Exercise pinned release plans against local Git history and a simulated forge."""

import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

from tests import test_repo, test_repo_release_queue
from tests._isolation import isolate_module
from tests.test_repo import git, repo, write

setUpModule = isolate_module
LATER_FRAGMENT = "changes/later.md"
RELEASE_BRANCH = "release/v1.0.1"
RELEASE_REF = f"refs/heads/{RELEASE_BRANCH}"


class TestReleaseCut(unittest.TestCase):
    prepare = test_repo.TestRelease.prepare
    queue_status = test_repo_release_queue.TestQueuedRelease.queue_status
    admission = test_repo_release_queue.TestQueuedRelease.admission

    def setUp(self):
        env = patch.dict(os.environ, CI="")
        env.start()
        self.addCleanup(env.stop)

    def run_release(self, root, publish, **options):
        return test_repo.TestRelease.run_release(self, root, publish, check_fn=lambda _: repo.Report(), **options)

    def advance(self, root, path, text):
        write(root, path, text)
        git(root, "add", "--", path)
        git(root, "commit", "-qm", f"Add {path}")
        git(root, "push", "-q", "origin", "trunk")
        return git(root, "rev-parse", "HEAD").strip()

    def cut_fixture(self):
        root, remote = self.prepare()
        cut = self.advance(root, repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT)
        return root, remote, cut

    def assert_refused(self, root, remote, cut, expected, *, queue=None):
        remote_refs = git(remote, "show-ref")
        local_refs = git(root, "show-ref", "--heads", "--tags")
        rc, lines, calls = self.run_release(root, True, cut=cut, queue=queue)
        self.assertEqual(rc, 1, lines)
        self.assertIn(expected, "\n".join(lines))
        self.assertIn("action: ", "\n".join(lines))
        self.assertEqual(git(remote, "show-ref"), remote_refs)
        self.assertEqual(git(root, "show-ref", "--heads", "--tags"), local_refs)
        self.assertFalse(any(call[:2] in (("git", "commit"), ("git", "push"), ("git", "tag"))
                             or call[:3] in (("gh", "pr", "create"), ("gh", "release", "create"))
                             or any("mutation(" in arg for arg in call) for call in calls))
        return lines

    def test_older_cut_releases_its_fragments_and_tags_the_landed_commit(self):
        root, remote, cut = self.cut_fixture()
        tip = self.advance(root, LATER_FRAGMENT, repo.FIX_FRAGMENT.replace("bump: patch", "bump: minor"))
        rc, lines, calls = self.run_release(root, True, cut=cut)
        self.assertEqual(rc, 0, lines)
        self.assertTrue(any(call[:3] == ("gh", "pr", "create") and call[call.index("--base") + 1] == "trunk"
                            for call in calls))
        self.assertEqual(git(remote, "rev-parse", f"{RELEASE_REF}^").strip(), cut)
        self.assertEqual(git(remote, "rev-parse", "trunk").strip(), tip)
        self.assertNotIn(repo.FIX_FRAGMENT_PATH, git(remote, "ls-tree", "-r", "--name-only", RELEASE_REF, "changes"))
        self.assertNotIn(LATER_FRAGMENT, git(remote, "ls-tree", "-r", "--name-only", RELEASE_REF, "changes"))

        git(root, "fetch", "origin", RELEASE_REF)
        git(root, "merge", "--squash", "FETCH_HEAD")
        git(root, "commit", "-qm", f"Release v1.0.1 (cut {cut}) (#1)")
        merged = git(root, "rev-parse", "HEAD").strip()
        self.advance(root, "unrelated.txt", "Later work\n")
        self.assert_refused(root, remote, None, f"existing release was cut from {cut}")
        rc, lines, _ = self.run_release(root, True, cut=cut)
        self.assertEqual(rc, 0, lines)
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)
        self.assertTrue(Path(root, LATER_FRAGMENT).is_file())
        self.assertEqual(repo.release_plan(root, "HEAD")[2], [LATER_FRAGMENT])

    def test_side_branch_or_unknown_cut_is_refused_without_writes(self):
        root, remote, cut = self.cut_fixture()
        git(root, "switch", "-qc", "side")
        git(root, "commit", "--allow-empty", "-qm", "Unmerged side commit")
        side = git(root, "rev-parse", "HEAD").strip()
        git(root, "switch", "-q", "trunk")
        self.assertNotEqual(side, cut)
        self.assert_refused(root, remote, side, "is not an ancestor of origin/trunk")
        self.assert_refused(root, remote, "0" * 40, "cannot resolve cut")

    def test_branch_retry_after_main_moves_requires_the_same_cut(self):
        root, remote, cut = self.cut_fixture()
        rc, lines, _ = self.run_release(root, True, cut=cut, fail_pr=True)
        self.assertEqual(rc, 1, lines)
        self.assertIn("HTTP 502", "\n".join(lines))
        original = git(remote, "rev-parse", RELEASE_REF)
        tip = self.advance(root, LATER_FRAGMENT, repo.FIX_FRAGMENT)
        for requested in (None, tip):
            with self.subTest(requested=requested):
                lines = self.assert_refused(root, remote, requested, f"existing release was cut from {cut}")
                self.assertIn(f"--cut {cut}", lines[-1])
        rc, lines, calls = self.run_release(root, True, cut=cut)
        self.assertEqual(rc, 0, lines)
        self.assertIn(f"--cut {cut}", lines[-1])
        self.assertEqual(git(remote, "rev-parse", RELEASE_REF), original)
        self.assertFalse(any(call[:2] == ("git", "push") for call in calls))

    def test_queue_retry_and_conflict_recut_keep_the_explicit_cut(self):
        root, remote, cut = self.cut_fixture()
        removal, closed = None, False

        def queue(argv):
            nonlocal closed
            if argv[:3] == ["gh", "api", "graphql"]:
                if "pullRequest(number:" in argv[6]:
                    status = self.queue_status(root, removal=None if closed else removal)
                    return 0, json.dumps({"data": {"repository": {"pullRequest": status}}})
                return self.admission(test_repo_release_queue.READMITTED if closed else test_repo_release_queue.ADMITTED)
            if argv[:3] == ["gh", "pr", "close"]:
                closed = True
                return 0, ""
            if argv[:3] == ["gh", "pr", "create"]:
                return 0, f"https://github.com/acme/widgets/pull/{2 if closed else 1}"
            if argv[:3] == ["gh", "pr", "checks"]:
                return 0, '[{"bucket": "pass"}]'
            return None

        rc, lines, _ = self.run_release(root, True, cut=cut, queue=queue)
        self.assertEqual(rc, 0, lines)
        self.assertIn("(queued)", lines[-1])
        tip = self.advance(root, LATER_FRAGMENT, repo.FIX_FRAGMENT.replace("bump: patch", "bump: minor"))
        for requested in (None, tip):
            with self.subTest(requested=requested):
                self.assert_refused(root, remote, requested, f"--cut {cut}", queue=queue)
        rc, lines, calls = self.run_release(root, True, cut=cut, queue=queue)
        self.assertEqual(rc, 0, lines)
        self.assertFalse(any(call[:2] == ("git", "push") for call in calls))

        removal = "merge_conflict"
        rc, lines, _ = self.run_release(root, True, cut=cut, queue=queue)
        self.assertEqual(rc, 0, lines)
        self.assertTrue(closed)
        self.assertIn("pull/2", lines[-1])
        self.assertEqual(git(remote, "rev-parse", f"{RELEASE_REF}^").strip(), cut)
        saved = json.loads(git(root, "config", "--local", "--get", repo.repo_release.ACTIVE_RELEASE_KEY))
        self.assertEqual(saved["cut"], cut)
        self.assertTrue(saved["pinned_cut"])

    def test_cut_at_or_before_current_remote_tag_is_refused(self):
        root, remote, before = self.cut_fixture()
        tagged = self.advance(root, "tagged.txt", "Version 1.0.0\n")
        git(remote, "tag", "-f", "v1.0.0", tagged)
        self.advance(root, LATER_FRAGMENT, repo.FIX_FRAGMENT)
        for requested in (before, tagged):
            with self.subTest(requested=requested):
                self.assert_refused(root, remote, requested, f"is not strictly newer than v1.0.0 ({tagged})")

    def test_abbreviated_cut_prints_full_sha_and_pinned_publish_command(self):
        root, _, cut = self.cut_fixture()
        tip = self.advance(root, LATER_FRAGMENT, repo.FIX_FRAGMENT)
        full = self.run_release(root, False, cut=cut, perf_runs=0)
        abbreviated = self.run_release(root, False, cut=cut[:8], perf_runs=0)
        self.assertEqual(full[:2], abbreviated[:2])
        rc, lines, _ = abbreviated
        self.assertEqual(rc, 0, lines)
        self.assertIn(f"cut: {cut} (origin/trunk is {tip}, 1 commit(s) later stay unreleased)", lines)
        self.assertIn("--publish", lines[-1])
        self.assertIn(f"--cut {cut}", lines[-1])

    def test_commit_mode_refuses_cut_without_writes(self):
        root, remote = self.prepare(mode="commit")
        cut = self.advance(root, repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT)
        self.assert_refused(root, remote, cut, "--cut requires release.mode=pr")

    def test_legacy_plan_is_identical_with_cut_omitted_or_none_in_ci(self):
        root, _, _ = self.cut_fixture()
        _, expected, _ = self.run_release(root, False, perf_runs=0)
        with patch.dict(os.environ, CI="true"):
            default = self.run_release(root, False, perf_runs=0)
            explicit_default = self.run_release(root, False, cut=None, perf_runs=0)
        self.assertEqual(default, explicit_default)
        self.assertEqual(default[:2], (0, expected))
        self.assertFalse(any(call[:3] == ("git", "ls-remote", "--heads") for call in default[2]))
        self.assertFalse(any(line.startswith("cut:") for line in expected))

    def test_ci_refuses_explicit_cut_before_running_release_commands(self):
        root, _, cut = self.cut_fixture()
        with patch.dict(os.environ, CI="true"):
            rc, lines, calls = self.run_release(root, False, cut=cut, perf_runs=0)
        self.assertEqual(rc, 1, lines)
        self.assertIn(f"action: run python3 tools/repo.py release --cut {cut} locally", lines[-1])
        self.assertEqual(calls, [])
