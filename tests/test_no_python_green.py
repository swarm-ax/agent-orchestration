"""Unit tests for the grow-only no-Python green-list manifest and validator."""

from pathlib import Path
import subprocess
import tempfile
import unittest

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

    def test_check_cli_with_git_base(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            (repo / "tests").mkdir()
            (repo / "tests" / "test_a.py").write_text("", encoding="utf-8")
            (repo / "tests" / "test_b.py").write_text("", encoding="utf-8")
            manifest = repo / "tests" / "no_python_green.txt"
            manifest.write_text("tests/test_a.py\ntests/test_b.py\n", encoding="utf-8")

            def git(*args):
                subprocess.run(["git", *args], cwd=repo, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

            git("init")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            git("add", ".")
            git("commit", "-m", "base")

            self.assertEqual(green.run_check(manifest, base_ref="HEAD", repo_root=repo), 0)

            manifest.write_text("tests/test_a.py\n", encoding="utf-8")
            self.assertEqual(green.run_check(manifest, base_ref="HEAD", repo_root=repo), 1)


if __name__ == "__main__":
    unittest.main()
