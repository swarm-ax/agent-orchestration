"""Tests for single-pass ledger snapshot and composable review-round --land."""

import sys
import unittest
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import orch, run_orch_in_process

setUpModule = isolate_module


class ReviewSinglePassAndLandTest(LandingAdapterFixture, unittest.TestCase):
    def _run_inproc(self, *argv):
        res = run_orch_in_process(
            str(Path(orch.__file__).with_name("orch.py")),
            *argv,
            cwd=self.root,
            env=self.env,
        )
        return res.returncode, res.stdout

    def test_review_round_scans_ledger_once(self):
        store_mod = orch._sibling_module("orch_store")
        orig_lines = store_mod.JsonlStore.lines
        reads = []

        def counted_lines(store_self):
            reads.append(store_self.path)
            return orig_lines(store_self)

        with mock.patch.object(store_mod.JsonlStore, "lines", counted_lines):
            rc, out = self._run_inproc(
                "review-round",
                "--repo-dir", str(self.checkout),
                "--ref", self.ref,
                "--run-id", "single-pass-r1",
                "--result", "clean",
                "--evidence", "unit:passed",
                "--base", self.base,
                "--head", self.head,
                "--reviewer", "pool-b:engine-b@high",
                "--implementer", "engine-a",
                "--ledger", str(self.ledger),
                "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"],
                "--catalog", str(self.catalog),
            )
        self.assertEqual(rc, 0, out)
        self.assertEqual(len(reads), 1, f"expected 1 ledger scan during review-round, got {len(reads)}")

    def test_land_check_scans_ledger_once(self):
        store_mod = orch._sibling_module("orch_store")
        orig_lines = store_mod.JsonlStore.lines
        reads = []

        def counted_lines(store_self):
            reads.append(store_self.path)
            return orig_lines(store_self)

        with mock.patch.object(store_mod.JsonlStore, "lines", counted_lines):
            rc, out = self._run_inproc(
                "land-check",
                "--repo", str(self.checkout),
                "--ref", self.ref,
                "--risk", "high",
                "--base", self.base,
                "--head", self.head,
                "--ledger", str(self.ledger),
                "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"],
                "--catalog", str(self.catalog),
            )
        self.assertEqual(rc, 0, out)
        self.assertEqual(len(reads), 1, f"expected 1 ledger scan during land-check, got {len(reads)}")

    def test_review_round_land_clean_enqueues_immediately(self):
        (self.root / "status-enabled").touch()
        self.set_forge(merge_queue=True)
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-clean",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
        )
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertEqual(self.operations().count("queue"), 1)

    def test_review_round_land_clean_with_nonblocking_followups_enqueues(self):
        (self.root / "status-enabled").touch()
        self.set_forge(merge_queue=True)
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-fu",
            "--result", "clean",
            "--finding-class", "follow-up=2",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
        )
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertEqual(self.operations().count("queue"), 1)

    def test_review_round_land_pending_checks_returns_waiting_checks(self):
        (self.root / "status-enabled").touch()
        self.set_forge(
            merge_queue=True,
            checks=[{"name": "Validate", "status": "pending", "required": True}],
        )
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-wait",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
            rc=3,
        )
        last = out.splitlines()[-1]
        self.assertTrue(last.startswith("waiting_checks:"), last)
        self.assertIn("; action: ", last)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_review_round_land_blocking_findings_returns_held_and_skips_enqueue(self):
        (self.root / "status-enabled").touch()
        self.set_forge(merge_queue=True)
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-findings",
            "--result", "findings",
            "--finding-class", "security=1",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
            rc=3,
        )
        last = out.splitlines()[-1]
        self.assertTrue(last.startswith("held:"), last)
        self.assertIn("; action: ", last)
        self.assertFalse(self.calls.exists())

    def test_review_round_without_land_behaves_identically(self):
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-no-land",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
        )
        self.assertEqual(out.splitlines()[-1], "action: review complete", out)
        self.assertFalse(self.calls.exists())

    def test_review_round_land_wait_checks_polls_and_enqueues(self):
        (self.root / "status-enabled").touch()
        poll_adapter = self.root / "rr-poll-adapter"
        poll_adapter.write_text(f"#!{sys.executable}\n" + """
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
counter = Path("rr-poll-n.txt")
n = int(counter.read_text()) if counter.exists() else 0
if req["operation"] == "read":
    n += 1
    counter.write_text(str(n))
    st = "pending" if n < 3 else "passed"
    print(json.dumps({**state, "checks": [{"name": "CI", "status": st, "required": True}]}))
elif req["operation"] == "status":
    print(json.dumps({"status": "not admitted"}))
elif req["operation"] == "queue":
    Path("rr-enqueued.txt").write_text("ok")
""")
        poll_adapter.chmod(0o700)
        self.set_forge(merge_queue=True)
        prev_env = self.env
        self.env = {
            **prev_env,
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.01",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.02",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "5",
        }
        try:
            out = self.cli(
                "review-round",
                "--repo-dir", str(self.checkout),
                "--ref", self.ref,
                "--run-id", "rr-land-wait-ok",
                "--result", "clean",
                "--evidence", "unit:passed",
                "--base", self.base,
                "--head", self.head,
                "--reviewer", "pool-b:engine-b@high",
                "--implementer", "engine-a",
                "--land",
                "--wait-checks",
                "--risk", "high",
                "--adapter", str(poll_adapter),
                "--target", self.ref,
            )
        finally:
            self.env = prev_env
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertTrue((self.root / "rr-enqueued.txt").exists())

    def test_review_round_land_high_risk_same_family_holds(self):
        (self.root / "status-enabled").touch()
        self.ledger.unlink(missing_ok=True)
        self.scope()
        self.set_forge(merge_queue=True)
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-same-fam",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-a:engine-a@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
            rc=3,
        )
        last = out.splitlines()[-1]
        self.assertTrue(last.startswith("held:"), last)
        self.assertIn("; action: ", last)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_b8_review_round_land_without_adapter_holds_nonzero(self):
        before = self.ledger.read_bytes()
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-no-adapter",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            rc=3,
        )
        last = out.splitlines()[-1]
        self.assertTrue(last.startswith("held:"), last)
        self.assertIn("--adapter", last)
        self.assertIn("; action: ", last)
        self.assertEqual(self.ledger.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
