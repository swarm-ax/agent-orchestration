"""The gate index lock: one SQLite lock file per ledger's `.gates.json`, shared with the engine."""

from hashlib import sha256
import errno
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from tests._isolation import isolate_module
from tests._landing_lock_holder import LOCK_TIMEOUT, SCRIPTS, _HOLD
from tests._orch_test_support import orch
from tests.test_landing_lock_paths import LIMIT, exact

setUpModule = isolate_module
SUFFIX = ".gates.json.lock.sqlite"
MODULE = orch._gate_state_module
_WORKER = """import sys
sys.path.insert(0, sys.argv[1])
import orch
module = orch._gate_state_module
path, who, count = sys.argv[2], sys.argv[3], int(sys.argv[4])
for n in range(count):
    with module._gate_state(orch, path, create=True) as state:
        key = f"land-check:demo/item-{who}{n:023x}"
        state[key] = {"gate": "land-check", "ref": f"demo/item-{who}{n:023x}", "reason": "review-required",
                      "inputs": None, "grants": {}, "followups": []}
"""


class GatesLockPaths(unittest.TestCase):
    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, self.root)

    def lock(self, ledger):
        return MODULE._gate_lock_path(orch, os.path.realpath(ledger) + ".gates.json")

    def hashed(self, ledger):
        return f"gates.{sha256(os.fsencode(os.path.realpath(ledger) + '.gates.json').lower()).hexdigest()}.lock.sqlite"

    def test_the_lock_is_the_index_path_with_its_suffix(self):
        ledger = os.path.join(self.root, "ledger.jsonl")
        self.assertEqual(self.lock(ledger), ledger + SUFFIX)
        with orch._sqlite_lock(self.lock(ledger)):
            self.assertEqual(os.stat(self.lock(ledger)).st_mode & 0o777, 0o600)

    def test_a_name_whose_journal_passes_255_bytes_takes_a_hashed_name_beside_the_ledger(self):
        for size, beside in ((224, True), (225, False)):
            with self.subTest(name=size):
                ledger = os.path.join(self.root, "l" * size)
                lock = self.lock(ledger)
                self.assertEqual(lock, ledger + SUFFIX if beside else os.path.join(self.root, self.hashed(ledger)))
                with orch._sqlite_lock(lock):
                    pass

    def test_two_spellings_of_one_long_ledger_take_one_lock_where_the_filesystem_ignores_case(self):
        for first, second in (("l" * 100 + "e" * 130, "L" * 100 + "E" * 130), ("d" * 100 + "E" * 130, "D" * 100 + "e" * 130)):
            with self.subTest(name=first):
                self.assertEqual(self.lock(os.path.join(self.root, first)), self.lock(os.path.join(self.root, second)))

    def test_a_lock_path_of_504_bytes_stays_and_one_of_505_moves_to_the_nearest_ancestor(self):
        for size, beside in ((LIMIT, True), (LIMIT + 1, False)):
            with self.subTest(bytes=size):
                directory = exact(os.path.join(self.root, str(size)), size - len(SUFFIX) - len("/ledger.jsonl"))
                ledger = os.path.join(directory, "ledger.jsonl")
                lock = self.lock(ledger)
                self.assertEqual(lock, ledger + SUFFIX) if beside else self.assertEqual(os.path.basename(lock), self.hashed(ledger))
                self.assertLessEqual(len(os.fsencode(lock)), LIMIT)
                with orch._sqlite_lock(lock):
                    pass

    def test_no_site_spells_the_flock_file(self):
        for path in sorted(SCRIPTS.glob("*.py")):
            self.assertNotIn('.gates.json.lock"', path.read_text(encoding="utf-8"), path.name)
            self.assertNotIn('index + ".lock"', path.read_text(encoding="utf-8"), path.name)


class GatesLockExcludes(unittest.TestCase):
    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, self.root)
        self.ledger = os.path.join(self.root, "ledger.jsonl")
        self.lock = self.ledger + SUFFIX

    def test_a_gate_pass_waits_while_another_process_holds_the_lock_file(self):
        with (subprocess.Popen([sys.executable, "-c", _HOLD, str(SCRIPTS), self.lock], stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, text=True) as holder,
              mock.patch.object(orch._ledger, "_LOCK_DB_TIMEOUT_SECONDS", LOCK_TIMEOUT)):
            try:
                self.assertEqual(holder.stdout.readline(), "held\n")
                with self.assertRaises(OSError) as raised:
                    with MODULE._gate_state(orch, self.ledger, create=True):
                        self.fail("the gate index was opened under another holder's lock")
                self.assertEqual(raised.exception.errno, errno.EIO)
            finally:
                holder.stdin.close()
        with MODULE._gate_state(orch, self.ledger, create=True) as state:
            self.assertEqual(state, {})

    def test_a_held_lock_file_blocks_a_second_holder_inside_the_state(self):
        with MODULE._gate_state(orch, self.ledger, create=True):
            with orch._sqlite_lock(self.lock, blocking=False) as acquired:
                self.assertIs(acquired, False)

    def test_an_emptied_state_removes_the_index_and_keeps_the_lock_file(self):
        index = Path(self.ledger + ".gates.json")
        entry = {"gate": "land-check", "ref": "demo/item-" + "a" * 24, "reason": "review-required",
                 "inputs": None, "grants": {}, "followups": []}
        with MODULE._gate_state(orch, self.ledger, create=True) as state:
            state[f"land-check:{entry['ref']}"] = entry
        self.assertTrue(index.exists())
        with MODULE._gate_state(orch, self.ledger) as state:
            state.clear()
        self.assertFalse(index.exists())
        self.assertTrue(Path(self.lock).exists())
        self.assertEqual(os.stat(self.lock).st_mode & 0o777, 0o600)

    def test_rewrites_under_contention_lose_nothing(self):
        workers = [subprocess.Popen([sys.executable, "-c", _WORKER, str(SCRIPTS), self.ledger, who, "25"])
                   for who in "abcd"]
        for worker in workers:
            self.assertEqual(worker.wait(timeout=120), 0)
        with MODULE._gate_state(orch, self.ledger) as state:
            self.assertEqual(len(state), 100)


if __name__ == "__main__":
    unittest.main()
