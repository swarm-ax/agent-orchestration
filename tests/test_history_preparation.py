"""Review history prepared before the reviews lock matches the read made under it."""

from argparse import Namespace
from contextlib import contextmanager, redirect_stdout
import io
import json
import os
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module

HEAVY = ("_archive_summary", "_summarize", "_ledger_read_result")


def review(run, ref="PR-7", result="findings", **extra):
    return dict(event="review-round", repo="example", ref=ref, run_id=run, result=result,
                finding_classes={"security": 1}, **extra)


class HistoryPreparation(ReceiptFixture):
    def setUp(self):
        super().setUp()
        self.enterContext(mock.patch.dict(os.environ, self.env))
        self.assets_path = self.env["AGENT_ORCHESTRATION_ASSETS"]
        self.path = str(self.ledger)
        self.archive = Path(self.path + ".archive-0000000000000001")
        self.order = Path(self.path + ".order")
        self.usage = Path(self.path + ".usage.jsonl")
        self.cap = orch._sibling_module("orch_review_cap")
        self.admission = orch._sibling_module("orch_identity_admission")
        self.router = orch._sibling_module("orch_identity_shadow_router")
        self.reader = orch._sibling_module("orch_selection_history")
        self.scans = orch._sibling_module("orch_identity_scope_io")
        self.locked = False
        self.write(review("r1"), review("r2", ref="#7"), review("other", ref="PR-8"))

    def write(self, *rows, path=None):
        with open(path or self.ledger, "a", encoding="utf-8") as stream:
            stream.write("".join(json.dumps(row) + "\n" for row in rows))

    def cold(self):
        for cache in self.root.glob("ledger.jsonl*cache.json"):
            cache.unlink()

    def assets(self):
        return orch._assets_at(self.assets_path)

    @contextmanager
    def command(self):
        args = Namespace(cmd="dispatch-check", ref="PR-7", repo=None, repo_dir=str(self.checkout),
                         ledger=self.path, assets=self.assets_path, catalog=str(self.catalog))
        with orch._refs.change_input(orch, args):
            yield orch._refs.current_change()

    def read(self):
        """The order every consumer uses: the admission hold, then the history."""
        if hold := self.router.admission_hold(orch, repo="example", path=self.path, reader="cap"):
            return hold
        snapshots = []
        rounds, decision, final = self.cap.history(
            orch, self.path, "example", "PR-7", self.assets(), snapshots=snapshots)
        return rounds, decision, final, snapshots

    def diagnostics(self, change):
        state = self.router._state(change)
        return (list(change.differences), set(change.source_observations), list(state.mismatches), list(state.errors))

    def frozen(self):
        """The read as it runs today, under the lock, from a cold cache."""
        self.cold()
        output = io.StringIO()
        with redirect_stdout(output), self.command() as change:
            result = self.read()
            return result, output.getvalue(), self.diagnostics(change)

    @contextmanager
    def prepared(self, change, *, mutate=None, repeat=False, invalidates=None, calls=1):
        """The consumer seam, with a competitor that runs while the command waits for the lock."""
        self.attempts = 0
        lock = orch._reviews_lock

        def prepare():
            self.assertFalse(self.locked)
            self.attempts += 1
            self.router.configure_context(
                orch, base=self.base, head=self.head, repo_dir=str(self.checkout), assets_path=self.assets_path)
            self.cap.prepare_history(orch, self.path, "example", "PR-7", self.assets())

        def reset():
            change._scope_state = None
            change.source_requests.clear()
            vars(change).pop("corrections", None)
            vars(change).pop("remotes", None)

        @contextmanager
        def acquire(*args, **kwargs):
            if mutate and (repeat or self.attempts == 1):
                mutate()
            with lock(*args, **kwargs) as hold:
                self.locked = True
                try:
                    yield hold
                finally:
                    self.locked = False

        def guarded(function):
            def call(*args, **kwargs):
                self.assertFalse(self.locked, "full history work under the reviews lock")
                return function(*args, **kwargs)
            return call

        patches = [mock.patch.object(self.reader, name, guarded(getattr(self.reader, name))) for name in HEAVY]
        patches.append(mock.patch.object(self.scans, "project_ledger_scope", guarded(self.scans.project_ledger_scope)))
        patches.append(mock.patch.object(orch._refs, "shadow_match", guarded(orch._refs.shadow_match)))
        with mock.patch.object(orch, "_reviews_lock", acquire):
            for patch in patches:
                patch.start()
                self.addCleanup(patch.stop)
            try:
                with self.admission.prepared_lock(orch, self.path, inputs=lambda: True, prepare=prepare,
                                                  reset=reset, retry="rerun it", invalidates=invalidates):
                    yield
            finally:
                for patch in reversed(patches):
                    patch.stop()

    def run_prepared(self, **kwargs):
        output = io.StringIO()
        with redirect_stdout(output), self.command() as change, self.prepared(change, **kwargs):
            result = self.read()
            self.assertEqual(self.read(), result)
        return result, output.getvalue(), self.diagnostics(change)

    def assert_parity(self, actual, expected=None):
        expected = expected or self.frozen()
        self.assertEqual(actual[0], expected[0])
        self.assertEqual(actual[1], expected[1])
        self.assertEqual(actual[2], expected[2])

    def test_cold_and_warm_match_the_read_under_the_lock(self):
        expected = self.frozen()
        self.assertTrue(expected[1] or expected[2][0], "the fixture must produce a diagnostic")
        for cache in ("cold", "warm"):
            with self.subTest(cache=cache):
                if cache == "cold":
                    self.cold()
                self.assert_parity(self.run_prepared(), expected)
                self.assertEqual(self.attempts, 1)

    def test_rotation_while_waiting_prepares_again(self):
        self.review_limit(9)

        def rotate():
            self.ledger.rename(self.archive)
            self.write(review("r3"))

        actual = self.run_prepared(mutate=rotate)
        self.assertEqual(self.attempts, 2)
        self.assertEqual([row["run_id"] for row in actual[0][0]], ["r1", "r3"])
        self.assert_parity(actual)

    def test_ordered_mode_never_accepts_a_tail(self):
        self.order.write_bytes(b"S")
        self.usage.write_bytes(b"")
        self.assert_parity(self.run_prepared())
        actual = self.run_prepared(mutate=lambda: self.write({"event": "usage"}, path=self.usage),
                                   invalidates=lambda row: False)
        self.assertEqual(self.attempts, 2)
        self.assert_parity(actual)

    def ranking(self):
        return list(self.reader.ranking_rows(orch, self.path, strict=True))

    def test_rows_no_consumer_reads_keep_the_attempt(self):
        cleared = ({"event": "usage"}, {"event": "gate", "ref": "PR-7"}, {"event": "usage", "repo": "example"})
        for row in cleared:
            with self.subTest(row=row):
                actual = self.run_prepared(mutate=lambda row=row: self.write(row), repeat=True)
                self.assertEqual(self.attempts, 1)
                self.assert_parity(actual)

    def test_another_project_is_cleared_only_in_a_ledger_that_already_names_one(self):
        row = {"event": "usage", "repo": "another"}
        self.assert_parity(self.run_prepared(mutate=lambda: self.write(row)))
        self.assertEqual(self.attempts, 2)
        self.write(dict(review("elsewhere", ref="PR-1"), repo="another"))
        actual = self.run_prepared(mutate=lambda: self.write(row), repeat=True)
        self.assertEqual(self.attempts, 1)
        self.assert_parity(actual)

    def test_a_cleared_tail_leaves_ranking_rows_as_a_fresh_read(self):
        with self.command() as change, self.prepared(change, mutate=lambda: self.write({"event": "usage"})):
            prepared = list(self.reader.ranking_rows(orch, self.path, strict=True))
        self.assertEqual((self.attempts, prepared), (1, self.ranking()))

    def test_rows_a_consumer_can_read_prepare_again(self):
        original = self.ledger.read_bytes()
        for row in ({"event": "quota-sample"}, {"event": "usage", "head": "a" * 40}, {"event": "friction"},
                    {"event": "review-round", "repo": "another", "ref": "PR-1", "run_id": "x"},
                    {"event": "dispatch", "repo": "another"}):
            with self.subTest(row=row):
                self.ledger.write_bytes(original)
                self.run_prepared(mutate=lambda row=row: self.write(row))
                self.assertEqual(self.attempts, 2)

    def test_a_caller_filter_still_applies_to_cleared_rows(self):
        actual = self.run_prepared(mutate=lambda: self.write({"event": "usage"}), invalidates=lambda row: True)
        self.assertEqual(self.attempts, 2)
        self.assert_parity(actual)

    def test_concurrent_competitor_is_seen(self):
        cap = dict(event="review-cap", repo="example", ref="PR-7", decision="close-and-redesign",
                   ts="2026-01-01T00:00:00+00:00")
        actual = self.run_prepared(mutate=lambda: self.write(cap))
        self.assertEqual(self.attempts, 2)
        self.assertEqual(actual[0][1]["decision"], "close-and-redesign")
        self.assert_parity(actual)

    def test_malformed_tail_keeps_the_first_diagnostic(self):
        def append():
            with self.ledger.open("ab") as stream:
                stream.write(b'{"event":\n')

        actual = self.run_prepared(mutate=append)
        expected = self.frozen()
        self.assertIn("repair malformed review ledger row", expected[0])
        self.assert_parity(actual, expected)

    def test_churn_exhausts_without_output_and_leaves_the_original_read(self):
        output = io.StringIO()
        with redirect_stdout(output), self.command() as change:
            with self.assertRaisesRegex(ValueError, "rerun it"):
                with self.prepared(change, mutate=lambda: self.write({"event": "quota-sample"}), repeat=True):
                    self.fail("an unstable ledger must not be accepted")
            self.assertEqual((self.attempts, output.getvalue(), change.prepared_history), (8, "", None))
            change._scope_state = None
            with orch._reviews_lock(self.path):
                original = self.read()
        self.assertEqual(original, self.frozen()[0])

    def test_nested_strict_reads_use_the_prepared_rows(self):
        with self.command() as change, self.prepared(change):
            rows = self.reader.ranking_rows(orch, self.path, strict=True)
            self.assertIs(self.reader.ranking_rows(orch, self.path, strict=True), rows)
            self.assertEqual([row["run_id"] for _, row in rows], ["r1", "r2", "other"])

    def test_the_same_final_review_is_claimed_once(self):
        decision = dict(event="review-cap", repo="example", ref="PR-7", decision="final-review", cycle="c1",
                        base=self.base, head=self.head, ts="2026-01-01T00:00:00+00:00")
        self.write(decision)

        def claim(run):
            current = self.read()[1]
            row = orch._runs.claim(current, None, run, self.base, self.head, "2026-01-02T00:00:00+00:00")
            orch._append_ledger(self.path, row)

        def competitor():
            with self.ledger.open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(dict(decision, worker_run="first", exact_run=True)) + "\n")

        with self.assertRaisesRegex(ValueError, "--worker-run=first"):
            with self.command() as change, self.prepared(change, mutate=competitor):
                claim("second")
        self.assertEqual(self.ledger.read_text().count('"worker_run"'), 1)

    def test_own_writes_drop_the_prepared_history(self):
        def cap(decision):
            return dict(event="review-cap", repo="example", ref="PR-7", decision=decision, cycle="c1",
                        base=self.base, head=self.head, ts="2026-01-01T00:00:00+00:00")

        def caps():
            return [row["decision"] for _, row in self.reader.ranking_rows(orch, self.path, strict=True)
                    if row["event"] == "review-cap"]

        with self.command() as change, self.prepared(change):
            self.assertEqual(caps(), [])
            orch._append_ledger(self.path, cap("final-review"))
            self.locked = False
            self.assertEqual(caps(), ["final-review"])
            orch._append_ledger(self.path, cap("close-and-redesign"))
            self.assertEqual(caps(), ["final-review", "close-and-redesign"])

    def test_a_foreign_write_after_an_own_write_still_fails_the_guard(self):
        row = dict(event="review-cap", repo="example", ref="PR-7", decision="close-and-redesign",
                   ts="2026-01-01T00:00:00+00:00")
        with self.assertRaisesRegex(ValueError, "rerun it"):
            with self.command() as change, self.prepared(change):
                orch._append_ledger(self.path, row)
                self.write({"event": "quota-sample"})
                orch._append_ledger(self.path, row)
        self.assertEqual(self.ledger.read_text().count('"review-cap"'), 1)
