"""Exercise pinned release plans against local Git history and a simulated forge."""

import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests import test_repo, test_repo_release_queue
from tests._isolation import isolate_module
from tests.test_repo import git, repo, write
from tools import performance

setUpModule = isolate_module
LATER_FRAGMENT = "changes/later.md"
RELEASE_BRANCH = "release/v1.0.1"
RELEASE_REF = f"refs/heads/{RELEASE_BRANCH}"


class ReleasePerformance(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        entry = self.root / performance.ENGINE_ENTRY
        entry.parent.mkdir(parents=True)
        (self.root / "tests/fixtures/golden/input").mkdir(parents=True)
        entry.write_text("10.0\n", encoding="utf-8")
        legacy = self.root / "skills/legacy/scripts/orch.py"
        legacy.parent.mkdir(parents=True)
        legacy.write_text("raise AssertionError('Python CLI must not run')\n", encoding="utf-8")
        repo._git_repo(tmp.name)
        self.git("tag", "v1.0.0")
        self.git("rm", "-q", "--", str(legacy))
        self.git("remote", "add", "origin", ".")
        entry.write_text("8.0\n", encoding="utf-8")
        self.git("commit", "-qam", "Release candidate")
        self.candidate = self.git("rev-parse", "HEAD")
        self.git("tag", "v1.0.1")
        entry.write_text("12.0\n", encoding="utf-8")
        self.git("commit", "-qam", "Later work")
        self.state = {"problems": [], "notes": [], "version": "1.0.1", "steps": [], "plan": None}

    def git(self, *args):
        rc, out = repo.sh(["git", *repo.GIT_FIXTURE_CFG, *args], self.root)
        self.assertEqual(rc, 0, out)
        return out.strip()

    def dry_run(self, *args, timing=None):
        output = io.StringIO()
        with (patch.object(repo.repo_release, "release_state", return_value=self.state),
              patch.object(repo.repo_release, "load_repo_tool", return_value=performance),
              patch.object(performance, "commands", return_value={"--help": ["--help"]}),
              patch.object(performance, "measure_cli", side_effect=timing) as samples,
              contextlib.redirect_stdout(output)):
            rc = repo.main(["release", "--root", str(self.root), *args])
        self.assertEqual(rc, 0, output.getvalue())
        return output.getvalue().splitlines(), samples.call_count

    @staticmethod
    def timing(entry, *_args, **_kwargs):
        tree = entry.parents[2]
        if list(tree.glob("skills/**/*.py")):
            raise AssertionError("unexpected skill Python in the benchmark tree")
        return float(entry.read_text(encoding="utf-8"))

    def test_planned_release_prints_measured_delta_at_default_sample_count(self):
        self.state["previous_release"] = ("v1.0.0", self.git("rev-parse", "v1.0.0"))
        lines, samples = self.dry_run(timing=self.timing)
        self.assertIn("| `--help` | 10.0 ms | 12.0 ms | +2.0 ms (+20.0%) |", lines)
        self.assertIn("Performance delta vs v1.0.0", lines)
        self.assertEqual(samples, 8)

    def test_committed_release_compares_candidate_to_tag_on_its_parent(self):
        self.state["candidate_commit"] = self.candidate
        lines, samples = self.dry_run("--perf-runs", "1", timing=self.timing)
        self.assertIn("| `--help` | 10.0 ms | 8.0 ms | -2.0 ms (-20.0%) |", lines)
        self.assertIn("Performance delta vs v1.0.0", lines)
        self.assertEqual(samples, 4)

    def test_release_reports_unavailable_performance_measurement(self):
        self.state["previous_release"] = ("v1.0.0", self.git("rev-parse", "v1.0.0"))
        lines, _ = self.dry_run("--perf-runs", "1", timing=ValueError("fixture measurement failed"))
        self.assertIn("Performance delta vs v1.0.0 (unavailable): fixture measurement failed", lines)

    def test_release_can_skip_performance_measurement(self):
        self.state["previous_release"] = ("v1.0.0", self.git("rev-parse", "v1.0.0"))
        with patch.object(performance, "measure_against") as measure:
            lines, _ = self.dry_run("--perf-runs", "0")
        measure.assert_not_called()
        self.assertFalse(any(line.startswith("Performance delta") for line in lines), lines)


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

    def land_release(self, root, cut, *, subject=None):
        git(root, "fetch", "origin", RELEASE_REF)
        git(root, "merge", "--squash", "FETCH_HEAD")
        git(root, "commit", "-qm", subject or f"Release v1.0.1 (cut {cut}) (#1)")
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

        merged = self.land_release(root, cut)
        self.advance(root, "unrelated.txt", "Later work\n")
        self.assert_refused(root, remote, None, f"existing release was cut from {cut}")
        rc, lines, _ = self.run_release(root, True, cut=cut)
        self.assertEqual(rc, 0, lines)
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)
        self.assertTrue(Path(root, LATER_FRAGMENT).is_file())
        self.assertEqual(repo.release_plan(root, "HEAD")[2], [LATER_FRAGMENT])

    def test_cut_without_python_skips_golden_regeneration(self):
        root, remote = self.prepare("pr")
        entry = Path(root, repo.ORCH_ENTRY)
        original = entry.read_text(encoding="utf-8")
        git(root, "rm", "--", repo.ORCH_ENTRY)
        cut = self.advance(root, repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT)
        self.advance(root, repo.ORCH_ENTRY, original)

        rc, lines, _ = self.run_release(root, False, cut=cut, perf_runs=0)
        self.assertEqual(rc, 0, lines)
        self.assertIn("  consume 1 fragment(s), commit and push to release/v1.0.1", lines)

        rc, lines, calls = self.run_release(root, True, cut=cut)
        self.assertEqual(rc, 0, lines)
        self.assertEqual(git(remote, "rev-parse", f"{RELEASE_REF}^").strip(), cut)
        self.assertFalse(any(call[:2] == ("env", "GOLDEN_UPDATE=1") for call in calls))
        self.assertTrue(entry.is_file())

    def test_shipped_drift_is_reported_and_publication_finishes(self):
        for queued in (False, True):
            with self.subTest(queued=queued):
                self.check_shipped_drift(queued)

    def check_shipped_drift(self, queued):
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
        rc, lines, _ = self.run_release(root, True, **options)
        self.assertEqual(rc, 0, lines)
        engine = "engine/src/example.ts"
        skill = "skills/example/helper.sh"
        self.advance(root, engine, "Engine update\n")
        self.advance(root, skill, "Skill update\n")
        merged = self.land_release(root, cut)
        commits = git(root, "log", "--format=%h %s", f"{cut}..{merged}^1").splitlines()
        self.assertEqual([entry.split(" ", 1)[1] for entry in commits], [f"Add {skill}", f"Add {engine}"])
        expected = f"release drift from {cut}: 2 commit(s) ({', '.join(commits)})"

        rc, preview, _ = self.run_release(root, False, **options)
        self.assertEqual(rc, 0, preview)
        self.assertEqual([line for line in preview if line.startswith("release drift")], [expected])
        self.assertEqual(git(remote, "tag", "--list").splitlines(), ["v1.0.0"])

        rc, lines, _ = self.run_release(root, True, **options)
        self.assertEqual(rc, 0, lines)
        self.assertEqual([line for line in lines if line.startswith("release drift")], [expected])
        self.assertIn("ok: released v1.0.1", lines[-1])
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)

    def test_missing_release_cut_uses_normal_publication(self):
        root, remote, cut = self.cut_fixture()
        rc, lines, _ = self.run_release(root, True)
        self.assertEqual(rc, 0, lines)
        merged = self.land_release(root, cut, subject="Release v1.0.1")
        for publish in (False, True):
            rc, lines, _ = self.run_release(root, publish)
            self.assertEqual(rc, 0, lines)
            self.assertFalse(any(line.startswith("release drift") for line in lines))
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)

    def test_pinned_queue_rejects_landed_release_without_cut(self):
        root, remote, cut = self.cut_fixture()

        def queue(argv):
            if argv[:3] == ["gh", "api", "graphql"] and "pullRequest(number:" in argv[6]:
                merged = self.land_release(root, cut, subject="Release v1.0.1")
                status = self.queue_status(root, state="MERGED", merged=merged)
                return 0, json.dumps({"data": {"repository": {"pullRequest": status}}})
            return None

        rc, lines, _ = self.run_release(root, True, cut=cut, queue=queue)
        self.assertEqual(rc, 1, lines)
        merged = git(remote, "rev-parse", "trunk").strip()
        self.assertIn(f"landed release {merged} does not match cut {cut}", lines[-1])
        self.assertEqual(git(remote, "tag", "--list").splitlines(), ["v1.0.0"])

    def test_invalid_utf8_in_drift_subject_does_not_block_publication(self):
        root, remote, cut = self.cut_fixture()
        rc, lines, _ = self.run_release(root, True)
        self.assertEqual(rc, 0, lines)
        header = git(root, "cat-file", "commit", cut).split("\n\n", 1)[0].splitlines()
        header[1] = f"parent {cut}"
        commit = subprocess.run(
            ["git", "hash-object", "--literally", "-t", "commit", "-w", "--stdin"],
            cwd=root, input="\n".join(header).encode() + b"\n\nSubject with \xff\n",
            capture_output=True, check=True,
        ).stdout.decode().strip()
        git(root, "reset", "--hard", commit)
        merged = self.land_release(root, cut)
        short = git(root, "rev-parse", "--short", commit).strip()
        expected = f"release drift from {cut}: 1 commit(s) ({short} Subject with \ufffd)"
        release = repo.cmd_release

        def strict_release(*args, out, **kwargs):
            def strict_output(line):
                out(line.encode("utf-8").decode("utf-8"))

            return release(*args, out=strict_output, **kwargs)

        with patch.object(repo, "cmd_release", side_effect=strict_release):
            for publish in (False, True):
                rc, lines, _ = self.run_release(root, publish)
                self.assertEqual(rc, 0, lines)
                self.assertIn(expected, lines)
        self.assertEqual(git(remote, "rev-parse", "v1.0.1^{commit}").strip(), merged)

    def test_drift_report_is_silent_at_cut_and_caps_subjects(self):
        root, _, cut = self.cut_fixture()
        rc, lines, _ = self.run_release(root, True)
        self.assertEqual(rc, 0, lines)
        for index in range(22):
            git(root, "commit", "--allow-empty", "-qm", f"Intervening commit {index:02}")
        merged = self.land_release(root, cut)
        original = git(root, "rev-parse", "FETCH_HEAD").strip()
        report = repo.repo_release.report_release_drift
        output = []
        report(root, repo.sh, original, output.append)
        self.assertEqual(output, [])
        report(root, repo.sh, merged, output.append)
        commits = git(root, "log", "-n20", "--format=%h %s", f"{cut}..{merged}^1").splitlines()
        self.assertEqual(len(commits), 20)
        self.assertEqual(output, [f"release drift from {cut}: 22 commit(s) ({', '.join(commits)}, and 2 more)"])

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
