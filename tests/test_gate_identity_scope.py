"""Unit and property tests for shadow Scope snapshot projection, count/permission views, and mismatches."""

import ast
from dataclasses import FrozenInstanceError
from pathlib import Path
import random
import time
from types import MappingProxyType
import unittest

from tests._orch_test_support import orch
from tools import repo_gate_imports

gate_core = orch._sibling_module("orch_gate_core")
c = gate_core.c
kind_mod = orch._sibling_module("orch_gate_identity_kind")
preflight_mod = orch._sibling_module("orch_gate_identity_preflight")
loc_mod = orch._sibling_module("orch_gate_identity_locality")
moves_mod = orch._sibling_module("orch_gate_identity_moves")
owner_mod = orch._sibling_module("orch_gate_identity_edges")
plan_mod = orch._sibling_module("orch_gate_identity_plan_edges")
issue_mod = orch._sibling_module("orch_gate_identity_issue_edges")
scope_mod = orch._sibling_module("orch_gate_identity_scope")
views_mod = orch._sibling_module("orch_gate_identity_views")

SCRIPTS = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts"
REPO = "forge.example/test/checkout"
MOVED = "forge.example/test/checkout-core"
OTHER_HOST = "independent.example/test/checkout"
GITLAB = "gitlab.example/g/r"
GITHUB = "github.com/team/example"
SHA_B = "5a1d0a29b397bb477ce3ddd313112ac7cf0fc792"
SHA_H = "8b2baffcf985433d537d542586eebc51d4c7d637"
SHA_H2 = "fac82f5178d69cbff5d7b126d23aed4cc389f0b2"
SHA_F = "55575566e0fa49798859754afd4abe823ef4d36c"
SEED = 91008


def derive_row(raw, *, project="checkout", stored="stored", remotes=(), position=None, digest=None, stored_ref=None):
    row = {"repo": project, "ref": stored_ref if stored_ref is not None else (
        raw if stored == "stored" and "/" in raw and "#" in raw and "://" not in raw else orch._clean_ref(raw)
    )}
    if stored != "legacy":
        row["ref_identity"] = orch._refs.resolve_ref(orch, raw, project, remotes)
    sources = orch._sibling_module("orch_gate_identity_sources")
    if stored != "input" and digest is None:
        digest = orch._sibling_module("orch_identity_corrections").digest(row)
    return sources.derive(
        c, row, lambda: orch._refs._decode(orch, row), orch._clean_ref,
        raw=raw if stored == "input" else None, position=position, digest=digest,
    )


def make_req(raw, *, project="checkout", remotes=(), position=10, digest="req-0", **kwargs):
    row = derive_row(raw, project=project, stored="input", remotes=remotes, position=position, digest=digest)
    return scope_mod.ScopeRequest(row=row, raw_ref=raw, position=position, digest=digest, **kwargs)


def make_entry(raw, *, project="checkout", stored="stored", remotes=(), position=1, digest="d-1", stored_ref=None, **kwargs):
    row = derive_row(raw, project=project, stored=stored, remotes=remotes, position=position, digest=digest, stored_ref=stored_ref)
    return scope_mod.ScopeEntry(row=row, position=position, digest=digest, raw_ref=raw, **kwargs)


def run_scope(req, entries, options=None):
    return scope_mod.project_scope(
        c, req, tuple(entries), kind_mod=kind_mod, locality_mod=loc_mod,
        moves_mod=moves_mod, views_mod=views_mod, runs_mod=orch._runs, options=options,
    )


class PurityAndZeroActiveChangesTests(unittest.TestCase):
    def test_pure_3d_modules_satisfy_gate_import_ast_purity(self):
        for module_name in ("orch_gate_identity_scope", "orch_gate_identity_views"):
            path = Path(module_name + ".py")
            source = (SCRIPTS / path).read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(path), feature_version=(3, 10))
            paths = {module_name: path}
            for role in ("contract", "rule", "core"):
                violations = [
                    (line, offender, edit)
                    for line, offender, edit, _ in repo_gate_imports._inspect_module(tree, path, role, paths)
                    if edit
                ]
                self.assertEqual(violations, [], (module_name, role))

    def test_no_int_conversion_in_pure_3d_modules(self):
        for module_name in ("orch_gate_identity_scope", "orch_gate_identity_views"):
            tree = ast.parse((SCRIPTS / f"{module_name}.py").read_text(encoding="utf-8"))
            int_calls = [
                node.lineno for node in ast.walk(tree)
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "int"
            ]
            self.assertEqual(int_calls, [], module_name)

    def test_zero_active_admission_modules_import_or_reference_3d_modules(self):
        forbidden = ("orch_gate_identity_scope", "orch_gate_identity_views", "orch_identity_scope_io")
        active_globs = (
            "orch_review_*.py", "orch_landing*.py", "orch_cap_update.py", "orch_merge_review.py",
            "orch_dispatch_check.py", "orch_gate_core.py", "orch_gate_contract.py",
            "orch_gate_rule_*.py", "orch_gate_identity_refs.py",
        )
        checked = set()
        for pattern in active_globs:
            for path in sorted(SCRIPTS.glob(pattern)):
                checked.add(path.name)
                text = path.read_text(encoding="utf-8")
                for mod in forbidden:
                    self.assertNotIn(mod, text, (path.name, mod))
        self.assertGreaterEqual(len(checked), 10)


class DecisionOrderAndImmutabilityTests(unittest.TestCase):
    def test_full_decision_order_matrix(self):
        req = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=20,
                       effective_fetch_remotes=(REPO,))
        no_cand = make_entry(f"{REPO}#99", project="checkout", remotes={REPO}, position=1, digest="d-nocand")
        outside = make_entry("forge.example/team/foreign#41", project="other",
                             remotes={"forge.example/team/foreign"}, position=2, digest="d-outside")
        diff_host = make_entry(f"{OTHER_HOST}#41", project="checkout", remotes={OTHER_HOST}, position=3, digest="d-diffhost")
        r25_other = make_entry(f"{MOVED}#41", project="checkout", remotes={MOVED}, position=4, digest="d-r25")
        label_conflict = make_entry(f"{REPO}#41", project="renamed", remotes={REPO}, position=5, digest="d-label", commits=(SHA_B,))
        same_short = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=6, digest="d-same")
        unproven = make_entry("#41", project="checkout", position=7, digest="d-unproven", current_decision="same")

        ev = loc_mod.LocalityEvidence(present_commits=frozenset({SHA_B}))
        # Without R2-5 remote: d-r25 is a move hold.
        snap = run_scope(
            req, [no_cand, outside, diff_host, r25_other, label_conflict, same_short, unproven],
            scope_mod.ScopeOptions(reader="cap", locality_evidence=ev, spend_limit=2),
        )
        self.assertEqual(snap.by_digest["d-nocand"].outcome, scope_mod.ScopeOutcome.NO_CANDIDATE)
        self.assertFalse(snap.by_digest["d-nocand"].is_candidate)
        self.assertEqual(snap.by_digest["d-outside"].outcome, scope_mod.ScopeOutcome.OUTSIDE_NO_LOCALITY)
        self.assertFalse(snap.by_digest["d-outside"].is_candidate)
        self.assertEqual(snap.by_digest["d-diffhost"].outcome, scope_mod.ScopeOutcome.DISTINCT)
        self.assertEqual(snap.by_digest["d-r25"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MOVE)
        self.assertTrue(snap.by_digest["d-r25"].is_move_hold)
        self.assertEqual(snap.by_digest["d-r25"].failed_component, "move")
        self.assertEqual(snap.by_digest["d-label"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT)
        self.assertIsInstance(snap.by_digest["d-label"].identity.reason, c.LabelConflict)
        self.assertEqual(snap.by_digest["d-same"].outcome, scope_mod.ScopeOutcome.SAME)
        self.assertEqual(snap.by_digest["d-unproven"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)

        # With R2-5 both fetch remotes present simultaneously: d-r25 becomes distinct under R2-5.
        req_r25 = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=20,
                           effective_fetch_remotes=(REPO, MOVED))
        snap_r25 = run_scope(req_r25, [r25_other], scope_mod.ScopeOptions(locality_evidence=ev))
        self.assertEqual(snap_r25.by_digest["d-r25"].outcome, scope_mod.ScopeOutcome.DISTINCT)
        self.assertTrue(snap_r25.by_digest["d-r25"].used_r25_exception)

    def test_missing_project_lists_verified_candidates_only_and_h4_single_eval(self):
        req_missing = make_req("EX-7", project=None, position=10, authoritative_projects=("checkout",))
        cand = make_entry("EX-7", project="checkout", position=1, digest="d-1", commits=(SHA_B,))
        ev = loc_mod.LocalityEvidence(
            present_commits=frozenset({SHA_B}),
            declared_repo_history=frozenset({"historical-only", "checkout"}),
            authoritative_projects=("checkout",),
        )
        snap = run_scope(req_missing, [cand], scope_mod.ScopeOptions(locality_evidence=ev))
        res = snap.by_digest["d-1"]
        self.assertEqual(res.outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROJECT)
        self.assertEqual(res.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROJECT, ("checkout",)))
        self.assertNotIn("historical-only", res.identity.verified_candidates)

        # H4 ordinary manual resolution resolves for this evaluation only without mutating request.
        h4 = loc_mod.resolve_ordinary_manual_project(loc_mod.ManualControlInput(
            explicit_project=None, is_unnamed_manual_land_or_plan=True,
            verified_base=SHA_B, verified_head=SHA_H,
            candidates=(loc_mod.ManualControlCandidate("checkout", SHA_B, SHA_H, True, True),),
        ))
        self.assertEqual(h4.status, loc_mod.ManualResolutionStatus.RESOLVED)
        snap_h4 = run_scope(req_missing, [cand], scope_mod.ScopeOptions(locality_evidence=ev, manual_resolution=h4))
        self.assertTrue(snap_h4.resolved_by_h4)
        self.assertEqual(snap_h4.effective_request_project, "checkout")
        self.assertEqual(snap_h4.by_digest["d-1"].outcome, scope_mod.ScopeOutcome.SAME)
        self.assertIsNone(req_missing.row.project)

    def test_verified_move_symmetric_and_split_opposite_kinds_and_d1a(self):
        transfers = moves_mod.validate_repo_transfers({REPO: MOVED})
        old_entry = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=1, digest="d-old")
        new_req = make_req(f"{MOVED}#41", project="checkout", remotes={MOVED}, position=5)
        snap_fwd = run_scope(new_req, [old_entry], scope_mod.ScopeOptions(transfers=transfers))
        self.assertEqual(snap_fwd.by_digest["d-old"].outcome, scope_mod.ScopeOutcome.SAME)
        self.assertTrue(snap_fwd.by_digest["d-old"].verified_transfer)

        # Reverse direction also matches using new path as representative.
        new_entry = make_entry(f"{MOVED}#41", project="checkout", remotes={MOVED}, position=1, digest="d-new")
        old_req = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=5)
        snap_rev = run_scope(old_req, [new_entry], scope_mod.ScopeOptions(transfers=transfers))
        self.assertEqual(snap_rev.by_digest["d-new"].outcome, scope_mod.ScopeOutcome.SAME)
        self.assertTrue(snap_rev.by_digest["d-new"].verified_transfer)

        # Split numbering: opposite routes are distinct; unknown numbering keeps them unresolved.
        pr_req = make_req(f"https://{GITLAB}/-/merge_requests/7", project="checkout", remotes={GITLAB}, position=5)
        iss_entry = make_entry(f"https://{GITLAB}/-/issues/7", project="checkout", remotes={GITLAB}, position=1, digest="d-iss")
        snap_unk = run_scope(pr_req, [iss_entry], scope_mod.ScopeOptions())
        self.assertEqual(snap_unk.by_digest["d-iss"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
        snap_split = run_scope(pr_req, [iss_entry], scope_mod.ScopeOptions(proven_domain=kind_mod.NumberingDomain.SPLIT))
        self.assertEqual(snap_split.by_digest["d-iss"].outcome, scope_mod.ScopeOutcome.DISTINCT)

        # D1(a) preflight binds preceding same-project shorthand cohort.
        d1a = preflight_mod.validate_d1a_preflight(
            c, target=f"{REPO}#41",
            response={"repo": REPO, "target": f"{REPO}#41", "base_ref": "main", "base": SHA_B, "head": SHA_H},
            source="adapter", position=5,
        )
        short_req = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=5)
        short_entry = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=1, digest="d-short")
        snap_d1a = run_scope(short_req, [short_entry], scope_mod.ScopeOptions(d1a=d1a))
        self.assertEqual(snap_d1a.by_digest["d-short"].outcome, scope_mod.ScopeOutcome.SAME)
        self.assertTrue(snap_d1a.by_digest["d-short"].bound_by_d1a)
        self.assertTrue(snap_d1a.by_digest["d-short"].change_request_proven)

    def test_local_collision_prefix_denial_and_scoped_edges(self):
        # Lossy local collision (feature-login vs feature/login) stays unresolved and blocks.
        req_local = make_req("feature-login", project="checkout", position=5)
        cand_slash = make_entry("feature/login", project="checkout", position=1, digest="d-slash", is_blocking=True)
        cand_other = make_entry("feature-other", project="checkout", position=2, digest="d-other")
        snap_loc = run_scope(req_local, [cand_slash, cand_other])
        self.assertEqual(snap_loc.by_digest["d-slash"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
        self.assertEqual(snap_loc.by_digest["d-other"].outcome, scope_mod.ScopeOutcome.NO_CANDIDATE)
        self.assertTrue(snap_loc.permission_view.has_controlling_hold)

        # 64-char truncated prefix match is strictly denial-only, never eligible_same.
        long_url = "https://forge.example/very-long-org-segment/very-long-repository-segment-name/pull/41"
        cut_label = orch._clean_ref(long_url)
        self.assertEqual(len(cut_label), 64)
        req_url = make_req(long_url, project="checkout", remotes={"forge.example/very-long-org-segment/very-long-repository-segment-name"}, position=5)
        cut_entry = make_entry(cut_label, project="checkout", stored="legacy", position=1, digest="d-cut", stored_ref=cut_label)
        snap_cut = run_scope(req_url, [cut_entry])
        self.assertEqual(snap_cut.by_digest["d-cut"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
        self.assertTrue(snap_cut.by_digest["d-cut"].prefix_denial_only)
        self.assertTrue(snap_cut.by_digest["d-cut"].denial_only)
        self.assertEqual(snap_cut.permission_view.eligible_same, ())
        self.assertEqual(len(snap_cut.permission_view.denial_only), 1)

        # Linked-issue edge grants evidence same without moving cap spend; plan refSw collision holds denial-only.
        req_pr = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=10)
        issue_entry = make_entry(f"{REPO}#7", project="checkout", remotes={REPO}, position=2, digest="d-iss7", result="clean")
        plan_entry = make_entry("EX-7", project="checkout", position=1, digest="d-plan", result="findings")
        issue_match = issue_mod.LinkedIssueCompareResult(
            True, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED),
            issue_mod.LinkedIssueDiagnostic("linked_issue", "d-iss7", None, "same", "verified_linked_issue"),
        )
        plan_res = plan_mod.PlanRefSwitchResult(
            True, c.Identity(c.SameItem.UNRESOLVED, c.LabelConflict("checkout", "checkout")),
            plan_mod.PlanEdgeDiagnostic("plan_ref_switch", "d-plan", "plan_ref_switch", "unresolved", "refsw_collision"),
            plan_scope=plan_mod.PlanScope("EX-7", "checkout", "d-plan", SHA_B, SHA_H, SHA_H, (SHA_H,)),
        )
        snap_edges = run_scope(
            req_pr, [plan_entry, issue_entry],
            scope_mod.ScopeOptions(
                linked_issue_matches=MappingProxyType({"d-iss7": issue_match}),
                plan_refsw=plan_res,
                plan_scope_digests=frozenset({"d-plan"}),
            ),
        )
        self.assertEqual(snap_edges.by_digest["d-iss7"].outcome, scope_mod.ScopeOutcome.SAME)
        self.assertFalse(snap_edges.by_digest["d-iss7"].moves_cap_spend)
        self.assertEqual(snap_edges.count_view.lower_display_count, 0)
        self.assertEqual(snap_edges.by_digest["d-plan"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT)
        self.assertTrue(snap_edges.by_digest["d-plan"].denial_only)
        self.assertTrue(snap_edges.permission_view.has_controlling_hold)

    def test_scope_boundary_and_frozen_nested_outputs(self):
        req = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=5)
        e1 = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=1, digest="d-1")
        e2 = make_entry("#41", project="checkout", position=2, digest="d-2", current_decision="same")
        snap = run_scope(req, [e1, e2])

        # Boundary resolves via Comparison.resolve without re-deriving.
        self.assertEqual(
            c.Comparison(c.Request(req.row), c.Candidate(e1.row)).resolve(snap.boundary),
            c.Identity(c.SameItem.SAME, c.Reason.VERIFIED),
        )
        self.assertEqual(
            c.Comparison(c.Request(req.row), c.Candidate(e2.row)).resolve(snap.boundary),
            c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF),
        )
        # Unknown candidate fails closed to UNRESOLVED/MISSING_PROOF.
        unknown = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=9, digest="d-unknown")
        self.assertEqual(
            c.Comparison(c.Request(req.row), c.Candidate(unknown.row)).resolve(snap.boundary),
            c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF),
        )

        # Nested outputs are strictly immutable.
        self.assertIsInstance(snap.by_digest, MappingProxyType)
        self.assertIsInstance(snap.classifications, tuple)
        self.assertIsInstance(snap.mismatches, tuple)
        with self.assertRaises(TypeError):
            snap.by_digest["d-new"] = None  # type: ignore[index]
        with self.assertRaises(FrozenInstanceError):
            snap.count_view.possible_spend = 99  # type: ignore[misc]
        with self.assertRaises(FrozenInstanceError):
            snap.permission_view.has_controlling_hold = False  # type: ignore[misc]
        with self.assertRaises(FrozenInstanceError):
            snap.mismatches[0].reader = "mutated"  # type: ignore[misc]


class CountPermissionAndMismatchTests(unittest.TestCase):
    def test_count_view_amendment_dedup_no_uncertain_patch_credit_and_legacy_flag(self):
        req = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=10)
        r1 = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=1, digest="d-1",
                        run_id="run%2F1", patch_id="P1")
        r1_amend = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=2, digest="d-1a",
                              run_id="run%2F1", amendment_of="d-1", patch_id="P1")
        r_unc = make_entry("#41", project="checkout", position=3, digest="d-unc",
                           run_id="run-unc", patch_id="P1", legacy_scoped_hit=False)
        r2 = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=4, digest="d-2",
                        run_id="run-2", patch_id="P1")
        r_nocand = make_entry(f"{REPO}#99", project="checkout", remotes={REPO}, position=5, digest="d-99", run_id="run-99")

        snap = run_scope(req, [r1, r1_amend, r_unc, r2, r_nocand], scope_mod.ScopeOptions(spend_limit=2, round_counting="patch"))
        cv = snap.count_view
        # r1 + r1_amend dedup to 1; r2 shares patch P1 with r1 so lower_display_count == 1.
        self.assertEqual(cv.lower_display_count, 1)
        # r_unc has legacy_scoped_hit=False so legacy_scoped_count == 1.
        self.assertEqual(cv.legacy_scoped_count, 1)
        self.assertEqual(cv.legacy_scoped_unresolved_digests, ())
        # Conservative possible_spend charges r1 (+1), r_unc (+1, no patch credit & breaks adjacency), r2 (+1) => 3!
        self.assertEqual(cv.possible_spend, 3)
        self.assertEqual(cv.possible_unresolved_digests, ("d-unc",))
        self.assertTrue(cv.controlling)
        self.assertIn("possible_spend_at_limit", cv.controlling_reasons)
        self.assertFalse(cv.established_at_limit)

        # With legacy_scoped_hit=True on an unresolved candidate with different patch P2: legacy_scoped_count increases.
        r_unc_hit = make_entry("#41", project="checkout", position=3, digest="d-unc",
                               run_id="run-unc", patch_id="P2", legacy_scoped_hit=True)
        snap_hit = run_scope(req, [r1, r_unc_hit, r2], scope_mod.ScopeOptions(spend_limit=2, round_counting="patch"))
        self.assertEqual(snap_hit.count_view.lower_display_count, 1)
        self.assertEqual(snap_hit.count_view.legacy_scoped_count, 3)
        self.assertEqual(snap_hit.count_view.possible_spend, 3)
        self.assertEqual(snap_hit.count_view.legacy_scoped_unresolved_digests, ("d-unc",))

    def test_b1_unresolved_slot_not_hidden_by_same_amendment_or_shared_run_id(self):
        req = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=10)
        for mode, amend_of in (("amendment_of", "d-1"), ("shared_run_id", None)):
            with self.subTest(mode=mode):
                r1 = make_entry("#41", project="checkout", position=1, digest="d-1", run_id="run-1", patch_id="P1")
                r1_same = make_entry(
                    f"{REPO}#41", project="checkout", remotes={REPO}, position=2, digest="d-1a",
                    run_id="run-1", amendment_of=amend_of, patch_id="P1", result="clean", eligible_review=True,
                )
                r2 = make_entry(
                    f"{REPO}#41", project="checkout", remotes={REPO}, position=3, digest="d-2",
                    run_id="run-2", patch_id="P2", result="clean", eligible_review=True,
                )
                snap = run_scope(req, [r1, r1_same, r2], scope_mod.ScopeOptions(spend_limit=2, round_counting="patch"))
                self.assertEqual(snap.count_view.possible_spend, 2)
                self.assertTrue(snap.count_view.controlling)
                self.assertEqual(snap.count_view.possible_unresolved_digests, ("d-1",))
                self.assertEqual([x.entry.digest for x in snap.permission_view.eligible_same], ["d-2"])
                self.assertEqual([x.entry.digest for x in snap.permission_view.blocking_unresolved], ["d-1"])
                self.assertEqual(snap.permission_view.advisory_unresolved, ())
                self.assertTrue(snap.permission_view.has_controlling_hold)
                self.assertFalse(snap.permission_view.can_grant)

    def test_b4_r24_repo_name_history_blocks_unrelated_projects_short_circuit(self):
        req = make_req("forge.example/team/beta#41", project="beta",
                       remotes={"forge.example/team/beta"}, position=10)
        cand = make_entry("forge.example/team/alpha#41", project="alpha",
                          remotes={"forge.example/team/alpha"}, position=1, digest="d-a")
        # With R2-4 Repo-name history locality -> UNRESOLVED_LABEL_CONFLICT (not DISTINCT).
        ev_hist = loc_mod.LocalityEvidence(declared_repo_history=frozenset({"alpha"}))
        snap_hist = run_scope(req, [cand], scope_mod.ScopeOptions(locality_evidence=ev_hist))
        res_hist = snap_hist.by_digest["d-a"]
        self.assertEqual(res_hist.outcome, scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT)
        self.assertTrue(res_hist.denial_only)
        self.assertEqual(res_hist.failed_component, "locality")
        self.assertTrue(snap_hist.permission_view.has_controlling_hold)
        self.assertFalse(snap_hist.permission_view.can_grant)

        # Control without declared_repo_history -> OUTSIDE_NO_LOCALITY (independent budgets).
        snap_indep = run_scope(req, [cand], scope_mod.ScopeOptions(locality_evidence=loc_mod.LocalityEvidence()))
        self.assertEqual(snap_indep.by_digest["d-a"].outcome, scope_mod.ScopeOutcome.OUTSIDE_NO_LOCALITY)
        self.assertFalse(snap_indep.by_digest["d-a"].is_candidate)

    def test_nits_mismatch_no_candidate_and_boundary_and_duplicate_digest_fail_closed(self):
        # Nit 1: current_decision="no_candidate" on NO_CANDIDATE must not emit a bogus mismatch.
        req = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=10)
        nc = make_entry(f"{REPO}#99", project="checkout", remotes={REPO}, position=1, digest="d-nc",
                        current_decision="no_candidate")
        nc_dist = make_entry(f"{REPO}#98", project="checkout", remotes={REPO}, position=2, digest="d-nc2",
                             current_decision="distinct")
        snap_nc = run_scope(req, [nc, nc_dist])
        self.assertEqual(snap_nc.mismatches, ())

        # Nit 2: ScopeBoundary._by_row_key fails closed to UNRESOLVED on conflicting duplicate Row keys.
        shared_row = derive_row(f"{REPO}#41", project="checkout", remotes={REPO}, position=1, digest=None)
        row_no_digest = c.Row(shared_row.project, shared_row.keys, derivation=c.Derivation(
            c.Valid("checkout", c.Source("stored", 1, None)),
            shared_row.derivation.namespace, shared_row.derivation.authority, shared_row.derivation.path,
            c.Valid("41", c.Source("stored", 1, None)),
            c.Valid("pr", c.Source("fetch", 1, None)),
            c.Failed(c.DerivationFailure.MISSING, c.Source("stored", 1, None)),
            shared_row.derivation.witnesses,
        ))
        c1 = scope_mod.RowClassification(
            scope_mod.ScopeEntry(row=row_no_digest, position=1, digest="d-7a"),
            scope_mod.ScopeOutcome.SAME, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED), True,
        )
        c2 = scope_mod.RowClassification(
            scope_mod.ScopeEntry(row=row_no_digest, position=2, digest="d-7b"),
            scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT,
            c.Identity(c.SameItem.UNRESOLVED, c.LabelConflict("checkout", "other")), True,
        )
        boundary = scope_mod.ScopeBoundary(c, req.row, (c1, c2))
        self.assertEqual(
            c.Comparison(c.Request(req.row), c.Candidate(row_no_digest)).resolve(boundary),
            c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF),
        )

        # Nit 3: duplicate identical digest with conflicting classifications fails closed in by_digest & boundary.
        dup_same = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=1, digest="dup-d")
        dup_unres = make_entry("#41", project="checkout", position=2, digest="dup-d")
        snap_dup = run_scope(req, [dup_same, dup_unres])
        self.assertEqual(len(snap_dup.classifications), 2)
        self.assertEqual(snap_dup.by_digest["dup-d"].identity.relation, c.SameItem.UNRESOLVED)
        self.assertEqual(
            c.Comparison(c.Request(req.row), c.Candidate(dup_same.row)).resolve(snap_dup.boundary).relation,
            c.SameItem.UNRESOLVED,
        )

    def test_permission_view_foreign_clean_never_clears_blocker_and_integrates_with_gate_core(self):
        req = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=10)
        unres_blocker = make_entry("#41", project="checkout", position=1, digest="d-blk", is_blocking=True)
        same_clean = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=2, digest="d-clean",
                                result="clean", eligible_review=True)
        foreign_clean = make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=3, digest="d-fclean",
                                   result="clean", is_foreign_clean=True)

        snap = run_scope(req, [unres_blocker, same_clean, foreign_clean], scope_mod.ScopeOptions(spend_limit=5))
        pv = snap.permission_view
        self.assertEqual([x.entry.digest for x in pv.eligible_same], ["d-clean"])
        self.assertEqual([x.entry.digest for x in pv.blocking_unresolved], ["d-blk"])
        self.assertEqual([x.entry.digest for x in pv.controlling_ambiguities], ["d-blk"])
        self.assertTrue(pv.has_controlling_hold)
        self.assertFalse(pv.can_grant)

        # Plug controlling_identities into orch_gate_core.evaluate_gate + combine: holds before _outstanding!
        obs = c.GateObservation(
            spend=c.Spend(snap.count_view.lower_display_count, snap.count_view.spend_limit),
            family="fam-a", eligible_families=("fam-a",), findings=(), checkout="checkout", remote=REPO,
            coverage=c.Verified(), external=c.Verified(), controlling=pv.controlling_identities,
        )
        decision = gate_core.combine(gate_core.evaluate_gate(c.Operation.LAND, obs))
        self.assertIsInstance(decision, c.GateHold)
        self.assertEqual(decision.failure, c.GateFailure.IDENTITY)

    def test_shadow_mismatch_sanitization_rejects_raw_transport_credentials_query_and_paths(self):
        unsafe_inputs = (
            "https://user:pass@forge.example/a/b/pull/1?token=secret",
            "ssh://git@forge.example/team/repo#41",
            "git@forge.example:team/repo#41",
            "failed at /home/alice/private/repo/file.py",
            "failed at /tmp/secret-worktree/ledger.jsonl",
            "query ?access_token=abc123",
            "private_token=xyz",
            "line1\nline2",
            "path=/home/alice/private/repo/file.py",
            "dir=/tmp/secret-worktree",
            "failed at /root/.ssh/config",
            "failed at /opt/internal/repo",
            "password=supersecret",
            "api_key=sk_live_123",
            "file:../secret/ledger.jsonl",
            "url=pull/41#discussion_r999",
            "bearer eyJhbGciOiJIUzI1NiJ9",
            "Authorization: Bearer secret123",
            "api-key=sk_live_123",
            "x-api-key=abc",
            "secret: mysecret",
            "password: mypass",
            "token: abc",
            "foo%2Fbar",
            "foo%2fbar",
            "[/home/alice/repo]",
            "{/home/alice/repo}",
            "foo=/usr/local/secret",
            r"\\server\share\file",
            "auth: abc",
            "my-auth: abc",
        )
        for bad in unsafe_inputs:
            with self.subTest(bad=bad):
                self.assertFalse(views_mod.is_safe_summary(bad))
                with self.assertRaises(ValueError):
                    views_mod.ShadowMismatch("cap", "d-1", "authority", "same", "unresolved", bad)
                rec = views_mod.record_mismatch(
                    reader="cap", digest="d-1", failed_component="numbering_domain",
                    current_decision="same", shadow_decision="unresolved", summary=bad,
                )
                self.assertEqual(rec.failed_component, "kind")
                self.assertTrue(views_mod.is_safe_summary(rec.safe_summary))
                self.assertEqual(rec.to_dict()["digest"], "d-1")

        safe_summaries = (
            "shadow mismatch",
            "current=same shadow=unresolved component=authority",
            "authority: unverified",
            "authority: mismatch",
            "auth_mismatch",
            "preauth: ok",
            "unresolved_missing_proof: unverified",
            "unresolved_label_conflict: label_conflict_with_locality",
            "same: verified_same",
        )
        for good in safe_summaries:
            with self.subTest(good=good):
                self.assertTrue(views_mod.is_safe_summary(good))
                rec = views_mod.record_mismatch(
                    reader="cap", digest="d-1", failed_component="authority",
                    current_decision="same", shadow_decision="unresolved", summary=good,
                )
                self.assertEqual(rec.safe_summary, good)

    def test_r3_1_summary_sanitization_is_linear_time_on_adversarial_inputs(self):
        # Put 2,400-byte token- first so quadratic/cubic backtracking fails fast before 10KB+ inputs.
        payloads = (
            ("token-*400", "token-" * 400),
            ("token-*2000", "token-" * 2000),
            ("a-*5000", "a-" * 5000),
            ("a.*5000", "a." * 5000),
            ("token_*2000", "token_" * 2000),
            ("a*20000", "a" * 20000),
        )
        for label, payload in payloads:
            t0 = time.perf_counter()
            out = views_mod.sanitize_summary(payload)
            elapsed = time.perf_counter() - t0
            self.assertLess(elapsed, 0.5, f"{label} took {elapsed:.3f}s")
            self.assertTrue(views_mod.is_safe_summary(out))


class SeededScopePropertyTests(unittest.TestCase):
    def test_seeded_order_independence_no_transitive_closure_and_count_monotonicity(self):
        rng = random.Random(SEED)
        # No transitive closure of weak spellings: A shares #41 with B, B shares EX-7 with C -> C is NO_CANDIDATE.
        req_a = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=10)
        row_b_raw = {"repo": "checkout", "ref": "EX-7", "ref_identity": {"version": 1, "kind": "unverified", "item_id": "41", "claim": "EX-7"}}
        row_b = orch._sibling_module("orch_gate_identity_sources").derive(
            c, row_b_raw, lambda: orch._refs._decode(orch, row_b_raw), orch._clean_ref, position=1, digest="d-b",
        )
        entry_b = scope_mod.ScopeEntry(row=row_b, position=1, digest="d-b")
        entry_c = make_entry("EX-7", project="checkout", position=2, digest="d-c")
        snap_nt = run_scope(req_a, [entry_b, entry_c])
        self.assertEqual(snap_nt.by_digest["d-b"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_CONTRADICTORY)
        self.assertEqual(snap_nt.by_digest["d-c"].outcome, scope_mod.ScopeOutcome.NO_CANDIDATE)

        # Oversized 36-digit and padded digit tokens discovered without int() conversion.
        padded = "0" * 34 + "41"
        huge = "9" * 40
        e_pad = make_entry(f"forge.example./test/checkout#{padded}", project="checkout", position=1, digest="d-pad")
        e_huge = make_entry(f"{REPO}#{huge}", project="checkout", position=2, digest="d-huge")
        snap_big = run_scope(req_a, [e_pad, e_huge])
        self.assertEqual(snap_big.by_digest["d-pad"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
        self.assertEqual(snap_big.by_digest["d-huge"].outcome, scope_mod.ScopeOutcome.NO_CANDIDATE)

        # Randomized shuffles across 40 trials verify order independence & spend monotonicity.
        for trial in range(40):
            req = make_req(f"{REPO}#41", project="checkout", remotes={REPO}, position=100)
            pool = []
            for idx in range(1, 10):
                kind_pick = rng.choice(("same", "unres", "diff", "outside", "nocand"))
                patch = rng.choice(("P1", "P2", None))
                legacy_hit = rng.choice((True, False))
                digest = f"d-{trial}-{idx}"
                if kind_pick == "same":
                    pool.append(make_entry(f"{REPO}#41", project="checkout", remotes={REPO}, position=idx,
                                           digest=digest, run_id=f"r-{idx}", patch_id=patch))
                elif kind_pick == "unres":
                    pool.append(make_entry("#41", project="checkout", position=idx, digest=digest,
                                           run_id=f"r-{idx}", patch_id=patch, legacy_scoped_hit=legacy_hit))
                elif kind_pick == "diff":
                    pool.append(make_entry(f"{OTHER_HOST}#41", project="checkout", remotes={OTHER_HOST}, position=idx,
                                           digest=digest, run_id=f"r-{idx}", patch_id=patch))
                elif kind_pick == "outside":
                    pool.append(make_entry(f"{REPO}#41", project="foreign", remotes={REPO}, position=idx,
                                           digest=digest, run_id=f"r-{idx}", patch_id=patch))
                else:
                    pool.append(make_entry(f"{REPO}#99", project="checkout", remotes={REPO}, position=idx,
                                           digest=digest, run_id=f"r-{idx}", patch_id=patch))
            base_snap = run_scope(req, pool, scope_mod.ScopeOptions(spend_limit=2, round_counting="patch"))
            cv = base_snap.count_view
            self.assertGreaterEqual(cv.possible_spend, cv.legacy_scoped_count)
            self.assertGreaterEqual(cv.legacy_scoped_count, cv.lower_display_count)

            shuffled = list(pool)
            rng.shuffle(shuffled)
            shuf_snap = run_scope(req, shuffled, scope_mod.ScopeOptions(spend_limit=2, round_counting="patch"))
            self.assertEqual(
                {d: r.outcome for d, r in base_snap.by_digest.items()},
                {d: r.outcome for d, r in shuf_snap.by_digest.items()},
            )
            self.assertEqual(base_snap.count_view, shuf_snap.count_view)
            self.assertEqual(
                [x.entry.digest for x in base_snap.permission_view.eligible_same],
                [x.entry.digest for x in shuf_snap.permission_view.eligible_same],
            )
            self.assertEqual(
                [x.entry.digest for x in base_snap.permission_view.blocking_unresolved],
                [x.entry.digest for x in shuf_snap.permission_view.blocking_unresolved],
            )


if __name__ == "__main__":
    unittest.main()
