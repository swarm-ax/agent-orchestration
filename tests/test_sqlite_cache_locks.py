"""The CI-advisory cache and the merge-review-chain append take SQLite lock files the engine shares."""

import json
import os
import select
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module
from tests._landing_lock_holder import SCRIPTS, _HOLD
from tests._orch_test_support import orch

setUpModule = isolate_module
_CHAIN = """import contextlib, sys
sys.path.insert(0, sys.argv[1])
from types import SimpleNamespace
import orch
real = orch._sqlite_lock

@contextlib.contextmanager
def spy(path, *, blocking=True):
    with real(path, blocking=blocking) as got:
        if got is False:
            print("waiting", flush=True)
        yield got

orch._sqlite_lock = spy
base = orch._sibling_module("orch_landing_base")
policy = SimpleNamespace(ledger_path=sys.argv[2], ref="r", repo="demo", now=orch.get_now(None))
evidence = SimpleNamespace(chain={"merges": ["abc"]}, head="h")
decision = SimpleNamespace(attempt=None)
a = SimpleNamespace(_landing_evidence_revision=None)
gate = SimpleNamespace(defer_reminder=lambda *args: None)
base.append_merge_chain_checked(orch, a, policy, gate, decision, evidence)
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

    def test_a_busy_advisory_cache_prints_without_waiting_or_recording_and_a_free_one_records(self):
        path = os.path.realpath(self.ledger) + ".ci-advisories.json"
        self.enterContext(mock.patch.object(orch, "_FULL", False))  # another test in the shard may leave --full on
        state, advisories = {"target": "demo#1", "head": "abc"}, {"map CI check 'Build'": "fix it"}
        preflight = orch._sibling_module("orch_landing_preflight")
        holder = self.hold(path + ".lock.sqlite")
        started = time.monotonic()
        busy = preflight._new_forge_ci_advisories(orch, self.ledger, state, advisories)
        self.assertLess(time.monotonic() - started, 5, "the cache waited for its lock")
        self.assertEqual(busy, list(advisories))
        self.assertFalse(os.path.exists(path))
        holder.release()
        self.assertEqual(preflight._new_forge_ci_advisories(orch, self.ledger, state, advisories), list(advisories))
        self.assertTrue(os.path.exists(path))
        self.assertEqual(preflight._new_forge_ci_advisories(orch, self.ledger, state, advisories), [])
        self.assertFalse(os.path.exists(path + ".lock"), "the flock file is no longer the lock")

    def test_the_advisory_cache_does_not_spell_the_flock_file(self):
        self.assertNotIn('_file_lock(path + ".lock")', (SCRIPTS / "orch_landing_preflight.py").read_text(encoding="utf-8"))

    def test_the_merge_chain_append_waits_for_the_reviews_lock_holder_and_then_appends_one_row(self):
        lock = orch._sibling_module("orch_landing_base").reviews_lock_path(self.ledger)
        Path(self.ledger).write_text("", encoding="utf-8")
        holder = self.hold(lock)
        child = subprocess.Popen([sys.executable, "-I", "-B", "-c", _CHAIN, str(SCRIPTS), self.ledger],
                                 stdout=subprocess.PIPE, text=True)
        self.addCleanup(child.kill)
        ready, _, _ = select.select([child.stdout], [], [], 30)
        self.assertTrue(ready and child.stdout.readline() == "waiting\n", "the append never found the reviews lock busy")
        self.assertEqual(Path(self.ledger).read_text(encoding="utf-8"), "", "the append wrote while the lock was held")
        holder.release()
        self.assertEqual(child.communicate(timeout=30)[0], "done\n")
        rows = [json.loads(line) for line in Path(self.ledger).read_text(encoding="utf-8").splitlines()]
        self.assertEqual([row["event"] for row in rows], ["merge-review-chain"])


if __name__ == "__main__":
    unittest.main()
