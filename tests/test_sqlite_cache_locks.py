"""The CI-advisory cache and the merge-review-chain append take SQLite lock files the engine shares."""

import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from tests._isolation import isolate_module
from tests._landing_lock_holder import LOCK_TIMEOUT, SCRIPTS, _HOLD
from tests._orch_test_support import orch

setUpModule = isolate_module
_CHAIN = """import sys
sys.path.insert(0, sys.argv[1])
from types import SimpleNamespace
import orch
base = orch._sibling_module("orch_landing_base")
policy = SimpleNamespace(ledger_path=sys.argv[2], ref="r", repo="demo", now=orch.get_now(None))
evidence = SimpleNamespace(chain=None, head=None)
decision = SimpleNamespace(attempt=None)
a = SimpleNamespace(_landing_evidence_revision=None)
base.append_merge_chain_checked(orch, a, policy, None, decision, evidence)
print("done", flush=True)
"""


class Holder:
    def __init__(self, lock):
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-B", "-c", _HOLD, str(SCRIPTS), lock],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.process.stdout.readline()

    def release(self):
        self.process.stdin.close()
        self.process.wait()


class CacheLocks(unittest.TestCase):
    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, self.root)
        self.ledger = os.path.join(self.root, "ledger.jsonl")
        self.holders = []
        self.addCleanup(lambda: [holder.release() for holder in self.holders if holder.process.poll() is None])

    def hold(self, lock):
        holder = Holder(lock)
        self.holders.append(holder)
        return holder

    def test_the_advisory_cache_waits_for_a_holder_of_its_sqlite_lock_and_then_records(self):
        path = os.path.realpath(self.ledger) + ".ci-advisories.json"
        state, advisories = {"target": "demo#1", "head": "abc"}, {"map CI check 'Build'": "fix it"}
        holder = self.hold(path + ".lock.sqlite")
        old, orch._ledger._LOCK_DB_TIMEOUT_SECONDS = orch._ledger._LOCK_DB_TIMEOUT_SECONDS, LOCK_TIMEOUT
        self.addCleanup(setattr, orch._ledger, "_LOCK_DB_TIMEOUT_SECONDS", old)
        busy = orch._sibling_module("orch_landing_preflight")._new_forge_ci_advisories(orch, self.ledger, state, advisories)
        self.assertEqual(busy, list(advisories))  # a held lock gives up as an unwritable cache does
        self.assertFalse(os.path.exists(path))
        holder.release()
        orch._sibling_module("orch_landing_preflight")._new_forge_ci_advisories(orch, self.ledger, state, advisories)
        self.assertTrue(os.path.exists(path))
        self.assertFalse(os.path.exists(path + ".lock"), "the flock file is no longer the lock")

    def test_the_advisory_cache_does_not_spell_the_flock_file(self):
        self.assertNotIn('_file_lock(path + ".lock")', (SCRIPTS / "orch_landing_preflight.py").read_text(encoding="utf-8"))

    def test_the_merge_chain_append_waits_for_the_reviews_lock_holder(self):
        lock = orch._sibling_module("orch_landing_base").reviews_lock_path(self.ledger)
        Path(self.ledger).write_text("", encoding="utf-8")
        holder = self.hold(lock)
        child = subprocess.Popen([sys.executable, "-I", "-B", "-c", _CHAIN, str(SCRIPTS), self.ledger],
                                 stdout=subprocess.PIPE, text=True)
        self.addCleanup(child.kill)
        time.sleep(1.0)
        self.assertIsNone(child.poll(), "the append ran while another process held the reviews lock")
        holder.release()
        self.assertEqual(child.communicate(timeout=30)[0], "done\n")
        self.assertEqual(child.returncode, 0)


if __name__ == "__main__":
    unittest.main()
