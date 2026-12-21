"""Landing checks for findings between the endpoints of a review delta."""

import subprocess
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class DeltaFindings(ReceiptFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.review_limit(12)

    def test_linear_delta_cannot_skip_an_intermediate_finding(self):
        original = self.head
        self.record("original", original)
        intermediate = self.advance("First update")
        self.record("finding", intermediate, "--finding-class", "security", result="findings")
        current = self.advance("Second update")

        self.record("incomplete", current, "--delta-from", original)
        self.assertIn("--resolves finding", self.land(rc=3))
        self.record("fix", current, "--delta-from", original, "--resolves", "finding")
        self.assertIn("action: land now", self.land())

    def test_linear_delta_can_reuse_an_intermediate_fix_review(self):
        original = self.head
        self.record("original", original)
        intermediate = self.advance("First update")
        self.record("finding", intermediate, "--finding-class", "security", result="findings")
        fixed = self.advance("Fix the finding")
        self.record("fix", fixed, "--delta-from", intermediate, "--resolves", "finding")
        current = self.advance("Second update")
        self.record("wide", current, "--delta-from", original)

        self.assertIn("action: land now", self.land())
        later = self.advance("Follow-up update")
        self.record("follow-up", later, "--delta-from", current)
        self.assertIn("action: land now", self.land())

    def test_high_risk_delta_cannot_reuse_a_same_family_fix_review(self):
        original = self.head
        self.record("original", original)
        intermediate = self.advance("First update")
        self.record("finding", intermediate, "--finding-class", "security", result="findings")
        fixed = self.advance("Fix the finding")
        later = self.advance("Second update")
        original_ledger = self.ledger.read_text()

        for reviewer in ("pool-a:engine-z@high", "pool-c:engine-z@high"):
            for head in (fixed, later):
                with self.subTest(reviewer=reviewer, head=head):
                    self.ledger.write_text(original_ledger)
                    self.range = ["--base", self.base, "--head", head]
                    self.record("fix", fixed, "--delta-from", intermediate, "--resolves", "finding",
                                reviewer=reviewer)
                    self.record("wide", head, "--delta-from", original)

                    self.assertIn("--resolves finding", self.land(risk="high", rc=3))
                    self.record("verified", head, "--delta-from", original, "--resolves", "finding")
                    self.assertIn("action: land now", self.land(risk="high"))

    def test_linear_delta_cannot_reuse_a_fix_review_after_its_head(self):
        original = self.head
        self.record("original", original)
        intermediate = self.advance("First update")
        self.record("finding", intermediate, "--finding-class", "security", result="findings")
        current = self.advance("Second update")
        fixed = self.advance("Fix the finding")
        self.record("fix", fixed, "--delta-from", intermediate, "--resolves", "finding")
        self.range = ["--base", self.base, "--head", current]
        self.record("wide", current, "--delta-from", original)

        self.assertIn("--resolves finding", self.land(rc=3))

    def test_late_intermediate_finding_survives_a_previous_full_review(self):
        original = self.head
        self.record("original", original)
        intermediate = self.advance("First update")
        current = self.advance("Second update")
        self.record("delta", current, "--delta-from", original)
        self.record("full-current", current)
        self.assertIn("action: land now", self.land())

        self.record("late", intermediate, "--finding-class", "security", result="findings")
        self.assertIn(f"review findings: late on {self.base}..{intermediate}", self.land(rc=3))
        self.record("fix", current, "--delta-from", original, "--resolves", "late")
        self.assertIn("action: land now", self.land())

    def test_linear_delta_cannot_resolve_findings_on_a_side_branch(self):
        original = self.head
        self.record("original", original)
        current = self.advance("Main feature update")
        self.git("checkout", "-q", "--detach", original)
        side = self.advance("Unrelated feature update")
        self.record("side", side, "--finding-class", "security", result="findings")
        self.git("checkout", "-q", "--detach", current)
        self.range = ["--base", self.base, "--head", current]

        error = self.record("wrong", current, "--delta-from", original, "--resolves", "side", rc=1)
        self.assertIn("--resolves side is outside review", error)
        self.record("delta", current, "--delta-from", original)
        self.assertIn("action: land now", self.land())

    def _branch_fix_merge(self, merge_args, *, extra_branch=False, evil=False):
        original = self.head
        self.scope()
        self.record("original", original)
        (self.checkout / "index.txt").write_text("flagged content\n", encoding="utf-8")
        self.git("commit", "-qam", "Introduce finding")
        finding_head = self.git("rev-parse", "HEAD")
        self.scope()
        self.record("finding", finding_head, "--finding-class", "security", result="findings")

        self.git("checkout", "-qb", "fix-branch", finding_head)
        (self.checkout / "index.txt").write_text("fixed content\n", encoding="utf-8")
        self.git("commit", "-qam", "Fix the finding")
        fixed = self.git("rev-parse", "HEAD")
        self.scope()
        self.record("fix", fixed, "--delta-from", finding_head, "--resolves", "finding")

        extra = None
        if extra_branch:
            self.git("checkout", "-qb", "extra-branch", finding_head)
            (self.checkout / "extra.txt").write_text("extra\n", encoding="utf-8")
            self.git("add", "extra.txt")
            self.git("commit", "-qm", "Extra branch commit")
            extra = self.git("rev-parse", "HEAD")

        self.git("checkout", "-q", "--detach", finding_head)
        (self.checkout / "main.txt").write_text("main line update\n", encoding="utf-8")
        self.git("add", "main.txt")
        self.git("commit", "-qm", "Main line update")
        targets = ["fix-branch", *(("extra-branch",) if extra else ())]
        if evil:
            self.git("merge", "--no-ff", "--no-commit", *targets)
            (self.checkout / "index.txt").write_text("flagged content\n", encoding="utf-8")
            self.git("add", "index.txt")
            self.git("commit", "-qm", "Evil merge dropping fix")
        else:
            self.git("merge", "--no-ff", "-qm", "Merge fix branch", *merge_args, *targets)
        merged = self.git("rev-parse", "HEAD")
        self.head = merged
        self.range = ["--base", self.base, "--head", merged]
        self.scope()
        self.record("wide", merged, "--delta-from", original)
        return original, finding_head, fixed, merged

    def test_delta_rejects_contained_fix_dropped_by_ours_merge(self):
        original, _, _, merged = self._branch_fix_merge(["-s", "ours"])
        held = self.land(rc=3)
        self.assertIn("--resolves finding", held)
        self.record("verified", merged, "--delta-from", original, "--resolves", "finding")
        self.assertIn("action: land now", self.land())

    def test_delta_rejects_contained_fix_in_octopus_merge(self):
        original, _, _, merged = self._branch_fix_merge(["-s", "ours"], extra_branch=True)
        held = self.land(rc=3)
        self.assertIn("--resolves finding", held)
        self.record("verified", merged, "--delta-from", original, "--resolves", "finding")
        self.assertIn("action: land now", self.land())

    def test_delta_rejects_contained_fix_dropped_by_evil_merge(self):
        original, _, _, merged = self._branch_fix_merge([], evil=True)
        held = self.land(rc=3)
        self.assertIn("--resolves finding", held)
        self.record("verified", merged, "--delta-from", original, "--resolves", "finding")
        self.assertIn("action: land now", self.land())

    def test_delta_accepts_contained_fix_kept_by_clean_merge(self):
        self._branch_fix_merge([])
        self.assertIn("action: land now", self.land())

    def test_delta_rejects_contained_fix_dropped_by_conflict_ours_merge(self):
        original = self.head
        self.scope()
        self.record("original", original)
        (self.checkout / "index.txt").write_text("flagged content\n", encoding="utf-8")
        self.git("commit", "-qam", "Introduce finding")
        finding_head = self.git("rev-parse", "HEAD")
        self.scope()
        self.record("finding", finding_head, "--finding-class", "security", result="findings")

        self.git("checkout", "-qb", "fix-branch", finding_head)
        (self.checkout / "index.txt").write_text("fixed content\n", encoding="utf-8")
        self.git("commit", "-qam", "Fix the finding")
        fixed = self.git("rev-parse", "HEAD")
        self.scope()
        self.record("fix", fixed, "--delta-from", finding_head, "--resolves", "finding")

        self.git("checkout", "-q", "--detach", finding_head)
        (self.checkout / "index.txt").write_text("still flagged\n", encoding="utf-8")
        self.git("commit", "-qam", "Conflicting main update")
        self.git("merge", "--no-ff", "-X", "ours", "-qm", "Conflict merge keeping ours", "fix-branch")
        merged = self.git("rev-parse", "HEAD")
        self.head = merged
        self.range = ["--base", self.base, "--head", merged]
        self.scope()
        self.record("wide", merged, "--delta-from", original)
        held = self.land(rc=3)
        self.assertIn("--resolves finding", held)
        self.record("verified", merged, "--delta-from", original, "--resolves", "finding")
        self.assertIn("action: land now", self.land())

    def test_wide_delta_rejects_reviewed_conflict_merge_restoring_flagged(self):
        base = self.base
        original = self.head
        self.scope()
        self.record("original", original)
        (self.checkout / "index.txt").write_text("flagged\n", encoding="utf-8")
        self.git("commit", "-qam", "Introduce finding")
        finding_head = self.git("rev-parse", "HEAD")
        self.scope()
        self.record("finding", finding_head, "--finding-class", "security", result="findings")

        (self.checkout / "index.txt").write_text("fixed\n", encoding="utf-8")
        self.git("commit", "-qam", "Fix the finding")
        fixed = self.git("rev-parse", "HEAD")
        self.scope()
        self.record("fix", fixed, "--delta-from", finding_head, "--resolves", "finding")

        self.git("checkout", "-q", "--detach", base)
        (self.checkout / "index.txt").write_text("upstream\n", encoding="utf-8")
        (self.checkout / "upstream.txt").write_text("upstream extra\n", encoding="utf-8")
        self.git("add", "upstream.txt")
        self.git("commit", "-qam", "Upstream conflict")
        upstream = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", upstream)

        self.git("checkout", "-q", "--detach", fixed)
        merge = subprocess.run(["git", "-C", str(self.checkout), "merge", "--no-ff", "--no-commit", upstream],
                               env=self.env, capture_output=True, text=True)
        self.assertEqual(merge.returncode, 1, merge.stdout + merge.stderr)
        (self.checkout / "index.txt").write_text("flagged\n", encoding="utf-8")
        self.git("add", "index.txt")
        self.git("commit", "-qm", "Conflict merge restoring flagged")
        merged = self.git("rev-parse", "HEAD")

        self.cli("scope", "--repo", str(self.checkout), "--base", upstream, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        self.record("resolution", merged, "--merge-from", f"{base}..{fixed}", base=upstream)

        self.head = merged
        self.range = ["--base", base, "--head", merged]
        self.scope()
        self.record("wide", merged, "--delta-from", original)
        held = self.land(rc=3)
        self.assertIn("--resolves finding", held)
        self.record("verified", merged, "--delta-from", original, "--resolves", "finding")
        self.assertIn("action: land now", self.land())

    def test_commits_preserved_rejects_invalid_and_missing_identical_shas(self):
        preserved = orch._review_deltas._commits_preserved
        self.assertFalse(preserved(orch, str(self.checkout), "broken!", "broken!"))
        self.assertFalse(preserved(orch, str(self.checkout), "1" * 40, "1" * 40))
        self.assertFalse(preserved(orch, str(self.checkout), "HEAD", "HEAD"))
        self.assertTrue(preserved(orch, str(self.checkout), self.head, self.head))
