"""`_sqlite_lock`: the SQLite lock file the Python commands share with the TypeScript engine."""

import importlib.util
import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts"
_spec = importlib.util.spec_from_file_location("orch_ledger_lock_test", SCRIPTS / "orch_ledger.py")
ledger = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ledger)
OTHER_PROCESS = ("import sqlite3,sys\ndb=sqlite3.connect(sys.argv[1],timeout=0,isolation_level=None)\n"
                 "try: db.execute('BEGIN IMMEDIATE'); print('free')\nexcept sqlite3.OperationalError: print('busy')")


class SqliteLock(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = os.path.join(folder.name, "x.lock.sqlite")

    def other(self):
        return subprocess.run([sys.executable, "-c", OTHER_PROCESS, self.path],
                              capture_output=True, text=True, check=True).stdout.strip()

    def test_private_under_a_shared_umask_and_released_on_error(self):
        self.addCleanup(os.umask, os.umask(0o022))
        with self.assertRaises(sqlite3.OperationalError), ledger._sqlite_lock(self.path):
            self.assertEqual(self.other(), "busy")
            raise sqlite3.OperationalError("database is locked")
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o600)
        self.assertEqual(self.other(), "free")

    def test_waiting_threads_do_not_release_the_holder(self):
        # Closing a descriptor of the file in any thread would drop this process's POSIX locks.
        done = []

        def wait():
            with ledger._sqlite_lock(self.path):
                done.append(1)

        threads = [threading.Thread(target=wait) for _ in range(4)]
        with ledger._sqlite_lock(self.path):
            for thread in threads:
                thread.start()
            self.assertEqual([self.other() for _ in range(3)], ["busy"] * 3)
            self.assertEqual(done, [])
        for thread in threads:
            thread.join(30)
        self.assertEqual(len(done), 4)

    def test_a_shared_descriptor_lives_as_long_as_the_lock(self):
        self.assertIsNone(ledger._shared_lock_fd(self.path))
        with ledger._sqlite_lock(self.path):
            shared = ledger._shared_lock_fd(self.path)
            self.assertEqual(ledger._shared_lock_fd(self.path), shared)
            subprocess.run([sys.executable, "-c", f"import os; os.close({shared})"], pass_fds=(shared,), check=True)
            self.assertEqual(self.other(), "busy")
            self.assertTrue(os.path.samestat(os.fstat(shared), os.stat(self.path + "-journal")))
            os.close(os.open(self.path + "-journal", os.O_RDONLY))
            self.assertEqual(self.other(), "busy")
        self.assertRaises(OSError, os.fstat, shared)
        self.assertIsNone(ledger._shared_lock_fd(self.path))
        self.assertFalse(os.path.exists(self.path + "-journal"))
        self.assertEqual(self.other(), "free")

    def test_a_replaced_lock_database_is_not_lent(self):
        with ledger._sqlite_lock(self.path):
            os.rename(self.path, self.path + ".old")
            os.close(os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600))
            self.assertRaises(OSError, ledger._shared_lock_fd, self.path)
            self.assertFalse(os.path.exists(self.path + "-journal"), "the check comes before the journal")

    def test_a_busy_lock_times_out_as_an_access_error(self):
        with ledger._sqlite_lock(self.path), patch.object(ledger, "_LOCK_DB_TIMEOUT_SECONDS", 0.02):
            with self.assertRaises(OSError), ledger._sqlite_lock(self.path):
                self.fail("the lock was granted twice")

    def test_a_nonblocking_attempt_reports_the_holder_and_refuses_an_unsafe_file(self):
        with ledger._sqlite_lock(self.path, blocking=False) as first:
            self.assertIs(first, True)
            with patch.object(ledger, "_LOCK_DB_TIMEOUT_SECONDS", 0), ledger._sqlite_lock(self.path, blocking=False) as second:
                self.assertIs(second, False)
            self.assertEqual(self.other(), "busy")
        self.assertEqual(self.other(), "free")
        os.chmod(self.path, 0o644)
        with self.assertRaises(OSError), ledger._sqlite_lock(self.path, blocking=False):
            self.fail("an unsafe lock database was granted")

    def test_an_unsafe_journal_is_neither_lent_nor_left_open(self):
        with ledger._sqlite_lock(self.path):
            held = []  # SQLite opens its own journal descriptor on the first attempt
            for fault in (patch.object(ledger.stat, "S_ISREG", return_value=False),
                          patch.object(ledger.os, "fstat", side_effect=PermissionError),
                          patch.object(ledger.stat, "S_ISREG", return_value=False)):
                with fault:
                    self.assertRaises(PermissionError, ledger._shared_lock_fd, self.path)
                held.append(len(os.listdir("/dev/fd")))
            self.assertEqual(len(set(held)), 1)
            self.assertIsNotNone(ledger._shared_lock_fd(self.path))
        self.assertEqual(self.other(), "free")

    def test_waiting_threads_queue_without_reopening_the_database(self):
        opened = []
        real_open = ledger._open_lock_db

        def counting_open(connect, path):
            opened.append(1)
            return real_open(connect, path)

        key = os.path.abspath(self.path)
        entered = threading.Event()
        done = []

        def worker():
            entered.wait()
            with ledger._sqlite_lock(self.path):
                done.append(1)

        with patch.object(ledger, "_open_lock_db", side_effect=counting_open):
            threads = [threading.Thread(target=worker) for _ in range(8)]
            with ledger._sqlite_lock(self.path):
                for thread in threads:
                    thread.start()
                entered.set()
                for _ in range(5000):
                    if ledger._local_locks[key][1] == 9:
                        break
                    threading.Event().wait(0.001)
                self.assertEqual(ledger._local_locks[key][1], 9)
                self.assertEqual(self.other(), "busy")
                self.assertEqual(len(opened), 1)
            for thread in threads:
                thread.join(30)
        self.assertEqual(len(done), 8)
        self.assertEqual(len(opened), 9)
        self.assertEqual(ledger._local_locks, {})

    def test_vanished_sidecar_is_ignored_while_main_lock_and_hardlinks_fail(self):
        real_lstat = os.lstat
        journal = self.path + "-journal"
        uid = os.getuid()

        def fake_stat(nlink):
            return os.stat_result((stat.S_IFREG | 0o600, 1, 1, nlink, uid, 0, 0, 0, 0, 0))

        def lstat_vanished_journal(target, *args, **kwargs):
            if target == journal:
                return fake_stat(0)
            return real_lstat(target, *args, **kwargs)

        with patch.object(ledger.os, "lstat", side_effect=lstat_vanished_journal):
            with ledger._sqlite_lock(self.path):
                self.assertEqual(self.other(), "busy")

        def lstat_hardlinked_journal(target, *args, **kwargs):
            if target == journal:
                return fake_stat(2)
            return real_lstat(target, *args, **kwargs)

        with patch.object(ledger.os, "lstat", side_effect=lstat_hardlinked_journal):
            with self.assertRaises(PermissionError), ledger._sqlite_lock(self.path):
                self.fail("hard-linked sidecar was accepted")

        def lstat_vanished_main(target, *args, **kwargs):
            if target == self.path:
                return fake_stat(0)
            return real_lstat(target, *args, **kwargs)

        with patch.object(ledger.os, "lstat", side_effect=lstat_vanished_main):
            with self.assertRaises(PermissionError), ledger._sqlite_lock(self.path):
                self.fail("vanished main lock database was accepted")

    def test_open_lock_db_rejects_symlinked_sidecar_before_connecting(self):
        target = os.path.join(os.path.dirname(self.path), "outside")
        with open(target, "w", encoding="utf-8"):
            pass

        def fail_connect(*_args, **_kwargs):
            self.fail("sqlite3.connect was called despite symlinked sidecar")

        for suffix in ("-journal", "-wal", "-shm"):
            sidecar = self.path + suffix
            os.symlink(target, sidecar)
            try:
                with self.assertRaises(PermissionError):
                    ledger._open_lock_db(fail_connect, self.path)
            finally:
                os.unlink(sidecar)


if __name__ == "__main__":
    unittest.main()
