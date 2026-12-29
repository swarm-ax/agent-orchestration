"""Local check selection through the CLI with real Git branch histories."""

from contextlib import redirect_stdout
from io import StringIO
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests._git_repo_fixture import _git, _init_repo
from tools import repo


class LocalCheck(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(tmp)
        _init_repo(self.root)

    def change(self, path, *, commit=True):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("changed\n", encoding="utf-8")
        if commit:
            _git(self.root, "add", "--", path)
            _git(self.root, "commit", "-qm", path)

    def verify(self, *, base="origin/main", ci="", check_args=("check",), self_rc=0):
        out = StringIO()

        def check(_root, _base, *, out, **_kwargs):
            out("ok: repository rules")
            return 0

        def run_self_test(*, out=print, **_kwargs):
            out("error: 1 problem(s); action: fix the broken fixture" if self_rc else "ok: self-test passed")
            return self_rc

        args = [*check_args, "--root", str(self.root)]
        if base is not None:
            args += ["--base", base]
        with patch.dict(os.environ, {"CI": ci}), redirect_stdout(out), \
             patch.object(repo, "cmd_lint", return_value=0), patch.object(repo, "cmd_check", side_effect=check), \
             patch.object(repo, "cmd_check_pr", side_effect=check), \
             patch.object(repo, "cmd_self_test", side_effect=run_self_test) as self_test, \
             patch.object(repo, "cmd_behaviour", return_value=0) as behaviour:
            rc = repo.main(args)
        return rc, (self_test.call_count, behaviour.call_count), out.getvalue()

    def test_marker_advisory_uses_local_cli_and_only_warns_on_missing(self):
        self.change("docs/cli-api.md")
        engine = self.root / "engine"
        node = engine / "node_modules/.bin/node"
        node.parent.mkdir(parents=True)
        knip = engine / "node_modules/knip/package.json"
        knip.parent.mkdir()
        knip.write_text("{}")
        probe = self.root / "marker-args"
        missing = "add skills/agent-orchestration/engine-changes/0123456789abcdef: run pnpm -C engine engine:marker"

        def marker_cli(code, message):
            node.write_text(
                "#!/bin/sh\n"
                "printf '%s\\n' \"$@\" > marker-args\n"
                f"printf '%s\\n' '{message}'\n"
                f"exit {code}\n"
            )
            node.chmod(0o755)

        marker_cli(1, missing)
        self.change("engine/src/native.ts", commit=False)
        self.assertNotIn("warning:", self.verify()[2])
        self.assertFalse(probe.exists())
        _git(self.root, "branch", "stack-base")
        self.change("engine/src/native.ts")
        for options in ({"ci": "true"}, {"base": None},
                        {"check_args": ("check-pr", "--body-file", str(probe))}):
            self.assertNotIn("warning:", self.verify(**options)[2])
            self.assertFalse(probe.exists())

        for code, message in ((1, missing), (0, ""), (2, missing), (1, "Node could not load a dependency")):
            with self.subTest(code=code, message=message):
                probe.unlink(missing_ok=True)
                marker_cli(code, message)
                rc, _, output = self.verify()
                self.assertEqual(rc, 0)
                warnings = [line for line in output.splitlines() if line.startswith("warning:")]
                expected = ("warning: an engine build input changed and a marker is missing — "
                            "run pnpm -C engine engine:marker --base=origin/main and commit "
                            "skills/agent-orchestration/engine-changes/0123456789abcdef")
                self.assertEqual(warnings, [expected] if code == 1 and message == missing else [])
                self.assertEqual(probe.read_text().splitlines(),
                                 ["engine/tooling/engine-marker.ts", "--check", "--base", "origin/main",
                                  "--head", _git(self.root, "rev-parse", "HEAD")])
                self.assertTrue(output.endswith("ok: repository rules\n"))

        marker_cli(1, missing)
        self.change("skills/agent-orchestration/engine-changes/0123456789abcdef", commit=False)
        with self.subTest("a working-tree marker is not part of the committed candidate"):
            self.verify()
            self.assertEqual(probe.read_text().splitlines()[-2:],
                             ["--head", _git(self.root, "rev-parse", "HEAD")])
        with self.subTest("the creation command uses the stacked branch base"):
            self.assertIn("pnpm -C engine engine:marker --base=stack-base", self.verify(base="stack-base")[2])

        node.write_text("#!/missing/node\n")
        probe.unlink(missing_ok=True)
        self.assertNotIn("warning:", self.verify()[2])
        marker_cli(1, missing)
        knip.unlink()
        self.assertNotIn("warning:", self.verify()[2])
        self.assertFalse(probe.exists())

    def test_engine_only_uses_merge_base_and_names_manual_commands(self):
        _git(self.root, "switch", "-qc", "upstream", "origin/main")
        self.change("tools/behaviour.py")
        _git(self.root, "update-ref", "refs/remotes/origin/main", "HEAD")
        _git(self.root, "switch", "-q", "-")
        self.change("engine/src/p3-selection-probe.ts")
        rc, calls, output = self.verify()
        self.assertEqual((rc, calls), (0, (0, 0)))
        self.assertIn("self-test skipped (no tools/ changes)", output)
        self.assertIn("behaviour skipped (no replay input changes)", output)
        self.assertIn("python3 tools/repo.py check --self-test", output)
        self.assertIn("python3 tools/repo.py behaviour", output)
        self.assertTrue(output.endswith("ok: repository rules\n"))

    def test_real_check_paths_select_affected_checks(self):
        deferred = "note: behaviour deferred to CI (replay inputs changed); run locally with python3 tools/repo.py behaviour"
        for path, expected in (
            ("tools/new_replay_helper.py", (1, 0)),
            ("tools/happy-path-budgets.json", (1, 0)),
            ("tools/repo_checks.py", (1, 0)),
            ("tools/repo_lock.py", (1, 0)),
            ("skills/agent-orchestration/scripts/orch_dispatch_check.py", (0, 0)),
            ("tests/fixtures/gate-stories/queue-in-queue-checks.json", (0, 0)),
            (".github/swarmready/ci-recovery/contract.test.mjs", (0, 0)),
            ("engine/npm/packages.json", (0, 0)),
        ):
            with self.subTest(path=path):
                _git(self.root, "reset", "--hard", "origin/main")
                self.change(path)
                rc, calls, output = self.verify()
                self.assertEqual((rc, calls), (0, expected))
                self.assertIn(deferred, output)
                self.assertNotIn("behaviour skipped", output)

    def test_docs_and_python_tests_skip_replay(self):
        for path in ("docs/cli-api.md", "tests/test_repo_local_check.py"):
            with self.subTest(path=path):
                _git(self.root, "reset", "--hard", "origin/main")
                self.change(path)
                rc, calls, output = self.verify()
                self.assertEqual((rc, calls), (0, (0, 0)))
                self.assertIn("behaviour skipped (no replay input changes)", output)
                self.assertNotIn("behaviour deferred to CI", output)

    def test_untracked_gate_story_selects_behaviour(self):
        self.change("tests/fixtures/gate-stories/new-case.json", commit=False)
        rc, calls, output = self.verify()
        self.assertEqual((rc, calls), (0, (0, 0)))
        self.assertIn("note: behaviour deferred to CI (replay inputs changed); run locally with python3 tools/repo.py behaviour", output)
        self.assertTrue(repo.local_check_plan(self.root, "origin/main", ci=True)[1])

    def test_staged_gate_change_survives_worktree_revert(self):
        path = "skills/agent-orchestration/scripts/orch_dispatch_check.py"
        self.change(path)
        _git(self.root, "update-ref", "refs/remotes/origin/main", "HEAD")
        (self.root / path).write_text("staged\n", encoding="utf-8")
        _git(self.root, "add", "--", path)
        _git(self.root, "restore", "--source=HEAD", "--", path)
        rc, calls, output = self.verify()
        self.assertEqual((rc, calls), (0, (0, 0)))
        self.assertIn("note: behaviour deferred to CI (replay inputs changed); run locally with python3 tools/repo.py behaviour", output)
        self.assertTrue(repo.local_check_plan(self.root, "origin/main", ci=True)[1])

    def test_missing_base_runs_self_test_and_defers_behaviour(self):
        _git(self.root, "remote", "remove", "origin")
        rc, calls, output = self.verify()
        self.assertEqual((rc, calls), (0, (1, 0)))
        self.assertIn("note: behaviour deferred to CI (replay inputs changed); run locally with python3 tools/repo.py behaviour", output)

    def test_ci_behaviour_selection_reuses_local_inputs_and_includes_ci_runtime(self):
        for path, expected in (
            ("docs/cli-api.md", "skip"),
            ("tests/test_repo_local_check.py", "skip"),
            ("tools/repo.py", "run"),
            ("skills/agent-orchestration/references/repo-policy.md", "run"),
            ("tests/fixtures/behaviour/sample.json", "run"),
            (".github/swarmready/ci-recovery/contract.test.mjs", "run"),
            ("engine/npm/packages.json", "run"),
            ("engine/src/brief.ts", "run"),
            (".nvmrc", "run"),
            (".github/workflows/validate.yml", "run"),
            ("scripts/worktree-setup.sh", "run"),
        ):
            with self.subTest(path=path):
                _git(self.root, "reset", "--hard", "origin/main")
                self.change(path)
                output = StringIO()
                with patch.dict(os.environ, {"CI": "true"}), redirect_stdout(output), \
                     patch.object(repo, "cmd_behaviour") as replay:
                    rc = repo.main(["behaviour", "--root", str(self.root), "--select-base", "origin/main"])
                self.assertEqual((rc, output.getvalue().strip()), (0, expected))
                replay.assert_not_called()

    def test_ci_behaviour_selection_runs_replay_when_diff_is_unknown(self):
        for base in ("", "missing-ref"):
            with self.subTest(base=base):
                output = StringIO()
                with patch.dict(os.environ, {"CI": "true"}), redirect_stdout(output):
                    rc = repo.main(["behaviour", "--root", str(self.root), "--select-base", base])
                self.assertEqual((rc, output.getvalue().strip()), (0, "run"))

    def test_ci_and_plain_check_keep_the_previous_output(self):
        self.change("tools/behaviour.py")
        cases = ({"ci": "true"}, {"ci": "0"}, {"base": None})
        for options in cases:
            with self.subTest(options=options):
                self.assertEqual(self.verify(**options), (0, (0, 0), "ok: repository rules\n"))

    def test_explicit_checks_keep_the_previous_dispatch(self):
        self.assertEqual(self.verify(check_args=("check", "--self-test"))[:2], (0, (1, 0)))
        self.assertEqual(self.verify(check_args=("behaviour",), base=None)[:2], (0, (0, 1)))

    def test_self_test_failure_fails_combined_check(self):
        self.change("tools/gate_fuzz.py")
        rc, calls, output = self.verify(self_rc=1)
        self.assertEqual((rc, calls), (1, (1, 0)))
        self.assertIn("note: behaviour deferred to CI (replay inputs changed); run locally with python3 tools/repo.py behaviour", output)
        decisions = [line for line in output.splitlines() if line.startswith(("ok: ", "error: "))]
        self.assertEqual(decisions, ["error: 1 problem(s); action: fix the self-test failures reported above"])
