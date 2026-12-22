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

    def test_a_busy_lock_times_out_as_an_access_error(self):
        with ledger._sqlite_lock(self.path), patch.object(ledger, "_LOCK_DB_TIMEOUT_SECONDS", 0.02):
            with self.assertRaises(OSError), ledger._sqlite_lock(self.path):
                self.fail("the lock was granted twice")


if __name__ == "__main__":
    unittest.main()
