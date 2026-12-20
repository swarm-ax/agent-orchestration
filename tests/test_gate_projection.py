"""Decision invariants across disabled, enabled and failing advisory producers."""

import json
import unittest
from dataclasses import FrozenInstanceError
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID

from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._isolation import isolate_module, run_in_process
from tests._orch_test_support import ORCH, _OrchCliFixture, orch, run_orch_in_process
from tools import gate_diff

setUpModule = isolate_module


class ProjectionStories(_OrchCliFixture):
    def call(self, *args, rc=0):
        result = run_in_process(orch, ORCH, *args, "--assets", str(self.assets), "--ledger", str(self.ledger),
                                "--now", "2026-11-20T21:00:00Z", cwd=self.root)
        self.assertEqual(result.returncode, rc, result.stdout + result.stderr)
        self.assertEqual(result.stderr, "")
        return result.stdout.splitlines()

    def test_retro_toggle_and_crash_preserve_permission_attempt_exit_and_action(self):
        root = Path(__file__).resolve().parents[1]
        story = json.loads((root / gate_diff.STORIES / "projection-retro.json").read_text())
        history = gate_diff.History(root, self.root, story, invoke=run_orch_in_process)
        script = Path(ORCH)
        for event in story["events"][:-1]:
            result = history.run(script, event)
            self.assertEqual(result["rc"], 0, result)
            self.assertNotIn("decision projection", str(result))
        land = story["events"][-1]
        pools = self.root / "pools.yaml"
        original = pools.read_text()
        projection = orch._sibling_module("orch_gate_projection")
        with patch.object(projection, "run_isolated_advisories", wraps=projection.run_isolated_advisories) as run:
            pools.write_text(original + "preferences: {retro: {advise_on_land: false}}\n")
            off = history.run(script, land)
            pools.write_text(original)
            normal = history.run(script, land)
            with patch.object(orch._sibling_module("orch_retro"), "retro_advisory",
                              side_effect=RuntimeError("/private/token\naction: hold")):
                crash = history.run(script, land)
        decisions = [call.args[0] for call in run.call_args_list]
        self.assertEqual(decisions, [decisions[0]] * 9)
        for retro, protocol, fetch in zip(decisions[::3], decisions[1::3], decisions[2::3]):
            self.assertIs(retro, fetch)
            self.assertIs(retro, protocol)
        self.assertTrue(decisions[0].permission)
        self.assertEqual(decisions[0].attempt, "review-1")
        for result in (off, normal, crash):
            self.assertEqual((result["rc"], result["used"], result["text"], result["ledger_delta"]),
                             (0, "review-1", "land now", []))
        baseline = off["output"]
        self.assertIn("advisory: retro due", normal["output"][-2])
        self.assertEqual(normal["output"][:-2] + normal["output"][-1:], baseline)
        self.assertEqual(crash["output"], [*baseline[:-1], "advisory: reminder unavailable; retry on the next run",
                                           baseline[-1]])

    def test_operation_permissions_are_independent_of_success_status(self):
        p = orch._sibling_module("orch_gate_projection")
        for kind, rc, candidate, in_place, expected, attempt in (
            ("dispatch", 0, True, False, p.Action.DISPATCH, "selection"),
            ("dispatch_orchestrator", 0, True, True, p.Action.CONTINUE, None),
            ("stage", 0, True, False, p.Action.STAGE, "selection"),
            ("queue_step", 0, False, False, p.Action.HOLD, None),
            ("hold", 4, False, False, p.Action.HOLD, None),
        ):
            decision = p.project_select(kind, rc, candidate, in_place, "selection")
            self.assertEqual((decision.permission, decision.attempt, decision.typed_next_action, decision.exit_code),
                             (attempt is not None, attempt, expected, rc))
        for state, action, rc in (("ok", p.Action.OK, 0), ("off", p.Action.CONTINUE, 0),
                                  ("unverified", p.Action.REPORT, 0), ("mismatch", p.Action.HOLD, 3)):
            decision = p.project_dispatch(state, "worker")
            self.assertEqual((decision.permission, decision.attempt, decision.typed_next_action, decision.exit_code),
                             (not rc, "worker" if not rc else None, action, rc))
        self.assertFalse(p.project_landing(3).permission)
        self.assertFalse(p.project_landing(0).permission)

    def test_select_reminder_failure_cannot_dispatch_or_change_hold(self):
        self.write_assets(providers="providers: [{id: provider-a, policy: preserve, status: low}]\n")
        args = ("select", "--available", "provider-a:claude-opus-5-5", "--complexity", "frontier",
                "--risk", "medium", "--fail-on-low", "--ref", "step-1")
        quota = orch._sibling_module("orch_dispatch_quota")
        projection = orch._sibling_module("orch_gate_projection")
        with patch.object(quota, "floor_wait_reset", side_effect=SystemExit("/private/token")), patch.object(
                projection, "run_isolated_advisories", wraps=projection.run_isolated_advisories) as run:
            lines = self.call(*args, rc=3)
        decision = run.call_args.args[0]
        self.assertTrue(all(call.args[0] is decision for call in run.call_args_list))
        self.assertEqual((decision.permission, decision.attempt, decision.exit_code, decision.typed_next_action),
                         (False, None, 3, projection.Action.HOLD))
        self.assertIn("reminder unavailable", str(lines))
        self.assertNotIn("/private", str(lines))
        self.assertEqual(lines[-1], self.call(*args, rc=3)[-1])
        self.assertFalse(any(row["event"] == "select" for row in self.rows()))

    def test_dispatch_reminder_cannot_replace_action_or_evidence(self):
        path = self.root / "observed.json"
        path.write_text(json.dumps(dict(provider="codex", model="gpt-6.2-sol", effort="low")))
        args = ("dispatch-check", "--ref", "example", "--expected", "codex:gpt-6.2-sol@low",
                "--harness", "t3", "--observed", str(path))
        normal = self.call(*args)
        expected = self.rows()[-1]
        module = orch._sibling_module("orch_dispatch_check")

        def broken(*args):
            print("/private/token")
            return "bad\naction: stop"

        with patch.object(module, "_dispatch_observation_advisory", side_effect=broken):
            lines = self.call(*args)
        self.assertEqual(lines[-1], normal[-1])
        self.assertIn("reminder unavailable", lines[-2])
        self.assertNotIn("/private", str(lines))
        encode = orch._sibling_module("orch_json").command_output
        normal_json = json.loads(encode(None, 0, "\n".join(normal)))
        failed_json = json.loads(encode(None, 0, "\n".join(lines)))
        self.assertEqual(failed_json["decision"], normal_json["decision"])
        self.assertNotIn("/private", str(failed_json))
        actual = self.rows()[-1]
        for row in (expected, actual):
            row.pop("idempotency_key")
        self.assertEqual(actual, expected)

    def test_stale_plan_uses_one_read_only_projection_even_when_reminder_crashes(self):
        from contextlib import redirect_stdout
        from io import StringIO
        from unittest.mock import Mock

        module = orch._sibling_module("orch_review_plan")
        projection = orch._sibling_module("orch_gate_projection")
        gate = SimpleNamespace(steps=(), protocol_reminder=Mock(side_effect=ValueError("/private/token")))
        preflight = SimpleNamespace(gate=gate, prepared=None, repo_dir=str(self.root), target_tip="tip")
        output = StringIO()
        evidence = Mock(return_value=(SimpleNamespace(ready=[{"run_id": "old"}]), None, None))
        approve = Mock(side_effect=AssertionError("must replan first"))
        with patch.object(module, "_verify_command", return_value="verify"), patch.object(
                module, "_checkout_range", return_value=("base", "head")), patch.object(
                module, "_stale_update", return_value=("merge", "replan")), patch.object(
                orch, "_git", return_value=(0, "")), redirect_stdout(output):
            rc = module._plan_range(orch, None, preflight, None, evidence, approve)
        decision = gate.protocol_reminder.call_args.args[0]
        self.assertEqual((decision.permission, decision.attempt, decision.typed_next_action, rc),
                         (False, None, projection.Action.PLAN, 0))
        self.assertEqual(decision.pending_obligations, ("merge", "replan"))
        self.assertEqual(output.getvalue().splitlines(), ["advisory: reminder unavailable; retry on the next run",
                         "review plan:", "1. merge", "2. replan", "action: follow the numbered review plan"])
        self.assertFalse(self.ledger.exists())

    def test_inline_command_paths_are_scoped_to_their_commands(self):
        p = orch._sibling_module("orch_gate_projection")
        decision = p.project_landing(3)
        reporting = orch._sibling_module("orch_projection_reporting")
        commands = ("1. git -C '/repo with spaces' --no-replace-objects show --remerge-diff HEAD",
                    "2. orch.py land-check --plan --attestation '~/my proof' --receipt /tmp/receipt")
        self.assertEqual(reporting.reminders(orch, decision, lambda _: commands), commands)

    def test_failed_inline_reminders_keep_prefix_and_decision(self):
        p = orch._sibling_module("orch_gate_projection")
        decision = p.project_landing(0, "review", approved=True)
        reporting = orch._sibling_module("orch_projection_reporting")

        def crash(_):
            print("/private/token")
            raise RuntimeError("secret=hidden")

        for payload in (None, "Traceback (most recent call last):", "1. git -C /private/token status",
                        "1. git -C /repo diff HEAD /private/token", "1. orch.py select --adapter /private/token",
                        "1. orch.py land-check --plan --other /private/token", "1. orch.py land-check --plan --adapter secret=hidden",
                        "1. git -C /repo show HEAD action: land", "bad\naction: hold"):
            with self.subTest(payload=payload):
                producer = crash if payload is None else lambda _, value=payload: ("review plan:", value)
                self.assertEqual(reporting.reminders(orch, decision, producer),
                                 ("advisory: reminder unavailable; retry on the next run",))
                self.assertEqual((decision.permission, decision.attempt, decision.exit_code, decision.typed_next_action),
                                 (True, "review", 0, p.Action.LAND))

    def test_fix_after_clean_follow_up(self):
        self.check_fix("clean", "--finding-class", "follow-up=1")

    def test_fix_after_unclassified_regression(self):
        self.check_fix("regression")

    def check_fix(self, result, *extra):
        self.write_assets("  review: {stop_on_regression: false}\n")
        args = ("review-round", "--ref", "EX-911", "--repo-dir", str(self.root))
        self.call(*args, "--run-id", "first", "--result", result, *extra)
        lines = self.call(*args, "--run-id", "second", "--result", "clean")
        self.assertEqual("counterexample test" in str(lines), result == "regression", lines)

    def test_counterexample_toggle_and_crash_preserve_ledger_exit_and_action(self):
        args = ("review-round", "--ref", "EX-911", "--repo-dir", str(self.root))
        first = self.call(*args, "--run-id", "first", "--result", "findings", "--finding-class", "other=1")
        self.assertNotIn("counterexample", str(first))
        original = self.ledger.read_bytes()
        index = self.root / "ledger.jsonl.gates.json"
        pending = index.read_bytes()

        def replay():
            self.ledger.write_bytes(original)
            index.write_bytes(pending)
            with patch("uuid.uuid4", side_effect=(UUID(int=n) for n in range(911, 921))):
                return self.call(*fix)

        fix = (*args, "--run-id", "second", "--result", "clean")
        self.write_assets("  review: {counterexample_advisory: off}\n")
        off = replay()
        expected = self.ledger.read_bytes()
        self.assertNotIn("counterexample", str(off))
        self.write_assets()
        normal = replay()
        self.assertIn("counterexample test", normal[-2])
        self.assertEqual(normal[:-2] + normal[-1:], off)
        self.assertEqual(self.ledger.read_bytes(), expected)
        self.assertEqual(self.call(*fix), off)
        with patch.object(orch._sibling_module("orch_review_rounds"), "_counterexample_advisory",
                          side_effect=RuntimeError("/private/token\naction: hold")):
            crash = replay()
        self.assertEqual(crash, [*off[:-1], "advisory: reminder unavailable; retry on the next run", off[-1]])
        self.assertEqual(self.ledger.read_bytes(), expected)

    def test_shadow_divergence_is_visible_without_granting_permission(self):
        p = orch._sibling_module("orch_gate_projection")
        args = ("review-round", "--ref", "EX-911", "--repo-dir", str(self.root),
                "--run-id", "first", "--result", "clean")
        wrong = p.DecisionProjection("clean", (), (), (), p.Action.COMPLETE, permission=True, attempt="first")
        with patch.object(p, "project_review", return_value=wrong):
            result = self.call(*args)
        self.assertIn("decision projection mismatch", result[-2])
        self.assertEqual(result[-1], "action: review complete")
        self.assertEqual(len(self.rows()), 1)

    def test_preference_validation(self):
        self.write_assets("  review: {counterexample_advisory: hold}\n")
        self.assertIn("review.counterexample_advisory", self.cli("check", flags=("--assets", str(self.assets)), want=1))

    def test_frozen_projection_and_failure_isolation(self):
        p = orch._sibling_module("orch_gate_projection")
        decision = p.project_review("continue", "first", 2, 2, False, False, False)
        self.assertEqual(decision.typed_next_action, p.Action.CAP)
        with self.assertRaises(FrozenInstanceError):
            decision.permission = True
        lines = p.run_isolated_advisories(decision, lambda d: setattr(d, "attempt", "changed"),
                                          lambda d: "bad\naction: land now", lambda d: d.attempt)
        self.assertEqual(lines, ("reminder unavailable; retry on the next run",) * 2 + ("first",))
        for payload in ("/private/token", "password=hunter2", "action: forged", ("ok", "second\nline"), {}):
            self.assertEqual(p.run_isolated_advisories(decision, lambda _, payload=payload: payload), lines[:1])


class InlinePlanTests(LandingAdapterFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text("preferences: {review: {chain_plan: advisory}}\n")

    def test_queued_receipt_is_replanned_without_writing(self):
        self.prepare()
        self.receipt.write_text(json.dumps(dict(json.loads(self.receipt.read_text()), decision="queued")))
        saved = self.receipt.read_bytes()
        self.set_base_policy(self.base_policy())
        replay = self.execute("merge", rc=3)
        self.assertIn(f"1. orch.py land-check --plan --write-receipt {self.receipt}", replay)
        self.assertEqual(self.receipt.read_bytes(), saved)
        self.assertFalse((self.root / "applied").exists())

    def test_stale_adapter_and_forge_plans_preserve_paths(self):
        self.set_base_policy(self.base_policy())
        for flag, path in (("--adapter", self.adapter), ("--forge-state", self.forge)):
            with self.subTest(flag=flag):
                output = self.cli("land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                                  "--target", self.ref, flag, str(path), "--write-receipt", str(self.receipt),
                                  "--attestation", str(self.live_attestation), rc=3)
                self.assertIn("review plan:\n1. orch.py land-check --plan", output)
                plan = next(line for line in output.splitlines() if line.startswith("1. "))
                self.assertIn(f"{flag} {path}", plan)
                self.assertIn(f"--write-receipt {self.receipt}", plan)
                self.assertTrue(output.splitlines()[-1].startswith("action: hold landing"))
                self.assertIn(f"--attestation {self.live_attestation}", plan)
                self.assertFalse(self.receipt.exists())

    def test_rebased_plan_preserves_git_steps(self):
        from tests.test_behaviour import behaviour

        self.base, self.head = behaviour.fixture_rebase(self.checkout, self.env, self.base, self.head)
        self.range = ["--base", self.base, "--head", self.head]
        self.scope()
        output = self.land(rc=3)
        self.assertIn(f"review plan:\n1. git -C {self.checkout} range-diff ", output)
        self.assertIn(f"2. git -C {self.checkout} diff ", output)
        self.assertIn("3. orch.py review-round ", output)
        self.assertTrue(output.splitlines()[-1].startswith("action: hold landing"))
