"""CLI and real-ledger integration tests for shadow scope I/O (B2, Nit 7b, #958 replays, #952 F1)."""

import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import ORCH, orch

setUpModule = isolate_module

scope_mod = orch._sibling_module("orch_gate_identity_scope")
scope_io = orch._sibling_module("orch_identity_scope_io")
views_mod = orch._sibling_module("orch_gate_identity_views")

GITHUB_REPO = "github.com/team/example"
FORGE_A = "forge.example/team/alpha"
FORGE_B = "forge.example/team/beta"
SHA_B = "5a1d0a29b397bb477ce3ddd313112ac7cf0fc792"
SHA_H = "8b2baffcf985433d537d542586eebc51d4c7d637"
_AUDIT_TARGET: list[Path | None] = [None]
_AUDIT_OPENS: list[str] = []
_AUDIT_INSTALLED = False


def _audit_open_hook(event: str, args: tuple) -> None:
    target = _AUDIT_TARGET[0]
    if target is None or event != "open" or not args:
        return
    path = args[0]
    if isinstance(path, (str, os.PathLike)):
        try:
            if Path(path).resolve() == target:
                _AUDIT_OPENS.append(str(path))
        except OSError:
            pass


def _git(cwd: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.invalid",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.invalid",
        "GIT_NO_LAZY_FETCH": "1",
    }
    proc = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True, env=env)
    return proc.stdout.strip()


def _init_git_repo(path: Path, *, remote_url: str | None = None, repo_name: str | None = None) -> tuple[str, str]:
    path.mkdir(parents=True, exist_ok=True)
    _git(path, "init", "-b", "main")
    if remote_url:
        _git(path, "remote", "add", "origin", remote_url)
    if repo_name:
        (path / "AGENTS.md").write_text(f"## Orchestration\n- Repo-name: {repo_name}\n", encoding="utf-8")
    (path / "file.txt").write_text("base\n", encoding="utf-8")
    _git(path, "add", ".")
    _git(path, "commit", "-m", "base")
    base_sha = _git(path, "rev-parse", "HEAD")
    (path / "file.txt").write_text("head\n", encoding="utf-8")
    _git(path, "add", "file.txt")
    _git(path, "commit", "-m", "head")
    head_sha = _git(path, "rev-parse", "HEAD")
    return base_sha, head_sha


def _write_jsonl(path: Path, lines: list[str]) -> None:
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


class StrictLedgerReadAndNoRemoteTests(unittest.TestCase):
    def test_b2_corrupt_json_and_non_dict_rows_raise_value_error(self):
        bad_lines = (
            ("corrupt-json", '{"event": "review-round", "broken"'),
            ("json-array", '["not", "an", "object"]'),
            ("json-string", '"just a string"'),
            ("json-number", "123"),
            ("json-null", "null"),
        )
        with tempfile.TemporaryDirectory() as tmp:
            for label, raw_line in bad_lines:
                with self.subTest(case=label):
                    ledger = Path(tmp) / f"{label}.jsonl"
                    valid = json.dumps({"event": "review-round", "repo": "alpha", "ref": f"{FORGE_A}#41"})
                    _write_jsonl(ledger, [valid, raw_line])
                    with self.assertRaises(ValueError):
                        scope_io.read_scope_rows(orch, str(ledger))
                    with self.assertRaises(ValueError):
                        scope_io.project_ledger_scope(
                            orch, raw_ref=f"{FORGE_A}#41", repo_name="alpha",
                            ledger_path=str(ledger), fetch_remotes=(FORGE_A,),
                        )

    def test_b2_unreadable_ledger_raises_permission_error(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root bypasses file permission checks")
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "unreadable.jsonl"
            _write_jsonl(ledger, [json.dumps({"event": "review-round", "repo": "alpha", "ref": "#41"})])
            ledger.chmod(0)
            try:
                with self.assertRaises(PermissionError):
                    scope_io.read_scope_rows(orch, str(ledger))
                with self.assertRaises(PermissionError):
                    scope_io.project_ledger_scope(
                        orch, raw_ref=f"{FORGE_A}#41", repo_name="alpha",
                        ledger_path=str(ledger), fetch_remotes=(),
                    )
            finally:
                ledger.chmod(stat.S_IRUSR | stat.S_IWUSR)

    def test_nit7b_empty_fetch_remotes_does_not_reinvoke_fetch_repositories(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = Path(tmp) / "checkout"
            _init_git_repo(repo_dir)
            ledger = Path(tmp) / "ledger.jsonl"
            _write_jsonl(ledger, [json.dumps({
                "event": "review-round", "repo": "checkout", "ref": "EX-7",
                "ref_identity": {"version": 1, "kind": "local", "namespace": "checkout", "local_id": "EX-7"},
            })])
            with mock.patch.object(orch._forge, "fetch_repositories", side_effect=AssertionError("must not fetch")):
                bundle = scope_io.project_ledger_scope(
                    orch, raw_ref="EX-7", repo_name="checkout", repo_dir=str(repo_dir),
                    ledger_path=str(ledger), fetch_remotes=(),
                )
            self.assertEqual(bundle.fetch_remotes, ())
            self.assertEqual(bundle.snapshot.items[0].outcome, scope_mod.ScopeOutcome.SAME)


class Issue958RealLedgerReplayTests(unittest.TestCase):
    def test_958_replay_a_cwd_proof_lost_through_real_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = Path(tmp) / "checkout"
            base_sha, head_sha = _init_git_repo(repo_dir, remote_url=f"https://{GITHUB_REPO}.git", repo_name="example")
            ledger = Path(tmp) / "ledger.jsonl"
            proven_row = {
                "event": "review-round", "repo": "example", "ref": f"{GITHUB_REPO}#958",
                "base": base_sha, "head": head_sha, "result": "clean", "dirty": False, "run_id": "r1",
                "ref_identity": {
                    "version": 1, "kind": "pr", "authority": "github.com", "repo_path": "team/example",
                    "item_id": "958", "proof": {"fetch": GITHUB_REPO},
                },
            }
            cwd_lost_row = {
                "event": "review-round", "repo": "example", "ref": f"{GITHUB_REPO}#958",
                "base": base_sha, "head": head_sha, "result": "findings", "run_id": "r2",
                "ref_identity": {
                    "version": 1, "kind": "unverified", "item_kind": "unknown",
                    "item_id": "958", "claim": GITHUB_REPO,
                },
            }
            _write_jsonl(ledger, [json.dumps(proven_row), json.dumps(cwd_lost_row)])
            before_bytes = ledger.read_bytes()

            bundle = scope_io.project_ledger_scope(
                orch, raw_ref=f"{GITHUB_REPO}#958", repo_name="example",
                repo_dir=str(repo_dir), ledger_path=str(ledger),
            )
            # Zero auto-repair / zero writes to ledger
            self.assertEqual(ledger.read_bytes(), before_bytes)
            self.assertEqual(bundle.snapshot.items[0].outcome, scope_mod.ScopeOutcome.SAME)
            self.assertEqual(bundle.snapshot.items[1].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
            self.assertEqual(len(bundle.permission_view.eligible_same), 1)
            self.assertEqual(len(bundle.permission_view.blocking_unresolved), 1)
            self.assertTrue(bundle.count_view.controlling)
            self.assertIn("possible_spend_at_limit", bundle.count_view.controlling_reasons)

    def test_958_replay_b_flattened_name_through_real_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = Path(tmp) / "checkout"
            base_sha, head_sha = _init_git_repo(repo_dir, remote_url=f"https://{GITHUB_REPO}.git", repo_name="example")
            ledger = Path(tmp) / "ledger.jsonl"
            proven_row = {
                "event": "review-round", "repo": "example", "ref": f"{GITHUB_REPO}#958",
                "base": base_sha, "head": head_sha, "result": "clean", "dirty": False, "run_id": "r1",
                "ref_identity": {
                    "version": 1, "kind": "pr", "authority": "github.com", "repo_path": "team/example",
                    "item_id": "958", "proof": {"fetch": GITHUB_REPO},
                },
            }
            flattened_row = {
                "event": "review-round", "repo": "example", "ref": "github.com-team-example#958",
                "base": base_sha, "head": head_sha, "result": "findings", "run_id": "r2",
                "ref_identity": {
                    "version": 1, "kind": "unverified", "item_kind": "unknown",
                    "item_id": "958", "claim": "github.com-team-example",
                },
            }
            _write_jsonl(ledger, [json.dumps(proven_row), json.dumps(flattened_row)])
            before_bytes = ledger.read_bytes()

            bundle = scope_io.project_ledger_scope(
                orch, raw_ref=f"{GITHUB_REPO}#958", repo_name="example",
                repo_dir=str(repo_dir), ledger_path=str(ledger),
            )
            self.assertEqual(ledger.read_bytes(), before_bytes)
            self.assertEqual(bundle.snapshot.items[0].outcome, scope_mod.ScopeOutcome.SAME)
            self.assertEqual(bundle.snapshot.items[1].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
            self.assertEqual(len(bundle.permission_view.eligible_same), 1)
            self.assertEqual(len(bundle.permission_view.blocking_unresolved), 1)
            self.assertEqual(bundle.count_view.possible_spend, 2)


class CliWrittenOwnRepoAndNegativeControlTests(unittest.TestCase):
    def test_cli_written_own_repo_history_from_cwd_repo_name_only_and_952_f1_negative_control(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo_dir = root / "checkout"
            base_sha, head_sha = _init_git_repo(repo_dir, remote_url=f"https://{GITHUB_REPO}.git", repo_name="example")
            ledger = root / "ledger.jsonl"
            assets = root / "assets.yaml"
            assets.write_text("preferences:\n  review:\n    max_rounds: 2\n", encoding="utf-8")

            # Run real CLI writer from cwd with --repo-name only (NO --repo-dir) using qualified ref
            proc = run_cli(
                ORCH, "review-round", "--repo-name", "example", "--ref", f"{GITHUB_REPO}#958",
                "--run-id", "run-958-ok", "--base", base_sha, "--head", head_sha,
                "--result", "clean", "--evidence", "unit:passed",
                "--ledger", str(ledger), "--assets", str(assets),
                cwd=str(repo_dir), capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertTrue(ledger.exists())

            # Project through Scope I/O with explicit_checkout=False (cwd + --repo-name only) -> SAME!
            bundle_ok = scope_io.project_ledger_scope(
                orch, raw_ref=f"{GITHUB_REPO}#958", repo_name="example",
                repo_dir=str(repo_dir), explicit_checkout=False,
                ledger_path=str(ledger), assets_path=str(assets),
            )
            self.assertEqual(len(bundle_ok.snapshot.items), 1)
            self.assertEqual(bundle_ok.snapshot.items[0].outcome, scope_mod.ScopeOutcome.SAME)
            self.assertEqual(len(bundle_ok.permission_view.eligible_same), 1)

            # #952 F1 negative control: hostless owner/repo#958 from cwd with --repo-name only (explicit_checkout=False)
            # MUST remain unverified (no new forge proof invented from cwd).
            bundle_f1 = scope_io.project_ledger_scope(
                orch, raw_ref="team/example#958", repo_name="example",
                repo_dir=str(repo_dir), explicit_checkout=False,
                ledger_path=str(ledger), assets_path=str(assets),
            )
            self.assertEqual(len(bundle_f1.snapshot.items), 1)
            self.assertEqual(bundle_f1.snapshot.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
            self.assertEqual(bundle_f1.permission_view.eligible_same, ())

            # Also verify real CLI writer with hostless ref from cwd (--repo-name only) stores unverified!
            ledger_f1 = root / "ledger-f1.jsonl"
            proc_f1 = run_cli(
                ORCH, "review-round", "--repo-name", "example", "--ref", "team/example#958",
                "--run-id", "run-958-f1", "--base", base_sha, "--head", head_sha,
                "--result", "clean", "--evidence", "unit:passed",
                "--ledger", str(ledger_f1), "--assets", str(assets),
                cwd=str(repo_dir), capture_output=True, text=True,
            )
            self.assertEqual(proc_f1.returncode, 0, proc_f1.stdout + proc_f1.stderr)
            written = scope_io.read_scope_rows(orch, str(ledger_f1))
            self.assertEqual(len(written), 1)
            self.assertEqual(written[0][1]["ref_identity"]["kind"], "unverified")

    def test_r24_committed_repo_name_history_via_real_git_and_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo_dir = root / "checkout"
            _init_git_repo(repo_dir, remote_url=f"https://{FORGE_B}.git", repo_name="alpha")
            # Later commit renames Repo-name to beta
            (repo_dir / "AGENTS.md").write_text("## Orchestration\n- Repo-name: beta\n", encoding="utf-8")
            _git(repo_dir, "add", "AGENTS.md")
            _git(repo_dir, "commit", "-m", "rename repo policy to beta")

            ledger = root / "ledger.jsonl"
            old_alpha_row = {
                "event": "review-round", "repo": "alpha", "ref": f"{FORGE_A}#41",
                "result": "findings", "run_id": "old-1",
                "ref_identity": {
                    "version": 1, "kind": "unknown", "authority": "forge.example", "repo_path": "team/alpha",
                    "item_id": "41", "proof": {"fetch": FORGE_A},
                },
            }
            _write_jsonl(ledger, [json.dumps(old_alpha_row)])
            bundle = scope_io.project_ledger_scope(
                orch, raw_ref=f"{FORGE_B}#41", repo_name="beta",
                repo_dir=str(repo_dir), ledger_path=str(ledger),
            )
            # B4 + R2-4 end-to-end: committed Repo-name history establishes deny-only locality -> LABEL_CONFLICT
            self.assertEqual(bundle.snapshot.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT)
            self.assertTrue(bundle.snapshot.items[0].denial_only)
            self.assertEqual(bundle.permission_view.eligible_same, ())

    def test_f3_load_corrections_propagates_pr_and_issue_kind_on_shorthand_rows(self):
        corr_mod = orch._sibling_module("orch_identity_corrections")
        for kind_val, route_seg, req_url in (
            ("pr", "merge_requests", f"https://{FORGE_A}/-/merge_requests/41"),
            ("issue", "issues", f"https://{FORGE_A}/issues/41"),
        ):
            with self.subTest(kind=kind_val), tempfile.TemporaryDirectory() as tmp:
                ledger = Path(tmp) / "ledger.jsonl"
                orig = {
                    "event": "review-round", "repo": "alpha", "ref": f"{FORGE_A}#41",
                    "result": "clean", "dirty": False, "run_id": f"r-{kind_val}",
                    "ref_identity": {
                        "version": 1, "kind": "unknown", "authority": "forge.example",
                        "repo_path": "team/alpha", "item_id": "41", "proof": {"fetch": FORGE_A},
                    },
                }
                orig_digest = corr_mod.digest(orig)
                corr_ev = {
                    "event": "identity-correction", "repo": "alpha", "row_digest": orig_digest,
                    "identity": {
                        "version": 1, "kind": kind_val, "authority": "forge.example",
                        "repo_path": "team/alpha", "item_id": "41",
                        "proof": {"fetch": FORGE_A, "route": route_seg},
                    },
                    "ts": "2026-12-19T12:00:00+00:00",
                }
                _write_jsonl(ledger, [json.dumps(orig), json.dumps(corr_ev)])

                b_corr = scope_io.project_ledger_scope(
                    orch, raw_ref=req_url, repo_name="alpha",
                    ledger_path=str(ledger), fetch_remotes=(FORGE_A,), load_corrections=True,
                )
                self.assertEqual(len(b_corr.snapshot.items), 1)
                self.assertEqual(b_corr.snapshot.items[0].outcome, scope_mod.ScopeOutcome.SAME)
                self.assertEqual(b_corr.snapshot.items[0].entry.digest, orig_digest)
                self.assertEqual(b_corr.snapshot.items[0].entry.position, 0)
                self.assertEqual(len(b_corr.permission_view.eligible_same), 1)

                b_nocorr = scope_io.project_ledger_scope(
                    orch, raw_ref=req_url, repo_name="alpha",
                    ledger_path=str(ledger), fetch_remotes=(FORGE_A,), load_corrections=False,
                )
                self.assertEqual(b_nocorr.snapshot.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
                self.assertEqual(b_nocorr.permission_view.eligible_same, ())

    def test_h2_unverified_row_without_original_repo_proof_cannot_upgrade_via_correction(self):
        corr_mod = orch._sibling_module("orch_identity_corrections")
        for target_repo, target_path in ((FORGE_A, "team/alpha"), (FORGE_B, "team/beta")):
            with self.subTest(target_repo=target_repo), tempfile.TemporaryDirectory() as tmp:
                ledger = Path(tmp) / "ledger.jsonl"
                orig = {
                    "event": "review-round", "repo": "alpha", "ref": "#41",
                    "result": "clean", "dirty": False,
                    "ref_identity": {"version": 1, "kind": "unverified", "item_id": "41"},
                }
                corr_ev = {
                    "event": "identity-correction", "repo": "alpha", "row_digest": corr_mod.digest(orig),
                    "identity": {
                        "version": 1, "kind": "pr", "authority": "forge.example",
                        "repo_path": target_path, "item_id": "41",
                        "proof": {"fetch": target_repo, "route": "merge_requests"},
                    },
                }
                _write_jsonl(ledger, [json.dumps(orig), json.dumps(corr_ev)])
                bundle = scope_io.project_ledger_scope(
                    orch, raw_ref=f"https://{target_repo}/-/merge_requests/41", repo_name="alpha",
                    ledger_path=str(ledger), fetch_remotes=(target_repo,),
                )
                self.assertNotEqual(bundle.snapshot.items[0].outcome, scope_mod.ScopeOutcome.SAME)
                self.assertEqual(bundle.permission_view.eligible_same, ())

    def test_h3_corrections_validated_against_exact_projected_stream(self):
        corr_mod = orch._sibling_module("orch_identity_corrections")

        def mk_fact(kind, route=None):
            proof = {"fetch": FORGE_A}
            if route:
                proof["route"] = route
            return {
                "version": 1, "kind": kind, "authority": "forge.example",
                "repo_path": "team/alpha", "item_id": "41", "proof": proof,
            }

        orig = {
            "event": "review-round", "repo": "alpha", "ref": f"{FORGE_A}#41",
            "result": "clean", "dirty": False, "ref_identity": mk_fact("unknown"),
        }
        corr_pr = {
            "event": "identity-correction", "repo": "alpha",
            "row_digest": corr_mod.digest(orig), "identity": mk_fact("pr", "merge_requests"),
        }
        corr_issue = dict(corr_pr, identity=mk_fact("issue", "issues"))
        with tempfile.TemporaryDirectory() as tmp:
            global _AUDIT_INSTALLED
            if not _AUDIT_INSTALLED:
                sys.addaudithook(_audit_open_hook)
                _AUDIT_INSTALLED = True
            ledger = Path(tmp) / "ledger.jsonl"
            _write_jsonl(ledger, [json.dumps(orig), json.dumps(corr_pr)])
            modes = {
                "disk": (None, ["same"], 1, 1),
                "conflict": ([orig, corr_pr, corr_issue], ["unresolved_missing_proof"], 0, 0),
                "duplicate": ([orig, corr_pr, orig], ["unresolved_missing_proof", "unresolved_missing_proof"], 0, 0),
                "early": ([corr_pr, orig], ["unresolved_missing_proof"], 0, 0),
            }
            for mode, (raw_rows, want_outcomes, want_eligible, want_opens) in modes.items():
                with self.subTest(mode=mode):
                    _AUDIT_OPENS.clear()
                    _AUDIT_TARGET[0] = ledger.resolve()
                    try:
                        bundle = scope_io.project_ledger_scope(
                            orch, raw_ref=f"https://{FORGE_A}/-/merge_requests/41", repo_name="alpha",
                            ledger_path=str(ledger), raw_rows=raw_rows, fetch_remotes=(FORGE_A,),
                        )
                    finally:
                        _AUDIT_TARGET[0] = None
                    self.assertEqual(len(_AUDIT_OPENS), want_opens)
                    self.assertEqual([it.outcome.value for it in bundle.snapshot.items], want_outcomes)
                    self.assertEqual(len(bundle.permission_view.eligible_same), want_eligible)

    def test_h4_manual_resolution_requires_matching_implementation_on_real_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo_dir = root / "checkout"
            base_sha, head_sha = _init_git_repo(repo_dir, remote_url=f"https://{GITHUB_REPO}.git", repo_name="example")
            review_row = {
                "event": "review-round", "repo": "example", "ref": "EX-7",
                "base": base_sha, "head": head_sha, "result": "clean", "dirty": False, "run_id": "r1",
                "ref_identity": {"version": 1, "kind": "local", "namespace": "example", "local_id": "EX-7"},
            }
            impl_row = {
                "event": "implementation", "repo": "example", "ref": "EX-7",
                "base": base_sha, "head": head_sha,
                "ref_identity": {"version": 1, "kind": "local", "namespace": "example", "local_id": "EX-7"},
            }
            ledger_rev = root / "rev_only.jsonl"
            _write_jsonl(ledger_rev, [json.dumps(review_row)])
            b_no_impl = scope_io.project_ledger_scope(
                orch, raw_ref="EX-7", repo_name=None, repo_dir=str(repo_dir), ledger_path=str(ledger_rev),
                base=base_sha, head=head_sha, is_unnamed_manual_land_or_plan=True, require_implementation=True,
            )
            self.assertIsNone(b_no_impl.snapshot.resolved_project)
            self.assertEqual(b_no_impl.snapshot.items[0].outcome, scope_mod.ScopeOutcome.MISSING_PROJECT)

            b_opt = scope_io.project_ledger_scope(
                orch, raw_ref="EX-7", repo_name=None, repo_dir=str(repo_dir), ledger_path=str(ledger_rev),
                base=base_sha, head=head_sha, is_unnamed_manual_land_or_plan=True, require_implementation=False,
            )
            self.assertEqual(b_opt.snapshot.resolved_project, "example")
            self.assertEqual(b_opt.snapshot.items[0].outcome, scope_mod.ScopeOutcome.SAME)

            ledger_both = root / "with_impl.jsonl"
            _write_jsonl(ledger_both, [json.dumps(impl_row), json.dumps(review_row)])
            b_impl = scope_io.project_ledger_scope(
                orch, raw_ref="EX-7", repo_name=None, repo_dir=str(repo_dir), ledger_path=str(ledger_both),
                base=base_sha, head=head_sha, is_unnamed_manual_land_or_plan=True, require_implementation=True,
            )
            self.assertEqual(b_impl.snapshot.resolved_project, "example")
            self.assertEqual(b_impl.snapshot.items[1].outcome, scope_mod.ScopeOutcome.SAME)


class ProjectionGCTests(unittest.TestCase):
    def test_gc_is_scoped_to_one_shot_projection(self):
        import gc

        self.addCleanup(gc.enable if gc.isenabled() else gc.disable)
        gc.enable()
        seen = []

        def project():
            return scope_io.project_ledger_scope(orch, raw_ref="PR-1", ledger_path="unused", fetch_remotes=())

        def read(*args):
            seen.append(gc.isenabled())
            return ()

        with mock.patch.object(scope_io, "read_scope_rows", read):
            project()
            self.assertEqual(seen, [True])
            with mock.patch.object(orch, "_one_shot_projection", True, create=True):
                project()
                self.assertTrue(gc.isenabled())
                self.assertEqual(seen, [True, False])

                def fail(*args):
                    with mock.patch.object(scope_io, "read_scope_rows", read):
                        project()
                    self.assertFalse(gc.isenabled())
                    raise ValueError("broken ledger")

                with mock.patch.object(scope_io, "read_scope_rows", fail):
                    for enabled in (True, False):
                        (gc.enable if enabled else gc.disable)()
                        with self.assertRaisesRegex(ValueError, "broken ledger"):
                            project()
                        self.assertEqual(gc.isenabled(), enabled)


if __name__ == "__main__":
    unittest.main()
