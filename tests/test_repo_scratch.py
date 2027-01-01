"""Scratch placement and isolation for repository fixtures."""

from contextlib import contextmanager, nullcontext, suppress
import errno
import os
from pathlib import Path
import select
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from tools import behaviour, test_scratch
from tests._isolation import PROCESS_HANG_TIMEOUT


class RepoScratchTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        for name in ("AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR"):
            os.environ.pop(name, None)
        # These cases may run on a host whose shared roots hold real scratch folders.
        shared = patch.object(test_scratch, "SHARED_ROOTS", ())
        shared.start()
        self.addCleanup(shared.stop)
        # TMPDIR stays the root here, whatever room this host has; test_scratch_place covers the choice.
        choose = test_scratch._root_for
        roots = patch.object(test_scratch, "_root_for", lambda size: choose(size) if os.environ.get("AO_TEST_TMPDIR")
                             else os.environ["TMPDIR"])
        roots.start()
        self.addCleanup(roots.stop)
        self.user = f"ao-scratch-{os.getuid()}"

    def assert_empty(self, root):
        self.assertEqual([entry.name for entry in (Path(root) / self.user).iterdir()
                          if not entry.name.startswith(test_scratch.PRUNE_LOCK)], [])

    @unittest.skipUnless(os.name == "posix", "requires POSIX signal delivery")
    def test_sigterm_cleans_the_private_directory(self):
        script = """
import os
import signal
import sys
from pathlib import Path
from tools import test_scratch

os.environ["AO_TEST_TMPDIR"] = sys.argv[1]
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
                    ready, _, _ = select.select([child.stdout], [], [], PROCESS_HANG_TIMEOUT)
                    self.assertTrue(ready, "scratch subprocess never signaled readiness")
                    path = Path(child.stdout.readline().strip())
                    self.assertEqual(path.parent, Path(root) / self.user)
                    self.assertTrue((path / "fixture").is_file())
                    child.terminate()
                    self.assertEqual(child.wait(timeout=PROCESS_HANG_TIMEOUT), 128 + signal.SIGTERM)
                    self.assert_empty(root)
                finally:
                    if child.poll() is None:
                        child.kill()

    def test_private_directory_is_cleaned_after_failure(self):
        for inherited in (None, ""):
            with self.subTest(inherited=inherited), tempfile.TemporaryDirectory() as root, patch.dict(os.environ):
                os.environ["AO_TEST_TMPDIR"] = root
                os.environ.pop("TMPDIR", None)
                if inherited is not None:
                    os.environ["TMPDIR"] = inherited
                previous = tempfile.tempdir
                with self.assertRaisesRegex(RuntimeError, "fixture failed"):
                    with test_scratch.test_scratch():
                        scratch = Path(tempfile.gettempdir())
                        self.assertEqual(scratch.parent, Path(root) / self.user)
                        self.assertEqual(scratch, Path(os.environ["TMPDIR"]))
                        self.assertEqual(scratch, Path(os.environ["AO_SCRATCH_MANAGED_DIR"]))
                        if os.name == "posix":
                            self.assertFalse(scratch.stat().st_mode & 0o077)
                        (scratch / "fixture").touch()
                        raise RuntimeError("fixture failed")
                self.assert_empty(root)
                self.assertEqual(os.environ.get("TMPDIR"), inherited)
                self.assertNotIn("AO_SCRATCH_MANAGED_DIR", os.environ)
                self.assertEqual(tempfile.tempdir, previous)

    def test_inherited_tmpdir_gets_a_private_folder_below_it(self):
        """A bare TMPDIR used to collect every `tmp.*` folder that a killed run left behind."""
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as cached:
            with patch.dict(os.environ, TMPDIR=root), patch.object(tempfile, "tempdir", cached):
                with self.assertRaisesRegex(RuntimeError, "fixture failed"):
                    with test_scratch.test_scratch(), tempfile.TemporaryDirectory() as fixture:
                        self.assertEqual(Path(fixture).parents[1], Path(root) / self.user)
                        (Path(fixture) / "file").touch()
                        raise RuntimeError("fixture failed")
                self.assertEqual(tempfile.gettempdir(), cached)
                self.assertEqual(os.environ["TMPDIR"], root)
            self.assert_empty(root)
            self.assertEqual(list(Path(cached).iterdir()), [])

    def test_explicit_root_wins_over_tmpdir_and_may_be_relative(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as other:
            relative = os.path.relpath(root)
            with patch.dict(os.environ, TMPDIR=other, AO_TEST_TMPDIR=relative):
                with test_scratch.test_scratch():
                    self.assertEqual(Path(os.environ["TMPDIR"]).parent, Path(root) / self.user)
            self.assert_empty(root)
            self.assertEqual(list(Path(other).iterdir()), [])

    def test_child_reuses_the_managed_folder(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, TMPDIR=root):
            with test_scratch.test_scratch():
                managed = os.environ["TMPDIR"]
                before = sorted(os.listdir(managed))
                with test_scratch.test_scratch():
                    self.assertEqual(os.environ["TMPDIR"], managed)
                    self.assertEqual(tempfile.gettempdir(), managed)
                    self.assertEqual(sorted(os.listdir(managed)), before)
                with patch.dict(os.environ, AO_TEST_TMPDIR=os.path.relpath(managed)), test_scratch.test_scratch():
                    self.assertEqual(sorted(os.listdir(managed)), before)
                inner = os.path.join(managed, "inner")
                for spelling in (managed, f"{managed}/", os.path.relpath(managed), f"{managed}/../{Path(managed).name}"):
                    with self.subTest(spelling=spelling), \
                            patch.dict(os.environ, AO_TEST_TMPDIR=inner, AO_SCRATCH_MANAGED_DIR=spelling):
                        with test_scratch.test_scratch(), tempfile.TemporaryDirectory() as fixture:
                            self.assertEqual(str(Path(fixture).parent), inner)
                            self.assertEqual((os.environ["TMPDIR"], tempfile.gettempdir()), (inner, inner))
                            self.assertEqual(os.environ["AO_SCRATCH_MANAGED_DIR"], spelling)
                        self.assertEqual((os.environ["TMPDIR"], tempfile.gettempdir()), (managed, managed))
                        self.assertEqual(os.listdir(inner), [])
                self.assertTrue(Path(managed).is_dir())
            # Not inside the managed folder: only its name starts alike.
            sibling = Path(root) / "managed-x"
            sibling.mkdir()
            # An empty variable is not the working directory.
            self.addCleanup(os.chdir, os.getcwd())
            os.chdir(root)
            for managed in (str(Path(root) / "managed"), ""):
                with self.subTest(managed=managed), \
                        patch.dict(os.environ, TMPDIR=str(sibling), AO_SCRATCH_MANAGED_DIR=managed):
                    with test_scratch.test_scratch():
                        self.assertEqual(Path(os.environ["TMPDIR"]).parent, sibling / self.user)

    def test_a_managed_folder_replaces_a_cached_temporary_folder(self):
        with tempfile.TemporaryDirectory() as root, test_scratch.scratch_dir("m-", root) as managed, \
                tempfile.TemporaryDirectory() as cached, \
                patch.dict(os.environ, TMPDIR=managed, AO_SCRATCH_MANAGED_DIR=managed), \
                patch.object(tempfile, "tempdir", cached):
            with self.assertRaisesRegex(RuntimeError, "fixture failed"), test_scratch.test_scratch():
                self.assertEqual(tempfile.gettempdir(), managed)
                raise RuntimeError("fixture failed")
            self.assertEqual(tempfile.gettempdir(), cached)

    def test_a_failed_lock_leaves_neither_a_folder_nor_a_shell(self):
        real = test_scratch.try_lock

        def fail(path):
            if Path(path).name == test_scratch.OWNER_LOCK:
                raise sqlite3.OperationalError("disk I/O error")
            return real(path)

        with tempfile.TemporaryDirectory() as root, patch.object(test_scratch, "try_lock", fail), \
                self.record_shells() as shells:
            with self.assertRaisesRegex(sqlite3.OperationalError, "disk I/O error"), test_scratch.scratch_dir("t-", root):
                self.fail("the work must not run")
            self.assert_empty(root)
            self.assertEqual([shell.returncode for shell in shells], [0])

    @contextmanager
    def record_shells(self):
        shells, watcher = [], test_scratch._watcher

        def watch(path):
            shells.append(watcher(path))
            return shells[-1]

        with patch.object(test_scratch, "_watcher", watch):
            yield shells

    def test_a_shell_that_stops_is_killed(self):
        with tempfile.TemporaryDirectory() as root, self.record_shells() as shells, \
                patch.object(test_scratch, "WATCHER_SECONDS", 0.2, create=True):
            with test_scratch.scratch_dir("t-", root):
                shells[0].send_signal(signal.SIGSTOP)
                # A wait without a limit ends here, with the shell's own exit code.
                late = threading.Timer(10, shells[0].send_signal, [signal.SIGCONT])
                late.start()
            late.cancel()
            self.assertEqual(shells[0].returncode, -signal.SIGKILL)
            self.assert_empty(root)

    @unittest.skipUnless(hasattr(os, "fork"), "requires fork")
    def test_forked_children_neither_remove_the_folder_nor_hold_its_shell(self):
        left, leave = os.pipe()
        with tempfile.TemporaryDirectory() as root, self.record_shells() as shells:
            scratch = test_scratch.scratch_dir("t-", root)
            path, children = scratch.__enter__(), []
            for error in (None, None, ValueError("a child failed")):
                children.append(os.fork())
                if children[-1] == 0:
                    try:
                        signal.alarm(20)  # A child that keeps the shell's pipe open must not outlive a failed test.
                        if len(children) > 1:  # The first child never leaves the block.
                            scratch.__exit__(error and type(error), error, None)
                    finally:
                        os.write(leave, b"x")
                        signal.pause()
            try:
                for _ in children:
                    os.read(left, 1)
                self.assertTrue(Path(path, test_scratch.OWNER_LOCK).exists())
                scratch.__exit__(None, None, None)
                self.assertEqual(os.waitpid(children[0], os.WNOHANG), (0, 0), "a child must still hold the pipe")
                self.assertEqual(shells[0].returncode, 0)
                self.assert_empty(root)
            finally:
                os.close(left)
                os.close(leave)
                for child in children:
                    with suppress(ProcessLookupError, ChildProcessError):
                        os.kill(child, signal.SIGKILL)
                        os.waitpid(child, 0)

    def test_a_shell_that_fails_does_not_leave_the_folder(self):
        broken = patch.object(test_scratch, "_watcher", lambda _path: subprocess.Popen(["false"], stdin=subprocess.PIPE))
        with tempfile.TemporaryDirectory() as root, broken:
            with test_scratch.scratch_dir("t-", root) as path:
                Path(path, "file").touch()
            self.assert_empty(root)

    def test_a_removal_that_cannot_start_is_left_to_the_shell(self):
        busy = BlockingIOError(errno.EAGAIN, "Resource temporarily unavailable")
        for error, removed in ((busy, False), (busy, True), (KeyboardInterrupt(), False)):
            expected = nullcontext() if error is busy else self.assertRaises(KeyboardInterrupt)
            with self.subTest(error=error, removed=removed), tempfile.TemporaryDirectory() as root, \
                    self.record_shells() as shells, patch.object(test_scratch, "_remove", side_effect=error):
                with expected, test_scratch.scratch_dir("t-", root) as path:
                    if removed:
                        shutil.rmtree(path)
                self.assertEqual(shells[0].returncode, 0)
                self.assert_empty(root)

    def test_a_lock_that_cannot_close_does_not_hide_the_first_error(self):
        real, closed = test_scratch.try_lock, []

        class Lock:
            def __init__(self, path):
                self.db = real(path)

            def close(self):
                self.db.close()
                closed.append(self)
                raise sqlite3.OperationalError("close failed")

        def lock(path):
            return Lock(path) if Path(path).name == test_scratch.OWNER_LOCK else real(path)

        for failure, expected in ((ValueError("work failed"), "work failed"), (KeyboardInterrupt("stopped"), "stopped"),
                                  (None, "close failed")):
            closed.clear()
            with self.subTest(expected), tempfile.TemporaryDirectory() as root, self.record_shells() as shells, \
                    patch.object(test_scratch, "try_lock", lock):
                with self.assertRaisesRegex((ValueError, KeyboardInterrupt, sqlite3.OperationalError), expected), \
                        test_scratch.scratch_dir("t-", root):
                    if failure:
                        raise failure
                self.assertEqual((len(closed), shells[0].returncode), (1, 0))
                self.assert_empty(root)

    @unittest.skipIf(os.getuid() == 0, "root can remove everything")
    def test_a_folder_that_stays_is_an_error(self):
        with tempfile.TemporaryDirectory() as root:
            user = Path(root, self.user)
            for failure, expected in ((None, r"t-\w+ could not be removed"), (ValueError("work failed"), "work failed")):
                with self.subTest(expected), self.assertRaisesRegex((OSError, ValueError), expected):
                    try:
                        with test_scratch.scratch_dir("t-", root):
                            user.chmod(0o500)
                            if failure:
                                raise failure
                    finally:
                        user.chmod(0o700)
                self.assertEqual(self.count_shells(), 0)

    def count_shells(self):
        """Count the shells of this process that wait to remove a scratch folder."""
        found = subprocess.run(["pgrep", "-P", str(os.getpid()), "-f", "read -r line"], capture_output=True, text=True)
        self.assertIn(found.returncode, (0, 1), found.stderr)
        return len(found.stdout.split())

    def test_folders_in_sequence_keep_one_shell_at_a_time(self):
        with tempfile.TemporaryDirectory() as root:
            for _ in range(5):
                with test_scratch.scratch_dir("t-", root):
                    self.assertEqual(self.count_shells(), 1)
            self.assertEqual(self.count_shells(), 0)
            self.assert_empty(root)

    def test_locks_that_stay_busy_end_in_an_error(self):
        real, busy = test_scratch.try_lock, []

        def lock(path):
            if Path(path).name != test_scratch.OWNER_LOCK:
                return real(path)
            Path(path).touch()
            busy.append(path)
            self.assertLess(len(busy), 200, "a retry must give up")

        with tempfile.TemporaryDirectory() as root, patch.object(test_scratch, "try_lock", lock):
            with self.assertRaisesRegex(RuntimeError, "another process took 50 new folders in a row; set AO_TEST_TMPDIR"), \
                    test_scratch.scratch_dir("t-", root):
                self.fail("the work must not run")
            self.assertEqual(len(busy), 50)
            self.assertEqual(self.count_shells(), 0)
            self.assert_empty(root)

    def test_shared_roots_are_pruned_only_without_an_explicit_root(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as shared:
            dead = Path(shared) / self.user / "dead"
            dead.mkdir(parents=True)
            (dead / test_scratch.OWNER_LOCK).touch()
            with patch.object(test_scratch, "SHARED_ROOTS", (shared,)):
                with patch.dict(os.environ, AO_TEST_TMPDIR=root), test_scratch.test_scratch():
                    self.assertTrue(dead.is_dir())
                with patch.dict(os.environ, TMPDIR=root), test_scratch.test_scratch():
                    self.assertFalse(dead.exists())

    def test_pruning_in_the_same_process_keeps_the_live_folder(self):
        with tempfile.TemporaryDirectory() as root, test_scratch.scratch_dir("t-", root) as path:
            for _ in range(2):  # Closing the first attempt must not free the lock for the second.
                test_scratch.prune_scratch([root], force=True)
                self.assertTrue((Path(path) / test_scratch.OWNER_LOCK).is_file())

    def test_a_folder_that_a_pruner_took_is_replaced(self):
        real, taken = test_scratch.try_lock, []

        def steal(path):
            if Path(path).name != test_scratch.OWNER_LOCK or len(taken) == 3:
                return real(path)
            taken.append(Path(path).parent)
            if len(taken) == 1:  # The pruner still holds the lock.
                return None
            if len(taken) == 2:  # The pruner removed the folder before the lock file opened.
                Path(path).parent.rmdir()
                return real(path)
            lock = real(path)  # The pruner removed the folder between open and lock.
            Path(path).unlink()
            return lock

        with tempfile.TemporaryDirectory() as root, patch.object(test_scratch, "try_lock", steal):
            with test_scratch.scratch_dir("t-", root) as path:
                self.assertEqual(len(taken), 3)
                self.assertNotIn(Path(path), taken)
                self.assertTrue((Path(path) / test_scratch.OWNER_LOCK).is_file())
                self.assertEqual([Path(path)], [entry for entry in (Path(root) / self.user).iterdir()
                                                if entry.is_dir()])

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

    def test_exports_and_restores_all_scratch_root_vars(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ):
            prior = {"TMPDIR": "", "TMP": "/prior-tmp", "TEMP": "/prior-temp", "AO_TEST_TMPDIR": root}
            os.environ.update(prior)
            with test_scratch.test_scratch():
                scratch = os.environ["TMPDIR"]
                self.assertEqual(Path(scratch).parent, Path(root) / self.user)
                for name in ("TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR"):
                    self.assertEqual(os.environ[name], scratch)
            for name, value in prior.items():
                self.assertEqual(os.environ.get(name), value)
            self.assertNotIn("AO_SCRATCH_MANAGED_DIR", os.environ)

            with test_scratch.scratch_dir("m-", root) as managed:
                before = sorted(os.listdir(managed))
                os.environ.update(TMPDIR=managed, AO_SCRATCH_MANAGED_DIR=managed)
                os.environ.pop("TMP", None)
                os.environ.pop("TEMP", None)
                os.environ.pop("AO_TEST_TMPDIR", None)
                with test_scratch.test_scratch():
                    for name in ("TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR"):
                        self.assertEqual(os.environ[name], managed)
                    self.assertEqual(os.environ["AO_SCRATCH_MANAGED_DIR"], managed)
                    self.assertEqual(sorted(os.listdir(managed)), before)
                self.assertEqual(os.environ["TMPDIR"], managed)
                for name in ("TMP", "TEMP", "AO_TEST_TMPDIR"):
                    self.assertNotIn(name, os.environ)

    def test_deleted_or_unowned_managed_folder_is_refused(self):
        with tempfile.TemporaryDirectory() as root:
            missing = Path(root) / "deleted"
            unlocked = Path(root) / "unlocked"
            unlocked.mkdir()
            (unlocked / test_scratch.OWNER_LOCK).touch()
            for candidate in (missing, unlocked):
                with self.subTest(candidate=candidate.name), patch.dict(
                    os.environ, TMPDIR=str(candidate), AO_SCRATCH_MANAGED_DIR=str(candidate),
                ):
                    with self.assertRaisesRegex(SystemExit, "has no live owner"):
                        with test_scratch.test_scratch():
                            self.fail("unowned managed dir must not be entered")
            self.assertFalse(missing.exists())

    def test_try_lock_without_create_does_not_recreate_unlinked_lock(self):
        with tempfile.TemporaryDirectory() as root:
            owner = Path(root) / test_scratch.OWNER_LOCK
            owner.touch()
            real_chmod = os.chmod

            def chmod_then_unlink(path, mode):
                real_chmod(path, mode)
                if Path(path) == owner:
                    owner.unlink()

            with patch.object(os, "chmod", side_effect=chmod_then_unlink):
                with self.assertRaises(sqlite3.OperationalError):
                    test_scratch.try_lock(owner, create=False)
            self.assertFalse(owner.exists())

    def test_fixture_env_and_gate_diff_worker_propagate_all_scratch_vars(self):
        from tools import gate_diff_worker

        scratch_vars = {
            "TMPDIR": "/tmp/ao-s-tmpdir",
            "TMP": "/tmp/ao-s-tmp",
            "TEMP": "/tmp/ao-s-temp",
            "AO_TEST_TMPDIR": "/tmp/ao-s-root",
            "AO_SCRATCH_MANAGED_DIR": "/tmp/ao-s-managed",
        }
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, scratch_vars):
            env = behaviour.fixture_env(Path(root))
            for name, value in scratch_vars.items():
                self.assertEqual(env[name], value)
            if os.name == "posix":
                captured = {}

                def fake_run(_cmd, *, env, **_kwargs):
                    captured.update(env)
                    return subprocess.CompletedProcess([], 0, stdout="[]")

                with patch.object(gate_diff_worker.subprocess, "run", side_effect=fake_run):
                    self.assertEqual(gate_diff_worker.replay_batch(Path(root), (Path(root), [])), [])
                for name, value in scratch_vars.items():
                    self.assertEqual(captured[name], value)
