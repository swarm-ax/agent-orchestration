"""tools/repo_lock.file_lock keeps its recorded behaviour, and answers as the ledger's `_file_lock` does while that function exists."""

import errno
import fcntl
import importlib.util
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
from tests._isolation import isolate_module  # noqa: E402
from tools.repo_lock import file_lock  # noqa: E402

setUpModule = isolate_module
LEDGER = Path(REPO_ROOT, "skills/agent-orchestration/scripts/orch_ledger.py")
HOLDER = "import fcntl, sys, time\nf = open(sys.argv[1], 'a+b')\nfcntl.flock(f, fcntl.LOCK_EX)\nprint('held', flush=True)\nsys.stdin.readline()\n"


def old_lock():
    sys.path.insert(0, str(LEDGER.parent))
    try:
        spec = importlib.util.spec_from_file_location("orch_ledger_for_lock_test", LEDGER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        sys.path.remove(str(LEDGER.parent))
    return module._file_lock


def outcome(lock, path, *, blocking, body=None):
    """What the lock yields, how the body fails, and the file it leaves behind."""
    seen = []
    try:
        with lock(path, blocking=blocking) as got:
            seen.append(got)
            if body:
                body()
    except Exception as exc:  # noqa: BLE001 - the answer includes how the call fails
        seen.append((type(exc).__name__, getattr(exc, "errno", None)))
    mode = oct(os.stat(path).st_mode & 0o777) if os.path.exists(path) else None
    return seen, mode


def release_probe(path):
    """Whether another descriptor can take the lock now."""
    with open(path, "a+b") as other:
        try:
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            return False


class TestFileLock(unittest.TestCase):
    def setUp(self):
        self.old = old_lock() if LEDGER.is_file() else None
        self.locks = tuple(lock for lock in (file_lock, self.old) if lock)
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)

    def path(self, name):
        return os.path.join(self.dir.name, name)

    def same(self, name, **kwargs):
        """The outcome of `file_lock` (and of the ledger's lock while it exists, which must agree) on a fresh path, with the same body and umask."""
        old_umask = os.umask(0o027)
        self.addCleanup(os.umask, old_umask)
        found = [outcome(lock, self.path(f"{name}-{index}"), **kwargs) for index, lock in enumerate(self.locks)]
        for other in found[1:]:
            self.assertEqual(found[0], other)
        return found[0]

    def test_free_lock_yields_true_or_none_and_leaves_the_same_file_and_is_released(self):
        for blocking in (False, True):
            new = self.same(f"free-{blocking}", blocking=blocking)
            self.assertEqual(new[0], [True if not blocking else None])
            self.assertEqual(new[1], "0o640")
        for lock in self.locks:
            path = self.path("probe")
            with lock(path, blocking=False):
                self.assertFalse(release_probe(path))
            self.assertTrue(release_probe(path))

    def test_the_lock_is_released_when_the_body_raises(self):
        def boom():
            raise RuntimeError("body")

        new = self.same("raising", blocking=False, body=boom)
        self.assertEqual(new, ([True, ("RuntimeError", None)], "0o640"))
        for lock in self.locks:
            path = self.path("after-error")
            outcome(lock, path, blocking=False, body=boom)
            self.assertTrue(release_probe(path))

    def test_an_existing_file_keeps_its_bytes_and_mode(self):
        for lock in self.locks:
            path = self.path("existing")
            Path(path).write_bytes(b"keep me")
            os.chmod(path, 0o600)
            with lock(path, blocking=False):
                pass
            self.assertEqual(Path(path).read_bytes(), b"keep me")
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)

    def test_a_lock_held_by_another_process_yields_false_when_not_blocking(self):
        for lock in self.locks:
            path = self.path("held")
            with subprocess.Popen([sys.executable, "-c", HOLDER, path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as holder:
                try:
                    self.assertEqual(holder.stdout.readline().strip(), "held")
                    signal.signal(signal.SIGALRM, lambda *_: (_ for _ in ()).throw(TimeoutError("the lock waited")))
                    signal.alarm(10)
                    with lock(path, blocking=False) as got:
                        self.assertIs(got, False)
                finally:
                    signal.alarm(0)
                    holder.stdin.write("\n")
                    holder.stdin.flush()
            with lock(path, blocking=False) as got:
                self.assertIs(got, True)

    def test_each_flock_error_is_handled_as_the_ledger_lock_handles_it(self):
        for code in (errno.EACCES, errno.EAGAIN, errno.EDEADLK, errno.EIO, errno.ENOLCK, errno.EINTR, errno.EBADF):
            for blocking in (False, True):
                modes = []

                def failing(_fd, mode, code=code, modes=modes):
                    modes.append(mode)
                    raise OSError(code, "x")

                with patch.object(fcntl, "flock", failing):
                    new = self.same(f"errno-{code}-{blocking}", blocking=blocking)
                expected = fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB
                self.assertEqual(modes, [expected] * len(self.locks), (code, blocking))
                if code in (errno.EACCES, errno.EAGAIN, errno.EDEADLK) and not blocking:
                    self.assertEqual(new, ([False], "0o640"), (code, blocking))
                else:
                    error_type = type(OSError(code, "x")).__name__
                    self.assertEqual(new, ([(error_type, code)], "0o640"), (code, blocking))

    def test_a_file_replaced_after_the_lock_is_taken_is_noticed_with_the_real_stat_check(self):
        real_flock = fcntl.flock
        for lock in self.locks:
            path = self.path("swapped")
            opens, pending = [], [True]
            real_open = open

            def counting_open(*args, opens=opens, real_open=real_open, **kwargs):
                opens.append(args[0])
                return real_open(*args, **kwargs)

            def flock_then_swap(fd, mode, path=path, pending=pending):
                real_flock(fd, mode)
                if pending:
                    pending.clear()
                    fresh = f"{path}.fresh"
                    Path(fresh).write_bytes(b"")
                    os.replace(fresh, path)

            with patch("builtins.open", counting_open), patch.object(fcntl, "flock", flock_then_swap):
                with lock(path, blocking=False) as got:
                    self.assertIs(got, True)
            self.assertEqual(len(opens), 2, lock)

    def retired(self, lock, failure):
        """How many times `lock` opens its file when the first check finds it replaced or removed."""
        real_open, real_stat = open, os.stat
        path = self.path(f"retired-{failure}")
        opens, pending = [], [failure]

        def counting_open(*args, **kwargs):
            opens.append(args[0])
            return real_open(*args, **kwargs)

        def stat_once(target, *args, **kwargs):
            if pending and failure == "removed":
                pending.clear()
                raise FileNotFoundError(target)
            return real_stat(target, *args, **kwargs)

        def samestat_once(left, right):
            if pending:
                pending.clear()
                return False
            return True

        with patch("builtins.open", counting_open), patch.object(os, "stat", stat_once), \
                patch.object(os.path, "samestat", samestat_once):
            with lock(path, blocking=False) as got:
                self.assertIs(got, True)
        return len(opens)

    def test_a_retired_or_replaced_lock_file_is_opened_again(self):
        for lock in self.locks:
            for failure in ("replaced", "removed"):
                self.assertEqual(self.retired(lock, failure), 2, (lock, failure))


class TestWorksWithoutTheScripts(unittest.TestCase):
    def test_the_module_imports_only_the_standard_library(self):
        import ast

        tree = ast.parse(Path(REPO_ROOT, "tools/repo_lock.py").read_text(encoding="utf-8"))
        modules = {alias.name for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names}
        modules |= {node.module for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)}
        self.assertEqual(modules, {"contextlib", "errno", "fcntl", "os"})

    def test_the_release_tools_take_the_lock_from_the_local_module(self):
        for rel in ("tools/repo_release.py", "tools/npm_publish.py"):
            text = Path(REPO_ROOT, rel).read_text(encoding="utf-8")
            self.assertIn("from .repo_lock import file_lock", text, rel)
            self.assertNotIn("_file_lock", text, rel)


if __name__ == "__main__":
    unittest.main()
