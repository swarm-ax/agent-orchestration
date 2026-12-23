"""Admission, transaction boundaries and recovery for a single correction."""

import json
from pathlib import Path
import unittest
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import INPUTS, ReceiptFixture
from tools.gate_diff import action_commands

setUpModule = isolate_module


class CorrectionPolicy(unittest.TestCase):
    def test_only_exact_strings_are_accepted(self):
        for value in (None, True, False, 0, 1, {}, [], "Once", "never ", " once", "", "always", "once", "never"):
            with self.subTest(value=value):
                valid = value in ("once", "never")
                raw = json.dumps({"post_cap_fix_review": value})
                self.assertEqual(orch._typed_process_field("Review-options", raw) is not None, valid)
                self.assertEqual(orch._PROCESS_MAPS["Review-options"]["post_cap_fix_review"](value), valid)

    def test_precedence(self):
        for preference in ("never", "once"):
            assets = {"preferences": {"review": {"post_cap_fix_review": preference}}}
            self.assertEqual(orch._review_options(assets, {})["post_cap_fix_review"], preference)
            for override in ("never", "once"):
                policy = {"Review-options": {"post_cap_fix_review": override}}
                self.assertEqual(orch._review_options(assets, policy)["post_cap_fix_review"], override)
        self.assertEqual(orch._review_options({}, {})["post_cap_fix_review"], "never")


class CorrectionTransactions(ReceiptFixture, unittest.TestCase):
    cli_runner = staticmethod(run_orch_in_process)

    def setUp(self):
        super().setUp()
        self.assets = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        self.assets.write_text((INPUTS / "post-cap-once.yaml").read_text())
        self.scope()
        self.record("ordinary", self.head, result="findings")
        self.common = ["--repo-dir", str(self.checkout), "--ref", self.ref]
        self.cli("review-round", "--cap", *self.common, *self.range)
        self.original = self.head
        self.advance("correction")

    def select(self, name, **kwargs):
        return self.cli("select", "--role", "reviewer", "--final-review", *self.common, *self.range,
                        "--run-id", name, "--implementer", "engine-a", "--risk", "high",
                        "--complexity", "hard", "--available", "pool-b:engine-b", **kwargs)

    def bind(self, name, run, *flags, **kwargs):
        (self.root / "observed.json").write_text(json.dumps(dict(run=run, provider="pool-b", model="engine-b",
                                                               effort="high", service_tier="default")))
        return self.cli("dispatch-check", "--final-review", *self.common, *self.range, "--selection", name,
                        "--observed", "observed.json", *flags, **kwargs)

    def rows(self):
        return [r for r in map(json.loads, self.ledger.read_text().splitlines()) if r["event"] in
                ("review-cap", "review-round", "select", "select-receipt")]

    def check_printed_author(self, author):
        offers = ("--available", "pool-b:engine-b")
        select = action_commands(self.land(*offers, rc=3).splitlines()[-1])["select"]
        self.assertEqual(select[select.index("--implementer") + 1], author)
        self.cli(*select)
        self.bind(select[select.index("--run-id") + 1], "winner")
        record = action_commands(self.land(*offers, rc=3).splitlines()[-1])["review-round"]
        self.assertEqual(record[record.index("--implementer") + 1], author)
        (self.root / "report.md").write_text("VERDICT: clean\n")
        values = {"$REVIEW_REPORT": "report.md", "$REVIEW_EVIDENCE": "tests"}
        self.assertIn("review cap: EX-7: land", self.cli(*(values.get(arg, arg) for arg in record)))

    def test_bound_correction_keeps_same_author(self):
        self.check_printed_author("engine-a")

    def test_bound_correction_uses_changed_author(self):
        (self.checkout / "index.txt").write_text("escalated correction\n")
        self.git("commit", "-qam", "escalated correction")
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        self.cli("scope", "--repo", str(self.checkout), *self.range, "--ref", self.ref,
                 "--author", "pool-a:engine-z@high", "--author-role", "orchestrator")
        self.check_printed_author("engine-z")

    def test_failed_companions_do_not_consume_a_slot_or_run(self):
        original = orch._append_ledger

        def fail(*args, **kwargs):
            if kwargs.get("companion"):
                raise OSError("write failed")
            return original(*args, **kwargs)

        before = self.rows()
        with mock.patch.object(orch, "_append_ledger", fail):
            self.select("first", rc=1)
        self.assertEqual(self.rows(), before)
        self.select("second")
        reserved = self.rows()
        with mock.patch.object(orch, "_append_ledger", fail):
            self.bind("second", "failed", rc=1)
        self.assertEqual(self.rows(), reserved)
        self.bind("second", "winner")

    def test_race_loser_observes_winner_inside_lock(self):
        self.select("first")
        self.select("second")
        before = self.ledger.read_bytes()
        self.bind("first", "winner")
        after = self.ledger.read_bytes()
        self.ledger.write_bytes(before)
        lock = orch._sqlite_lock

        def acquire(path, *args, **kwargs):
            if str(path).endswith(".reviews.lock.sqlite"):
                self.ledger.write_bytes(after)
            return lock(path, *args, **kwargs)

        with mock.patch.object(orch, "_sqlite_lock", acquire):
            out = self.bind("second", "loser", rc=3)
        self.assertIn("worker winner", out)
        self.assertIn("--selection first", out)
        self.assertNotIn("loser", str(self.rows()))
        state = self.rows()
        self.bind("first", "winner")
        self.assertEqual(self.rows(), state)

    def test_toggle_preserves_the_spent_fix(self):
        self.select("first")
        self.assets.write_text((INPUTS / "post-cap-default.yaml").read_text())
        self.assertIn("restore post_cap_fix_review", self.land(rc=3))
        self.assets.write_text((INPUTS / "post-cap-once.yaml").read_text())
        reserved = self.head
        self.advance("another")
        self.assertIn(reserved, self.land(rc=3))
        self.assertIn("--close-and-redesign", self.land(rc=3))

    def test_stale_selection_cannot_cross_ranges(self):
        self.select("first")
        self.advance("another")
        self.assertIn("restore PR head", self.select("other", rc=3))
        self.assertNotIn("other", [r.get("run_id") for r in self.rows()])

    def test_first_selection_reserves_and_recovery_dispatches_it(self):
        self.select("chosen")
        before = self.ledger.read_bytes()
        out = self.land(rc=3)
        self.assertEqual(before, self.ledger.read_bytes())
        self.assertIn("dispatch-check --final-review", out)
        self.assertIn("--selection chosen", out)
        self.assertNotIn("orch.py select ", out)
        self.bind("chosen", "winner")
        self.assertIn("worker winner", self.land(rc=3))

    def test_cached_dispatch_rechecks_changed_policy(self):
        self.select("chosen")
        self.bind("chosen", "winner", "--idempotency-key", "binding")
        before = self.rows()
        self.assets.write_text((INPUTS / "post-cap-default.yaml").read_text())
        out = self.bind("chosen", "winner", "--idempotency-key", "binding", rc=3)
        self.assertIn("restore post_cap_fix_review", out)
        self.assertEqual(before, self.rows())

    def test_dirty_delta_and_identity_overrides_leave_the_binding_intact(self):
        self.select("chosen")
        self.bind("chosen", "winner")
        before = self.rows()
        for flags in (("--dirty",), ("--delta-from", self.original), ("--run-id", "winner"),
                      ("--reviewer", "pool-b:engine-b@high")):
            with self.subTest(flags=flags):
                self.cli("review-round", *self.common, *self.range, "--selection", "chosen",
                         "--implementer", "engine-a", "--result", "clean", "--evidence", "tests", *flags, rc=1)
                self.assertEqual(before, self.rows())

    def test_unrelated_legacy_worker_does_not_replace_binding(self):
        self.select("chosen")
        self.bind("chosen", "winner")
        last = next(row for row in reversed(self.rows()) if row["event"] == "review-cap")
        with self.ledger.open("a") as stream:
            other = {k: v for k, v in last.items() if k not in ("cap_v1", "candidate", "spend_run", "fix_origin")}
            print(json.dumps(dict(other, worker_run="noise")), file=stream)
        self.assertIn("worker winner", self.land(rc=3))
        self.cli("review-round", *self.common, *self.range, "--selection", "chosen",
                 "--implementer", "engine-a", "--result", "clean", "--evidence", "tests")
        self.assertIn("land now", self.land())

    def test_missing_target_does_not_spend_the_correction(self):
        before = self.rows()
        self.git("update-ref", "-d", "refs/remotes/origin/main")
        self.assertIn("fetch", self.select("other", rc=3))
        self.assertEqual(self.rows(), before)

    def test_cross_cycle_receipt_cannot_bind(self):
        self.select("chosen")
        rows = list(map(json.loads, self.ledger.read_text().splitlines()))
        for row in rows:
            if row["event"] == "select-receipt":
                row["cycle"] = "foreign"
        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
        before = self.rows()
        self.bind("chosen", "worker", rc=3)
        self.assertEqual(before, self.rows())
