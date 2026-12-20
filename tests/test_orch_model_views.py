"""Model-view CLI, rotating ledger checkpoints, and lazy board event rendering."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module, run_in_process
from tests._orch_test_support import ORCH, orch

setUpModule = isolate_module

NOW = "2026-11-20T21:00:00Z"
EPOCH = datetime(2026, 11, 19, tzinfo=timezone.utc)
MODEL = "model-a"


class ModelViews(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.ledger = self.root / "ledger.jsonl"
        self.assets = self.root / "assets.yaml"
        self.assets.write_text("preferences: {}\n", encoding="utf-8")
        self.flags = ("--now", NOW, "--ledger", str(self.ledger), "--assets", str(self.assets))
        self.views = orch._sibling_module("orch_model_views")

    def cli(self, *arguments):
        result = run_in_process(orch, ORCH, *arguments, *self.flags, cwd=self.root)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout

    def model_json(self, command="history", *flags):
        return json.loads(self.cli(command, "--models", "--json", *flags))

    def append(self, *rows):
        with self.ledger.open("a", encoding="utf-8") as stream:
            stream.writelines(json.dumps(row) + "\n" for row in rows)

    def outcomes(self, offset, count):
        for index in range(offset, offset + count):
            ts = (EPOCH + timedelta(seconds=index * 3)).isoformat()
            ref = f"item-{index}"
            common = {"ts": ts, "repo": "example", "ref": ref}
            yield dict(common, event="select", provider="pool-a", model=MODEL, effort="high",
                       complexity="standard", risk="low", run_id=f"worker-{index}")
            yield dict(common, event="review-round", implementer=MODEL, result="clean", run_id=f"review-{index}",
                       ts=(EPOCH + timedelta(seconds=index * 3 + 1)).isoformat())
            yield dict(common, event="complete", outcome="ok", run_id=f"worker-{index}",
                       ts=(EPOCH + timedelta(seconds=index * 3 + 2)).isoformat())

    def test_empty_schema_and_all(self):
        self.assertEqual(self.cli("history", "--models"), "")
        self.assertEqual(self.cli("board", "--models"), "")
        expected = {"schema": 1, "as_of": "2026-11-20T21:00:00+00:00", "global_e_value": 1.0,
                    "strata": [], "empty_strata": [], "events": []}
        self.assertEqual(self.model_json(), expected)
        self.assertEqual(self.model_json("board"), expected)
        self.assertTrue(self.model_json("history", "--all")["empty_strata"])
        self.assertIn("empty strata", self.cli("board", "--models", "--all"))

    def test_cli_reports_quality_timing_cost_and_now(self):
        self.append(*self.outcomes(0, 1))
        usage = orch._usage_module()
        self.append({"event": "usage", "role": "implementer", "run_key": usage._run_key("manual", "worker-0"),
                     "observed_at": EPOCH.isoformat(), "model": MODEL,
                     "usage": {key: {"value": value} for key, value in (
                         ("input_tokens", 4), ("output_tokens", 2), ("usd", 0.12), ("duration_ms", 1500))}},
                    {"event": "model-rollback", "model": MODEL, "ts": "2026-11-21T00:00:00Z"})
        model = self.model_json()
        self.assertEqual(model, self.model_json("board"))
        self.assertEqual(model, self.model_json("history", "--complexity", "standard", "--risk", "low"))
        self.assertEqual(model["events"], [])
        row, = model["strata"]
        self.assertEqual((row["raw_mean"], row["n"], row["clean"], row["recorded"]), (1.0, 1, 1, 1))
        self.assertEqual((row["wall_seconds_median"], row["active_seconds_median"], row["active_known"]), (2, 1.5, 1))
        self.assertEqual((row["tokens_median"], row["usd_median"]), (6, 0.12))
        self.assertIn("residual CS=", self.cli("history", "--models", "--full"))
        self.assertIn("models: top", self.cli("board", "--models"))
        self.assertEqual(self.model_json("history", "--since", NOW)["strata"], [])

    def test_legacy_run_id_keeps_outcome_without_usage(self):
        self.append(*(dict(row, run_id="legacy run 1") if row["event"] != "review-round" else row
                      for row in self.outcomes(0, 1)))
        row, = self.model_json()["strata"]
        self.assertEqual((row["recorded"], row["n"], row["active_known"]), (1, 1, 0))
        self.assertIsNone(row["tokens_median"])

    def test_snapshot_hides_previous_attempt_telemetry(self):
        self.append(*self.outcomes(0, 1))
        self.assertEqual(self.model_json()["strata"][0]["recorded"], 1)
        self.append({"event": "model-snapshot", "model": MODEL, "ts": (EPOCH + timedelta(seconds=3)).isoformat()})
        self.assertEqual(self.model_json()["strata"], [])
        self.append(*self.outcomes(2, 1))
        row, = self.model_json()["strata"]
        self.assertEqual((row["recorded"], row["n"], row["wall_seconds_median"]), (1, 1, 2))

    def test_checkpoint_matches_replay_append_rotation_and_revert(self):
        cursor = 0
        for count in (1, 10, 1000):
            self.append(*self.outcomes(cursor, count))
            cursor += count
            self.assert_checkpoint_matches()
        self.ledger.rename(self.ledger.with_suffix(".jsonl.archive-0000000000000001"))
        self.append(*self.outcomes(cursor, 1))
        self.assert_checkpoint_matches()
        initial = self.model_json()["strata"][0]["raw_mean"]
        self.append({"event": "revert", "repo": "example", "ref": "item-0", "ts": NOW})
        self.assert_checkpoint_matches()
        self.assertLess(self.model_json()["strata"][0]["raw_mean"], initial)

    def assert_checkpoint_matches(self):
        expected = self.model_json()
        cache = Path(str(self.ledger) + ".model-views-cache.json")
        checkpoint = json.loads(cache.read_text(encoding="utf-8"))["checkpoint"]
        cache.unlink()
        self.assertEqual(self.model_json(), expected)
        self.assertEqual(json.loads(cache.read_text(encoding="utf-8"))["checkpoint"], checkpoint)

    def test_fold_updates_only_appended_observations(self):
        options = orch._sibling_module("orch_calibration").calibration_settings(orch, {})
        key = MODEL, "high", "standard", "low", "pool-a"
        prior = [(EPOCH.timestamp() + index, key, None, index % 3) for index in range(10)]
        extra = [(EPOCH.timestamp() + 10, key, None, 0)]
        checkpoint = self.views._fold(prior, options, None)
        full = self.views._fold(prior + extra, options, None)
        updated = []
        original = self.views.Cell.update

        def record(cell, state, stamp, baseline, candidate):
            updated.append(stamp)
            original(cell, state, stamp, baseline, candidate)

        with patch.object(self.views.Cell, "update", record):
            resumed = self.views._fold(prior + extra, options, checkpoint)
        self.assertEqual(len(updated), 1)
        self.assertEqual(resumed, full)

    def test_open_rollback_and_reopen_from_new_evidence(self):
        cell = self.views.Cell()
        for i in range(15):
            cell.update(0, f"win-{i}", .5, .8)
        self.assertTrue(cell.ready)
        for i in range(100):
            cell.update(2, f"loss-{i}", .5, .8)
            if cell.loss.rollback_cycles:
                break
        self.assertFalse(cell.ready)
        self.assertEqual(cell.loss.rollback_cycles, 1)
        self.assertEqual(cell.loss.e_value, 1.0)
        self.assertEqual(cell.loss.n_since_rollback, 0)
        cell = self.views.Cell.unpack(cell.pack())
        for i in range(14):
            cell.update(0, f"win-again-{i}", .5, .8)
            self.assertFalse(cell.ready)
        cell.update(0, "reopened", .5, .8)
        self.assertTrue(cell.ready)
        self.assertEqual(cell.loss.rollback_cycles, 1)

    def test_plain_board_event_window_and_lazy_import(self):
        baseline = self.cli("board")
        def board():
            loaded = []
            original = orch._sibling_module

            def trace(name):
                if name == "orch_model_views":
                    loaded.append(name)
                return original(name)

            with patch.object(orch, "_sibling_module", trace):
                output = self.cli("board")
            return output + f"{len(loaded)}\n"

        self.assertEqual(board(), baseline + "0\n")
        self.append({"event": "model-open", "model": MODEL, "ts": "2026-11-19T20:59:59Z"},
                    {"event": "model-open", "model": MODEL, "ts": "2026-11-20T20:10:00Z"},
                    {"event": "model-drift", "model": MODEL, "ts": "2026-11-20T20:20:00Z"},
                    {"event": "model-rollback", "model": MODEL, "ts": "2026-11-20T20:30:00Z"})
        lines = board().splitlines()
        self.assertEqual(lines.pop(), "1")
        added = [line for line in lines if line.startswith("models:")]
        self.assertEqual(len(added), 2)
        self.assertIn("rollback", added[0])
        self.assertTrue(all("history --models" in line for line in added))
        self.assertEqual([line for line in lines if line not in added], baseline.splitlines())
