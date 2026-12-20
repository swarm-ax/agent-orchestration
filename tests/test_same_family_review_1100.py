"""Regression suite for #1100: same-family fresh-context review fallback, wording, strict mode, and same-model rounds."""

import json
import shlex
import tempfile
import unittest
from pathlib import Path

from tests._isolation import isolate_module
from tests._orch_test_support import CATALOG_PATH, smoke_each_command
from tests.test_land_receipts import ReceiptFixture, SKILL

setUpModule = isolate_module


class Issue1100SelectionAndWording(unittest.TestCase):
    NOW = "2026-11-20T21:00:00Z"

    @classmethod
    def setUpClass(cls):
        cls.runner = staticmethod(smoke_each_command())

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.env = {
            "HOME": str(self.root),
            "AGENT_ORCHESTRATION_ASSETS": str(self.root / "assets.yaml"),
        }
        self.assets = self.root / "assets.yaml"

    def cli(self, *args, rc=0):
        result = self.runner(
            SKILL / "scripts/orch.py", *args,
            "--assets", str(self.assets), "--catalog", CATALOG_PATH, "--now", self.NOW,
            cwd=self.root, env=self.env, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, rc, result.stdout + result.stderr)
        return result.stdout

    def _issue_1100_assets(self, *, claude_status="ok", extra_prefs=""):
        self.assets.write_text(
            "version: 1\n"
            "preferences:\n"
            "  below_tier: stage\n"
            + extra_prefs +
            "providers:\n"
            f"  - id: claudeAgent\n    status: {claude_status}\n"
            + ("    exhausted_until: 2026-11-21T02:00:00+00:00\n" if claude_status == "exhausted" else "") +
            "  - id: codex\n    status: exhausted\n    exhausted_until: 2026-11-21T01:00:00+00:00\n"
            "  - id: antigravity\n    status: ok\n"
            "    groups:\n"
            "      - name: Gemini Models\n        models: [gemini-4-neon, gemini-4-hydrogen, gemini-4-argon]\n"
            "        status: exhausted\n        exhausted_until: 2026-11-21T03:00:00+00:00\n",
            encoding="utf-8",
        )

    def test_gap1_defer_and_select_dispatch_fresh_context_opus_when_other_families_unusable(self):
        self._issue_1100_assets()
        avail = "claudeAgent:claude-opus-5-5,claudeAgent:claude-sonnet-5-5,codex:gpt-6-2-sol,antigravity:gemini-4-neon"
        defer_out = self.cli(
            "defer", "--role", "reviewer", "--ref", "PR-1100",
            "--complexity", "hard", "--risk", "high",
            "--implementer", "claudeAgent:claude-opus-5-5",
            "--available", avail,
            rc=5,
        )
        self.assertIn("dispatch reviewer claudeAgent/claude-opus-5-5 @ xhigh", defer_out)
        self.assertIn("do not defer PR-1100", defer_out)
        self.assertIn("same-family", defer_out)
        self.assertIn("same-model, fresh context", defer_out)
        self.assertNotIn("degrad", defer_out.lower())
        self.assertNotIn("followup recorded", defer_out)

        sel_out = self.cli(
            "select", "--role", "reviewer", "--ref", "PR-1100",
            "--complexity", "hard", "--risk", "high",
            "--implementer", "claudeAgent:claude-opus-5-5",
            "--available", avail, "--full",
            rc=0,
        )
        self.assertIn("same-model, fresh context", sel_out)
        self.assertIn("dispatch reviewer claudeAgent/claude-opus-5-5 @ xhigh", sel_out)
        self.assertNotIn("degrad", sel_out.lower())
        self.assertNotIn("followup recorded", sel_out)

    def test_gap1_preference_order_diff_family_then_diff_model_then_same_model_then_hold(self):
        self.assets.write_text(
            "version: 1\nproviders:\n"
            "  - id: claudeAgent\n    status: ok\n"
            "  - id: codex\n    status: ok\n",
            encoding="utf-8",
        )
        avail = "claudeAgent:claude-opus-5-5,claudeAgent:claude-sonnet-5-5,codex:gpt-6-2-sol"
        out_a = self.cli(
            "select", "--role", "reviewer", "--complexity", "standard", "--risk", "medium",
            "--implementer", "claude-opus-5-5", "--available", avail,
        )
        self.assertIn("dispatch reviewer codex/gpt-6-2-sol", out_a)

        self._issue_1100_assets()
        out_b = self.cli(
            "select", "--role", "reviewer", "--complexity", "standard", "--risk", "medium",
            "--implementer", "claude-opus-5-5", "--available", avail,
        )
        self.assertIn("dispatch reviewer claudeAgent/claude-sonnet-5-5", out_b)
        self.assertIn("same-family", out_b)
        self.assertNotIn("degrad", out_b.lower())

        out_c = self.cli(
            "select", "--role", "reviewer", "--complexity", "hard", "--risk", "high",
            "--implementer", "claude-opus-5-5", "--available", avail,
        )
        self.assertIn("dispatch reviewer claudeAgent/claude-opus-5-5 @ xhigh", out_c)
        self.assertNotIn("degrad", out_c.lower())

        self._issue_1100_assets(claude_status="exhausted")
        out_hold = self.cli(
            "select", "--role", "reviewer", "--ref", "PR-1100",
            "--complexity", "hard", "--risk", "high",
            "--implementer", "claude-opus-5-5", "--available", avail,
            rc=4,
        )
        self.assertIn("action: hold the review until", out_hold)

    def test_gap2_launch_same_family_and_same_model_have_no_degraded_wording(self):
        self._issue_1100_assets()
        brief = self.root / "brief.md"
        brief.write_text("Review the diff carefully.\n", encoding="utf-8")
        for name, risk_vals, avail, expected_header in (
            (
                "same-fam.launch.yaml",
                "{size: 1, uncertainty: 1, deps: 1, consequences: 0, verification: 0, coordination: 0}",
                "[claudeAgent:claude-sonnet-5-5, codex:gpt-6-2-sol]",
                "reviewer: same-family (different model, fresh context)",
            ),
            (
                "same-model.launch.yaml",
                "{size: 2, uncertainty: 2, deps: 2, consequences: 2, verification: 1, coordination: 0}",
                "[claudeAgent:claude-opus-5-5, codex:gpt-6-2-sol]",
                "reviewer: same-family (same-model, fresh context)",
            ),
        ):
            with self.subTest(name=name):
                spec = self.root / name
                spec.write_text(
                    f"version: 1\nrole: reviewer\ntitle: {name}\nrepo: .\nbrief: brief.md\n"
                    f"rubric: {risk_vals}\nimplementer: claudeAgent:claude-opus-5-5\n"
                    f"available: {avail}\nworkspace: {{strategy: root}}\n",
                    encoding="utf-8",
                )
                out = self.cli("launch", str(spec), "--no-probe")
                self.assertNotIn("degrad", out.lower())
                payload = json.loads((self.root / name.replace(".launch.yaml", ".payload.json")).read_text())
                header = payload["message"].partition("\n\n")[0]
                self.assertIn(expected_header, header)
                self.assertNotIn("degrad", header.lower())

    def test_gap3_strict_mode_schema_validation_in_assets_and_harness(self):
        self.assets.write_text(
            "version: 1\n"
            "preferences:\n  review:\n    cross_family_high_risk: strict\n"
            "harnesses:\n  t3:\n    preferences:\n      review:\n        cross_family_high_risk: strict\n",
            encoding="utf-8",
        )
        out = self.cli("check")
        self.assertIn("ok:", out)

        self.assets.write_text(
            "version: 1\n"
            "preferences:\n  review:\n    cross_family_high_risk: maybe\n",
            encoding="utf-8",
        )
        bad = self.cli("check", rc=1)
        self.assertIn("cross_family_high_risk", bad)

    def test_nit3_stage4_below_tier_cross_family_records_no_cross_family_followup(self):
        self.assets.write_text(
            "version: 1\n"
            "preferences:\n  below_tier: proceed\n"
            "providers:\n"
            "  - id: claudeAgent\n    status: exhausted\n    exhausted_until: 2026-11-21T02:00:00+00:00\n"
            "  - id: antigravity\n    status: ok\n",
            encoding="utf-8",
        )
        out = self.cli(
            "select", "--role", "reviewer", "--ref", "PR-1100",
            "--complexity", "hard", "--risk", "high",
            "--implementer", "claudeAgent:claude-opus-5-5",
            "--available", "claudeAgent:claude-opus-5-5,antigravity:gemini-3-8-flash",
            "--full",
            rc=0,
        )
        self.assertIn("dispatch reviewer antigravity/gemini-3-8-flash", out)
        self.assertNotIn("followup recorded: [preferred-review]", out)
        self.assertNotIn("cross-family re-review follow-up was recorded", out)


class Issue1100ReviewRoundAndLandCheck(ReceiptFixture, unittest.TestCase):
    NOW = "2026-11-20T21:00:00Z"

    def setUp(self):
        super().setUp()
        self.cli_runner = smoke_each_command()

    def _write_exhausted_other_family_assets(self, *, pref_value=None, harness_pref=None):
        lines = ["version: 1"]
        if pref_value is not None:
            lines.append(f"preferences: {{review: {{cross_family_high_risk: {json.dumps(pref_value)}}}}}")
        lines.extend([
            "providers:",
            "  - id: pool-a",
            "    status: ok",
            "  - id: pool-b",
            "    status: exhausted",
            "    exhausted_until: 2026-11-21T01:00:00+00:00",
        ])
        if harness_pref is not None:
            lines.append(f"harnesses: {{t3: {{preferences: {{review: {{cross_family_high_risk: {json.dumps(harness_pref)}}}}}}}}}")
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text("\n".join(lines) + "\n", encoding="utf-8")

    def test_reviewer_override_respects_high_risk_cross_family_policy(self):
        for policy in (True, "strict"):
            with self.subTest(policy=policy):
                self.configure_target(f'- Repo-name: example\n- High risk: index.txt\n'
                                      f'- Review-options: {{"cross_family_high_risk": {json.dumps(policy)}}}\n')
                self.scope()
                args = (
                    "select", "--role", "reviewer", "--ref", self.ref,
                    "--repo-dir", str(self.checkout), *self.range, "--complexity", "standard",
                    "--risk", "high", "--implementer", "engine-a",
                    "--override", "pool-a:engine-a@high", "--reason", "quota", "--now", self.NOW,
                )
                missing = self.cli(*args, rc=1)
                self.assertIn("requires --available", missing)
                offered = self.cli(*args, "--available", "pool-a:engine-a,pool-b:engine-b", rc=1)
                self.assertIn("target is absent from eligible --available routes", offered)

    def test_gap4_review_round_and_land_check_accept_same_model_fresh_context(self):
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        self._write_exhausted_other_family_assets()
        self.scope()
        out = self.record("fresh-same-model", self.head, "--available", "pool-a:engine-a,pool-b:engine-b",
                          reviewer="pool-a:engine-a@high")
        self.assertIn("same-family", out)
        self.assertIn("same-model, fresh context", out)
        self.assertIn("action: review complete", out)
        row = json.loads(self.ledger.read_text().splitlines()[-1])
        self.assertEqual(row["relation"], "same-family")
        self.assertEqual(row["model"], "engine-a")
        self.assertEqual(row["implementer"], "engine-a")

        land_out = self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW)
        self.assertIn("review receipt: same-family (same-model, fresh context)", land_out)
        self.assertIn("action: land now", land_out)

    def test_gap4_self_review_and_implementer_run_stay_strictly_excluded(self):
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        self._write_exhausted_other_family_assets()
        self.scope()
        self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref, "--run-id", "self-1", "--self")
        self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW, rc=3)

        for repo_args in ((), ("--repo", "alternate")):
            with self.subTest(repo_args=repo_args):
                self.ledger.unlink()
                self.scope()
                self.cli(
                    "log", "--outcome", "incomplete", "--role", "implementer", "--run-id", "impl-run",
                    "--effective", "pool-a:engine-a@high", "--provider", "pool-a", "--model", "engine-a",
                    "--effort", "high", "--complexity", "standard", "--risk", "high", "--ref", self.ref,
                    "--repo-dir", str(self.checkout), *repo_args,
                )
                if repo_args:
                    with self.ledger.open("a") as stream:
                        print(json.dumps(dict(event="complete", role="implementer", run_id="impl-run",
                                              repo="alternate", ref=self.ref, head=self.head)), file=stream)
                report = self.record("impl-run", self.head, reviewer="pool-a:engine-a@high", rc=3 if repo_args else 0)
                if repo_args:
                    self.assertIn('--repo-name "$CANONICAL_PROJECT"', report)
                self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW, rc=3)
                self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW, risk="low", rc=3)

    def test_gap3_cross_family_true_keys_on_available_now_and_strict_holds_on_exhausted(self):
        def reseed(policy_text):
            self.configure_target(policy_text)
            if self.ledger.exists():
                self.ledger.unlink()
            self.scope()
            self.record("fresh-same-model", self.head, reviewer="pool-a:engine-a@high")

        reseed('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        self._write_exhausted_other_family_assets()
        self.assertIn("action: land now", self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW))

        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
            "version: 1\nproviders:\n  - id: pool-a\n    status: ok\n  - id: pool-b\n    status: ok\n"
        )
        held_usable = self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW, rc=3)
        self.assertIn("record a cross-family review", held_usable)

        reseed('- Repo-name: example\n- Review-options: {"cross_family_high_risk": "strict"}\n')
        self._write_exhausted_other_family_assets()
        self.assertIn('"cross_family_high_risk": "strict"', self.cli("policy", "--check", "--repo-dir", str(self.checkout)))
        held_strict = self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW, rc=3)
        self.assertIn("record a cross-family review", held_strict)

        self.assertIn("action: land now", self.land("--available", "pool-a:engine-a", "--now", self.NOW))

        for user_val in (True, False):
            with self.subTest(user_val=user_val):
                self._write_exhausted_other_family_assets(harness_pref=user_val)
                self.cli(
                    "--harness", "t3", "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                    "--base", self.base, "--head", self.head,
                    "--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW,
                    rc=3,
                )

        reseed("- Repo-name: example\n")
        self._write_exhausted_other_family_assets(pref_value="strict")
        self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW, rc=3)
        self.assertIn("action: land now", self.land("--available", "pool-a:engine-a", "--now", self.NOW))

    def test_full_issue_1100_acceptance_chain_with_real_catalog(self):
        """End-to-end acceptance: codex exhausted, Gemini group unusable, implementer claude-opus-5-5, high risk."""
        self.catalog = Path(CATALOG_PATH)
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
            "version: 1\n"
            "preferences:\n  below_tier: stage\n"
            "providers:\n"
            "  - id: claudeAgent\n    status: ok\n"
            "  - id: codex\n    status: exhausted\n    exhausted_until: 2026-11-21T01:00:00+00:00\n"
            "  - id: antigravity\n    status: ok\n"
            "    groups:\n"
            "      - name: Gemini Models\n        models: [gemini-4-neon, gemini-4-hydrogen, gemini-4-argon]\n"
            "        status: exhausted\n        exhausted_until: 2026-11-21T03:00:00+00:00\n",
            encoding="utf-8",
        )
        avail = "claudeAgent:claude-opus-5-5,codex:gpt-6-2-sol,antigravity:gemini-4-neon"
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "claudeAgent:claude-opus-5-5@xhigh", "--author-role", "implementer")
        defer_out = self.cli(
            "defer", "--role", "reviewer", "--ref", self.ref,
            "--complexity", "hard", "--risk", "high",
            "--implementer", "claudeAgent:claude-opus-5-5",
            "--available", avail, "--now", self.NOW,
            rc=5,
        )
        self.assertIn("dispatch reviewer claudeAgent/claude-opus-5-5 @ xhigh", defer_out)
        self.assertNotIn("degrad", defer_out.lower())
        round_out = self.cli(
            "review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
            "--run-id", "fresh-opus", "--result", "clean", "--evidence", "tests:passed",
            "--implementer", "claude-opus-5-5", "--reviewer", "claudeAgent:claude-opus-5-5@xhigh",
            "--base", self.base, "--head", self.head, "--available", avail, "--now", self.NOW,
        )
        self.assertIn("review relation: same-family (same-model, fresh context)", round_out)
        land_out = self.land("--available", avail, "--now", self.NOW)
        self.assertIn("review receipt: same-family (same-model, fresh context)", land_out)
        self.assertIn("action: land now", land_out)

    def test_r1_finding1_repo_strict_preserves_harness_scoped_true_on_single_family(self):
        self._write_exhausted_other_family_assets(harness_pref=True)
        for project_val in (True, "strict"):
            with self.subTest(project_val=project_val):
                self.configure_target(f'- Repo-name: example\n- Review-options: {{"cross_family_high_risk": {json.dumps(project_val)}}}\n')
                if self.ledger.exists():
                    self.ledger.unlink()
                self.scope()
                self.record("fresh-same-model", self.head, reviewer="pool-a:engine-a@high")
                held = self.cli(
                    "--harness", "t3", "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                    "--base", self.base, "--head", self.head,
                    "--available", "pool-a:engine-a", "--now", self.NOW,
                    rc=3,
                )
                self.assertIn("defer this land until discovery exposes another family", held)

    def test_r1_finding2_and_nit2_below_tier_other_family_and_tier_floor_override(self):
        self.catalog = Path(CATALOG_PATH)
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
            "version: 1\n"
            "preferences:\n  below_tier: stage\n"
            "providers:\n"
            "  - id: claudeAgent\n    status: ok\n"
            "  - id: antigravity\n    status: ok\n"
            "  - id: codex\n    status: ok\n",
            encoding="utf-8",
        )
        avail = "claudeAgent:claude-opus-5-5,antigravity:gemini-3-8-flash"
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "claudeAgent:claude-opus-5-5@xhigh", "--author-role", "implementer")
        sel = self.cli(
            "select", "--role", "reviewer", "--ref", self.ref,
            "--complexity", "hard", "--risk", "high",
            "--implementer", "claudeAgent:claude-opus-5-5",
            "--available", avail, "--now", self.NOW,
        )
        self.assertIn("dispatch reviewer claudeAgent/claude-opus-5-5 @ xhigh", sel)
        self.cli(
            "review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
            "--run-id", "fresh-opus", "--result", "clean", "--evidence", "tests:passed",
            "--implementer", "claude-opus-5-5", "--reviewer", "claudeAgent:claude-opus-5-5@xhigh",
            "--base", self.base, "--head", self.head, "--available", avail, "--now", self.NOW,
        )
        land_out = self.land("--available", avail, "--now", self.NOW)
        self.assertIn("action: land now", land_out)

        sol_avail = "claudeAgent:claude-opus-5-5,codex:gpt-6-2-sol"
        self.assertIn("action: land now", self.land("--available", sol_avail, "--now", self.NOW))
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
            "version: 1\n"
            "preferences:\n"
            "  below_tier: stage\n"
            "  tier_floors:\n    T4: 55\n"
            "providers:\n"
            "  - id: claudeAgent\n    status: ok\n"
            "  - id: codex\n    status: ok\n",
            encoding="utf-8",
        )
        held = self.land("--available", sol_avail, "--now", self.NOW, rc=3)
        self.assertIn("record a cross-family review", held)

    def test_r1_finding3_post_cap_rebased_final_review_with_exhausted_other_family(self):
        self.catalog = Path(CATALOG_PATH)
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
            "version: 1\n"
            "preferences:\n"
            "  below_tier: stage\n"
            "  review:\n    max_rounds: 1\n"
            "providers:\n"
            "  - id: claudeAgent\n    status: ok\n"
            "  - id: codex\n    status: exhausted\n    exhausted_until: 2026-11-21T01:00:00+00:00\n",
            encoding="utf-8",
        )
        avail = "claudeAgent:claude-opus-5-5,codex:gpt-6-2-sol"
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "claudeAgent:claude-opus-5-5@xhigh", "--author-role", "implementer")
        self.cli(
            "review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
            "--run-id", "round-1", "--result", "findings", "--evidence", "tests:passed",
            "--implementer", "claude-opus-5-5", "--reviewer", "claudeAgent:claude-opus-5-5@xhigh",
            "--base", self.base, "--head", self.head, "--available", avail, "--now", self.NOW,
        )
        self.cli("review-round", "--cap", "--repo-dir", str(self.checkout), "--ref", self.ref,
                 "--base", self.base, "--head", self.head, "--now", self.NOW)
        self.cli("dispatch-check", "--final-review", "--repo-dir", str(self.checkout), "--ref", self.ref,
                 "--role", "reviewer", "--expected", "claudeAgent:claude-opus-5-5@xhigh", "--worker-run", "final-1",
                 "--now", self.NOW)
        self.cli(
            "review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
            "--run-id", "final-1", "--result", "clean", "--evidence", "tests:passed",
            "--implementer", "claude-opus-5-5", "--reviewer", "claudeAgent:claude-opus-5-5@xhigh",
            "--base", self.base, "--head", self.head, "--available", avail, "--now", self.NOW,
        )
        old_head = self.head
        self.git("checkout", "--detach", self.base)
        (self.checkout / "upstream.txt").write_text("upstream\n", encoding="utf-8")
        self.git("add", "upstream.txt")
        self.git("commit", "-m", "Upstream move")
        new_base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", new_base)
        self.git("checkout", "--detach", old_head)
        self.git("rebase", "--onto", new_base, self.base)
        new_head = self.git("rev-parse", "HEAD")
        self.base, self.head = new_base, new_head
        self.range = ["--base", self.base, "--head", self.head]

        action = self.land("--available", avail, "--now", self.NOW, rc=3).splitlines()[-1]
        commands = [shlex.split(part.removeprefix("run orch.py ")) for part in action.split("; ")
                    if part.startswith("run orch.py ")]
        self.assertEqual([cmd[0] for cmd in commands], ["select", "dispatch-check", "review-round", "land-check"], action)
        select_cmd, dispatch_cmd, review_cmd, land_cmd = commands
        sel_out = self.cli(*select_cmd, "--now", self.NOW)
        self.assertIn("dispatch reviewer claudeAgent/claude-opus-5-5 @ xhigh", sel_out)
        obs = dict(run="rebased-final-2", provider="claudeAgent", model="claude-opus-5-5", effort="xhigh", service_tier="default")
        (self.root / dispatch_cmd[dispatch_cmd.index("--observed") + 1]).write_text(json.dumps(obs))
        self.cli(*dispatch_cmd, "--now", self.NOW)
        (self.root / review_cmd[review_cmd.index("--from-report") + 1]).write_text("VERDICT: clean\n")
        rec_out = self.cli(*review_cmd, "--available", avail, "--now", self.NOW)
        self.assertIn("action: review complete", rec_out)
        land_out = self.cli(*land_cmd, "--now", self.NOW)
        self.assertIn("action: land now", land_out)

        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": "strict"}\n')
        self.cli(*land_cmd, "--now", self.NOW, rc=3)

    def test_r1_finding4_orchestrator_authored_run_id_stays_excluded_from_self_review(self):
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        self._write_exhausted_other_family_assets()
        self.scope()
        self.cli(
            "select", "--role", "orchestrator", "--coordination", "1", "--run-id", "sel-orch",
            "--ref", self.ref, "--repo-dir", str(self.checkout),
            "--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW,
        )
        obs = dict(run="orch-run-1", provider="pool-a", model="engine-a", effort="high", service_tier="default")
        (self.root / "orch-obs.json").write_text(json.dumps(obs), encoding="utf-8")
        self.cli(
            "dispatch-check", "--ref", self.ref, "--repo-dir", str(self.checkout),
            "--selection", "sel-orch", "--observed", "orch-obs.json", "--now", self.NOW,
        )
        self.record("orch-run-1", self.head, reviewer="pool-a:engine-a@high")
        self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW, rc=3)
        self.land("--available", "pool-a:engine-a,pool-b:engine-b", "--now", self.NOW, risk="low", rc=3)

    def test_below_tier_author_floor_matches_select_for_opus_medium_and_sonnet_xhigh(self):
        self.catalog = Path(CATALOG_PATH)
        self.configure_target('- Repo-name: example\n- High risk: index.txt\n- Review-options: {"cross_family_high_risk": true}\n')
        cases = (
            ("opus-medium-stage", "claudeAgent:claude-opus-5-5@medium", "hard", "stage",
             "claudeAgent:claude-opus-5-5,codex:gpt-6-2-sol", "claudeAgent/claude-opus-5-5 @ xhigh",
             "claudeAgent:claude-opus-5-5@xhigh", ()),
            ("opus-medium-range", "claudeAgent:claude-opus-5-5@medium", "hard", "stage",
             "claudeAgent:claude-opus-5-5,codex:gpt-6-2-sol", "claudeAgent/claude-opus-5-5 @ xhigh",
             "claudeAgent:claude-opus-5-5@xhigh", tuple(self.range)),
            ("sonnet-xhigh-stage", "claudeAgent:claude-sonnet-5-5@xhigh", "standard", "stage",
             "claudeAgent:claude-opus-5-5,claudeAgent:claude-sonnet-5-5,codex:gpt-6-2-sol",
             "claudeAgent/claude-opus-5-5 @ xhigh", "claudeAgent:claude-opus-5-5@xhigh", ()),
            ("sonnet-xhigh-proceed", "claudeAgent:claude-sonnet-5-5@xhigh", "standard", "proceed",
             "claudeAgent:claude-opus-5-5,claudeAgent:claude-sonnet-5-5,codex:gpt-6-2-sol",
             "claudeAgent/claude-opus-5-5 @ xhigh", "claudeAgent:claude-opus-5-5@xhigh", ()),
        )
        for name, author, complexity, mode, avail, expected_pick, reviewer, range_args in cases:
            with self.subTest(name=name):
                if self.ledger.exists():
                    self.ledger.unlink()
                Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
                    f"version: 1\npreferences:\n  below_tier: {mode}\nproviders:\n"
                    "  - id: claudeAgent\n    status: ok\n  - id: codex\n    status: ok\n",
                    encoding="utf-8",
                )
                impl = author.split("@")[0]
                self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                         "--author", author, "--author-role", "implementer")
                sel = self.cli(
                    "select", "--role", "reviewer", "--ref", self.ref, "--repo-dir", str(self.checkout),
                    *range_args, "--complexity", complexity, "--risk", "high", "--implementer", impl,
                    "--available", avail, "--now", self.NOW,
                )
                self.assertIn(f"dispatch reviewer {expected_pick}", sel)
                self.cli(
                    "review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                    "--run-id", f"fresh-{name}", "--result", "clean", "--evidence", "tests:passed",
                    "--implementer", impl.split(":")[1], "--reviewer", reviewer,
                    "--base", self.base, "--head", self.head, "--available", avail, "--now", self.NOW,
                )
                land_out = self.land("--available", avail, "--now", self.NOW)
                self.assertIn("action: land now", land_out)

        with self.subTest(name="legacy-opus-fallback"):
            self.ledger.unlink()
            Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
                "version: 1\npreferences:\n  below_tier: stage\nproviders:\n"
                "  - id: claudeAgent\n    status: ok\n  - id: codex\n    status: ok\n",
                encoding="utf-8",
            )
            avail = "claudeAgent:claude-opus-5-5,codex:gpt-6-2-sol"
            self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                     "--author", "claudeAgent:claude-opus-5-5@medium", "--author-role", "implementer")
            self.cli(
                "review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                "--run-id", "legacy-opus", "--result", "clean", "--evidence", "tests:passed",
                "--implementer", "claude-opus-5-5", "--reviewer", "claudeAgent:claude-opus-5-5@xhigh",
                "--base", self.base, "--head", self.head, "--available", avail, "--now", self.NOW,
            )
            self.assertIn("action: land now", self.land("--available", avail, "--now", self.NOW))

    def test_nit2_strict_mode_exhausted_other_family_hold_includes_range_and_quota_recovery(self):
        self.catalog = Path(CATALOG_PATH)
        self.configure_target('- Repo-name: example\n- High risk: index.txt\n- Review-options: {"cross_family_high_risk": "strict"}\n')
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
            "version: 1\npreferences:\n  below_tier: stage\nproviders:\n"
            "  - id: claudeAgent\n    status: ok\n"
            "  - id: codex\n    status: exhausted\n    exhausted_until: 2026-11-21T01:00:00+00:00\n",
            encoding="utf-8",
        )
        avail = "claudeAgent:claude-opus-5-5,codex:gpt-6-2-sol"
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "claudeAgent:claude-opus-5-5@xhigh", "--author-role", "implementer")
        self.cli(
            "review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
            "--run-id", "fresh-rev-1", "--result", "clean", "--evidence", "tests:passed",
            "--implementer", "claude-opus-5-5", "--reviewer", "claudeAgent:claude-opus-5-5@xhigh",
            "--base", self.base, "--head", self.head, "--available", avail, "--now", self.NOW,
        )
        held = self.land("--available", avail, "--now", self.NOW, rc=3)
        self.assertIn(f"--base {self.base} --head {self.head}", held)
        self.assertIn("record a cross-family review", held)
        self.assertIn("rerun on quota recovery", held)
        follow = self.cli(
            "select", "--role", "reviewer", "--ref", self.ref, "--repo-dir", str(self.checkout),
            *self.range, "--complexity", "hard", "--risk", "high",
            "--implementer", "claudeAgent:claude-opus-5-5", "--available", avail, "--now", self.NOW,
            rc=4,
        )
        self.assertIn("action: hold the review until", follow)

    def test_nit1_same_model_review_round_rejects_calling_thread_id(self):
        self.configure_target('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        self._write_exhausted_other_family_assets()
        self.scope()
        for key, thread_id in (("T3CODE_THREAD_ID", "thread-t3-1"), ("CODEX_THREAD_ID", "thread-codex-1")):
            with self.subTest(key=key):
                saved = self.env.get(key)
                self.env[key] = thread_id
                try:
                    rejected = self.record(thread_id, self.head, reviewer="pool-a:engine-a@high", rc=1)
                    self.assertIn("select --role reviewer", rejected)
                    accepted = self.record(f"fresh-{thread_id}", self.head, reviewer="pool-a:engine-a@high", rc=0)
                    self.assertIn("action: review complete", accepted)
                    cross = self.record(thread_id, self.head, reviewer="pool-b:engine-b@high", rc=0)
                    self.assertIn("action: review complete", cross)
                finally:
                    if saved is None:
                        self.env.pop(key, None)
                    else:
                        self.env[key] = saved


if __name__ == "__main__":
    unittest.main()
