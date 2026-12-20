"""Tests for #908 A1b-3c activation PR 4a (shadow routing across the Atomic Reader Inventory) and pre-flip fixes."""

import argparse
from contextlib import redirect_stdout
import io
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import ORCH, orch
from tools import repo_gate_imports

setUpModule = isolate_module

SCRIPTS = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts"
CATALOG = str(Path(__file__).resolve().parents[1] / "skills/agent-orchestration/catalog.yaml")

c = orch._sibling_module("orch_gate_contract")
kind_mod = orch._sibling_module("orch_gate_identity_kind")
scope_mod = orch._sibling_module("orch_gate_identity_scope")
views_mod = orch._sibling_module("orch_gate_identity_views")
issue_mod = orch._sibling_module("orch_gate_identity_issue_edges")
scope_io = orch._sibling_module("orch_identity_scope_io")
router = orch._sibling_module("orch_identity_shadow_router")
gate_core = orch._sibling_module("orch_gate_core")

REPO = "forge.example/test/checkout"
OTHER_REPO = "forge.example/team/alpha-core"
GHE_REPO = "ghe.example/team/checkout"
BASE_SHA = "5a1d0a29b397bb477ce3ddd313112ac7cf0fc792"
HEAD_SHA = "8b2baffcf985433d537d542586eebc51d4c7d637"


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


def _init_repo(path: Path, remote_repo: str = REPO) -> tuple[str, str]:
    path.mkdir(parents=True, exist_ok=True)
    _git(path, "init", "-q")
    _git(path, "remote", "add", "origin", f"https://{remote_repo}.git")
    (path / ".agents").mkdir(exist_ok=True)
    (path / ".agents" / "orchestration.md").write_text("- Repo-name: checkout\n", encoding="utf-8")
    (path / "base.txt").write_text("base\n", encoding="utf-8")
    _git(path, "add", ".agents/orchestration.md", "base.txt")
    _git(path, "commit", "-q", "-m", "base")
    b = _git(path, "rev-parse", "HEAD")
    _git(path, "update-ref", "refs/remotes/origin/main", b)
    _git(path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    (path / "work.txt").write_text("work\n", encoding="utf-8")
    _git(path, "add", "work.txt")
    _git(path, "commit", "-q", "-m", "work")
    h = _git(path, "rev-parse", "HEAD")
    return b, h


class AtomicReaderInventoryCoverageTests(unittest.TestCase):
    """Prove every row of a1b3c-spec.md Atomic Reader Inventory routes through orch_identity_shadow_router."""

    def test_every_inventory_module_wires_shadow_router_or_shadow_match(self):
        inventory_modules = (
            # Row 1: refs, repo_identity, landing_policy
            ("orch_gate_identity_refs.py", ("orch_identity_shadow_router",)),
            ("orch_repo_identity.py", ("orch_identity_shadow_router", "shadow_match")),
            ("orch_landing_policy.py", ("orch_identity_shadow_router",)),
            # Row 2: store, ledger, selection_history
            ("orch_store.py", ("orch_identity_shadow_router",)),
            ("orch_ledger.py", ("orch_identity_shadow_router", "shadow_match")),
            ("orch_selection_history.py", ("orch_identity_shadow_router",)),
            # Row 3: select, launch, dispatch_check, selection_receipts
            ("orch_dispatch_select.py", ("orch_identity_shadow_router",)),
            ("orch_dispatch_launch.py", ("orch_identity_shadow_router",)),
            ("orch_dispatch_check.py", ("orch_identity_shadow_router", "shadow_match")),
            ("orch_selection_receipts.py", ("orch_identity_shadow_router",)),
            # Row 4: review_cap, cap_update
            ("orch_review_cap.py", ("orch_identity_shadow_router", "shadow_match")),
            ("orch_cap_update.py", ("orch_identity_shadow_router",)),
            # Row 5: review_rounds, review_identity_reporting, scope
            ("orch_review_rounds.py", ("shadow_match",)),
            ("orch_review_identity_reporting.py", ("orch_identity_shadow_router",)),
            ("orch_scope.py", ("orch_identity_shadow_router", "shadow_match")),
            # Row 6: review_range_evidence, review_containment, merge_review
            ("orch_review_range_evidence.py", ("orch_identity_shadow_router",)),
            ("orch_review_containment.py", ("orch_identity_shadow_router",)),
            ("orch_merge_review.py", ("orch_identity_shadow_router",)),
            # Row 7: escalation
            ("orch_escalation.py", ("orch_identity_shadow_router",)),
            # Row 8 & 9: legacy_item_refs + landing_check, policy, followups
            ("orch_landing_check.py", ("orch_identity_shadow_router", "shadow_match")),
            ("orch_landing_followups.py", ("orch_identity_shadow_router",)),
            # Row 10: landing_preflight, landing_once, queue_receipt
            ("orch_landing_preflight.py", ("orch_identity_shadow_router",)),
            ("orch_landing_once.py", ("orch_identity_shadow_router",)),
            ("orch_landing_queue_receipt.py", ("orch_identity_shadow_router",)),
            # Row 12 (S6): assets validation of preferences.review.repo_transfers
            ("orch_assets_check.py", ("review.repo_transfers",)),
        )
        for filename, markers in inventory_modules:
            text = (SCRIPTS / filename).read_text(encoding="utf-8")
            for marker in markers:
                self.assertIn(marker, text, f"{filename} missing {marker}")
        # Row 11: gate contract/core/budget rule staged in router without breaking pure imports.
        router_text = (SCRIPTS / "orch_identity_shadow_router.py").read_text(encoding="utf-8")
        self.assertIn("evaluate_gate", router_text)
        self.assertIn("combine", router_text)

    def test_pure_identity_modules_registered_in_repo_gate_imports_nit9(self):
        expected = (
            "orch_gate_identity_edges",
            "orch_gate_identity_issue_edges",
            "orch_gate_identity_kind",
            "orch_gate_identity_locality",
            "orch_gate_identity_moves",
            "orch_gate_identity_plan_edges",
            "orch_gate_identity_preflight",
            "orch_gate_identity_scope",
            "orch_gate_identity_sources",
            "orch_gate_identity_views",
        )
        for mod in expected:
            self.assertEqual(repo_gate_imports.gate_role(mod), "identity", mod)
        for io_mod in ("orch_identity_scope_io", "orch_identity_locality_io", "orch_identity_shadow_router"):
            self.assertIsNone(repo_gate_imports.gate_role(io_mod), io_mod)


class SingleSnapshotAndFailSafeTests(unittest.TestCase):
    """Prove one ScopeSnapshot projection per command, zero duplicate writes, and fail-safe shadow errors."""

    def test_single_snapshot_projection_across_multi_reader_land_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            repo = ws / "checkout"
            b, h = _init_repo(repo, REPO)
            assets = ws / "assets.yaml"
            ledger = ws / "ledger.jsonl"
            assets.write_text("preferences:\n  review:\n    max_rounds: 2\n", encoding="utf-8")
            ref = f"{REPO}#41"
            for cmd in (
                ("scope", "--repo", str(repo), "--base", b, "--head", h, "--ref", ref,
                 "--author", "claude-max:claude-opus-5-5@high", "--author-role", "implementer",
                 "--assets", str(assets), "--catalog", CATALOG, "--ledger", str(ledger)),
                ("review-round", "--repo-dir", str(repo), "--repo-name", "checkout", "--ref", ref,
                 "--base", b, "--head", h, "--run-id", "r1", "--reviewer", "openai-pro:gpt-6-2-sol@high",
                 "--implementer", "claude-opus-5-5", "--result", "clean", "--evidence", "ev1",
                 "--assets", str(assets), "--catalog", CATALOG, "--ledger", str(ledger)),
            ):
                res = run_cli(ORCH, *cmd, capture_output=True, text=True)
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

            args = argparse.Namespace(
                cmd="land-check", repo=str(repo), repo_name="checkout", ref=ref, risk="low",
                base=b, head=h, assets=str(assets), catalog=CATALOG, ledger=str(ledger),
                target=None, adapter=None, forge_state=None, receipt=None, write_receipt=None,
                operation=None, merge_method=None, attestation=None, available=None, now=None,
                plan=False, full=False, clear_followup=None, entry=None, status=False,
                queue_confirmation=None, retry_removed=None, _checkout_option=True,
            )
            call_count = 0
            real_project = scope_io.project_ledger_scope

            def counting_project(*p_args, **p_kwargs):
                nonlocal call_count
                call_count += 1
                return real_project(*p_args, **p_kwargs)

            rows_before = ledger.read_text(encoding="utf-8").splitlines()
            buf = io.StringIO()
            with patch.object(scope_io, "project_ledger_scope", side_effect=counting_project):
                with orch._ledger.command_settings(orch, args), orch._refs.change_input(orch, args):
                    with redirect_stdout(buf):
                        rc = orch._sibling_module("orch_landing_check").land_check_cmd(orch, args)
                    report = router.current_report(orch)

            self.assertEqual(rc, 0, buf.getvalue())
            self.assertEqual(call_count, 1, "expected exactly ONE ScopeSnapshot projection for multi-reader land-check")
            self.assertEqual(report["projection_count"], 1)
            self.assertEqual(report["errors"], ())
            self.assertTrue({"landing_repo_identity", "checkout_identity", "checkout", "cap", "landing_recovery", "landing_rows", "gate_core"} <= set(report["readers"]), report["readers"])
            self.assertTrue(report["gate_decisions"])
            self.assertTrue(report["gate_decisions"][0]["shadow_allow"])
            # Zero duplicate review/implementation writes.
            rows_after = ledger.read_text(encoding="utf-8").splitlines()
            non_gate_before = [r for r in rows_before if '"event": "gate"' not in r and '"event":"gate"' not in r]
            non_gate_after = [r for r in rows_after if '"event": "gate"' not in r and '"event":"gate"' not in r]
            self.assertEqual(non_gate_after, non_gate_before)

    def test_shadow_observer_failure_never_crashes_active_command_and_records_closed_diagnostic(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            repo = ws / "checkout"
            b, h = _init_repo(repo, REPO)
            assets = ws / "assets.yaml"
            ledger = ws / "ledger.jsonl"
            assets.write_text("preferences:\n  review:\n    max_rounds: 2\n", encoding="utf-8")
            ref = f"{REPO}#41"
            res = run_cli(
                ORCH, "review-round", "--repo-dir", str(repo), "--repo-name", "checkout", "--ref", ref,
                "--base", b, "--head", h, "--run-id", "r1", "--reviewer", "openai-pro:gpt-6-2-sol@high",
                "--implementer", "claude-opus-5-5", "--result", "clean", "--evidence", "ev1",
                "--assets", str(assets), "--catalog", CATALOG, "--ledger", str(ledger),
                capture_output=True, text=True,
            )
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

            args = argparse.Namespace(
                cmd="land-check", repo=str(repo), repo_name="checkout", ref=ref, risk="low",
                base=b, head=h, assets=str(assets), catalog=CATALOG, ledger=str(ledger),
                target=None, adapter=None, forge_state=None, receipt=None, write_receipt=None,
                operation=None, merge_method=None, attestation=None, available=None, now=None,
                plan=False, full=False, clear_followup=None, entry=None, status=False,
                queue_confirmation=None, retry_removed=None, _checkout_option=True,
            )
            buf = io.StringIO()
            with patch.object(scope_io, "project_ledger_scope", side_effect=ValueError("secret /private/path https://tok@host")):
                with orch._ledger.command_settings(orch, args), orch._refs.change_input(orch, args):
                    with redirect_stdout(buf):
                        rc = orch._sibling_module("orch_landing_check").land_check_cmd(orch, args)
                    report = router.current_report(orch)

            self.assertEqual(rc, 0, buf.getvalue())
            self.assertNotIn("secret", buf.getvalue())
            self.assertTrue(report["errors"])
            for err in report["errors"]:
                self.assertEqual(err.failed_component, "shadow_observer")
                self.assertEqual(err.reason, "shadow_error")
                self.assertTrue(views_mod.is_safe_summary(err.summary))
                self.assertNotIn("secret", repr(err.to_dict()))
                self.assertNotIn("/private/path", repr(err.to_dict()))

    def test_shadow_delta_recorded_on_basename_url_move_while_active_matches_main(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            repo = ws / "checkout"
            old_ep = "forge.example/team/alpha"
            new_ep = "forge.example/team/alpha-core"
            b, h1 = _init_repo(repo, old_ep)
            assets = ws / "assets.yaml"
            ledger = ws / "ledger.jsonl"
            assets.write_text("preferences:\n  review:\n    max_rounds: 2\n", encoding="utf-8")
            old_url = f"https://{old_ep}/pull/41"
            new_url = f"https://{new_ep}/pull/41"
            for run_id in ("r1", "r2"):
                (repo / f"{run_id}.txt").write_text(run_id, encoding="utf-8")
                _git(repo, "add", f"{run_id}.txt")
                _git(repo, "commit", "-q", "-m", run_id)
                cur_h = _git(repo, "rev-parse", "HEAD")
                res = run_cli(
                    ORCH, "review-round", "--repo-dir", str(repo), "--repo-name", "checkout", "--ref", old_url,
                    "--base", b, "--head", cur_h, "--run-id", run_id,
                    "--reviewer", "openai-pro:gpt-6-2-sol@high", "--implementer", "claude-opus-5-5",
                    "--result", "findings", "--finding-class", "regression-vs-base=1", "--evidence", run_id,
                    "--assets", str(assets), "--catalog", CATALOG, "--ledger", str(ledger),
                    capture_output=True, text=True,
                )
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            _git(repo, "remote", "set-url", "origin", f"https://{new_ep}.git")
            # Active path: land-check on new_url behaves identically to main, while shadow records MOVE_HOLD delta.
            args = argparse.Namespace(
                cmd="land-check", repo=str(repo), repo_name="checkout", ref=new_url, risk="low",
                base=b, head=cur_h, assets=str(assets), catalog=CATALOG, ledger=str(ledger),
                target=None, adapter=None, forge_state=None, receipt=None, write_receipt=None,
                operation=None, merge_method=None, attestation=None, available=None, now=None,
                plan=False, full=False, clear_followup=None, entry=None, status=False,
                queue_confirmation=None, retry_removed=None, _checkout_option=True,
            )
            buf = io.StringIO()
            with orch._ledger.command_settings(orch, args), orch._refs.change_input(orch, args):
                with redirect_stdout(buf):
                    rc = orch._sibling_module("orch_landing_check").land_check_cmd(orch, args)
                report = router.current_report(orch)
            self.assertEqual(report["projection_count"], 1)
            self.assertEqual(report["errors"], ())
            self.assertIsNotNone(report["bundle"])
            self.assertEqual(report["bundle"].count_view.possible_spend, 2)
            self.assertFalse(report["bundle"].permission_view.identity_clear)
            self.assertTrue(any(m.failed_component == "repo_transfers" for m in report["mismatches"]), report["mismatches"])
            for m in report["mismatches"]:
                self.assertTrue(views_mod.is_safe_summary(m.summary))
            # Active decision unchanged (rc 0 or 3 per main, never crashed).
            self.assertIn(rc, (0, 3))


class PreFlipFixesVerificationTests(unittest.TestCase):
    """Explicit unit coverage for every pre-flip prerequisite folded into PR 4a."""

    def test_r2_1_projectless_proven_repo_cohort_row_vetoes_conservatively(self):
        repo = "gitlab.example/g/r"
        req = orch._refs.source_row(
            orch, {"repo": "checkout", "ref": f"{repo}#7", "ref_identity": orch._refs.resolve_ref(orch, f"{repo}#7", "checkout", {repo})},
            raw=f"{repo}#7", position=3,
        )
        cand_sh = orch._refs.source_row(
            orch, {"repo": "checkout", "ref": f"{repo}#7", "ref_identity": orch._refs.resolve_ref(orch, f"{repo}#7", "checkout", {repo})},
            position=1, digest="d-sh",
        )
        # Missing-repo row with matching proven repo & item carrying opposing PR and issue routes.
        missing_repo_issue = orch._refs.source_row(
            orch,
            {"repo": None, "ref": orch._clean_ref(f"https://{repo}/-/issues/7"),
             "ref_identity": orch._refs.resolve_ref(orch, f"https://{repo}/-/issues/7", None, {repo})},
            position=2, digest="d-miss-iss",
        )
        missing_repo_pr = orch._refs.source_row(
            orch,
            {"repo": None, "ref": orch._clean_ref(f"https://{repo}/-/merge_requests/7"),
             "ref_identity": orch._refs.resolve_ref(orch, f"https://{repo}/-/merge_requests/7", None, {repo})},
            position=2, digest="d-miss-pr",
        )
        # Project-less row with matching proven repo & opposing routes vetoes conservatively.
        vetoed = kind_mod.classify_pair(c, req, cand_sh, reader="cap", cohort=(cand_sh, missing_repo_issue, missing_repo_pr))
        self.assertEqual(vetoed.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))
        self.assertEqual(vetoed.diagnostic.failed_component, "cohort")

        # Row with a different project ("else") is STILL excluded and does NOT veto.
        else_issue = orch._refs.source_row(
            orch,
            {"repo": "else", "ref": orch._clean_ref(f"https://{repo}/-/issues/7"),
             "ref_identity": orch._refs.resolve_ref(orch, f"https://{repo}/-/issues/7", "else", {repo})},
            position=2, digest="d-else-iss",
        )
        else_pr = orch._refs.source_row(
            orch,
            {"repo": "else", "ref": orch._clean_ref(f"https://{repo}/-/merge_requests/7"),
             "ref_identity": orch._refs.resolve_ref(orch, f"https://{repo}/-/merge_requests/7", "else", {repo})},
            position=2, digest="d-else-pr",
        )
        not_vetoed_else = kind_mod.classify_pair(c, req, cand_sh, reader="cap", cohort=(cand_sh, else_issue, else_pr))
        self.assertEqual(not_vetoed_else.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))

        # Project-less legacy row lacking repo proof is STILL excluded and does NOT veto.
        legacy_unproven = orch._refs.source_row(
            orch, {"repo": None, "ref": f"https://{repo}/pull/7/issues/7"}, position=2, digest="d-leg",
        )
        not_vetoed_legacy = kind_mod.classify_pair(c, req, cand_sh, reader="cap", cohort=(cand_sh, legacy_unproven))
        self.assertEqual(not_vetoed_legacy.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))

    def test_nit2_malformed_versioned_ref_identity_cannot_fall_through_to_legacy_issue_link(self):
        flat_issue = orch._clean_ref(f"https://{REPO}/issues/17")
        # Bare legacy flattened issue URL (no ref_identity key) STILL works.
        bare_legacy = orch._refs.source_row(orch, {"repo": "checkout", "ref": flat_issue}, position=0, digest="d-bare")
        bare_rows = (
            issue_mod.LinkedIssueRow(bare_legacy, "implementation", BASE_SHA, HEAD_SHA, "d-bi", 0, flat_issue, True, False),
            issue_mod.LinkedIssueRow(bare_legacy, "review-round", BASE_SHA, HEAD_SHA, "d-br", 1, flat_issue, True, False),
        )
        bare_res = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[f"{REPO}#17"], live_source="adapter", rows=bare_rows,
        )
        self.assertTrue(bare_res.granted)

        # Malformed versioned ref_identity MUST NOT fall through to legacy issue-link proof.
        for bad_fact in ({"version": 2, "kind": "pr"}, {}, "corrupt", {"version": 1, "kind": "pr", "authority": "bad"}):
            with self.subTest(bad_fact=bad_fact):
                mal_row = orch._refs.source_row(
                    orch, {"repo": "checkout", "ref": flat_issue, "ref_identity": bad_fact}, position=0, digest="d-mal",
                )
                self.assertIsInstance(mal_row.derivation.route, c.Failed)
                self.assertEqual(mal_row.derivation.route.code, c.DerivationFailure.MALFORMED)
                mal_rows = (
                    issue_mod.LinkedIssueRow(mal_row, "implementation", BASE_SHA, HEAD_SHA, "d-mi", 0, flat_issue, True, False),
                    issue_mod.LinkedIssueRow(mal_row, "review-round", BASE_SHA, HEAD_SHA, "d-mr", 1, flat_issue, True, False),
                )
                mal_res = issue_mod.evaluate_linked_issue_edge(
                    c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
                    live_links=[f"{REPO}#17"], live_source="adapter", rows=mal_rows,
                )
                self.assertFalse(mal_res.granted)

    def test_nit7a_scope_entry_fields_and_empty_fetch_remotes_no_refetch(self):
        row = {
            "event": "review-round",
            "repo": "checkout",
            "ref": f"{REPO}#41",
            "ref_identity": orch._refs.resolve_ref(orch, f"{REPO}#41", "checkout", {REPO}),
            "amendment_of": "1111111111111111",
            "parent_digest": "2222222222222222",
            "parent_conflict": True,
            "attempt_key": "att-7",
            "pin": True,
            "author_conflict": True,
            "disappearing_obligation": True,
            "is_foreign_clean": True,
            "result": "clean",
            "dirty": False,
        }
        entry = scope_io.build_scope_entry(orch, 0, row)
        self.assertEqual(entry.amendment_of, "1111111111111111")
        self.assertEqual(entry.parent_row_id, "2222222222222222")
        self.assertTrue(entry.parent_conflict)
        self.assertEqual(entry.attempt_key, "att-7")
        self.assertTrue(entry.has_pin)
        self.assertTrue(entry.has_disputed_authorship)
        self.assertTrue(entry.has_other_obligation)
        self.assertFalse(entry.eligible_review)
        self.assertTrue(entry.metadata.get("is_foreign_clean"))

        # Empty fetch_remotes=() MUST NOT re-invoke fetch_repositories.
        with patch.object(orch._forge, "fetch_repositories", side_effect=AssertionError("must not re-fetch")):
            bundle = scope_io.project_ledger_scope(
                orch, raw_ref=f"{REPO}#41", repo_name="checkout", repo_dir=".",
                raw_rows=(), fetch_remotes=(),
            )
            self.assertEqual(bundle.fetch_remotes, ())

    def test_1166_tightened_shadow_diagnostic_and_indirect_uncertain_chain_bound(self):
        # Direct ShadowDiagnostic rejects arbitrary strings in every field.
        for bad_kwargs in (
            dict(reader="https://secret@host", digest=None, failed_component=None, relation="same", reason="ok"),
            dict(reader="cap", digest="/etc/passwd", failed_component=None, relation="same", reason="ok"),
            dict(reader="cap", digest=None, failed_component="free_form_comp", relation="same", reason="ok"),
            dict(reader="cap", digest=None, failed_component=None, relation="arbitrary_rel", reason="ok"),
            dict(reader="cap", digest=None, failed_component=None, relation="same", reason="free form reason"),
            dict(reader="cap", digest=None, failed_component=None, relation="same", reason="ok", current="bad_cur"),
            dict(reader="cap", digest=None, failed_component=None, relation="same", reason="ok", shadow="bad_shd"),
        ):
            with self.subTest(bad_kwargs=bad_kwargs):
                with self.assertRaises(ValueError):
                    kind_mod.ShadowDiagnostic(**bad_kwargs)

        # Conservative bound for indirect uncertain links: A (SAME r1), U (uncertain r2 amending A), W (uncertain r3 amending U) -> charges 2, zero grant.
        mods = scope_io.load_scope_modules(orch)
        req_row = orch._refs.source_row(
            orch, {"repo": "alpha", "ref": f"{REPO}#41", "ref_identity": orch._refs.resolve_ref(orch, f"{REPO}#41", "alpha", {REPO})},
            raw=f"{REPO}#41", position=10,
        )
        row_a = orch._refs.source_row(
            orch, {"repo": "alpha", "ref": f"{REPO}#41", "ref_identity": orch._refs.resolve_ref(orch, f"{REPO}#41", "alpha", {REPO})},
            position=0, digest="aaaa1111",
        )
        row_u = orch._refs.source_row(
            orch, {"repo": "alpha", "ref": "#41", "ref_identity": orch._refs.resolve_ref(orch, "#41", "alpha", ())},
            position=1, digest="bbbb2222",
        )
        row_w = orch._refs.source_row(
            orch, {"repo": "alpha", "ref": "#41", "ref_identity": orch._refs.resolve_ref(orch, "#41", "alpha", ())},
            position=2, digest="cccc3333",
        )
        entries = (
            scope_mod.ScopeEntry(row=row_a, position=0, digest="aaaa1111", project="alpha", run_id="r1", eligible_review=True, result="clean"),
            scope_mod.ScopeEntry(row=row_u, position=1, digest="bbbb2222", project="alpha", run_id="r2", amendment_of="aaaa1111"),
            scope_mod.ScopeEntry(row=row_w, position=2, digest="cccc3333", project="alpha", run_id="r3", amendment_of="bbbb2222"),
        )
        snap = scope_mod.project_scope(mods, scope_mod.ScopeRequest(row=req_row, raw_ref=f"{REPO}#41", project="alpha"), entries)
        cv = views_mod.build_count_view(snap, runs_mod=mods.runs)
        pv = views_mod.build_permission_view(snap, count_view=cv, runs_mod=mods.runs)
        self.assertEqual(cv.possible_spend, 2)
        self.assertEqual(pv.eligible_same, ())
        self.assertFalse(pv.identity_clear)

    def test_nit6_opposing_explicit_routes_under_unknown_numbering_hold_regardless_of_result(self):
        """#1134 r1 nit 6: opposing explicit routes on unknown numbering hold on PermissionView for BOTH clean and findings."""
        mods = scope_io.load_scope_modules(orch)
        pr_url = f"https://{GHE_REPO}/pull/41"
        iss_url = f"https://{GHE_REPO}/issues/41"
        req_row = orch._refs.source_row(
            orch, {"repo": "checkout", "ref": pr_url, "ref_identity": orch._refs.resolve_ref(orch, pr_url, "checkout", {GHE_REPO})},
            raw=pr_url, position=5,
        )
        pr_cand = orch._refs.source_row(
            orch, {"repo": "checkout", "ref": orch._clean_ref(pr_url), "ref_identity": orch._refs.resolve_ref(orch, pr_url, "checkout", {GHE_REPO})},
            position=0, digest="aaaa1111",
        )
        iss_cand = orch._refs.source_row(
            orch, {"repo": "checkout", "ref": orch._clean_ref(iss_url), "ref_identity": orch._refs.resolve_ref(orch, iss_url, "checkout", {GHE_REPO})},
            position=1, digest="bbbb2222",
        )
        for iss_result, iss_blocking in (("clean", False), ("findings", True)):
            with self.subTest(iss_result=iss_result):
                entries = (
                    scope_mod.ScopeEntry(row=pr_cand, position=0, digest="aaaa1111", project="checkout", run_id="r1", result="clean", eligible_review=True),
                    scope_mod.ScopeEntry(row=iss_cand, position=1, digest="bbbb2222", project="checkout", run_id="r2", result=iss_result, blocking=iss_blocking),
                )
                req = scope_mod.ScopeRequest(row=req_row, raw_ref=pr_url, project="checkout", operation="land")
                # Unknown numbering: MUST hold on PermissionView and combine() regardless of result.
                snap_unk = scope_mod.project_scope(mods, req, entries, scope_mod.ScopeOptions(proven_domain=None))
                pv_unk = views_mod.build_permission_view(snap_unk, runs_mod=mods.runs)
                self.assertTrue(pv_unk.has_controlling_ambiguity)
                self.assertFalse(pv_unk.identity_clear)
                self.assertTrue(any(it.failed_component == "numbering_domain" for it in pv_unk.blocking_unresolved))
                gc = gate_core.c
                ctrl = tuple(
                    gc.Identity(
                        gc.SameItem(i.relation.value),
                        gc.LabelConflict(str(i.reason.requested), str(i.reason.recorded))
                        if hasattr(i.reason, "requested") else gc.Reason[i.reason.name],
                        tuple(str(v) for v in i.verified_candidates),
                    )
                    for i in pv_unk.controlling_identities
                )
                obs = gc.GateObservation(
                    spend=gc.Spend(1, 2), family="openai", eligible_families=("openai",),
                    findings=(), checkout="c", remote="r", coverage=gc.Verified(), external=gc.Verified(),
                    controlling=ctrl,
                )
                dec = gate_core.combine(gate_core.evaluate_gate(gc.Operation.LAND, obs))
                self.assertIsInstance(dec, gc.GateHold)
                self.assertEqual(dec.failure, gc.GateFailure.IDENTITY)

                # Proven split numbering: opposing explicit route is DISTINCT -> PermissionView is clear.
                snap_split = scope_mod.project_scope(
                    mods, req, entries, scope_mod.ScopeOptions(proven_domain=kind_mod.NumberingDomain.SPLIT),
                )
                pv_split = views_mod.build_permission_view(snap_split, runs_mod=mods.runs)
                self.assertTrue(pv_split.identity_clear)
                self.assertEqual(len(pv_split.eligible_same), 1)
