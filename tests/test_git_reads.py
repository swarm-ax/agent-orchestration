"""Invocation boundaries and invalidation for local Git probes."""

from pathlib import Path
from subprocess import CompletedProcess
import tempfile
import unittest
from unittest.mock import patch

from tests._orch_test_support import orch


class GitReads(unittest.TestCase):
    def invoke(self, run):
        with patch.object(orch, "command_dispatcher") as dispatcher:
            dispatcher.return_value.cli.side_effect = lambda parsed: run()
            return orch.main(["check"])

    def test_fresh_after_return_and_exception(self):
        def probe():
            result = orch._git(".", "remote")
            self.assertEqual(result, orch._git(".", "remote"))
            return result

        def fail():
            probe()
            raise ValueError("aborted")

        results = [CompletedProcess(["git", "remote"], 0, name) for name in ("a", "b", "c")]
        with patch.object(orch.subprocess, "run", side_effect=results) as git:
            self.assertEqual(self.invoke(probe), (0, "a"))
            with self.assertRaisesRegex(ValueError, "aborted"):
                self.invoke(fail)
            self.assertEqual(self.invoke(probe), (0, "c"))
            self.assertEqual(git.call_count, 3)
        self.assertIsNone(orch._git_cache.get())

    def test_checkout_directory_revision_and_write_boundaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            left, right = Path(tmp, "left"), Path(tmp, "right")
            for root in (left, right):
                root.mkdir()
                self.assertEqual(orch._git(root, "init", "-q")[0], 0)
            nested = left / "subdir"
            nested.mkdir()
            target = orch._sibling_module("orch_gate_target")

            def exercise():
                self.assertEqual(orch._git(left, "rev-parse", "--show-prefix"), (0, "\n"))
                self.assertEqual(orch._git(nested, "rev-parse", "--show-prefix"), (0, "subdir/\n"))
                self.assertEqual(target._remote_names(orch, left), [])
                self.assertEqual(orch._git(left, "remote", "add", "one", "."), (0, ""))
                self.assertEqual(target._remote_names(orch, left), ["one"])
                self.assertEqual(target._remote_names(orch, right), [])
                self.assertEqual(orch._git(left, "symbolic-ref", "HEAD", "refs/heads/new")[0], 0)
                self.assertEqual(orch._git(left, "symbolic-ref", "--quiet", "HEAD"), (0, "refs/heads/new\n"))
                self.assertEqual(orch._git(left, "symbolic-ref", "HEAD", "refs/heads/next")[0], 0)
                self.assertEqual(orch._git(left, "symbolic-ref", "--quiet", "HEAD"), (0, "refs/heads/next\n"))

            self.invoke(exercise)
