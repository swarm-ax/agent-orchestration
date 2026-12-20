"""Live select receipts carry passive task and quota features."""

import json
from pathlib import Path
import tempfile
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import _run, orch

setUpModule = isolate_module

MODEL = "gpt-6-2-sol"
NOW = "2026-11-20T21:00:00+00:00"


class LiveTelemetryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.assets = self.root / "assets.yaml"
        self.ledger = self.root / "ledger.jsonl"
        self.assets.write_text("providers: []\n", encoding="utf-8")

    def select(self, offers, *flags, history=()):
        self.ledger.unlink(missing_ok=True)
        for row in history:
            orch._append_ledger(str(self.ledger), row)
        available = ",".join(f"{pool}:{MODEL}" for pool in offers)
        args = orch.build_parser().parse_args([
            "select", "--available", available, "--repo", "private-repo", "--run-id", "attempt",
            "--assets", str(self.assets), "--ledger", str(self.ledger), "--complexity", "standard",
            "--risk", "high", "--now", NOW, "--full", *flags,
        ])
        result = _run(orch.select, args)
        self.assertEqual(result[0], 0, result[1])
        receipt, = (row for _, row in orch._ledger.backend(str(self.ledger)).iter_entries(strict=True)
                    if row["event"] == "select-receipt")
        return result, receipt

    def test_path_features_are_private_and_receipt_only(self):
        baseline, old_row = self.select(["pool-a"])
        paths = ["private/src/file.ts", "private/src/script.py", "private/tests/test_file.py", "private/README.md"]
        result, row = self.select(["pool-a"], "--paths", *paths)
        self.assertEqual(result, baseline)
        self.assertEqual(row.pop("task_shape"), {
            "files_log2": 2.0, "test_ratio": 0.25, "lang_ts": True, "lang_py": True, "touches_high_risk": True,
        })
        old_row.pop("task_shape")
        for receipt in (row, old_row):
            receipt.pop("idempotency_key")
            self.assertNotIn("private/", json.dumps(receipt))
        self.assertEqual(row, old_row)

    def test_missing_paths_leaves_only_measured_features(self):
        _, row = self.select(["pool-a"], "--risk", "low")
        self.assertEqual(row["task_shape"], {"touches_high_risk": False})
        self.assertEqual(row["quota_reason_mask"], dict(exhausted=0, capacity=0, capped=0, over_pace=0))

    def test_quota_counts_distinct_pools_across_retry(self):
        self.assets.write_text(json.dumps({
            "preferences": {"select": {"pace_aware": True}},
            "providers": [
                {"id": "spent", "status": "exhausted"},
                {"id": "busy", "policy": "spend-first", "max_concurrent": 1},
                {"id": "hot", "window": "7d", "used_percent": 91, "observed_at": NOW,
                 "resets_at": "2026-11-22T21:00:00+00:00"},
                {"id": "cool", "window": "7d", "used_percent": 40, "observed_at": NOW,
                 "resets_at": "2026-11-22T21:00:00+00:00"},
                {"id": "backoff"},
            ],
        }), encoding="utf-8")
        result, row = self.select(["spent", "spent", "busy", "hot", "hot", "cool", "backoff"], history=[
            {"ts": NOW, "event": "select", "repo": "private-repo", "ref": "occupied",
             "role": "implementer", "provider": "busy"},
            {"ts": NOW, "event": "capacity", "provider": "backoff", "model": MODEL,
             "until": "2026-11-20T21:05:00+00:00"},
        ])
        self.assertIn("action: dispatch cool/", result[1])
        self.assertTrue(row["rung"].startswith("cool:"))
        self.assertEqual(row["quota_reason_mask"], dict(exhausted=1, capacity=1, capped=1, over_pace=1))
