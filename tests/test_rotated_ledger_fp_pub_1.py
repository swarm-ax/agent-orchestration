"""Regression and parity tests for FP-PUB-1 (#3561): rotated ledger without active file."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests._git_repo_fixture import CATALOG, REPO, _init_repo, _write_jsonl
from tests._isolation import PROCESS_HANG_TIMEOUT, isolate_module, run_cli
from tests._orch_test_support import ORCH, orch

setUpModule = isolate_module

scope_io = orch._sibling_module("orch_identity_scope_io")
router = orch._sibling_module("orch_identity_shadow_router")
NOW = "2026-04-01T12:00:00Z"


class RotatedLedgerWithoutActiveFileTests(unittest.TestCase):
    """Regression and parity coverage for FP-PUB-1 (#3561): rotated ledger without active file."""

    def _make_workspace(self, tmp: str):
        root = Path(tmp)
        home = root / "home"
        home.mkdir(parents=True, exist_ok=True)
        repo_dir = root / "repo"
        base, head = _init_repo(repo_dir, REPO)
        assets_path = root / "assets.yaml"
        assets_path.write_text("preferences:\n  review:\n    max_rounds: 3\n", encoding="utf-8")
        ledger = root / "ledger.jsonl"
        env = {
            **os.environ,
            "HOME": str(home),
            "CODEX_HOME": str(home / ".codex"),
            "CLAUDE_CONFIG_DIR": str(home / ".claude"),
            "AO_ENGINE": "python",
        }
        return root, repo_dir, base, head, assets_path, ledger, env

    def _seed_rotated_rows(self, ledger: Path, base: str, head: str, *, mode: str):
        ref = f"https://{REPO}/pull/41"
        host, _, repo_path = REPO.partition("/")
        fact = {
            "kind": "pr",
            "host": host,
            "repo_path": repo_path,
            "item_id": "41",
            "verified": True,
        }
        rows = [
            {
                "event": "implementation",
                "ts": NOW,
                "repo": "checkout",
                "ref": ref,
                "ref_identity": fact,
                "base": base,
                "head": head,
                "author": "pool-a:gpt-6-2-sol@high",
                "author_role": "implementer",
                "author_family": "openai",
            },
            *[
                {
                    "event": "review-round",
                    "ts": NOW,
                    "repo": "checkout",
                    "ref": ref,
                    "ref_identity": fact,
                    "base": base,
                    "head": head,
                    "run_id": f"rev-{i}",
                    "result": "findings",
                    "finding_classes": {"correctness": 1},
                }
                for i in range(3)
            ],
        ]
        if mode == "archive":
            _write_jsonl(Path(f"{ledger}.archive-0000000000000001"), rows)
        elif mode == "rollup":
            _write_jsonl(Path(f"{ledger}.rollup-0000000000000001"), rows)
            Path(f"{ledger}.rollup").write_text(
                '{"version":1,"through":"0000000000000001","sources":{}}',
                encoding="ascii",
            )
        else:
            raise ValueError(mode)
        self.assertFalse(ledger.exists())
        return ref

    def _run_py_cli(self, env: dict[str, str], *args: str):
        proc = run_cli(ORCH, *args, env=env, capture_output=True, text=True)
        return proc.returncode, proc.stdout, proc.stderr

    def _assert_fp_pub_1_blocked(self, mode: str):
        with tempfile.TemporaryDirectory() as tmp:
            _, repo_dir, base, head, assets_path, ledger, env = self._make_workspace(tmp)
            ref = self._seed_rotated_rows(ledger, base, head, mode=mode)

            rc_scope, out_scope, _ = self._run_py_cli(
                env,
                "scope",
                "--repo", str(repo_dir),
                "--base", base,
                "--head", head,
                "--ref", ref,
                "--author", "pool-b:claude-sonnet-5-6@high",
                "--author-role", "implementer",
                "--assets", str(assets_path),
                "--ledger", str(ledger),
                "--catalog", CATALOG,
            )
            self.assertEqual(rc_scope, 1, out_scope)
            self.assertIn("reconcile its scope receipt", out_scope)
            self.assertFalse(ledger.exists(), "conflicting scope must not write or create active ledger")

            rc_cap, out_cap, _ = self._run_py_cli(
                env,
                "review-round",
                "--cap",
                "--repo-dir", str(repo_dir),
                "--ref", ref,
                "--base", base,
                "--head", head,
                "--assets", str(assets_path),
                "--ledger", str(ledger),
                "--catalog", CATALOG,
                "--now", NOW,
            )
            self.assertEqual(rc_cap, 0, out_cap)
            self.assertIn(": final-review", out_cap)
            self.assertIn("--final-review", out_cap)

            rc_rr, out_rr, _ = self._run_py_cli(
                env,
                "review-round",
                "--repo-dir", str(repo_dir),
                "--ref", ref,
                "--base", base,
                "--head", head,
                "--run-id", "rev-4",
                "--result", "clean",
                "--evidence", "checks:green",
                "--reviewer", "pool-b:claude-sonnet-5-6@high",
                "--implementer", "gpt-6-2-sol",
                "--assets", str(assets_path),
                "--ledger", str(ledger),
                "--catalog", CATALOG,
                "--now", NOW,
            )
            self.assertNotEqual(rc_rr, 0, out_rr)
            self.assertEqual(rc_rr, 1, out_rr)
            self.assertIn("review-round --cap", out_rr)

    def test_fp_pub_1_archive_without_active_file(self):
        self._assert_fp_pub_1_blocked("archive")

    def test_fp_pub_1_rollup_without_active_file(self):
        self._assert_fp_pub_1_blocked("rollup")

    def test_unindexed_rollup_delegates_to_read_scope_rows_without_inventing_semantics(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, repo_dir, base, head, assets_path, ledger, _ = self._make_workspace(tmp)
            ref = f"https://{REPO}/pull/41"
            _write_jsonl(Path(f"{ledger}.rollup-0000000000000001"), [
                {"event": "review-round", "ts": NOW, "repo": "checkout", "ref": ref, "run_id": "rev-1", "result": "findings"},
            ])
            args = argparse.Namespace(
                cmd="scope", ref=ref, repo=str(repo_dir), repo_dir=str(repo_dir),
                assets=str(assets_path), ledger=str(ledger), catalog=CATALOG, base=base, head=head, target=None,
            )
            with patch.object(scope_io, "project_ledger_scope", wraps=scope_io.project_ledger_scope) as spy, \
                    orch._refs.change_input(orch, args):
                bundle = router.ensure_bundle(orch, reader="scope", path=str(ledger), repo="checkout", ref=ref)
            self.assertIsNotNone(bundle)
            self.assertIsNone(spy.call_args.kwargs["raw_rows"])
            self.assertEqual(scope_io.read_scope_rows(orch, str(ledger)), ())

    def test_absent_ledger_control_keeps_empty_raw_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, repo_dir, base, head, assets_path, ledger, _ = self._make_workspace(tmp)
            ref = f"https://{REPO}/pull/41"
            args = argparse.Namespace(
                cmd="scope", ref=ref, repo=str(repo_dir), repo_dir=str(repo_dir),
                assets=str(assets_path), ledger=str(ledger), catalog=CATALOG, base=base, head=head, target=None,
            )
            with patch.object(scope_io, "project_ledger_scope", wraps=scope_io.project_ledger_scope) as spy, \
                    orch._refs.change_input(orch, args):
                bundle = router.ensure_bundle(orch, reader="scope", path=str(ledger), repo="checkout", ref=ref)
            self.assertIsNotNone(bundle)
            self.assertEqual(spy.call_args.kwargs["raw_rows"], ())

    def test_dangling_symlink_and_corrupt_rollup_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, repo_dir, base, head, assets_path, ledger, _ = self._make_workspace(tmp)
            ref = self._seed_rotated_rows(ledger, base, head, mode="archive")
            link = root / "link.jsonl"
            link.symlink_to(ledger)
            self.assertFalse(link.exists())
            args = argparse.Namespace(
                cmd="scope", ref=ref, repo=str(repo_dir), repo_dir=str(repo_dir),
                assets=str(assets_path), ledger=str(link), catalog=CATALOG, base=base, head=head, target=None,
            )
            with orch._refs.change_input(orch, args):
                bundle = router.ensure_bundle(orch, reader="scope", path=str(link), repo="checkout", ref=ref)
            self.assertIsNotNone(bundle)
            self.assertGreater(len(bundle.snapshot.by_digest), 0)

            Path(f"{ledger}.rollup").write_text("{corrupt", encoding="ascii")
            with orch._refs.change_input(orch, args):
                bad = router.ensure_bundle(orch, reader="scope", path=str(ledger), repo="checkout", ref=ref)
                errs = router.current_report(orch)["errors"]
            self.assertIsNone(bad)
            self.assertEqual(len(errs), 1)
            self.assertEqual(errs[0].reason, "shadow_error")

    def test_ts_python_parity_scope_conflict_without_active_file(self):
        node_path = os.environ.get("AO_NODE_BIN") or shutil.which("node")
        if not node_path:
            self.skipTest("node binary not found")
        node_bin = Path(node_path)
        ver = subprocess.run(
            [str(node_bin), "-p", "process.versions.node"],
            capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT,
        )
        if ver.returncode != 0 or int(ver.stdout.strip().split(".")[0]) < 24:
            self.skipTest(f"node >= 24 required for native TS execution (found {ver.stdout.strip()!r})")
        cli_ts = Path(__file__).resolve().parents[1] / "engine/src/cli.ts"
        with tempfile.TemporaryDirectory() as tmp_py, tempfile.TemporaryDirectory() as tmp_ts:
            _, repo_py, base_py, head_py, assets_py, ledger_py, env_py = self._make_workspace(tmp_py)
            ref_py = self._seed_rotated_rows(ledger_py, base_py, head_py, mode="archive")
            py_args = (
                "scope",
                "--repo", str(repo_py),
                "--base", base_py,
                "--head", head_py,
                "--ref", ref_py,
                "--author", "pool-b:claude-sonnet-5-6@high",
                "--author-role", "implementer",
                "--assets", str(assets_py),
                "--ledger", str(ledger_py),
                "--catalog", CATALOG,
            )
            rc_py, out_py, err_py = self._run_py_cli(env_py, *py_args)

            _, repo_ts, base_ts, head_ts, assets_ts, ledger_ts, env_ts = self._make_workspace(tmp_ts)
            ref_ts = self._seed_rotated_rows(ledger_ts, base_ts, head_ts, mode="archive")
            ts_env = {**env_ts}
            ts_env.pop("AO_ENGINE", None)
            ts_cmd = [
                str(node_bin),
                str(cli_ts),
                "scope",
                "--repo", str(repo_ts),
                "--base", base_ts,
                "--head", head_ts,
                "--ref", ref_ts,
                "--author", "pool-b:claude-sonnet-5-6@high",
                "--author-role", "implementer",
                "--assets", str(assets_ts),
                "--ledger", str(ledger_ts),
                "--catalog", CATALOG,
            ]
            proc = subprocess.run(ts_cmd, capture_output=True, text=True, env=ts_env, timeout=PROCESS_HANG_TIMEOUT)
            self.assertEqual(rc_py, 1, out_py + err_py)
            self.assertEqual(proc.returncode, rc_py, f"TS rc={proc.returncode} out={proc.stdout} err={proc.stderr}")
            self.assertEqual(proc.stdout, out_py)
            self.assertFalse(ledger_py.exists())
            self.assertFalse(ledger_ts.exists())

    def test_switch_locked_without_active_file_fails_closed_for_scope_and_review_round(self):
        node_path = os.environ.get("AO_NODE_BIN") or shutil.which("node")
        if not node_path:
            self.skipTest("node binary not found")
        node_bin = Path(node_path)
        ver = subprocess.run(
            [str(node_bin), "-p", "process.versions.node"],
            capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT,
        )
        if ver.returncode != 0 or int(ver.stdout.strip().split(".")[0]) < 24:
            self.skipTest(f"node >= 24 required for native TS execution (found {ver.stdout.strip()!r})")
        cli_ts = Path(__file__).resolve().parents[1] / "engine/src/cli.ts"

        def _prepare(tmp: str):
            _, repo_dir, base, head, assets_path, ledger, env = self._make_workspace(tmp)
            ref = self._seed_rotated_rows(ledger, base, head, mode="archive")
            rows_text = Path(f"{ledger}.archive-0000000000000001").read_text(encoding="utf-8")
            Path(f"{ledger}.archive-0000000000000001").unlink()
            ledger.write_text(rows_text, encoding="utf-8")
            store = orch._ledger.backend(str(ledger))
            with store.both_locks():
                store._switch_locked(b"S")
            self.assertFalse(ledger.exists())
            self.assertTrue(list(ledger.parent.glob("ledger.jsonl.archive-*")))
            return repo_dir, base, head, assets_path, ledger, env, ref

        with tempfile.TemporaryDirectory() as tmp_py, tempfile.TemporaryDirectory() as tmp_ts:
            repo_py, base_py, head_py, assets_py, ledger_py, env_py, ref_py = _prepare(tmp_py)
            repo_ts, base_ts, head_ts, assets_ts, ledger_ts, env_ts, ref_ts = _prepare(tmp_ts)
            ts_env = {k: v for k, v in env_ts.items() if k != "AO_ENGINE"}

            scope_py = (
                "scope", "--repo", str(repo_py), "--base", base_py, "--head", head_py, "--ref", ref_py,
                "--author", "pool-b:claude-sonnet-5-6@high", "--author-role", "implementer",
                "--assets", str(assets_py), "--ledger", str(ledger_py), "--catalog", CATALOG,
            )
            scope_ts = (
                "scope", "--repo", str(repo_ts), "--base", base_ts, "--head", head_ts, "--ref", ref_ts,
                "--author", "pool-b:claude-sonnet-5-6@high", "--author-role", "implementer",
                "--assets", str(assets_ts), "--ledger", str(ledger_ts), "--catalog", CATALOG,
            )
            rc_py_s, out_py_s, err_py_s = self._run_py_cli(env_py, *scope_py)
            ts_s = subprocess.run([str(node_bin), str(cli_ts), *scope_ts], capture_output=True, text=True, env=ts_env, timeout=PROCESS_HANG_TIMEOUT)
            self.assertEqual(rc_py_s, 1, out_py_s + err_py_s)
            self.assertEqual(ts_s.returncode, 1, ts_s.stdout + ts_s.stderr)
            self.assertEqual(ts_s.stdout, out_py_s)
            self.assertFalse(ledger_py.exists())
            self.assertFalse(ledger_ts.exists())

            cap_py = (
                "review-round", "--cap", "--repo-dir", str(repo_py), "--ref", ref_py,
                "--base", base_py, "--head", head_py, "--now", NOW,
                "--assets", str(assets_py), "--ledger", str(ledger_py), "--catalog", CATALOG,
            )
            cap_ts = (
                "review-round", "--cap", "--repo-dir", str(repo_ts), "--ref", ref_ts,
                "--base", base_ts, "--head", head_ts, "--now", NOW,
                "--assets", str(assets_ts), "--ledger", str(ledger_ts), "--catalog", CATALOG,
            )
            rc_py_c, out_py_c, err_py_c = self._run_py_cli(env_py, *cap_py)
            ts_c = subprocess.run([str(node_bin), str(cli_ts), *cap_ts], capture_output=True, text=True, env=ts_env, timeout=PROCESS_HANG_TIMEOUT)
            self.assertEqual(rc_py_c, 0, out_py_c + err_py_c)
            self.assertIn(": final-review", out_py_c)
            self.assertEqual(ts_c.returncode, 0, ts_c.stdout + ts_c.stderr)
            self.assertIn(": final-review", ts_c.stdout)
            before_py = ledger_py.read_text(encoding="utf-8") if ledger_py.exists() else ""
            before_ts = ledger_ts.read_text(encoding="utf-8") if ledger_ts.exists() else ""

            round_py = (
                "review-round", "--repo-dir", str(repo_py), "--ref", ref_py, "--run-id", "rev-after-cap",
                "--base", base_py, "--head", head_py, "--result", "clean", "--evidence", "checks:green",
                "--reviewer", "pool-b:claude-sonnet-5-6@high", "--implementer", "gpt-6-2-sol",
                "--assets", str(assets_py), "--ledger", str(ledger_py), "--catalog", CATALOG, "--now", NOW,
            )
            round_ts = (
                "review-round", "--repo-dir", str(repo_ts), "--ref", ref_ts, "--run-id", "rev-after-cap",
                "--base", base_ts, "--head", head_ts, "--result", "clean", "--evidence", "checks:green",
                "--reviewer", "pool-b:claude-sonnet-5-6@high", "--implementer", "gpt-6-2-sol",
                "--assets", str(assets_ts), "--ledger", str(ledger_ts), "--catalog", CATALOG, "--now", NOW,
            )
            rc_py_r, out_py_r, err_py_r = self._run_py_cli(env_py, *round_py)
            ts_r = subprocess.run([str(node_bin), str(cli_ts), *round_ts], capture_output=True, text=True, env=ts_env, timeout=PROCESS_HANG_TIMEOUT)
            self.assertEqual(rc_py_r, 1, out_py_r + err_py_r)
            self.assertIn("review-round --cap", out_py_r)
            self.assertEqual(ts_r.returncode, 1, ts_r.stdout + ts_r.stderr)
            self.assertIn("review-round --cap", ts_r.stdout)
            self.assertEqual(ledger_py.read_text(encoding="utf-8") if ledger_py.exists() else "", before_py)
            self.assertEqual(ledger_ts.read_text(encoding="utf-8") if ledger_ts.exists() else "", before_ts)
