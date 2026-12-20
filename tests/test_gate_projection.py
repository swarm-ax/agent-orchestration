"""Decision invariants across disabled, enabled and failing advisory producers."""

import json
from dataclasses import FrozenInstanceError
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

from tests._isolation import isolate_module, run_in_process
from tests._orch_test_support import ORCH, _OrchCliFixture, orch, run_orch_in_process
from tools import gate_diff

setUpModule = isolate_module


class ProjectionStories(_OrchCliFixture):
    def call(self, *args):
        result = run_in_process(orch, ORCH, *args, "--assets", str(self.assets), "--ledger", str(self.ledger),
                                "--now", "2026-11-20T21:00:00Z", cwd=self.root)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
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
        self.assertEqual(decisions, [decisions[0]] * 3)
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
