"""Unit tests for the grow-only no-Python green-list manifest and validator."""

import io
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tools import no_python_green as green


REPO_ROOT = Path(__file__).resolve().parent.parent


class NoPythonGreenManifestTests(unittest.TestCase):
    def test_repo_manifest_is_valid_sorted_unique_and_non_empty(self):
        entries = green.parse_manifest(green.DEFAULT_MANIFEST.read_text(encoding="utf-8"))
        self.assertGreater(len(entries), 0)
        self.assertEqual(green.validate_manifest(entries, repo_root=REPO_ROOT), [])

    def test_validate_manifest_rejects_bad_inputs(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "tests").mkdir()
            (root / "tests" / "test_a.py").write_text("", encoding="utf-8")
            (root / "tests" / "test_b.py").write_text("", encoding="utf-8")

            self.assertIn("manifest must not be empty", green.validate_manifest([], repo_root=root))
            self.assertTrue(
                any("duplicate" in err for err in green.validate_manifest(["tests/test_a.py", "tests/test_a.py"], root))
            )
            self.assertTrue(
                any("sorted" in err for err in green.validate_manifest(["tests/test_b.py", "tests/test_a.py"], root))
            )
            self.assertTrue(
                any("missing" in err for err in green.validate_manifest(["tests/test_missing.py"], root))
            )
            self.assertTrue(
                any("invalid" in err for err in green.validate_manifest(["tools/not_a_test.py"], root))
            )

    def test_check_grow_only_enforces_ratchet(self):
        base = ["tests/test_a.py", "tests/test_b.py"]
        self.assertEqual(green.check_grow_only(base, base), [])
        self.assertEqual(green.check_grow_only(base, [*base, "tests/test_c.py"]), [])
        errors = green.check_grow_only(base, ["tests/test_a.py"])
        self.assertEqual(len(errors), 1)
        self.assertIn("tests/test_b.py", errors[0])

    def test_check_cli_with_git_base_and_missing_ref(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            (repo / "tests").mkdir()
            (repo / "tests" / "test_a.py").write_text("", encoding="utf-8")
            (repo / "tests" / "test_b.py").write_text("", encoding="utf-8")
            manifest = repo / "tests" / "no_python_green.txt"

            def git(*args):
                subprocess.run(["git", *args], cwd=repo, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

            git("init")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            git("add", ".")
            git("commit", "-m", "initial without manifest")

            manifest.write_text("tests/test_a.py\ntests/test_b.py\n", encoding="utf-8")
            self.assertEqual(green.run_check(manifest, base_ref="HEAD", repo_root=repo), 0)
            err = io.StringIO()
            with redirect_stderr(err):
                rc = green.run_check(manifest, base_ref="no-such-ref", repo_root=repo)
            self.assertEqual(rc, 1)
            self.assertIn("git ref not found: no-such-ref", err.getvalue())

            git("add", "tests/no_python_green.txt")
            git("commit", "-m", "base with manifest")
            self.assertEqual(green.run_check(manifest, base_ref="HEAD", repo_root=repo), 0)

            manifest.write_text("tests/test_a.py\n", encoding="utf-8")
            self.assertEqual(green.run_check(manifest, base_ref="HEAD", repo_root=repo), 1)

    def test_parse_unittest_counts(self):
        self.assertEqual(green.parse_unittest_counts("Ran 5 tests in 0.01s\n\nOK\n"), (5, 0))
        self.assertEqual(green.parse_unittest_counts("Ran 8 tests in 0.01s\n\nOK (skipped=8)\n"), (0, 8))
        self.assertEqual(green.parse_unittest_counts("Ran 8 tests in 0.01s\n\nOK (skipped=3)\n"), (5, 3))
        self.assertEqual(green.parse_unittest_counts("Ran 0 tests in 0.00s\n\nOK\n"), (0, 0))
        self.assertEqual(green.parse_unittest_counts("Ran 4 tests in 0.01s\n\nFAILED (failures=1, skipped=2)\n"), (2, 2))

    def test_missing_bun_reports_clear_error(self):
        with tempfile.TemporaryDirectory() as td, patch("tools.no_python_green.shutil.which", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "bun.*required"):
                green._build_engine_shim(Path(td), REPO_ROOT)

    def _run_synthetic_suite(self, test_source: str, engine_exec: list[str]) -> tuple[int, str, str]:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            tests_dir = repo / "tests"
            tests_dir.mkdir()
            (tests_dir / "__init__.py").write_text("", encoding="utf-8")
            (tests_dir / "test_synthetic.py").write_text(test_source, encoding="utf-8")
            manifest = tests_dir / "no_python_green.txt"
            manifest.write_text("tests/test_synthetic.py\n", encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                rc = green.run_suite(manifest, jobs=1, timeout=30, repo_root=repo, engine_exec=engine_exec)
            return rc, out.getvalue(), err.getvalue()

    def test_zero_orch_bin_calls_fails(self):
        src = (
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_ok(self):\n"
            "        self.assertTrue(True)\n"
        )
        rc, out, err = self._run_synthetic_suite(src, ["/bin/sh", "-c", "exit 0"])
        self.assertEqual(rc, 1)
        self.assertIn("orch_calls=0", out)
        self.assertIn("0 ORCH_BIN invocations", err)

    def test_broken_exit_99_engine_fails(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_calls_orch(self):\n"
            "        rc = subprocess.run([os.environ['ORCH_BIN'], 'check']).returncode\n"
            "        self.assertEqual(rc, 0)\n"
        )
        rc, out, err = self._run_synthetic_suite(src, ["/bin/sh", "-c", "exit 99"])
        self.assertEqual(rc, 1)
        self.assertIn("orch_calls=1", out)
        self.assertIn("FAIL tests/test_synthetic.py", err)

    def test_skipped_only_file_fails(self):
        src = (
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    @unittest.skip('missing prereq')\n"
            "    def test_skip(self):\n"
            "        self.fail('should not run')\n"
        )
        rc, out, err = self._run_synthetic_suite(src, ["/bin/sh", "-c", "exit 0"])
        self.assertEqual(rc, 1)
        self.assertIn("tests=0(skip=1)", out)
        self.assertIn("no non-skipped tests ran", err)

    def test_forced_python_fallback_fails(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_calls_orch(self):\n"
            "        subprocess.run([os.environ['ORCH_BIN'], 'check'], check=False)\n"
            "        self.assertTrue(True)\n"
        )
        rc, out, err = self._run_synthetic_suite(src, ["/bin/sh", "-c", "python3 -c 'pass'"])
        self.assertEqual(rc, 1)
        self.assertIn("orch_calls=1", out)
        self.assertIn("fallbacks=1", out)
        self.assertIn("attempted python fallback", err)

    def test_happy_path_passes_only_with_orch_calls_and_no_fallback(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_calls_orch(self):\n"
            "        rc = subprocess.run([os.environ['ORCH_BIN'], 'check']).returncode\n"
            "        self.assertEqual(rc, 0)\n"
        )
        rc, out, err = self._run_synthetic_suite(src, ["/bin/sh", "-c", "exit 0"])
        self.assertEqual(rc, 0, f"stdout={out}\nstderr={err}")
        self.assertIn("GREEN", out)
        self.assertIn("tests=1(skip=0)", out)
        self.assertIn("orch_calls=1", out)
        self.assertIn("fallbacks=0", out)


if __name__ == "__main__":
    unittest.main()
