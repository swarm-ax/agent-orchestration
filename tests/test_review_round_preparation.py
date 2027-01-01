"""`review-round` decides on a competitor's rows without rebuilding evidence under the reviews lock (#2018, PR D)."""

from contextlib import contextmanager
import json
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class ReviewRoundPreparation(ReceiptFixture):
    cli_runner = staticmethod(run_orch_in_process)

    def setUp(self):
        super().setUp()
        self.reader = orch._sibling_module("orch_selection_history")
        self.scans = orch._sibling_module("orch_identity_scope_io")
        self.archive = Path(str(self.ledger) + ".archive-0000000000000001")
        self.locked = False
        self.scope()

    def rounds(self):
        return [r["run_id"] for _, r in orch._ledger.backend(str(self.ledger)).iter_entries(strict=True)
                if r.get("event") == "review-round"]

    def snapshot_of_competitor(self, command):
        """Ledger bytes that a competing command appends, produced by the command itself."""
        before = self.ledger.read_bytes()
        command()
        added = self.ledger.read_bytes()[len(before):]
        self.ledger.write_bytes(before)
        return added

    def append(self, data):
        with self.ledger.open("ab") as stream:
            stream.write(data)

    @contextmanager
    def competitor(self, mutate):
        """Run `mutate` while the command waits, and collect full evidence work done under the lock."""
        lock, done, work = orch._reviews_lock, [], []

        @contextmanager
        def acquire(*args, **kwargs):
            if not done:
                done.append(True)
                mutate()
            with lock(*args, **kwargs) as hold:
                self.locked = hold is None
                try:
                    yield hold
                finally:
                    self.locked = False

        def observed(name, function):
            def call(*args, **kwargs):
                if self.locked:
                    work.append(name)
                return function(*args, **kwargs)
            return call

        with mock.patch.object(orch, "_reviews_lock", acquire), mock.patch.object(
                self.scans, "project_ledger_scope", observed("projection", self.scans.project_ledger_scope)), mock.patch.object(
                self.reader, "_ledger_read_result", observed("history", self.reader._ledger_read_result)):
            yield
        self.assertTrue(done)
        self.assertEqual(work, [], "evidence was rebuilt under the reviews lock")

    def test_concurrent_row_is_preserved(self):
        row = self.snapshot_of_competitor(lambda: self.record("competitor", self.head, result="findings"))
        with self.competitor(lambda: self.append(row)):
            self.record("mine", self.head)
        self.assertEqual(self.rounds(), ["competitor", "mine"])

    def test_competitor_takes_the_last_slot(self):
        self.review_limit(2)
        self.record("first", self.head, result="findings")
        self.advance("second")
        row = self.snapshot_of_competitor(lambda: self.record("competitor", self.head, result="findings"))
        self.advance("third")
        with self.competitor(lambda: self.append(row)):
            out = self.record("mine", self.head, rc=1)
        self.assertIn("review-round --cap", out)
        self.assertEqual(self.rounds(), ["first", "competitor"])

    def test_rotation_while_waiting(self):
        self.record("first", self.head, result="findings")

        def rotate():
            self.ledger.rename(self.archive)
            self.ledger.touch()

        self.advance("second")
        with self.competitor(rotate):
            self.record("mine", self.head)
        self.assertEqual(self.rounds(), ["first", "mine"])

    def test_cap_decides_once_on_the_competitors_decision(self):
        self.review_limit(1)
        self.record("first", self.head, result="findings")
        cap = ("review-round", "--cap", "--close-and-redesign", "--repo-dir", str(self.checkout),
               "--ref", self.ref, *self.range)
        row = self.snapshot_of_competitor(lambda: self.cli(*cap))
        with self.competitor(lambda: self.append(row)):
            self.cli(*cap)
        decisions = [r for r in map(json.loads, self.ledger.read_text().splitlines()) if r["event"] == "review-cap"]
        self.assertEqual(len(decisions), 1)
