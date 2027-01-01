"""`review-round` decides on a competitor's rows with at most one locked fallback (#2018, PR D)."""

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
    def competitor(self, mutate, *, fallback=False, cap=False):
        """Run `mutate` while the command waits, and collect full evidence work done under the lock."""
        lock, done, work = orch._reviews_lock, [], []

        @contextmanager
        def acquire(*args, **kwargs):
            self.assertFalse(done, "second acquisition")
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
                self.reader, "_ledger_read_result", observed("history", self.reader._ledger_read_result)), mock.patch.object(
                orch._repo_identity, "ref_rows", observed("checkout", orch._repo_identity.ref_rows)):
            yield
        self.assertTrue(done)
        expected = ["projection", "history"] if cap else ["projection", "checkout", "history"]
        self.assertEqual(work, expected if fallback else [])

    def test_concurrent_row_is_preserved(self):
        row = self.snapshot_of_competitor(lambda: self.record("competitor", self.head, result="findings"))
        with self.competitor(lambda: self.append(row), fallback=True):
            self.record("mine", self.head)
        self.assertEqual(self.rounds(), ["competitor", "mine"])

    def test_competitor_takes_the_last_slot(self):
        self.review_limit(2)
        self.record("first", self.head, result="findings")
        self.advance("second")
        row = self.snapshot_of_competitor(lambda: self.record("competitor", self.head, result="findings"))
        self.advance("third")
        with self.competitor(lambda: self.append(row), fallback=True):
            out = self.record("mine", self.head, rc=1)
        self.assertIn("review-round --cap", out)
        self.assertEqual(self.rounds(), ["first", "competitor"])

    def test_rotation_while_waiting(self):
        self.record("first", self.head, result="findings")

        def rotate():
            self.ledger.rename(self.archive)
            self.ledger.touch()

        self.advance("second")
        with self.competitor(rotate, fallback=True):
            self.record("mine", self.head)
        self.assertEqual(self.rounds(), ["first", "mine"])

    def test_cap_decides_once_on_the_competitors_decision(self):
        self.review_limit(1)
        self.record("first", self.head, result="findings")
        cap = ("review-round", "--cap", "--close-and-redesign", "--repo-dir", str(self.checkout),
               "--ref", self.ref, *self.range)
        row = self.snapshot_of_competitor(lambda: self.cli(*cap))
        with self.competitor(lambda: self.append(row), fallback=True, cap=True):
            self.cli(*cap)
        decisions = [r for r in map(json.loads, self.ledger.read_text().splitlines()) if r["event"] == "review-cap"]
        self.assertEqual(len(decisions), 1)

    def test_stable_round_replay_and_cap_prepare_once_outside(self):
        self.review_limit(1)
        for _ in range(2):
            with self.competitor(lambda: None):
                self.record("first", self.head, result="findings")
        with self.competitor(lambda: None, cap=True):
            self.cli("review-round", "--cap", "--close-and-redesign", "--repo-dir", str(self.checkout),
                     "--ref", self.ref, *self.range)
        self.assertEqual(self.rounds(), ["first"])

    def test_numeric_local_round_with_another_number_keeps_preparation(self):
        self.ref = "PR-8"
        row = self.snapshot_of_competitor(lambda: self.record("other", self.head))
        self.ref = "PR-7"
        with self.competitor(lambda: self.append(row)):
            self.record("mine", self.head)
        self.assertEqual(self.rounds(), ["other", "mine"])

    def test_policy_drift_does_not_retry_or_write(self):
        with self.competitor(lambda: self.review_limit(1)):
            out = self.record("mine", self.head, rc=1)
        self.assertIn("identity evidence changed before admission; repeat the original command", out)
        self.assertEqual(self.rounds(), [])

    def test_checkout_commit_disappears_before_use(self):
        locality = orch._sibling_module("orch_identity_locality_io")
        with self.competitor(lambda: self.enterContext(mock.patch.object(
                locality, "batch_check_present_commits", return_value=frozenset()))):
            out = self.record("mine", self.head, rc=1)
        self.assertIn("identity evidence changed before admission; repeat the original command", out)
        self.assertEqual(self.rounds(), [])

    def test_failed_write_guard_does_not_restart(self):
        original = orch._append_ledger
        calls = []

        def write(path, row, *args, **kwargs):
            calls.append(row["event"])
            self.review_limit(1)
            return original(path, row, *args, **kwargs)

        with self.competitor(lambda: None), mock.patch.object(orch, "_append_ledger", write):
            out = self.record("mine", self.head, rc=1)
        self.assertIn("identity evidence changed before admission; repeat the original command", out)
        self.assertEqual(calls, ["review-round"])
        self.assertEqual(self.rounds(), [])

    def test_head_moves_while_waiting_even_with_explicit_head(self):
        with self.competitor(lambda: self.git("commit", "--allow-empty", "-qm", "new HEAD")):
            out = self.record("mine", self.head, rc=1)
        self.assertIn("identity evidence changed before admission; repeat the original command", out)
        self.assertEqual(self.rounds(), [])

    def test_supplied_range_becomes_dirty_while_waiting(self):
        with self.competitor(lambda: (self.checkout / "index.txt").write_text("changed\n")):
            out = self.record("mine", self.head, rc=1)
        self.assertIn("identity evidence changed before admission; repeat the original command", out)
        self.assertEqual(self.rounds(), [])

    def test_second_conflict_holds_before_admission(self):
        row = self.snapshot_of_competitor(lambda: self.record("other", self.head, result="findings"))
        scan = self.scans.project_ledger_scope
        router = orch._sibling_module("orch_identity_shadow_router")

        def churn(*args, **kwargs):
            result = scan(*args, **kwargs)
            if self.locked:
                self.append(row)
            return result

        with mock.patch.object(self.scans, "project_ledger_scope", churn), mock.patch.object(
                router, "admission_hold", wraps=router.admission_hold) as admit, self.competitor(
                    lambda: self.append(row), fallback=True):
            out = self.record("mine", self.head, rc=1)
        self.assertIn("identity evidence changed before admission; repeat the original command", out)
        admit.assert_not_called()
        self.assertEqual(self.rounds(), ["other", "other"])

    def test_after_append_failure_never_retries(self):
        append = orch._append_ledger

        def fail(*args, **kwargs):
            append(*args, **kwargs)
            raise OSError("after append")

        with mock.patch.object(orch, "_append_ledger", fail), self.competitor(lambda: None):
            out = self.record("mine", self.head, rc=1)
        self.assertIn("restore ledger access", out)
        self.assertEqual(self.rounds(), ["mine"])

    def test_first_review_can_initialize_split_storage(self):
        self.ledger.unlink()
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text("preferences: {ledger: {layout: split}}\n")
        with self.competitor(lambda: None):
            self.record("mine", self.head)
        self.assertEqual(self.rounds(), ["mine"])
        self.assertTrue(Path(str(self.ledger) + ".order").read_bytes().endswith(b"S"))

    def test_adjudication_is_guarded_before_the_first_effect(self):
        from tests.test_review_adjudicate import Adjudications, SPEC

        before = self.ledger.read_bytes()
        append = orch._append_ledger

        def change_policy(*args, **kwargs):
            self.review_limit(1)
            return append(*args, **kwargs)

        with mock.patch.object(orch, "_append_ledger", change_policy), self.competitor(lambda: None):
            out = Adjudications.report(self, spec=SPEC, rc=1)
        self.assertIn("identity evidence changed before admission", out)
        self.assertEqual(self.ledger.read_bytes(), before)
