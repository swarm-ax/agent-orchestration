"""Pull requests run the native suite only when they change the native build or host parity inputs."""

import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(shutil.which("bash") and shutil.which("git"), "requires bash and git from the workflow runner")
class NativePullRequestSelection(unittest.TestCase):
    """Pull requests run the native suite only when they change the native build itself."""

    @classmethod
    def setUpClass(cls):
        workflow = (ROOT / ".github/workflows/native-engine.yml").read_text()
        step = workflow.split("id: changes\n", 1)[1].split("\n\n", 1)[0]
        cls.script = textwrap.dedent(step.split("        run: |\n", 1)[1])
        listed = re.search(r"(?s)\bnative_build=\(\n(.*?)\n *\)\n", cls.script)
        cls.native_build = shlex.split(listed[1]) if listed else []

    def select(self, event, path, base=True, prior_host="", details=False):
        with tempfile.TemporaryDirectory() as scratch:
            repo, output = Path(scratch, "repo"), Path(scratch, "output")
            env = {"PATH": os.environ["PATH"], "HOME": scratch, "GIT_CONFIG_NOSYSTEM": "1",
                   "GIT_CONFIG_GLOBAL": os.devnull, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
                   "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid"}

            def git(*args):
                return subprocess.run(["git", "-C", repo, *args], env=env, check=True, capture_output=True,
                                      text=True, timeout=10).stdout.strip()

            repo.mkdir()
            git("init", "-q")
            git("commit", "-q", "--allow-empty", "-m", "base")
            candidate_base = git("rev-parse", "HEAD")
            (repo / path).parent.mkdir(parents=True, exist_ok=True)
            (repo / path).write_text("change\n")
            git("add", "-A")
            git("commit", "-q", "-m", "change")
            env |= {"GITHUB_EVENT_NAME": event, "GITHUB_OUTPUT": str(output), "PRIOR": "",
                    "CANDIDATE_BASE": candidate_base if base else "", "PRIOR_HOST": prior_host}
            checked = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", self.script], cwd=repo, env=env,
                                     capture_output=True, text=True, timeout=10)
            self.assertEqual(checked.returncode, 0, checked.stderr)
            if details:
                return dict(line.split("=", 1) for line in output.read_text().splitlines())
            return re.findall(r"(?m)^run_suite=(.*)$", output.read_text())

    def test_pull_request_runs_suite_only_for_native_build_changes(self):
        for event, path, base, expected in (
            ("pull_request", "engine/src/config.ts", True, "false"),
            ("pull_request", "engine/tooling/run-tests.ts", True, "false"),
            ("pull_request", "skills/agent-orchestration/SKILL.md", True, "false"),
            ("pull_request", "README.md", True, "false"),
            ("pull_request", "engine/pnpm-lock.yaml", True, "true"),
            ("pull_request", "engine/tooling/cross/package.json", True, "true"),
            ("pull_request", "engine/src/config.ts", False, "true"),
            ("merge_group", "engine/src/config.ts", True, "true"),
            ("merge_group", "skills/agent-orchestration/SKILL.md", True, "true"),
            ("merge_group", "README.md", True, "false"),
            ("push", "engine/src/config.ts", True, "true"),
        ):
            with self.subTest(event=event, path=path, base=base):
                self.assertEqual(self.select(event, path, base), [expected])

    def test_host_only_inputs_and_reuse_do_not_add_cross_builds_to_prs(self):
        paths = ("engine/src/slice-router/host-shape/must-answer.json",
                 "engine/src/slice-router/host-shape/native-gaps.json",
                 "engine/src/native.ts", "engine/src/slice-router/router.ts") + tuple("engine/" + path for path in (
                 "src/slice-router/wire-native.ts", "src/slice-router/slice-a.ts",
                 "src/slice-router/slice-b-native.ts", "src/slice-router/slice-c.ts",
                 "src/slice-router/slice-c-native.ts", "tooling/parity/must-native.ts",
                 "src/slice-router/host-shape/tree.ts", "src/slice-router/resolve.ts",
                 "tooling/parity/write-guard.ts", "src/parity/regex.ts",
                 "src/slice-router/wrote.ts", "src/skill-dir.ts", "tooling/parity/must-native-static.test.ts",
                 "src/slice-router/host-shape/home/example", "src/slice-router/host-shape/work/example"))
        for path in paths:
            with self.subTest(path=path):
                self.assertEqual(self.select("pull_request", path, details=True),
                                 {"run_suite": "false", "run_host": "true", "run_cross": "false"})
                self.assertEqual(self.select("merge_group", path, prior_host="true", details=True),
                                 {"run_suite": "true", "run_host": "false", "run_cross": "true"})
        self.assertEqual(self.select("pull_request", "skills/agent-orchestration/SKILL.md", details=True),
                         {"run_suite": "false", "run_host": "true", "run_cross": "false"})
        self.assertEqual(self.select("pull_request", "engine/src/config.ts", details=True),
                         {"run_suite": "false", "run_host": "false", "run_cross": "false"})

    def test_pull_request_run_host_path_set(self):
        host_block = self.script.split('HEAD -- "${native_build[@]}"; then\n', 1)[1].split("exit 0", 1)[0]
        for expected in ("SKILL.md", "catalog.yaml", "assets/"):
            self.assertIn(f"skills/agent-orchestration/{expected}", host_block)
        self.assertNotRegex(host_block, r"(?<!\S)skills/agent-orchestration/(?:;|\s|$)")
        cases = (
            ("skills/agent-orchestration/engine-changes/0123456789abcdef", "false"),
            ("skills/agent-orchestration/references/review.md", "false"),
            ("docs/design.md", "false"),
            ("skills/agent-orchestration/scripts/orch_core.py", "false"),
            ("engine/src/config.ts", "false"),
            ("skills/agent-orchestration/SKILL.md", "true"),
            ("skills/agent-orchestration/catalog.yaml", "true"),
            ("skills/agent-orchestration/assets/assets.example.yaml", "true"),
            ("engine/src/native.ts", "true"),
        )
        for path, expected_host in cases:
            with self.subTest(path=path):
                self.assertEqual(self.select("pull_request", path, details=True),
                                 {"run_suite": "false", "run_host": expected_host, "run_cross": "false"})
        for event in ("merge_group", "push"):
            for path in ("skills/agent-orchestration/SKILL.md", "skills/agent-orchestration/scripts/orch_core.py"):
                with self.subTest(event=event, path=path):
                    self.assertEqual(self.select(event, path, details=True),
                                     {"run_suite": "true", "run_host": "true", "run_cross": "true"})

    def test_every_native_build_entry_names_tracked_files_that_run_the_pull_request_suite(self):
        self.assertIn(".github/workflows/native-engine.yml", self.native_build)
        for spec in self.native_build:
            with self.subTest(spec=spec):
                tracked = subprocess.run(["git", "-C", ROOT, "ls-files", "--", spec], check=True,
                                         capture_output=True, text=True, timeout=10).stdout.split()
                self.assertTrue(tracked, spec)
                self.assertEqual(self.select("pull_request", tracked[0]), ["true"])
                self.assertEqual(self.select("pull_request", tracked[-1]), ["true"])

    def test_run_host_stays_in_sync_with_run_tests_and_native_tests(self):
        run_tests = (ROOT / "engine/tooling/run-tests.ts").read_text()
        match = re.search(r"(?s)export const NATIVE_TESTS = new Set\(\[(.*?)\]\);", run_tests)
        self.assertIsNotNone(match, "NATIVE_TESTS not found in run-tests.ts")
        native_tests = [
            f"engine/{item}" for item in re.findall(r'"([^"]+\.test\.ts)"', match[1])
        ]
        self.assertTrue(native_tests, "NATIVE_TESTS list must not be empty")
        runner_paths = [
            "engine/" + rel
            for rel in (
                "tooling/run-tests.ts",
                "tooling/run-test-files.ts",
                "tooling/test-timing/cpu-hook.ts",
                "tooling/test-timing/cpu-advisory.ts",
            )
        ]
        host_block = self.script.split('HEAD -- "${native_build[@]}"; then\n', 1)[1].split("exit 0", 1)[0]
        for path in [*runner_paths, *native_tests]:
            with self.subTest(path=path):
                self.assertNotIn(path, self.native_build)
                self.assertIn(path, host_block)
                self.assertEqual(
                    self.select("pull_request", path, details=True),
                    {"run_suite": "false", "run_host": "true", "run_cross": "false"},
                )

    def test_native_host_wires_pr_only_cpu_advisory_base_env(self):
        from tests.test_ci_diff_base import job, step_env
        from tests.test_workflow_call import context, expression

        _, selection_outputs = job("native-engine", "native-selection")
        self.assertIn("diff_base", selection_outputs, "native-selection must export diff_base")
        host_steps, _ = job("native-engine", "native-linux-host")
        build_step = host_steps["Build and smoke native executable"]
        self.assertIn("node tooling/run-tests.ts --group native", build_step)
        run_block = build_step.split("        run: |\n", 1)[1]
        self.assertNotIn("${{", run_block, "run: block must not interpolate Actions expressions")

        env = step_env(build_step)
        self.assertEqual(env.get("AO_PROCESS_EVENT"), "github.event_name")
        self.assertEqual(env.get("AO_PROCESS_BASE"), "needs.native-selection.outputs.diff_base")

        pr_base = "1" * 40
        for event, batch, expected_base in (
            ("pull_request", False, pr_base),
            ("push", False, ""),
            ("merge_group", False, ""),
            ("workflow_dispatch", True, ""),
            ("schedule", True, ""),
        ):
            with self.subTest(event=event, batch=batch):
                ctx = context(
                    "native-engine",
                    event,
                    batch=batch,
                    **{"steps.diff-base.outputs.sha": pr_base},
                )
                resolved_output = expression(selection_outputs["diff_base"], ctx)
                resolved_base = expression(
                    env["AO_PROCESS_BASE"],
                    ctx | {"needs.native-selection.outputs.diff_base": resolved_output},
                )
                resolved_event = expression(env["AO_PROCESS_EVENT"], ctx)
                self.assertEqual(resolved_base, expected_base)
                self.assertEqual(resolved_event, event)
