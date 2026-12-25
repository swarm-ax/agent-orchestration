"""Tests for single-pass ledger snapshot and composable review-round --land."""

import json
import sys
import tempfile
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


class LedgerSnapshotSkipUsageTest(unittest.TestCase):
    def _write_lines(self, path: Path, lines: list[str]) -> None:
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    def test_snapshot_skips_usage_rows_preserves_positions_validation_and_decisions(self):
        snap_mod = orch._sibling_module("orch_ledger_snapshot")
        store_mod = orch._sibling_module("orch_store")
        u0 = {"event": "usage", "run_key": "codex:r0", "role": "implementer"}
        r1 = {"event": "review-round", "repo": "demo", "ref": "PR-1", "run_id": "rev-1", "result": "findings"}
        u2 = {"event": "usage", "run_key": "codex:r2", "role": "reviewer"}
        q3 = {"event": "quota-sample", "provider": "codex", "remaining": 80}
        r4 = {"event": "review-round", "repo": "demo", "ref": "PR-1", "run_id": "rev-2", "result": "clean"}
        u5 = {"event": "usage", "run_key": "codex:r5", "role": "orchestrator"}
        bad_line = "{not valid json"

        with tempfile.TemporaryDirectory() as tmp:
            after_path = Path(tmp) / "after.jsonl"
            self._write_lines(
                after_path,
                [json.dumps(u0), json.dumps(r1), json.dumps(u2), json.dumps(q3), json.dumps(r4), json.dumps(u5), bad_line],
            )
            store = orch._ledger.backend(str(after_path))
            expected_decisions = list(store.iter_decisions())
            with self.assertRaises(ValueError) as direct_err:
                list(store.iter_entries(strict=True, validate=True))

            with snap_mod.ledger_snapshot(str(after_path)) as snap:
                entries = list(store.iter_entries(strict=True, validate=False))
                self.assertEqual(entries, [(1, r1), (3, q3), (4, r4)])
                self.assertFalse(any(row.get("event") == "usage" for _, row in entries))
                self.assertFalse(any(row.get("event") == "usage" for _, row in snap._entries))

                with self.assertRaises(ValueError) as snap_err:
                    list(store.iter_entries(strict=True, validate=True))
                self.assertEqual(str(snap_err.exception), str(direct_err.exception))
                self.assertIn("after.jsonl line 7", str(snap_err.exception))

                self.assertEqual(list(store.iter_decisions()), expected_decisions)
                self.assertEqual(expected_decisions, [(1, r1), (4, r4)])
                self.assertIn("usage", store_mod.TELEMETRY)

            before_path = Path(tmp) / "before.jsonl"
            self._write_lines(before_path, [json.dumps(r1), bad_line, json.dumps(u0), json.dumps(r4)])
            before_store = orch._ledger.backend(str(before_path))
            with self.assertRaises(ValueError) as direct_before_err:
                list(before_store.iter_entries(strict=True, validate=True))
            with snap_mod.ledger_snapshot(str(before_path)):
                with self.assertRaises(ValueError) as snap_before_err:
                    list(before_store.iter_entries(strict=True, validate=True))
                self.assertEqual(str(snap_before_err.exception), str(direct_before_err.exception))
                self.assertIn("before.jsonl line 2", str(snap_before_err.exception))

            bad_usage_path = Path(tmp) / "bad-usage.jsonl"
            self._write_lines(
                bad_usage_path,
                [json.dumps(r1), '{"event":"usage","run_key":"broken"', json.dumps(r4)],
            )
            bad_usage_store = orch._ledger.backend(str(bad_usage_path))
            with self.assertRaises(ValueError) as direct_bad_usage_err:
                list(bad_usage_store.iter_entries(strict=True, validate=True))
            with snap_mod.ledger_snapshot(str(bad_usage_path)):
                entries = list(bad_usage_store.iter_entries(strict=True, validate=False))
                self.assertEqual(entries, [(0, r1), (2, r4)])
                with self.assertRaises(ValueError) as snap_bad_usage_err:
                    list(bad_usage_store.iter_entries(strict=True, validate=True))
                self.assertEqual(str(snap_bad_usage_err.exception), str(direct_bad_usage_err.exception))
                self.assertIn("bad-usage.jsonl line 2", str(snap_bad_usage_err.exception))


if __name__ == "__main__":
    unittest.main()
