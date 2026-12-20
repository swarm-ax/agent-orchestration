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


class LiveCapabilityTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.ledger = self.root / "ledger.jsonl"
        self.assets = self.root / "assets.yaml"
        self.assets.write_text("preferences: {}\n", encoding="utf-8")
        (self.root / "AGENTS.md").write_text(
            "## Orchestration\n- Repo-name: demo-app\n", encoding="utf-8",
        )

    def cli(self, command, *args, want=0):
        ledger_args = ("--ledger", str(self.ledger)) if command != "check" else ()
        result = run_in_process(
            orch, ORCH, "--harness", "t3", command, *args, *ledger_args,
            "--now", START.isoformat(), cwd=self.root,
            env={"AGENT_ORCHESTRATION_ASSETS": str(self.assets)},
        )
        self.assertEqual(result.returncode, want, result.stdout + result.stderr)
        return result.stdout

    def rows(self, event):
        return [row for row in map(json.loads, self.ledger.read_text().splitlines()) if row["event"] == event]

    def assert_attributed(self, row):
        self.assertEqual((row["harness"], row["provider"], row["provider_instance"]), ("t3", "pool-a", "pool-a"))

    def assert_model_views(self, *fields):
        for command in ("board", "history"):
            data = json.loads(self.cli(command, "--models", "--json"))
            self.assertEqual([row["field"] for row in data.get("capabilities", [])], list(fields))

    def test_dispatch_evidence_and_recovery(self):
        def dispatch(*observed, want=0):
            self.cli("dispatch-check", "--ref", "item", "--repo-name", "demo-app",
                     "--expected", "pool-a:engine-a@high", *observed, want=want)
            row = self.rows("dispatch-check")[-1]
            self.assert_attributed(row)
            return row

        row = dispatch("--model", "engine-a", "--effort", "high", "--service-tier", "default")
        self.assertEqual(row["result"], "unverified")
        self.assertNotIn("effective", row)
        for _ in range(10):
            row = dispatch("--provider", "pool-a", "--model", "engine-a", "--effort", "low",
                           "--service-tier", "default", want=3)
            self.assertEqual(row["result"], "mismatch")
            self.assertNotIn("effective", row)
        key = ("t3", "pool-a", "effort")
        self.assertEqual(set(CAP.capability_state(self.rows("dispatch-check"))), {key})
        self.assert_model_views("effort")

        for streak in range(1, 6):
            row = dispatch("--provider", "pool-a", "--model", "engine-a", "--effort", "high",
                           "--service-tier", "default", "--worker-run", f"turn-{streak}")
            self.assertEqual(row["result"], "ok")
            self.assertEqual(row["effective"], "pool-a:engine-a@high")
            state = CAP.capability_state(self.rows("dispatch-check"))
            if streak < 5:
                self.assertEqual(state[key]["clean_streak"], streak)
        self.assertEqual(state, {})
        self.assert_model_views()

    def test_failure_evidence_excludes_unrelated_friction(self):
        def failure(index, message):
            self.cli("failure", message, "--ref", f"item-{index}", "--role", "implementer",
                     "--provider", "pool-a", "--model", "engine-a")
            self.assert_attributed(self.rows("friction")[-1])

        messages = ("quota exceeded: unsupported_service_tier",
                    "ECONNRESET: This model does not support tool use",
                    "tool_use_error: invalid argument",
                    "HTTP 401: This model does not support tool use",
                    "user requested documentation and style changes")
        for index in range(10):
            for offset, message in enumerate(messages):
                failure(index * len(messages) + offset, message)
        self.assertEqual(CAP.capability_state(self.rows("friction")), {})
        self.assert_model_views()
        for index in range(10):
            failure(index, "tool_use_error: This model does not support tool use")
        self.assertEqual(set(CAP.capability_state(self.rows("friction"))), {("t3", "pool-a", "tool_use")})
        self.assert_model_views("tool_use")

    def test_failure_attributes_wrapped_capability_errors(self):
        cases = (
            ("harness error: unsupported_reasoning_effort", "tool", "effort"),
            ("HTTP 400: This model does not support tool calling", "unknown", "tool_use"),
            ('HTTP 400: {"error": {"code": "unsupported_service_tier"}}', "unknown", "service_tier"),
            ("This model does not support reasoning effort 'xhigh'", "unknown", "effort"),
        )
        for index, (message, failure_class, field) in enumerate(cases):
            with self.subTest(message=message):
                self.cli("failure", message, "--ref", f"item-{index}", "--role", "implementer",
                         "--provider", " pool-a ", "--model", "engine-a")
                row = self.rows("friction")[-1]
                self.assertEqual(row.get("capability_field"), field)
                self.assertEqual(row["failure_class"], failure_class)
                self.assert_attributed(row)
    def test_discovery_files(self):
        for name, expected in (("t3", "pool-a:engine-a"), ("codex", "pool-a:engine-a")):
            snapshot = FIXTURES / f"{name}.json"
            with self.subTest(name=name):
                self.assertEqual(self.cli("check", "--available", f"@{snapshot}"),
                                 self.cli("check", "--available", expected + (",pool-b:engine-a" if name == "t3" else "")))
        snapshot = self.root / "list.json"
        snapshot.write_text('[{"id": "engine-a"}]', encoding="utf-8")
        self.assertEqual(self.cli("check", "--available", f"@{snapshot}"),
                         self.cli("check", "--available", "codex:engine-a"))

    def test_check_reads_plain_text_pairs(self):
        pairs = self.root / "pairs.txt"
        pairs.write_text("# saved offers\npool-a:engine-a, pool-b:engine-b # comment\n", encoding="utf-8")
        self.assertEqual(self.cli("check", "--available", f"@{pairs}"),
                         self.cli("check", "--available", "pool-a:engine-a,pool-b:engine-b"))

    def test_invalid_discovery_shapes_and_previous_file_errors(self):
        snapshot = self.root / "discovery.json"
        live = FIXTURES / "codex.json"
        cases = (
            ({}, "expected a discovery payload"),
            ({"discovery": {"models": "wrong"}}, "expected a discovery payload"),
            ({"providers": []}, "no provider that can run a child task"),
            ({"providers": [{"id": "pool-a", "canRunChildTask": False, "models": ["engine-a"]}]},
             "no provider that can run a child task"),
        )
        for payload, message in cases:
            with self.subTest(payload=payload):
                snapshot.write_text(json.dumps(payload), encoding="utf-8")
                self.assertIn(message, self.cli("check", "--available", f"@{snapshot}", want=1))
                output = self.cli("check", "--available", f"@{live}", "--previous-discovery", str(snapshot), want=1)
                self.assertIn(message, output)
                self.assertIn("action: fix --previous-discovery", output)
        for source in (self.root / "missing.json", snapshot):
            snapshot.write_text("{", encoding="utf-8")
            output = self.cli("check", "--available", f"@{live}", "--previous-discovery", str(source), want=1)
            self.assertIn(f"error: --previous-discovery file {source}", output)
            self.assertIn("action: fix --previous-discovery", output)

    def test_invalid_discovery_files(self):
        snapshot = self.root / "invalid.json"
        for raw in ("{", "false", "null", '"text"', "[1]"):
            snapshot.write_text(raw, encoding="utf-8")
            self.assertIn("fix --available", self.cli("check", "--available", f"@{snapshot}", want=1))
        for path in ("@", f"@{self.root / 'missing.json'}"):
            self.assertIn("fix --available", self.cli("check", "--available", path, want=1))

    def test_discovery_drift(self):
        previous = FIXTURES / "codex.json"
        live = self.root / "live.json"
        data = json.loads(previous.read_text())
        data["discovery"]["result"]["data"][0]["supportedReasoningEfforts"] = [{"reasoningEffort": "low"}]
        live.write_text(json.dumps(data), encoding="utf-8")
        output = self.cli("check", "--available", f"@{live}", "--previous-discovery", str(previous))
        self.assertIn("changed efforts: engine-a", output)
        self.assertIn("high -> low", output)
        self.assertEqual(self.cli("check", "--available", f"@{live}", "--previous-discovery", str(live)),
                         self.cli("check", "--available", f"@{live}"))

    def test_probe_quarantine(self):
        plain = self.cli("probe")
        self.assertEqual(self.cli("probe", "--capabilities"), plain)
        rows = [check(i - 12, True) for i in range(10)] + [check(-1)]
        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        self.assertEqual(self.cli("probe"), plain)
        output = self.cli("probe", "--capabilities")
        self.assertIn("advisory: t3/pool-a executed_model quarantined", output)
        self.assertIn("1/5 consecutive verified checks", output)

    def test_select_quarantine(self):
        args = ("--available", "pool-a:claude-opus-5-5", "--complexity", "standard", "--risk", "low")
        plain = self.cli("select", *args)
        for harness, provider in (("codex", "pool-a"), ("t3", "pool-b"), ("t3", "pool-a")):
            rows = [check(i - 10, True, harness=harness, provider=provider,
                          event="friction", failure_class="tool", capability_field="executed_model",
                          component=orch._ledger.SKILL_COMPONENT) for i in range(10)]
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
            history = orch._sibling_module("orch_selection_history")
            with patch.object(history, "ranking_rows", wraps=history.ranking_rows) as reads:
                output = self.cli("select", *args)
            self.assertTrue(reads.called)
            self.assertFalse(any(call.kwargs.get("backlog") for call in reads.call_args_list))
            self.assertFalse(Path(f"{self.ledger}.backlog-cache.json").exists())
            advisory = [line for line in output.splitlines() if line.startswith("advisory: t3/pool-a")]
            self.assertEqual(len(advisory), int((harness, provider) == ("t3", "pool-a")))
            self.assertEqual(output.replace(advisory[0] + "\n", "") if advisory else output, plain)

    def test_help_line_limits(self):
        for command in ("check", "probe"):
            self.assertLessEqual(len(self.cli(command, "--help").splitlines()), 25)
