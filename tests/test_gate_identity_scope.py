"""Unit and property tests for shadow scope projection, CountView, PermissionView, and closed-template mismatches."""

import ast
from dataclasses import FrozenInstanceError, replace
import itertools
from pathlib import Path
import random
import time
from types import MappingProxyType
import unittest
from unittest.mock import patch

from tests._orch_test_support import orch
from tools import repo_gate_imports

c = orch._sibling_module("orch_gate_contract")
kind_mod = orch._sibling_module("orch_gate_identity_kind")
pre_mod = orch._sibling_module("orch_gate_identity_preflight")
loc_mod = orch._sibling_module("orch_gate_identity_locality")
moves_mod = orch._sibling_module("orch_gate_identity_moves")
edges_mod = orch._sibling_module("orch_gate_identity_edges")
plan_mod = orch._sibling_module("orch_gate_identity_plan_edges")
issue_mod = orch._sibling_module("orch_gate_identity_issue_edges")
runs_mod = orch._sibling_module("orch_gate_identity_runs")
scope_mod = orch._sibling_module("orch_gate_identity_scope")
views_mod = orch._sibling_module("orch_gate_identity_views")

SCRIPTS = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts"
MODULES = scope_mod.ScopeModules(c, kind_mod, loc_mod, moves_mod, edges_mod, plan_mod, issue_mod, runs_mod, views_mod)

REPO_A = "forge.example/team/alpha"
REPO_B = "forge.example/team/beta"
REPO_REN = "forge.example/team/alpha-core"
REPO_IND = "independent.example/team/alpha"
GITHUB = "github.com/team/example"
GITLAB = "gitlab.example/g/r"
SHA_B = "5a1d0a29b397bb477ce3ddd313112ac7cf0fc792"
SHA_H = "8b2baffcf985433d537d542586eebc51d4c7d637"
SHA_F = "55575566e0fa49798859754afd4abe823ef4d36c"
SEED = 91008


def derive_row(raw, *, project="checkout", stored="stored", remotes=(), position=None, digest=None, stored_ref=None):
    row = {"repo": project, "ref": stored_ref if stored_ref is not None else (
        raw if stored == "stored" and "/" in raw and "#" in raw and "://" not in raw else orch._clean_ref(raw)
    )}
    if stored != "legacy":
        row["ref_identity"] = orch._refs.resolve_ref(orch, raw, project, remotes)
    return orch._refs.source_row(
        orch, row, raw=raw if stored == "input" else None, position=position, digest=digest,
    )


def make_entry(raw, *, digest, pos=0, project="checkout", stored="stored", remotes=(), **kwargs):
    row = derive_row(raw, project=project, stored=stored, remotes=remotes, position=pos, digest=digest)
    return scope_mod.ScopeEntry(row=row, position=pos, digest=digest, project=project, raw_ref=raw, **kwargs)


class ScopePurityAndZeroActiveRefTests(unittest.TestCase):
    def test_pure_modules_pass_gate_import_ast_purity_and_zero_int_calls(self):
        for name in ("orch_gate_identity_scope", "orch_gate_identity_views"):
            path = Path(name + ".py")
            source = (SCRIPTS / path).read_text(encoding="utf-8")
            self.assertLess(len(source.splitlines()), 800, name)
            tree = ast.parse(source, filename=str(path), feature_version=(3, 10))
            for role in ("contract", "rule", "core"):
                viols = [
                    (line, offender, edit)
                    for line, offender, edit, _ in repo_gate_imports._inspect_module(tree, path, role, {name: path})
                    if edit
                ]
                self.assertEqual(viols, [], (name, role))
            int_calls = [
                n.lineno for n in ast.walk(tree)
                if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "int"
            ]
            self.assertEqual(int_calls, [], name)
            if name == "orch_gate_identity_views":
                re_imports = [
                    n.lineno for n in ast.walk(tree)
                    if (isinstance(n, ast.Import) and any(a.name == "re" for a in n.names))
                    or (isinstance(n, ast.ImportFrom) and n.module == "re")
                ]
                self.assertEqual(re_imports, [], "views must not use regexes")

    def test_zero_active_admission_references(self):
        new_modules = ("orch_gate_identity_scope", "orch_gate_identity_views", "orch_identity_scope_io")
        # In PR 4a (shadow routing), only the single shadow-routing adapter bridges active readers to Scope.
        allowed_files = {f"{name}.py" for name in new_modules} | {"orch_identity_shadow_router.py"}
        for py_file in sorted(SCRIPTS.glob("*.py")):
            if py_file.name in allowed_files:
                continue
            text = py_file.read_text(encoding="utf-8")
            for mod_name in new_modules:
                self.assertNotIn(mod_name, text, f"active file {py_file.name} references {mod_name}")


class ImmutabilityTests(unittest.TestCase):
    def test_request_entry_options_and_snapshot_freeze_mutable_containers(self):
        row = derive_row(f"{REPO_A}#41", project="alpha", stored="input", remotes={REPO_A})
        req_commits, req_extra = [SHA_B], {"k": [1, {"nested": True}]}
        req = scope_mod.ScopeRequest(row=row, raw_ref=f"{REPO_A}#41", project="alpha", commits=req_commits, extra=req_extra)
        req_commits.append(SHA_H)
        req_extra["k"].append(2)
        self.assertEqual((req.commits, isinstance(req.extra, MappingProxyType), req.extra["k"][0]), ((SHA_B,), True, 1))
        with self.assertRaises(FrozenInstanceError):
            req.project = "mutated"
        with self.assertRaises(TypeError):
            req.extra["x"] = 1
        e_commits, e_meta = [SHA_B], {"a": [SHA_H]}
        entry = scope_mod.ScopeEntry(row=row, position=0, digest="d1", project="alpha", commits=e_commits, metadata=e_meta)
        e_commits.clear()
        e_meta["a"].clear()
        self.assertEqual((entry.commits, isinstance(entry.metadata, MappingProxyType), entry.metadata["a"]), ((SHA_B,), True, (SHA_H,)))
        with self.assertRaises(TypeError):
            entry.metadata["b"] = 2
        aliases, remotes, cur = {"old": "alpha"}, [REPO_A], {"d1": "same"}
        opts = scope_mod.ScopeOptions(aliases=aliases, effective_fetch_remotes=remotes, independent_local_namespaces={("a", "b")}, current_decisions=cur)
        aliases["new"], cur["d2"] = "beta", "distinct"
        remotes.append(REPO_B)
        self.assertEqual((dict(opts.aliases), opts.effective_fetch_remotes, isinstance(opts.independent_local_namespaces, frozenset)), ({"old": "alpha"}, (REPO_A,), True))
        with self.assertRaises(TypeError):
            opts.aliases["x"] = "y"
        snap = scope_mod.project_scope(MODULES, req, [entry], opts)
        self.assertEqual((isinstance(snap.by_digest, MappingProxyType), isinstance(snap.items, tuple)), (True, True))
        with self.assertRaises(TypeError):
            snap.by_digest["d9"] = snap.items[0]


class DecisionOrderNineRowMatrixTests(unittest.TestCase):
    def test_row1_no_candidate_and_partial_direct_stays_unresolved(self):
        req_row = derive_row(f"{REPO_A}#42", project="alpha", stored="input", remotes={REPO_A})
        full_other = make_entry(f"{REPO_A}#5", digest="d-full", pos=0, project="alpha", remotes={REPO_A})
        partial_other = make_entry("041", digest="d-part", pos=1, project="alpha", stored="legacy")
        snap = scope_mod.project_scope(MODULES, scope_mod.ScopeRequest(req_row, f"{REPO_A}#42", project="alpha"), (full_other, partial_other))
        self.assertEqual(snap.items[0].outcome, scope_mod.ScopeOutcome.NO_CANDIDATE)
        self.assertEqual(snap.items[1].outcome, scope_mod.ScopeOutcome.NO_CANDIDATE)
        self.assertEqual(snap.candidates, ())
        # Direct comparison via ScopeBoundary: complete disjoint -> DISTINCT; partial disjoint -> UNRESOLVED
        boundary = scope_mod.ScopeBoundary(snap, MODULES)
        self.assertEqual(c.Comparison(c.Request(req_row), c.Candidate(full_other.row)).resolve(boundary), c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT))
        self.assertEqual(c.Comparison(c.Request(req_row), c.Candidate(partial_other.row)).resolve(boundary), c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF))

    def test_row2_unlike_labels_without_locality_exits_outside(self):
        req = scope_mod.ScopeRequest(derive_row(f"{REPO_B}#41", project="beta", stored="input", remotes={REPO_B}), f"{REPO_B}#41", project="beta")
        cand = make_entry(f"{REPO_A}#41", digest="d1", project="alpha", remotes={REPO_A})
        snap = scope_mod.project_scope(MODULES, req, (cand,))
        self.assertEqual(snap.items[0].outcome, scope_mod.ScopeOutcome.OUTSIDE_NO_LOCALITY)
        self.assertFalse(snap.items[0].candidate)
        self.assertEqual(snap.candidates, ())
        cv = views_mod.build_count_view(snap, runs_mod=runs_mod)
        self.assertEqual((cv.same_count, cv.lower_display_count, cv.possible_spend), (0, 0, 0))

    def test_row3_complete_forge_distinct_authority_r25_and_split_kinds(self):
        # Independent authority under same label & number -> DISTINCT
        req = scope_mod.ScopeRequest(derive_row(f"{REPO_A}#41", project="alpha", stored="input", remotes={REPO_A}), f"{REPO_A}#41", project="alpha")
        ind = make_entry(f"{REPO_IND}#41", digest="d-ind", project="alpha", remotes={REPO_IND})
        snap = scope_mod.project_scope(MODULES, req, (ind,))
        self.assertEqual(snap.items[0].outcome, scope_mod.ScopeOutcome.DISTINCT)
        self.assertEqual(snap.items[0].identity, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT))

        # R2-5 two simultaneous effective fetch remotes -> DISTINCT
        req_ren = scope_mod.ScopeRequest(derive_row(f"{REPO_REN}#41", project="alpha", stored="input", remotes={REPO_REN}), f"{REPO_REN}#41", project="alpha")
        old_ep = make_entry(f"{REPO_A}#41", digest="d-old", project="alpha", remotes={REPO_A})
        opts_r25 = scope_mod.ScopeOptions(effective_fetch_remotes=(REPO_A, REPO_REN))
        snap_r25 = scope_mod.project_scope(MODULES, req_ren, (old_ep,), opts_r25)
        self.assertEqual(snap_r25.items[0].outcome, scope_mod.ScopeOutcome.DISTINCT)

        # Split numbering opposite kinds -> DISTINCT; unknown domain -> UNRESOLVED
        req_mr = scope_mod.ScopeRequest(derive_row(f"https://{GITLAB}/-/merge_requests/7", project="gl", stored="input", remotes={GITLAB}), f"https://{GITLAB}/-/merge_requests/7", project="gl")
        cand_iss = make_entry(f"https://{GITLAB}/issues/7", digest="d-iss", project="gl", remotes={GITLAB})
        snap_split = scope_mod.project_scope(MODULES, req_mr, (cand_iss,), scope_mod.ScopeOptions(proven_domain=kind_mod.NumberingDomain.SPLIT))
        self.assertEqual(snap_split.items[0].outcome, scope_mod.ScopeOutcome.DISTINCT)
        snap_unk = scope_mod.project_scope(MODULES, req_mr, (cand_iss,))
        self.assertEqual(snap_unk.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)

    def test_row4_local_distinct_namespaces_and_lossy_collision_stays_unresolved(self):
        req_ex = scope_mod.ScopeRequest(derive_row("EX-7", project="beta", stored="input"), "EX-7", project="beta")
        cand_ex = make_entry("EX-7", digest="d-ex", project="alpha", commits=(SHA_B,))
        ev = loc_mod.LocalityEvidence(present_commits=frozenset({SHA_B}))
        # Independent namespace proof -> DISTINCT
        snap_sep = scope_mod.project_scope(MODULES, req_ex, (cand_ex,), scope_mod.ScopeOptions(locality_evidence=ev, independent_local_namespaces={("alpha", "beta")}))
        self.assertEqual(snap_sep.items[0].outcome, scope_mod.ScopeOutcome.DISTINCT)
        # Without independent namespace proof -> Row 6 label conflict
        snap_col = scope_mod.project_scope(MODULES, req_ex, (cand_ex,), scope_mod.ScopeOptions(locality_evidence=ev))
        self.assertEqual(snap_col.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT)

        # Lossy collision feature/login vs feature-login -> Row 9 unresolved
        req_slash = scope_mod.ScopeRequest(derive_row("feature/login", project="p", stored="input"), "feature/login", project="p")
        cand_dash = make_entry("feature-login", digest="d-dash", project="p")
        snap_lossy = scope_mod.project_scope(MODULES, req_slash, (cand_dash,))
        self.assertEqual(snap_lossy.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)

    def test_row5_missing_project_and_h4_ordinary_manual_resolution(self):
        req_row = derive_row("EX-7", project=None, stored="input")
        cand = make_entry("EX-7", digest="abcd1234", project="checkout", base=SHA_B, head=SHA_H, lineage_verified=True, eligible_review=True)
        ev = loc_mod.LocalityEvidence(authoritative_projects=("checkout",))
        # Not manual -> MISSING_PROJECT with verified_candidates only
        snap_miss = scope_mod.project_scope(MODULES, scope_mod.ScopeRequest(req_row, "EX-7", project=None), (cand,), scope_mod.ScopeOptions(locality_evidence=ev))
        self.assertEqual(snap_miss.items[0].outcome, scope_mod.ScopeOutcome.MISSING_PROJECT)
        self.assertEqual(snap_miss.items[0].identity.verified_candidates, ("checkout",))
        # H4 with require_implementation=True MUST stay unresolved without affirmative implementation evidence
        req_man = scope_mod.ScopeRequest(req_row, "EX-7", project=None, supplied_base=SHA_B, supplied_head=SHA_H, is_unnamed_manual_land_or_plan=True, require_implementation=True)
        for bad_meta in ({}, {"matching_implementation": False}, {"matching_implementation": "false"}, {"matching_implementation": "0"}, {"matching_implementation": "true"}, {"matching_implementation": 1}, {"matching_implementation": None}):
            row_no_impl = make_entry("EX-7", digest="abcd1234", project="checkout", base=SHA_B, head=SHA_H, lineage_verified=True, eligible_review=True, metadata=bad_meta)
            snap_no_impl = scope_mod.project_scope(MODULES, req_man, (row_no_impl,), scope_mod.ScopeOptions(locality_evidence=ev))
            self.assertIsNone(snap_no_impl.resolved_project)
            self.assertEqual(snap_no_impl.items[0].outcome, scope_mod.ScopeOutcome.MISSING_PROJECT)
        # Affirmative matching_implementation=True, matching implementation row, or require_implementation=False -> resolves
        cand_yes = make_entry("EX-7", digest="abcd1234", project="checkout", base=SHA_B, head=SHA_H, lineage_verified=True, eligible_review=True, metadata={"matching_implementation": True})
        snap_yes = scope_mod.project_scope(MODULES, req_man, (cand_yes,), scope_mod.ScopeOptions(locality_evidence=ev))
        self.assertEqual((snap_yes.resolved_project, snap_yes.items[0].outcome), ("checkout", scope_mod.ScopeOutcome.SAME))
        impl = make_entry("EX-7", digest="abcd0000", pos=0, project="checkout", event="implementation", base=SHA_B, head=SHA_H, lineage_verified=True)
        snap_impl = scope_mod.project_scope(MODULES, req_man, (impl, cand), scope_mod.ScopeOptions(locality_evidence=ev))
        self.assertEqual((snap_impl.resolved_project, snap_impl.items[1].outcome), ("checkout", scope_mod.ScopeOutcome.SAME))
        req_opt = scope_mod.ScopeRequest(req_row, "EX-7", project=None, supplied_base=SHA_B, supplied_head=SHA_H, is_unnamed_manual_land_or_plan=True, require_implementation=False)
        snap_opt = scope_mod.project_scope(MODULES, req_opt, (cand,), scope_mod.ScopeOptions(locality_evidence=ev))
        self.assertEqual((snap_opt.resolved_project, snap_opt.items[0].outcome), ("checkout", scope_mod.ScopeOutcome.SAME))

    def test_row6_plan_refsw_collision_and_verified_binding(self):
        req = scope_mod.ScopeRequest(
            derive_row(f"{REPO_A}#41", project="checkout", stored="input", remotes={REPO_A}),
            f"{REPO_A}#41", project="checkout", supplied_base=SHA_B, supplied_head=SHA_F,
        )
        scope_e = make_entry("EX-7", digest="d-scope", pos=0, project="checkout", event="implementation", base=SHA_B, head=SHA_H)
        rev_e = make_entry("EX-7", digest="d-rev", pos=1, project="checkout", event="review-round", base=SHA_B, head=SHA_H)
        lineage = ((SHA_B, SHA_H), (SHA_H, SHA_F))
        snap_col = scope_mod.project_scope(MODULES, req, (scope_e, rev_e), scope_mod.ScopeOptions(plan_lineage=lineage))
        self.assertEqual(snap_col.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT)
        self.assertEqual(snap_col.items[0].edge_kind, "plan_ref_switch")
        self.assertTrue(snap_col.items[0].denial_only)
        # Explicit verified plan binding -> SAME
        binding = plan_mod.PlanChangeBinding("d-scope", "checkout", SHA_B, SHA_F, f"{REPO_A}#41", "EX-7", verified_target_proof=True)
        snap_ok = scope_mod.project_scope(MODULES, req, (scope_e, rev_e), scope_mod.ScopeOptions(plan_lineage=lineage, plan_binding=binding))
        self.assertEqual(snap_ok.items[0].outcome, scope_mod.ScopeOutcome.SAME)
        self.assertEqual(snap_ok.items[1].outcome, scope_mod.ScopeOutcome.SAME)

    def test_row7_move_hold_and_row8_verified_transfer_and_shorthand(self):
        req = scope_mod.ScopeRequest(derive_row(f"{REPO_REN}#41", project="alpha", stored="input", remotes={REPO_REN}), f"{REPO_REN}#41", project="alpha")
        old = make_entry(f"{REPO_A}#41", digest="d-old", project="alpha", remotes={REPO_A})
        snap_hold = scope_mod.project_scope(MODULES, req, (old,))
        self.assertEqual(snap_hold.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MOVE_HOLD)
        self.assertIsNotNone(snap_hold.items[0].move_hold)
        self.assertEqual(snap_hold.items[0].move_hold.yaml_entry, f'"{REPO_A}": "{REPO_REN}"')
        # Apply verified base transfer -> Row 8 SAME (including validated shorthand!)
        tx = moves_mod.validate_repo_transfers({REPO_A: REPO_REN})
        snap_same = scope_mod.project_scope(MODULES, req, (old,), scope_mod.ScopeOptions(transfers=tx))
        self.assertEqual(snap_same.items[0].outcome, scope_mod.ScopeOutcome.SAME)
        self.assertEqual(snap_same.items[0].reason_code, "verified_transfer")

    def test_row9_prefix_only_and_contradictory_cohort(self):
        long_url = f"https://{REPO_A}/pull/41"
        pref64 = (orch._clean_ref(long_url) + "-x" * 40)[:64]
        req_row = derive_row(long_url, project="alpha", stored="input", remotes={REPO_A})
        # Cut legacy row whose 64-char prefix matches generated prefix -> denial only UNRESOLVED
        cut_src = c.Source("stored", 0, "d-cut")
        trunc = c.Failed(c.DerivationFailure.TRUNCATED, cut_src)
        cut_row = c.Row(
            "alpha", (f"prefix:{pref64[:12]}",),
            derivation=c.Derivation(
                c.Valid("alpha", c.Source("legacy", 0, "d-cut")), trunc, trunc, trunc, trunc, trunc,
                c.Failed(c.DerivationFailure.MISSING, c.Source("legacy", 0, "d-cut")), (),
            ),
        )
        cut_entry = scope_mod.ScopeEntry(row=cut_row, position=0, digest="d-cut", project="alpha")
        snap = scope_mod.project_scope(MODULES, scope_mod.ScopeRequest(req_row, long_url, project="alpha"), (cut_entry,))
        self.assertEqual(snap.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
        self.assertTrue(snap.items[0].denial_only)
        pv = views_mod.build_permission_view(snap, runs_mod=runs_mod)
        self.assertEqual(pv.eligible_same, ())
        self.assertEqual(len(pv.denial_only), 1)

    def test_scoped_owner_edge_linked_issue_d1a_and_no_transitive_closure(self):
        # Owner legacy_item_refs edge: valid approval_ref -> SAME; harness override -> UNRESOLVED_CONTRADICTORY
        req = scope_mod.ScopeRequest(
            derive_row(f"{REPO_A}#41", project="alpha", stored="input", remotes={REPO_A}, position=2),
            f"{REPO_A}#41", project="alpha", supplied_base=SHA_B, supplied_head=SHA_H, target=f"{REPO_A}#41",
        )
        legacy_row = make_entry("PR-41", digest="d-leg", pos=0, project="alpha", stored="legacy", base=SHA_B, head=SHA_H)
        val_ok = edges_mod.validate_legacy_item_refs_map({f"{REPO_A}#41": {"repo": "alpha", "ref": "PR-41"}})
        snap_own = scope_mod.project_scope(MODULES, req, (legacy_row,), scope_mod.ScopeOptions(owner_validation=val_ok, owner_consumer="approval_ref"))
        self.assertEqual(snap_own.items[0].outcome, scope_mod.ScopeOutcome.SAME)
        self.assertEqual(snap_own.items[0].edge_kind, "owner_legacy_ref")
        followup = scope_mod.project_scope(
            MODULES, req, (legacy_row,), scope_mod.ScopeOptions(owner_validation=val_ok, owner_consumer="followup"),
        )
        self.assertTrue(followup.owner_match.matched)
        self.assertNotEqual(followup.items[0].edge_kind, "owner_legacy_ref")
        val_bad = edges_mod.validate_legacy_item_refs_map({}, harness_override=True)
        snap_bad = scope_mod.project_scope(MODULES, req, (legacy_row,), scope_mod.ScopeOptions(owner_validation=val_bad, owner_consumer="approval_ref"))
        self.assertEqual(snap_bad.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_CONTRADICTORY)

        # Linked-issue edge: unique live link + impl/review -> SAME; blocker on linked issue -> UNRESOLVED denial
        impl_i = make_entry(f"https://{REPO_A}/issues/99", digest="d-ii", pos=0, project="alpha", event="implementation", remotes={REPO_A}, base=SHA_B, head=SHA_H)
        rev_i = make_entry(f"https://{REPO_A}/issues/99", digest="d-ir", pos=1, project="alpha", event="review-round", remotes={REPO_A}, base=SHA_B, head=SHA_H, eligible_review=True)
        snap_li = scope_mod.project_scope(
            MODULES, req, (impl_i, rev_i),
            scope_mod.ScopeOptions(linked_issue_live_links=(f"{REPO_A}#99",), linked_issue_live_source="adapter"),
        )
        self.assertEqual([it.outcome for it in snap_li.items], [scope_mod.ScopeOutcome.SAME, scope_mod.ScopeOutcome.SAME])
        blk_i = make_entry(f"https://{REPO_A}/issues/99", digest="d-ib", pos=2, project="alpha", event="review-round", remotes={REPO_A}, base=SHA_B, head=SHA_H, blocking=True)
        snap_blk = scope_mod.project_scope(
            MODULES, req, (impl_i, rev_i, blk_i),
            scope_mod.ScopeOptions(linked_issue_live_links=(f"{REPO_A}#99",), linked_issue_live_source="adapter"),
        )
        self.assertEqual(snap_blk.items[2].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)
        self.assertIn("possible_blocker", views_mod.build_count_view(snap_blk, runs_mod=runs_mod).controlling_reasons)

        # D1(a) live preflight binds preceding shorthand cohort -> SAME (bound_by_d1a=True); stale file -> UNRESOLVED
        d1a_ok = pre_mod.validate_d1a_preflight(c, target=f"{REPO_A}#41", response={"repo": REPO_A, "target": f"{REPO_A}#41", "base_ref": "main", "base": SHA_B, "head": SHA_H}, source="adapter", position=2)
        sh_cand = make_entry(f"{REPO_A}#41", digest="d-sh", pos=1, project="alpha", remotes={REPO_A})
        req_d1a = scope_mod.ScopeRequest(derive_row(f"{REPO_A}#41", project="alpha", stored="input", remotes={REPO_A}, position=2), f"{REPO_A}#41", project="alpha", d1a=d1a_ok)
        snap_d1a = scope_mod.project_scope(MODULES, req_d1a, (sh_cand,))
        self.assertEqual((snap_d1a.items[0].outcome, snap_d1a.items[0].bound_by_d1a, snap_d1a.items[0].change_request_proven), (scope_mod.ScopeOutcome.SAME, True, True))
        req_stale = scope_mod.ScopeRequest(req_d1a.row, f"{REPO_A}#41", project="alpha", d1a=pre_mod.validate_d1a_preflight(c, target=f"{REPO_A}#41", response={}, source="forge_state"))
        self.assertEqual(scope_mod.project_scope(MODULES, req_stale, (sh_cand,)).items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF)

        # No transitive closure of weak spellings: bare #41 does not connect unrelated beta repo
        snap_nt = scope_mod.project_scope(MODULES, req, (make_entry("#41", digest="d-bare", pos=0, project="alpha", remotes=()), make_entry(f"{REPO_B}#41", digest="d-unrel", pos=1, project="beta", remotes={REPO_B})))
        self.assertEqual([it.outcome for it in snap_nt.items], [scope_mod.ScopeOutcome.UNRESOLVED_MISSING_PROOF, scope_mod.ScopeOutcome.OUTSIDE_NO_LOCALITY])


class CohortClassificationCostTests(unittest.TestCase):
    """#2347: a ref with many matching rows must not reclassify the stream once per match."""

    def _stream(self):
        kwargs = {"project": "alpha", "remotes": {REPO_A}}
        matching = [make_entry(f"{REPO_A}#41", digest=f"d-{i}", pos=i, native_issue_syntax=i % 3 == 0, **kwargs) for i in range(30)]
        matching.append(make_entry(f"https://{REPO_A}/pull/41", digest="d-pr", pos=30, **kwargs))
        matching.append(make_entry("41", digest="d-short", pos=31, stored="legacy", project="alpha"))
        others = [make_entry(f"{REPO_A}#{100 + i}", digest=f"o-{i}", pos=40 + i, **kwargs) for i in range(30)]
        return tuple(matching + others)

    def _project(self, ref, stream):
        row = derive_row(ref, project="alpha", stored="input", remotes={REPO_A})
        return scope_mod.project_scope(MODULES, scope_mod.ScopeRequest(row, ref, project="alpha"), stream)

    def test_row_classifications_grow_with_the_stream_not_with_matches_times_stream(self):
        stream = self._stream()
        with patch.object(kind_mod, "classify_row", wraps=kind_mod.classify_row) as classify:
            snap = self._project(f"{REPO_A}#41", stream)
        self.assertGreaterEqual(len([it for it in snap.items if it.candidate]), 30)
        self.assertLessEqual(classify.call_count, 5 * len(stream))

    def test_only_rows_naming_the_requested_item_reach_the_cohort(self):
        with patch.object(kind_mod, "_cohort_candidate", wraps=kind_mod._cohort_candidate) as joins:
            self._project(f"{REPO_A}#41", self._stream())
        facts = [call.args[0] for call in joins.call_args_list]
        self.assertTrue(facts)
        self.assertEqual([f.item for f in facts if f.item != "41" and "41" not in f.discovered_items], [])

    def _renamed(self):
        req_row = derive_row(f"{REPO_REN}#41", project="alpha", stored="input", remotes={REPO_REN})
        request = scope_mod.ScopeRequest(req_row, f"{REPO_REN}#41", project="alpha")
        return request, scope_mod.ScopeOptions(transfers=moves_mod.validate_repo_transfers({REPO_A: REPO_REN}))

    def test_a_verified_transfer_classifies_its_cohort_once(self):
        stream, (request, options) = self._stream(), self._renamed()
        with patch.object(kind_mod, "classify_row", wraps=kind_mod.classify_row) as classify:
            snap = scope_mod.project_scope(MODULES, request, stream, options)
        self.assertGreaterEqual(len([it for it in snap.items if it.reason_code == "verified_transfer"]), 30)
        self.assertLessEqual(classify.call_count, 7 * len(stream))

    def test_transfer_and_split_domain_cohorts_decide_like_the_whole_stream(self):
        stream, (request, options) = self._stream(), self._renamed()
        remapped = tuple(scope_mod._remap_row_for_transfer(c, e.row, *REPO_REN.split("/", 1)) for e in stream)
        classify_pair = kind_mod.classify_pair
        split = replace(options, proven_domain=kind_mod.NumberingDomain.SPLIT)
        for opts in (options, split):
            with self.subTest(domain=opts.proven_domain):
                with patch.object(kind_mod, "classify_pair", side_effect=lambda *a, **k: classify_pair(*a, **{**k, "cohort": remapped})):
                    expected = scope_mod.project_scope(MODULES, request, stream, opts)
                actual = scope_mod.project_scope(MODULES, request, stream, opts)
                self.assertEqual(actual.items, expected.items)

    def test_prefiltered_cohort_decides_like_the_whole_stream(self):
        stream = self._stream()
        rows = tuple(e.row for e in stream)
        classify_pair = kind_mod.classify_pair

        def whole_stream(*args, **kwargs):
            return classify_pair(*args, **{**kwargs, "cohort": rows})

        for ref in (f"{REPO_A}#41", f"https://{REPO_A}/pull/41", f"https://{REPO_A}/issues/41"):
            with self.subTest(ref=ref):
                with patch.object(kind_mod, "classify_pair", side_effect=whole_stream):
                    expected = self._project(ref, stream)
                actual = self._project(ref, stream)
                self.assertEqual(actual.items, expected.items)


class MandatoryB4LocalityMoveInteractionTests(unittest.TestCase):
    def test_b4_r24_repo_name_history_does_not_short_circuit_to_distinct(self):
        req = scope_mod.ScopeRequest(derive_row(f"{REPO_B}#41", project="beta", stored="input", remotes={REPO_B}), f"{REPO_B}#41", project="beta")
        cand = make_entry(f"{REPO_A}#41", digest="d-r24", project="alpha", remotes={REPO_A})
        snap = scope_mod.project_scope(MODULES, req, (cand,), scope_mod.ScopeOptions(locality_evidence=loc_mod.LocalityEvidence(declared_repo_history=frozenset({"alpha"}))))
        self.assertEqual((snap.items[0].outcome, snap.items[0].identity, snap.items[0].denial_only), (scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT, c.Identity(c.SameItem.UNRESOLVED, c.LabelConflict("beta", "alpha")), True))

    def test_b4_scoped_relation_does_not_short_circuit_to_distinct(self):
        req = scope_mod.ScopeRequest(derive_row(f"{REPO_B}#41", project="beta", stored="input", remotes={REPO_B}), f"{REPO_B}#41", project="beta", subject_id="subj-req")
        cand = make_entry(f"{REPO_A}#41", digest="d-rel", project="alpha", remotes={REPO_A}, subject_id="subj-cand")
        snap = scope_mod.project_scope(MODULES, req, (cand,), scope_mod.ScopeOptions(locality_evidence=loc_mod.LocalityEvidence(scoped_relations=frozenset({("subj-req", "subj-cand")}))))
        self.assertEqual((snap.items[0].outcome, snap.items[0].identity), (scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT, c.Identity(c.SameItem.UNRESOLVED, c.LabelConflict("beta", "alpha"))))

    def test_b4_independent_repos_without_locality_still_exit_outside(self):
        req = scope_mod.ScopeRequest(derive_row(f"{REPO_B}#41", project="beta", stored="input", remotes={REPO_B}), f"{REPO_B}#41", project="beta")
        snap = scope_mod.project_scope(MODULES, req, (make_entry(f"{REPO_A}#41", digest="d-out", project="alpha", remotes={REPO_A}),))
        self.assertEqual((snap.items[0].outcome, snap.items[0].candidate), (scope_mod.ScopeOutcome.OUTSIDE_NO_LOCALITY, False))


class MandatoryB1SlotAndCountPermissionTests(unittest.TestCase):
    def _req(self):
        return scope_mod.ScopeRequest(derive_row(f"{REPO_A}#41", project="alpha", stored="input", remotes={REPO_A}), f"{REPO_A}#41", project="alpha")

    def _same_entry(self, digest, pos, **kw):
        return make_entry(f"{REPO_A}#41", digest=digest, pos=pos, project="alpha", remotes={REPO_A}, eligible_review=True, **kw)

    def _unres_entry(self, digest, pos, **kw):
        return make_entry("#41", digest=digest, pos=pos, project="alpha", stored="stored", remotes=(), **kw)

    def test_b1_amendment_of_forward_and_reverse_preserve_unresolved_and_exclude_same(self):
        # Forward: UNRESOLVED (d1) then SAME amendment (d2 -> d1); Reverse: SAME (d1) then UNRESOLVED (d2 -> d1)
        for entries, want_unr, want_excl in (
            ((self._unres_entry("d1", 0, run_id="run-1", patch_id="p1"), self._same_entry("d2", 1, amendment_of="d1", run_id="run-2", patch_id="p1")), "d1", "d2"),
            ((self._same_entry("d1", 0, run_id="run-1", patch_id="p1"), self._unres_entry("d2", 1, amendment_of="d1", run_id="run-2", patch_id="p1")), "d2", "d1"),
        ):
            snap = scope_mod.project_scope(MODULES, self._req(), entries)
            cv = views_mod.build_count_view(snap, runs_mod=runs_mod)
            pv = views_mod.build_permission_view(snap, count_view=cv)
            self.assertEqual((len(cv.dedup_slots), cv.dedup_slots[0].unresolved, cv.dedup_slots[0].item.entry.digest), (1, True, want_unr))
            self.assertEqual((cv.possible_unresolved_digests, cv.unresolved_slot_digests), ((want_unr,), frozenset({"d1", "d2"})))
            self.assertEqual((pv.eligible_same, pv.excluded_same_digests), ((), frozenset({want_excl})))

    def test_b1_shared_run_id_without_amendment_forward_reverse_and_multi_unresolved(self):
        # Forward shared run_id: UNRESOLVED (d1) then SAME (d2)
        snap_f = scope_mod.project_scope(MODULES, self._req(), (self._unres_entry("d1", 0, run_id="turn%2F1"), self._same_entry("d2", 1, run_id="turn%2F1")))
        cv_f = views_mod.build_count_view(snap_f, runs_mod=runs_mod)
        self.assertEqual((cv_f.possible_unresolved_digests, cv_f.unresolved_slot_digests), (("d1",), frozenset({"d1", "d2"})))
        self.assertEqual(views_mod.build_permission_view(snap_f, count_view=cv_f).eligible_same, ())
        # Reverse shared run_id: SAME (d1) then UNRESOLVED (d2) then UNRESOLVED (d3)
        snap_r = scope_mod.project_scope(MODULES, self._req(), (self._same_entry("d1", 0, run_id="turn%2F2"), self._unres_entry("d2", 1, run_id="turn%2F2"), self._unres_entry("d3", 2, run_id="turn%2F2")))
        cv_r = views_mod.build_count_view(snap_r, runs_mod=runs_mod)
        pv_r = views_mod.build_permission_view(snap_r, count_view=cv_r)
        self.assertEqual((cv_r.possible_unresolved_digests, cv_r.unresolved_slot_digests), (("d2", "d3"), frozenset({"d1", "d2", "d3"})))
        self.assertEqual((pv_r.eligible_same, pv_r.excluded_same_digests), ((), frozenset({"d1"})))

    def test_possible_spend_breaks_patch_adjacency_and_separates_legacy_count(self):
        snap = scope_mod.project_scope(MODULES, self._req(), (self._same_entry("d1", 0, run_id="r1", patch_id="patch-A"), self._unres_entry("d2", 1, run_id="r2", patch_id="patch-A"), self._same_entry("d3", 2, run_id="r3", patch_id="patch-A")))
        cv_false = views_mod.build_count_view(snap, runs_mod=runs_mod, legacy_scoped_hit=lambda _: False, spend_limit=2)
        self.assertEqual((cv_false.same_count, cv_false.legacy_scoped_count, cv_false.lower_display_count, cv_false.possible_spend, cv_false.controlling), (1, 1, 1, 3, True))
        self.assertIn("possible_spend_at_limit", cv_false.controlling_reasons)
        cv_true = views_mod.build_count_view(snap, runs_mod=runs_mod, legacy_scoped_hit=lambda _: True, spend_limit=2)
        self.assertEqual((cv_true.legacy_scoped_count, cv_true.possible_spend), (1, 3))

    def test_h1_linked_issue_review_never_consumes_pr_spend_and_keeps_blockers(self):
        ref = f"{REPO_A}#41"
        req = scope_mod.ScopeRequest(derive_row(ref, project="alpha", stored="input", remotes={REPO_A}, position=2), ref, project="alpha", supplied_base=SHA_B, supplied_head=SHA_H, target=ref)
        impl_i = make_entry(f"https://{REPO_A}/issues/99", digest="deadbee0", pos=0, project="alpha", event="implementation", remotes={REPO_A}, base=SHA_B, head=SHA_H)
        rev_i = make_entry(f"https://{REPO_A}/issues/99", digest="deadbee1", pos=1, project="alpha", event="review-round", remotes={REPO_A}, base=SHA_B, head=SHA_H, eligible_review=True)
        opts_ev = scope_mod.ScopeOptions(linked_issue_live_links=(f"{REPO_A}#99",), linked_issue_live_source="adapter")
        snap = scope_mod.project_scope(MODULES, req, (impl_i, rev_i), opts_ev)
        cv = views_mod.build_count_view(snap, runs_mod=runs_mod, spend_limit=1)
        self.assertEqual((cv.same_count, cv.possible_spend, cv.controlling_reasons), (0, 0, ()))
        self.assertEqual(len(views_mod.build_permission_view(snap, count_view=cv).eligible_same), 2)
        # Disallowed consumer (cap) gets zero linked-issue evidence; blockers still surface
        opts_cap = scope_mod.ScopeOptions(linked_issue_live_links=(f"{REPO_A}#99",), linked_issue_live_source="adapter", linked_issue_consumer="cap")
        snap_cap = scope_mod.project_scope(MODULES, req, (impl_i, rev_i), opts_cap)
        self.assertEqual(views_mod.build_permission_view(snap_cap, runs_mod=runs_mod).eligible_same, ())
        blk_i = make_entry(f"https://{REPO_A}/issues/99", digest="deadbee2", pos=2, project="alpha", event="review-round", remotes={REPO_A}, base=SHA_B, head=SHA_H, blocking=True)
        snap_blk = scope_mod.project_scope(MODULES, req, (impl_i, rev_i, blk_i), opts_ev)
        cv_blk = views_mod.build_count_view(snap_blk, runs_mod=runs_mod, spend_limit=1)
        self.assertEqual((cv_blk.same_count, cv_blk.possible_spend), (0, 0))
        self.assertIn("possible_blocker", cv_blk.controlling_reasons)
        self.assertEqual(len(views_mod.build_permission_view(snap_blk, count_view=cv_blk).blocking_unresolved), 1)

    def test_h2_unresolved_bridge_never_collapses_proven_spend_and_same_bridge_merges(self):
        a, b = self._same_entry("aaaa1111", 0, run_id="r1", patch_id="P"), self._same_entry("bbbb2222", 1, run_id="r2", patch_id="P")
        u = self._unres_entry("cccc3333", 2, run_id="r2", amendment_of="aaaa1111")
        for perm in itertools.permutations((a, b, u)):
            snap = scope_mod.project_scope(MODULES, self._req(), perm)
            for mode in ("review", "patch"):
                cv = views_mod.build_count_view(snap, runs_mod=runs_mod, round_counting=mode, spend_limit=2)
                self.assertEqual(cv.possible_spend, 2, (mode, [e.digest for e in perm]))
                self.assertTrue({"possible_spend_at_limit", "conflicting_slot_link"} <= set(cv.controlling_reasons))
                pv = views_mod.build_permission_view(snap, count_view=cv)
                self.assertEqual((pv.eligible_same, pv.has_controlling_ambiguity), ((), True))
        # Proven link absorbs uncertain row sharing run_id without phantom duplicate slot (both orders)
        u_no_amend, p = self._unres_entry("cccc3333", 1, run_id="r2"), self._same_entry("ffff6666", 2, run_id="r2", amendment_of="aaaa1111", patch_id="P")
        for rows in ((a, u_no_amend, p), (a, p, u_no_amend)):
            snap_p = scope_mod.project_scope(MODULES, self._req(), rows)
            for mode in ("review", "patch"):
                cv_p = views_mod.build_count_view(snap_p, runs_mod=runs_mod, round_counting=mode, spend_limit=2)
                self.assertEqual((cv_p.possible_spend, "conflicting_slot_link" in cv_p.controlling_reasons), (1, False))
                self.assertEqual(views_mod.build_permission_view(snap_p, count_view=cv_p).eligible_same, ())
        # All 120 permutations of 3-slot chain (A, U, B, W, D) charge exact 3 (0/120 charge 4)
        d, w = self._same_entry("dddd4444", 3, run_id="r3", patch_id="P"), self._unres_entry("eeee5555", 4, run_id="r3", amendment_of="bbbb2222")
        for perm in itertools.permutations((a, u, b, w, d)):
            snap_5 = scope_mod.project_scope(MODULES, self._req(), perm)
            for mode in ("review", "patch"):
                cv_5 = views_mod.build_count_view(snap_5, runs_mod=runs_mod, round_counting=mode, spend_limit=4)
                self.assertEqual((cv_5.possible_spend, "conflicting_slot_link" in cv_5.controlling_reasons), (3, True))
                self.assertEqual(views_mod.build_permission_view(snap_5, count_view=cv_5).eligible_same, ())
        # Proven SAME bridge legitimately merges two SAME slots
        cv_m = views_mod.build_count_view(scope_mod.project_scope(MODULES, self._req(), (a, b, p)), runs_mod=runs_mod, round_counting="review")
        self.assertEqual((len(cv_m.dedup_slots), cv_m.same_count, cv_m.possible_spend), (1, 1, 1))
        self.assertEqual(len(views_mod.build_permission_view(cv_m._snapshot, count_view=cv_m).eligible_same), 3)

    def test_h3_superseding_row_replaces_patch_id_and_preserved_from_even_when_dropped(self):
        a = self._same_entry("aaaa1111", 0, run_id="r1", patch_id="P")
        b = self._same_entry("bbbb2222", 1, run_id="r2", patch_id="P")
        latest_drop_patch = self._same_entry("dddd4444", 2, run_id="r2")
        cv1 = views_mod.build_count_view(scope_mod.project_scope(MODULES, self._req(), (a, b, latest_drop_patch)), runs_mod=runs_mod)
        self.assertEqual((cv1.same_count, cv1.possible_spend), (2, 2))
        self.assertIsNone(cv1.dedup_slots[1].patch_id)
        self.assertIsNone(cv1.dedup_slots[1].preserved_from)
        # Dropping only preserved_from must also drop prior patch adjacency credit
        b_pres = self._same_entry("bbbb3333", 1, run_id="r2", patch_id="Q", preserved_from="P")
        latest_drop_pres = self._same_entry("dddd5555", 2, run_id="r2", patch_id="Q")
        cv2 = views_mod.build_count_view(scope_mod.project_scope(MODULES, self._req(), (a, b_pres, latest_drop_pres)), runs_mod=runs_mod)
        self.assertEqual((cv2.same_count, cv2.possible_spend), (2, 2))
        self.assertEqual((cv2.dedup_slots[1].patch_id, cv2.dedup_slots[1].preserved_from), ("Q", None))

    def test_h6_permission_view_rejects_count_view_from_different_snapshot(self):
        a, b = self._same_entry("aaaa1111", 0, run_id="r1"), self._unres_entry("bbbb2222", 1, run_id="r1")
        first, second = scope_mod.project_scope(MODULES, self._req(), (a,)), scope_mod.project_scope(MODULES, self._req(), (a, b))
        with self.assertRaises(ValueError):
            views_mod.build_permission_view(second, count_view=views_mod.build_count_view(first, runs_mod=runs_mod))
        self.assertEqual(views_mod.build_permission_view(second, runs_mod=runs_mod).eligible_same, ())
        self.assertEqual(views_mod.build_permission_view(second, count_view=views_mod.build_count_view(second, runs_mod=runs_mod)).eligible_same, ())


class SanitizationAndMismatchTests(unittest.TestCase):
    def test_closed_template_accepts_only_exact_enum_summaries(self):
        valid_cases = (
            ("same", "unresolved", "authority", "missing_proof"),
            ("same", "distinct", None, "no_shared_witness"),
            ("distinct", "unresolved", "repo_transfers", "move_hold"),
            ("same", "unresolved", "duplicate_digest", "duplicate_digest_conflict"),
            ("unresolved", "same", "plan_ref_switch", "verified_plan_binding"),
            ("same", "unresolved", "linked_issue", "linked_issue_blocker"),
            ("distinct", "same", "legacy_item_refs", "verified_owner_edge"),
            ("same", "unresolved", "none", "label_conflict"),
        )
        for cur, shd, comp, rsn in valid_cases:
            summary = views_mod.format_mismatch_summary(cur, shd, comp, rsn)
            want_comp = "none" if comp is None else comp
            self.assertEqual(summary, f"current={cur} shadow={shd} component={want_comp} reason={rsn}")
            self.assertTrue(views_mod.is_safe_summary(summary), summary)
            self.assertEqual(views_mod.sanitize_summary(summary), summary)

        # Free-form diagnostics and malformed templates are rejected (zero free-form text).
        non_templates = (
            "authority: mismatch", "missing_proof", "ok", "forge.example/team/alpha",
            "current=same shadow=unresolved component=authority",
            " current=same shadow=unresolved component=authority reason=missing_proof",
            "current=same shadow=unresolved component=authority reason=missing_proof\n",
            "current=same shadow=unresolved component=arbitrary_component reason=missing_proof",
            "current=same shadow=unresolved component=authority reason=arbitrary_reason",
            "current=arbitrary shadow=unresolved component=authority reason=missing_proof",
            "", "   ", None, 123,
        )
        for sample in non_templates:
            with self.subTest(sample=sample):
                self.assertFalse(views_mod.is_safe_summary(sample), sample)
                self.assertEqual(views_mod.sanitize_summary(sample), "unknown_diagnostic")
        for args in (("arbitrary", "same", "kind", "ok"), ("same", "unresolved", "arbitrary_component", "ok"), ("same", "unresolved", "kind", "arbitrary_reason")):
            with self.assertRaises(ValueError):
                views_mod.format_mismatch_summary(*args)
        self.assertEqual(views_mod.sanitize_summary("bad", fallback="Bearer secret"), "unknown_diagnostic")

    def test_closed_fields_reject_adversarial_and_arbitrary_strings_across_all_8_fields(self):
        adversarial = (
            # Final-review strings
            "password xyz", "token xyz", "secret xyz", "-p pass", "-t secret", "-k key",
            # r3 strings
            "//home/alice/ledger.jsonl", "/My Drive/private/ledger.jsonl", "/secrets.json",
            "--github-token abc", "--auth-token abc", '"--token", "abc"',
            # r2 strings
            "/data/private/ledger.jsonl", "`/home/alice/ledger.jsonl`", "/run/user/1000/secret",
            "**(token)**: abc", "--token abc", "<token>: abc",
            # Arbitrary & classic leak strings
            "dir/file.py", "hello world", "arbitrary_reason", "arbitrary_component",
            "arbitrary_reader", "password", "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
            "ghp_1234567890abcdef", "https://forge.example/team/alpha/pull/41",
            "bad\nline", "bad\x00nul",
        )
        base = dict(
            reader="scope", digest="0123456789abcdef", failed_component="item",
            current="same", shadow="distinct", outcome="distinct", reason="ok",
            summary="current=same shadow=distinct component=item reason=ok",
        )
        for sample in adversarial:
            self.assertFalse(views_mod.is_safe_summary(sample), sample)
            self.assertEqual(views_mod.sanitize_summary(sample), "unknown_diagnostic", sample)
            for field in base:
                with self.subTest(sample=sample, field=field):
                    rec = views_mod.record_mismatch(**{**base, field: sample})
                    self.assertNotIn(sample, rec.to_dict().values())
                    self.assertEqual(
                        rec.summary,
                        views_mod.format_mismatch_summary(rec.current, rec.shadow, rec.failed_component, rec.reason),
                    )
                    if field == "digest":
                        self.assertEqual(rec.digest, "redacted")
                    elif field != "summary":
                        self.assertEqual(getattr(rec, field), "unknown")
                    with self.assertRaises(ValueError):
                        views_mod.ShadowMismatch(**{**base, field: sample})

        # Direct ShadowMismatch rejects even a valid template that disagrees with structured fields, and str subclasses.
        with self.assertRaises(ValueError):
            views_mod.ShadowMismatch(**{**base, "summary": "current=same shadow=distinct component=kind reason=ok"})

        class _SneakyStr(str):
            pass

        with self.assertRaises(ValueError):
            views_mod.ShadowMismatch(**{**base, "reader": _SneakyStr("scope")})

    def test_digest_validation_accepts_hex_idx_redacted_none_and_rejects_arbitrary(self):
        for good in (None, "redacted", "11111111", "a10b91b7a5910daf0bcdc4ea19b0b44eb9ee01c3", "a" * 64, "idx:0", "idx:42"):
            rec = views_mod.record_mismatch(reader="scope", digest=good, failed_component="kind", current="same", shadow="unresolved", reason="missing_proof")
            self.assertEqual((rec.digest, rec.summary), (good, "current=same shadow=unresolved component=kind reason=missing_proof"))
        for bad in ("d1", "d-secret", "password", "Bearer supersecret", "idx:", "idx:-1", "idx:1a", "1234567", "a" * 65):
            rec = views_mod.record_mismatch(reader="scope", digest=bad, failed_component="authority", current="same", shadow="unresolved", reason="missing_proof")
            self.assertEqual(rec.digest, "redacted")
            with self.assertRaises(ValueError):
                views_mod.ShadowMismatch(
                    reader="scope", digest=bad, failed_component="authority", current="same", shadow="unresolved",
                    outcome="unresolved", reason="missing_proof",
                    summary="current=same shadow=unresolved component=authority reason=missing_proof",
                )

    def test_50kb_linear_time_across_summary_and_record_mismatch(self):
        probes = (
            "token-" * 8333, "a-" * 25000, "**(token-" * 4000 + " !:", "`/home/" * 5000,
            "--token " * 5000, "-" * 50000, "/" + "a" * 50000, "a" * 50000,
            "current=same shadow=distinct component=item reason=" + "a" * 50000,
        )
        start = time.perf_counter()
        for payload in probes:
            self.assertFalse(views_mod.is_safe_summary(payload))
            self.assertEqual(views_mod.sanitize_summary(payload), "unknown_diagnostic")
            rec = views_mod.record_mismatch(
                reader=payload, digest=payload, failed_component=payload,
                current=payload, shadow=payload, outcome=payload, reason=payload, summary=payload,
            )
            self.assertEqual(rec.digest, "redacted")
            self.assertEqual(rec.summary, "current=unknown shadow=unknown component=unknown reason=unknown")
        self.assertLess(time.perf_counter() - start, 0.05)

    def test_nit1_collect_mismatches_accepts_distinct_for_no_candidate_and_outside(self):
        req = scope_mod.ScopeRequest(derive_row(f"{REPO_B}#41", project="beta", stored="input", remotes={REPO_B}), f"{REPO_B}#41", project="beta")
        e_nc = make_entry(f"{REPO_B}#5", digest="11111111", pos=0, project="beta", remotes={REPO_B})
        e_out = make_entry(f"{REPO_A}#41", digest="22222222", pos=1, project="alpha", remotes={REPO_A})
        e_unr = make_entry("#41", digest="33333333", pos=2, project="beta", stored="stored", remotes=())
        snap = scope_mod.project_scope(MODULES, req, (e_nc, e_out, e_unr))
        # Current "distinct" matches no_candidate and outside_no_locality -> only 33333333 mismatches
        mm = views_mod.collect_mismatches(snap, {"11111111": "distinct", "22222222": "distinct", "33333333": "distinct"})
        self.assertEqual([m.digest for m in mm], ["33333333"])
        self.assertEqual(mm[0].shadow, "unresolved")
        self.assertEqual(mm[0].summary, views_mod.format_mismatch_summary("distinct", "unresolved", mm[0].failed_component, mm[0].reason))
        self.assertNotEqual(mm[0].reason, "unknown")
        # Current "same" on no_candidate / outside_no_locality records shadow="distinct" with exact closed summaries
        mm2 = views_mod.collect_mismatches(snap, {"11111111": "same", "22222222": "same"})
        self.assertEqual([(m.digest, m.shadow) for m in mm2], [("11111111", "distinct"), ("22222222", "distinct")])
        self.assertEqual(mm2[0].summary, "current=same shadow=distinct component=none reason=no_shared_witness")
        self.assertEqual(mm2[1].summary, "current=same shadow=distinct component=none reason=unlike_labels_no_locality")

    def test_h5_shadow_diagnostic_to_dict_closes_reader_digest_and_current(self):
        req = scope_mod.ScopeRequest(derive_row(f"{REPO_A}#41", project="alpha", stored="input", remotes={REPO_A}), f"{REPO_A}#41", project="alpha")
        bad = make_entry(f"{REPO_A}#41", digest="dir/file.py", pos=0, project="alpha", remotes={REPO_A})
        opts = scope_mod.ScopeOptions(reader="password xyz", current_decisions={bad.digest: "token xyz"})
        mods_no_views = scope_mod.ScopeModules(c, kind_mod, loc_mod, moves_mod, edges_mod, plan_mod, issue_mod, runs_mod)
        for mods in (MODULES, mods_no_views):
            snap = scope_mod.project_scope(mods, req, (bad,), opts)
            diag = snap.items[0].diagnostic.to_dict()
            self.assertTrue(all(k not in diag.values() for k in ("password xyz", "token xyz", "dir/file.py")))
            self.assertEqual((diag["reader"], diag["digest"], diag["current"], snap.reader), ("unknown", "redacted", "unknown", "unknown"))
            mm = views_mod.collect_mismatches(snap, {bad.digest: "token xyz"})
            self.assertEqual(len(mm), 1)
            self.assertTrue(all(k not in mm[0].to_dict().values() for k in ("password xyz", "token xyz", "dir/file.py")))
            raw = "privatedata123"
            san = kind_mod.ShadowDiagnostic(*scope_mod._sanitize_diag(mods, raw, raw, raw, raw, raw, current=raw, shadow=raw)).to_dict()
            self.assertNotIn(raw, san.values())
            self.assertEqual((san["reader"], san["digest"], san["failed_component"], san["reason"], san["current"], san["shadow"]), ("unknown", "redacted", "unknown", "unknown", "unknown", "unknown"))
            self.assertIn(san["relation"], ("unknown", "unresolved"))


class DuplicateKeyAndDigestConflictTests(unittest.TestCase):
    def test_conflicting_duplicate_row_key_and_digest_fail_closed(self):
        req = scope_mod.ScopeRequest(derive_row(f"{REPO_A}#41", project="alpha", stored="input", remotes={REPO_A}), f"{REPO_A}#41", project="alpha")
        # Two entries with identical Row object (different stream_index): one via same path, one conflicting via duplicate digest
        r_same = derive_row(f"{REPO_A}#41", project="alpha", stored="stored", remotes={REPO_A}, position=0, digest="d-dup")
        r_unr = derive_row("#41", project="alpha", stored="stored", remotes=(), position=1, digest="d-dup")
        e1 = scope_mod.ScopeEntry(row=r_same, position=0, digest="d-dup", project="alpha", raw_ref=f"{REPO_A}#41")
        e2 = scope_mod.ScopeEntry(row=r_unr, position=1, digest="d-dup", project="alpha", raw_ref="#41")
        snap = scope_mod.project_scope(MODULES, req, (e1, e2))
        self.assertIn("d-dup", snap.duplicate_digest_conflicts)
        self.assertEqual(snap.same_items, ())
        self.assertEqual(snap.by_digest["d-dup"].outcome, scope_mod.ScopeOutcome.UNRESOLVED_CONTRADICTORY)
        boundary = scope_mod.ScopeBoundary(snap, MODULES)
        self.assertEqual(
            c.Comparison(c.Request(req.row), c.Candidate(r_same)).resolve(boundary),
            c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY),
        )
        cv = views_mod.build_count_view(snap, runs_mod=runs_mod)
        pv = views_mod.build_permission_view(snap, count_view=cv)
        self.assertIn("duplicate_digest_conflict", cv.controlling_reasons)
        self.assertEqual(pv.eligible_same, ())

        # Mixed valid + conflicting duplicate digest: same_items & eligible_same keep only good, drop conflicting dup.
        r_good = derive_row(f"{REPO_A}#41", project="alpha", stored="stored", remotes={REPO_A}, position=2, digest="aaaa1111")
        e_good = scope_mod.ScopeEntry(row=r_good, position=2, digest="aaaa1111", project="alpha", raw_ref=f"{REPO_A}#41")
        snap_mix = scope_mod.project_scope(MODULES, req, (e1, e2, e_good))
        self.assertEqual(snap_mix.duplicate_digest_conflicts, frozenset({"d-dup"}))
        self.assertEqual([it.entry.digest for it in snap_mix.same_items], ["aaaa1111"])
        pv_mix = views_mod.build_permission_view(snap_mix, runs_mod=runs_mod)
        self.assertEqual([it.entry.digest for it in pv_mix.eligible_same], ["aaaa1111"])
        self.assertFalse(pv_mix.identity_clear)

        # Identical Row key appearing twice with conflicting outcomes via scoped edge vs no edge (distinct attempt_keys)
        shared_row = derive_row("EX-7", project="beta", stored="stored", position=0, digest="d-rk1")
        req_b = scope_mod.ScopeRequest(derive_row("EX-7", project="alpha", stored="input"), "EX-7", project="alpha", subject_id="s-req")
        c_local = scope_mod.ScopeEntry(row=shared_row, position=0, digest="d-rk1", project="beta", subject_id="s-hit", attempt_key="att-1")
        c_outside = scope_mod.ScopeEntry(row=shared_row, position=1, digest="d-rk2", project="beta", subject_id="s-miss", attempt_key="att-2")
        ev = loc_mod.LocalityEvidence(scoped_relations=frozenset({("s-req", "s-hit")}))
        snap_rk = scope_mod.project_scope(MODULES, req_b, (c_local, c_outside), scope_mod.ScopeOptions(locality_evidence=ev))
        self.assertEqual(snap_rk.items[0].outcome, scope_mod.ScopeOutcome.UNRESOLVED_LABEL_CONFLICT)
        self.assertEqual(snap_rk.items[1].outcome, scope_mod.ScopeOutcome.OUTSIDE_NO_LOCALITY)
        b_rk = scope_mod.ScopeBoundary(snap_rk, MODULES)
        self.assertEqual(
            c.Comparison(c.Request(req_b.row), c.Candidate(shared_row)).resolve(b_rk),
            c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY),
        )


class Seed91008PropertyTests(unittest.TestCase):
    def test_seed_91008_scope_views_and_boundary_invariants(self):
        rng = random.Random(SEED)
        projects = ("alpha", "beta", "gamma")
        repos = (REPO_A, REPO_B, REPO_REN, REPO_IND, GITHUB)
        items = ("5", "41", "0041", "EX-7")

        for trial in range(40):
            req_proj = rng.choice(projects)
            req_repo = rng.choice(repos)
            req_item = rng.choice(("41", "EX-7"))
            req_raw = f"{req_repo}#{req_item}" if req_item == "41" else req_item
            req_row = derive_row(req_raw, project=req_proj, stored="input", remotes={req_repo} if req_item == "41" else ())
            req = scope_mod.ScopeRequest(req_row, req_raw, project=req_proj)

            entries = []
            for idx in range(rng.randint(2, 6)):
                p = rng.choice(projects)
                r = rng.choice(repos)
                it = rng.choice(items)
                if it == "EX-7":
                    raw, rem, st = "EX-7", (), "stored"
                elif it == "0041":
                    raw, rem, st = f"{r}#0041", (), "legacy"
                else:
                    raw = f"{r}#{it}" if rng.random() < 0.7 else f"#{it}"
                    rem = {r} if "#" in raw and not raw.startswith("#") else ()
                    st = "stored"
                entries.append(make_entry(
                    raw, digest=f"d-{trial}-{idx}", pos=idx, project=p, stored=st, remotes=rem,
                    run_id=f"run-{rng.randint(0, 2)}", patch_id=rng.choice(("p1", "p2", None)),
                    commits=(SHA_B,) if rng.random() < 0.35 else (),
                ))
            ev = loc_mod.LocalityEvidence(
                present_commits=frozenset({SHA_B}) if rng.random() < 0.5 else frozenset(),
                declared_repo_history=frozenset({rng.choice(projects)}) if rng.random() < 0.3 else frozenset(),
            )
            snap = scope_mod.project_scope(MODULES, req, entries, scope_mod.ScopeOptions(locality_evidence=ev))
            cv = views_mod.build_count_view(snap, runs_mod=runs_mod)
            pv = views_mod.build_permission_view(snap, count_view=cv)
            boundary = scope_mod.ScopeBoundary(snap, MODULES)

            # Universal invariants
            self.assertEqual(len(snap.items), len(entries))
            self.assertLessEqual(cv.same_count, cv.lower_display_count)
            self.assertLessEqual(cv.lower_display_count, cv.possible_spend)
            eligible_digests = {it.entry.digest for it in pv.eligible_same}
            self.assertTrue(eligible_digests.isdisjoint(cv.unresolved_slot_digests))
            for it in snap.items:
                if not it.candidate:
                    self.assertNotIn(it.entry.digest, eligible_digests)
                    self.assertNotIn(it.entry.digest, cv.possible_unresolved_digests)
                resolved = c.Comparison(c.Request(req.row), c.Candidate(it.entry.row)).resolve(boundary)
                if it.entry.row not in boundary._conflicting_row_keys:
                    self.assertEqual(resolved, it.identity)


if __name__ == "__main__":
    unittest.main()
