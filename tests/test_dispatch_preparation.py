"""Exercise competing tracked dispatches against the same receipt and review budget."""

import json
import unittest
from contextlib import contextmanager
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class DispatchPreparation(ReceiptFixture, unittest.TestCase):
    cli_runner = staticmethod(run_orch_in_process)

    def setUp(self):
        super().setUp()
        self.review_limit(1)
        self.scope()
        self.common = ["--repo-dir", str(self.checkout), "--ref", self.ref]
        self.observed = self.root / "observed.json"

    def select(self, name="pick", final=False):
        self.cli("select", "--role", "reviewer", *self.common, "--run-id", name, "--implementer", "engine-a",
                 "--complexity", "hard", "--risk", "high", "--available", "pool-b:engine-b",
                 *(["--final-review", *self.range] if final else []))

    def dispatch(self, name="pick", run="worker", final=False, effort="high", rc=0):
        self.observed.write_text(json.dumps(dict(run=run, provider="pool-b", model="engine-b",
                                                 effort=effort, service_tier="default")))
        return self.cli("dispatch-check", *self.common, "--selection", name, "--observed", "observed.json",
                        *(["--final-review", *self.range] if final else []), rc=rc)

    def rows(self, event):
        return [row for row in map(json.loads, self.ledger.read_text().splitlines()) if row["event"] == event]

    @contextmanager
    def barrier(self, write):
        original = orch._reviews_lock
        calls = []

        @contextmanager
        def acquire(path):
            calls.append(path)
            self.assertEqual(len(calls), 1)
            write()
            with original(path) as hold:
                yield hold

        with mock.patch.object(orch, "_reviews_lock", acquire):
            yield
        self.assertEqual(len(calls), 1)

    def winner(self, action):
        before = self.ledger.read_bytes()
        action()
        after = self.ledger.read_bytes()
        self.assertTrue(after.startswith(before))
        self.ledger.write_bytes(before)

        def append():
            with self.ledger.open("ab") as ledger:
                ledger.write(after[len(before):])

        return self.barrier(append)

    def test_final_claim_and_binding_go_to_one_worker(self):
        self.record("ordinary", self.head, result="findings")
        self.cli("review-round", "--cap", *self.common, *self.range)
        self.select("first", final=True)
        self.select("second", final=True)
        with self.winner(lambda: self.dispatch("first", "winner", final=True)):
            self.dispatch("second", "loser", final=True, rc=3)
        self.dispatch("first", "winner", final=True)
        for event in ("select", "review-cap"):
            self.assertEqual([r["worker_run"] for r in self.rows(event) if r.get("worker_run")], ["winner"])

    def test_last_review_slot_consumed_while_waiting(self):
        self.select()
        with self.winner(lambda: self.record("last", self.head, result="findings")):
            self.assertIn("review-round --cap", self.dispatch(rc=3))
        self.assertEqual([r["run_id"] for r in self.rows("review-round")], ["last"])
        self.assertFalse(self.rows("select"))
        self.assertFalse(self.rows("dispatch-check"))

    def test_concurrent_binding_supersedes_negative_lookup(self):
        self.select()
        with self.winner(lambda: self.dispatch(run="winner")):
            self.dispatch(run="loser", rc=1)
        self.assertEqual([r["worker_run"] for r in self.rows("select")], ["winner"])
        self.assertEqual([r["run_id"] for r in self.rows("dispatch-check")], ["winner"])

    def test_observation_and_mismatch_gate_once_after_rebuild(self):
        self.select()
        module = orch._sibling_module("orch_dispatch_check")
        cap = orch._sibling_module("orch_review_cap")
        before = len(self.rows("gate"))
        with mock.patch.object(module, "_check_dispatch", wraps=module._check_dispatch) as check, \
                mock.patch.object(cap, "prepare_history", wraps=cap.prepare_history) as prepare, \
                self.barrier(lambda: self.ledger.write_bytes(self.ledger.read_bytes())):
            self.dispatch(effort="low", rc=3)
        self.assertEqual(prepare.call_count, 2)
        check.assert_called_once()
        self.assertEqual(len(self.rows("gate")), before + 1)
        self.assertEqual(len(self.rows("dispatch-check")), 1)
        self.assertFalse(self.rows("select"))

    def test_observation_is_read_once_before_the_lock(self):
        self.select()
        with self.barrier(lambda: self.observed.write_text("{}")):
            self.dispatch()
        self.assertEqual([r["worker_run"] for r in self.rows("select")], ["worker"])
