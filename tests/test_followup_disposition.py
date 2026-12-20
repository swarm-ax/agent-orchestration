"""Follow-up disposition configuration."""

from tests._isolation import isolate_module
from tests.test_retro_stack import RetroWorkspace

setUpModule = isolate_module


class FollowupDispositionTests(RetroWorkspace):
    def test_followup_target_precedence_and_default(self):
        args = ("review-round", "--ref", "PR-72", "--run-id", "review-1", "--result", "findings",
                "--finding-class", "follow-up=3")
        self.assets.write_text('preferences: {review: {followup_target: "#123"}}\n')
        checkout = self.root / "target"
        (checkout / ".agents").mkdir(parents=True)
        policy = checkout / ".agents/orchestration.md"
        rc, out = self.orch(*args, "--repo-dir", checkout)
        self.assertEqual(rc, 0, out)
        self.assertIn("use canonical issue for P0–P2 or gate gaps", out)
        self.assertIn("comment on #123 for minor findings", out)
        policy.write_text('- Review-options: {"followup_target": "#456"}\n')
        self.assertIn("comment on #456 for minor findings", self.orch(*args, "--repo-dir", checkout)[1])
        self.assets.write_text("")
        policy.write_text("")
        self.assertIn("otherwise file one issue per verifiable cause", self.orch(*args, "--repo-dir", checkout)[1])
        self.assets.write_text('preferences: {review: {followup_target: 42}}\n')
        self.assertIn("preferences.review.followup_target", self.orch("check")[1])

    def test_accepted_risk_only_has_no_followup_clause(self):
        rc, out = self.orch("review-round", "--ref", "PR-72", "--run-id", "review-1", "--result", "findings",
                            "--finding-class", "accepted-risk=2")
        self.assertEqual(rc, 0, out)
        self.assertIn("action: add 2 line(s) to Accepted risk in the PR body", out)
        self.assertNotIn("follow-up finding(s)", out)

    def test_mixed_findings_keep_both_dispositions(self):
        rc, out = self.orch("review-round", "--ref", "PR-72", "--run-id", "review-1", "--result", "findings",
                            "--finding-class", "follow-up=2", "--finding-class", "accepted-risk=1")
        self.assertEqual(rc, 0, out)
        self.assertIn("action: group 2 follow-up finding(s) by cause", out)
        self.assertIn("use canonical issue for P0–P2 or gate gaps", out)
        self.assertIn("add 1 line(s) to Accepted risk in the PR body", out)
