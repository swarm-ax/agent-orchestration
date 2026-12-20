"""Capability quarantine replay, discovery comparison, and model views."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import random
import tempfile
from time import thread_time
from timeit import repeat
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module, run_in_process
from tests._orch_test_support import ORCH, orch

setUpModule = isolate_module

CAP = orch._sibling_module("orch_capabilities")
START = datetime(2026, 11, 19, tzinfo=timezone.utc)
KEY = ("t3", "pool-a", "executed_model")
FIXTURES = Path(__file__).parent / "fixtures" / "conformance"


def check(index, bad=False, **overrides):
    return {
        "event": "dispatch-check", "ts": (START + timedelta(seconds=index)).isoformat(),
        "harness": "t3", "provider": "pool-a", "result": "mismatch" if bad else "ok",
        "mismatches": ["model"] if bad else [], "missing": [],
        **({} if bad else {"effective": "pool-a:engine-a@high", "executed_model": "engine-a"}),
        **overrides,
    }


class CapabilityTests(unittest.TestCase):
    def test_stale_executed_model_and_hysteresis(self):
        stale = [check(i, True) for i in range(15)]
        state = CAP.capability_state(stale[:10])
        self.assertTrue(CAP.is_quarantined(state, *KEY))
        self.assertEqual(set(state), {KEY})
        self.assertEqual(state[KEY]["change_point"], stale[0]["ts"])
        verified = [check(i) for i in range(15, 20)]
        self.assertEqual(CAP.capability_state(stale + verified[:4])[KEY]["clean_streak"], 4)
        self.assertEqual(CAP.capability_state(reversed(stale + verified)), {})
        self.assertEqual(CAP.capability_state(stale + verified + [check(20, True)]), {})

    def test_only_attributable_evidence_and_verified_recovery(self):
        failures = [check(i, event="failure", field="executed_model") for i in range(10)]
        unbound = [dict(row, harness=None) for row in failures]
        unrelated = [dict(row, field="quota") for row in failures]
        self.assertEqual(CAP.capability_state(unbound + unrelated), {})
        evidence = failures + [check(i) for i in range(10, 14)]
        evidence += [check(14, result="unverified", missing=["model"], executed_model=None)]
        evidence += [check(i, provider="pool-b") for i in range(15, 20)]
        state = CAP.capability_state(evidence)
        self.assertEqual(state[KEY]["clean_streak"], 0)
        self.assertFalse(CAP.is_quarantined(state, "t3", "pool-b", "executed_model"))

    def test_seeded_noise(self):
        rng = random.Random(541)
        detector_class = CAP._seq.BettingSREDetector

        class RecordingDetector(detector_class):
            alarmed = False

            def update(self, *args, **kwargs):
                value = super().update(*args, **kwargs)
                self.__class__.alarmed |= self.triggered
                return value

        clean_runs = 0
        with patch.object(CAP._seq, "BettingSREDetector", RecordingDetector):
            for _ in range(100):
                RecordingDetector.alarmed = False
                CAP.capability_state(check(i, rng.random() < .05) for i in range(100))
                clean_runs += not RecordingDetector.alarmed
        self.assertGreaterEqual(clean_runs, 95)

    def test_long_run_noise(self):
        def detector():
            return CAP._seq.betting_sr_edetector(
                (), CAP.THETA_CAP, fractions=CAP._FRACTIONS, threshold=CAP.THRESHOLD,
            )

        spotless = detector()
        for _ in range(500):
            spotless.update(0)
        self.assertLess(spotless.stat, 15.0)

        rng = random.Random(541)
        alarms = 0
        for _ in range(300):
            observations = [int(rng.random() < .05) for _ in range(500)]
            replay = detector()
            alarms += any(replay.update(value) >= CAP.THRESHOLD for value in observations)
        self.assertLess(alarms / 300, .50)

    def test_empty_and_advisory_limit(self):
        self.assertEqual(CAP.capability_state(iter(())), {})
        self.assertEqual(CAP.capability_advisories([]), [])
        rows = [check(i, True, mismatches=list(CAP.CAPABILITY_FIELDS)) for i in range(10)]
        self.assertEqual(len(CAP.capability_state(rows)), 4)
        lines = CAP.capability_advisories(iter(rows), limit=99)
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith("advisory: "))
        self.assertEqual(CAP.capability_advisories(rows, limit=0), [])

    def test_discovery_diff(self):
        expected = json.loads((FIXTURES / "codex.json").read_text())
        expected["fields"] = {"tool_use": True, "effort": True}
        expected["discovery"]["result"]["data"].extend([
            {"id": "engine-r"}, {"id": "engine-q"},
        ])
        expected["discovery"]["result"]["data"][0]["serviceTiers"] = [{"id": "default"}]
        live = {
            "models": [{"id": "engine-z"}, {"id": "engine-a", "efforts": ["low", "high", "low"],
                                          "service_tiers": ["priority", "default"]}, {"id": "engine-b"}],
            "fields": {"effort": False},
        }
        self.assertEqual(CAP.diff_discovery(expected, live), {
            "new_models": ["engine-b", "engine-z"], "removed_models": ["engine-q", "engine-r"],
            "changed_efforts": [{"model": "engine-a", "before": ["high"], "after": ["high", "low"]}],
            "changed_tiers": [{"model": "engine-a", "before": ["default"], "after": ["default", "priority"]}],
            "broken_fields": ["effort", "tool_use"],
        })
        t3 = json.loads((FIXTURES / "t3.json").read_text())
        self.assertEqual(CAP.diff_discovery(t3, t3["discovery"]), {
            "new_models": [], "removed_models": [], "changed_efforts": [], "changed_tiers": [], "broken_fields": [],
        })

    def test_warm_replay_latency(self):
        rows = [check(i, i >= 80) for i in range(100)]
        CAP.capability_state(rows)
        fastest = min(repeat(lambda: CAP.capability_state(rows), timer=thread_time, number=20, repeat=3)) / 20
        self.assertLessEqual(fastest, .005)

    def test_model_views(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            ledger = root / "ledger.jsonl"
            assets = root / "assets.yaml"
            assets.write_text("preferences: {}\n", encoding="utf-8")

            def report(command, *args):
                result = run_in_process(
                    orch, ORCH, command, "--models", *args, "--now", "2026-11-20T21:00:00Z",
                    "--ledger", str(ledger), "--assets", str(assets), cwd=root,
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                return result.stdout

            def write(rows):
                ledger.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

            empty = report("board", "--json")
            write([check(i) for i in range(5)])
            self.assertEqual(report("board", "--json"), empty)
            self.assertEqual(report("board"), "")
            write([check(i, True) if i % 2 else check(i, event="failure", field="executed_model")
                   for i in range(15)])
            for command in ("board", "history"):
                state, = json.loads(report(command, "--json"))["capabilities"]
                self.assertEqual(state["field"], "executed_model")
                lines = [line for line in report(command).splitlines() if line.startswith("advisory: ")]
                self.assertEqual(lines, [f"advisory: {state['advisory']}"])

            recovery = [check(i, True) for i in range(15)] + [check(i) for i in range(15, 20)]
            tied_failure = check(19, event="failure", field="executed_model")
            for command in ("board", "history"):
                write(recovery)
                self.assertNotIn("capabilities", json.loads(report(command, "--json")))
                write([*recovery, tied_failure])
                state, = json.loads(report(command, "--json"))["capabilities"]
                self.assertEqual(state["clean_streak"], 1)
