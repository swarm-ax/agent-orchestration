"""Review history prepared before the reviews lock matches the read made under it."""

from argparse import Namespace
from contextlib import contextmanager, nullcontext, redirect_stdout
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
    def prepared(self, change, *, mutate=None, repeat=False, invalidates=None, between=None, early=None,
                 inputs=lambda: True, reset_inputs=lambda: None):
        """The consumer seam, with a competitor that runs while the command waits for the lock."""
        self.attempts, self.accepted = 0, False
        lock = orch._reviews_lock

        def prepare():
            self.attempts += 1
            self.router.configure_context(
                orch, base=self.base, head=self.head, repo_dir=str(self.checkout), assets_path=self.assets_path)
            if between or early:
                if early and self.attempts == 1:
                    early()
                self.router.ensure_bundle(orch, repo="example", path=self.path, reader="dispatch")
                if between and self.attempts == 1:
                    between()
            self.cap.prepare_history(orch, self.path, "example", "PR-7", self.assets())

        def reset():
            reset_inputs()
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
                appended = function.__name__ == "_summarize" and isinstance(args[1], list)
                self.assertFalse(self.accepted and not appended, "full history work after the accepted preparation")
                return function(*args, **kwargs)
            return call

        patches = [mock.patch.object(self.reader, name, guarded(getattr(self.reader, name))) for name in HEAVY]
        patches.append(mock.patch.object(self.scans, "project_ledger_scope", guarded(self.scans.project_ledger_scope)))
        with mock.patch.object(orch, "_reviews_lock", acquire):
            for patch in patches:
                patch.start()
                self.addCleanup(patch.stop)
            try:
                with self.admission.prepared_lock(orch, self.path, inputs=inputs, prepare=prepare,
                                                  reset=reset, retry="rerun it", invalidates=invalidates):
                    self.accepted = True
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

    def others(self):
        """What the other six callers of a mixed dispatch wave append: their own selections, claims and rounds."""
        rows = []
        for n, repo in ((11, "example"), (12, "another")):
            base, head = f"{n:x}" * 40, f"{n + 2:x}" * 40
            mine = dict(repo=repo, ref=f"PR-{n}", run_id=f"run-{n}", ts="2026-01-01T00:00:00+00:00")
            picked = dict(mine, role="reviewer", provider="pool-b", model="engine-b", effort="high",
                          base=base[:40], head=head[:40])
            rows += [dict(picked, event="select-receipt", rung="pool-b:engine-b@high"),
                     dict(picked, event="select", worker_run=f"worker-{n}", requested="pool-b:engine-b@high"),
                     dict(mine, event="review-cap", decision="final-review", cycle=f"c{n}", base=base[:40],
                          head=head[:40], worker_run=f"worker-{n}"),
                     dict(mine, event="dispatch-check", role="reviewer"),
                     dict(mine, event="review-round", result="clean", run_id=f"round-{n}")]
        for event in ("capacity", "capacity-success"):
            rows.append(dict(event=event, repo="another", ref="PR-11", provider="pool-b", model="engine-b",
                             ts="2026-01-01T00:00:00+00:00"))
        return [*rows, {"event": "usage"}, {"event": "gate", "ref": "PR-11"}, {"event": "quota-sample"}]

    def absorbed(self, *appended, **kwargs):
        """Run with `appended` written during the wait, and return the prepared view beside a fresh preparation."""
        output = io.StringIO()
        with redirect_stdout(output), self.command() as change, self.prepared(
                change, mutate=lambda: self.write(*appended), repeat=True, **kwargs):
            prepared = self.view(), self.read(), self.diagnostics(change)
        return (*prepared, output.getvalue())

    def view(self):
        rows = self.reader.ranking_rows(orch, self.path, strict=True)
        return ([(pos, dict(row), getattr(row, "digest", None)) for pos, row in rows],
                list(rows.shadow_rows), rows.shadow_strict_invalid)

    def test_rows_of_other_subjects_are_absorbed_like_a_fresh_preparation(self):
        self.review_limit(9)
        rows, result, diagnostics, output = self.absorbed(*self.others())
        self.assertEqual(self.attempts, 1)
        expected = self.frozen()
        self.assertEqual((result, output, diagnostics), expected)
        self.cold()
        self.assertEqual(rows, self.view())
        self.assertEqual(len([row for _, row, _ in rows[0] if row.get("ref") in ("PR-11", "PR-12")]), 11)

    def test_an_appended_ranking_change_reaches_the_prepared_ranking(self):
        capabilities = orch._sibling_module("orch_capabilities")
        failures = [dict(event="failure", repo="another", ref=f"PR-{n}", harness="harness-b", provider="pool-b",
                         mismatches=["effort"], ts=f"2026-01-01T00:00:{n}+00:00") for n in range(30, 40)]

        def quarantined():
            return capabilities.quarantines(orch, self.path, as_of=None)

        self.assertEqual(quarantined(), {})
        with redirect_stdout(io.StringIO()), self.command() as change, self.prepared(
                change, mutate=lambda: self.write(*failures)):
            prepared = quarantined()
        self.assertEqual(self.attempts, 1)
        self.assertIn(("harness-b", "pool-b", "effort"), prepared)
        self.cold()
        self.assertEqual(prepared, quarantined())

    def test_a_rotation_during_the_wait_is_absorbed_like_a_fresh_preparation(self):
        self.review_limit(9)
        original = self.ledger.read_bytes()

        def rotate():
            self.ledger.rename(self.archive)
            self.write(*self.others())

        output = io.StringIO()
        with redirect_stdout(output), self.command() as change, self.prepared(change, mutate=rotate):
            rows, result, diagnostics = self.view(), self.read(), self.diagnostics(change)
        self.assertEqual(self.attempts, 1)
        self.assertEqual((result, output.getvalue(), diagnostics), self.frozen())
        self.cold()
        self.assertEqual(rows, self.view())
        self.assertEqual(self.archive.read_bytes()[:len(original)], original)

    def test_two_rotations_prepare_again(self):
        self.review_limit(9)

        def rotate():
            for number in (1, 2):
                self.ledger.rename(f"{self.path}.archive-{number:016d}")
                self.write({"event": "usage"})

        actual = self.run_prepared(mutate=rotate)
        self.assertEqual(self.attempts, 2)
        self.assert_parity(actual)

    def test_rows_of_this_subject_prepare_again(self):
        original = self.ledger.read_bytes()
        self.review_limit(9)
        for row in (review("r3"), review("r4", ref="#7"), review("r5", ref="pr-7"),
                    dict(review("r6", ref="https://github.com/team/example/pull/7"), repo="another"), dict(event="review-cap", repo="example", ref="PR-7", decision="final-review"),
                    {"event": "dispatch", "repo": "example", "ref": "PR-7"}, {"event": "capacity"},
                    {"event": "ReviewFindingAdjudicated", "repo": "another", "ref": "PR-1", "data": {}}):
            with self.subTest(row=row):
                self.ledger.write_bytes(original)
                try:
                    self.run_prepared(mutate=lambda row=row: self.write(row))
                except ValueError as exc:
                    self.assertIn("adjudication", str(exc))
                self.assertEqual(self.attempts, 2)

    def test_a_round_of_another_subject_leaves_its_diagnostics(self):
        self.ledger.write_text("")
        self.write({"event": "usage"})
        rows, result, diagnostics, output = self.absorbed(review("other", ref="PR-11"))
        self.assertEqual(self.attempts, 1)
        self.assertEqual((result, output, diagnostics), self.frozen())

    def close(self):
        return dict(event="review-cap", repo="example", ref="PR-7", decision="close-and-redesign")

    def test_a_projection_made_before_the_view_absorbs_appends_and_one_rotation(self):
        """A dispatch projects first and reads the history later, while other callers write."""
        self.review_limit(9)
        original = self.ledger.read_bytes()

        def rotate():
            self.ledger.rename(self.archive)
            self.write(*self.others())

        for name, between in (("append", lambda: self.write(*self.others())), ("rotation", rotate)):
            with self.subTest(name):
                self.archive.unlink(missing_ok=True)
                self.ledger.write_bytes(original)
                self.cold()
                with redirect_stdout(io.StringIO()), self.command() as change, self.prepared(change, between=between):
                    result = self.read()
                self.assertEqual(self.attempts, 1)
                self.assertEqual(result, self.frozen()[0])

    def continuity(self, original, **hooks):
        """One consumer run from the same ledger, compared with a strict read of the final state."""
        self.archive.unlink(missing_ok=True)
        self.ledger.write_bytes(original)
        self.cold()
        with redirect_stdout(io.StringIO()), self.command() as change, self.prepared(change, **hooks):
            result = self.read()
        self.assertEqual(result, self.frozen()[0])
        return self.attempts

    def rotate(self, *before, after=()):
        self.write(*before)
        self.ledger.rename(self.archive)
        self.write(*after or ({"event": "usage"},))

    def test_a_row_that_the_projection_already_read_is_not_a_later_duplicate(self):
        self.review_limit(9)
        row = review("other-run", ref="PR-30")
        self.assertEqual(self.continuity(self.ledger.read_bytes(), early=lambda: self.write(row)), 1)

    def test_a_real_later_duplicate_is_not_absorbed(self):
        self.review_limit(9)
        row = review("other-run", ref="PR-30")
        attempts = self.continuity(self.ledger.read_bytes(), early=lambda: self.write(row),
                                   between=lambda: self.write(row))
        self.assertEqual(attempts, 2)

    def test_rows_appended_before_a_rotation_are_proven_through_the_archive(self):
        self.review_limit(9)
        original, unrelated = self.ledger.read_bytes(), review("u1", ref="PR-30")
        for name, hook in (("unrelated", "mutate"), ("unrelated, projected first", "between")):
            with self.subTest(name):
                rotate = lambda: self.rotate(unrelated, after=(review("u2", ref="PR-31"),))
                self.assertEqual(self.continuity(original, **{hook: rotate}), 1)
        with self.subTest("relevant"):
            self.assertEqual(self.continuity(original, mutate=lambda: self.rotate(review("r9"))), 2)

    def test_a_replaced_prefix_is_not_reused(self):
        self.review_limit(9)

        def rewrite():
            data = self.ledger.read_bytes()
            with open(self.ledger, "r+b") as stream:
                stream.write(data.replace(b'"r2"', b'"rX"'))
            self.write({"event": "usage"})

        for name, mutate in (("rewritten in place", rewrite),
                             ("truncated", lambda: os.truncate(self.ledger, 0))):
            with self.subTest(name):
                self.assertEqual(self.continuity(self.ledger.read_bytes(), mutate=mutate), 2)

    def test_a_prefix_rewritten_far_from_the_end_is_not_reused(self):
        """The whole consumed prefix is proven, not only the bytes beside the cut."""
        self.review_limit(9)
        self.write(*[{"event": "usage", "note": "x" * 100}] * 100)

        def rewrite():
            data = self.ledger.read_bytes()
            self.assertLess(data.index(b'"r2"'), len(data) - 8192)
            with open(self.ledger, "r+b") as stream:
                stream.write(data.replace(b'"r2"', b'"rX"'))
            self.write({"event": "usage"})

        self.assertEqual(self.continuity(self.ledger.read_bytes(), mutate=rewrite), 2)

    def test_a_tip_change_and_a_ledger_change_share_one_repeat_in_either_order(self):
        self.review_limit(9)
        original = self.ledger.read_bytes()

        def tip():
            self.tip += 1

        def ledger():
            self.write(review("r9"))

        for name, first, second in (("tip first", tip, ledger), ("ledger first", ledger, tip)):
            with self.subTest(name):
                self.tip = self.pinned = 0
                try:
                    attempts = self.continuity(
                        original, between=lambda: (first(), second()),
                        inputs=lambda: self.tip == self.pinned,
                        reset_inputs=lambda: setattr(self, "pinned", self.tip))
                except ValueError as exc:
                    attempts = str(exc)
                self.assertEqual(attempts, 2)

    def test_a_rotation_right_after_the_view_is_absorbed(self):
        self.review_limit(9)
        real, rotated = self.reader.ranking_rows, []

        def rotate_after(*args, **kwargs):
            rows = real(*args, **kwargs)
            if not rotated and getattr(orch._refs.current_change(), "prepared_history", None) is None:
                rotated.append(True)
                self.ledger.rename(self.archive)
                self.write(*self.others())
            return rows

        with mock.patch.object(self.reader, "ranking_rows", rotate_after), redirect_stdout(io.StringIO()), \
                self.command() as change, self.prepared(change):
            result = self.read()
        self.assertEqual((self.attempts, bool(rotated)), (1, True))
        self.assertEqual(result, self.frozen()[0])

    def reset_ledger(self, original):
        for archive in self.root.glob("ledger.jsonl.archive-*"):
            archive.unlink()
        self.ledger.write_bytes(original)
        self.cold()

    @contextmanager
    def once_around(self, name, *, before=None, after=None):
        """Run a competitor once, around the reader's first call to `name` in the history preparation."""
        real, ran = getattr(self.reader, name), []

        def call(*args, **kwargs):
            first = not ran and getattr(orch._refs.current_change(), "prepared_history", None) is None
            if first:
                ran.append(True)
                if before:
                    before()
            result = real(*args, **kwargs)
            if first and after:
                after()
            return result

        with mock.patch.object(self.reader, name, call):
            yield
        self.assertTrue(ran, name)

    def test_a_rotation_around_the_view_read_keeps_each_row_once(self):
        self.review_limit(9)
        original = self.ledger.read_bytes()

        def rotate():
            self.rotate(review("u1", ref="PR-30"), after=(review("u2", ref="PR-31"),))

        points = {
            "before the read": (None, {"between": rotate}),
            "during the read": (("_active_summary", {"before": rotate}), {}),
            "right after the read": (("ranking_rows", {"after": rotate}), {}),
            "during the wait": (None, {"mutate": rotate}),
        }
        for name, (around, hooks) in points.items():
            with self.subTest(name):
                self.reset_ledger(original)
                with redirect_stdout(io.StringIO()), self.command() as change:
                    with self.once_around(around[0], **around[1]) if around else nullcontext():
                        with self.prepared(change, **hooks):
                            result, view = self.read(), self.view()
                self.assertEqual(result, self.frozen()[0])
                self.cold()
                self.assertEqual(view, self.view())
                self.assertEqual(self.attempts, 1)

    def test_a_relevant_row_in_the_new_active_file_prepares_again(self):
        self.review_limit(9)
        attempts = self.continuity(
            self.ledger.read_bytes(),
            mutate=lambda: self.rotate(review("u1", ref="PR-30"), after=(review("r9"),)))
        self.assertEqual(attempts, 2)

    def test_a_view_that_read_an_unfinished_row_is_not_reused(self):
        self.review_limit(9)

        def partial():
            with self.ledger.open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(review("u1", ref="PR-30")))

        def finish():
            with self.ledger.open("a", encoding="utf-8") as stream:
                stream.write("\n")

        attempts = self.continuity(self.ledger.read_bytes(), between=partial, mutate=finish)
        self.assertEqual(attempts, 2)

    def test_a_second_rotation_after_an_accepted_one_is_not_reused(self):
        self.review_limit(9)

        def rotate_again():
            self.ledger.rename(self.path + ".archive-0000000000000002")
            self.write({"event": "usage"})

        with redirect_stdout(io.StringIO()), self.command() as change, \
                self.prepared(change, mutate=self.rotate):
            change.prepared_guard()
            rotate_again()
            with self.assertRaisesRegex(ValueError, "rerun it"):
                change.prepared_guard()
        self.assertEqual(self.attempts, 1)

    def test_a_changed_archive_or_active_file_is_not_reused(self):
        self.review_limit(9)
        original = self.ledger.read_bytes()
        older = Path(self.path + ".archive-0000000000000000")

        def replace():
            staged = self.root / "staged"
            staged.write_bytes(self.ledger.read_bytes() + b'{"event":"usage"}\n')
            staged.replace(self.ledger)

        for name, mutate in (("older archive appended", lambda: self.write({"event": "usage"}, path=older)),
                             ("active replaced", replace), ("active removed", self.ledger.unlink)):
            with self.subTest(name):
                self.reset_ledger(original)
                self.write(review("old", ref="PR-40"), path=older)
                try:
                    with redirect_stdout(io.StringIO()), self.command() as change, \
                            self.prepared(change, mutate=mutate):
                        self.assertEqual(self.attempts, 2)
                except ValueError as exc:
                    self.assertIn("rerun it", str(exc))

    def history_view(self):
        """The view that `prepare_history` registers, without the seam around it (continuity contract, section 4)."""
        with redirect_stdout(io.StringIO()), self.command() as change:
            change.prepared_views = []
            self.router.configure_context(
                orch, base=self.base, head=self.head, repo_dir=str(self.checkout), assets_path=self.assets_path)
            self.cap.prepare_history(orch, self.path, "example", "PR-7", self.assets())
            self.assertEqual(len(change.prepared_views), 1)
            return change.prepared_views[0]

    def test_every_history_refusal_is_part_of_the_view_rule(self):
        """`extend` cannot refuse, so a row that the view cannot add must invalidate it."""
        original = self.ledger.read_bytes()

        def decoded(row):
            line = (self.path, 1, json.dumps(row))
            return next(iter(orch._ledger._decode_lines((line,), True, True)))[1]

        usage = decoded({"event": "usage"})
        adjudication = decoded({"event": "ReviewFindingAdjudicated", "repo": "another", "ref": "PR-1", "data": {}})
        with self.subTest("adjudication row"):
            view = self.history_view()
            self.assertFalse(view.invalidates(usage))
            self.assertTrue(view.invalidates(adjudication))
        with self.subTest("unfinished last row"):
            with self.ledger.open("a", encoding="utf-8") as stream:
                stream.write('{"event":"usage"}')
            self.assertTrue(self.history_view().invalidates(usage))
        with self.subTest("unreadable history"):
            self.reset_ledger(original + b'{"event":\n')
            self.assertTrue(self.history_view().invalidates(usage))
        with self.subTest("split ledger"):
            self.reset_ledger(original)
            self.order.write_bytes(b"S")
            self.usage.write_bytes(b"")
            self.assertTrue(self.history_view().invalidates(usage))

    def test_a_projection_made_before_the_pinned_revision_is_not_reused(self):
        self.review_limit(9)
        with redirect_stdout(io.StringIO()), self.command() as change:
            self.router.ensure_bundle(orch, repo="example", path=self.path, reader="dispatch")
            stale = self.router._state(change).bundle
            self.write(self.close())
            with self.prepared(change):
                self.assertIsNot(self.router._state(change).bundle, stale)

    def test_rows_read_before_the_preparation_are_not_reused(self):
        self.review_limit(9)
        with redirect_stdout(io.StringIO()), self.command() as change:
            self.ranking()
            self.write(self.close())
            with self.prepared(change):
                decision = self.read()[1]
        self.assertEqual(decision.get("decision"), "close-and-redesign")

    def test_only_the_validated_bytes_are_absorbed(self):
        self.review_limit(9)
        store = type(orch._ledger.backend(self.path))
        unaffected = store._unaffected

        def racing(backend, *args, **kwargs):
            answer = unaffected(backend, *args, **kwargs)
            if self.locked:
                self.write(self.close())
            return answer

        with mock.patch.object(store, "_unaffected", racing), redirect_stdout(io.StringIO()), \
                self.command() as change, self.prepared(change, mutate=lambda: self.write({"event": "usage"})):
            view = self.view()
        self.assertEqual(self.attempts, 1)
        self.assertNotIn("close-and-redesign", [row.get("decision") for _, row, _ in view[0]])

    def test_an_own_write_keeps_a_foreign_change_visible(self):
        self.review_limit(9)
        with redirect_stdout(io.StringIO()), self.command() as change, self.prepared(change):
            self.write(self.close())
            orch._append_ledger(self.path, {"event": "quota-sample"})
            with self.assertRaisesRegex(ValueError, "rerun it"):
                orch._append_ledger(self.path, dict(event="review-cap", repo="example", ref="PR-7",
                                                    decision="final-review"))

    def test_a_projection_that_missed_the_active_file_is_not_extended(self):
        self.review_limit(9)
        real, raced = self.router.ensure_bundle, []

        def absent(core, **kwargs):
            if raced:
                return real(core, **kwargs)
            raced.append(True)
            self.ledger.rename(self.archive)
            state = self.router._state(orch._refs.current_change())
            state.context.pop("shadow_rows", None)
            bundle = real(core, **kwargs)
            self.write({"event": "usage"})
            return bundle

        with mock.patch.object(self.router, "ensure_bundle", absent), redirect_stdout(io.StringIO()), \
                self.command() as change, self.prepared(change):
            self.read()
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

    def test_drift_during_the_locked_pass_holds_without_output(self):
        output, project = io.StringIO(), self.scans.project_ledger_scope

        def drifting(*args, **kwargs):
            result = project(*args, **kwargs)
            if self.locked:
                self.write(review("late"))
            return result

        with mock.patch.object(self.scans, "project_ledger_scope", drifting), redirect_stdout(output):
            with self.command() as change, self.assertRaisesRegex(ValueError, "rerun it"):
                with self.prepared(change, mutate=lambda: self.write(review("early"))):
                    self.fail("an unstable ledger must not be accepted")
        self.assertEqual((self.attempts, output.getvalue()), (2, ""))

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
            self.accepted = False
            self.assertEqual(caps(), ["final-review"])
            orch._append_ledger(self.path, cap("close-and-redesign"))
            self.assertEqual(caps(), ["final-review", "close-and-redesign"])

    def test_a_foreign_write_after_an_own_write_still_fails_the_guard(self):
        row = dict(event="review-cap", repo="example", ref="PR-7", decision="close-and-redesign",
                   ts="2026-01-01T00:00:00+00:00")
        with self.assertRaisesRegex(ValueError, "rerun it"):
            with self.command() as change, self.prepared(change):
                orch._append_ledger(self.path, row)
                self.write(review("foreign"))
                orch._append_ledger(self.path, row)
        self.assertEqual(self.ledger.read_text().count('"review-cap"'), 1)
