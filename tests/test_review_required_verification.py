"""Required verification gaps through report import and landing."""

import json
from pathlib import Path
import unittest

from tests._isolation import isolate_module
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class RequiredVerification(ReceiptFixture, unittest.TestCase):
    def report(self, run, report, *flags, reviewer="pool-b:engine-b@high", rc=0):
        path = self.root / (run + ".md")
        path.write_text(report + "\n", encoding="utf-8")
        return self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                        "--run-id", run, "--from-report", str(path), "--evidence", "checks:green",
                        "--implementer", "engine-a", "--reviewer", reviewer, *self.range, *flags, rc=rc)

    def test_findings_gap_holds_until_different_family_executes_items(self):
        self.scope()
        output = self.report("skipped", "VERDICT: findings\nFINDINGS: follow-up=1\nUNEXECUTED: redaction parity", rc=3)
        for command in ("select --role reviewer", ' --from-report "$REVIEW_REPORT_FILE"', "owner"):
            self.assertIn(command, output)
        self.assertIn("hold required verification (redaction parity)", self.land(rc=3))
        self.review("same", "pool-c", "engine-z")
        self.assertIn("hold required verification (redaction parity)", self.land(rc=3))
        self.report("verified", "VERDICT: findings\nFINDINGS: follow-up=1", "--resolves", "skipped")
        self.assertTrue(self.land().endswith("action: land now\n"))

    def test_clean_gap_and_exact_owner_waiver(self):
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true, "allow_authorized_exception": true}\n')
        self.scope()
        self.review("same", "pool-c", "engine-z")
        output = self.report("skipped", "VERDICT: clean\nUNEXECUTED: redaction parity, regression matrix", rc=3)
        self.assertIn("preferences.review.authorized_exceptions", output)
        self.assertIn("OWNER_WAIVER_REF", output)
        self.assertIn("hold required verification", self.land(rc=3))
        approval = dict(repo="example", ref=self.ref, base=self.base, head=self.head,
                        approval="https://example.invalid/approval/verification")
        assets = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        prefix = "version: 1\npreferences:\n  review:\n    authorized_exceptions:\n      - "
        assets.write_text(prefix + json.dumps(approval) + "\n")
        self.assertIn("hold required verification", self.land(rc=3))
        approval["verification"] = ["redaction parity"]
        assets.write_text(prefix + json.dumps(approval) + "\n")
        self.assertIn("hold required verification", self.land(rc=3))
        approval["verification"].append("regression matrix")
        assets.write_text(prefix + json.dumps(approval) + "\n")
        self.cli("check")
        out = self.land()
        self.assertIn("same-family-only evidence for redaction parity, regression matrix", out)
        self.assertIn(approval["approval"], out)
        self.assertTrue(out.endswith("action: land now\n"))
        self.advance("new head")
        self.review("new-same", "pool-c", "engine-z")
        self.assertIn("hold required verification", self.land(rc=3))

    def test_incomplete_review_preserves_earlier_blocking_findings(self):
        self.scope()
        self.record("blocking", self.head, "--finding-class", "security", result="findings")
        self.report("skipped", "VERDICT: clean\nUNEXECUTED: regression matrix", rc=3)
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true, "allow_authorized_exception": true}\n')
        self.scope()
        approval = dict(repo="example", ref=self.ref, base=self.base, head=self.head,
                        approval="https://example.invalid/approval/verification", verification=["regression matrix"])
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
            "preferences:\n  review:\n    authorized_exceptions:\n      - " + json.dumps(approval) + "\n")
        self.assertIn("review findings: blocking", self.land(rc=3))

    def test_later_clean_full_review_clears_gap(self):
        self.scope()
        self.report("skipped", "VERDICT: clean\nUNEXECUTED: regression matrix", rc=3)
        self.review("complete", "pool-b", "engine-b")
        self.assertTrue(self.land().endswith("action: land now\n"))

    def test_rejects_malformed_empty_and_duplicate_markers(self):
        self.scope()
        for marker in ("UNEXECUTED", "UNEXECUTED : matrix", "UNEXECUTED:", "UNEXECUTED: matrix,",
                       "UNEXECUTED: matrix, matrix", "UNEXECUTED: matrix\nUNEXECUTED: parity"):
            with self.subTest(marker=marker):
                self.assertIn("UNEXECUTED", self.report("invalid", "VERDICT: clean\n" + marker, rc=1))
        self.report("legacy", "VERDICT: clean\nProse may mention work that was not executed.")
        self.assertTrue(self.land().endswith("action: land now\n"))
