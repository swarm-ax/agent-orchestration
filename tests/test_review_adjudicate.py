"""Round import, proof, replay, and landing disclosure through the public CLI."""

import json
from types import SimpleNamespace
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module
audit = orch._sibling_module("orch_review_adjudicate")
SPEC = dict(finding_id="F1", original_class="security", adjudicated_class="accepted-risk",
            reason_code="unreachable_guard", evidence_ref="index.txt:1", note="Guard rejects the input")


class Adjudications(ReceiptFixture, unittest.TestCase):
    def report(self, text="security=1\nITEMS: F1:security", spec=None, rc=0, run="review", resolves=None):
        path = self.root / "report.txt"
        path.write_text("VERDICT: findings\nFINDINGS: " + text + "\n")
        return self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                        "--run-id", run, "--from-report", str(path), "--evidence", "checks:green",
                        "--implementer", "engine-a", "--reviewer", "pool-b:engine-b@high", *self.range,
                        *(("--resolves", resolves) if resolves else ()),
                        *(("--adjudicate", json.dumps(spec)) if spec is not None else ()), rc=rc)

    def rows(self):
        return [json.loads(line) for line in self.ledger.read_text().splitlines()]

    def test_legacy_and_contrived(self):
        self.assertIn("fix the findings", self.report("other=1"))
        self.assertNotIn("items", self.rows()[-1])
        self.assertIn("add 1 line", self.report("other=1\nITEMS: F:other:contrived", run="second"))
        self.assertEqual(next(r for r in reversed(self.rows()) if r["event"] == "review-round")["finding_classes"], {"other": 1})
        self.assertIn("fix the findings", self.report("security=1\nITEMS: H:security:contrived", run="third"))

    def test_all_errors(self):
        message = self.report("security=1 hang=1\nITEMS: A:other A:other", rc=1)
        for error in ("duplicate A", "other=2", "security=0", "hang=0"):
            self.assertIn(error, message)

    def test_ci(self):
        text = "ci-fail=1\nITEMS: F1:ci-fail:ci"
        self.assertIn("fix ci-fail", self.report(text, dict(SPEC, original_class="ci-fail"), rc=1))
        self.assertIn("fix the findings", self.report(text))
        for n, expected in [(1, "continue"), (3, "redesign")]:
            self.assertEqual(orch._review_outcome(self.rows()[-1], n, {"max_rounds": 3}), expected)

    def test_delta(self):
        row = dict(result="findings", finding_classes={"other": 1}, delta_from=self.base)
        options = dict(max_rounds=3, after_cap_blocking=[])
        self.assertEqual(orch._review_outcome(row, 2, options), "nonblocking")
        self.assertEqual(orch._review_outcome(row, 2, dict(options, block_other_in_delta=True)), "continue")
        self.assertEqual(orch._review_outcome(row, 3, dict(options, block_other_in_delta=True)), "nonblocking")

    def test_other_requires_proof_without_spending_hard_budget(self):
        text = "other=1\nITEMS: F1:other"
        spec = dict(SPEC, original_class="other")
        self.assertIn("verify evidence_ref", self.report(text, dict(spec, evidence_ref="absent:1"), rc=1))
        self.report(text, spec)
        self.report("security=2\nITEMS: F1:security F2:security", [SPEC, dict(SPEC, finding_id="F2")], run="next")

    def test_disqualified_resolution_cannot_hide_disclosure(self):
        self.scope()
        self.report(spec=SPEC)
        self.record("later", self.head, "--resolves", "review")
        self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref, "--self", "--run-id", "later")
        self.assertIn(audit.HEADER, self.land(rc=3))

    def test_adjudicate_and_resolve_together(self):
        self.report(run="original")
        previous = self.head
        self.advance("Fix the original finding")
        self.range.extend(["--delta-from", previous])
        before = self.rows()
        self.report(spec=SPEC, resolves="missing", rc=1)
        self.assertEqual(self.rows(), before)
        self.report(spec=SPEC, resolves="original")
        event, row = [r for r in self.rows()[len(before):] if r["event"] in (audit.EVENT, "review-round")]
        self.assertEqual(event["event"], audit.EVENT)
        self.assertEqual(row["resolves"], ["original"])
        self.assertEqual(row["finding_classes"], {"security": 1})
        self.assertNotIn("_adjudications", row)

    def test_record_and_landing(self):
        self.scope()
        self.assertIn("add 1 line", self.report(spec=SPEC))
        event, row = self.rows()[-2:]
        self.assertEqual(event["event"], audit.EVENT)
        self.assertEqual(event["data"]["original_reach"], "real")
        self.assertEqual(row["finding_classes"], {"security": 1})
        self.assertNotIn("_adjudications", row)
        block = audit.render_adjudications_block([event])
        output = self.land(rc=3)
        self.assertIn(block, output)
        self.assertIn("--adapter or --forge-state", output)
        rows = audit.attach(orch, str(self.ledger), [row])
        for body in ("", block.replace("F1", "F10"), block.replace("F1", "F2") + "\n## Else\nF1"):
            self.assertEqual(audit.missing_block(orch, rows, SimpleNamespace(state={"body": body})), block)
        self.assertIsNone(audit.missing_block(orch, rows, SimpleNamespace(state={"body": block})))
        self.assertIsNone(audit.missing_block(orch, [row], None))

    def test_invalid_proof_and_payload(self):
        for spec in ([], {}, dict(SPEC, actor_role="owner"), dict(SPEC, note="short"),
                     dict(SPEC, reason_code="guess"), *(dict(SPEC, evidence_ref=ref) for ref in
                     ("", "../index.txt:1", "index.txt:999", "absent:1", "index.txt::missing"))):
            with self.subTest(spec=spec):
                self.assertIn("--adjudicate", self.report(spec=spec, rc=1))
        self.assertFalse(self.ledger.exists() and self.rows())

    def test_limit(self):
        specs = [dict(SPEC, finding_id=f"F{i}") for i in range(3)]
        self.assertIn("limit 2", self.report("security=3\nITEMS: F0:security F1:security F2:security", specs, rc=1))

    def test_cap(self):
        self.review_limit(1)
        self.assertIn("--needs-owner", self.report(spec=SPEC, rc=1))

    def test_self(self):
        self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref, "--self", "--run-id", "review")
        self.assertIn("implementer cannot adjudicate", self.report(spec=SPEC, rc=1))

    def test_limit_across_rounds(self):
        self.report("security=2\nITEMS: F1:security F2:security", [SPEC, dict(SPEC, finding_id="F2")])
        self.assertIn("limit 2", self.report(spec=SPEC, run="second", rc=1))

    def test_final_review(self):
        self.review_limit(1)
        self.report("security=1")
        args = ("--repo-dir", str(self.checkout), "--ref", self.ref)
        self.cli("review-round", "--cap", *args, *self.range)
        self.cli("dispatch-check", *args, "--final-review", "--role", "reviewer",
                 "--expected", "pool-b:engine-b@high", "--worker-run", "final")
        self.assertIn("--needs-owner", self.report(spec=SPEC, run="final", rc=1))
        self.assertIn("close or park", self.report("ci-fail=1", run="final"))
