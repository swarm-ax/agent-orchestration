"""Only eligible evidence can retire a contained finding."""

import shlex
import shutil
import subprocess
import unittest

from tests._isolation import isolate_module
from tests.test_land_receipts import ReceiptFixture, behaviour

setUpModule = isolate_module


class ContainedReviewEligibility(ReceiptFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.review_limit(10)
        self.parent = self.head
        self.advance("Follow-up")

    def finding(self, head=None, base=None):
        self.record("late", head or self.parent, "--finding-class", "security", result="findings", base=base)

    def check_reviewer(self, reviewed, *flags):
        self.record("first", self.head)
        self.finding()
        self.record("ineligible", reviewed, *flags, reviewer="pool-c:engine-z@high")
        self.assertIn("review findings: late on", self.land(rc=3))
        self.record("eligible", reviewed, *flags)
        self.assertIn("action: land now", self.land())

    def test_delta_to_landing_head(self):
        self.check_reviewer(self.head, "--delta-from", self.parent, "--resolves", "late")

    def test_delta_to_intermediate_head(self):
        middle = self.head
        self.advance("Final")
        self.check_reviewer(middle, "--delta-from", self.parent, "--resolves", "late")

    def test_full_review_of_parent(self):
        self.check_reviewer(self.parent)

    def test_full_review_of_landing_head(self):
        self.check_reviewer(self.head)

    def test_full_review_of_intermediate_head(self):
        middle = self.head
        self.advance("Final")
        self.check_reviewer(middle)

    def test_optional_same_family_review(self):
        self.head = self.parent
        self.configure_target("- Repo-name: example\n")
        self.parent = self.head
        self.advance("Follow-up")
        self.record("first", self.head)
        self.finding()
        self.record("verified", self.head, "--delta-from", self.parent, "--resolves", "late",
                    reviewer="pool-c:engine-z@high")
        self.assertIn("action: land now", self.land(risk="low"))

    def rebase_finding(self, *, before, extend=False, equivalent=False):
        self.record("first", self.head)
        if equivalent:
            self.git("commit", "--amend", "-qm", "Same patch, new message")
            self.head = self.git("rev-parse", "HEAD")
            self.scope()
        base, head = behaviour.fixture_rebase(self.checkout, self.env, self.base, self.head)
        parent = self.git("rev-parse", "HEAD~2")
        if before:
            self.finding(parent, base)
        self.cli("scope", "--repo", str(self.checkout), "--base", base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        self.record("rebased", head, "--rebase-from", f"{self.base}..{self.head}",
                    "--delta-from", self.git("rev-parse", "HEAD^"), base=base)
        self.base, self.head = base, head
        self.range = ["--base", base, "--head", head]
        if not before:
            self.finding(parent, base)
        if extend:
            self.advance("Final")
            self.record("delta", self.head, "--delta-from", head)
        held = self.land(risk="low", rc=3)
        self.assertIn(f"--head {self.head} --delta-from {parent}", held)
        self.record("verified", self.head, "--delta-from", parent, "--resolves", "late")
        self.assertIn("action: land now", self.land(risk="low"))

    def test_new_range_before_rebase_receipt(self):
        self.rebase_finding(before=True)

    def test_new_range_before_rebase_and_delta(self):
        self.rebase_finding(before=True, extend=True)

    def test_new_range_before_rebase_with_equivalent_source(self):
        self.rebase_finding(before=True, equivalent=True)

    def test_new_range_after_rebase_receipt(self):
        self.rebase_finding(before=False)

    def test_unpublished_commit_can_be_superseded_after_fetch(self):
        self.record("first", self.head)
        other = self.root / "other"
        subprocess.run(["git", "clone", "-q", "--no-local", str(self.checkout), str(other)],
                       env=self.env, check=True)
        (other / ".agents").mkdir(exist_ok=True)
        shutil.copy(self.policy, other / ".agents/orchestration.md")
        checkout, self.checkout = self.checkout, other
        try:
            self.git("checkout", "-q", "--detach", self.parent)
            self.git("commit", "--allow-empty", "-qm", "Unpublished")
            self.finding(self.git("rev-parse", "HEAD"))
        finally:
            self.checkout = checkout
        self.assertIn("fetch --all", self.land(risk="low", rc=3))
        self.git("fetch", "--all")
        held = self.land(risk="low", rc=3)
        self.assertIn("orch.py review-round", held)
        args = shlex.split(held.split("orch.py review-round ")[-1])
        self.assertNotIn("--delta-from", args)
        report = self.root / "review.txt"
        report.write_text("VERDICT: clean\n")
        values = {"$REVIEW_RUN_ID": "verified", "$REVIEW_EVIDENCE": "checks:green",
                  "$REVIEW_REPORT_FILE": str(report), "$REVIEWER": "pool-b:engine-b@high",
                  "$IMPLEMENTER": "engine-a"}
        before = self.ledger.read_bytes()
        missing = self.cli("review-round", *(values.get(arg, arg) for arg in args), rc=1)
        self.assertIn("missing reviewed commits", missing)
        self.assertEqual(self.ledger.read_bytes(), before)
        self.git("fetch", str(other), "HEAD")
        self.cli("review-round", *(values.get(arg, arg) for arg in args))
        self.assertIn("action: land now", self.land(risk="low"))

    def _side_branch_dropped_merge(self, *, use_resolves):
        finding_head = self.parent
        self.git("checkout", "-qb", "fix-branch", finding_head)
        (self.checkout / "fix.txt").write_text("fixed\n", encoding="utf-8")
        self.git("add", "fix.txt")
        self.git("commit", "-qm", "Fix on side branch")
        fixed = self.git("rev-parse", "HEAD")
        self.scope()
        self.git("checkout", "-q", "--detach", finding_head)
        (self.checkout / "main.txt").write_text("main change\n", encoding="utf-8")
        self.git("add", "main.txt")
        self.git("commit", "-qm", "Main change")
        self.git("merge", "--no-ff", "-s", "ours", "-qm", "Discard fix branch", "fix-branch")
        merged = self.git("rev-parse", "HEAD")
        self.head = merged
        self.range = ["--base", self.base, "--head", merged]
        self.scope()
        self.record("first", merged)
        self.finding(finding_head)
        if use_resolves:
            self.record("side-fix", fixed, "--delta-from", finding_head, "--resolves", "late")
        else:
            self.record("side-full", fixed)
        held = self.land(rc=3)
        self.assertIn("review findings: late on", held)
        self.assertIn(f"--head {merged}", held)
        self.record("verified", merged, "--delta-from", finding_head, "--resolves", "late")
        self.assertIn("action: land now", self.land())

    def test_dropped_side_branch_fix_cannot_retire_pending_finding(self):
        self._side_branch_dropped_merge(use_resolves=True)

    def test_dropped_side_branch_full_review_cannot_retire_pending_finding(self):
        self._side_branch_dropped_merge(use_resolves=False)

    def test_preserved_side_branch_fix_retires_pending_finding(self):
        finding_head = self.parent
        self.git("checkout", "-qb", "fix-branch", finding_head)
        (self.checkout / "fix.txt").write_text("fixed\n", encoding="utf-8")
        self.git("add", "fix.txt")
        self.git("commit", "-qm", "Fix on side branch")
        fixed = self.git("rev-parse", "HEAD")
        self.scope()
        self.git("checkout", "-q", "--detach", finding_head)
        (self.checkout / "main.txt").write_text("main change\n", encoding="utf-8")
        self.git("add", "main.txt")
        self.git("commit", "-qm", "Main change")
        self.git("merge", "--no-ff", "-qm", "Keep fix branch", "fix-branch")
        merged = self.git("rev-parse", "HEAD")
        self.head = merged
        self.range = ["--base", self.base, "--head", merged]
        self.scope()
        self.record("first", merged)
        self.finding(finding_head)
        self.record("side-fix", fixed, "--delta-from", finding_head, "--resolves", "late")
        self.assertIn("action: land now", self.land())

    def test_chained_auto_merge_before_reviewed_conflict_merge_preserves_fix(self):
        base = self.base
        self.git("checkout", "-q", "--detach", base)
        (self.checkout / "conflict.txt").write_text("branch conflict\n", encoding="utf-8")
        (self.checkout / "fix.txt").write_text("flagged\n", encoding="utf-8")
        self.git("add", "conflict.txt", "fix.txt")
        self.git("commit", "-qm", "Introduce finding and feature")
        finding_head = self.git("rev-parse", "HEAD")

        (self.checkout / "fix.txt").write_text("fixed\n", encoding="utf-8")
        self.git("commit", "-qam", "Fix finding")
        fixed = self.git("rev-parse", "HEAD")
        self.head = fixed
        self.range = ["--base", base, "--head", fixed]
        self.scope()
        self.record("first", fixed)

        self.git("checkout", "-q", "--detach", base)
        (self.checkout / "u1.txt").write_text("upstream 1\n", encoding="utf-8")
        self.git("add", "u1.txt")
        self.git("commit", "-qm", "Upstream 1")
        u1 = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "--detach", fixed)
        self.git("merge", "--no-ff", "-qm", "Auto-merge u1", u1)
        m1 = self.git("rev-parse", "HEAD")

        self.git("checkout", "-q", "--detach", u1)
        (self.checkout / "conflict.txt").write_text("upstream conflict\n", encoding="utf-8")
        self.git("add", "conflict.txt")
        self.git("commit", "-qm", "Upstream 2")
        u2 = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", u2)
        self.git("checkout", "-q", "--detach", m1)
        merge = subprocess.run(["git", "-C", str(self.checkout), "merge", "--no-ff", "--no-commit", u2],
                               env=self.env, capture_output=True, text=True)
        self.assertEqual(merge.returncode, 1, merge.stdout + merge.stderr)
        (self.checkout / "conflict.txt").write_text("resolved conflict\n", encoding="utf-8")
        self.git("add", "conflict.txt")
        self.git("commit", "-qm", "Resolve unrelated conflict")
        m2 = self.git("rev-parse", "HEAD")

        self.cli("scope", "--repo", str(self.checkout), "--base", u2, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        ledger_before_merge = self.ledger.read_text(encoding="utf-8")
        self.record("resolution", m2, "--merge-from", f"{base}..{fixed}", base=u2)
        self.finding(finding_head, base=base)
        self.record("fix", fixed, "--delta-from", finding_head, "--resolves", "late", base=base)
        self.head = m2
        self.range = ["--base", u2, "--head", m2]
        self.assertIn("action: land now", self.land(risk="low"))

        self.ledger.write_text(ledger_before_merge, encoding="utf-8")
        self.git("checkout", "-q", "--detach", u1)
        (self.checkout / "u1b.txt").write_text("upstream 1b\n", encoding="utf-8")
        self.git("add", "u1b.txt")
        self.git("commit", "-qm", "Upstream 1b")
        u1b = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "--detach", m1)
        self.git("merge", "--no-ff", "-qm", "Auto-merge u1b", u1b)
        m1b = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "--detach", u1b)
        (self.checkout / "conflict.txt").write_text("upstream conflict 2\n", encoding="utf-8")
        self.git("add", "conflict.txt")
        self.git("commit", "-qm", "Upstream 3")
        u3 = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", u3)
        self.git("checkout", "-q", "--detach", m1b)
        merge2 = subprocess.run(["git", "-C", str(self.checkout), "merge", "--no-ff", "--no-commit", u3],
                                env=self.env, capture_output=True, text=True)
        self.assertEqual(merge2.returncode, 1, merge2.stdout + merge2.stderr)
        (self.checkout / "conflict.txt").write_text("resolved conflict 2\n", encoding="utf-8")
        self.git("add", "conflict.txt")
        self.git("commit", "-qm", "Resolve unrelated conflict after two auto-merges")
        m3 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", u3, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        self.record("resolution2", m3, "--merge-from", f"{base}..{fixed}", base=u3)
        self.finding(finding_head, base=base)
        self.record("fix2", fixed, "--delta-from", finding_head, "--resolves", "late", base=base)
        self.head = m3
        self.range = ["--base", u3, "--head", m3]
        self.assertIn("action: land now", self.land(risk="low"))

    def _reviewed_merge_restoring_flagged(self, *, evil=False, resolution_after=False, full_fix=False):
        base = self.base
        self.git("checkout", "-q", "--detach", base)
        (self.checkout / "index.txt").write_text("flagged\n", encoding="utf-8")
        self.git("commit", "-qam", "Introduce flagged content")
        finding_head = self.git("rev-parse", "HEAD")

        (self.checkout / "index.txt").write_text("fixed\n", encoding="utf-8")
        (self.checkout / "keep.txt").write_text("branch change\n", encoding="utf-8")
        self.git("add", "keep.txt")
        self.git("commit", "-qam", "Fix flagged content")
        fixed = self.git("rev-parse", "HEAD")
        self.head = fixed
        self.range = ["--base", base, "--head", fixed]
        self.scope()
        self.record("first", fixed)

        self.git("checkout", "-q", "--detach", base)
        if evil:
            (self.checkout / "upstream.txt").write_text("upstream\n", encoding="utf-8")
            self.git("add", "upstream.txt")
        else:
            (self.checkout / "index.txt").write_text("upstream\n", encoding="utf-8")
        self.git("commit", "-qam", "Upstream update")
        u = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", u)
        self.git("checkout", "-q", "--detach", fixed)
        merge = subprocess.run(["git", "-C", str(self.checkout), "merge", "--no-ff", "--no-commit", u],
                               env=self.env, capture_output=True, text=True)
        self.assertEqual(merge.returncode, 0 if evil else 1, merge.stdout + merge.stderr)
        (self.checkout / "index.txt").write_text("flagged\n", encoding="utf-8")
        self.git("add", "index.txt")
        self.git("commit", "-qm", "Merge restoring flagged")
        merged = self.git("rev-parse", "HEAD")

        self.cli("scope", "--repo", str(self.checkout), "--base", u, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        if resolution_after:
            self.finding(finding_head, base=base)
            if full_fix:
                self.record("fix", fixed, base=base)
            else:
                self.record("fix", fixed, "--delta-from", finding_head, "--resolves", "late", base=base)
            self.record("resolution", merged, "--merge-from", f"{base}..{fixed}", base=u)
        else:
            self.record("resolution", merged, "--merge-from", f"{base}..{fixed}", base=u)
            self.finding(finding_head, base=base)
            self.record("fix", fixed, "--delta-from", finding_head, "--resolves", "late", base=base)
        self.head = merged
        self.range = ["--base", u, "--head", merged]
        held = self.land(risk="low", rc=3)
        self.assertIn("review findings: late on", held)

    def test_reviewed_conflict_or_evil_merge_restoring_flagged_cannot_retire_late_finding(self):
        base = self.base
        ledger_backup = self.ledger.read_text(encoding="utf-8") if self.ledger.exists() else ""
        for evil in (False, True):
            with self.subTest(evil=evil):
                self.ledger.write_text(ledger_backup, encoding="utf-8")
                self.base = base
                self._reviewed_merge_restoring_flagged(evil=evil)

    def test_post_fix_merge_resolution_restoring_flagged_holds(self):
        base = self.base
        ledger_backup = self.ledger.read_text(encoding="utf-8") if self.ledger.exists() else ""
        for evil in (False, True):
            for full_fix in (False, True):
                with self.subTest(evil=evil, full_fix=full_fix):
                    self.ledger.write_text(ledger_backup, encoding="utf-8")
                    self.base = base
                    self._reviewed_merge_restoring_flagged(evil=evil, resolution_after=True, full_fix=full_fix)

    def _renamed_fix_conflict_merge(self, *, reuse_name=False):
        base = self.base
        self.git("checkout", "-q", "--detach", base)
        (self.checkout / "fix.txt").write_text("base\n", encoding="utf-8")
        self.git("add", "fix.txt")
        self.git("commit", "-qm", "Add base fix file")
        base = self.git("rev-parse", "HEAD")
        self.base = base

        (self.checkout / "conflict.txt").write_text("branch\n", encoding="utf-8")
        (self.checkout / "fix.txt").write_text("flagged\n", encoding="utf-8")
        self.git("add", "conflict.txt", "fix.txt")
        self.git("commit", "-qm", "Introduce finding")
        finding_head = self.git("rev-parse", "HEAD")

        (self.checkout / "fix.txt").write_text("fixed\n", encoding="utf-8")
        self.git("commit", "-qam", "Fix finding")
        fixed = self.git("rev-parse", "HEAD")
        self.head = fixed
        self.range = ["--base", base, "--head", fixed]
        self.scope()
        self.record("first", fixed)

        self.git("checkout", "-q", "--detach", base)
        self.git("mv", "fix.txt", "renamed.txt")
        self.git("commit", "-qm", "Rename fix file upstream")
        u1 = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "--detach", fixed)
        self.git("merge", "--no-ff", "-qm", "Auto-merge rename", u1)
        m1 = self.git("rev-parse", "HEAD")

        self.git("checkout", "-q", "--detach", u1)
        (self.checkout / "conflict.txt").write_text("upstream\n", encoding="utf-8")
        (self.checkout / "renamed.txt").write_text("upstream-renamed\n", encoding="utf-8")
        files = ["conflict.txt", "renamed.txt"]
        if reuse_name:
            (self.checkout / "fix.txt").write_text("unrelated new file\n", encoding="utf-8")
            files.append("fix.txt")
        self.git("add", *files)
        self.git("commit", "-qm", "Conflict on renamed file")
        u2 = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", u2)
        self.git("checkout", "-q", "--detach", m1)
        merge = subprocess.run(["git", "-C", str(self.checkout), "merge", "--no-ff", "--no-commit", u2],
                               env=self.env, capture_output=True, text=True)
        self.assertEqual(merge.returncode, 1, merge.stdout + merge.stderr)
        (self.checkout / "conflict.txt").write_text("resolved\n", encoding="utf-8")
        (self.checkout / "renamed.txt").write_text("flagged\n", encoding="utf-8")
        self.git("add", "conflict.txt", "renamed.txt")
        self.git("commit", "-qm", "Resolve restoring flagged in renamed file")
        m2 = self.git("rev-parse", "HEAD")

        self.cli("scope", "--repo", str(self.checkout), "--base", u2, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        self.record("resolution", m2, "--merge-from", f"{base}..{fixed}", base=u2)
        self.finding(finding_head, base=base)
        self.record("fix", fixed, "--delta-from", finding_head, "--resolves", "late", base=base)
        self.head = m2
        self.range = ["--base", u2, "--head", m2]
        held = self.land(risk="low", rc=3)
        self.assertIn("review findings: late on", held)

    def test_reviewed_conflict_merge_after_renamed_fix_file_holds(self):
        base = self.base
        ledger_backup = self.ledger.read_text(encoding="utf-8") if self.ledger.exists() else ""
        for reuse_name in (False, True):
            with self.subTest(reuse_name=reuse_name):
                self.ledger.write_text(ledger_backup, encoding="utf-8")
                self.base = base
                self._renamed_fix_conflict_merge(reuse_name=reuse_name)
