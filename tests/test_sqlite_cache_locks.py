"""The CI-advisory cache, the forge cache and the merge-review-chain append take SQLite lock files the engine shares."""

import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

from tests._isolation import isolate_module, run_cli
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

    def test_the_forge_cache_save_waits_for_a_holder_of_its_sqlite_lock(self):
        path = os.path.join(self.root, ".forge-cache.json")
        forge = orch._sibling_module("orch_item_refs")
        entry = {"cached_at": "2026-01-01T00:00:00+00:00", "summary": "x"}
        holder = self.hold(path + ".lock.sqlite")
        old, orch._ledger._LOCK_DB_TIMEOUT_SECONDS = orch._ledger._LOCK_DB_TIMEOUT_SECONDS, LOCK_TIMEOUT
        self.addCleanup(setattr, orch._ledger, "_LOCK_DB_TIMEOUT_SECONDS", old)
        orch._sibling_module("orch_issue_flow")._save(orch, forge, path, "demo", entry)
        self.assertFalse(os.path.exists(path))
        holder.release()
        orch._sibling_module("orch_issue_flow")._save(orch, forge, path, "demo", entry)
        self.assertTrue(os.path.exists(path))
        self.assertFalse(os.path.exists(path + ".lock"))

    def test_no_site_takes_these_caches_with_flock(self):
        for name in ("orch_item_refs.py", "orch_issue_flow.py", "orch_landing_preflight.py"):
            text = (SCRIPTS / name).read_text(encoding="utf-8")
            self.assertNotIn('_file_lock(path + ".lock")', text, name)

    def test_board_publish_refuses_to_overwrite_the_forge_cache_lock_files(self):
        plans = os.path.join(self.root, "plans")
        os.makedirs(plans)
        Path(plans, "p.md").write_text("# Plan p\n", encoding="utf-8")
        for name in (".forge-states.json.lock", ".forge-states.json.lock.sqlite", ".forge-states.json.lock.sqlite-journal"):
            with self.subTest(name=name):
                target = os.path.join(plans, name)
                run = run_cli(SCRIPTS / "orch.py", "board", "--plans-dir", plans, "--ledger", self.ledger,
                              "--assets", os.path.join(self.root, "assets.yaml"), "--publish", target,
                              "--now", "2026-11-20T21:00:00Z", capture_output=True, text=True)
                self.assertIn("pass a writable board --publish file", run.stdout + run.stderr)
                self.assertFalse(os.path.exists(target))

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
