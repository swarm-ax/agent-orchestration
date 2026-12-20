"""Full-range finding resolutions after a linear rebase."""

import json
import shlex
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class RebasedResolves(ReceiptFixture, unittest.TestCase):
    def finding(self):
        self.scope()
        self.record("finding", self.head, "--finding-class", "security", result="findings")
        return self.head

    def advance_target(self):
        self.git("checkout", "--detach", self.base)
        (self.checkout / "upstream.txt").write_text("upstream change\n", encoding="utf-8")
        self.git("add", "upstream.txt")
        self.git("commit", "-m", "upstream change")
        base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", base)
        return base

    def rebase(self, head):
        base = self.advance_target()
        self.git("cherry-pick", f"{self.base}..{head}")
        return base, self.git("rev-parse", "HEAD")

    def assert_full_retry(self, output, base, head):
        actions = [line for line in output.splitlines() if line.startswith("action:")]
        self.assertEqual(len(actions), 1, output)
        command = shlex.split("orch.py " + actions[0].split("orch.py ", 1)[1])
        self.assertEqual(command[:2], ["orch.py", "review-round"])
        for flag in ("--resolves", "--rebase-from", "--delta-from"):
            self.assertNotIn(flag, command)
        self.assertEqual(command[command.index("--base") + 1], base)
        self.assertEqual(command[command.index("--head") + 1], head)
        return command[2:]

    def test_full_review_resolves_a_paired_rebase(self):
        self.finding()
        base, head = self.rebase(self.head)
        self.range = ["--base", base, "--head", head]
        self.cli("scope", "--repo", str(self.checkout), "--base", base, "--head", head,
                 "--ref", self.ref, "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        held = self.land(risk="low", rc=3)
        self.assertIn("--resolves finding", held.splitlines()[-1])
        self.record("resolved", head, "--resolves", "finding", base=base)
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        self.assertEqual(next(row["resolves"] for row in rows if row.get("run_id") == "resolved"), ["finding"])
        self.assertTrue(self.land(risk="low").endswith("action: land now\n"))

    def follow_review(self, args, run):
        report = self.root / "review.md"
        report.write_text("VERDICT: clean\n", encoding="utf-8")
        values = {"$REVIEW_REPORT_FILE": str(report), "$REVIEW_RUN_ID": run,
                  "$REVIEWER": "pool-b:engine-b@high", "$IMPLEMENTER": "engine-a", "$REVIEW_EVIDENCE": "checks:green"}
        return self.cli("review-round", *(values.get(arg, arg) for arg in args))

    def resolve_from_landing(self, base, head):
        self.range = ["--base", base, "--head", head]
        self.cli("scope", "--repo", str(self.checkout), *self.range, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        held = self.land(risk="low", rc=3)
        actions = [line for line in held.splitlines() if line.startswith("action:")]
        self.assertEqual(len(actions), 1, held)
        self.assertIn("--resolves finding", actions[0])
        command = shlex.split(actions[0].split("orch.py ", 1)[1])
        self.assertEqual(command[0], "review-round")
        self.assertTrue(self.follow_review(command[1:], "resolved").endswith("action: review complete\n"))
        self.assertTrue(self.land(risk="low").endswith("action: land now\n"))

    def test_follow_landing_after_patch_preserving_squash(self):
        original = self.advance("Second patch commit")
        self.finding()
        base = self.advance_target()
        self.git("cherry-pick", "--no-commit", f"{self.base}..{original}")
        self.git("commit", "-m", "Squash the patch")
        head = self.git("rev-parse", "HEAD")
        self.resolve_from_landing(base, head)

    def test_follow_landing_after_automatic_target_merge(self):
        original = self.finding()
        base = self.advance_target()
        self.git("checkout", "--detach", original)
        self.git("merge", "--no-ff", "-m", "Merge target", base)
        head = self.git("rev-parse", "HEAD")
        self.resolve_from_landing(base, head)

    def test_unpaired_rewrite_has_one_executable_full_review_retry(self):
        base, _ = self.rebase(self.finding())
        self.git("reset", "--hard", base)
        (self.checkout / "replacement.txt").write_text("different implementation\n", encoding="utf-8")
        self.git("add", "replacement.txt")
        self.git("commit", "-m", "replace the original change")
        head = self.git("rev-parse", "HEAD")
        output = self.record("rewritten", head, "--resolves", "finding", base=base, rc=1)
        command = self.assert_full_retry(output, base, head)
        held = self.record("rewritten", head, "--resolves", "finding", "--rebase-from",
                           f"{self.base}..{self.head}", base=base, rc=1)
        self.assert_full_retry(held, base, head)
        self.assertTrue(self.follow_review(command, "rewritten").endswith("action: review complete\n"))

    def test_missing_old_commit_requests_recovery_without_writing_a_review(self):
        old_head = self.finding()
        base, head = self.rebase(old_head)
        self.record("missing", head, base=base)
        (self.checkout / ".git/objects" / old_head[:2] / old_head[2:]).unlink()
        before = self.ledger.read_bytes()
        held = self.record("missing", head, "--resolves", "finding", base=base, rc=1)
        actions = [line for line in held.splitlines() if line.startswith("action:")]
        self.assertEqual(len(actions), 1, held)
        self.assertIn(old_head, actions[0])
        self.assertIn(f"git -C {self.checkout} fetch --all", actions[0])
        self.assertNotIn("orch.py review-round", actions[0])
        self.assertEqual(self.ledger.read_bytes(), before)

    def test_intervening_commit_prevents_paired_resolution_and_carried_approval(self):
        self.scope()
        self.review("old-approval", "pool-b", "engine-b")
        self.finding()
        advanced = self.advance("unreviewed intervening change")
        base, head = self.rebase(advanced)
        self.range = ["--base", base, "--head", head]
        self.scope()
        held = self.record("incomplete", head, "--resolves", "finding", base=base, rc=1)
        self.assert_full_retry(held, base, head)
        self.assertIn("action: hold landing", self.land(risk="low", rc=3))

    def test_empty_and_failed_range_diff_do_not_pair(self):
        old = self.finding()
        base, head = self.rebase(old)
        inputs = orch._sibling_module("orch_review_inputs")
        with patch.object(inputs, "_range_diff", return_value=(0, "")):
            self.assertIs(inputs.rebased_resolution(orch, str(self.checkout), (self.base, old), (base, head)), False)
        with patch.object(inputs, "_range_diff", return_value=(128, "")):
            unavailable = inputs.rebased_resolution(orch, str(self.checkout), (self.base, old), (base, head))
        self.assertEqual(unavailable.missing, "range-diff objects")
        self.assertIn("fetch --all", unavailable.recovery)
