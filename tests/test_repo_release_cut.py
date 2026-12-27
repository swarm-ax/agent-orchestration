"""Exercise pinned release plans against local Git history and a simulated forge."""

import json
import os
from pathlib import Path
import shlex
import tempfile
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

    def land_release(self, root, cut):
        git(root, "fetch", "origin", RELEASE_REF)
        git(root, "merge", "--squash", "FETCH_HEAD")
        git(root, "commit", "-qm", f"Release v1.0.1 (cut {cut}) (#1)")
        git(root, "push", "-q", "origin", "trunk")
        return git(root, "rev-parse", "HEAD").strip()

    def assert_refused(self, root, remote, cut, expected, **options):
        remote_refs = git(remote, "show-ref")
        local_refs = git(root, "show-ref", "--heads", "--tags")
        rc, lines, calls = self.run_release(root, True, cut=cut, **options)
        self.assertEqual(rc, 1, lines)
        self.assertIn(expected, "\n".join(lines))
        self.assertIn("action: ", "\n".join(lines))
        self.assertEqual(git(remote, "show-ref"), remote_refs)
        self.assertEqual(git(root, "show-ref", "--heads", "--tags"), local_refs)
        self.assertFalse(any(call[:2] in (("git", "commit"), ("git", "push"), ("git", "tag"))
                             or call[:3] in (("gh", "pr", "create"), ("gh", "pr", "close"), ("gh", "release", "create"))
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

        merged = self.land_release(root, cut)
        self.advance(root, "unrelated.txt", "Later work\n")
        self.assert_refused(root, remote, None, f"existing release was cut from {cut}")
        rc, lines, _ = self.run_release(root, True, cut=cut)
        self.assertEqual(rc, 0, lines)
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)
        self.assertTrue(Path(root, LATER_FRAGMENT).is_file())
        self.assertEqual(repo.release_plan(root, "HEAD")[2], [LATER_FRAGMENT])

    def test_every_tracked_engine_path_has_a_classification(self):
        from tools.repo_release_plan import shipped_release_path

        checkout = Path(__file__).resolve().parents[1]
        paths = set(git(checkout, "ls-files", "-z", "engine").rstrip("\0").split("\0"))
        shipped = ("package.json", "pnpm-lock.yaml", "tsconfig.json", "src/native.ts",
                   "tooling/native-build.ts", "tooling/build-node-bundle.ts",
                   "tooling/release-manifest.ts", "tooling/engine-marker.ts")
        excluded = ("README.md", "src/example.process.test.ts", "tooling/release/fixtures/example.ts")
        for path in shipped:
            self.assertTrue(shipped_release_path(f"engine/{path}"), path)
        for path in excluded:
            self.assertFalse(shipped_release_path(f"engine/{path}"), path)
        for path in paths:
            if path.endswith((".test.ts", "/README.md")) or "/fixtures/" in path:
                self.assertFalse(shipped_release_path(path), path)
        self.assertTrue(shipped_release_path("engine/future-build-input/manifest.json"))
        self.assertTrue(shipped_release_path("skills/example/fixtures/helper.test.ts"))

    def land_with_drift(self, root, cut, paths, *, merge=False):
        for path in paths:
            self.advance(root, path, repo.FIX_FRAGMENT if path == LATER_FRAGMENT else "Ahead of cut\n")
        if not merge:
            return self.land_release(root, cut)
        git(root, "fetch", "origin", RELEASE_REF)
        git(root, "merge", "--no-ff", "-qm", f"Release v1.0.1 (cut {cut})", "FETCH_HEAD")
        git(root, "push", "-q", "origin", "trunk")
        return git(root, "rev-parse", "HEAD").strip()

    def test_non_shipped_drift_publishes_without_acceptance(self):
        for paths in ((), ("docs/example.md", "tests/example.py"), ("engine/src/example.process.test.ts",)):
            with self.subTest(paths=paths):
                root, remote, cut = self.cut_fixture()
                rc, lines, _ = self.run_release(root, True)
                self.assertEqual(rc, 0, lines)
                merged = self.land_with_drift(root, cut, paths)
                rc, lines, _ = self.run_release(root, True, queue=lambda _: None)
                self.assertEqual(rc, 0, lines)
                self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)
                for sha in git(root, "rev-list", "--no-merges", f"{cut}..{merged}^1").splitlines():
                    self.assertIn(sha, "\n".join(lines))

    def test_shipped_drift_survives_rerun_and_accepts_only_exact_merge_commit(self):
        for queued, path in ((True, "skills/example/helper.sh"), (False, "engine/new-directory/input.json")):
            with self.subTest(queued=queued, path=path):
                self.check_shipped_drift(queued, path)

    def check_shipped_drift(self, queued, path):
        root, remote, cut = self.cut_fixture()
        merged = None

        def queue(argv):
            if argv[:3] == ["gh", "pr", "checks"]:
                return 0, '[{"bucket": "pass"}]'
            if argv[:3] == ["gh", "api", "graphql"] and "pullRequest(number:" in argv[6]:
                pr = self.queue_status(root, state="MERGED" if merged else "OPEN", merged=merged)
                return 0, json.dumps({"data": {"repository": {"pullRequest": pr}}})
            return self.admission() if argv[:3] == ["gh", "api", "graphql"] else None

        options = {"queue": queue if queued else None}
        rc, lines, _ = self.run_release(root, True, cut=cut, **options)
        self.assertEqual(rc, 0, lines)
        merged = self.land_with_drift(root, cut, (path, LATER_FRAGMENT), merge=True)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        summary = Path(directory.name, "replay summary.json")
        resource = dict(baseline=1, candidate=1, delta=0, ratio=1)
        summary.write_text(json.dumps(dict(status="ok", total_rows=1, total_diffs=0,
                                           resources=dict(calls=resource, bytes=resource, duration_ms=resource))))
        options["replay_summary_path"] = summary
        expected = f"--accept-landed {merged}"
        with patch.object(repo.repo_release, "publish_engine") as engine:
            rc, preview, calls = self.run_release(root, False, **options)
            self.assertEqual(rc, 1, preview)
            self.assertIn("publication would hold", preview[-1])
            self.assertIn(f"from {cut} (2 non-merge commits", "\n".join(preview))
            self.assertIn(path, "\n".join(preview))
            self.assertFalse(any(call[:3] == ("git", "config", "--local") and "--replace-all" in call
                                 for call in calls))
            initial = self.assert_refused(root, remote, cut, expected, **options)
            command = shlex.split(initial[-1].split("To accept, run ", 1)[1].split(". To skip", 1)[0])
            self.assertEqual(command[command.index("--root") + 1], root)
            self.assertEqual(command[command.index("--replay-summary") + 1], str(summary))
            self.assertEqual(command[command.index("--wait-seconds") + 1], "0")
            self.assertIn(path, "\n".join(initial))
            for sha in git(root, "rev-list", "--no-merges", f"{cut}..{merged}^1").splitlines():
                self.assertIn(sha, "\n".join(initial))
            self.advance(root, "docs/after.md", "After the release\n")
            repeated = self.assert_refused(root, remote, None, expected, **options)
            self.assertEqual(initial[-3:-1], repeated[-3:-1])
            for wrong in (cut, merged[:12]):
                refused = self.assert_refused(root, remote, None, expected, accept_landed=wrong, **options)
                self.assertIn("must name the full landed SHA", refused[-1])
                self.assertEqual(sum("action:" in line for line in refused), 1)
            engine.assert_not_called()
            rc, lines, calls = self.run_release(root, True, accept_landed=merged, **options)
            self.assertEqual(rc, 0, lines)
            self.assertEqual(engine.call_args.args[-1], merged)
        self.assertIn("1 fragment(s) landed ahead", lines[-1])
        self.assertFalse(any(call[:3] == ("gh", "pr", "create") for call in calls))
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)

    def test_landed_release_without_cut_holds(self):
        root, remote, cut = self.cut_fixture()
        rc, lines, _ = self.run_release(root, True)
        self.assertEqual(rc, 0, lines)
        self.land_release(root, cut)
        git(root, "commit", "--amend", "-qm", "Release v1.0.1")
        git(root, "push", "-q", "--force-with-lease", "origin", "trunk")
        merged = git(root, "rev-parse", "HEAD").strip()
        lines = self.assert_refused(root, remote, None, f"--accept-landed {merged}")
        self.assertIn("missing release cut", "\n".join(lines))
        rc, lines, _ = self.run_release(root, True, accept_landed=merged)
        self.assertEqual(rc, 0, lines)
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)

    def test_merge_only_drift_is_still_classified(self):
        from tools.repo_release_plan import landed_release_drift

        root, _, cut = self.cut_fixture()
        path = "skills/example/helper.sh"
        write(root, path, "Ahead of cut\n")
        git(root, "add", "--", path)
        tree = git(root, "write-tree").strip()
        parent = git(root, "commit-tree", tree, "-p", cut, "-p", f"{cut}^1", "-m", "Merge inputs").strip()
        landed = git(root, "commit-tree", tree, "-p", parent, "-m", f"Release v1.0.1 (cut {cut})").strip()
        lines = []
        self.assertEqual(landed_release_drift(root, repo.sh, landed, lines.append), (cut, f"{landed}^1"))
        self.assertIn("0 non-merge commits", lines[0])
        self.assertIn(path, lines[1])

    def test_skip_landed_burns_version_and_resumes_new_attempt(self):
        root, remote, cut = self.cut_fixture()
        pending_version = "release/v1.0.2"

        def queue(argv):
            if argv[:3] == ["gh", "pr", "checks"]:
                return 0, '[{"bucket": "pass"}]'
            if argv[:3] == ["gh", "api", "graphql"] and "pullRequest(number:" in argv[6]:
                status = self.queue_status(root, branch=pending_version)
                return 0, json.dumps({"data": {"repository": {"pullRequest": status}}})
            return self.admission() if argv[:3] == ["gh", "api", "graphql"] else None
        rc, lines, _ = self.run_release(root, True, cut=cut)
        self.assertEqual(rc, 0, lines)
        merged = self.land_with_drift(root, cut, ("skills/example/helper.sh", LATER_FRAGMENT))
        expected = f"--skip-landed {merged}"
        self.assert_refused(root, remote, None, expected, queue=queue)
        self.assert_refused(root, remote, None, "descendant", queue=queue, skip_landed=merged)
        self.advance(root, "README.md", "Fix shipped drift\n")
        self.assert_refused(root, remote, None, "fragment", queue=queue, skip_landed=merged)
        fix = self.advance(root, "changes/fix-shipped-drift.md", repo.FIX_FRAGMENT)
        self.assert_refused(root, remote, cut, "descendant", queue=queue, skip_landed=merged)
        for wrong in (merged[:12], merged.upper(), cut):
            self.assert_refused(root, remote, None, "pending landed SHA", queue=queue, skip_landed=wrong)
        self.assert_refused(root, remote, None, "mutually exclusive", queue=queue,
                            skip_landed=merged, accept_landed=merged)
        git(root, "tag", "engine-v1.0.1", merged)
        git(root, "push", "-q", "origin", "refs/tags/engine-v1.0.1")
        self.assert_refused(root, remote, None, "engine-v1.0.1", queue=queue, skip_landed=merged)
        git(remote, "tag", "-d", "engine-v1.0.1")
        git(root, "config", "--local", "--unset-all", repo.repo_release.ACTIVE_RELEASE_KEY)
        self.assert_refused(root, remote, None, expected, queue=queue)
        rc, lines, _ = self.run_release(root, True, queue=queue, skip_landed=merged)
        self.assertEqual(rc, 0, lines)
        self.assertIn("release/v1.0.2", git(remote, "branch", "--list", "release/v1.0.2"))
        old_changelog = git(root, "show", f"{merged}:{repo.CHANGELOG_PATH}").split("## 1.0.1", 1)[1]
        new_changelog = git(remote, "show", f"release/v1.0.2:{repo.CHANGELOG_PATH}").split("## 1.0.1", 1)[1]
        self.assertEqual(new_changelog, old_changelog)
        self.assertEqual(git(remote, "tag", "--list").splitlines(), ["v1.0.0"])
        rc, lines, calls = self.run_release(root, True, queue=queue)
        self.assertEqual(rc, 0, lines)
        self.assertFalse(any(call[:3] == ("gh", "pr", "create") for call in calls))
        self.assertIn("v1.0.2", git(root, "config", "--local", "--get", repo.repo_release.ACTIVE_RELEASE_KEY))

        self.advance(root, "docs/after-fix.md", "Documentation after the fix\n")
        git(root, "config", "--local", "--unset-all", repo.repo_release.ACTIVE_RELEASE_KEY)
        lines = self.assert_refused(root, remote, None, f"--cut {fix}", queue=queue, skip_landed=merged)
        command = shlex.split(lines[-1].split("action: run ", 1)[1])
        self.assertEqual(command[command.index("--wait-seconds") + 1], "0")
        self.assertEqual(command[command.index("--root") + 1], root)
        recovery = repo.build_parser().parse_args(command[2:])
        rc, lines, _ = self.run_release(recovery.root, recovery.publish, queue=queue,
                                        skip_landed=recovery.skip_landed, cut=recovery.cut,
                                        wait_seconds=recovery.wait_seconds)
        self.assertEqual(rc, 0, lines)

        self.advance(root, "skills/example/helper.sh", "A second shipped drift\n")
        git(root, "fetch", "origin", "refs/heads/release/v1.0.2")
        git(root, "merge", "--squash", "FETCH_HEAD")
        git(root, "commit", "-qm", f"Release v1.0.2 (cut {fix})")
        git(root, "push", "-q", "origin", "trunk")
        second = git(root, "rev-parse", "HEAD").strip()
        git(root, "config", "--local", "--unset-all", repo.repo_release.ACTIVE_RELEASE_KEY)
        self.assert_refused(root, remote, None, f"--skip-landed {second}", queue=queue)
        self.advance(root, "changes/second-fix.md", repo.FIX_FRAGMENT)
        pending_version = "release/v1.0.3"
        rc, lines, _ = self.run_release(root, True, queue=queue, skip_landed=second)
        self.assertEqual(rc, 0, lines)
        self.assertIn(pending_version, git(remote, "branch", "--list", pending_version))
        self.assertEqual(git(remote, "tag", "--list").splitlines(), ["v1.0.0"])

    def test_competing_release_holds_before_retiring_obsolete_pr(self):
        root, remote, cut = self.cut_fixture()
        competing = broken = False

        def queue(argv):
            if argv[:3] == ["gh", "pr", "checks"]:
                return 0, '[{"bucket": "pass"}]'
            if argv[:3] == ["gh", "api", "graphql"] and "pullRequest(number:" in argv[6]:
                pr = self.queue_status(root, removal="FAILED_CHECKS" if competing else None)
                if broken:
                    pr["headRefOid"] = "0" * 40
                return 0, json.dumps({"data": {"repository": {"pullRequest": pr}}})
            if argv[:3] == ["gh", "pr", "close"]:
                return 0, ""
            return self.admission() if argv[:3] == ["gh", "api", "graphql"] else None

        rc, lines, _ = self.run_release(root, True, queue=queue)
        self.assertEqual(rc, 0, lines)
        merged = self.land_with_drift(root, cut, ("skills/example/helper.sh",))
        competing = True
        broken = True
        key = repo.repo_release.ACTIVE_RELEASE_KEY
        saved = git(root, "config", "--local", "--get", key)
        lines = self.assert_refused(root, remote, None, f"--unset-all {key}", queue=queue)
        self.assertIn("requires drift review after resetting", "\n".join(lines))
        self.assertEqual(git(root, "config", "--local", "--get", key), saved)
        broken = False
        self.assert_refused(root, remote, None, f"--accept-landed {merged}", queue=queue)
        rc, lines, calls = self.run_release(root, True, accept_landed=merged, queue=queue)
        self.assertEqual(rc, 0, lines)
        self.assertTrue(any(call[:3] == ("gh", "pr", "close") for call in calls))
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)

    def test_saved_hold_cannot_publish_a_release_skipped_in_another_clone(self):
        root, remote, cut = self.cut_fixture()
        rc, lines, _ = self.run_release(root, True)
        self.assertEqual(rc, 0, lines)
        rejected = self.land_with_drift(root, cut, ("skills/example/helper.sh",))
        clone = tempfile.TemporaryDirectory()
        self.addCleanup(clone.cleanup)
        git(root, "clone", "-q", remote, clone.name)
        self.assert_refused(clone.name, remote, None, f"--accept-landed {rejected}")
        fix = self.advance(root, LATER_FRAGMENT, repo.FIX_FRAGMENT)

        def status(argv, _):
            if argv[:3] == ["gh", "api", "graphql"] and "pullRequest(number:" in argv[6]:
                pr = self.queue_status(root, branch="release/v1.0.2")
                return 0, json.dumps({"data": {"repository": {"pullRequest": pr}}})
            return None

        rc, lines, _ = self.run_release(root, True, skip_landed=rejected, stub=status)
        self.assertEqual(rc, 0, lines)
        git(root, "fetch", "origin", "refs/heads/release/v1.0.2")
        git(root, "merge", "--squash", "FETCH_HEAD")
        git(root, "commit", "-qm", f"Release v1.0.2 (cut {fix})")
        git(root, "push", "-q", "origin", "trunk")
        git(root, "config", "--local", "--unset-all", repo.repo_release.ACTIVE_RELEASE_KEY)
        rc, lines, _ = self.run_release(root, True, cut=fix)
        self.assertEqual(rc, 0, lines)
        git(clone.name, "fetch", "-q", "origin")
        lines = self.assert_refused(clone.name, remote, None, "is stale", accept_landed=rejected)
        self.assertIn(f"--unset-all {repo.repo_release.ACTIVE_RELEASE_KEY}", lines[-1])
        self.assertEqual(git(remote, "tag", "--list").splitlines(), ["v1.0.0", "v1.0.2"])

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
        for bump in ("patch", "minor", "major"):
            with self.subTest(bump=bump):
                self.check_branch_retry(bump)

    def check_branch_retry(self, bump):
        root, remote, cut = self.cut_fixture()
        rc, lines, _ = self.run_release(root, True, cut=cut)
        self.assertEqual(rc, 0, lines)
        self.assertIn("pull/1", lines[-1])
        original = git(remote, "rev-parse", RELEASE_REF)
        tip = self.advance(root, LATER_FRAGMENT, repo.FIX_FRAGMENT.replace("bump: patch", f"bump: {bump}"))
        for requested in (None, tip):
            with self.subTest(requested=requested):
                lines = self.assert_refused(root, remote, requested, f"existing release was cut from {cut}")
                self.assertIn(f"--cut {cut}", lines[-1])
        rc, lines, calls = self.run_release(root, True, cut=cut)
        self.assertEqual(rc, 0, lines)
        self.assertIn(f"--cut {cut}", lines[-1])
        self.assertEqual(git(remote, "rev-parse", RELEASE_REF), original)
        self.assertFalse(any(call[:2] == ("git", "push") for call in calls))

    def test_tagged_pinned_release_resumes_after_release_creation_fails(self):
        for queued in (False, True):
            with self.subTest(queued=queued):
                self.check_tagged_retry(queued)

    def check_tagged_retry(self, queued):
        root, remote, cut = self.cut_fixture()
        merged = None
        published = False

        def queue(argv):
            if argv[:3] == ["gh", "api", "graphql"]:
                if "pullRequest(number:" in argv[6]:
                    status = self.queue_status(root, state="MERGED" if merged else "OPEN", merged=merged)
                    return 0, json.dumps({"data": {"repository": {"pullRequest": status}}})
                return self.admission()
            if argv[:3] == ["gh", "pr", "checks"]:
                return 0, '[{"bucket": "pass"}]'
            return None

        def stub(argv, _):
            if argv[:3] == ["gh", "release", "view"] and published:
                return 0, "already published"
            return None

        options = {"queue": queue if queued else None, "stub": stub}
        rc, lines, _ = self.run_release(root, True, cut=cut, **options)
        self.assertEqual(rc, 0, lines)
        merged = self.land_release(root, cut)
        rc, lines, _ = self.run_release(root, True, cut=cut, fail_release=True, **options)
        self.assertEqual(rc, 1, lines)
        self.assertIn("HTTP 502", "\n".join(lines))
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)

        lines = self.assert_refused(root, remote, None, f"existing release was cut from {cut}", queue=options["queue"])
        self.assertIn(f"--cut {cut}", lines[-1])
        rc, lines, calls = self.run_release(root, True, cut=cut, **options)
        self.assertEqual(rc, 0, lines)
        self.assertTrue(any(call[:3] == ("gh", "release", "create") for call in calls))
        self.assertFalse(any(call[:2] in (("git", "tag"), ("git", "push")) for call in calls))
        published = True
        self.assert_refused(root, remote, cut, "is not strictly newer than v1.0.1", **options)

    def test_pinned_queue_starts_from_the_cut_and_stops_after_one_conflicting_replacement(self):
        root, remote, cut = self.cut_fixture()
        base = self.advance(root, LATER_FRAGMENT, repo.FIX_FRAGMENT.replace("bump: patch", "bump: minor"))
        created = 0

        def queue(argv):
            nonlocal created
            if argv[:3] == ["gh", "api", "graphql"] and "pullRequest(number:" in argv[6]:
                status = {**self.queue_status(root), "mergeStateStatus": "DIRTY"}
                return 0, json.dumps({"data": {"repository": {"pullRequest": status}}})
            if argv[:3] == ["gh", "pr", "create"]:
                created += 1
                self.assertLessEqual(created, 2)
                self.assertEqual(argv[argv.index("--head") + 1], RELEASE_BRANCH)
                return 0, f"https://github.com/acme/widgets/pull/{created}"
            if argv[:3] == ["gh", "pr", "close"]:
                return 0, ""
            return None

        rc, lines, _ = self.run_release(root, True, cut=cut, queue=queue, wait_seconds=15)
        self.assertEqual(rc, 1, lines)
        self.assertEqual(created, 2)
        self.assertIn(f"still conflicts with {base} after replacing cut {cut}", lines[-1])
        self.assertIn("action: run gh pr close https://github.com/acme/widgets/pull/2 --delete-branch", lines[-1])
        self.assertEqual(git(remote, "rev-parse", f"{RELEASE_REF}^").strip(), cut)
        saved = json.loads(git(root, "config", "--local", "--get", repo.repo_release.ACTIVE_RELEASE_KEY))
        self.assertEqual(saved["cut"], cut)
        self.assertEqual(saved["restacked"], base)
        self.assertIn("/pull/2", saved["url"])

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
