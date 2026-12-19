"""CLI and A1a replay tests for shadow Scope (#958 replays + CI own-repository history proof)."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import ORCH, orch

setUpModule = isolate_module

c = orch._sibling_module("orch_gate_contract")
scope_mod = orch._sibling_module("orch_gate_identity_scope")
views_mod = orch._sibling_module("orch_gate_identity_views")
scope_io = orch._sibling_module("orch_identity_scope_io")
corr = orch._sibling_module("orch_identity_corrections")

INPUTS = Path(__file__).resolve().parent / "fixtures/behaviour/inputs"
GH_REPO = "github.com/team/example"
GH_REMOTE = f"https://{GH_REPO}.git"
GH_SLASH_REF = f"{GH_REPO}#958"
GH_FLAT_REF = "github.com-team-example#958"
GH_HOSTLESS_REF = "team/example#958"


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


def _init_repo(repo_dir: Path, *, remote_url: str = GH_REMOTE) -> tuple[str, str]:
    repo_dir.mkdir(parents=True, exist_ok=True)
    _git(repo_dir, "init", "-q", "-b", "main")
    (repo_dir / "README.md").write_text("base\n", encoding="utf-8")
    _git(repo_dir, "add", "README.md")
    _git(repo_dir, "commit", "-q", "-m", "base")
    base_sha = _git(repo_dir, "rev-parse", "HEAD")
    (repo_dir / "README.md").write_text("head\n", encoding="utf-8")
    _git(repo_dir, "add", "README.md")
    _git(repo_dir, "commit", "-q", "-m", "head")
    head_sha = _git(repo_dir, "rev-parse", "HEAD")
    _git(repo_dir, "remote", "add", "origin", remote_url)
    return base_sha, head_sha


def _setup_workspace(tmp: str) -> tuple[Path, Path, Path, Path, Path, str, str]:
    root = Path(tmp)
    repo = root / "checkout"
    base_sha, head_sha = _init_repo(repo)
    catalog = root / "catalog.yaml"
    assets = root / "assets.yaml"
    ledger = root / "ledger.jsonl"
    shutil.copy(INPUTS / "catalog.yaml", catalog)
    shutil.copy(INPUTS / "pools.yaml", assets)
    return root, repo, catalog, assets, ledger, base_sha, head_sha


def _proven_gh_fact(item: str = "958") -> dict:
    return {
        "version": 1,
        "authority": "github.com",
        "repo_path": "team/example",
        "kind": "pr",
        "item_id": item,
        "proof": {"fetch": GH_REPO},
    }


class Issue958A1aReplayTests(unittest.TestCase):
    """Replay both plausible #958 A1a histories: cwd proof lost and flattened NAME."""

    def test_958_plausible_cause_1_cwd_proof_lost_unverified_controlling_row(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, repo, _, _, ledger, base_sha, head_sha = _setup_workspace(tmp)
            # r1: A1a reviewer worktree lost cwd fetch proof -> stored unverified controlling findings row.
            r1 = {
                "event": "review-round", "repo": "checkout", "ref": GH_SLASH_REF,
                "run_id": "wt-r1", "result": "findings", "base": base_sha, "head": head_sha, "dirty": False,
                "ref_identity": {"version": 1, "kind": "unverified", "item_kind": "unknown", "item_id": "958", "claim": GH_REPO},
            }
            # r2 and r3: fetch-proven slash rows from matching reviewer worktrees.
            r2 = {
                "event": "review-round", "repo": "checkout", "ref": GH_SLASH_REF,
                "run_id": "wt-r2", "result": "findings", "base": base_sha, "head": head_sha, "dirty": False,
                "ref_identity": _proven_gh_fact("958"),
            }
            r3 = {
                "event": "review-round", "repo": "checkout", "ref": GH_SLASH_REF,
                "run_id": "wt-r3", "result": "clean", "base": base_sha, "head": head_sha, "dirty": False,
                "ref_identity": _proven_gh_fact("958"),
            }
            rows = [r1, r2, r3]
            ledger.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            d1, d2, d3 = (corr.digest(r) for r in rows)

            # Active legacy matching considered all three rows "same"; advisory alone could not attribute r1.
            snap = scope_io.project_ledger_scope(
                orch, ledger_path=str(ledger), raw_ref=GH_SLASH_REF, project="checkout",
                repo_dir=str(repo), reader="cap", spend_limit=2,
                current_decisions={d1: "same", d2: "same", d3: "same"},
                legacy_scoped_pred=lambda row: row.get("repo") == "checkout",
            )
            # Proven rows classify same; unverified controlling r1 is NOT auto-repaired and remains held.
            self.assertEqual(snap.by_digest[d1].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
            self.assertEqual(snap.by_digest[d2].outcome, scope_mod.ScopeOutcome.SAME)
            self.assertEqual(snap.by_digest[d3].outcome, scope_mod.ScopeOutcome.SAME)
            self.assertEqual([x.entry.digest for x in snap.permission_view.eligible_same], [d2, d3])
            self.assertEqual([x.entry.digest for x in snap.permission_view.blocking_unresolved], [d1])
            self.assertTrue(snap.permission_view.has_controlling_hold)
            self.assertFalse(snap.permission_view.can_grant)
            self.assertEqual(snap.count_view.lower_display_count, 2)
            self.assertEqual(snap.count_view.possible_spend, 3)

            # ShadowMismatch explicitly attributes the exact offending row r1 by digest + failed_component.
            self.assertEqual(len(snap.mismatches), 1)
            mm = snap.mismatches[0]
            self.assertEqual(mm.reader, "cap")
            self.assertEqual(mm.digest, d1)
            self.assertEqual(mm.current_decision, "same")
            self.assertEqual(mm.shadow_decision, "unresolved")
            self.assertIn(mm.failed_component, views_mod.FAILED_COMPONENTS)
            self.assertTrue(views_mod.is_safe_summary(mm.safe_summary))
            # Ledger was never auto-repaired or mutated.
            self.assertEqual(len(ledger.read_text(encoding="utf-8").splitlines()), 3)
            self.assertEqual(json.loads(ledger.read_text(encoding="utf-8").splitlines()[0])["ref_identity"]["kind"], "unverified")

    def test_958_plausible_cause_2_flattened_name_vs_slash_refs_across_worktrees(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, repo, _, _, ledger, base_sha, head_sha = _setup_workspace(tmp)
            # Replay both unverified ref_identity and legacy (no ref_identity) flattened NAME variants.
            for variant, r1_row in (
                ("unverified-fact", {
                    "event": "review-round", "repo": "checkout", "ref": GH_FLAT_REF,
                    "run_id": "wt-r1", "result": "findings", "base": base_sha, "head": head_sha, "dirty": False,
                    "ref_identity": {"version": 1, "kind": "unverified", "item_kind": "unknown", "item_id": "958", "claim": "github.com-team-example"},
                }),
                ("legacy-flat", {
                    "event": "review-round", "repo": "checkout", "ref": GH_FLAT_REF,
                    "run_id": "wt-r1", "result": "findings", "base": base_sha, "head": head_sha, "dirty": False,
                }),
            ):
                with self.subTest(variant=variant):
                    r2 = {
                        "event": "review-round", "repo": "checkout", "ref": GH_SLASH_REF,
                        "run_id": "wt-r2", "result": "findings", "base": base_sha, "head": head_sha, "dirty": False,
                        "ref_identity": _proven_gh_fact("958"),
                    }
                    r3 = {
                        "event": "review-round", "repo": "checkout", "ref": GH_SLASH_REF,
                        "run_id": "wt-r3", "result": "clean", "base": base_sha, "head": head_sha, "dirty": False,
                        "ref_identity": _proven_gh_fact("958"),
                    }
                    rows = [r1_row, r2, r3]
                    d1, d2, d3 = (corr.digest(r) for r in rows)
                    snap = scope_io.project_ledger_scope(
                        orch, raw_rows=rows, raw_ref=GH_SLASH_REF, project="checkout",
                        repo_dir=str(repo), reader="land-check", spend_limit=2,
                        current_decisions={d1: "same", d2: "same", d3: "same"},
                        legacy_scoped_pred=lambda row: row.get("repo") == "checkout",
                    )
                    self.assertEqual(snap.by_digest[d1].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
                    self.assertEqual(snap.by_digest[d2].outcome, scope_mod.ScopeOutcome.SAME)
                    self.assertEqual(snap.by_digest[d3].outcome, scope_mod.ScopeOutcome.SAME)
                    self.assertEqual([x.entry.digest for x in snap.permission_view.eligible_same], [d2, d3])
                    self.assertEqual([x.entry.digest for x in snap.permission_view.blocking_unresolved], [d1])
                    self.assertTrue(snap.permission_view.has_controlling_hold)
                    self.assertEqual(len(snap.mismatches), 1)
                    self.assertEqual(snap.mismatches[0].digest, d1)
                    self.assertEqual(snap.mismatches[0].reader, "land-check")
                    self.assertEqual(snap.mismatches[0].shadow_decision, "unresolved")


class CliWrittenOwnRepositoryHistoryCITests(unittest.TestCase):
    """CI proof: fresh CLI-written own-repository history classifies SAME; hostless cwd stays unverified."""

    def test_new_cli_written_own_repo_history_from_cwd_repo_name_only_classifies_same(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, repo, catalog, assets, ledger, base_sha, head_sha = _setup_workspace(tmp)
            report_findings = root / "report-r1.md"
            report_findings.write_text("VERDICT: findings\nFINDINGS: regression-vs-base=1\n", encoding="utf-8")
            report_clean = root / "report-r2.md"
            report_clean.write_text("VERDICT: clean\n", encoding="utf-8")

            # Write fresh history using real orch.py CLI with --repo-name ONLY from cwd (#952 F1 control).
            r1_proc = run_cli(
                ORCH, "review-round", "--repo-name", "checkout", "--ref", GH_SLASH_REF,
                "--base", base_sha, "--head", head_sha, "--run-id", "ci-r1",
                "--reviewer", "pool-b:engine-b@high", "--implementer", "engine-a",
                "--from-report", str(report_findings), "--evidence", "checks:green",
                "--assets", str(assets), "--catalog", str(catalog), "--ledger", str(ledger),
                cwd=str(repo), capture_output=True, text=True,
            )
            self.assertEqual(r1_proc.returncode, 0, r1_proc.stdout + r1_proc.stderr)

            (repo / "README.md").write_text("head-fixed\n", encoding="utf-8")
            _git(repo, "add", "README.md")
            _git(repo, "commit", "-q", "-m", "fix")
            head2_sha = _git(repo, "rev-parse", "HEAD")

            r2_proc = run_cli(
                ORCH, "review-round", "--repo-name", "checkout", "--ref", GH_SLASH_REF,
                "--base", base_sha, "--head", head2_sha, "--run-id", "ci-r2",
                "--reviewer", "pool-b:engine-b@high", "--implementer", "engine-a",
                "--from-report", str(report_clean), "--evidence", "checks:green",
                "--assets", str(assets), "--catalog", str(catalog), "--ledger", str(ledger),
                cwd=str(repo), capture_output=True, text=True,
            )
            self.assertEqual(r2_proc.returncode, 0, r2_proc.stdout + r2_proc.stderr)

            written = [json.loads(line) for line in ledger.read_text(encoding="utf-8").splitlines() if line.strip()]
            admitted_rows = [r for r in written if r.get("event") == "review-round"]
            self.assertEqual(len(admitted_rows), 2)
            for row in admitted_rows:
                self.assertEqual(row["ref_identity"]["proof"], {"fetch": GH_REPO})

            # Project in the original checkout AND in a second sibling clone with the same fetch remote.
            second_clone = root / "clone-2"
            _init_repo(second_clone, remote_url=GH_REMOTE)
            for inspect_dir in (repo, second_clone):
                with self.subTest(inspect_dir=inspect_dir.name):
                    snap = scope_io.project_ledger_scope(
                        orch, ledger_path=str(ledger), raw_ref=GH_SLASH_REF, project="checkout",
                        repo_dir=str(inspect_dir), explicit_checkout=False, reader="ci-own-repo",
                    )
                    self.assertEqual(len(snap.classifications), 2)
                    for item in snap.classifications:
                        self.assertEqual(item.outcome, scope_mod.ScopeOutcome.SAME, item)
                        self.assertEqual(item.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
                    self.assertEqual(len(snap.permission_view.eligible_same), 2)
                    self.assertEqual(snap.permission_view.blocking_unresolved, ())
                    self.assertFalse(snap.permission_view.has_controlling_hold)
                    self.assertTrue(snap.permission_view.can_grant)
                    self.assertEqual(snap.mismatches, ())
                    self.assertEqual(snap.count_view.lower_display_count, 2)
                    self.assertEqual(snap.count_view.possible_spend, 2)

    def test_hostless_owner_path_from_cwd_without_explicit_checkout_stays_unverified(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, repo, catalog, assets, ledger, base_sha, head_sha = _setup_workspace(tmp)
            report = root / "report.md"
            report.write_text("VERDICT: clean\n", encoding="utf-8")

            # Project-only command in cwd with hostless owner/path#N (NO --repo-dir) must NOT acquire forge proof.
            round_proc = run_cli(
                ORCH, "review-round", "--repo-name", "checkout", "--ref", GH_HOSTLESS_REF,
                "--base", base_sha, "--head", head_sha, "--run-id", "ci-hostless",
                "--reviewer", "pool-b:engine-b@high", "--implementer", "engine-a",
                "--from-report", str(report), "--evidence", "checks:green",
                "--assets", str(assets), "--catalog", str(catalog), "--ledger", str(ledger),
                cwd=str(repo), capture_output=True, text=True,
            )
            self.assertEqual(round_proc.returncode, 0, round_proc.stdout + round_proc.stderr)

            written = [json.loads(line) for line in ledger.read_text(encoding="utf-8").splitlines() if line.strip()]
            review_rows = [r for r in written if r.get("event") == "review-round"]
            self.assertEqual(len(review_rows), 1)
            self.assertEqual(review_rows[0]["ref_identity"]["kind"], "unverified")

            snap = scope_io.project_ledger_scope(
                orch, ledger_path=str(ledger), raw_ref=GH_SLASH_REF, project="checkout",
                repo_dir=str(repo), explicit_checkout=False, reader="ci-hostless",
            )
            self.assertEqual(len(snap.classifications), 1)
            self.assertEqual(snap.classifications[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
            self.assertEqual(snap.permission_view.eligible_same, ())

    def test_b2_corrupt_json_and_non_dict_ledger_lines_raise_value_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, repo, _, _, ledger, _, _ = _setup_workspace(tmp)
            clean_row = {
                "event": "review-round", "repo": "checkout", "ref": GH_SLASH_REF,
                "run_id": "ok-1", "result": "clean", "dirty": False,
                "ref_identity": _proven_gh_fact("958"),
            }
            for case, bad_line in (
                ("truncated-json", '{"event":"review-round","result":"findings",TRUNCATED'),
                ("json-list", "[]"),
                ("json-str", '"str"'),
            ):
                with self.subTest(case=case):
                    ledger.write_text(bad_line + "\n" + json.dumps(clean_row) + "\n", encoding="utf-8")
                    with self.assertRaises(ValueError):
                        scope_io.project_ledger_scope(
                            orch, ledger_path=str(ledger), raw_ref=GH_SLASH_REF,
                            project="checkout", repo_dir=str(repo),
                        )

            if os.geteuid() != 0:
                ledger.write_text(json.dumps(clean_row) + "\n", encoding="utf-8")
                ledger.chmod(0)
                try:
                    with self.assertRaises(PermissionError):
                        scope_io.project_ledger_scope(
                            orch, ledger_path=str(ledger), raw_ref=GH_SLASH_REF,
                            project="checkout", repo_dir=str(repo),
                        )
                finally:
                    ledger.chmod(0o600)

    def test_nit_7b_no_remotes_checkout_does_not_reinvoke_fetch_repositories(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "no-remote"
            repo.mkdir()
            _git(repo, "init", "-q", "-b", "main")
            (repo / "README.md").write_text("base\n", encoding="utf-8")
            _git(repo, "add", "README.md")
            _git(repo, "commit", "-q", "-m", "base")
            calls = []
            orig = orch._forge.fetch_repositories

            def spy(core, repo_dir):
                calls.append(repo_dir)
                return orig(core, repo_dir)

            orch._forge.fetch_repositories = spy
            try:
                scope_io.project_ledger_scope(
                    orch, raw_rows=[], raw_ref="EX-7", project="checkout", repo_dir=str(repo),
                )
            finally:
                orch._forge.fetch_repositories = orig
            self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
