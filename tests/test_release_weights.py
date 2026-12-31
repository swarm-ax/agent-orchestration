"""Release weights use the exact cut and remain optional on failure."""

import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

from tests import test_repo, test_repo_release_queue
from tests._isolation import isolate_module
from tests.test_repo import git, repo, write
from tools import ci_weights

setUpModule = isolate_module


class ReleaseWeightsTest(unittest.TestCase):
    prepare = test_repo.TestRelease.prepare
    run_release = test_repo.TestRelease.run_release

    def exercise(self, case):
        root, remote = self.prepare(fragments=((repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT),))
        path = "tools/suite-weights.json"
        write(root, path, json.dumps({"a": 1.0}))
        config = json.loads(Path(root, repo.VERSIONS_PATH).read_text())
        config["release"] = {"mode": "pr", "weight_shards": 1, "weight_threshold_seconds": 0.5}
        if case == "count rises":
            del config["release"]["weight_shards"]
            config["unit_shards"] = {"target_seconds": 1, "min_count": 1}
        if case == "invalid":
            config["release"]["weight_threshold_seconds"] = -1
        if case == "invalid_shards":
            config["release"]["weight_shards"] = 0
        if case == "invalid_enabled":
            config["release"]["weight_refresh"] = "false"
        if case == "disabled":
            config["release"]["weight_refresh"] = False
        write(root, repo.VERSIONS_PATH, json.dumps(config))
        git(root, "add", path, repo.VERSIONS_PATH)
        git(root, "commit", "-qm", "prepare weights")
        git(root, "push", "-q", "origin", "trunk")
        base = git(root, "rev-parse", "HEAD").strip()
        attempts = []

        def stub(argv, cwd):
            if argv[:3] == ["gh", "run", "list"]:
                if case == "failure":
                    return 1, "offline"
                if "nightly-unit-suite.yml" in argv:
                    return 0, "[]"
                runs = [] if case == "no run" else [{"databaseId": 123, "headSha": "other" if case == "other" else base}]
                return 0, json.dumps(runs)
            if argv[:2] == ["gh", "api"] and "commits/" in argv[2]:
                return 0, json.dumps([base])
            if "--record-weights-from-ci" in argv:
                attempts.append(argv[-1])
                weights = {"a": 1.1 if case in ("small", "count rises") else 3.0}
                Path(cwd, path).write_text("malformed" if case == "malformed" else json.dumps(weights))
                return (124, "timeout") if case == "timeout" else (0, "recorded")
            return None

        rc, lines, calls = self.run_release(root, True, stub=stub)
        self.assertEqual(rc, 0, lines)
        release = git(remote, "rev-parse", "refs/heads/release/v1.0.1").strip()
        content = json.loads(git(remote, "show", f"{release}:{path}"))
        body = next(call[-1] for call in calls if call[:3] == ("gh", "pr", "create"))
        self.assertFalse(any(call[:2] == ("gh", "api") and "commits/" in call[2] for call in calls))
        if case == "refresh":
            self.assertEqual(content, {"a": 3.0})
            self.assertIn("1.00s → 3.00s (+2.00s", body)
            self.assertIn("CI run 123", body)
            self.assertEqual(attempts, ["123"])
            self.assertTrue(repo.repo_release.mechanical_release(root, base,
                repo.repo_release.changed_paths(root, base, release, repo.sh), repo.sh, release))
        elif case == "count rises":
            self.assertEqual(content, {"a": 1.1})
            self.assertIn("1 → 2 shards; CI run 123", body)
            self.assertEqual(attempts, ["123"])
        else:
            self.assertEqual(content, {"a": 1.0})
            self.assertTrue(any("suite weights refresh skipped" in line for line in lines), lines)
            self.assertNotIn("predicted max-shard", body)
            self.assertEqual(bool(attempts), case in ("small", "malformed", "timeout"))
            if case in ("disabled", "invalid", "invalid_shards", "invalid_enabled"):
                self.assertFalse(any(call[:3] == ("gh", "run", "list") for call in calls))

    def exercise_nightly_fallback(self, case):
        root, remote = self.prepare(fragments=((repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT),))
        path = "tools/suite-weights.json"
        write(root, path, json.dumps({"a": 1.0}))
        config = json.loads(Path(root, repo.VERSIONS_PATH).read_text())
        config["release"] = {"mode": "pr", "weight_shards": 1, "weight_threshold_seconds": 0.5}
        write(root, repo.VERSIONS_PATH, json.dumps(config))
        git(root, "add", path, repo.VERSIONS_PATH)
        git(root, "commit", "-qm", "prepare weights")
        git(root, "push", "-q", "origin", "trunk")
        base = git(root, "rev-parse", "HEAD").strip()
        attempts, list_workflows = [], []

        def stub(argv, cwd):
            if argv[:3] == ["gh", "run", "list"]:
                workflow = argv[argv.index("--workflow") + 1]
                list_workflows.append((workflow, tuple(argv)))
                if workflow == "validate.yml":
                    return 0, json.dumps([] if case == "no_exact_merge_group" else [{"databaseId": 123, "headSha": base}])
                if workflow == "nightly-unit-suite.yml":
                    if case == "nightly_list_error":
                        return 1, "nightly lookup failed"
                    if case == "nightly_failed":
                        return 0, json.dumps([])
                    return 0, json.dumps([
                        {"databaseId": 456, "headSha": "earlier-main"},
                        {"databaseId": 455, "headSha": "older-main"},
                    ])
            if "--record-weights-from-ci" in argv:
                run_id = argv[-1]
                attempts.append(run_id)
                if run_id == "123":
                    if case == "complete_merge_group":
                        Path(cwd, path).write_text(json.dumps({"a": 3.0}))
                        return 0, "recorded"
                    if case == "merge_group_timeout":
                        return 124, "timeout"
                    if case == "zero_shard_merge_group_complete_nightly":
                        return 1, "error: cannot refresh weights: CI timings and local discovery must both contain tests; run from the repository root"
                    return 1, "error: cannot refresh weights: CI timings do not match discovery (12 missing, 0 extra); use a run for this commit"
                if run_id == "456":
                    if case == "partial_nightly":
                        return 1, "error: cannot refresh weights: CI timings do not match discovery (3 missing, 0 extra); use a run for this commit"
                    Path(cwd, path).write_text(json.dumps({"a": 3.0}))
                    return 0, "recorded"
            return None

        rc, lines, calls = self.run_release(root, True, stub=stub)
        self.assertEqual(rc, 0, lines)
        release = git(remote, "rev-parse", "refs/heads/release/v1.0.1").strip()
        content = json.loads(git(remote, "show", f"{release}:{path}"))
        body = next(call[-1] for call in calls if call[:3] == ("gh", "pr", "create"))
        workflows = [workflow for workflow, _ in list_workflows]
        if case == "complete_merge_group":
            self.assertEqual(content, {"a": 3.0})
            self.assertEqual(attempts, ["123"])
            self.assertEqual(workflows, ["validate.yml"])
            self.assertIn("CI run 123", body)
        elif case == "no_exact_merge_group":
            self.assertEqual(content, {"a": 3.0})
            self.assertEqual(attempts, ["456"])
            self.assertEqual(workflows, ["validate.yml", "nightly-unit-suite.yml"])
            self.assertIn("CI run 456", body)
        elif case in ("partial_merge_group_complete_nightly", "zero_shard_merge_group_complete_nightly"):
            self.assertEqual(content, {"a": 3.0})
            self.assertEqual(attempts, ["123", "456"])
            self.assertEqual(workflows, ["validate.yml", "nightly-unit-suite.yml"])
            nightly_argv = list_workflows[1][1]
            self.assertIn("--status", nightly_argv)
            self.assertEqual(nightly_argv[nightly_argv.index("--status") + 1], "success")
            self.assertIn("--branch", nightly_argv)
            self.assertEqual(nightly_argv[nightly_argv.index("--branch") + 1], "trunk")
            self.assertIn("CI run 456", body)
            self.assertIn("Weights-Run: 456", git(remote, "log", "-1", "--format=%B", release))
        else:
            self.assertEqual(content, {"a": 1.0})
            expected_workflows = ["validate.yml"] if case == "merge_group_timeout" else ["validate.yml", "nightly-unit-suite.yml"]
            self.assertEqual(workflows, expected_workflows)
            self.assertTrue(any("suite weights refresh skipped" in line for line in lines), lines)
            self.assertNotIn("predicted max-shard", body)
            self.assertEqual(attempts, ["123", "456"] if case == "partial_nightly" else ["123"])

    def test_non_partial_merge_group_error_does_not_query_nightly(self):
        self.exercise_nightly_fallback("merge_group_timeout")

    def test_complete_merge_group_does_not_query_nightly(self):
        self.exercise_nightly_fallback("complete_merge_group")

    def test_no_exact_merge_group_uses_nightly(self):
        self.exercise_nightly_fallback("no_exact_merge_group")

    def test_partial_merge_group_uses_most_recent_complete_nightly(self):
        self.exercise_nightly_fallback("partial_merge_group_complete_nightly")

    def test_zero_shard_merge_group_uses_most_recent_complete_nightly(self):
        self.exercise_nightly_fallback("zero_shard_merge_group_complete_nightly")

    def test_partial_merge_group_and_partial_nightly_skips_closed(self):
        self.exercise_nightly_fallback("partial_nightly")

    def test_partial_merge_group_and_failed_nightly_skips_closed(self):
        self.exercise_nightly_fallback("nightly_failed")
        self.exercise_nightly_fallback("nightly_list_error")

    def test_refreshed_and_included(self):
        self.exercise("refresh")

    def test_no_green_run(self):
        self.exercise("no run")

    def test_different_base_is_skipped(self):
        self.exercise("other")

    def test_under_threshold(self):
        self.exercise("small")

    def test_shard_count_change_refreshes_weights_even_under_threshold(self):
        self.exercise("count rises")

    def test_failure_does_not_block(self):
        self.exercise("failure")

    def test_malformed_artifact_restored(self):
        self.exercise("malformed")

    def test_timeout_restored(self):
        self.exercise("timeout")

    def test_invalid_config_skipped_before_network(self):
        self.exercise("invalid")

    def test_disabled_before_network(self):
        self.exercise("disabled")

    def test_invalid_shard_count_before_network(self):
        self.exercise("invalid_shards")

    def test_invalid_enabled_before_network(self):
        self.exercise("invalid_enabled")

    def test_release_record_step_has_overall_timeout(self):
        with patch.object(repo.repo_release, "sh", return_value=(0, "")) as run:
            repo.repo_release.run_release_command([sys.executable, "-I", "tools/performance.py", "--record-weights-from-ci", "1"], ".")
        self.assertEqual(run.call_args.kwargs["timeout"], repo.repo_release.RELEASE_NETWORK_TIMEOUT)

    def test_ci_downloads_have_timeouts(self):
        import io
        import subprocess
        import zipfile
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as archive:
            archive.writestr("1_unit.txt", 'suite-weights-json: {"a": 1}')
        with patch.object(ci_weights.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 0, '{"attempt": 1}', ''),
            subprocess.CompletedProcess([], 0, buf.getvalue(), b''),
        ]) as run:
            import tempfile
            with tempfile.TemporaryDirectory() as tmp:
                ci_weights.refresh("1", Path(tmp, "weights.json"), lambda: ["a"])
        self.assertTrue(all(call.kwargs.get("timeout") for call in run.call_args_list))

    def test_weights_only_advance_does_not_block_plain_release(self):
        root, _ = self.prepare(fragments=((repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT),))
        cut = git(root, "rev-parse", "HEAD").strip()
        write(root, "tools/suite-weights.json", '{"a":1}')
        git(root, "add", "tools/suite-weights.json")
        git(root, "commit", "-qm", "manual weights")
        base = git(root, "rev-parse", "HEAD").strip()
        self.assertTrue(repo.repo_release.release_base_compatible(root, repo.sh, cut, base, []))
        self.assertFalse(repo.repo_release.release_base_compatible(root, repo.sh, cut, base, [], weights_changed=True))

    def test_base_advance_affects_only_releases_that_changed_weights(self):
        for refresh in (False, True):
            with self.subTest(refresh=refresh):
                root, remote = self.prepare(fragments=((repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT),))
                path = "tools/suite-weights.json"
                write(root, path, '{"a":1}')
                cfg = json.loads(Path(root, repo.VERSIONS_PATH).read_text())
                cfg["release"] = {"mode": "pr", "weight_shards": 1}
                write(root, repo.VERSIONS_PATH, json.dumps(cfg))
                git(root, "add", path, repo.VERSIONS_PATH)
                git(root, "commit", "-qm", "prepare weights")
                git(root, "push", "-q", "origin", "trunk")
                cut = git(root, "rev-parse", "HEAD").strip()
                def stub(argv, cwd, *, cut=cut, refresh=refresh, path=path):
                    if argv[:3] == ["gh", "run", "list"]:
                        return 0, json.dumps([{"databaseId": 123, "headSha": cut}] if refresh else [])
                    if "--record-weights-from-ci" in argv:
                        Path(cwd, path).write_text('{"a":3}')
                        return 0, "recorded"
                    return None
                rc, lines, _ = self.run_release(root, True, stub=stub)
                self.assertEqual(rc, 0, lines)
                sha = git(remote, "rev-parse", "refs/heads/release/v1.0.1").strip()
                write(root, path, '{"a":2}')
                git(root, "commit", "-qam", "manual weights")
                base = git(root, "rev-parse", "HEAD").strip()
                needs_recut = repo.repo_release.queue_release_needs_recut(root, repo.sh,
                    {"state": "OPEN", "mergeStateStatus": "CLEAN"}, {"cut": cut, "sha": sha}, base, "FAILED_CHECKS")
                self.assertEqual(needs_recut, refresh)
                if not refresh:
                    git(root, "merge", "--no-ff", "-qm", "merge release", sha)
                    group = git(root, "rev-parse", "HEAD").strip()
                    self.assertTrue(repo.repo_release.mechanical_release(root, cut,
                        repo.repo_release.changed_paths(root, cut, sha, repo.sh), repo.sh, sha))
                    from tools.repo_versions import recorded_release
                    self.assertTrue(recorded_release(root, repo.sh, base, group, merge_group=True))

    def test_release_uses_computed_count_unless_overridden(self):
        from tools.repo_release_weights import release_shards
        weights = {"a": 800, "b": 0.1}
        self.assertEqual(release_shards({}, weights), 5)
        self.assertEqual(release_shards({"unit_shards": {"target_seconds": 150}}, weights), 6)
        self.assertEqual(release_shards({"release": {"weight_shards": 3}}, weights), 3)

    def test_retry_recovers_source_run_from_release_commit(self):
        root, remote = self.prepare(fragments=((repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT),))
        path = "tools/suite-weights.json"
        write(root, path, '{"a":1}')
        cfg = json.loads(Path(root, repo.VERSIONS_PATH).read_text())
        cfg["release"] = {"mode": "pr", "weight_shards": 1}
        write(root, repo.VERSIONS_PATH, json.dumps(cfg))
        git(root, "add", path, repo.VERSIONS_PATH)
        git(root, "commit", "-qm", "prepare weights")
        git(root, "push", "-q", "origin", "trunk")
        base = git(root, "rev-parse", "HEAD").strip()
        def stub(argv, cwd):
            if argv[:3] == ["gh", "run", "list"]:
                return 0, json.dumps([{"databaseId": 123, "headSha": base}])
            if "--record-weights-from-ci" in argv:
                Path(cwd, path).write_text('{"a":3}')
                return 0, "recorded"
            return None
        rc, _, _ = self.run_release(root, True, fail_pr=True, stub=stub)
        self.assertEqual(rc, 1)
        sha = git(remote, "rev-parse", "refs/heads/release/v1.0.1").strip()
        rc, lines, calls = self.run_release(root, True, stub=stub)
        self.assertEqual(rc, 0, lines)
        self.assertFalse(any(call[:3] == ("gh", "run", "list") for call in calls))
        body = next(call[-1] for call in calls if call[:3] == ("gh", "pr", "create"))
        self.assertIn("CI run 123", body)
        self.assertEqual(sha, git(remote, "rev-parse", "refs/heads/release/v1.0.1").strip())


class RecutWeightsTest(unittest.TestCase):
    prepare = test_repo.TestRelease.prepare
    run_release = test_repo.TestRelease.run_release
    queue_status = test_repo_release_queue.TestQueuedRelease.queue_status
    admission = test_repo_release_queue.TestQueuedRelease.admission

    def test_recut_uses_run_for_new_base(self):
        root, remote = self.prepare(fragments=((repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT),))
        path = "tools/suite-weights.json"
        write(root, path, '{"a":1}')
        cfg = json.loads(Path(root, repo.VERSIONS_PATH).read_text())
        cfg["release"] = {"mode": "pr", "weight_shards": 1}
        write(root, repo.VERSIONS_PATH, json.dumps(cfg))
        git(root, "add", path, repo.VERSIONS_PATH)
        git(root, "commit", "-qm", "prepare weights")
        git(root, "push", "-q", "origin", "trunk")
        cut = git(root, "rev-parse", "HEAD").strip()
        runs, closed, removal = [(cut, 101)], False, None
        def stub(argv, cwd):
            if argv[:3] == ["gh", "run", "list"]:
                return 0, json.dumps([{"headSha": sha, "databaseId": run_id} for sha, run_id in reversed(runs)])
            if "--record-weights-from-ci" in argv:
                Path(cwd, path).write_text(json.dumps({"a": 3 if argv[-1] == "101" else 5}))
                return 0, "recorded"
            return None
        def queue(argv):
            nonlocal closed
            if argv[:3] == ["gh", "api", "graphql"]:
                if "pullRequest(number:" in argv[6]:
                    branch = "release/v1.1.0" if "number=2" in argv else "release/v1.0.1"
                    status = self.queue_status(root, branch=branch, removal=removal if branch.endswith("1.0.1") else None)
                    return 0, json.dumps({"data": {"repository": {"pullRequest": status}}})
                return self.admission(test_repo_release_queue.READMITTED if closed else test_repo_release_queue.ADMITTED)
            if argv[:3] == ["gh", "pr", "checks"]:
                return 0, '[{"bucket":"pass"}]'
            if argv[:3] == ["gh", "pr", "close"]:
                closed = True
                return 0, ""
            if argv[:3] == ["gh", "pr", "create"]:
                return 0, f"https://github.com/acme/widgets/pull/{2 if closed else 1}"
            return None
        rc, lines, _ = self.run_release(root, True, queue=queue, stub=stub)
        self.assertEqual(rc, 0, lines)
        removal = "failed_checks"
        write(root, repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT.replace("bump: patch", "bump: minor"))
        git(root, "commit", "-qam", "advance release inputs")
        git(root, "push", "-q", "origin", "trunk")
        runs.append((git(root, "rev-parse", "HEAD").strip(), 202))
        rc, lines, calls = self.run_release(root, True, queue=queue, stub=stub)
        self.assertEqual(rc, 0, lines)
        self.assertTrue(closed)
        self.assertEqual(json.loads(git(remote, "show", "release/v1.1.0:" + path)), {"a": 5})
        self.assertTrue(any("CI run 202" in call[-1] for call in calls if call[:3] == ("gh", "pr", "create")))
        self.assertTrue(any(call[-1] == "202" for call in calls if "--record-weights-from-ci" in call))
