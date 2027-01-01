"""Engine pull requests run the merge queue's native compiler coverage before they reach the queue."""

import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest
from tests._isolation import PROCESS_HANG_TIMEOUT

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(shutil.which("bash") and shutil.which("git"), "requires bash and git from the workflow runner")
class NativeCoverageOnPullRequests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        workflow = (ROOT / ".github/workflows/typescript.yml").read_text()
        jobs = dict(re.findall(r"(?ms)^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", workflow.split("jobs:\n")[1]))
        cls.job = jobs["ts-bridge"]
        cls.step = cls.job.split("- name: Check native compiler coverage\n", 1)[1].split("\n      - ", 1)[0]
        cls.script = textwrap.dedent(cls.step.split("        run: |\n", 1)[1])

    def run_step(self, change, base=True, status=0):
        with tempfile.TemporaryDirectory() as scratch:
            repo, bin_dir, log = Path(scratch, "repo"), Path(scratch, "bin"), Path(scratch, "pnpm.log")
            env = {"PATH": f"{bin_dir}:{os.environ['PATH']}", "HOME": scratch, "GIT_CONFIG_NOSYSTEM": "1",
                   "GIT_CONFIG_GLOBAL": os.devnull, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
                   "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid"}

            def git(*args):
                return subprocess.run(["git", "-C", repo, *args], env=env, check=True, capture_output=True,
                                      text=True, timeout=PROCESS_HANG_TIMEOUT).stdout.strip()

            bin_dir.mkdir()
            (bin_dir / "pnpm").write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> "{log}"\nexit {status}\n')
            (bin_dir / "pnpm").chmod(0o755)
            (repo / "engine").mkdir(parents=True)
            for name in ("package.json", "tsconfig.json"):
                (repo / "engine" / name).write_text("{}\n")
            git("init", "-q")
            git("add", "-A")
            git("commit", "-q", "-m", "base")
            candidate_base = git("rev-parse", "HEAD") if base else "0" * 40
            action, path, *target = change
            if action == "write":
                (repo / path).parent.mkdir(parents=True, exist_ok=True)
                (repo / path).write_text("change\n")
            elif action == "delete":
                git("rm", "-q", path)
            else:
                (repo / target[0]).parent.mkdir(parents=True, exist_ok=True)
                git("mv", path, target[0])
            git("add", "-A")
            git("commit", "-q", "-m", "change")
            checked = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", self.script], cwd=repo / "engine",
                                     env=env | {"CANDIDATE_BASE": candidate_base}, capture_output=True, text=True,
                                     timeout=PROCESS_HANG_TIMEOUT)
            return checked, (log.read_text().splitlines() if log.exists() else [])

    def test_step_runs_on_pull_requests_in_an_existing_job(self):
        self.assertIn("if: github.event_name == 'pull_request'\n", self.step)
        self.assertIn("CANDIDATE_BASE: ${{ steps.diff-base.outputs.sha }}\n", self.step)
        self.assertIn("if: ${{ needs.ts-selection.outputs.run_suite != 'false' && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}", self.job)
        self.assertNotIn("continue-on-error", self.step)
        self.assertIn("pnpm exec node tooling/native-build.ts --coverage-only\n", self.script)

    def test_only_engine_changes_run_the_coverage(self):
        coverage = ["exec node tooling/native-build.ts --coverage-only"]
        for change, base, expected in (
            (("write", "engine/src/config.ts"), True, coverage),
            (("write", "engine/tooling/native-build.ts"), True, coverage),
            # A compiler bump or a compiler setting changes no source file.
            (("write", "engine/pnpm-lock.yaml"), True, coverage),
            (("write", "engine/package.json"), True, coverage),
            (("write", "engine/tsconfig.json"), True, coverage),
            (("delete", "engine/package.json"), True, coverage),
            (("move", "engine/package.json", "docs/package.json"), True, coverage),
            (("write", ".github/workflows/typescript.yml"), True, coverage),
            (("write", "skills/agent-orchestration/scripts/orch.py"), True, []),
            (("write", "README.md"), True, []),
            (("write", "README.md"), False, coverage),
        ):
            with self.subTest(change=change, base=base):
                checked, calls = self.run_step(change, base)
                self.assertEqual(checked.returncode, 0, checked.stderr)
                self.assertEqual(calls, expected)
                if not expected:
                    self.assertIn("No engine paths changed.", checked.stdout)

    def test_a_coverage_failure_fails_the_step(self):
        checked, calls = self.run_step(("write", "engine/src/config.ts"), status=1)
        self.assertEqual(checked.returncode, 1)
        self.assertEqual(calls, ["exec node tooling/native-build.ts --coverage-only"])
