"""Tests for post_cap_fix_review non-blocking follow-up / accepted-risk tolerance (Part of #1329)."""

import json
from pathlib import Path
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import INPUTS, ReceiptFixture

setUpModule = isolate_module

CORRECTION = orch._sibling_module("orch_review_correction")
BLOCKING_CLASSES = (
    "regression-vs-base",
    "security",
    "data-loss",
    "false-pass",
    "hang",
    "ci-fail",
    "other",
)


class NonblockingHelperTests(unittest.TestCase):
    def setUp(self):
        self.options = {"after_cap_nonblocking": ["follow-up", "accepted-risk"]}

    def test_clean_and_nonblocking_findings_allowed(self):
        cases = (
            {"result": "clean"},
            {"result": "clean", "finding_classes": {"follow-up": 1}},
            {"result": "findings", "finding_classes": {"follow-up": 1}},
            {"result": "findings", "finding_classes": {"accepted-risk": 1}},
            {"result": "findings", "finding_classes": {"follow-up": 1, "accepted-risk": 2}},
        )
        for row in cases:
            with self.subTest(row=row):
                self.assertTrue(CORRECTION._nonblocking_correction_only(orch, row, self.options))

    def test_blocking_unclassified_wrong_verdict_and_unexecuted_rejected(self):
        cases = [
            {"result": "clean", "finding_classes": {"security": 1}},
            {"result": "findings"},
            {"result": "findings", "finding_classes": {}},
            {"result": "findings", "finding_classes": {"follow-up": 1, "security": 1}},
            {"result": "findings", "finding_classes": {"follow-up": 1}, "unexecuted": ["tests"]},
            {"result": "clean", "unexecuted": ["lint"]},
            {"result": "regression", "finding_classes": {"follow-up": 1}},
            {"result": "design-gap", "finding_classes": {"follow-up": 1}},
        ]
        cases.extend({"result": "findings", "finding_classes": {kind: 1}} for kind in BLOCKING_CLASSES)
        for row in cases:
            with self.subTest(row=row):
                self.assertFalse(CORRECTION._nonblocking_correction_only(orch, row, self.options))

    def test_respects_configured_after_cap_nonblocking(self):
        only_followup = {"after_cap_nonblocking": ["follow-up"]}
        self.assertTrue(
            CORRECTION._nonblocking_correction_only(
                orch, {"result": "findings", "finding_classes": {"follow-up": 1}}, only_followup
            )
        )
        self.assertFalse(
            CORRECTION._nonblocking_correction_only(
                orch, {"result": "findings", "finding_classes": {"accepted-risk": 1}}, only_followup
            )
        )


class PostCapCorrectionFollowupTests(ReceiptFixture, unittest.TestCase):
    cli_runner = staticmethod(run_orch_in_process)

    def _prepare_bound_correction(self):
        assets = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        assets.write_text((INPUTS / "post-cap-once.yaml").read_text())
        self.scope()
        self.record("ordinary", self.head, result="findings")
        self.common = ["--repo-dir", str(self.checkout), "--ref", self.ref]
        self.cli("review-round", "--cap", *self.common, *self.range)
        self.advance("correction")
        self.cli(
            "select", "--role", "reviewer", "--final-review", *self.common, *self.range,
            "--run-id", "sel-1", "--implementer", "engine-a", "--risk", "high",
            "--complexity", "hard", "--available", "pool-b:engine-b",
        )
        (self.root / "observed.json").write_text(
            json.dumps(dict(run="w1", provider="pool-b", model="engine-b", effort="high", service_tier="default"))
        )
        self.cli(
            "dispatch-check", "--final-review", *self.common, *self.range,
            "--selection", "sel-1", "--observed", "observed.json",
        )

    def _record_report(self, report_text, **kwargs):
        report = self.root / "correction-report.md"
        report.write_text(report_text)
        return self.cli(
            "review-round", *self.common, *self.range,
            "--selection", "sel-1", "--implementer", "engine-a",
            "--from-report", str(report), "--evidence", "tests",
            **kwargs,
        )

    def _last_round(self):
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        return [row for row in rows if row["event"] == "review-round"][-1]

    def test_followup_and_accepted_risk_land_on_correction(self):
        for findings in ("follow-up=1", "accepted-risk=1", "follow-up=1 accepted-risk=1"):
            with self.subTest(findings=findings):
                self.tearDown()
                self.setUp()
                self._prepare_bound_correction()
                out = self._record_report(f"VERDICT: findings\nFINDINGS: {findings}\n")
                self.assertIn("review cap: EX-7: land", out)
                self.assertEqual(self._last_round()["cap_decision"], "land")
                land_out = self.land()
                self.assertIn("land now", land_out)

    def test_blocking_and_mixed_findings_still_close_and_redesign(self):
        reports = [f"VERDICT: findings\nFINDINGS: {kind}=1\n" for kind in BLOCKING_CLASSES]
        reports.extend([
            "VERDICT: findings\nFINDINGS: follow-up=1 security=1\n",
            "VERDICT: regression\nFINDINGS: follow-up=1\n",
            "VERDICT: design-gap\nFINDINGS: follow-up=1\n",
        ])
        for report_text in reports:
            with self.subTest(report=report_text.strip()):
                self.tearDown()
                self.setUp()
                self._prepare_bound_correction()
                out = self._record_report(report_text)
                self.assertIn("review cap: EX-7: close-and-redesign", out)
                self.assertEqual(self._last_round()["cap_decision"], "close-and-redesign")
                land_out = self.land(rc=3)
                self.assertIn("review-round --cap", land_out)

    def test_replay_cycle_rejects_tampered_land_with_blocking_or_unexecuted(self):
        for mutate in (
            lambda r: r.update(result="findings", finding_classes={"security": 1}),
            lambda r: r.update(result="findings", finding_classes={"follow-up": 1}, unexecuted=["tests"]),
        ):
            with self.subTest(mutate=mutate):
                self.tearDown()
                self.setUp()
                self._prepare_bound_correction()
                self._record_report("VERDICT: findings\nFINDINGS: follow-up=1\n")
                rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
                for row in reversed(rows):
                    if row["event"] == "review-round":
                        mutate(row)
                        break
                self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows))
                out = self.land(rc=3)
                self.assertIn("hold landing", out)

    def test_adjudicated_other_finding_lands_on_correction(self):
        self._prepare_bound_correction()
        adj = json.dumps({
            "finding_id": "F1",
            "original_class": "other",
            "adjudicated_class": "accepted-risk",
            "reason_code": "unreachable_guard",
            "evidence_ref": "index.txt:1",
            "note": "Minor edge case guarded by caller",
        })
        out = self.cli(
            "review-round", *self.common, *self.range,
            "--selection", "sel-1", "--implementer", "engine-a",
            "--from-report", str(self._write_report("VERDICT: findings\nFINDINGS: other=1\nITEMS: F1:other:real\n")),
            "--evidence", "tests", "--adjudicate", adj,
        )
        self.assertIn("review cap: EX-7: land", out)
        self.assertEqual(self._last_round()["cap_decision"], "land")
        self.assertIn("land now", self.land())

    def _write_report(self, text):
        report = self.root / "correction-report.md"
        report.write_text(text)
        return report

    def test_adjudicated_other_with_security_still_closes_and_redesigns(self):
        self._prepare_bound_correction()
        adj = json.dumps({
            "finding_id": "F1",
            "original_class": "other",
            "adjudicated_class": "accepted-risk",
            "reason_code": "unreachable_guard",
            "evidence_ref": "index.txt:1",
            "note": "Minor edge case guarded by caller",
        })
        out = self.cli(
            "review-round", *self.common, *self.range,
            "--selection", "sel-1", "--implementer", "engine-a",
            "--from-report", str(self._write_report(
                "VERDICT: findings\nFINDINGS: other=1 security=1\nITEMS: F1:other:real F2:security:real\n"
            )),
            "--evidence", "tests", "--adjudicate", adj,
        )
        self.assertIn("review cap: EX-7: close-and-redesign", out)
        self.assertEqual(self._last_round()["cap_decision"], "close-and-redesign")
        self.assertIn("review-round --cap", self.land(rc=3))

    def test_adjudicating_security_on_correction_is_rejected(self):
        self._prepare_bound_correction()
        adj = json.dumps({
            "finding_id": "F1",
            "original_class": "security",
            "adjudicated_class": "accepted-risk",
            "reason_code": "unreachable_guard",
            "evidence_ref": "index.txt:1",
            "note": "Attempted downgrade of security finding",
        })
        out = self.cli(
            "review-round", *self.common, *self.range,
            "--selection", "sel-1", "--implementer", "engine-a",
            "--from-report", str(self._write_report(
                "VERDICT: findings\nFINDINGS: security=1\nITEMS: F1:security:real\n"
            )),
            "--evidence", "tests", "--adjudicate", adj,
            rc=1,
        )
        self.assertIn("hard downgrade at cap or final-review", out)
