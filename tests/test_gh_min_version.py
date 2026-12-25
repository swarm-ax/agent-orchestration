import importlib.util
from pathlib import Path
import subprocess
import os
import sys
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("orch_check", Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts/orch_check.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


class GhVersionTests(unittest.TestCase):
    @patch.object(check.shutil, "which", return_value="/usr/bin/gh")
    @patch.object(check.subprocess, "run")
    def test_versions(self, run, which):
        for version, warns in [("2.46.0", True), ("2.47.99", True), ("2.48.0", False), ("2.108.0+dfsg", False)]:
            with self.subTest(version=version):
                run.return_value.stdout = f"gh version {version} (date)"
                result = check.check_gh_version()
                expected = [f"warning: gh {version} is older than required 2.48 (needed for gh api --paginate --slurp); upgrade GitHub CLI (gh) to >= 2.48"] if warns else []
                self.assertEqual(result, expected)
        run.assert_called_with(["/usr/bin/gh", "--version"], timeout=2, stdin=subprocess.DEVNULL, capture_output=True, text=True)

    @patch.object(check.shutil, "which", return_value=None)
    def test_missing(self, which):
        self.assertEqual(check.check_gh_version(), [])

    @patch.object(check.shutil, "which", return_value="gh")
    @patch.object(check.subprocess, "run")
    def test_fail_open(self, run, which):
        run.return_value.stdout = "unknown"
        self.assertEqual(check.check_gh_version(), [])
        for error in (OSError(), subprocess.TimeoutExpired("gh", 2)):
            run.side_effect = error
            self.assertEqual(check.check_gh_version(), [])

    def test_check_warns_without_failing(self):
        with tempfile.TemporaryDirectory() as directory:
            gh = Path(directory) / "gh"
            gh.write_text("#!/bin/sh\nprintf 'gh version 2.46.0\\n'\n")
            gh.chmod(0o755)
            script = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts/orch.py"
            for extra in ([], ["--full"]):
                result = subprocess.run([sys.executable, str(script), "check", *extra],
                                        env={**os.environ, "PATH": directory, "_AO_HANDED_OFF": "1"}, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("upgrade GitHub CLI (gh) to >= 2.48", result.stdout)
