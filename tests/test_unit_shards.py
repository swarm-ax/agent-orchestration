"""PR unit selection uses the same partition as the profiled suite."""

import contextlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from textwrap import dedent
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._ruff import requires_ruff
from tools import performance, unit_shards

setUpModule = isolate_module
WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/validate.yml"


class ValidateMatrix(unittest.TestCase):
    def selection_step(self):
        return WORKFLOW.read_text(encoding="utf-8").split("      - name: Select unit tests\n", 1)[1].split(
            "\n      - name: Run unit tests\n", 1
        )[0]

    def validate_plan(self, plan, *, event="merge_group", base="", args_mode=None):
        script = dedent(self.selection_step().split("python3 -I - <<'PY' >> \"$GITHUB_OUTPUT\"\n", 1)[1].rsplit(
            "\n          PY", 1
        )[0])
        if args_mode is None:
            args_mode = "--base" if event in ("pull_request", "merge_group") else "--all"
        return subprocess.run(
            [sys.executable, "-I", "-c", script],
            capture_output=True,
            text=True,
            env=dict(os.environ, AO_EVENT=event, AO_BASE=base, AO_ARGS_MODE=args_mode,
                     AO_PLAN=json.dumps(plan), AO_RUN_PYTHON_FLOOR="false"),
        )

    def test_validate_runs_in_a_single_job_with_conditional_python_floor(self):
        jobs = WORKFLOW.read_text(encoding="utf-8").split("\njobs:\n", 1)[1]
        sections = dict(re.findall(r"^  ([\w-]+):\n((?:    .*\n|\n)*)", jobs, re.MULTILINE))
        self.assertEqual(set(sections), {"validate"})
        body = sections["validate"]
        self.assertIn(
            "if: ${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
            body,
        )
        for step in ("Check prior edit reuse", "Check required sections in skill PR bodies",
                     "Check repo rules (PRs also require a fragment for guarded changes)",
                     "Fuzz changed gate rules", "Select unit tests", "Run unit tests",
                     "Set up Python 3.10", "Python 3.10 compatibility"):
            self.assertIn(f"      - name: {step}\n", body)
        self.assertIn("github.event_name == 'pull_request' && steps.edited-metadata.outputs.verified != 'true'", body)
        self.assertIn("github.event_name != 'pull_request' && steps.selection.outputs.run_python_floor == 'true'", body)
        self.assertLess(body.index("      - name: Run unit tests\n"), body.index("      - name: Set up Python 3.10\n"))

    def test_full_events_require_the_complete_computed_matrix(self):
        full = [f"{i}/26" for i in range(1, 27)]
        for event, args_mode in (("workflow_dispatch", "--all"), ("push", "--all"), ("merge_group", "--all")):
            with self.subTest(event=event, args_mode=args_mode):
                ok = self.validate_plan({"count": 26, "shards": full, "selectors": None}, event=event, args_mode=args_mode)
                self.assertEqual(ok.returncode, 0, ok.stderr)
                self.assertIn("budget=9360\n", ok.stdout)
                for shards in ([], ["1/26"], full[:-1] + ["1/26"], ["1/2", "2/2"]):
                    result = self.validate_plan({"count": 26, "shards": shards, "selectors": None},
                                                event=event, args_mode=args_mode)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("1/26 through 26/26", result.stderr)
                    self.assertIn("python3 -I tools/repo.py unit-shards --all", result.stderr)
                partial_sel = self.validate_plan({"count": 26, "shards": full, "selectors": ["test_alpha"]},
                                                 event=event, args_mode=args_mode)
                self.assertNotEqual(partial_sel.returncode, 0)
                self.assertIn("full matrix mode requires null selectors", partial_sel.stderr)

    def test_pr_and_merge_group_subsets_and_selectors_are_validated(self):
        for event in ("pull_request", "merge_group"):
            with self.subTest(event=event):
                ok = self.validate_plan({"count": 26, "shards": ["2/26"], "selectors": ["test_alpha"]}, event=event)
                self.assertEqual(ok.returncode, 0, ok.stderr)
                self.assertIn("budget=360\n", ok.stdout)
                empty = self.validate_plan({"count": 26, "shards": [], "selectors": []}, event=event)
                self.assertEqual(empty.returncode, 0, empty.stderr)
                for bad in (
                    {"count": 26, "shards": ["2/26", "2/26"], "selectors": None},
                    {"count": 26, "shards": ["1/2"], "selectors": None},
                    {"count": 26, "shards": ["27/26"], "selectors": None},
                    {"count": 26, "shards": {"shard": "2/26"}, "selectors": None},
                    {"count": 26, "shards": [], "selectors": ["test_alpha"]},
                    {"count": 26, "shards": ["1/26"], "selectors": [""]},
                ):
                    with self.subTest(bad=bad):
                        self.assertNotEqual(self.validate_plan(bad, event=event).returncode, 0)

    def test_selection_uses_no_ruff(self):
        self.assertNotIn("pip install ruff", self.selection_step())

    def test_crashed_selector_yields_a_complete_fallback_plan(self):
        script = dedent(self.selection_step().split("        run: |\n", 1)[1])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tools").mkdir()
            (root / "tools/repo.py").write_text("raise RuntimeError('selector crashed')\n", encoding="utf-8")
            output = root / "github-output"
            result = subprocess.run(["bash", "-e", "-c", script], cwd=root, capture_output=True, text=True,
                                    env=dict(os.environ, AO_EVENT="merge_group", AO_BASE="", GITHUB_OUTPUT=str(output)))
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            values = dict(line.split("=", 1) for line in output.read_text().splitlines())
        self.assertIn("::warning::", result.stdout)
        self.assertIn("python3 -I tools/repo.py unit-shards --all", result.stdout)
        self.assertEqual(values["count"], "10")
        self.assertEqual(json.loads(values["shards"]), [f"{i}/10" for i in range(1, 11)])
        self.assertIsNone(json.loads(values["selectors"]))
        self.assertEqual(values["budget"], "3600")
        self.assertEqual(values["run_python_floor"], "true")

    def test_merge_group_positive_allowlist_and_python_floor_fail_closed(self):
        script = dedent(self.selection_step().split("        run: |\n", 1)[1])
        stub = (
            "import json, sys\n"
            "with open('.args.json', 'w', encoding='utf-8') as fh:\n"
            "    json.dump(sys.argv[1:], fh)\n"
            "if '--all' in sys.argv:\n"
            "    print(json.dumps({'count': 2, 'shards': ['1/2', '2/2'], 'ruff_free': [], 'selectors': None}))\n"
            "else:\n"
            "    print(json.dumps({'count': 10, 'shards': ['1/10'], 'ruff_free': [], 'selectors': ['test_alpha']}))\n"
        )
        cases = (
            ("valid marker only", ("skills/agent-orchestration/engine-changes/0123456789abcdef",), "--base", "false"),
            ("valid marker + engine source",
             ("skills/agent-orchestration/engine-changes/0123456789abcdef", "engine/src/pipe/entry.ts"), "--base", "false"),
            ("engine source + single-level fragment",
             ("engine/src/pipe/entry.ts", "changes/sample-fix.md"), "--base", "false"),
            ("engine contracts force all", ("engine/contracts/vectors.json",), "--all", "false"),
            ("engine bridge.py forces all and python floor", ("engine/bridge.py",), "--all", "true"),
            ("valid marker + SKILL.md",
             ("skills/agent-orchestration/engine-changes/0123456789abcdef", "skills/agent-orchestration/SKILL.md"),
             "--all", "false"),
            ("catalog.yaml forces all", ("catalog.yaml",), "--all", "false"),
            ("assets force all", ("skills/agent-orchestration/assets/assets.example.yaml",), "--all", "false"),
            ("skill python script forces all and python floor",
             ("skills/agent-orchestration/scripts/orch_core.py",), "--all", "true"),
            ("tools python forces all and python floor", ("tools/other.py",), "--all", "true"),
            ("tests python forces all and python floor", ("tests/test_repo.py",), "--all", "true"),
            ("validate workflow forces all and python floor", (".github/workflows/validate.yml",), "--all", "true"),
            ("non-hex engine-changes file", ("skills/agent-orchestration/engine-changes/notes.md",), "--all", "false"),
            ("short hex engine-changes file", ("skills/agent-orchestration/engine-changes/deadbeef",), "--all", "false"),
            ("nested engine-changes file", ("skills/agent-orchestration/engine-changes/0123456789abcdef/a",), "--all", "false"),
            ("nested changes file", ("changes/nested/file.md",), "--all", "false"),
            ("other skills path", ("skills/agent-orchestration/references/review.md",), "--all", "false"),
            ("unclassified root path", ("unknown-root.txt",), "--all", "false"),
            ("non-py plus py still enables python floor",
             ("skills/agent-orchestration/SKILL.md", "skills/agent-orchestration/scripts/orch_core.py"), "--all", "true"),
        )
        git_env = {**os.environ, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
                   "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
                   "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid"}

        def git(root, *args):
            return subprocess.run(["git", "-C", root, *args], env=git_env, check=True,
                                  capture_output=True, text=True, timeout=10).stdout.strip()

        for label, paths, expected_mode, expected_floor in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                git(root, "init", "-q")
                (root / "tools").mkdir()
                (root / "tools/repo.py").write_text(stub, encoding="utf-8")
                git(root, "add", "-A")
                git(root, "commit", "-qm", "base")
                base = git(root, "rev-parse", "HEAD")
                for rel in paths:
                    target = root / rel
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text("", encoding="utf-8")
                git(root, "add", "-A")
                git(root, "commit", "-qm", "change")
                output = root / "github-output"
                result = subprocess.run(
                    ["bash", "-e", "-c", script], cwd=root, capture_output=True, text=True,
                    env={**git_env, "AO_EVENT": "merge_group", "AO_BASE": base, "GITHUB_OUTPUT": str(output)},
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                argv = json.loads((root / ".args.json").read_text(encoding="utf-8"))
                values = dict(line.split("=", 1) for line in output.read_text().splitlines())
                self.assertEqual(argv[:2], ["unit-shards", expected_mode], (label, argv))
                self.assertEqual(values["run_python_floor"], expected_floor, label)

class RuffDependency(unittest.TestCase):
    def test_missing_ruff_fails_the_marked_test_without_running_it(self):
        class RequiresRuff(unittest.TestCase):
            @requires_ruff
            def test_lint(self):
                self.fail("test body ran")

        with patch("tests._ruff.find_ruff", return_value=None):
            result = RequiresRuff("test_lint").run()
        self.assertEqual(result.testsRun, 1)
        self.assertEqual(result.skipped, [])
        self.assertEqual(result.errors, [])
        (_, message), = result.failures
        self.assertIn("Ruff is required", message)
        self.assertNotIn("test body ran", message)


class UnitShards(unittest.TestCase):
    ids = ["test_alpha.Alpha.test_first", "test_beta.Beta.test_second"]
    weights = {ids[0]: 2, ids[1]: 1}

    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.write("tools/suite-weights.json", json.dumps(self.weights))
        self.policy(target_seconds=1, min_count=2, max_count=8)
        self.all_shards = ["1/3", "2/3", "3/3"]
        self.write("tools/sample.py", "from . import leaf\n")
        self.write("tools/leaf.py", "")
        self.write("tests/test_alpha.py", "from tools import sample\n")
        self.write("tests/test_beta.py", "")
        self.sources = {str(path.relative_to(self.root)) for path in self.root.rglob("*.py")}

    def write(self, path, data):
        target = self.root / path
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_text(data, encoding="utf-8")

    def selected(self, *files):
        with (patch.object(unit_shards, "git_paths", return_value=self.sources),
              patch.object(unit_shards, "discover_markers", return_value=dict.fromkeys(self.ids, False))):
            estimates, count, ruff_ids = unit_shards.read_plan(self.root)
            return unit_shards.select_shards(self.root, set(files), estimates, count, ruff_ids=ruff_ids)

    def policy(self, **settings):
        self.write("tools/versions.json", json.dumps({"unit_shards": settings}))

    def full_matrix(self):
        out, err = io.StringIO(), io.StringIO()
        with (patch.object(unit_shards, "discover_markers", return_value=dict.fromkeys(self.ids, False)),
              contextlib.redirect_stdout(out), contextlib.redirect_stderr(err)):
            self.assertEqual(unit_shards.run_selection(self.root, None), 0)
        return json.loads(out.getvalue()), err.getvalue()

    def test_engine_added_comments_allowlists_select_only_their_tests(self):
        self.ids = ["test_added_comments.AddedComments.test_example", "test_beta.Beta.test_second"]
        self.write("tools/suite-weights.json", json.dumps({self.ids[0]: 2, self.ids[1]: 1}))
        path = "tools/added-comments/engine" + "/src/supervision/x.ts.json"
        self.assertEqual(self.selected(path), ["1/3"])
        for other in ("tools/added-comments/other.json", "tools/added-comments/engine-x/y.json",
                      "tools/added-comments/engine" + "/foo.txt"):
            with self.subTest(path=other):
                self.assertEqual(self.selected(other), self.all_shards)
        self.assertEqual(self.selected(path, "unknown.data"), self.all_shards)

    def test_engine_change_markers_select_only_marker_tests(self):
        self.ids = ["test_engine_markers.EngineMarkers.test_empty_marker_is_inert", "test_beta.Beta.test_second"]
        self.write("tools/suite-weights.json", json.dumps({self.ids[0]: 2, self.ids[1]: 1}))
        marker = "skills/agent-orchestration/engine-changes/0123456789ab"
        marker_16 = "skills/agent-orchestration/engine-changes/05f9d551d6c2b7bb"
        self.assertEqual(unit_shards.mapped_tests(marker), {"test_engine_markers"})
        self.assertEqual(self.selected(marker), ["1/3"])
        self.assertEqual(self.selected(marker_16), ["1/3"])
        self.assertEqual(self.selected(marker, "tests/test_beta.py"), ["1/3", "2/3"])
        for other_skill in (
            "skills/agent-orchestration/SKILL.md",
            "skills/agent-orchestration/references/review.md",
            "skills/agent-orchestration/scripts/orch_core.py",
        ):
            with self.subTest(other_skill=other_skill):
                self.assertEqual(self.selected(marker, other_skill), self.selected(other_skill))
                self.assertEqual(self.selected(marker, other_skill), self.all_shards)
        for invalid in (
            "skills/agent-orchestration/engine-changes/notes.md",
            "skills/agent-orchestration/engine-changes/deadbeef",
            "skills/agent-orchestration/engine-changes/0123456789ab/nested",
            "skills/agent-orchestration/engine-changes-extra/0123456789ab",
            "skills/agent-orchestration/unknown.txt",
        ):
            with self.subTest(path=invalid):
                self.assertEqual(self.selected(invalid), self.all_shards)
        self.assertEqual(self.selected(marker, "unknown.data"), self.all_shards)

    def test_count_increases_when_weight_crosses_a_target_multiple(self):
        self.assertEqual(self.full_matrix(), (self.all_shards, ""))
        self.write("tools/suite-weights.json", json.dumps({**self.weights, self.ids[0]: 2.01}))
        self.assertEqual(self.full_matrix(), (["1/4", "2/4", "3/4", "4/4"], ""))

    def test_workflow_count_is_independent_of_the_emitted_list(self):
        out = io.StringIO()
        with (patch.object(unit_shards, "discover_markers", return_value=dict.fromkeys(self.ids, False)),
              patch.object(unit_shards, "matrix", return_value=["1/3"]),
              contextlib.redirect_stdout(out)):
            self.assertEqual(unit_shards.run_selection(self.root, None, with_count=True), 0)
        self.assertEqual(json.loads(out.getvalue()), {"count": 3, "shards": ["1/3"]})

    def test_ruff_markers_follow_the_partition_and_selected_shards(self):
        for marked in self.ids:
            markers = {name: name == marked for name in self.ids}
            for selected in (None, "origin/main"):
                with (self.subTest(marked=marked, base=selected),
                      patch.object(unit_shards, "discover_markers", return_value=markers),
                      patch.object(unit_shards, "changed_unit_paths", return_value={"tests/test_beta.py"}),
                      patch.object(unit_shards, "git_paths", return_value=self.sources),
                      contextlib.redirect_stdout(io.StringIO()) as out):
                    self.assertEqual(unit_shards.run_selection(self.root, selected, with_ruff=True), 0)
                shards = self.all_shards if selected is None else (["1/3"] if markers[self.ids[1]] else ["2/3"])
                self.assertEqual(json.loads(out.getvalue()), {
                    "count": 3, "shards": shards, "ruff_free": [shard for shard in shards if shard != "1/3"],
                })

    def test_uncertain_ruff_detection_installs_it_on_every_selected_shard(self):
        for discovery in ([], [[self.ids[0], "no"]], [[self.ids[0], True], [self.ids[0], False]],
                          "invalid JSON", subprocess.CalledProcessError(1, "git")):
            with self.subTest(discovery=discovery):
                out, err = io.StringIO(), io.StringIO()
                with (patch.object(unit_shards.subprocess, "check_output",
                                   return_value=json.dumps(discovery) if isinstance(discovery, list) else discovery,
                                   side_effect=discovery if isinstance(discovery, Exception) else None),
                      contextlib.redirect_stdout(out), contextlib.redirect_stderr(err)):
                    self.assertEqual(unit_shards.run_selection(self.root, None, with_ruff=True), 0)
                self.assertEqual(json.loads(out.getvalue()),
                                 {"count": 10, "shards": unit_shards.matrix(10), "ruff_free": []})
                self.assertIn("Unit shard count failed", err.getvalue())

    def test_missing_weights_increase_count_and_stale_weights_do_not(self):
        self.write("tools/suite-weights.json", json.dumps({**self.weights, "stale_test": 500}))
        self.assertEqual(self.full_matrix(), (self.all_shards, ""))
        self.ids = [*self.ids, "test_gamma.Gamma.test_third"]
        self.assertEqual(len(self.full_matrix()[0]), 5)
        self.policy(target_seconds=1, min_count=2, max_count=8, unweighted_test_seconds=0.25)
        self.assertEqual(len(self.full_matrix()[0]), 4)

    def test_count_respects_floor_and_cap(self):
        self.policy(target_seconds=2, min_count=4)
        self.assertEqual(self.full_matrix(), ([f"{i}/4" for i in range(1, 5)], ""))
        self.policy(target_seconds=0.01, max_count=5)
        matrix, warning = self.full_matrix()
        self.assertEqual(matrix, [f"{i}/5" for i in range(1, 6)])
        for phrase in ("::warning::", "unit_shards.max_count", "300", "5", "0.60", "270",
                       "python3 -I tools/repo.py unit-shards --all"):
            self.assertIn(phrase, warning)

    def test_bad_weights_or_policy_fall_back_to_fixed_matrix(self):
        for weights in (None, "invalid JSON", "[]", '{}', '{"test":-1}', '{"test":NaN}',
                        '{"test_a":1e308,"test_b":1e308}'):
            with self.subTest(weights=weights):
                if weights is None:
                    (self.root / "tools/suite-weights.json").unlink()
                else:
                    self.write("tools/suite-weights.json", weights)
                shards, warning = self.full_matrix()
                self.assertEqual(shards, [f"{i}/10" for i in range(1, 11)])
                self.assertIn("::warning::", warning)
                self.assertIn("python3 -I tools/repo.py unit-shards --all", warning)
        self.write("tools/suite-weights.json", json.dumps(self.weights))
        self.policy(target_seconds=0)
        shards, warning = self.full_matrix()
        self.assertEqual(shards, [f"{i}/10" for i in range(1, 11)])
        self.assertIn("target_seconds", warning)

    def test_every_test_runs_once_under_the_computed_count(self):
        suite = unittest.defaultTestLoader.loadTestsFromTestCase(UnitShards)
        cases = list(performance.test_cases(suite))
        weights = {case.id(): i for i, case in enumerate(cases[:3])}
        self.write("tools/suite-weights.json", json.dumps(weights))
        self.ids = [case.id() for case in cases]
        self.policy(target_seconds=1, min_count=2, max_count=8, unweighted_test_seconds=0)
        shards, _ = self.full_matrix()
        self.assertEqual(shards, self.all_shards)
        with patch.object(performance, "__file__", self.root / "tools/performance.py"):
            actual = [test.id() for shard in shards
                      for test in performance.test_cases(performance.suite_shard(suite, *performance.shard_spec(shard)))]
        self.assertCountEqual(actual, [case.id() for case in cases])

    def test_invalid_weights_still_let_workers_partition_the_suite(self):
        suite = unittest.defaultTestLoader.loadTestsFromTestCase(UnitShards)
        self.write("tools/suite-weights.json", "not JSON")
        with patch.object(performance, "__file__", self.root / "tools/performance.py"):
            actual = [test.id() for i in range(1, 11)
                      for test in performance.test_cases(performance.suite_shard(suite, i, 10))]
        self.assertCountEqual(actual, [case.id() for case in performance.test_cases(suite)])

    def test_changed_test_uses_its_partition(self):
        self.assertEqual(self.selected("tests/test_beta.py"), ["2/3"])

    def test_changed_module_reaches_test_through_relative_import(self):
        self.assertEqual(self.selected("tools/leaf.py"), ["1/3"])

    def test_unmapped_code_runs_all_shards_even_with_a_changed_test(self):
        self.assertEqual(self.selected("tools/dynamic.py", "tests/test_beta.py"), self.all_shards)

    def test_shared_infrastructure_runs_all_shards(self):
        for path in unit_shards.SHARED | {"tests/_isolation.py", "tests/fixtures/data.json", "tests/fixtures/sample.md"}:
            with self.subTest(path=path):
                self.assertEqual(self.selected(path), self.all_shards)

    def test_engine_inputs_use_only_mapped_modules(self):
        with patch.object(unit_shards, "ENGINE_INPUTS", {"contracts/": {"test_alpha.Alpha.test_first"}}):
            self.assertEqual(self.selected("engine/contracts/vectors.json"), ["1/3"])
            self.assertEqual(self.selected("engine/contracts/vectors.json", "tests/test_beta.py"), ["1/3", "2/3"])
        self.assertEqual(unit_shards.engine_tests("engine/npm/packages.json"),
                         {"test_npm_bootstrap", "test_npm_stage", "test_npm_publish", "test_npm_engine_assets",
                          "test_repo_output_contract"})
        self.assertIn("test_behaviour", unit_shards.engine_tests("engine/node_modules/.bin/node"))
        self.assertEqual(unit_shards.engine_tests("engine/tooling/land-queue/cli.ts"), {"test_release_land_queue"})
        self.assertNotIn("test_behaviour", unit_shards.engine_tests("engine/tooling/projection-parity.ts"))

    def test_engine_paths_without_python_consumers_are_explicit(self):
        self.assertEqual(self.selected(Path("engine", "src/selection/sample.ts").as_posix()), [])
        self.assertEqual(self.selected(Path("engine", "tooling/land-queue/planner.ts").as_posix()), [])
        for name in ("circuit", "commands", "core", "escrow", "fleet", "forge-auth", "leases", "mcp", "schedule",
                     "shards", "slice-router", "webhooks"):
            with self.subTest(module=name):
                self.assertIn(f"src/{name}/", unit_shards.ENGINE_STANDALONE)
        for path in ("engine/src/unknown.ts",
                     "engine/src/selection-extra/sample.ts"):
            with self.subTest(path=path):
                self.assertEqual(self.selected(path, "tests/test_alpha.py"), self.all_shards)

    def test_typescript_tests_are_discovered_after_explicit_inputs(self):
        engine = "eng" + "ine"
        for path in (f"{engine}/src/foo.test.ts", f"{engine}/src/sub/foo.process.test.ts",
                     f"{engine}/tooling/bar.perf.test.ts"):
            with self.subTest(path=path):
                self.assertEqual(unit_shards.engine_tests(path), set())
                self.assertFalse(unit_shards.shared_unit_path(path))
        for path, expected in (
            (f"{engine}/src/brief-launch.process.test.ts", unit_shards.BRIEF_TESTS),
            (f"{engine}/src/brief-ledger.test.ts", unit_shards.BRIEF_TESTS),
            (f"{engine}/src/projection/foo.test.ts", unit_shards.PROJECTION_TESTS | unit_shards.DAEMON_TESTS),
        ):
            with self.subTest(path=path):
                self.assertEqual(unit_shards.engine_tests(path), expected)
        path = f"{engine}/src/unclassified-prod.ts"
        self.assertIsNone(unit_shards.engine_tests(path))
        self.assertTrue(unit_shards.shared_unit_path(path))

    def test_tooling_prefix_standalone_and_explicit_overrides(self):
        engine = "eng" + "ine"
        for standalone in (f"{engine}/tooling/new-helper.ts", f"{engine}/tooling/nested/new.test.ts"):
            with self.subTest(standalone=standalone):
                self.assertEqual(unit_shards.engine_tests(standalone), set())
                self.assertEqual(self.selected(standalone), [])
        for path, expected in (
            (f"{engine}/tooling/land-queue/cli.ts", {"test_release_land_queue"}),
            (f"{engine}/tooling/engine-marker.ts", unit_shards.MARKER_TESTS),
            (f"{engine}/tooling/bridge_checks.py", {"test_engine_workflow", "test_engine_oracle"}),
            (f"{engine}/tooling/projection-parity.ts", {"test_projection_vectors", "test_runtime_evidence"}),
            (f"{engine}/tooling/guard/run.sh", {"test_repo"}),
        ):
            with self.subTest(override=path):
                self.assertEqual(unit_shards.engine_tests(path), expected)
        self.assertFalse(unit_shards.engine_reader_covered("tools/new.py", f"{engine}/tooling/new-helper.ts"))
        for unknown in (f"{engine}/src/unknown.ts", f"{engine}/unknown.ts"):
            with self.subTest(unknown=unknown):
                self.assertIsNone(unit_shards.engine_tests(unknown))

    def test_parallel_tooling_and_knip_fragment_prs_merge_cleanly(self):
        engine = "eng" + "ine"
        git_env = {
            **os.environ,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@example.invalid",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@example.invalid",
        }
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)

            def git(*args, check=True):
                return subprocess.run(
                    ["git", "-C", repo, *args],
                    env=git_env,
                    check=check,
                    capture_output=True,
                    text=True,
                    timeout=10,
                )

            git("init", "-q", "-b", "main")
            (repo / "tools").mkdir()
            (repo / engine / "knip.d").mkdir(parents=True)
            (repo / "tools/unit_shards.py").write_text("# base\n", encoding="utf-8")
            (repo / engine / "knip.json").write_text("{}\n", encoding="utf-8")
            git("add", "-A")
            git("commit", "-qm", "base")

            git("checkout", "-q", "-b", "pr-a", "main")
            (repo / engine / "tooling").mkdir(parents=True, exist_ok=True)
            (repo / engine / "knip.d").mkdir(parents=True, exist_ok=True)
            (repo / engine / "tooling/pr-a.ts").write_text("export const a = 1;\n", encoding="utf-8")
            (repo / engine / "knip.d/pr-a.json").write_text(
                json.dumps({"entry": ["tooling/pr-a.ts!"]}) + "\n", encoding="utf-8"
            )
            git("add", "-A")
            git("commit", "-qm", "pr-a")

            git("checkout", "-q", "-b", "pr-b", "main")
            (repo / engine / "tooling").mkdir(parents=True, exist_ok=True)
            (repo / engine / "knip.d").mkdir(parents=True, exist_ok=True)
            (repo / engine / "tooling/pr-b.ts").write_text("export const b = 2;\n", encoding="utf-8")
            (repo / engine / "knip.d/pr-b.json").write_text(
                json.dumps({"entry": ["tooling/pr-b.ts!"]}) + "\n", encoding="utf-8"
            )
            git("add", "-A")
            git("commit", "-qm", "pr-b")

            merged = git("merge-tree", "--write-tree", "pr-a", "pr-b", check=False)
            self.assertEqual(merged.returncode, 0, merged.stdout + merged.stderr)
            merged_tree = merged.stdout.strip().splitlines()[0]
            merged_files = set(git("ls-tree", "-r", "--name-only", merged_tree).stdout.splitlines())
            added_paths = (
                f"{engine}/tooling/pr-a.ts",
                f"{engine}/tooling/pr-b.ts",
                f"{engine}/knip.d/pr-a.json",
                f"{engine}/knip.d/pr-b.json",
            )
            self.assertLessEqual(set(added_paths), merged_files)
            hotspots = {"tools/unit_shards.py", f"{engine}/knip.json"}
            for branch in ("pr-a", "pr-b"):
                changed = set(git("diff", "--name-only", "main", branch).stdout.splitlines())
                self.assertEqual(changed & hotspots, set(), branch)
            for path in added_paths:
                with self.subTest(path=path):
                    self.assertEqual(unit_shards.engine_tests(path), set())
                    self.assertEqual(self.selected(path), [])

    def test_metadata_and_gate_fixtures_use_audited_modules(self):
        for path, modules in (
            (".claude-plugin/plugin.json", unit_shards.RELEASE_TESTS),
            ("skills/agent-orchestration/references/changelog-archive-1.md", unit_shards.RELEASE_TESTS),
            ("tests/fixtures/gate-stories/new.json", unit_shards.GATE_STORY_TESTS),
        ):
            with self.subTest(path=path):
                self.assertLessEqual(modules, unit_shards.mapped_tests(path))
                with patch.object(unit_shards, "mapped_tests", return_value={"test_alpha"}):
                    self.assertEqual(self.selected(path), ["1/3"])
        self.assertIn("test_gate_target.Consumers", unit_shards.mapped_tests("tests/fixtures/gate-stories/target-new.json"))
        self.assertIn("test_repo_output_contract.RepoContract.test_behaviour_contract",
                      unit_shards.mapped_tests("tests/fixtures/gate-stories/rebased-resolves.json"))

    def test_board_acknowledgement_tests_are_selected_for_skill_and_changelogs(self):
        self.write("tests/board_helper.py", 'def ack(): return run("board", "--ack-version", "2.0.0")')
        self.write("tests/test_alpha.py", 'from tests.board_helper import ack\nack()')
        self.sources.add("tests/board_helper.py")
        self.assertEqual(self.selected("skills/agent-orchestration/SKILL.md"), self.all_shards)
        for path in ("skills/agent-orchestration/references/changelog.md",
                     "skills/agent-orchestration/references/changelog-archive-1.md"):
            with self.subTest(path=path):
                self.assertIn("test_plan_items", unit_shards.mapped_tests(path))
                with patch.object(unit_shards, "mapped_tests", return_value=set()):
                    self.assertEqual(self.selected(path), ["1/3"])

    def test_python_engine_references_require_the_static_guard(self):
        guard = "test_engine_workflow.EngineUnitInputs.test_python_engine_paths_are_classified"
        self.ids = [*self.ids, guard]
        self.write("tools/suite-weights.json", json.dumps({**self.weights, guard: 1}))
        self.write("tests/test_alpha.py", 'INPUT = Path("engine", "rotation.ts")')
        self.assertEqual(self.selected("tests/test_alpha.py"), ["1/4", "3/4"])

    def test_root_engine_manifests_require_every_shard(self):
        for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json"):
            with self.subTest(name=name):
                self.assertEqual(self.selected(f"engine/{name}"), self.all_shards)

    def test_missing_mapped_module_runs_all_even_when_another_module_is_found(self):
        with patch.object(unit_shards, "ENGINE_INPUTS", {"contracts/": {"test_alpha", "test_missing"}}):
            self.assertEqual(self.selected("engine/contracts/vectors.json"), self.all_shards)

    def test_swarmready_changes_select_its_consumers(self):
        config = Path(".swarmready", "config.json").as_posix()
        self.write("tests/test_beta.py", f"CONFIG = ROOT / {config!r}")
        self.assertEqual(self.selected(config), ["2/3"])

    def test_fragment_only_selects_repo_rule_tests(self):
        ids = sorted(unit_shards.FRAGMENT_TESTS)
        self.ids = [*self.ids, *ids]
        self.policy(target_seconds=4, min_count=4)
        self.write("tools/suite-weights.json", json.dumps({**self.weights, **dict.fromkeys(ids, 0.25)}))
        self.assertEqual(self.selected("changes/update.md", "docs/design.md"), ["1/4"])
        self.assertEqual(self.selected("changes/update.md", "engine/src/pipe/entry.ts"), ["1/4"])

    def test_real_fragment_selection_matches_profiled_shard(self):
        root = WORKFLOW.parents[2]
        cases = list(performance.test_cases(unittest.defaultTestLoader.discover(str(root / "tests"))))
        markers = {case.id(): getattr(getattr(case, case._testMethodName), "requires_ruff", False)
                   for case in cases}
        with patch.object(unit_shards, "discover_markers", return_value=markers):
            estimates, count, ruff_ids = unit_shards.read_plan(root)
        selected = unit_shards.select_shards(
            root, {"changes/update.md", "engine/src/pipe/entry.ts"}, estimates, count, ruff_ids=ruff_ids)
        self.assertEqual(selected, [f"1/{count}"])
        self.assertLessEqual(unit_shards.FRAGMENT_TESTS, {
            case.id() for case in performance.suite_shard(unittest.TestSuite(cases), 1, count)
        })

    def test_docs_only_runs_no_shards(self):
        self.assertEqual(self.selected("README.md", "docs/design.md"), [])

    def test_skill_references_select_behaviour_tests(self):
        behaviour_id = "test_behaviour.ReplayTests.test_case"
        contract_id = "test_repo_output_contract.RepoContract.test_behaviour_case_same_family_full_review"
        self.ids = [behaviour_id, contract_id, "test_beta.Beta.test_second"]
        self.write("tools/suite-weights.json", json.dumps({
            behaviour_id: 1, contract_id: 1, "test_beta.Beta.test_second": 1,
        }))
        self.policy(target_seconds=1, min_count=3, max_count=8)
        self.assertEqual(self.selected("skills/agent-orchestration/references/review.md"), self.all_shards)
        self.assertEqual(self.selected("skills/example/references/design.md"), self.all_shards)

    def test_state_store_change_selects_lineage_ratchet_across_weight_tables(self):
        daemon_id = "test_daemon_durability.Daemon.test_one"
        lineage_id = "test_slice3b2_lineage_ratchet.LineageRatchetTests.test_deps_fingerprint_matches_typescript_parity"
        filler_a = "test_alpha.Alpha.test_first"
        filler_b = "test_beta.Beta.test_second"
        self.ids = [daemon_id, lineage_id, filler_a, filler_b]
        self.policy(target_seconds=2, min_count=3, max_count=8)
        tables = (
            {daemon_id: 2.0, lineage_id: 1.5, filler_a: 1.0, filler_b: 0.5},
            {daemon_id: 0.5, lineage_id: 2.0, filler_a: 1.5, filler_b: 1.0},
        )
        lineage_shards = []
        for weights in tables:
            with self.subTest(weights=weights):
                self.write("tools/suite-weights.json", json.dumps(weights))
                with (patch.object(unit_shards, "git_paths", return_value=self.sources),
                      patch.object(unit_shards, "discover_markers", return_value=dict.fromkeys(self.ids, False))):
                    estimates, count, ruff_ids = unit_shards.read_plan(self.root)
                    settings = unit_shards.suite_weights.read_policy(self.root / unit_shards.VERSIONS_PATH)
                    assignments, _ = unit_shards.suite_weights.partition(
                        estimates, count, ruff_ids=ruff_ids,
                        target_seconds=unit_shards.suite_weights.shard_target(settings),
                    )
                    selected = unit_shards.select_shards(
                        self.root, {"engine/src/state-store/lineage-pack.ts"}, estimates, count, ruff_ids=ruff_ids,
                    )
                daemon_shard = f"{assignments[daemon_id] + 1}/{count}"
                lineage_shard = f"{assignments[lineage_id] + 1}/{count}"
                lineage_shards.append(lineage_shard)
                self.assertNotEqual(daemon_shard, lineage_shard)
                self.assertEqual(selected, sorted({daemon_shard, lineage_shard}, key=lambda s: int(s.split("/")[0])))
        self.assertNotEqual(lineage_shards[0], lineage_shards[1])

    def test_regex_parity_change_selects_lineage_ratchet_across_weight_tables(self):
        base_ids = {
            sel: (sel if "." in sel else f"{sel}.Synthetic.test_one")
            for sel in sorted(unit_shards.CLI_TESTS | unit_shards.PROJECTION_TESTS)
        }
        lineage_id = "test_slice3b2_lineage_ratchet.LineageRatchetTests.test_deps_fingerprint_matches_typescript_parity"
        filler_id = "test_alpha.Alpha.test_first"
        self.ids = [*base_ids.values(), lineage_id, filler_id]
        self.policy(target_seconds=8, min_count=3, max_count=8)
        base_weights = dict.fromkeys(base_ids.values(), 0.1)
        tables = (
            {**base_weights, lineage_id: 10.0, filler_id: 11.0},
            {**base_weights, lineage_id: 11.0, filler_id: 10.0},
        )
        self.assertIn("test_slice3b2_lineage_ratchet", unit_shards.ENGINE_INPUTS["src/parity/regex.ts"])
        lineage_shards = []
        for weights in tables:
            with self.subTest(weights=weights):
                self.write("tools/suite-weights.json", json.dumps(weights))
                with (patch.object(unit_shards, "git_paths", return_value=self.sources),
                      patch.object(unit_shards, "discover_markers", return_value=dict.fromkeys(self.ids, False))):
                    estimates, count, ruff_ids = unit_shards.read_plan(self.root)
                    settings = unit_shards.suite_weights.read_policy(self.root / unit_shards.VERSIONS_PATH)
                    assignments, _ = unit_shards.suite_weights.partition(
                        estimates, count, ruff_ids=ruff_ids,
                        target_seconds=unit_shards.suite_weights.shard_target(settings),
                    )
                    selected = unit_shards.select_shards(
                        self.root, {"engine/src/parity/regex.ts"}, estimates, count, ruff_ids=ruff_ids,
                    )
                lineage_shard = f"{assignments[lineage_id] + 1}/{count}"
                expected = sorted(
                    {f"{assignments[tid] + 1}/{count}" for tid in (*base_ids.values(), lineage_id)},
                    key=lambda s: int(s.split("/")[0]),
                )
                lineage_shards.append(lineage_shard)
                self.assertNotEqual(selected, unit_shards.matrix(count))
                self.assertEqual(selected, expected)
        self.assertNotEqual(lineage_shards[0], lineage_shards[1])

    def test_policy_and_data_markdown_run_all_shards(self):
        for path in (".agents/orchestration.md", "AGENTS.md"):
            with self.subTest(path=path):
                self.assertEqual(self.selected(path), self.all_shards)

    def test_shard_policy_changes_run_all_shards(self):
        self.assertEqual(self.selected("tools/versions.json"), self.all_shards)

    def test_audited_leaf_reaches_cli_and_transitive_literal_importers(self):
        script = unit_shards.SCRIPT_ROOT + "orch_slice_resolver.py"
        helper = "tools/leaf.py"
        self.write(script, "")
        self.write(helper, 'core._sibling_module("orch_slice_resolver")')
        self.write("tests/test_alpha.py", 'from importlib import import_module as load\n'
                   'load(".leaf", package="tools")\n')
        self.sources.add(script)
        with patch.dict(unit_shards.LEAF_SCRIPTS, {script: {"test_beta"}}):
            self.assertEqual(self.selected(script), ["1/3", "2/3"])
            (self.root / script).unlink()
            self.assertEqual(self.selected(script), ["1/3", "2/3"])

    def test_literal_module_loads_with_attribute_and_bare_calls(self):
        self.write("tests/test_alpha.py", 'importlib.import_module("tools.leaf")')
        self.write("tests/test_beta.py", 'import_module(name="tools.leaf")')
        self.assertEqual(self.selected("tools/leaf.py"), ["1/3", "2/3"])

    def test_core_and_unknown_scripts_keep_full_matrix(self):
        for name in ("orch.py", "orch_core.py", "orch_cli.py", "orch_policy.py", "orch_selection_history.py",
                     "orch_unknown.py"):
            self.assertEqual(self.selected(unit_shards.SCRIPT_ROOT + name, "tests/test_beta.py"), self.all_shards)

    def test_dynamically_loaded_script_covers_cli_tests_with_a_static_importer(self):
        script = "skills/example/scripts/orch_mod.py"
        self.write(script, "")
        self.write("skills/example/scripts/orch.py",
                   "from importlib.util import spec_from_file_location\n"
                   "spec_from_file_location('orch_mod', 'orch_mod.py')\n")
        self.write("tests/test_alpha.py", "import orch_mod\n")
        self.write("tests/test_beta.py", "import subprocess\nsubprocess.run(['python3', 'orch.py'])\n")
        self.sources.update({script, "skills/example/scripts/orch.py"})
        self.assertEqual(self.selected(script), self.all_shards)

    def test_dynamic_matrix_and_cpu_budget_in_validate_workflow(self):
        nightly = WORKFLOW.with_name("nightly-unit-suite.yml").read_text(encoding="utf-8")
        self.assertIn("shard: ${{ fromJSON(needs.unit_selection.outputs.shards) }}", nightly)
        self.assertIn("name: unit (${{ matrix.shard }})", nightly)
        self.assertNotIn('"1/10"', nightly)
        self.assertEqual(re.findall(r"--suite-seconds (\d+)", nightly), [str(unit_shards.CPU_BUDGET)])

        validate = WORKFLOW.read_text(encoding="utf-8")
        parallel_budget = unit_shards.CPU_BUDGET * 4 // 3
        self.assertEqual(parallel_budget, 360)
        self.assertIn(f"PARALLEL_CPU_BUDGET = {parallel_budget}", validate)
        self.assertIn("budget = max(1, len(shards)) * PARALLEL_CPU_BUDGET", validate)
        self.assertGreater(9 * parallel_budget, 2615)
        self.assertIn('AO_SUITE_SELECTORS="$AO_SELECTORS" python3 -I tools/repo.py perf --suite --full --suite-seconds "$AO_SUITE_BUDGET" --shard 1/1', validate)
        self.assertIn('AO_SUITE_CI_TIMINGS=1 python3 -I tools/repo.py perf --suite --full --suite-seconds "$AO_SUITE_BUDGET" --shard 1/1', validate)
        self.assertNotIn('"1/10"', validate)

    def test_with_selectors_reports_exact_selectors_or_null_for_full_suite(self):
        self.policy(target_seconds=1, min_count=3, max_count=3, unweighted_test_seconds=0)
        markers = dict.fromkeys(set(self.ids) | unit_shards.FRAGMENT_TESTS, False)
        out = io.StringIO()
        with (patch.object(unit_shards, "changed_unit_paths", return_value={"engine/src/pipe/entry.ts", "changes/a.md"}),
              patch.object(unit_shards, "discover_markers", return_value=markers),
              contextlib.redirect_stdout(out)):
            self.assertEqual(unit_shards.run_selection(self.root, "origin/main", with_ruff=True, with_selectors=True), 0)
        plan = json.loads(out.getvalue())
        self.assertEqual(plan["selectors"], sorted(unit_shards.FRAGMENT_TESTS))
        out = io.StringIO()
        with (patch.object(unit_shards, "discover_markers", return_value=markers),
              contextlib.redirect_stdout(out)):
            self.assertEqual(unit_shards.run_selection(self.root, None, with_ruff=True, with_selectors=True), 0)
        self.assertIsNone(json.loads(out.getvalue())["selectors"])

    def test_failed_git_diff_runs_all_shards(self):
        out, err = io.StringIO(), io.StringIO()
        with (patch.object(unit_shards, "changed_unit_paths", side_effect=subprocess.CalledProcessError(1, "git")),
              patch.object(unit_shards, "discover_markers", return_value=dict.fromkeys(self.ids, False)),
              contextlib.redirect_stdout(out), contextlib.redirect_stderr(err)):
            self.assertEqual(unit_shards.run_selection(self.root, "origin/main"), 0)
        self.assertEqual(json.loads(out.getvalue()), self.all_shards)
        self.assertIn("shard selection failed", err.getvalue())

    def test_run_uses_the_ci_budget_and_reports_failure(self):
        calls, output = self.run_paths({"engine/src/pipe/entry.ts", "changes/example.md"}, ci="true")
        self.assertEqual(output, b'["1/3"]\n')
        self.assertEqual(calls[0].args[0], self.shard_command("1/3"))
        self.assertEqual(len(calls), 1)

    def shard_command(self, shard):
        return [sys.executable, "-I", str(self.root / "tools/repo.py"), "perf", "--suite", "--full",
                "--suite-seconds", "270", "--shard", shard]

    def run_paths(self, paths, *, ci="", base="origin/main", missing=()):
        self.policy(target_seconds=1, min_count=3, max_count=3, unweighted_test_seconds=0)
        markers = dict.fromkeys((set(self.ids) | unit_shards.FRAGMENT_TESTS) - set(missing), False)
        output = io.StringIO()
        with (patch.dict(os.environ, {"CI": ci}),
              patch.object(unit_shards, "changed_unit_paths", return_value=paths),
              patch.object(unit_shards, "discover_markers", return_value=markers),
              patch.object(unit_shards.subprocess, "call", return_value=1) as run,
              contextlib.redirect_stdout(output)):
            self.assertEqual(unit_shards.run_selection(self.root, base, run=True), 1)
        return run.call_args_list, output.getvalue().encode()

    def test_local_ts_and_fragment_runs_only_validated_selectors(self):
        calls, output = self.run_paths({"engine/src/pipe/entry.ts", "changes/example.md"})
        self.assertEqual(output, b'["1/3"]\n')
        (call,) = calls
        argv = call.args[0]
        self.assertEqual(argv[argv.index("-m"):], ["-m", "unittest", *sorted(unit_shards.FRAGMENT_TESTS)])
        self.assertEqual(call.kwargs["env"]["PYTHONPATH"], str(self.root / "tests"))

    def test_local_code_changes_and_unresolved_selectors_keep_full_coverage(self):
        paths = {"engine/src/pipe/entry.ts", "changes/example.md"}
        for change in ("skills/agent-orchestration/scripts/orch_core.py", "tools/unit_shards.py"):
            with self.subTest(change=change):
                calls, output = self.run_paths(paths | {change, "tests/test_unit_shards.py"})
                self.assertEqual(json.loads(output), self.all_shards)
                self.assertEqual([call.args[0] for call in calls], list(map(self.shard_command, self.all_shards)))
        for options in ({"base": None}, {"missing": [min(unit_shards.FRAGMENT_TESTS)]}):
            with self.subTest(options=options):
                calls, _ = self.run_paths(paths, **options)
                self.assertEqual([call.args[0] for call in calls], list(map(self.shard_command, self.all_shards)))
