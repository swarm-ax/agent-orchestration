"""Reviewer report instructions and import diagnostics."""

import json
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module
policy = orch._sibling_module("orch_review_policy")
report_parser = orch._sibling_module("orch_review_report")


def parse_report(path, items=None):
    return report_parser.review_report_result(
        str(path), orch._review_rounds._review_finding_counts, policy.REVIEW_RESULTS, policy.REVIEW_FINDING_CLASSES,
        policy.REVIEW_NONBLOCKING_CLASSES, policy.REVIEW_CAP_BLOCKING_CLASSES, items=items,
        parse_items=orch._sibling_module("orch_review_adjudicate").parse_items,
    )


class ReviewReportContract(ReceiptFixture, unittest.TestCase):
    def test_clean_zero_findings_counts_with_or_without_items(self):
        report = self.root / "report.txt"
        for findings in ("none", "None", "NONE", ""):
            for items_header in ("", "\nITEMS:"):
                with self.subTest(findings=findings, items_header=items_header):
                    report.write_text(f"VERDICT: clean\nFINDINGS: {findings}{items_header}", encoding="utf-8")
                    items = []
                    self.assertEqual(parse_report(report, items), ("clean", {}, []))
                    self.assertEqual(items, [])

    def test_clean_none_records_round_in_one_call(self):
        report = self.root / "report.txt"
        report.write_text("VERDICT: clean\nFINDINGS: none\n", encoding="utf-8")
        output = self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                          "--run-id", "zero-findings", "--from-report", str(report), "--evidence", "checks:green",
                          "--implementer", "engine-a", "--reviewer", "pool-b:engine-b@high", *self.range)
        self.assertEqual(output.splitlines()[-1], "action: review complete")
        rounds = [row for row in map(json.loads, self.ledger.read_text(encoding="utf-8").splitlines())
                  if row["event"] == "review-round"]
        self.assertEqual(len(rounds), 1)
        self.assertEqual(rounds[0]["result"], "clean")
        self.assertEqual(rounds[0].get("finding_classes", {}), {})

    def test_reviewer_select_and_brief_emit_the_same_contract(self):
        contract = [
            "REVIEWER ONLY: Start the report with these headers, using one verdict and actual counts.",
            "VERDICT: " + "|".join(policy.REVIEW_RESULTS) + " (use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix)",
            "FINDINGS: CLASS=COUNT ... (required for findings; clean permits positive counts only for "
            + " or ".join(policy.REVIEW_NONBLOCKING_CLASSES)
            + "); when VERDICT is not clean, also include a separate line starting with ITEMS: <id>:<class>:<real|ci|contrived> ... (e.g. ITEMS: F1:security:real F2:accepted-risk:contrived)",
            "Finding classes: " + ", ".join(policy.REVIEW_FINDING_CLASSES),
        ]
        selected = self.cli("select", "--role", "reviewer", "--implementer", "engine-a",
                            "--available", "pool-b:engine-b", "--complexity", "standard", "--risk", "low")
        brief = self.cli("review-round", "--brief", "--repo-dir", str(self.checkout), "--ref", self.ref)
        for output in (selected, brief):
            lines = output.splitlines()
            self.assertIn(contract[0], lines)
            start = lines.index(contract[0])
            self.assertEqual(lines[start:start + len(contract)], contract)
            self.assertEqual(lines.count(contract[0]), 1)
            self.assertTrue(lines[-1].startswith("action: "), lines)
        self.assertIn("action: dispatch reviewer pool-b/engine-b @", selected)

    def test_rejections_include_one_parseable_corrected_example(self):
        cases = (
            (None, "readable UTF-8", "findings"),
            ("FINDINGS: other=1", "use VERDICT:", "findings"),
            ("VERDICT: wrong", "use VERDICT:", "findings"),
            ("VERDICT: regression\nFINDINGS: typo=1", "CLASS=COUNT", "regression"),
            ("VERDICT: design-gap\nFINDINGS: other=-1", "CLASS=COUNT", "design-gap"),
            ("VERDICT: clean\nFINDINGS: none foo=1", "CLASS=COUNT", "clean"),
            ("VERDICT: clean\nFINDINGS: none-invalid", "CLASS=COUNT", "clean"),
            ("VERDICT: clean\nFINDINGS: -", "CLASS=COUNT", "clean"),
            ("VERDICT: clean\nFINDINGS: 0", "CLASS=COUNT", "clean"),
            ("VERDICT: clean\nFINDINGS: security=1", "conflicts with blocking", "findings"),
            ("VERDICT: clean\nFINDINGS: other=1", "with only", "clean"),
            ("VERDICT: findings", "include FINDINGS:", "findings"),
            *((f"VERDICT: {verdict}\nFINDINGS: {value}", f"for VERDICT: {verdict}", verdict)
              for verdict in policy.REVIEW_RESULTS if verdict != "clean" for value in ("none", "")),
            ("VERDICT: findings\nFINDINGS: blocking=1", "needs a blocking class", "findings"),
            ("VERDICT: clean\nVERDICT: findings", "use one VERDICT:", "clean"),
            ("VERDICT: clean\nFINDINGS:\nFINDINGS:", "use one FINDINGS:", "clean"),
            ("VERDICT: clean\nITEMS missing colon", "use ITEMS:", "clean"),
            ("VERDICT: clean\nITEMS: malformed", "ITEMS:", "clean"),
            ("VERDICT: clean\nFINDINGS: none\nITEMS: F1:other", "other=1 expected 0", "clean"),
            ("VERDICT: clean\nUNEXECUTED missing colon", "use UNEXECUTED:", "clean"),
            ("VERDICT: clean\nUNEXECUTED: check, check", "distinct, nonempty", "clean"),
            ("VERDICT: findings\nFINDINGS: blocking=bad", "non-negative counts", "findings"),
        )
        report = self.root / "report.txt"
        for content, diagnostic, verdict in cases:
            with self.subTest(content=content):
                if content is not None:
                    report.write_text(content, encoding="utf-8")
                output = self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                                  "--run-id", "report-review", "--from-report", str(report), rc=1)
                lines = output.splitlines()
                self.assertTrue(lines[-1].startswith("action: "), lines)
                self.assertIn(diagnostic, lines[-1])
                headers = [line for line in lines if line.startswith(("VERDICT:", "FINDINGS:"))]
                self.assertEqual(len(headers), 2, output)
                self.assertEqual(headers[0], f"VERDICT: {verdict}")
                fields = headers[1].removeprefix("FINDINGS: ").split()
                self.assertEqual(tuple(field.split("=")[0] for field in fields), policy.REVIEW_FINDING_CLASSES)
                if diagnostic.startswith(("for VERDICT:", "include FINDINGS:")):
                    self.assertIn(headers[1], lines[-1])
                report.write_text("\n".join(headers), encoding="utf-8")
                result, _, _ = parse_report(report)
                self.assertEqual(result, verdict)
        if self.ledger.exists():
            self.assertNotIn('"event": "review-round"', self.ledger.read_text(encoding="utf-8"))
