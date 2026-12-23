"""Where the landing locks live: SQLite opens a path of at most 504 bytes (512 less `-journal`)."""

from hashlib import sha256
import os
from pathlib import Path
import tempfile
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import orch

setUpModule = isolate_module
LIMIT = 504


def deep(root, over, part="d" * 60):
    """A directory under `root` whose path is longer than `over` bytes."""
    path = Path(root)
    while len(os.fsencode(str(path))) <= over:
        path /= part
    path.mkdir(parents=True, exist_ok=True)
    return path


def exact(root, length):
    """A directory under `root` whose path is exactly `length` bytes."""
    path = str(root)
    while length - len(os.fsencode(path)) > 62:
        path = os.path.join(path, "d" * 60)
    path = os.path.join(path, "e" * (length - len(os.fsencode(path)) - 1))
    os.makedirs(path)
    return path


class LandingLockPaths(unittest.TestCase):
    def setUp(self):
        self.base = orch._sibling_module("orch_landing_base")
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, self.root)

    def assert_lockable(self, lock):
        self.assertLessEqual(len(os.fsencode(lock)), LIMIT)
        with orch._sqlite_lock(lock):
            self.assertTrue(os.path.isfile(lock))

    def test_a_queue_lock_is_named_by_its_attempt_and_stays_beside_a_short_receipt(self):
        attempt = os.path.join(self.root, "r" * 175 + ".queue-" + "0" * 64)
        lock = self.base.queue_lock_path(attempt)
        self.assertEqual(lock, os.path.join(self.root, f"land-queue.{sha256(os.fsencode(attempt)).hexdigest()}.lock.sqlite"))
        self.assert_lockable(lock)

    def test_a_lock_path_of_504_bytes_stays_and_one_of_505_moves_up(self):
        name = len(os.path.basename(self.base.queue_lock_path(os.path.join(self.root, "r"))))
        for size, beside in ((LIMIT, True), (LIMIT + 1, False)):
            with self.subTest(bytes=size):
                directory = exact(os.path.join(self.root, str(size)), size - 1 - name)
                lock = self.base.queue_lock_path(os.path.join(directory, "r.json.queue-" + "0" * 64))
                self.assertEqual(os.path.dirname(lock) == directory, beside, lock)
                self.assert_lockable(lock)

    def test_long_paths_take_the_nearest_ancestor_that_fits_and_never_collide_there(self):
        shared = deep(self.root, LIMIT - 61 - 88)  # a lock fits here, not one level below
        first, second = (shared / (part * 60) / (part * 60) for part in "ab")
        first.mkdir(parents=True)
        second.mkdir(parents=True)
        attempts = [os.path.join(directory, "receipt.json.queue-" + "0" * 64) for directory in (first, second)]
        locks = [self.base.queue_lock_path(attempt) for attempt in attempts]
        for attempt, lock in zip(attempts, locks):
            directory = os.path.dirname(lock)
            self.assertTrue(attempt.startswith(directory + os.sep), lock)
            child = attempt[: attempt.index(os.sep, len(directory) + 1)]
            self.assertGreater(len(os.fsencode(os.path.join(child, os.path.basename(lock)))), LIMIT)
            self.assert_lockable(lock)
        self.assertEqual([os.path.dirname(lock) for lock in locks], [str(shared)] * 2)
        target = self.base.target_lock_path(os.path.join(shared, "ledger.jsonl"), "forge.example/team/example#7")
        self.assertEqual(len({*locks, target}), 3)

    def test_a_long_ledger_directory_keeps_its_target_lock_within_the_limit(self):
        ledger = os.path.join(deep(self.root, LIMIT - 60), "ledger.jsonl")
        lock = self.base.target_lock_path(ledger, "forge.example/team/example#7")
        self.assertTrue(ledger.startswith(os.path.dirname(lock) + os.sep))
        self.assertNotEqual(os.path.dirname(lock), os.path.dirname(ledger))
        self.assert_lockable(lock)

    def test_the_limit_counts_the_real_path_that_sqlite_opens(self):
        long_dir = deep(self.root, 520)
        link = os.path.join(self.root, "short")
        os.symlink(long_dir, link)
        lock = self.base.target_lock_path(os.path.join(link, "ledger.jsonl"), "forge.example/team/example#7")
        self.assertTrue(lock.startswith(self.root + os.sep) and not lock.startswith(link + os.sep), lock)
        self.assert_lockable(lock)


if __name__ == "__main__":
    unittest.main()
