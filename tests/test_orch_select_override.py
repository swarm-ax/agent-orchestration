import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import orch

setUpModule = isolate_module

ORCH = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts/orch.py"


class TestSelectOverride(unittest.TestCase):
    MODEL = "claude-opus-5-5"
    NOW = "2026-11-20T21:00:00Z"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.assets = Path(tmp.name) / "assets.yaml"
        self.ledger = Path(tmp.name) / "ledger.jsonl"
        env = patch.dict(os.environ, {"AGENT_ORCHESTRATION_ASSETS": str(self.assets)})
        env.start()
        self.addCleanup(env.stop)

    def select(self, *flags, target=None, available=True, pool=None, prefs=None):
        pool = pool or {}
        self.assets.write_text(json.dumps({
            "version": 1, "preferences": prefs or {},
            "providers": [{"id": "pool-a", **pool}, {"id": "pool-b", "policy": "spend-first"}],
        }))
        argv = ["select", "--repo", "example/demo", "--ledger", str(self.ledger),
                "--now", self.NOW, "--complexity", "standard", "--risk", "low", *flags]
        if target is not None:
            argv.extend(("--override", target))
        if available:
            argv.extend(("--available", f"pool-a:{self.MODEL},pool-b:{self.MODEL}"))
        result = run_cli(ORCH, *argv, cwd=self.assets.parent, capture_output=True, text=True)
        return result.returncode, result.stdout + result.stderr

    def test_records_exact_rung_reason_and_original_pick(self):
        rung = f"pool-a:{self.MODEL}@high"
        rc, out = self.select("--reason", "  known workload  ", target=rung)
        self.assertEqual(rc, 0, out)
        receipt, = [row for _, row in orch._ledger.backend(str(self.ledger)).iter_entries()
                    if row["event"] == "select-receipt"]
        self.assertEqual(receipt["rung"], rung)
        self.assertIs(receipt["override"], True)
        self.assertEqual(receipt["override_reason"], "known workload")
        self.assertTrue(receipt["pre_override_pick"].startswith("pool-b:"))
        self.assertIn(f"advisory: override recorded ({rung})", out)
        self.assertIn(f"action: dispatch pool-a/{self.MODEL} @ high", out)
        self.assertIn(f"bind its run with orch.py dispatch-check --selection {receipt['run_id']}", out)

    def test_dispatch_check_binds_the_overridden_rung(self):
        rc, out = self.select("--reason", "known workload", "--run-id", "chosen",
                              target=f"pool-a:{self.MODEL}@high")
        self.assertEqual(rc, 0, out)
        observation = {
            "taskId": "task-a", "childThreadId": "worker-a", "runId": "run-a",
            "providerInstanceId": "pool-a", "model": self.MODEL, "executedModel": self.MODEL,
            "options": [{"id": "effort", "value": "high"}, {"id": "fastMode", "value": False}],
        }
        result = run_cli(
            ORCH, "dispatch-check", "--ref", "item-a", "--selection", "chosen", "--harness", "t3",
            "--repo-name", "example/demo", "--ledger", str(self.ledger), "--now", self.NOW, "--observed", "-",
            cwd=self.assets.parent, input=json.dumps(observation), capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("dispatch-check: ok", result.stdout)

    def test_existing_emergency_grant_allows_its_exact_effort(self):
        rung = f"pool-a:{self.MODEL}@max"
        rc, out = self.select("--reason", "approved workload", target=rung,
                              prefs={"approved_emergency": [f"{self.MODEL}@max"]})
        self.assertEqual(rc, 0, out)
        self.assertIn(f"advisory: override recorded ({rung})", out)

    def test_accepts_explicit_route_without_discovery(self):
        rc, out = self.select("--reason", "explicit route", target=f"pool-a:{self.MODEL}@high", available=False)
        self.assertEqual(rc, 0, out)
        self.assertIn(f"action: dispatch pool-a/{self.MODEL} @ high", out)

    def test_review_override_requires_discovery(self):
        for flags in (("--role", "reviewer", "--implementer", self.MODEL),
                      ("--implementer", self.MODEL), ("--final-review",)):
            with self.subTest(flags=flags):
                rc, out = self.select(*flags, "--reason", "known workload", available=False,
                                      target=f"pool-a:{self.MODEL}@high")
                self.assertEqual(rc, 1, out)
                self.assertIn("requires --available", out)
                self.assertNotIn("override recorded", out)

    def test_rejects_invalid_or_unpaired_options(self):
        for target, flags, hint in (
            (None, ("--reason", "because"), "both --override"),
            (f"pool-a:{self.MODEL}@high", (), "non-blank"),
            (f"pool-a:{self.MODEL}@high", ("--reason", " "), "non-blank"),
            ("pool-a:some@model@high", ("--reason", "because"), "valid effort"),
            (f"pool-a:{self.MODEL}@typo", ("--reason", "because"), "valid effort"),
        ):
            with self.subTest(target=target, flags=flags):
                rc, out = self.select(*flags, target=target)
                self.assertEqual(rc, 1, out)
                self.assertIn(hint, out)
        self.assertFalse(self.ledger.exists())

    def test_override_keeps_policy_and_discovery_exclusions(self):
        for provider, effort, pool, prefs, hint in (
            ("pool-a", "high", {"status": "exhausted"}, {}, "provider exhausted"),
            ("pool-a", "high", {}, {"models": {"avoid": [self.MODEL]}}, "avoid policy"),
            ("pool-a", "high", {"pay_per_use": True}, {"pay_per_use": "never"}, "pay_per_use: never"),
            ("pool-a", "max", {}, {}, "emergency effort requires an active approval"),
            ("unknown", "high", {}, {}, "absent from eligible --available routes"),
        ):
            with self.subTest(hint=hint):
                rc, out = self.select("--reason", "because", target=f"{provider}:{self.MODEL}@{effort}", pool=pool, prefs=prefs)
                self.assertEqual(rc, 1, out)
                self.assertIn(hint, out)
                self.assertNotIn("override recorded", out)
        if self.ledger.exists():
            self.assertFalse(any(row["event"] == "select-receipt"
                                 for _, row in orch._ledger.backend(str(self.ledger)).iter_entries()))
