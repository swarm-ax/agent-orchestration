"""Required verification gaps through report import and landing."""

import json
from pathlib import Path
import shlex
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

    def test_explicit_resolution_of_clean_gap(self):
        self.scope()
        self.report("skipped", "VERDICT: clean\nUNEXECUTED: regression matrix", rc=3)
        self.report("verified", "VERDICT: findings\nFINDINGS: follow-up=1", "--resolves", "skipped")
        self.assertTrue(self.land().endswith("action: land now\n"))
        self.advance("new head")
        self.report("later", "VERDICT: findings\nFINDINGS: follow-up=1")
        self.assertTrue(self.land().endswith("action: land now\n"))

    def test_cleared_gap_stays_cleared_after_head_advances(self):
        self.scope()
        self.report("skipped", "VERDICT: clean\nUNEXECUTED: regression matrix", rc=3)
        self.review("complete", "pool-b", "engine-b")
        self.assertTrue(self.land().endswith("action: land now\n"))
        self.advance("new head")
        self.report("later", "VERDICT: findings\nFINDINGS: follow-up=1")
        self.assertTrue(self.land().endswith("action: land now\n"))

    def test_uncleared_gap_holds_after_head_advances(self):
        self.scope()
        self.report("skipped", "VERDICT: clean\nUNEXECUTED: regression matrix", rc=3)
        self.advance("new head")
        self.report("later", "VERDICT: findings\nFINDINGS: follow-up=1")
        self.assertIn("hold required verification (regression matrix)", self.land(rc=3))
        self.review("complete", "pool-b", "engine-b")
        self.assertTrue(self.land().endswith("action: land now\n"))

    def _advance_past_gap(self, verdict="VERDICT: clean"):
        self.review_limit(6)
        self.scope()
        self.report("skipped", verdict + "\nUNEXECUTED: regression matrix", rc=3)
        return self.advance("intermediate head")

    def test_intermediate_full_review_clears_gap_for_later_delta(self):
        intermediate = self._advance_past_gap("VERDICT: findings\nFINDINGS: other=1")
        self.review("intermediate", "pool-b", "engine-b")
        self.assertTrue(self.land().endswith("action: land now\n"))
        self.advance("final head")
        self.record("final", self.head, "--delta-from", intermediate)
        self.assertTrue(self.land().endswith("action: land now\n"))

    def test_intermediate_full_review_clears_gap_for_later_findings(self):
        self._advance_past_gap("VERDICT: findings\nFINDINGS: other=1")
        self.review("intermediate", "pool-b", "engine-b")
        self.assertTrue(self.land().endswith("action: land now\n"))
        self.advance("final head")
        self.report("final", "VERDICT: findings\nFINDINGS: follow-up=1")
        self.assertTrue(self.land().endswith("action: land now\n"))

    def test_intermediate_same_family_review_cannot_clear_gap(self):
        intermediate = self._advance_past_gap()
        self.review("intermediate", "pool-c", "engine-z")
        self.advance("final head")
        self.record("final", self.head, "--delta-from", intermediate)
        self.assertIn("hold required verification (regression matrix)", self.land(rc=3))

    def test_intermediate_review_cannot_clear_later_gap(self):
        self._advance_past_gap()
        self.review("intermediate", "pool-b", "engine-b")
        self.advance("final head")
        self.report("final", "VERDICT: clean\nUNEXECUTED: new matrix", rc=3)
        self.assertIn("hold required verification (new matrix)", self.land(rc=3))

    def test_side_branch_review_cannot_clear_gap_on_landing_lineage(self):
        initial = self.head
        self._advance_past_gap()
        self.review("side", "pool-b", "engine-b")
        self.git("checkout", "--detach", initial)
        self.advance("different descendant")
        self.report("final", "VERDICT: findings\nFINDINGS: follow-up=1")
        self.assertIn("hold required verification (regression matrix)", self.land(rc=3))

    def test_intermediate_delta_without_resolution_cannot_clear_gap(self):
        initial = self.head
        intermediate = self._advance_past_gap()
        self.record("intermediate", self.head, "--delta-from", initial)
        self.advance("final head")
        self.record("final", self.head, "--delta-from", intermediate)
        self.assertIn("hold required verification (regression matrix)", self.land(rc=3))

    def _rebase_with_fix(self, upstream, fix):
        old_base, old_head = self.base, self.head
        self.git("checkout", "--detach", old_base)
        (self.checkout / upstream).write_text(upstream + "\n", encoding="utf-8")
        self.git("add", upstream)
        self.git("commit", "-qm", upstream)
        self.base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.git("cherry-pick", f"{old_base}..{old_head}")
        rebased = self.git("rev-parse", "HEAD")
        self.advance(fix)
        return rebased

    def _gaps_across_rebases(self):
        original = self.base
        self.review_limit(8)
        self.scope()
        self.report("r1", "VERDICT: findings\nFINDINGS: follow-up=1\nUNEXECUTED: regression matrix", rc=3)
        self._rebase_with_fix("upstream-1.txt", "first fix")
        self.report("r2", "VERDICT: findings\nFINDINGS: follow-up=1\nUNEXECUTED: native bridge", rc=3)
        return original, self._rebase_with_fix("upstream-2.txt", "second fix")

    def test_clean_full_review_of_landing_range_clears_earlier_gaps_across_rebases(self):
        self._gaps_across_rebases()
        self.review("final", "pool-b", "engine-b")
        self.assertTrue(self.land().endswith("action: land now\n"))
        self.report("later", "VERDICT: findings\nFINDINGS: follow-up=1\nUNEXECUTED: new matrix", rc=3)
        self.assertIn("hold required verification (new matrix);", self.land(rc=3))

    def test_other_reviews_cannot_clear_gaps_across_rebases(self):
        original, rebased = self._gaps_across_rebases()
        held = "hold required verification (regression matrix"
        self.review("same", "pool-c", "engine-z")
        self.assertIn(held + ", native bridge);", self.land(rc=3))
        for run, (base, head) in (("old-base", (original, self.head)), ("rebased", (self.base, rebased))):
            self.cli("scope", "--repo", str(self.checkout), "--base", base, "--head", head, "--ref", self.ref,
                     "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
            self.record(run, head, base=base)
            self.assertIn(held + (", native bridge);" if run == "old-base" else ");"), self.land(rc=3))
        self.record("delta", self.head, "--delta-from", rebased)
        self.assertIn(held + ");", self.land(rc=3))
        self.report("own-gap", "VERDICT: clean\nUNEXECUTED: new matrix", rc=3)
        self.assertIn(held + ", new matrix);", self.land(rc=3))

    def test_missing_scope_recovery_records_original_author(self):
        self.configure_target("- Repo-name: example\n")
        self.report("skipped", "VERDICT: clean\nUNEXECUTED: regression matrix", rc=3)
        self.review("complete", "pool-b", "engine-b")
        for risk in ("low", "medium"):
            with self.subTest(risk=risk):
                out = self.land(risk=risk, rc=3)
                self.assertIn("record scope with orch.py scope", out)
                self.assertIn(self.base, out)
                self.assertIn(self.head, out)
        command = out.split("record scope with orch.py ", 1)[1].split("; then", 1)[0]
        author = {"$AUTHOR": "pool-a:engine-a@high", "$AUTHOR_ROLE": "orchestrator"}
        self.cli(*(author.get(arg, arg) for arg in shlex.split(command)))
        self.assertTrue(self.land(risk="medium").endswith("action: land now\n"))

    def test_manual_waiver_can_be_pasted_and_used_for_forge_landing(self):
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true, "allow_authorized_exception": true}\n')
        self.git("remote", "set-url", "origin", "https://forge.example/test/example.git")
        self.ref = "forge.example/test/example#41"
        self.scope()
        self.report("skipped", "VERDICT: clean\nUNEXECUTED: regression matrix", rc=3)
        out = self.land(rc=3)
        waiver = json.loads(out.split(" and append ", 1)[1].split(" to preferences.", 1)[0])
        self.assertEqual(waiver["ref"], self.ref)
        waiver["approval"] = "https://example.invalid/approval/verification"
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
            "preferences:\n  review:\n    authorized_exceptions:\n      - " + json.dumps(waiver) + "\n")
        self.assertTrue(self.land("--base", self.base.upper()).endswith("action: land now\n"))
        forge = self.root / "forge.json"
        forge.write_text(json.dumps(dict(repo=self.ref.split("#")[0], target=self.ref, base_ref="main",
                                         base=self.base, head=self.head, checks=[])))
        self.assertIn("same-family-only evidence for regression matrix", self.land(
            "--forge-state", str(forge), "--target", self.ref, "--write-receipt", str(self.root / "receipt.json")))

    def test_rejects_malformed_empty_and_duplicate_markers(self):
        self.scope()
        for marker in ("UNEXECUTED", "UNEXECUTED : matrix", "UNEXECUTED:", "UNEXECUTED: matrix,",
                       "UNEXECUTED: matrix, matrix", "UNEXECUTED: matrix\nUNEXECUTED: parity"):
            with self.subTest(marker=marker):
                self.assertIn("UNEXECUTED", self.report("invalid", "VERDICT: clean\n" + marker, rc=1))
        self.report("legacy", "VERDICT: clean\nProse may mention work that was not executed.")
        self.assertTrue(self.land().endswith("action: land now\n"))
