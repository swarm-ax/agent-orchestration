"""Dispatch reservation transitions and CLI admission regressions."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
import sys
import unittest

from tests._isolation import isolate_module, run_cli
from tests.test_retro_stack import NOW, ORCH, REPO_ROOT, RetroWorkspace

setUpModule = isolate_module
sys.path.insert(0, str(ORCH.parent))
from orch_retro_reservations import IllegalTransition, transition, updated  # noqa: E402

MATRIX = (
    ("unreserved", "reserve", "reserved"),
    ("unreserved", "confirm", None),
    ("unreserved", "release", None),
    ("unreserved", "expire", None),
    ("reserved", "reserve", "reserved"),
    ("reserved", "confirm", "confirmed"),
    ("reserved", "release", "released"),
    ("reserved", "expire", "expired"),
    ("confirmed", "reserve", "confirmed"),
    ("confirmed", "confirm", "confirmed"),
    ("confirmed", "release", "released"),
    ("confirmed", "expire", None),
    ("released", "reserve", None),
    ("released", "confirm", None),
    ("released", "release", "released"),
    ("released", "expire", None),
    ("expired", "reserve", None),
    ("expired", "confirm", None),
    ("expired", "release", None),
    ("expired", "expire", "expired"),
)


class ReservationTransitions(unittest.TestCase):
    def test_full_matrix(self):
        for state, event, expected in MATRIX:
            with self.subTest(state=state, event=event):
                row = {"reservation_state": state, "ts": NOW}
                result = updated(row, event, datetime.fromisoformat(NOW))
                self.assertEqual(row, {"reservation_state": state, "ts": NOW})
                if expected is None:
                    self.assertEqual(result, IllegalTransition(state, event))
                else:
                    self.assertEqual(result["reservation_state"], expected)
                    self.assertEqual(transition(state, event), expected)


class ReservationCLI(RetroWorkspace):
    def setUp(self):
        super().setUp()
        self.assets.write_text("preferences: {dispatch: {verify: off}, retro: {reservation_hours: 1}}\n")
        self.catalog = REPO_ROOT / "tests/fixtures/behaviour/inputs/catalog.yaml"

    def dispatch(self, ref, *args, now=NOW):
        return self.orch("retro-check", "--repo", "example", "--dispatch", ref, *args, now=now)

    def select_fix(self, ref, receipt, *args, now=NOW):
        rc, out = self.orch("select", "--repo", "example", "--role", "implementer", "--ref", ref,
                            "--run-id", receipt, "--complexity", "hard", "--risk", "medium",
                            "--available", "pool-b:engine-b", "--catalog", self.catalog, *args, now=now)
        self.assertEqual(rc, 0, out)
        self.assertIn("action: dispatch", out)

    def bind(self, ref, receipt, *args, now=NOW):
        return self.orch("dispatch-check", "--ref", ref, "--selection", receipt,
                         "--worker-run", "run-" + receipt, "--catalog", self.catalog, *args, now=now)

    def states(self):
        return [(row["ref"], row["reservation_state"]) for row in self.rows() if "reservation_state" in row]

    def test_comments_release_and_worker_confirmation_counts_once(self):
        for ref in ("fix-1", "fix-2", "fix-3"):
            rc, out = self.dispatch(ref)
            self.assertEqual(rc, 0, out)
            self.assertIn("0/3 confirmed", out)
        for ref in ("fix-1", "fix-2"):
            self.assertIn("released dispatch reservation", self.dispatch(ref, "--release")[1])
        self.select_fix("fix-3", "selection-three")
        self.assertEqual(self.bind("fix-3", "selection-three")[0], 0)
        self.assertEqual(self.bind("fix-3", "selection-three")[0], 0)
        self.assertIn("action: dispatch fix-4 (reserved; 1/3 confirmed", self.dispatch("fix-4")[1])
        self.assertEqual(self.states().count(("fix-3", "confirmed")), 1)

    def test_confirmed_fix_rebinds_after_the_cap_window(self):
        self.assets.write_text("preferences: {dispatch: {verify: off}, retro: {max_groups_per_day: 1}}\n")
        self.dispatch("fix-1")
        self.select_fix("fix-1", "selection-first")
        self.assertEqual(self.bind("fix-1", "selection-first")[0], 0)

        later = "2026-11-22T09:00:00Z"
        self.select_fix("fix-1", "selection-retry", now=later)
        rc, out = self.bind("fix-1", "selection-retry", now=later)
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.states(), [("fix-1", "reserved"), ("fix-1", "confirmed")])
        self.assertIn("action: dispatch fix-2 (reserved; 0/1 confirmed", self.dispatch("fix-2", now=later)[1])

    def test_release_without_signature_prefers_the_live_reservation(self):
        first = ("--signature", "hold:land-check:review-cap")
        second = ("--signature", "hold:land-check:checks-pending")
        for signature in (first, second):
            self.assertIn("action: dispatch fix-1", self.dispatch("fix-1", *signature)[1])
            self.assertIn("released dispatch reservation", self.dispatch("fix-1", *signature, "--release")[1])
        self.assertIn("action: dispatch fix-1", self.dispatch("fix-1", *first)[1])

        rc, out = self.dispatch("fix-1", "--release")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.states()[-2:], [("fix-1", "reserved"), ("fix-1", "released")])
        self.assertEqual(self.rows()[-1]["signature"], first[1])

    def test_expiry_includes_boundary_and_an_old_receipt_cannot_confirm_replacement(self):
        signature = ("--signature", "hold:land-check:review-cap")
        self.dispatch("fix-1", *signature, "--claim", "claim-one")
        self.select_fix("fix-1", "selection-old")
        before = self.dispatch("fix-2", *signature, "--claim", "claim-two", now="2026-11-20T21:59:59Z")[1]
        self.assertIn("owns this cause", before)
        expires = "2026-11-20T22:00:00Z"
        self.assertIn("renew the reservation", self.bind("fix-1", "selection-old", now=expires)[1])
        self.assertIn("action: dispatch fix-2", self.dispatch("fix-2", *signature, "--claim", "claim-two", now=expires)[1])
        self.assertEqual(self.states(), [("fix-1", "reserved"), ("fix-2", "reserved")])
        self.assertIn("owns this cause", self.bind("fix-1", "selection-old", now=expires)[1])

    def test_concurrent_claims_have_one_owner(self):
        self.cli_runner = run_cli

        def reserve(number):
            return self.dispatch(f"fix-{number}", "--signature", "hold:land-check:review-cap",
                                 "--claim", f"claim-{number}")
        with ThreadPoolExecutor(2) as workers:
            results = list(workers.map(reserve, (1, 2)))
        self.assertEqual([rc for rc, _ in results], [0, 0])
        self.assertEqual(sum("action: dispatch" in out for _, out in results), 1)
        self.assertEqual(sum("owns this cause" in out for _, out in results), 1)
        self.assertEqual(len(self.states()), 1)

    def test_renewal_requires_a_new_receipt_even_at_the_same_timestamp(self):
        self.dispatch("fix-1")
        self.select_fix("fix-1", "selection-old")
        self.dispatch("fix-1", "--release")
        self.dispatch("fix-1")
        rc, out = self.bind("fix-1", "selection-old")
        self.assertEqual(rc, 1, out)
        self.assertIn("run orch.py select --role implementer", out)
        self.select_fix("fix-1", "selection-new")
        self.assertEqual(self.bind("fix-1", "selection-new")[0], 0)

    def test_issue_body_marker_shares_the_cause_across_issue_refs(self):
        body = self.root / "issue.md"
        body.write_text("<!-- orch:friction-signature hold:land-check:review-cap -->\n")
        ref = "https://github.com/example/example/issues/42"
        self.assertIn("action: dispatch", self.dispatch(ref, "--issue-body", body)[1])
        self.assertIn("owns this cause", self.dispatch(
            "fix-2", "--signature", "hold:land-check:review-cap")[1])
        self.git("init", "-q")
        self.git("remote", "add", "origin", "https://github.com/example/example.git")
        checkout = ("--repo-dir", self.root)
        self.select_fix(ref, "selection-marked", *checkout)
        rc, out = self.bind(ref, "selection-marked", *checkout)
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.states()[-1][1], "confirmed")

    def test_legacy_counts_until_rolling_window_ends(self):
        row = {"event": "dispatch", "repo": "example", "ref": "fix-1", "ts": NOW}
        self.ledger.write_text(json.dumps(row) + "\n")
        self.assets.write_text("preferences: {retro: {max_groups_per_day: 1}}\n")
        self.assertIn("action: hold fix-2", self.dispatch("fix-2", "--signature", "hold:land-check:review-cap")[1])
        self.assertIn("action: dispatch fix-2", self.dispatch(
            "fix-2", "--signature", "hold:land-check:review-cap", now="2026-11-21T21:00:00Z")[1])

    def test_binding_checks_cap_under_the_lock(self):
        self.assets.write_text("preferences: {dispatch: {verify: off}, retro: {max_groups_per_day: 1}}\n")
        self.dispatch("fix-1")
        self.dispatch("fix-2")
        self.select_fix("fix-1", "selection-one")
        self.select_fix("fix-2", "selection-two")
        self.cli_runner = run_cli
        with ThreadPoolExecutor(2) as workers:
            first = workers.submit(self.bind, "fix-1", "selection-one")
            second = workers.submit(self.bind, "fix-2", "selection-two")
            results = [first.result(), second.result()]
        self.assertEqual(sorted(rc for rc, _ in results), [0, 1])
        self.assertTrue(any("hold dispatch; run orch.py retro-check" in out for _, out in results))
        self.assertEqual(sum(state == "confirmed" for _, state in self.states()), 1)
        self.assertEqual(sum(row["event"] == "select" for row in self.rows()), 1)
