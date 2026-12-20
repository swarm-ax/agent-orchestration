"""Regression tests for PR #1176 r2 review blocking findings (Row 8, B1-B4)."""

import argparse
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests import test_landing_adapter_policy as lap

setUpModule = isolate_module

CATALOG = str(Path(__file__).resolve().parents[1] / "skills/agent-orchestration/catalog.yaml")
REPO = "forge.example/test/checkout"
NOW = "2026-04-01T12:00:00Z"

router = orch._sibling_module("orch_identity_shadow_router")
scope_io = orch._sibling_module("orch_identity_scope_io")
history = orch._sibling_module("orch_selection_history")
receipts_mod = orch._sibling_module("orch_selection_receipts")


def _git(cwd: Path, *args: str) -> str:
    env = {
        **os.environ, "GIT_CONFIG_NOSYSTEM": "1", "GIT_NO_LAZY_FETCH": "1",
        "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.invalid",
        "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.invalid",
    }
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True, env=env).stdout.strip()


def _init_checkout(path: Path) -> tuple[str, str]:
    path.mkdir(parents=True, exist_ok=True)
    _git(path, "init", "-q")
    _git(path, "remote", "add", "origin", f"https://{REPO}.git")
    (path / ".agents").mkdir(exist_ok=True)
    (path / ".agents" / "orchestration.md").write_text("- Repo-name: checkout\n", encoding="utf-8")
    (path / "base.txt").write_text("base\n", encoding="utf-8")
    _git(path, "add", ".agents/orchestration.md", "base.txt")
    _git(path, "commit", "-q", "-m", "base")
    base = _git(path, "rev-parse", "HEAD")
    _git(path, "update-ref", "refs/remotes/origin/main", base)
    _git(path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    (path / "work.txt").write_text("work\n", encoding="utf-8")
    _git(path, "add", "work.txt")
    _git(path, "commit", "-q", "-m", "work")
    return base, _git(path, "rev-parse", "HEAD")


class R2ReviewFixesTests(unittest.TestCase):
    def test_r2_1_row8_authorized_exception_approval_ref_positive_and_wrong_head(self):
        """Row 8: authorized exception uses consumer='approval_ref', base raw_assets, and reader='exception'."""
        case = lap.LandingAdapter("test_owner_exception_uses_only_the_associated_item_and_exact_range")
        case.setUp()
        self.addCleanup(case.doCleanups)
        self.addCleanup(case.tearDown)
        case.set_base_policy(
            '- Repo-name: example\n'
            '- Review-options: {"cross_family_high_risk": true, "allow_authorized_exception": true}\n',
        )
        case.adopt_policy_tip(review=False)
        case.ledger.write_text("", encoding="utf-8")
        case.scope()
        assoc = {case.ref: {"repo": "example", "ref": "PR-7"}}
        approved = dict(repo="example", ref="PR-7", base=case.base, head=case.head,
                        approval="https://example.invalid/approvals/7")
        assets_p = case.write_legacy_policy(assoc, approval=approved)
        base_cmd = [
            "land-check", "--repo", str(case.checkout), "--ref", case.ref, "--target", case.ref,
            "--risk", "high", "--forge-state", str(case.forge), "--write-receipt", str(case.receipt),
            "--assets", str(assets_p), "--ledger", str(case.ledger), "--catalog", str(case.catalog),
        ]
        captured = []
        orig_obs = router.observe_landing_gate

        def grab(*args, **kwargs):
            res = orig_obs(*args, **kwargs)
            captured.append(router.current_report(orch))
            return res

        buf_ok = io.StringIO()
        with patch.object(router, "observe_landing_gate", side_effect=grab), redirect_stdout(buf_ok):
            self.assertEqual(orch.main(base_cmd), 0)
        self.assertIn("authorized exception", buf_ok.getvalue())
        rep_ok = captured[-1]
        self.assertEqual(rep_ok["gate_decisions"][-1]["controlling_count"], 0)
        self.assertTrue(rep_ok["gate_decisions"][-1]["shadow_allow"])
        self.assertIsNone(rep_ok["bundle"].snapshot.request.d1a)
        self.assertIn("exception", rep_ok["readers"])
        self.assertFalse(any(m.reader in ("exception", "unknown") and m.digest is None for m in rep_ok["mismatches"]))

        case.write_legacy_policy(assoc, approval={**approved, "head": case.base})
        buf_bad = io.StringIO()
        with patch.object(router, "observe_landing_gate", side_effect=grab), redirect_stdout(buf_bad):
            self.assertEqual(orch.main(base_cmd), 3)
        rep_bad = captured[-1]
        self.assertIn("exception", rep_bad["readers"])
        self.assertFalse(any(m.reader in ("exception", "unknown") and m.digest is None for m in rep_bad["mismatches"]))

    def test_r2_2_b2_escalation_max_zero_denied_with_real_limit(self):
        """B2: preferences.escalation.max == 0 produces explicit Denied and spend_limit=0 with zero mismatch."""
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        repo_dir = root / "checkout"
        _init_checkout(repo_dir)
        ledger = root / "ledger.jsonl"
        ledger.write_text("", encoding="utf-8")
        assets_path = root / "assets.yaml"
        assets_path.write_text(
            "providers:\n"
            "  - id: google\n    models: [gemini-4-neon]\n    policy: normal\n"
            "  - id: anthropic\n    models: [claude-opus-5-5]\n    policy: normal\n"
            "preferences:\n  escalation:\n    max: 0\n",
            encoding="utf-8",
        )
        reports = []
        orig = router.observe_escalation

        def grab(*args, **kwargs):
            res = orig(*args, **kwargs)
            reports.append(router.current_report(orch))
            return res

        buf = io.StringIO()
        with patch.object(router, "observe_escalation", side_effect=grab), redirect_stdout(buf):
            rc = orch.main([
                "escalate", "--role", "implementer", "--repo", str(repo_dir), "--repo-name", "checkout",
                "--ref", f"https://{REPO}/pull/7", "--cause", "rework", "--current", "google:gemini-4-neon@medium",
                "--complexity", "hard", "--risk", "high", "--available", "google:gemini-4-neon,anthropic:claude-opus-5-5",
                "--assets", str(assets_path), "--ledger", str(ledger), "--catalog", CATALOG, "--now", NOW,
            ])
        self.assertEqual(rc, 3)
        self.assertIn("escalation cap reached (0 of 0)", buf.getvalue())
        rep = reports[-1]
        self.assertEqual(rep["mismatches"], ())
        self.assertEqual(len(rep["gate_decisions"]), 1)
        dec = rep["gate_decisions"][0]
        self.assertEqual(dec["decision_type"], "Denied")
        self.assertEqual(dec["spend_limit"], 0)
        self.assertFalse(dec["shadow_allow"])
        self.assertFalse(dec["active_allow"])

    def test_r2_3_b3_historical_worker_replay_worker_mismatch_and_ambiguity(self):
        """B3: bind shadow replay uses _runs.replays and checks worker identity."""
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        ledger = Path(td.name) / "hist.jsonl"
        ref = "api"
        receipt = {
            "event": "select-receipt", "run_id": "pick-h1", "repo": "checkout", "ref": ref,
            "role": "implementer", "rung": "google:gemini-4-neon@high", "complexity": "hard", "risk": "high",
            "provisional": False, "service_tier": "standard", "rubric": None,
            "candidates": ["google:gemini-4-neon@high"], "score_breakdown": {"google:gemini-4-neon@high": 1}, "ts": NOW,
        }
        prior_hist = {
            **receipt, "event": "select", "worker_run": "turn/1", "worker": "w1",
            "requested": receipt["rung"], "provider": "google", "model": "gemini-4-neon", "effort": "high", "verified": True,
        }
        args = argparse.Namespace(cmd="dispatch-check", ref=ref, ledger=str(ledger), repo_name="checkout")

        def make_check(worker_name):
            return ("ok", None, None, None, {
                "binding": {"run": "turn%2F1", "worker": worker_name, "executed": "gemini-4-neon"},
                "reported": {"provider": "google", "model": "gemini-4-neon", "effort": "high", "service_tier": "standard"},
            })

        ledger.write_text("\n".join(json.dumps(r) for r in (receipt, prior_hist)) + "\n", encoding="utf-8")
        with orch._refs.change_input(orch, args):
            receipts_mod.bind(orch, str(ledger), receipt, ref, orch.get_now(NOW), make_check("w1"))
            rep_ok = router.current_report(orch)
        self.assertTrue(rep_ok["effects"]["receipt_bind"]["replay_ok"])
        self.assertEqual(rep_ok["mismatches"], ())

        with orch._refs.change_input(orch, args):
            with self.assertRaises(ValueError):
                receipts_mod.bind(orch, str(ledger), receipt, ref, orch.get_now(NOW), make_check("w2"))
            rep_worker = router.current_report(orch)
        self.assertFalse(rep_worker["effects"]["receipt_bind"]["replay_ok"])
        self.assertEqual(rep_worker["mismatches"], ())

        ambig = {"event": "dispatch-check", "ref": ref, "run_id": "turn%2f1", "exact_run": True, "ts": NOW}
        ledger.write_text("\n".join(json.dumps(r) for r in (receipt, prior_hist, ambig)) + "\n", encoding="utf-8")
        with orch._refs.change_input(orch, args):
            with self.assertRaises(ValueError):
                receipts_mod.bind(orch, str(ledger), receipt, ref, orch.get_now(NOW), make_check("w1"))
            rep_ambig = router.current_report(orch)
        self.assertFalse(rep_ambig["effects"]["receipt_bind"]["replay_ok"])
        self.assertEqual(rep_ambig["mismatches"], ())

    def test_r2_4_b4_signal_target_hold_reports_external_false(self):
        """B4: land-check signal-target hold maps external_ok=False and GateHold with zero mismatch."""
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        repo_dir = root / "checkout"
        base, head = _init_checkout(repo_dir)
        ledger = root / "ledger.jsonl"
        ledger.write_text("", encoding="utf-8")
        assets_path = root / "assets.yaml"
        assets_path.write_text('preferences:\n  review:\n    signal: "status:review/cross-family/<PR>"\n', encoding="utf-8")
        reports = []
        orig = router.observe_landing_gate

        def grab(*args, **kwargs):
            res = orig(*args, **kwargs)
            reports.append(router.current_report(orch))
            return res

        with patch.object(router, "observe_landing_gate", side_effect=grab), redirect_stdout(io.StringIO()):
            rc = orch.main([
                "land-check", "--repo", str(repo_dir), "--ref", f"{REPO}#41", "--base", base, "--head", head,
                "--risk", "high", "--assets", str(assets_path), "--ledger", str(ledger), "--catalog", CATALOG, "--now", NOW,
            ])
        self.assertEqual(rc, 3)
        rep = reports[-1]
        self.assertEqual(rep["mismatches"], ())
        dec = rep["gate_decisions"][-1]
        self.assertEqual(dec["decision_type"], "GateHold")
        self.assertFalse(dec["external_ok"])
        self.assertTrue(dec["coverage_ok"])
        self.assertFalse(dec["shadow_allow"])

    def test_r2_5_b1_crlf_positions_and_truncated_json_cold_and_warm(self):
        """B1: CRLF preserves strict line positions and truncated JSON triggers shadow_error on cold and warm reads."""
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        base, head = "a" * 40, "b" * 40
        crlf_ledger = root / "crlf.jsonl"
        crlf_ledger.write_bytes(
            (json.dumps({"event": "usage", "ts": NOW}) + "\r\n"
             + json.dumps({"event": "implementation", "repo": "checkout", "ref": "EX-7",
                           "base": base, "head": head, "ts": NOW}) + "\r\n").encode("ascii"),
        )
        strict_rows = scope_io.read_scope_rows(orch, str(crlf_ledger))
        with patch.dict(os.environ, {"AO_LEDGER_CACHE": "1"}):
            for _ in ("cold", "warm"):
                rr = history.ranking_rows(orch, str(crlf_ledger))
                self.assertFalse(rr.shadow_strict_invalid)
                self.assertEqual([(p, row["event"]) for p, row in rr.shadow_rows], [(1, "implementation")])
                self.assertEqual(rr.shadow_rows[0][0], strict_rows[1][0])

        trunc_ledger = root / "trunc.jsonl"
        trunc_ledger.write_text(
            json.dumps({"event": "usage", "ts": NOW}) + "\n"
            + '{"broken\n'
            + json.dumps({"event": "implementation", "repo": "checkout", "ref": "EX-7",
                          "base": base, "head": head, "ts": NOW}) + "\n",
            encoding="utf-8",
        )
        with self.assertRaises(ValueError):
            scope_io.read_scope_rows(orch, str(trunc_ledger))
        args = argparse.Namespace(cmd="select", role="reviewer", repo="checkout", ref="EX-7",
                                  ledger=str(trunc_ledger), catalog=CATALOG)
        with patch.dict(os.environ, {"AO_LEDGER_CACHE": "1"}):
            for mode in ("cold", "warm"):
                with self.subTest(mode=mode), orch._refs.change_input(orch, args):
                    rr = history.ranking_rows(orch, str(trunc_ledger))
                    self.assertTrue(rr.shadow_strict_invalid)
                    bundle = router.ensure_bundle(orch, reader="select", path=str(trunc_ledger), repo="checkout", ref="EX-7")
                    self.assertIsNone(bundle)
                    errs = router.current_report(orch)["errors"]
                    self.assertEqual(len(errs), 1)
                    self.assertEqual(errs[0].failed_component, "shadow_observer")
                    self.assertEqual(errs[0].reason, "shadow_error")

    @patch.dict(os.environ, {"AO_LEDGER_CACHE": "1"})
    def test_literal_unicode_in_selection_and_model_caches(self):
        for event in ("select", "model-open"):
            for sep in ("\n", "\r\n"):
                for char in ("\u2028", "\u2029", "\u0085"):
                    with tempfile.TemporaryDirectory() as root:
                        path = Path(root) / "ledger.jsonl"
                        row = dict(event=event, ref="issue-7", model="model-a", provider="pool-a",
                                   ts="2026-11-19T00:00:00Z", run_id="worker-1", note=f"first{char}second")
                        path.write_bytes((json.dumps(row, ensure_ascii=False) + sep).encode())
                        self.assertEqual(scope_io.read_scope_rows(orch, str(path)), ((0, row),))
                        for mode in ("cold", "warm"):
                            with self.subTest(event=event, sep=sep, char=char, mode=mode):
                                rows = history.ranking_rows(orch, str(path), strict=True, model_views=event == "model-open")
                                self.assertEqual([r["event"] for _, r in rows], [event])
                                if event == "select":
                                    self.assertEqual(rows.shadow_rows, ((0, row),))
                                    self.assertFalse(rows.shadow_strict_invalid)
                                else:
                                    self.assertEqual(rows[0][1]["note"], row["note"])

    def test_binary_line_positions_and_invalid_controls(self):
        for char in ("\x0b", "\x0c", "\x1c", "\x1d", "\x1e", "\u2028", "\u2029", "\u0085"):
            with self.subTest(char=char):
                raw = ('{"event":"select","note":"a' + char + 'b"}\r{"event":"select"}\r\n').encode()
                positions = [0, 0, False]
                rows = list(history._parsed_rows(io.BytesIO(raw), positions=positions))
                invalid = ord(char) < 32
                self.assertEqual(positions, [2, 1, invalid])
                self.assertEqual(len(rows), 1 if invalid else 2)

    @patch.dict(os.environ, {"AO_LEDGER_CACHE": "1"})
    def test_mixed_endings_preserve_scope_positions_before_truncated_tail(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "ledger.jsonl"
            data = '{"event":"select","note":"a\u2028b"}\r\r\n{"event":"select"}\n'.encode()
            path.write_bytes(data)
            expected = scope_io.read_scope_rows(orch, str(path))
            self.assertEqual([pos for pos, _ in expected], [0, 2])
            for tail in (b"", b'{"event":'):
                path.write_bytes(data + tail)
                if tail:
                    with self.assertRaises(ValueError):
                        scope_io.read_scope_rows(orch, str(path))
                for mode in ("cold", "warm"):
                    with self.subTest(tail=tail, mode=mode):
                        rows = history.ranking_rows(orch, str(path), strict=True)
                        self.assertEqual(rows.shadow_rows, expected)
                        self.assertEqual(rows.shadow_strict_invalid, bool(tail))
