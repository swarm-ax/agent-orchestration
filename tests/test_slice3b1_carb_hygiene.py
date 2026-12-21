"""Tests for CRA #1329 Slice 3b-1: CARB live helper and hygiene_paths ∩ ¬High risk delta check."""

import math
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch

setUpModule = isolate_module

CARB = orch._sibling_module("orch_review_carb")
CORRECTION = orch._sibling_module("orch_review_correction")


def _base_input(**overrides):
    data = {
        "state": "ordinary",
        "round": 1,
        "maxRounds": 3,
        "verdict": "findings",
        "isDelta": False,
        "hardBlocking": 1,
        "resolvedBlocking": 2,
        "newBlocking": 1,
        "consecutiveDivergingRounds": 0,
        "designGap": False,
        "surgicalSlotsRemaining": 1,
        "patchProdLoc": 40,
    }
    data.update(overrides)
    return data


def _git(root, *args):
    subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, text=True)
    return subprocess.run(
        ["git", "-C", str(root), "rev-parse", "HEAD"], check=True, capture_output=True, text=True
    ).stdout.strip()


class HygieneDeltaTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        subprocess.run(["git", "-C", str(self.root), "init", "-b", "main"], check=True, capture_output=True)
        subprocess.run(["git", "-C", str(self.root), "config", "user.email", "t@example.com"], check=True)
        subprocess.run(["git", "-C", str(self.root), "config", "user.name", "Test"], check=True)
        (self.root / "README.md").write_text("init\n")
        subprocess.run(["git", "-C", str(self.root), "add", "."], check=True)
        subprocess.run(["git", "-C", str(self.root), "commit", "-m", "init"], check=True, capture_output=True)
        self.base = _git(self.root, "rev-parse", "HEAD")

    def tearDown(self):
        self._tmp.cleanup()

    def _commit(self, rel_path, content="x\n"):
        target = self.root / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        subprocess.run(["git", "-C", str(self.root), "add", rel_path], check=True)
        subprocess.run(["git", "-C", str(self.root), "commit", "-m", f"add {rel_path}"], check=True, capture_output=True)
        return _git(self.root, "rev-parse", "HEAD")

    def test_default_hygiene_paths_is_empty_and_opt_in(self):
        head = self._commit("changes/foo.md", "bump: patch\n")
        self.assertEqual(CARB.DEFAULT_HYGIENE_PATHS, ())
        self.assertFalse(CARB.is_hygiene_delta(orch, self.root, self.base, head, {}))
        policy = {"Review-options": {"hygiene_paths": ["changes/"]}}
        self.assertTrue(CARB.is_hygiene_delta(orch, self.root, self.base, head, policy))

    def test_accepts_custom_hygiene_paths(self):
        head = self._commit("docs/notes/changelog.txt", "note\n")
        policy = {"Review-options": {"hygiene_paths": ["docs/notes/"]}}
        self.assertTrue(CARB.is_hygiene_delta(orch, self.root, self.base, head, policy))

    def test_rejects_high_risk_path_even_when_in_hygiene_paths(self):
        head = self._commit(".github/workflows/ci.yml", "name: ci\n")
        policy_str = {
            "High risk": ".github/workflows/**; class:auto-activating",
            "Review-options": {"hygiene_paths": [".github/workflows/", "changes/"]},
        }
        self.assertFalse(CARB.is_hygiene_delta(orch, self.root, self.base, head, policy_str))

        policy_parsed = {
            "High risk": [{"kind": "glob", "value": ".github/workflows/**"}],
            "Review-options": {"hygiene_paths": [".github/workflows/", "changes/"]},
        }
        self.assertFalse(CARB.is_hygiene_delta(orch, self.root, self.base, head, policy_parsed))

        policy_override = {"Review-options": {"hygiene_paths": [".github/workflows/"]}}
        self.assertFalse(
            CARB.is_hygiene_delta(
                orch, self.root, self.base, head, policy_override, high_risk_patterns=[".github/workflows/**"]
            )
        )

    def test_rejects_empty_diff(self):
        self.assertFalse(CARB.is_hygiene_delta(orch, self.root, self.base, self.base, {}))

    def test_rejects_mixed_hygiene_and_prod_files(self):
        self._commit("changes/foo.md", "bump: patch\n")
        head = self._commit("src/app.py", "print('hi')\n")
        policy = {"Review-options": {"hygiene_paths": ["changes/"]}}
        self.assertFalse(CARB.is_hygiene_delta(orch, self.root, self.base, head, policy))

    def test_remains_active_when_degraded(self):
        head = self._commit("changes/foo.md", "bump: patch\n")
        policy = {"Review-options": {"hygiene_paths": ["changes/"]}}
        for env in ({"AO_NO_DAEMON": "1"}, {"AO_ENGINE": "python"}):
            with self.subTest(env=env), mock.patch.dict(os.environ, env, clear=False):
                self.assertTrue(CARB.is_degraded())
                self.assertTrue(CARB.is_hygiene_delta(orch, self.root, self.base, head, policy))

    def test_rejects_source_high_risk_directive_even_when_in_hygiene_paths(self):
        head = self._commit("changes/foo.md", "bump: patch\n")
        for high_risk in (
            "source:changes/foo.md",
            [{"kind": "source", "value": "changes/foo.md"}],
        ):
            with self.subTest(high_risk=high_risk):
                policy = {"High risk": high_risk, "Review-options": {"hygiene_paths": ["changes/"]}}
                self.assertFalse(CARB.is_hygiene_delta(orch, self.root, self.base, head, policy))

    def test_rejects_unsafe_refs(self):
        head = self._commit("changes/foo.md", "bump: patch\n")
        policy = {"Review-options": {"hygiene_paths": ["changes/"]}}
        for bad in ("--option", f"{self.base}..{head}", "bad ref", "bad\nref", "bad\x00ref"):
            with self.subTest(bad=bad):
                self.assertFalse(CARB.is_hygiene_delta(orch, self.root, bad, head, policy))
                self.assertFalse(CARB.is_hygiene_delta(orch, self.root, self.base, bad, policy))

    def test_policy_schema_validates_hygiene_paths(self):
        validator = orch._PROCESS_MAPS["Review-options"]["hygiene_paths"]
        self.assertTrue(validator(["changes/", "docs/notes/**"]))
        self.assertTrue(validator([]))
        self.assertFalse(validator("changes/"))
        self.assertFalse(validator(["./changes/"]))
        self.assertFalse(validator(["source:changes/foo.md"]))
        self.assertFalse(validator(["../outside"]))

    def test_rejects_rename_from_high_risk_path(self):
        base = self._commit(".github/workflows/ci.yml", "name: ci\n")
        (self.root / "changes").mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "-C", str(self.root), "mv", ".github/workflows/ci.yml", "changes/ci.yml"], check=True)
        subprocess.run(["git", "-C", str(self.root), "commit", "-m", "rename ci"], check=True, capture_output=True)
        head = _git(self.root, "rev-parse", "HEAD")
        policy = {"High risk": ".github/workflows/**", "Review-options": {"hygiene_paths": ["changes/"]}}
        self.assertFalse(CARB.is_hygiene_delta(orch, self.root, base, head, policy))

    def test_handles_non_ascii_paths_without_git_quoting(self):
        head = self._commit("changes/á.yml", "x: 1\n")
        policy = {"High risk": "changes/*.yml", "Review-options": {"hygiene_paths": ["**"]}}
        self.assertFalse(CARB.is_hygiene_delta(orch, self.root, self.base, head, policy))

    def test_string_high_risk_enforces_class_auto_activating(self):
        head = self._commit(".github/workflows/ci.yml", "name: ci\n")
        policy = {"High risk": "class:auto-activating", "Review-options": {"hygiene_paths": [".github/workflows/"]}}
        self.assertFalse(CARB.is_hygiene_delta(orch, self.root, self.base, head, policy))


class CarbDecisionTests(unittest.TestCase):
    def test_single_call_surgical_clean_chains_to_landed_review(self):
        for inp in (
            _base_input(state="surgical_bound", verdict="clean", hardBlocking=0),
            _base_input(state="surgical_bound", verdict="findings", hardBlocking=0, followUpOrAccepted=2),
        ):
            with self.subTest(inp=inp):
                decision = CARB.evaluate_carb_decision(inp)
                self.assertEqual(decision["action"], "land")
                self.assertEqual(decision["nextState"], "landed_review")
                self.assertEqual(decision["charge"], 1)
                self.assertEqual(decision["resolutionChain"], ["surgical_bound", "final_pending", "landed_review"])

    def test_surgical_hard_fail_requires_redesign(self):
        decision = CARB.evaluate_carb_decision(_base_input(state="surgical_bound", verdict="findings", hardBlocking=1))
        self.assertEqual(decision["event"], "surgical_hard_fail")
        self.assertEqual(decision["action"], "redesign-required")
        self.assertEqual(decision["nextState"], "redesign_required")

    def test_hygiene_delta_has_zero_charge(self):
        decision = CARB.evaluate_carb_decision(_base_input(state="ordinary", ciHygieneOnly=True))
        self.assertEqual(decision["event"], "ci_hygiene_delta")
        self.assertEqual(decision["action"], "hygiene-noop")
        self.assertEqual(decision["charge"], 0)
        self.assertEqual(decision["nextState"], "ordinary")

    def test_clean_verified_r3_delta_lands(self):
        decision = CARB.evaluate_carb_decision(
            _base_input(round=3, maxRounds=3, verdict="clean", isDelta=True, verifiedCleanDelta=True, hardBlocking=0)
        )
        self.assertEqual(decision["event"], "clean_verified_delta")
        self.assertEqual(decision["action"], "land")
        self.assertEqual(decision["nextState"], "landed_review")

    def test_two_round_divergence_circuit_breaker(self):
        first = CARB.evaluate_carb_decision(
            _base_input(round=1, maxRounds=4, resolvedBlocking=1, newBlocking=1, consecutiveDivergingRounds=0)
        )
        self.assertEqual(first["event"], "converging_findings")
        self.assertEqual(first["action"], "continue")

        second = CARB.evaluate_carb_decision(
            _base_input(round=2, maxRounds=4, resolvedBlocking=1, newBlocking=2, consecutiveDivergingRounds=1)
        )
        self.assertEqual(second["event"], "diverging_findings")
        self.assertEqual(second["action"], "redesign-required")
        self.assertEqual(second["nextState"], "redesign_required")

    def test_invalid_patch_prod_loc_fails_closed(self):
        for bad_loc in (None, math.nan, math.inf, -1, True):
            with self.subTest(bad_loc=bad_loc):
                inp = _base_input(state="surgical_reserved", round=3, maxRounds=3, patchProdLoc=bad_loc)
                decision = CARB.evaluate_carb_decision(inp)
                self.assertEqual(decision["nextState"], "redesign_required")
                self.assertFalse(decision["allowSurgicalSlot"])

    def test_illegal_transition_fails_closed(self):
        decision = CARB.evaluate_carb_decision(_base_input(state="redesign_required", verdict="clean", hardBlocking=0))
        self.assertEqual(decision["action"], "illegal-transition")
        self.assertEqual(decision["transitionError"], "illegal-transition")
        self.assertEqual(decision["nextState"], "redesign_required")

    def test_degraded_keeps_pure_evaluator_active(self):
        for env in ({"AO_NO_DAEMON": "1"}, {"AO_ENGINE": "python"}):
            with self.subTest(env=env), mock.patch.dict(os.environ, env, clear=False):
                decision = CARB.evaluate_carb_decision(_base_input())
                self.assertIsNotNone(decision)
                self.assertEqual(decision["action"], "continue")

    def test_final_pending_nonblocking_findings_lands(self):
        decision = CARB.evaluate_carb_decision(
            _base_input(state="final_pending", verdict="findings", hardBlocking=0, followUpOrAccepted=2)
        )
        self.assertEqual(decision["event"], "surgical_clean")
        self.assertEqual(decision["action"], "land")
        self.assertEqual(decision["nextState"], "landed_review")
        self.assertNotIn("transitionError", decision)

    def test_threshold_validation_matches_typescript(self):
        with self.assertRaises(ValueError):
            CARB.evaluate_carb_decision(_base_input(surgicalMaxProdLoc=None))
        for key in ("surgicalMaxProdLoc", "surgicalMaxHardBlocking", "divergenceRoundLimit"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                CARB.evaluate_carb_decision(_base_input(**{key: 1.5}))
        decision = CARB.evaluate_carb_decision(_base_input(surgicalMaxProdLoc=150.0, round=3, maxRounds=3, patchProdLoc=150))
        self.assertEqual(decision["action"], "reserve-surgical")
        huge = CARB.evaluate_carb_decision(_base_input(round=3, maxRounds=3, patchProdLoc=10**400))
        self.assertEqual(huge["nextState"], "redesign_required")

    def test_review_outcome_honors_carb_redesign_required(self):
        policy_mod = orch._sibling_module("orch_review_policy")
        record = {"result": "findings", "finding_classes": {"security": 1}, "carb_decision": "redesign-required"}
        options = {"max_rounds": 3, "stop_on_regression": True, "after_cap_blocking": ["security"]}
        self.assertEqual(policy_mod._review_outcome(orch, record, 2, options), "redesign")
        self.assertTrue(policy_mod.blocks_landing(orch, record, 2, options))

    def test_annotate_round_requires_clean_tree_for_hygiene_delta(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "-C", str(root), "init", "-b", "main"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(root), "config", "user.email", "t@example.com"], check=True)
            subprocess.run(["git", "-C", str(root), "config", "user.name", "Test"], check=True)
            (root / "README.md").write_text("init\n")
            subprocess.run(["git", "-C", str(root), "add", "."], check=True)
            subprocess.run(["git", "-C", str(root), "commit", "-m", "init"], check=True, capture_output=True)
            base = _git(root, "rev-parse", "HEAD")
            (root / "changes").mkdir()
            (root / "changes/a.md").write_text("bump: patch\n")
            subprocess.run(["git", "-C", str(root), "add", "."], check=True)
            subprocess.run(["git", "-C", str(root), "commit", "-m", "chg"], check=True, capture_output=True)
            head = _git(root, "rev-parse", "HEAD")
            policy = {"Review-options": {"hygiene_paths": ["changes/"]}}
            dirty_row = {"base": base, "head": head, "dirty": True, "charge_v1": 1}
            CARB.annotate_round(orch, root, dirty_row, [], {}, policy=policy)
            self.assertNotIn("hygiene_delta", dirty_row)
            self.assertEqual(dirty_row["charge_v1"], 1)
            clean_row = {"base": base, "head": head, "dirty": False, "charge_v1": 1}
            CARB.annotate_round(orch, root, clean_row, [], {}, policy=policy)
            self.assertTrue(clean_row["hygiene_delta"])
            self.assertEqual(clean_row["charge_v1"], 0)


class AcceptVerdictCarbIntegrationTests(unittest.TestCase):
    def _cycle_and_options(self):
        rule = orch._sibling_module("orch_gate_rule_budget")
        c = rule.c
        base, head = "a" * 40, "b" * 40
        fix_coords = c.CapRange(base, "c" * 40)
        witness = c.CapSpendWitness("spend-1", c.CapRange(base, head), head, base)
        active = c.CapReservation("cyc-1", fix_coords, c.CapCandidate.FIX)
        binding = c.CapBinding(active, "sel-1", "w-1")
        facts = rule.fold_cap(
            witness,
            (
                c.CapEvidence(0, "0", c.CapIntent(c.CapEvent.RESERVE_NEW, active)),
                c.CapEvidence(1, "1", c.CapIntent(c.CapEvent.BIND, binding)),
            ),
        )
        cycle = CORRECTION.Cycle(facts, {"run_id": "spend-1"}, {}, {}, False)
        options = {"max_rounds": 3, "after_cap_nonblocking": ["follow-up", "accepted-risk"]}
        return cycle, options

    def test_nonblocking_corrected_verdict_resolves_to_land(self):
        cycle, options = self._cycle_and_options()
        row = {"run_id": "w-1", "result": "findings", "finding_classes": {"follow-up": 1}, "cap_decision": "land"}
        CORRECTION.accept_verdict(orch, cycle, row, options)
        self.assertEqual(row["cap_decision"], "land")
        self.assertEqual(row["carb_state"], "landed_review")

    def test_blocking_corrected_verdict_closes_and_redesigns(self):
        cycle, options = self._cycle_and_options()
        row = {"run_id": "w-1", "result": "findings", "finding_classes": {"security": 1}, "cap_decision": "land"}
        CORRECTION.accept_verdict(orch, cycle, row, options)
        self.assertEqual(row["cap_decision"], "close-and-redesign")
        self.assertEqual(row["carb_state"], "redesign_required")

    def test_clean_with_disallowed_accepted_risk_matches_carb_state(self):
        cycle, options = self._cycle_and_options()
        options["after_cap_nonblocking"] = ["follow-up"]
        row = {"run_id": "w-1", "result": "clean", "finding_classes": {"accepted-risk": 1}, "cap_decision": "land"}
        CORRECTION.accept_verdict(orch, cycle, row, options)
        self.assertEqual(row["cap_decision"], "close-and-redesign")
        self.assertEqual(row["carb_state"], "redesign_required")

    def test_reconcile_adjudicated_verdict_updates_carb_state(self):
        row = {
            "cap_cycle": "cyc-1",
            "cap_decision": "close-and-redesign",
            "carb_state": "redesign_required",
            "result": "findings",
            "finding_classes": {"follow-up": 1},
        }
        options = {"after_cap_nonblocking": ["follow-up"]}
        with mock.patch.object(CORRECTION, "policy", return_value=options):
            CORRECTION.reconcile_adjudicated_verdict(orch, mock.Mock(), ".", None, options, row, None)
        self.assertEqual(row["cap_decision"], "land")
        self.assertEqual(row["carb_state"], "landed_review")


if __name__ == "__main__":
    unittest.main()
