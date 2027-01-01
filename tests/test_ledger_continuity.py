"""Ledger rows that arrive around a prepared read, compared with a fresh read of the final ledger."""

import json
from contextlib import contextmanager
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module
PHASES = ("before the projection", "after the projection", "while waiting")


class LedgerContinuity(ReceiptFixture):
    cli_runner = staticmethod(run_orch_in_process)

    def setUp(self):
        super().setUp()
        self.scope()
        self.initial = self.ledger.read_bytes()

    def restore(self):
        for path in self.root.glob("ledger.jsonl.archive-*"):
            path.unlink()
        self.ledger.write_bytes(self.initial)

    def append(self, ref="PR-900", **fields):
        row = dict(event="dispatch-check", repo="example", ref=ref, result="ok") | fields
        with self.ledger.open("a") as ledger:
            ledger.write(json.dumps(row) + "\n")

    def append_relevant(self, run="worker"):
        self.append(self.ref, worker_run=run)

    def rotate(self):
        number = len(list(self.root.glob("ledger.jsonl.archive-*"))) + 1
        self.ledger.rename(f"{self.ledger}.archive-{number:016d}")

    def stored(self):
        return [row for _, row in orch._ledger.backend(str(self.ledger)).iter_entries(strict=True)]

    @contextmanager
    def racing(self, actions):
        """Run each action once at its phase. Yield whether each projection held the reviews lock."""
        io = orch._sibling_module("orch_identity_scope_io")
        project, lock = io.project_ledger_scope, orch._reviews_lock
        pending, projections, locked = dict(actions), [], [False]

        def reach(phase):
            if action := pending.pop(phase, None):
                action()

        def scan(*args, **kwargs):
            projections.append(locked[0])
            reach(PHASES[0])
            result = project(*args, **kwargs)
            reach(PHASES[1])
            return result

        @contextmanager
        def acquire(*args, **kwargs):
            reach(PHASES[2])
            with lock(*args, **kwargs) as hold:
                locked[0] = True
                try:
                    yield hold
                finally:
                    locked[0] = False

        with mock.patch.object(io, "project_ledger_scope", scan), mock.patch.object(orch, "_reviews_lock", acquire):
            yield projections
        self.assertFalse(pending)

    def assert_race(self, actions, projections):
        self.restore()
        with self.racing(actions) as seen:
            out = self.scope()
        self.assertEqual(seen, projections)
        rows = self.stored()
        self.assertEqual(out, self.scope())
        self.assertEqual(self.stored(), rows)

    def foreign(self, kind):
        def change():
            if kind != "rotation":
                self.append("PR-901")
            if kind != "append":
                self.rotate()
                self.append("PR-902")
        return change

    def test_unrelated_rows_keep_the_preparation(self):
        for phase in PHASES:
            for kind in ("append", "rotation", "append and rotation"):
                with self.subTest(phase=phase, kind=kind):
                    self.assert_race({phase: self.foreign(kind)}, [False])

    def test_a_later_duplicate_of_a_read_row_prepares_again(self):
        self.assert_race({PHASES[0]: self.append, PHASES[2]: self.append}, [False, True])

    def test_relevant_rows_on_either_side_of_a_rotation_prepare_again(self):
        def archived():
            self.append_relevant()
            self.rotate()
            self.append()

        def active():
            self.append()
            self.rotate()
            self.append_relevant()

        for change in (archived, active):
            with self.subTest(change=change.__name__):
                self.assert_race({PHASES[2]: change}, [False, True])

    def test_two_rotations_prepare_again(self):
        def twice():
            self.foreign("rotation")()
            self.foreign("rotation")()

        self.assert_race({PHASES[2]: twice}, [False, True])

    def test_a_relevant_row_before_the_wait_prepares_again_outside_the_lock(self):
        self.assert_race({PHASES[1]: self.append_relevant}, [False, False])

    def test_a_second_relevant_row_holds_without_writing(self):
        self.restore()
        changed = []

        def second():
            self.append_relevant("other-worker")
            changed.append(self.ledger.read_bytes())

        with self.racing({PHASES[1]: self.append_relevant, PHASES[2]: second}) as seen:
            out = self.cli("scope", "--repo", str(self.checkout), *self.range, "--ref", self.ref,
                           "--author", "pool-a:engine-a@high", "--author-role", "orchestrator", rc=1)
        self.assertEqual(seen, [False, False])
        self.assertIn("identity evidence changed; rerun", out)
        self.assertEqual(self.ledger.read_bytes(), changed[0])

    def rewritten(self, *, tail):
        """Put a receipt by another author over a row of the same length, in the same file."""
        receipt = self.initial.splitlines(keepends=True)[-1]
        row = json.dumps({"event": "usage", "note": ""}).encode()
        filler = row[:-2] + b"x" * (len(receipt) - len(row) - 1) + row[-2:] + b"\n"
        self.assertEqual(len(filler), len(receipt))
        self.restore()
        self.ledger.write_bytes(filler)

        def rewrite():
            with self.ledger.open("r+b") as ledger:
                ledger.write(receipt)
            if tail:
                self.append()

        return rewrite

    def test_a_rewritten_prefix_never_admits_a_second_author(self):
        for phase in PHASES:
            for tail in (False, True):
                with self.subTest(phase=phase, tail=tail):
                    with self.racing({phase: self.rewritten(tail=tail)}):
                        out = self.cli("scope", "--repo", str(self.checkout), *self.range, "--ref", self.ref,
                                       "--author", "pool-a:engine-z@high", "--author-role", "orchestrator", rc=1)
                    self.assertIn("author", out)
                    models = {row["model"] for row in self.stored() if row["event"] == "implementation"}
                    self.assertEqual(models, {"engine-a"})
