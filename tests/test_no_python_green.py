"""Unit tests for the grow-only per-case no-Python green-list manifest and runner."""

import io
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tools import no_python_green as green
from tools import no_python_green_shim as green_shim
from tests._isolation import PROCESS_HANG_TIMEOUT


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
                any(
                    "duplicate" in err
                    for err in green.validate_manifest(
                        ["tests/test_a.py::T.test_1", "tests/test_a.py::T.test_1"], root
                    )
                )
            )
            self.assertTrue(
                any(
                    "sorted" in err
                    for err in green.validate_manifest(
                        ["tests/test_b.py::T.test_1", "tests/test_a.py::T.test_1"], root
                    )
                )
            )
            self.assertTrue(
                any("missing" in err for err in green.validate_manifest(["tests/test_missing.py::T.test_1"], root))
            )
            self.assertTrue(
                any("invalid" in err for err in green.validate_manifest(["tests/test_a.py"], root))
            )
            self.assertTrue(
                any("invalid" in err for err in green.validate_manifest(["tools/not_a_test.py::T.test_1"], root))
            )

    def test_check_grow_only_enforces_ratchet(self):
        base = ["tests/test_a.py::T.test_1", "tests/test_b.py::T.test_2"]
        self.assertEqual(green.check_grow_only(base, base), [])
        self.assertEqual(green.check_grow_only(base, [*base, "tests/test_c.py::T.test_3"]), [])
        errors = green.check_grow_only(base, ["tests/test_a.py::T.test_1"])
        self.assertEqual(len(errors), 1)
        self.assertIn("tests/test_b.py::T.test_2", errors[0])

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

            manifest.write_text("tests/test_a.py::T.test_1\ntests/test_b.py::T.test_2\n", encoding="utf-8")
            self.assertEqual(green.run_check(manifest, base_ref="HEAD", repo_root=repo), 0)
            err = io.StringIO()
            with redirect_stderr(err):
                rc = green.run_check(manifest, base_ref="no-such-ref", repo_root=repo)
            self.assertEqual(rc, 1)
            self.assertIn("git ref not found: no-such-ref", err.getvalue())

            git("add", "tests/no_python_green.txt")
            git("commit", "-m", "base with manifest")
            self.assertEqual(green.run_check(manifest, base_ref="HEAD", repo_root=repo), 0)

            manifest.write_text("tests/test_a.py::T.test_1\n", encoding="utf-8")
            self.assertEqual(green.run_check(manifest, base_ref="HEAD", repo_root=repo), 1)

    def test_missing_bun_reports_clear_error(self):
        with tempfile.TemporaryDirectory() as td, patch("tools.no_python_green_shim.shutil.which", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "bun.*required"):
                green._build_engine_shim(Path(td), REPO_ROOT)

    def test_block_orch_imports_finder(self):
        blocker = green_shim._BlockOrchImports()
        with self.assertRaisesRegex(ImportError, "orch"):
            blocker.find_spec("orch")
        with self.assertRaisesRegex(ImportError, "orch_gate"):
            blocker.find_spec("orch_gate")
        with self.assertRaisesRegex(ImportError, "orch_foo.bar"):
            blocker.find_spec("orch_foo.bar")
        self.assertIsNone(blocker.find_spec("json"))
        self.assertIsNone(blocker.find_spec("orchestration_unrelated"))
        self.assertEqual(blocker.blocked, ["orch", "orch_gate", "orch_foo.bar"])

    def _run_synthetic_suite(
        self,
        test_source: str,
        engine_exec: list[str],
        *,
        manifest_entries: list[str] | None = None,
        discover: bool = False,
        write_manifest: bool = False,
        control_broken: bool = False,
    ) -> tuple[int, str, str, str]:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            tests_dir = repo / "tests"
            tests_dir.mkdir()
            (tests_dir / "__init__.py").write_text("", encoding="utf-8")
            (tests_dir / "test_synthetic.py").write_text(test_source, encoding="utf-8")
            manifest = tests_dir / "no_python_green.txt"
            if manifest_entries is not None:
                manifest.write_text("\n".join(manifest_entries) + "\n", encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                rc = green.run_green_suite(
                    manifest,
                    jobs=1,
                    timeout=PROCESS_HANG_TIMEOUT,
                    repo_root=repo,
                    engine_exec=engine_exec,
                    discover_files=["tests/test_synthetic.py"] if discover else None,
                    write_manifest=write_manifest,
                    control_broken=control_broken,
                )
            manifest_text = manifest.read_text(encoding="utf-8") if manifest.is_file() else ""
            return rc, out.getvalue(), err.getvalue(), manifest_text

    def test_per_case_call_tracking_separates_green_and_not_exercised(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_calls_orch(self):\n"
            "        self.assertEqual(subprocess.run([os.environ['ORCH_BIN'], 'check']).returncode, 0)\n"
            "    def test_no_call(self):\n"
            "        self.assertTrue(True)\n"
        )
        rc, out, err, manifest_text = self._run_synthetic_suite(
            src,
            ["/bin/sh", "-c", "exit 0"],
            discover=True,
            write_manifest=True,
        )
        self.assertEqual(rc, 0, f"stdout={out}\nstderr={err}")
        self.assertIn("1 green, 1 not-exercised, 0 skipped, 0 red", out)
        self.assertIn("tests/test_synthetic.py::T.test_calls_orch", manifest_text)
        self.assertNotIn("tests/test_synthetic.py::T.test_no_call", manifest_text)

    def test_zero_orch_bin_calls_in_manifest_fails(self):
        src = (
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_ok(self):\n"
            "        self.assertTrue(True)\n"
        )
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            ["/bin/sh", "-c", "exit 0"],
            manifest_entries=["tests/test_synthetic.py::T.test_ok"],
        )
        self.assertEqual(rc, 1)
        self.assertIn("0 green, 1 not-exercised", out)
        self.assertIn("NOT_EXERCISED tests/test_synthetic.py::T.test_ok", err)

    def test_import_orch_is_blocked(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_imports_orch(self):\n"
            "        subprocess.run([os.environ['ORCH_BIN'], 'check'], check=True)\n"
            "        import orch\n"
            "        self.assertIsNotNone(orch)\n"
        )
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            ["/bin/sh", "-c", "exit 0"],
            manifest_entries=["tests/test_synthetic.py::T.test_imports_orch"],
        )
        self.assertEqual(rc, 1)
        self.assertIn("1 red", out)
        self.assertIn("status=blocked-import", err)
        self.assertIn("blocked import of Python skill module(s): orch", err)

    def test_broken_exit_99_engine_fails(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_calls_orch(self):\n"
            "        rc = subprocess.run([os.environ['ORCH_BIN'], 'check']).returncode\n"
            "        self.assertEqual(rc, 0)\n"
        )
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            ["/bin/sh", "-c", "exit 99"],
            manifest_entries=["tests/test_synthetic.py::T.test_calls_orch"],
        )
        self.assertEqual(rc, 1)
        self.assertIn("1 red", out)
        self.assertIn("FAIL tests/test_synthetic.py::T.test_calls_orch", err)

    def test_skipped_only_case_in_manifest_fails(self):
        src = (
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    @unittest.skip('missing prereq')\n"
            "    def test_skip(self):\n"
            "        self.fail('should not run')\n"
        )
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            ["/bin/sh", "-c", "exit 0"],
            manifest_entries=["tests/test_synthetic.py::T.test_skip"],
        )
        self.assertEqual(rc, 1)
        self.assertIn("1 skipped", out)
        self.assertIn("SKIPPED tests/test_synthetic.py::T.test_skip", err)

    def test_forced_python_fallback_fails(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_calls_orch(self):\n"
            "        subprocess.run([os.environ['ORCH_BIN'], 'check'], check=False)\n"
            "        self.assertTrue(True)\n"
        )
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            ["/bin/sh", "-c", "python3 -c 'pass'"],
            manifest_entries=["tests/test_synthetic.py::T.test_calls_orch"],
        )
        self.assertEqual(rc, 1)
        self.assertIn("fallbacks=1", out)
        self.assertIn("attempted python fallback", err)

    def test_caught_orch_import_error_still_fails(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_catches_import_error(self):\n"
            "        subprocess.run([os.environ['ORCH_BIN'], 'check'], check=True)\n"
            "        try:\n"
            "            import orch\n"
            "        except ImportError:\n"
            "            pass\n"
            "        self.assertTrue(True)\n"
        )
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            ["/bin/sh", "-c", "exit 0"],
            manifest_entries=["tests/test_synthetic.py::T.test_catches_import_error"],
        )
        self.assertEqual(rc, 1)
        self.assertIn("1 red", out)
        self.assertIn("status=blocked-import", err)
        self.assertIn("blocked import of Python skill module(s): orch", err)

    def test_engine_defer_exit_1_is_classified_red(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_accepts_defer_exit_1(self):\n"
            "        rc = subprocess.run([os.environ['ORCH_BIN'], 'check']).returncode\n"
            "        self.assertEqual(rc, 1)\n"
        )
        defer_engine = [
            "/bin/sh",
            "-c",
            f'printf \'{{"kind":"defer","command":"check","reason":"unported"}}\\n\' >> "${green_shim._DEFER_LOG_ENV}"; '
            "printf 'error: unported\\n' >&2; exit 1",
        ]
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            defer_engine,
            manifest_entries=["tests/test_synthetic.py::T.test_accepts_defer_exit_1"],
        )
        self.assertEqual(rc, 1)
        self.assertIn("0 green", out)
        self.assertIn("1 red", out)
        self.assertIn("defers=1", out)
        self.assertIn("status=deferred", err)

    def test_control_broken_flags_case_accepting_exit_99(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_accepts_empty_exit_99(self):\n"
            "        proc = subprocess.run([os.environ['ORCH_BIN'], 'check'], capture_output=True, text=True)\n"
            "        self.assertNotEqual(proc.returncode, 0)\n"
            "        self.assertEqual(proc.stdout, '')\n"
            "    def test_requires_exit_0(self):\n"
            "        rc = subprocess.run([os.environ['ORCH_BIN'], 'check']).returncode\n"
            "        self.assertEqual(rc, 0)\n"
        )
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            ["/bin/sh", "-c", "exit 99"],
            manifest_entries=[
                "tests/test_synthetic.py::T.test_accepts_empty_exit_99",
                "tests/test_synthetic.py::T.test_requires_exit_0",
            ],
            control_broken=True,
        )
        self.assertEqual(rc, 1)
        self.assertIn("1 false-pass, 1 failed-as-expected", out)
        self.assertIn("FALSE_PASS tests/test_synthetic.py::T.test_accepts_empty_exit_99", err)

    def test_happy_path_passes_only_with_orch_calls_and_no_fallback(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_calls_orch(self):\n"
            "        rc = subprocess.run([os.environ['ORCH_BIN'], 'check']).returncode\n"
            "        self.assertEqual(rc, 0)\n"
        )
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            ["/bin/sh", "-c", "exit 0"],
            manifest_entries=["tests/test_synthetic.py::T.test_calls_orch"],
        )
        self.assertEqual(rc, 0, f"stdout={out}\nstderr={err}")
        self.assertIn("GREEN", out)
        self.assertIn("1 green, 0 not-exercised, 0 skipped, 0 red", out)

    def test_default_defer_log_fails_when_ao_env_cleared(self):
        src = (
            "import os, subprocess, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_clears_ao_env_before_calling_orch(self):\n"
            "        env = {k: v for k, v in os.environ.items() if not k.startswith('AO_')}\n"
            "        rc = subprocess.run([os.environ['ORCH_BIN'], 'check'], env=env).returncode\n"
            "        self.assertEqual(rc, 0)\n"
        )
        defer_engine = [
            "/bin/sh",
            "-c",
            f'printf \'{{"kind":"defer","command":"check","reason":"unported"}}\\n\' >> "${green_shim._DEFER_LOG_ENV}"; '
            "exit 0",
        ]
        rc, out, err, _ = self._run_synthetic_suite(
            src,
            defer_engine,
            manifest_entries=["tests/test_synthetic.py::T.test_clears_ao_env_before_calling_orch"],
        )
        self.assertEqual(rc, 1, f"stdout={out}\nstderr={err}")
        self.assertIn("default defer log", err)


if __name__ == "__main__":
    unittest.main()
