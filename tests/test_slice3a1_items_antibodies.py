"""Unit tests for CRA #1329 Slice 3a-1: ITEMS contract mirror & read-only path antibodies."""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import orch

setUpModule = isolate_module

report_mod = orch._sibling_module("orch_review_report")
bridge_mod = orch._sibling_module("orch_brief_bridge")


class ItemsContractMirrorTests(unittest.TestCase):
    def test_review_report_contract_emits_items_line(self):
        lines = report_mod.review_report_contract(orch)
        expected_findings = (
            "FINDINGS: CLASS=COUNT ... (required for findings; clean permits positive counts only for "
            "follow-up or accepted-risk); when VERDICT is not clean, also include a separate line starting with "
            "ITEMS: <id>:<class>:<real|ci|contrived> ... (e.g. ITEMS: F1:security:real F2:accepted-risk:contrived)"
        )
        self.assertEqual(len(lines), 4)
        self.assertTrue(any(line.startswith("VERDICT: ") for line in lines))
        self.assertIn(expected_findings, lines)
        self.assertTrue(any(line.startswith("Finding classes: ") for line in lines))
        self.assertEqual(lines.index(expected_findings), 2)


class RecentPathAntibodiesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ledger = Path(self.tmp.name) / "ledger.jsonl"

    def _write_rows(self, rows):
        with self.ledger.open("w", encoding="utf-8") as stream:
            for row in rows:
                stream.write(row if isinstance(row, str) else json.dumps(row) + "\n")

    def test_projects_blocking_findings_and_skips_invalid_rows(self):
        self._write_rows([
            "not valid json\n",
            {"event": "select", "repo": "demo", "ts": "2026-12-01T12:00:00Z", "paths": ["src/a.py"], "finding_classes": {"security": 1}},
            {"event": "review-round", "repo": "other-repo", "ts": "2026-12-01T12:00:00Z", "paths": ["src/a.py"], "finding_classes": {"security": 2}},
            {"event": "review-round", "repo": "demo", "ts": "2026-12-01T12:00:00Z", "paths": ["src/a.py"], "finding_classes": {"follow-up": 1, "accepted-risk": 2}},
            {"event": "review-round", "repo": "demo", "ts": "bad-ts", "paths": ["src/a.py"], "finding_classes": {"security": 1}},
            {"event": "review-round", "repo": "demo", "ts": "2026-12-01T12:00:00Z", "paths": ["/abs/path.py", "../escape.py", "C:drive.py"], "finding_classes": {"security": 1}},
            {
                "event": "review-round",
                "repo": "demo",
                "ref": "PR-42",
                "ts": "2026-12-02T00:00:00Z",
                "paths": ["./src//a.py", "../bad.py", "/etc/passwd"],
                "finding_classes": {"security": 2, "follow-up": 5, "hang": 1},
            },
        ])
        got = bridge_mod.recent_path_antibodies(orch, self.ledger, "demo")
        expected_ts = int(datetime(2026, 12, 2, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
        self.assertEqual(got, [
            {
                "path": "src/a.py",
                "invariant": "Avoid security regression (from PR-42)",
                "weight": 2.0,
                "recordedAtMs": expected_ts,
            },
            {
                "path": "src/a.py",
                "invariant": "Avoid hang regression (from PR-42)",
                "weight": 1.0,
                "recordedAtMs": expected_ts,
            },
        ])

    def test_respects_limit(self):
        rows = [
            {
                "event": "review-round",
                "repo": "demo",
                "ref": f"PR-{idx}",
                "ts": f"2026-12-0{idx}T00:00:00Z",
                "paths": [f"src/f{idx}.py"],
                "finding_classes": {"data-loss": 1},
            }
            for idx in range(1, 5)
        ]
        self._write_rows(rows)
        got = bridge_mod.recent_path_antibodies(orch, self.ledger, "demo", limit=2)
        self.assertEqual([item["path"] for item in got], ["src/f3.py", "src/f4.py"])

    def test_degrades_under_env_flags(self):
        self._write_rows([
            {
                "event": "review-round",
                "repo": "demo",
                "ref": "PR-1",
                "ts": "2026-12-01T00:00:00Z",
                "paths": ["src/a.py"],
                "finding_classes": {"regression-vs-base": 1},
            }
        ])
        for key, value in (("AO_NO_DAEMON", "1"), ("AO_ENGINE", "python")):
            with self.subTest(env=f"{key}={value}"), patch.dict(os.environ, {key: value}):
                found = bridge_mod.recent_path_antibodies(orch, self.ledger, "demo")
                self.assertEqual(len(found), 1)
                self.assertEqual(found[0]["path"], "src/a.py")

    def test_missing_ledger_returns_empty(self):
        missing = Path(self.tmp.name) / "does-not-exist.jsonl"
        self.assertEqual(bridge_mod.recent_path_antibodies(orch, missing, "demo"), [])


class CompilePayloadAntibodyWiringTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ledger = Path(self.tmp.name) / "ledger.jsonl"
        self.root = Path(self.tmp.name) / "repo"
        self.root.mkdir()
        self.now = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)

    def _compile(self, paths, *, env=None):
        captured = {}

        def fake_engine(_entry, payload):
            captured.update(payload)
            return {"brief": "ok", "brief_sha": "0" * 64}

        a = argparse.Namespace(
            harness="codex",
            parent=None,
            paths=paths,
            doc_review=False,
            phase=None,
            review_required="yes",
            brief_engine=["node"],
        )
        gate = argparse.Namespace(assets={}, path=str(self.ledger), now=self.now)
        parsed = {"role": "implementer", "brief_text": "GOAL: x\n"}
        with (
            patch.object(bridge_mod, "_engine", side_effect=fake_engine),
            patch.object(orch, "_log_repo", return_value="demo"),
            patch.object(orch, "_repo_aliases", return_value={}),
            patch.object(orch._policy_module, "_selected_repo_policy", return_value=(None, {"invalid_fields": set()})),
            patch.object(orch, "_worker_self_review", return_value="cheap"),
            patch.dict(os.environ, env or {}, clear=False),
        ):
            bridge_mod.compile_payload(orch, a, gate, {}, parsed, str(self.root), "PR-99", "sel", [])
        return captured

    def test_includes_antibodies_and_now_ms_when_present(self):
        self.ledger.write_text(json.dumps({
            "event": "review-round",
            "repo": "demo",
            "ref": "PR-7",
            "ts": "2026-12-09T00:00:00Z",
            "paths": ["src/app.py"],
            "finding_classes": {"false-pass": 1},
        }) + "\n", encoding="utf-8")
        payload = self._compile(["src/app.py"])
        self.assertEqual(payload["nowMs"], int(self.now.timestamp() * 1000))
        self.assertEqual(len(payload["antibodies"]), 1)
        self.assertEqual(payload["antibodies"][0]["path"], "src/app.py")
        self.assertEqual(payload["antibodies"][0]["invariant"], "Avoid false-pass regression (from PR-7)")

    def test_omits_antibodies_and_now_ms_when_empty_or_disabled(self):
        self.ledger.write_text(json.dumps({
            "event": "review-round",
            "repo": "demo",
            "ref": "PR-7",
            "ts": "2026-12-09T00:00:00Z",
            "paths": ["src/app.py"],
            "finding_classes": {"false-pass": 1},
        }) + "\n", encoding="utf-8")
        payload = self._compile([], env={})
        self.assertNotIn("antibodies", payload)
        self.assertNotIn("nowMs", payload)
        for label, env in (("AO_NO_DAEMON=1", {"AO_NO_DAEMON": "1"}), ("AO_ENGINE=python", {"AO_ENGINE": "python"})):
            with self.subTest(label=label):
                payload = self._compile(["src/app.py"], env=env)
                self.assertIn("antibodies", payload)
                self.assertIn("nowMs", payload)

    def test_skips_invalid_utf8_and_overflowing_counts(self):
        good = json.dumps({
            "event": "review-round",
            "repo": "demo",
            "ref": "PR-9",
            "ts": "2026-12-09T00:00:00Z",
            "paths": ["src/app.py"],
            "finding_classes": {"security": 10**400, "hang": 2},
        }).encode("utf-8")
        self.ledger.write_bytes(b"\xff\xfeinvalid\n" + good + b"\n")
        payload = self._compile(["src/app.py"])
        self.assertEqual(len(payload["antibodies"]), 1)
        self.assertEqual(payload["antibodies"][0]["invariant"], "Avoid hang regression (from PR-9)")
        self.assertEqual(payload["antibodies"][0]["weight"], 2.0)


if __name__ == "__main__":
    unittest.main()
