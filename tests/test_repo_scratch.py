"""Scratch placement and isolation for repository fixtures."""

import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tools import behaviour, test_scratch


class RepoScratchTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("AO_TEST_TMPDIR", None)

    def test_override_then_shared_memory_with_space(self):
        os.environ.pop("TMPDIR", None)
        with tempfile.TemporaryDirectory() as root, patch.object(test_scratch, "FAST_TEMP_ROOT", root):
            shared = Path(root) / "shared"
            shared.mkdir()
            os.environ["AO_TEST_TMPDIR"] = str(shared)
            with test_scratch.test_scratch():
                self.assertEqual(Path(tempfile.gettempdir()).parent, shared)
            os.environ["AO_TEST_TMPDIR"] = ""
            with patch.object(test_scratch, "FAST_TEMP_ROOT", root + "/missing"), \
                    patch.object(test_scratch, "SHM_ROOT", str(shared)), \
                    patch("shutil.disk_usage") as usage:
                usage.return_value.free = 2**30
                with test_scratch.test_scratch():
                    self.assertEqual(Path(tempfile.gettempdir()).parent, shared)
                usage.return_value.free -= 1
                with test_scratch.test_scratch():
                    self.assertNotIn("TMPDIR", os.environ)

    @unittest.skipUnless(os.name == "posix", "requires POSIX signal delivery")
    def test_sigterm_cleans_the_private_directory(self):
        script = """
import os
import signal
import sys
from pathlib import Path
from tools import test_scratch

test_scratch.FAST_TEMP_ROOT = sys.argv[1]
try:
    with test_scratch.test_scratch():
        scratch = Path(os.environ["TMPDIR"])
        (scratch / "fixture").touch()
        print(scratch, flush=True)
        while True:
            signal.pause()
except SystemExit:
    assert signal.getsignal(signal.SIGTERM) is signal.SIG_DFL
    raise
"""
        with tempfile.TemporaryDirectory() as root:
            env = os.environ.copy()
            env.pop("TMPDIR", None)
            with subprocess.Popen([sys.executable, "-c", script, root], env=env, cwd=Path(__file__).resolve().parents[1],
                                  stdout=subprocess.PIPE, text=True) as child:
                try:
                    ready, _, _ = select.select([child.stdout], [], [], 10)
                    self.assertTrue(ready, "scratch subprocess never signaled readiness")
                    path = Path(child.stdout.readline().strip())
                    self.assertEqual(path.parent, Path(root))
                    self.assertTrue((path / "fixture").is_file())
                    child.terminate()
                    self.assertEqual(child.wait(timeout=10), 128 + signal.SIGTERM)
                    self.assertEqual(list(Path(root).iterdir()), [])
                finally:
                    if child.poll() is None:
                        child.kill()

    def test_private_directory_is_cleaned_after_failure(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ):
            os.environ.pop("TMPDIR", None)
            previous = tempfile.tempdir
            with patch.object(test_scratch, "FAST_TEMP_ROOT", root):
                with self.assertRaisesRegex(RuntimeError, "fixture failed"):
                    with test_scratch.test_scratch():
                        scratch = Path(tempfile.gettempdir())
                        self.assertEqual(scratch.parent, Path(root))
                        self.assertEqual(scratch, Path(os.environ["TMPDIR"]))
                        if os.name == "posix":
                            self.assertFalse(scratch.stat().st_mode & 0o077)
                        (scratch / "fixture").touch()
                        raise RuntimeError("fixture failed")
            self.assertEqual(list(Path(root).iterdir()), [])
            self.assertNotIn("TMPDIR", os.environ)
            self.assertEqual(tempfile.tempdir, previous)

    def test_explicit_override_and_unavailable_root(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ):
            missing = Path(root) / "missing"
            blocked = Path(root) / "file"
            blocked.touch()
            os.environ.pop("TMPDIR", None)
            expected = tempfile.gettempdir()
            for preferred in (missing, blocked):
                with self.subTest(preferred=preferred), patch.object(test_scratch, "FAST_TEMP_ROOT", preferred), \
                        patch.object(test_scratch, "SHM_ROOT", missing):
                    with test_scratch.test_scratch():
                        self.assertEqual(tempfile.gettempdir(), expected)
                        self.assertNotIn("TMPDIR", os.environ)
            with patch.object(test_scratch, "FAST_TEMP_ROOT", root), patch.object(tempfile, "tempdir", None):
                os.environ["TMPDIR"] = ""
                with test_scratch.test_scratch():
                    self.assertEqual(Path(tempfile.gettempdir()).parent, Path(root))
                self.assertEqual(os.environ["TMPDIR"], "")
                os.environ["TMPDIR"] = root
                with test_scratch.test_scratch():
                    self.assertEqual(tempfile.gettempdir(), root)
                    self.assertEqual(os.environ["TMPDIR"], root)
            self.assertEqual(list(Path(root).iterdir()), [blocked])

    def test_explicit_tmpdir_supersedes_cached_root_and_restores_it_after_failure(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as cached:
            with patch.dict(os.environ, TMPDIR=root, AO_TEST_TMPDIR=cached), patch.object(tempfile, "tempdir", cached):
                with self.assertRaisesRegex(RuntimeError, "fixture failed"):
                    with test_scratch.test_scratch(), tempfile.TemporaryDirectory() as fixture:
                        self.assertEqual(Path(fixture).parent, Path(root))
                        (Path(fixture) / "file").touch()
                        raise RuntimeError("fixture failed")
                self.assertEqual(tempfile.gettempdir(), cached)
                self.assertEqual(os.environ["TMPDIR"], root)
            self.assertEqual(list(Path(root).iterdir()), [])
            self.assertEqual(list(Path(cached).iterdir()), [])

    def test_checkout_template_has_independent_files_and_refs(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            env = behaviour.fixture_env(root)
            for hook_change in (False, True):
                with self.subTest(hook_change=hook_change):
                    first = root / f"first-{hook_change}"
                    second = root / f"second-{hook_change}"
                    first.mkdir()
                    second.mkdir()
                    if hook_change:
                        for checkout in (first, second):
                            policy = checkout / ".agents/orchestration.md"
                            policy.parent.mkdir()
                            policy.write_text("## Orchestration\n", encoding="utf-8")
                    base, head = behaviour.fixture_checkout(first, env, hook_change=hook_change)
                    behaviour.fixture_git(first, env, "reset", "--hard", base)
                    (first / "untracked").touch()
                    self.assertEqual(behaviour.fixture_checkout(second, env, hook_change=hook_change), (base, head))
                    self.assertEqual(behaviour.fixture_git(second, env, "rev-parse", "HEAD"), head)
                    self.assertEqual(behaviour.fixture_git(second, env, "status", "--porcelain"), "")
                    self.assertEqual((second / ".githooks/pre-commit").is_file(), hook_change)
