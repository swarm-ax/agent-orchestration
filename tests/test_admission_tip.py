"""A fetch between identity projection, lock acquisition and publication."""

from contextlib import contextmanager
import json
from unittest import mock

from tests._isolation import isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class FetchRace:
    cli_runner = staticmethod(run_orch_in_process)
    main = "refs/remotes/origin/main"

    def advance(self):
        tip = self.git("commit-tree", self.base + "^{tree}", "-p", self.git("rev-parse", self.main), "-m", "other lane")
        self.git("update-ref", self.main, tip)
        self.assertEqual(self.base, self.git("merge-base", self.head, tip))

    @contextmanager
    def race(self, *changes):
        module = orch._sibling_module("orch_review_cap")
        refresh = module.refresh_locked_scope
        pending = iter(changes)

        def check(*args):
            if change := next(pending, None):
                change()
            return refresh(*args)

        with mock.patch.object(module, "refresh_locked_scope", check):
            yield
        self.assertIsNone(next(pending, None))


class LandingFetch(FetchRace, LandingAdapterFixture):
    def test_named_target_does_not_issue_stale_receipt(self):
        with self.race(self.advance):
            self.assertIn("action: hold landing", self.prepare(rc=3))
        self.assertFalse(self.receipt.exists())

    def test_default_target_does_not_authorize_stale_landing(self):
        with self.race(self.advance):
            self.assertIn("action: hold landing", self.land(rc=3))


class RoundFetch(FetchRace, ReceiptFixture):
    def bare(self, rc=0):
        return self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                        "--run-id", "reviewer", "--result", "clean", rc=rc)

    def test_unused_tip(self):
        with self.race(self.advance):
            self.assertIn("action: review complete", self.bare())

    def test_reviewed_target_stays_pinned(self):
        with self.race(self.advance):
            self.assertIn("identity evidence changed", self.record("reviewer", self.head, rc=1))

    def test_plan_only_reprojects_once_outside_lock(self):
        self.scope()
        io = orch._sibling_module("orch_identity_scope_io")
        project = io.project_ledger_scope
        projections = []
        held = []
        base = orch._sibling_module("orch_landing_base")
        lock = base.bounded_file_lock

        @contextmanager
        def track(*args, **kwargs):
            with lock(*args, **kwargs):
                held.append(True)
                try:
                    yield
                finally:
                    held.pop()

        def capture(*args, **kwargs):
            projections.append(bool(held))
            return project(*args, **kwargs)

        with self.race(self.advance), mock.patch.object(io, "project_ledger_scope", capture), \
                mock.patch.object(base, "bounded_file_lock", track):
            self.bare()
        self.assertEqual(projections, [False, False])
        rows = map(json.loads, self.ledger.read_text().splitlines())
        self.assertEqual(sum(r["event"] == "review-round" for r in rows), 1)

    def test_second_advance_holds(self):
        self.scope()
        before = self.ledger.read_bytes()
        with self.race(self.advance, self.advance):
            self.assertIn("identity evidence changed", self.bare(rc=1))
        self.assertEqual(before, self.ledger.read_bytes())

    def test_rewind_or_divergence_holds_even_without_a_plan(self):
        self.advance()
        for commit in (self.head, self.base):
            with self.subTest(commit=commit):
                original = self.git("rev-parse", self.main)
                with self.race(lambda tip=commit: self.git("update-ref", self.main, tip)):
                    self.assertIn("identity evidence changed", self.bare(rc=1))
                self.git("update-ref", self.main, original)
        self.assertFalse(self.ledger.exists())

    def test_unreadable_ancestry_holds(self):
        git = orch._git

        def unreadable(root, *args, **kwargs):
            if "--is-ancestor" in args:
                return 128, ""
            return git(root, *args, **kwargs)

        with self.race(self.advance), mock.patch.object(orch, "_git", unreadable):
            self.assertIn("identity evidence changed", self.bare(rc=1))

    def test_plan_advance_at_write_never_repeats(self):
        self.scope()
        before = self.ledger.read_bytes()
        admission = orch._sibling_module("orch_identity_admission")
        validate = admission.validate_effect

        def fetched(core):
            self.advance()
            validate(core)

        with mock.patch.object(admission, "validate_effect", side_effect=fetched) as guard:
            self.assertIn("identity evidence changed", self.bare(rc=1))
        guard.assert_called_once()
        self.assertEqual(before, self.ledger.read_bytes())

    def test_tip_and_ledger_share_one_repeat(self):
        self.scope()

        def both():
            self.ledger.write_bytes(self.ledger.read_bytes())
            self.advance()

        with self.race(both, lambda: self.ledger.write_bytes(self.ledger.read_bytes())):
            self.assertIn("identity evidence changed", self.bare(rc=1))

    def reviewed_plan(self):
        self.scope()
        self.record("local", self.head)
        self.git("remote", "set-url", "origin", "https://forge.example/team/example.git")
        self.ref = "forge.example/team/example#7"

    def test_overlap_disappears_before_decision(self):
        self.reviewed_plan()
        io = orch._sibling_module("orch_identity_scope_io")
        project = io.project_ledger_scope

        def project_then_fetch(*args, **kwargs):
            bundle = project(*args, **kwargs)
            if scans.call_count == 1:
                self.assertTrue(bundle.snapshot.plan_refsw.hold_action)
                self.advance()
            return bundle

        with mock.patch.object(io, "project_ledger_scope", side_effect=project_then_fetch) as scans:
            self.assertIn("action: review complete", self.bare())
        self.assertEqual(scans.call_count, 2)

    def test_overlap_appears_at_lock(self):
        self.configure_target(self.policy.read_text())
        self.reviewed_plan()
        self.git("update-ref", self.main, self.base + "^")
        before = self.ledger.read_bytes()
        with self.race(lambda: self.git("update-ref", self.main, self.base)):
            self.assertIn("plan", self.bare(rc=3))
        self.assertEqual(before, self.ledger.read_bytes())
