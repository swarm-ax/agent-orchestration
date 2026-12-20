"""Unit and property tests for shadow kind, validated shorthand, and D1(a) preflight."""

import ast
import itertools
import json
from pathlib import Path
import random
import unittest

from tests._orch_test_support import orch
from tools import repo_gate_imports

c = orch._sibling_module("orch_gate_contract")
kind_mod = orch._sibling_module("orch_gate_identity_kind")
preflight_mod = orch._sibling_module("orch_gate_identity_preflight")
FIX = Path(__file__).resolve().parent / "fixtures/gate-budget"
SCRIPTS = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts"

REPO = "forge.example/test/checkout"
GITLAB = "gitlab.example/g/r"
GITHUB = "github.com/team/example"
BITBUCKET = "bitbucket.org/team/checkout"
BASE_SHA = "5a1d0a29b397bb477ce3ddd313112ac7cf0fc792"
HEAD_SHA = "8b2baffcf985433d537d542586eebc51d4c7d637"
ALT_SHA = "fac82f5178d69cbff5d7b126d23aed4cc389f0b2"
SEED = 91008


def derive_row(raw, *, project="checkout", stored="input", remotes=(), position=None, digest=None, stored_ref=None):
    row = {"repo": project, "ref": stored_ref if stored_ref is not None else (
        raw if stored == "stored" and "/" in raw and "#" in raw and "://" not in raw else orch._clean_ref(raw)
    )}
    if stored != "legacy":
        row["ref_identity"] = orch._refs.resolve_ref(orch, raw, project, remotes)
    return orch._refs.source_row(
        orch, row, raw=raw if stored == "input" else None, position=position, digest=digest,
    )


def preflight_response(repo=REPO, item="41", *, base_ref="main", base=BASE_SHA, head=HEAD_SHA, **extra):
    payload = {"repo": repo, "target": f"{repo}#{item}", "base_ref": base_ref, "base": base, "head": head}
    payload.update(extra)
    return payload


def first_jsonl_row(name):
    return json.loads((FIX / name).read_text(encoding="utf-8").splitlines()[0])


class GateIdentityKindTests(unittest.TestCase):
    def test_module_satisfies_gate_import_ast_purity(self):
        for module_name in ("orch_gate_identity_kind", "orch_gate_identity_preflight"):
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

    def test_numbering_domain_never_infers_software_from_hostname(self):
        self.assertEqual(kind_mod.numbering_domain("github.com"), kind_mod.NumberingDomain.SHARED)
        self.assertEqual(kind_mod.numbering_domain("GitHub.com"), kind_mod.NumberingDomain.SHARED)
        for host in (
            "gitlab.example", "gitlab.com", "ghe.example", "gitea.example",
            "forgejo.example", "bitbucket.org", "forge.example", "github.example.com",
        ):
            self.assertEqual(kind_mod.numbering_domain(host), kind_mod.NumberingDomain.UNKNOWN, host)
            self.assertEqual(
                kind_mod.numbering_domain(host, proven_domain=kind_mod.NumberingDomain.SPLIT),
                kind_mod.NumberingDomain.SPLIT,
            )
            self.assertEqual(
                kind_mod.numbering_domain(host, proven_domain=kind_mod.NumberingDomain.SHARED),
                kind_mod.NumberingDomain.SHARED,
            )
        gh_row = derive_row(f"https://{GITHUB}/pull/7", remotes={GITHUB})
        contradiction = kind_mod.classify_row(c, gh_row, proven_domain=kind_mod.NumberingDomain.SPLIT)
        self.assertEqual(contradiction.kind_class, kind_mod.KindClass.UNPROVEN)
        self.assertEqual(contradiction.failed_component, "numbering_domain")
        self.assertEqual(contradiction.failure_code, c.DerivationFailure.CONTRADICTORY)

    def test_github_shared_numbering_and_change_request_separation(self):
        pr = derive_row(f"https://{GITHUB}/pull/7", remotes={GITHUB}, position=2)
        issue = derive_row(f"https://{GITHUB}/issues/7", remotes={GITHUB}, stored="stored", position=1)
        short = derive_row(f"{GITHUB}#7", remotes={GITHUB}, stored="stored", position=1)
        for req, cand, cr_expected in (
            (pr, issue, True),
            (issue, pr, False),
            (short, issue, False),
            (short, pr, False),
            (pr, short, True),
        ):
            res = kind_mod.classify_pair(c, req, cand, reader="land-check")
            self.assertEqual(res.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
            self.assertEqual(res.change_request_proven, cr_expected)
            self.assertIsNone(res.diagnostic.failed_component)
        fact = orch._refs.resolve_ref(orch, f"https://{GITHUB}/pull/7", "checkout", {GITHUB})
        corrupt = orch._refs.source_row(
            orch, dict(repo="checkout", ref=orch._clean_ref(f"https://{GITHUB}/issues/7"), ref_identity=fact),
        )
        res = kind_mod.classify_pair(c, pr, corrupt, reader="cap")
        self.assertEqual(res.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))
        self.assertEqual(res.diagnostic.failed_component, "kind")

    def test_unknown_vs_split_opposing_explicit_routes(self):
        for host in ("ghe.example", "gitea.example", "forgejo.example", "gitlab.example", "bitbucket.org"):
            repo = f"{host}/team/checkout"
            pr_seg = "pull-requests" if host == "bitbucket.org" else ("-/merge_requests" if host == "gitlab.example" else "pull")
            pr = derive_row(f"https://{repo}/{pr_seg}/41", remotes={repo}, position=2)
            issue = derive_row(f"https://{repo}/issues/41", remotes={repo}, stored="stored", position=1)
            unknown = kind_mod.classify_pair(c, pr, issue, reader="rounds")
            self.assertEqual(unknown.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF), host)
            self.assertEqual(unknown.diagnostic.failed_component, "numbering_domain")
            split = kind_mod.classify_pair(c, pr, issue, reader="rounds", proven_domain=kind_mod.NumberingDomain.SPLIT)
            self.assertEqual(split.identity, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT), host)
            self.assertIsNone(split.diagnostic.failed_component)
            same_pr = kind_mod.classify_pair(c, pr, pr, reader="rounds")
            self.assertEqual(same_pr.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED), host)
            self.assertTrue(same_pr.change_request_proven)

    def test_bitbucket_pull_requests_route_denotes_change_request(self):
        self.assertEqual(kind_mod.route_kind("pull-requests"), "pr")
        self.assertEqual(kind_mod.route_kind("PULL-REQUESTS"), "pr")
        bb_pr = derive_row(f"https://{BITBUCKET}/pull-requests/41", remotes={BITBUCKET}, position=1)
        fact = kind_mod.classify_row(c, bb_pr)
        self.assertEqual(fact.kind_class, kind_mod.KindClass.PR)
        self.assertEqual(fact.route, "pull-requests")
        self.assertEqual(fact.route_kind, "pr")
        self.assertEqual(fact.domain, kind_mod.NumberingDomain.UNKNOWN)

    def test_canonical_transport_target_vs_native_gitlab_issue_syntax(self):
        mr = derive_row(f"https://{GITLAB}/-/merge_requests/7", remotes={GITLAB}, stored="stored", position=1)
        issue = derive_row(f"https://{GITLAB}/-/issues/7", remotes={GITLAB}, stored="stored", position=1)
        canonical = derive_row(f"{GITLAB}#7", remotes={GITLAB}, position=2)
        for target_row in (mr, issue):
            res = kind_mod.classify_pair(
                c, canonical, target_row,
                proven_domain=kind_mod.NumberingDomain.SPLIT,
                native_issue_syntax_request=True,
            )
            self.assertEqual(res.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF))
            self.assertEqual(res.diagnostic.failed_component, "kind")

        native_hostless = derive_row("g/r#7", remotes={GITLAB}, position=2)
        res_mr = kind_mod.classify_pair(
            c, native_hostless, mr,
            proven_domain=kind_mod.NumberingDomain.SPLIT,
            native_issue_syntax_request=True,
        )
        self.assertEqual(res_mr.identity, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT))
        res_issue = kind_mod.classify_pair(
            c, native_hostless, issue,
            proven_domain=kind_mod.NumberingDomain.SPLIT,
            native_issue_syntax_request=True,
        )
        self.assertEqual(res_issue.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        res_unknown = kind_mod.classify_pair(
            c, native_hostless, mr,
            proven_domain=kind_mod.NumberingDomain.UNKNOWN,
            native_issue_syntax_request=True,
        )
        self.assertEqual(res_unknown.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF))

    def test_validated_shorthand_cohort_and_select_cleaned_provenance(self):
        req = derive_row(f"{REPO}#41", remotes={REPO}, position=3)
        review = derive_row(f"{REPO}#41", stored="stored", remotes={REPO}, position=1, digest="d-review")
        select = derive_row(
            f"{REPO}#41", stored="stored", remotes={REPO}, position=2, digest="d-select",
            stored_ref=orch._clean_ref(f"{REPO}#41"),
        )
        self.assertEqual(kind_mod.classify_row(c, req).kind_class, kind_mod.KindClass.SHORTHAND)
        self.assertEqual(kind_mod.classify_row(c, review).kind_class, kind_mod.KindClass.SHORTHAND)
        self.assertEqual(kind_mod.classify_row(c, select).kind_class, kind_mod.KindClass.SHORTHAND)
        for cand in (review, select):
            res = kind_mod.classify_pair(c, req, cand, reader="cap", cohort=(review, select))
            self.assertEqual(res.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
            self.assertEqual(res.diagnostic.digest, cand.derivation.item.source.digest)
            self.assertIsNone(res.diagnostic.failed_component)
            self.assertFalse(res.change_request_proven)

    def test_two_failed_kinds_never_prove_equality(self):
        unverified_pairs = (
            ("#41", "#41", (), "stored"),
            ("PR-41", "PR-41", (), "stored"),
            ("example#41", "example#41", (), "stored"),
            (f"{REPO}#41", f"{REPO}#41", (), "stored"),
            ("forge.example-test-checkout#41", "forge.example-test-checkout#41", {REPO}, "stored"),
            (f"{REPO}#EX-7", f"{REPO}#EX-7", {REPO}, "stored"),
            (f"{REPO}#041", f"{REPO}#041", {REPO}, "stored"),
            ("x" * 64, "x" * 64, (), "legacy"),
        )
        for left_raw, right_raw, remotes, mode in unverified_pairs:
            with self.subTest(left=left_raw, right=right_raw, mode=mode):
                left = derive_row(left_raw, stored=mode if mode == "legacy" else "input", remotes=remotes)
                right = derive_row(right_raw, stored=mode, remotes=remotes)
                res = kind_mod.classify_pair(c, left, right, reader="cap")
                self.assertEqual(res.identity.relation, c.SameItem.UNRESOLVED)
                self.assertIsNotNone(res.diagnostic.failed_component)

        long_repo = "forge.example/" + "a" * 30 + "/" + "b" * 30
        long_raw = f"{long_repo}#41"
        long_input = derive_row(long_raw, remotes={long_repo})
        long_stored_full = derive_row(long_raw, stored="stored", remotes={long_repo})
        long_stored_cut = derive_row(long_raw, stored="stored", remotes={long_repo}, stored_ref=orch._clean_ref(long_raw))
        self.assertEqual(kind_mod.classify_pair(c, long_input, long_stored_full).identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertEqual(kind_mod.classify_pair(c, long_input, long_stored_cut).identity.relation, c.SameItem.UNRESOLVED)

        fetch_fact = orch._refs.resolve_ref(orch, f"{REPO}#41", "checkout", {REPO})
        bad_label = orch._refs.source_row(
            orch, dict(repo="checkout", ref="other/repo#41", ref_identity=fetch_fact),
        )
        good = derive_row(f"{REPO}#41", remotes={REPO})
        res = kind_mod.classify_pair(c, good, bad_label, reader="cap")
        self.assertEqual(res.identity.relation, c.SameItem.UNRESOLVED)
        self.assertEqual(res.diagnostic.failed_component, "shorthand")

    def test_shorthand_independent_repos_items_and_project_aliases(self):
        base = derive_row(f"{REPO}#41", remotes={REPO})
        diff_item = derive_row(f"{REPO}#42", stored="stored", remotes={REPO})
        diff_auth = derive_row("independent.example/test/checkout#41", stored="stored", remotes={"independent.example/test/checkout"})
        diff_path = derive_row("forge.example/team/alpha#41", stored="stored", remotes={"forge.example/team/alpha"})
        other_proj = derive_row(f"{REPO}#41", project="old-name", stored="stored", remotes={REPO})

        self.assertEqual(kind_mod.classify_pair(c, base, diff_item).identity, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT))
        self.assertEqual(kind_mod.classify_pair(c, base, diff_auth).identity, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT))
        self.assertEqual(
            kind_mod.classify_pair(c, base, diff_path, independent_repositories=True).identity,
            c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT),
        )
        same_host_move = kind_mod.classify_pair(c, base, diff_path, independent_repositories=False)
        self.assertEqual(same_host_move.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF))
        self.assertEqual(same_host_move.diagnostic.failed_component, "path")

        conflict = kind_mod.classify_pair(c, base, other_proj)
        self.assertEqual(conflict.identity, c.Identity(c.SameItem.UNRESOLVED, c.LabelConflict("checkout", "old-name")))
        aliased = kind_mod.classify_pair(c, base, other_proj, aliases={"old-name": "checkout"})
        self.assertEqual(aliased.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))

    def test_bridge_attack_across_opposite_routes_blocked_for_whole_cohort(self):
        pr = derive_row(f"https://{GITLAB}/-/merge_requests/7", remotes={GITLAB}, stored="stored", position=1)
        sh1 = derive_row(f"{GITLAB}#7", remotes={GITLAB}, stored="stored", position=2)
        sh2 = derive_row(f"{GITLAB}#7", remotes={GITLAB}, position=3)
        issue = derive_row(f"https://{GITLAB}/-/issues/7", remotes={GITLAB}, stored="stored", position=4)
        cohort = (pr, sh1, sh2, issue)
        for domain in (kind_mod.NumberingDomain.UNKNOWN, kind_mod.NumberingDomain.SPLIT):
            for req, cand in ((sh2, pr), (sh2, issue), (sh2, sh1), (pr, sh1), (issue, sh1)):
                res = kind_mod.classify_pair(c, req, cand, cohort=cohort, proven_domain=domain)
                self.assertEqual(res.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY), (domain, req, cand))
                self.assertEqual(res.diagnostic.failed_component, "cohort")
            direct_pr = kind_mod.classify_pair(c, pr, pr, cohort=cohort, proven_domain=domain)
            self.assertEqual(direct_pr.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))

    def test_f1_cohort_vetoes_case_variant_and_unproven_or_legacy_issue_routes(self):
        mr = derive_row(f"https://{GITLAB}/-/merge_requests/7", remotes={GITLAB}, stored="stored", position=1)
        sh_prior = derive_row(f"{GITLAB}#7", remotes={GITLAB}, stored="stored", position=2, digest="d-sh1")
        sh_req = derive_row(f"{GITLAB}#7", remotes={GITLAB}, position=3)
        d1a = preflight_mod.validate_d1a_preflight(
            c, target=f"{GITLAB}#7", response=preflight_response(GITLAB, "7"), source="adapter", position=3,
        )
        case_issue = derive_row(
            "https://gitlab.example/G/R/-/issues/7", remotes={"gitlab.example/G/R"}, stored="stored", position=1,
        )
        unverified_issue = derive_row(
            f"https://{GITLAB}/-/issues/7", remotes=(), stored="stored", position=1,
        )
        legacy_flat_issue = derive_row(
            f"https://{GITLAB}/-/issues/7", stored="legacy", position=1,
        )
        other_item_issue = derive_row(
            f"https://{GITLAB}/-/issues/99", remotes=(), stored="stored", position=1,
        )
        other_host_issue = derive_row(
            "https://other.example/g/r/-/issues/7", remotes={"other.example/g/r"}, stored="stored", position=1,
        )
        other_proj_issue = derive_row(
            f"https://{GITLAB}/-/issues/7", project="else", remotes={GITLAB}, stored="stored", position=1,
        )
        malformed_no_route = derive_row(
            f"git://{GITLAB}#7", remotes=(), stored="stored", position=1,
        )

        for label, bad_issue in (
            ("case-variant", case_issue),
            ("unverified-url", unverified_issue),
            ("legacy-flattened", legacy_flat_issue),
        ):
            for domain in (kind_mod.NumberingDomain.UNKNOWN, kind_mod.NumberingDomain.SPLIT):
                with self.subTest(probe=label, domain=domain):
                    sh_res = kind_mod.classify_pair(
                        c, sh_req, sh_prior, cohort=(mr, bad_issue), proven_domain=domain,
                    )
                    self.assertEqual(sh_res.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))
                    self.assertEqual(sh_res.diagnostic.failed_component, "cohort")

                    d1a_res = kind_mod.classify_pair(
                        c, sh_req, sh_prior, cohort=(sh_prior, bad_issue), proven_domain=domain, d1a=d1a,
                    )
                    self.assertEqual(d1a_res.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))
                    self.assertEqual(d1a_res.diagnostic.failed_component, "cohort")
                    self.assertFalse(d1a_res.bound_by_d1a)

        for unrelated in (other_item_issue, other_host_issue, other_proj_issue, malformed_no_route):
            res = kind_mod.classify_pair(
                c, sh_req, sh_prior, cohort=(sh_prior, unrelated), d1a=d1a,
            )
            self.assertEqual(res.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
            self.assertTrue(res.bound_by_d1a)

        indep = kind_mod.classify_pair(
            c, sh_req, sh_prior, cohort=(sh_prior, case_issue), d1a=d1a, independent_repositories=True,
        )
        self.assertEqual(indep.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertTrue(indep.bound_by_d1a)

    def test_d1a_valid_binding_preceding_shorthand_and_explicit_mr(self):
        prior_shorthand = derive_row(f"{GITLAB}#7", stored="stored", remotes={GITLAB}, position=1, digest="d-1")
        future_shorthand = derive_row(f"{GITLAB}#7", stored="stored", remotes={GITLAB}, position=5, digest="d-5")
        prior_mr = derive_row(f"https://{GITLAB}/-/merge_requests/7", stored="stored", remotes={GITLAB}, position=2, digest="d-2")
        prior_issue = derive_row(f"https://{GITLAB}/-/issues/7", stored="stored", remotes={GITLAB}, position=2, digest="d-iss")
        req = derive_row(f"{GITLAB}#7", remotes={GITLAB}, position=3)

        d1a = preflight_mod.validate_d1a_preflight(
            c, target=f"{GITLAB}#7", response=preflight_response(GITLAB, "7"), source="adapter",
            supplied_base=BASE_SHA, supplied_head=HEAD_SHA, supplied_base_ref="main",
            checkout_remotes=(GITLAB,), position=3,
        )
        self.assertTrue(d1a.valid)
        self.assertEqual(d1a.normalized_target, f"{GITLAB}#7")

        bound = kind_mod.classify_pair(c, req, prior_shorthand, reader="land-check", cohort=(prior_shorthand,), d1a=d1a)
        self.assertEqual(bound.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertTrue(bound.change_request_proven)
        self.assertTrue(bound.bound_by_d1a)

        future = kind_mod.classify_pair(c, req, future_shorthand, reader="land-check", cohort=(future_shorthand,), d1a=d1a)
        self.assertEqual(future.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF))
        self.assertEqual(future.diagnostic.failed_component, "d1_preflight")
        self.assertFalse(future.bound_by_d1a)

        d1a_no_pos = preflight_mod.validate_d1a_preflight(
            c, target=f"{GITLAB}#7", response=preflight_response(GITLAB, "7"), source="adapter",
        )
        req_no_pos = derive_row(f"{GITLAB}#7", remotes={GITLAB})
        cand_no_pos = derive_row(f"{GITLAB}#7", stored="stored", remotes={GITLAB}, digest="d-nopos")
        for r_row, c_row, w in (
            (req_no_pos, prior_shorthand, d1a_no_pos),
            (req_no_pos, future_shorthand, d1a_no_pos),
            (req, cand_no_pos, d1a),
            (req_no_pos, cand_no_pos, d1a_no_pos),
        ):
            unknown_order = kind_mod.classify_pair(c, r_row, c_row, reader="land-check", cohort=(c_row,), d1a=w)
            self.assertEqual(unknown_order.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF))
            self.assertEqual(unknown_order.diagnostic.failed_component, "d1_preflight")
            self.assertFalse(unknown_order.bound_by_d1a)

        bad_issue_ref = preflight_mod.validate_explicit_ref(
            c, target=f"{GITLAB}#7", ref_raw=f"https://{GITLAB}/-/issues/7",
            ref_row=derive_row(f"https://{GITLAB}/-/issues/7", remotes={GITLAB}),
        )
        mismatched_ref = preflight_mod.validate_explicit_ref(
            c, target=f"{GITLAB}#8", ref_raw=f"https://{GITLAB}/-/merge_requests/8",
            ref_row=derive_row(f"https://{GITLAB}/-/merge_requests/8", remotes={GITLAB}),
        )
        for bad_ref in (bad_issue_ref, mismatched_ref):
            masked = kind_mod.classify_pair(
                c, req, prior_shorthand, reader="land-check", cohort=(prior_shorthand,), d1a=d1a, explicit_ref=bad_ref,
            )
            self.assertEqual(masked.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))
            self.assertFalse(masked.bound_by_d1a)

        exact_mr = kind_mod.classify_pair(c, req, prior_mr, reader="land-check", cohort=(prior_mr,), d1a=d1a)
        self.assertEqual(exact_mr.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertTrue(exact_mr.change_request_proven)

        vetoed = kind_mod.classify_pair(
            c, req, prior_shorthand, reader="land-check", cohort=(prior_shorthand, prior_issue), d1a=d1a,
        )
        self.assertEqual(vetoed.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))
        self.assertEqual(vetoed.diagnostic.failed_component, "cohort")
        self.assertFalse(vetoed.bound_by_d1a)

        opposed_unknown = kind_mod.classify_pair(c, req, prior_issue, reader="land-check", d1a=d1a)
        self.assertEqual(opposed_unknown.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF))
        self.assertEqual(opposed_unknown.diagnostic.failed_component, "numbering_domain")
        opposed_split = kind_mod.classify_pair(
            c, req, prior_issue, reader="land-check", d1a=d1a, proven_domain=kind_mod.NumberingDomain.SPLIT,
        )
        self.assertEqual(opposed_split.identity, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT))

    def test_d1a_validates_optional_pull_request_body(self):
        for body in ("", "## Summary\n\nReviewed change.", 123, ["text"], None):
            with self.subTest(body=body):
                witness = preflight_mod.validate_d1a_preflight(
                    c, target=f"{GITHUB}#41", response=preflight_response(GITHUB, "41", body=body),
                    source="github",
                )
                expected = (True, None, None) if isinstance(body, str) else (
                    False, "d1_preflight", "unvalidated_output",
                )
                self.assertEqual((witness.valid, witness.failed_component, witness.reason_code), expected)

    def test_d1a_rejects_stale_exit_only_drift_unvalidated_and_contradictory_ref(self):
        good_resp = preflight_response(REPO, "41")
        cases = (
            ("stale_file", dict(target=f"{REPO}#41", response=good_resp, source="forge_state")),
            ("exit_only", dict(target=f"{REPO}#41", response=None, source="exit_only")),
            ("unvalidated_output", dict(target=f"{REPO}#41", response={"ok": True}, source="adapter")),
            ("unvalidated_output", dict(target=f"{REPO}#41", response=preflight_response(REPO, "41", head="short"), source="adapter")),
            ("unvalidated_output", dict(target=f"{REPO}#41", response=preflight_response(REPO, "41", merge_queue="yes"), source="adapter")),
            ("unvalidated_output", dict(target=f"{REPO}#41", response=preflight_response(REPO, "41", linked_issues=["bad"]), source="adapter")),
            ("target_mismatch", dict(target=f"{REPO}#41", response=preflight_response(REPO, "42"), source="adapter")),
            ("repo_mismatch", dict(target=f"{REPO}#41", response={**good_resp, "repo": "forge.example/other/checkout"}, source="adapter")),
            ("unverified_remote", dict(target=f"{REPO}#41", response=good_resp, source="adapter", checkout_remotes=("forge.example/other/checkout",))),
            ("branch_mismatch", dict(target=f"{REPO}#41", response=good_resp, source="adapter", supplied_base_ref="release")),
            ("range_mismatch", dict(target=f"{REPO}#41", response=good_resp, source="adapter", supplied_head=ALT_SHA)),
            ("range_mismatch", dict(target=f"{REPO}#41", response=good_resp, source="adapter", supplied_base=ALT_SHA)),
            ("attestation_mismatch", dict(target=f"{REPO}#41", response=good_resp, source="adapter", expected_attestation="att-1")),
            ("contradictory_ref", dict(target=f"{REPO}#41", response=good_resp, source="adapter", ref_raw=f"https://{REPO}/issues/41")),
            ("contradictory_ref", dict(target=f"{GITHUB}#41", response=preflight_response(GITHUB, "41"), source="github", ref_raw=f"https://{GITHUB}/issues/41")),
            ("contradictory_ref", dict(target=f"{REPO}#41", response=good_resp, source="adapter", ref_raw="https://another.example/test/checkout/pull/41")),
            ("contradictory_ref", dict(target=f"{REPO}#41", response=good_resp, source="adapter", ref_raw="https://forge.example/other/checkout/pull/41")),
            ("contradictory_ref", dict(target=f"{REPO}#41", response=good_resp, source="adapter", ref_raw=f"https://{REPO}/pull/42")),
            ("contradictory_ref", dict(target=f"{REPO}#41", response=good_resp, source="adapter", ref_raw=f"https://user:tok@{REPO}/pull/41")),
            ("contradictory_ref", dict(target=f"{REPO}#41", response=good_resp, source="adapter", ref_raw="https://forge.example/test/./checkout/pull/41")),
        )
        req = derive_row(f"{REPO}#41", remotes={REPO}, position=2)
        cand = derive_row(f"{REPO}#41", stored="stored", remotes={REPO}, position=1)
        for expected_code, kwargs in cases:
            with self.subTest(reason=expected_code, kwargs=kwargs):
                witness = preflight_mod.validate_d1a_preflight(c, **kwargs)
                self.assertFalse(witness.valid)
                self.assertEqual(witness.reason_code, expected_code)
                res = kind_mod.classify_pair(c, req, cand, reader="land-check", d1a=witness)
                self.assertEqual(res.identity.relation, c.SameItem.UNRESOLVED)
                self.assertFalse(res.bound_by_d1a)

        initial = preflight_mod.validate_d1a_preflight(
            c, target=f"{REPO}#41", response=preflight_response(REPO, "41", base=ALT_SHA),
            source="adapter", ref_raw=f"https://{REPO}/pull/41", resolved_base=BASE_SHA, supplied_base=BASE_SHA.upper(),
        )
        self.assertTrue(initial.valid)
        self.assertTrue(preflight_mod.revalidate_d1a_preflight(initial, preflight_response(REPO, "41", base=ALT_SHA)).valid)
        drifted_head = preflight_mod.revalidate_d1a_preflight(initial, preflight_response(REPO, "41", base=ALT_SHA, head=ALT_SHA))
        self.assertFalse(drifted_head.valid)
        self.assertEqual(drifted_head.reason_code, "drift")
        drifted_mq = preflight_mod.revalidate_d1a_preflight(initial, preflight_response(REPO, "41", base=ALT_SHA, merge_queue=True))
        self.assertFalse(drifted_mq.valid)
        self.assertEqual(drifted_mq.reason_code, "drift")
        drifted_mq_false = preflight_mod.revalidate_d1a_preflight(initial, preflight_response(REPO, "41", base=ALT_SHA, merge_queue=False))
        self.assertFalse(drifted_mq_false.valid)
        self.assertEqual(drifted_mq_false.reason_code, "drift")

        linked_init = preflight_mod.validate_d1a_preflight(
            c, target=f"{REPO}#41",
            response=preflight_response(REPO, "41", merge_queue=False, linked_issues=[f"{REPO}#17"]),
            source="adapter",
        )
        self.assertTrue(linked_init.valid)
        self.assertTrue(preflight_mod.revalidate_d1a_preflight(
            linked_init, preflight_response(REPO, "41", merge_queue=False, linked_issues=[f"{REPO}#17"]),
        ).valid)
        for drifted_resp in (
            preflight_response(REPO, "41", linked_issues=[f"{REPO}#17"]),
            preflight_response(REPO, "41", merge_queue=False, linked_issues=[]),
            preflight_response(REPO, "41", merge_queue=False, linked_issues=[f"{REPO}#18"]),
        ):
            res_drift = preflight_mod.revalidate_d1a_preflight(linked_init, drifted_resp)
            self.assertFalse(res_drift.valid)
            self.assertEqual(res_drift.reason_code, "drift")

        wrong_item_req = derive_row(f"{REPO}#99", remotes=(), position=2)
        unv_issue_req = derive_row(f"https://{REPO}/issues/41", remotes=(), position=2)
        for bad_req in (wrong_item_req, unv_issue_req):
            rejected = kind_mod.classify_pair(c, bad_req, cand, reader="land-check", d1a=initial)
            self.assertEqual(rejected.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))
            self.assertFalse(rejected.bound_by_d1a)

    def test_d1a_mixed_case_github_normalizes_while_non_github_preserves_path_case(self):
        gh_pr = derive_row("https://github.com/test/checkout/pull/41", stored="stored", remotes={"github.com/test/checkout"}, position=1)
        gh_req = derive_row("GitHub.com/Test/Checkout#41", remotes={"github.com/test/checkout"}, position=2)
        d1a = preflight_mod.validate_d1a_preflight(
            c, target="GitHub.com/Test/Checkout#41",
            response=preflight_response("github.com/test/checkout", "41"),
            source="github", checkout_remotes=("github.com/test/checkout",), position=2,
        )
        self.assertTrue(d1a.valid)
        self.assertEqual(d1a.normalized_target, "github.com/test/checkout#41")
        res = kind_mod.classify_pair(c, gh_req, gh_pr, reader="land-check", d1a=d1a)
        self.assertEqual(res.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertTrue(res.change_request_proven)

        case_mismatch = preflight_mod.validate_d1a_preflight(
            c, target="Forge.Example/Team/Repo#41",
            response=preflight_response("forge.example/team/repo", "41"),
            source="adapter",
        )
        self.assertFalse(case_mismatch.valid)
        self.assertEqual(case_mismatch.reason_code, "target_mismatch")

        port_repo = "forge.example:8443/test/checkout"
        port_d1a = preflight_mod.validate_d1a_preflight(
            c, target=f"{port_repo}#41", response=preflight_response(port_repo, "41"),
            source="adapter", ref_raw=f"https://{port_repo}/pull/41", checkout_remotes=(port_repo,),
        )
        self.assertTrue(port_d1a.valid)
        self.assertEqual(port_d1a.normalized_target, f"{port_repo}#41")
        for bad_port in ("forge.example:08443/test/checkout#41", "forge.example:99999/test/checkout#41"):
            self.assertIsNone(preflight_mod.normalize_canonical_target(bad_port))

    def test_explicit_ref_url_rule_and_live_preflight_non_substitution(self):
        mr_url = f"https://{GITLAB}/-/merge_requests/7"
        bb_url = f"https://{BITBUCKET}/pull-requests/41"
        ref_row = derive_row(mr_url, remotes={GITLAB})
        proof = preflight_mod.validate_explicit_ref(
            c, target=f"{GITLAB}#7", ref_raw=mr_url, ref_row=ref_row, checkout_remotes=(GITLAB,),
        )
        self.assertTrue(proof.valid)
        self.assertFalse(proof.live_proof)
        self.assertEqual(proof.route, "merge_requests")

        req = derive_row(f"{GITLAB}#7", remotes={GITLAB})
        hist_mr = derive_row(mr_url, stored="stored", remotes={GITLAB})
        hist_sh = derive_row(f"{GITLAB}#7", stored="stored", remotes={GITLAB})
        matched = kind_mod.classify_pair(c, req, hist_mr, reader="land-check", explicit_ref=proof)
        self.assertEqual(matched.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertTrue(matched.bound_by_explicit_ref)
        self.assertTrue(matched.change_request_proven)

        mixed_sh = kind_mod.classify_pair(c, req, hist_sh, reader="land-check", explicit_ref=proof)
        self.assertEqual(mixed_sh.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF))

        bb_proof = preflight_mod.validate_explicit_ref(
            c, target=f"{BITBUCKET}#41", ref_raw=bb_url,
            ref_row=derive_row(bb_url, remotes={BITBUCKET}), checkout_remotes=(BITBUCKET,),
        )
        self.assertTrue(bb_proof.valid)
        self.assertEqual(bb_proof.route, "pull-requests")

        no_sub = preflight_mod.validate_explicit_ref(
            c, target=f"{GITLAB}#7", ref_raw=mr_url, ref_row=ref_row, live_required=True,
        )
        self.assertFalse(no_sub.valid)
        self.assertEqual(no_sub.failed_component, "live_preflight")
        self.assertEqual(no_sub.reason_code, "live_required")

        unverified = preflight_mod.validate_explicit_ref(
            c, target=f"{GITLAB}#7", ref_raw=mr_url, ref_row=derive_row(mr_url, remotes=()),
        )
        self.assertFalse(unverified.valid)
        self.assertEqual(unverified.reason_code, "unverified_ref")

        issue_ref = preflight_mod.validate_explicit_ref(
            c, target=f"{GITLAB}#7", ref_raw=f"https://{GITLAB}/-/issues/7",
            ref_row=derive_row(f"https://{GITLAB}/-/issues/7", remotes={GITLAB}),
        )
        self.assertFalse(issue_ref.valid)
        self.assertEqual(issue_ref.reason_code, "contradictory_ref")

    def test_frozen_fixtures_legacy_fetch_and_958_replay(self):
        fetch_hash = orch._refs.source_row(orch, first_jsonl_row("fetch-hash.jsonl"), position=1)
        fetch_mr = orch._refs.source_row(orch, first_jsonl_row("fetch-mr.jsonl"), position=2)
        fetch_issue = orch._refs.source_row(orch, first_jsonl_row("fetch-issue.jsonl"), position=3)
        self.assertEqual(kind_mod.classify_row(c, fetch_hash).kind_class, kind_mod.KindClass.SHORTHAND)
        self.assertEqual(kind_mod.classify_row(c, fetch_mr).kind_class, kind_mod.KindClass.OBSERVED_ROUTE)
        self.assertEqual(kind_mod.classify_row(c, fetch_issue).kind_class, kind_mod.KindClass.OBSERVED_ROUTE)

        req_gl = derive_row(f"{GITLAB}#7", remotes={GITLAB}, position=4)
        self.assertEqual(
            kind_mod.classify_pair(c, req_gl, fetch_hash, reader="cap").identity,
            c.Identity(c.SameItem.SAME, c.Reason.VERIFIED),
        )
        self.assertEqual(
            kind_mod.classify_pair(c, req_gl, fetch_mr, reader="cap").identity.relation,
            c.SameItem.UNRESOLVED,
        )
        d1a = preflight_mod.validate_d1a_preflight(
            c, target=f"{GITLAB}#7", response=preflight_response(GITLAB, "7"), source="adapter", position=4,
        )
        self.assertEqual(
            kind_mod.classify_pair(c, req_gl, fetch_hash, reader="land-check", cohort=(fetch_hash,), d1a=d1a).identity,
            c.Identity(c.SameItem.SAME, c.Reason.VERIFIED),
        )
        vetoed = kind_mod.classify_pair(
            c, req_gl, fetch_hash, reader="land-check", cohort=(fetch_hash, fetch_issue), d1a=d1a,
        )
        self.assertEqual(vetoed.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))
        self.assertEqual(vetoed.diagnostic.failed_component, "cohort")

        req_958 = derive_row(f"{GITHUB}#958", remotes={GITHUB}, position=2)
        for fixture_name in ("a1a-flat.jsonl", "a1a-slash.jsonl"):
            old_row = orch._refs.source_row(orch, first_jsonl_row(fixture_name), position=1)
            res = kind_mod.classify_pair(c, req_958, old_row, reader="cap")
            self.assertEqual(res.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF), fixture_name)
            self.assertIsNotNone(res.diagnostic.digest)
        new_958 = derive_row(f"{GITHUB}#958", stored="stored", remotes={GITHUB}, position=1)
        self.assertEqual(
            kind_mod.classify_pair(c, req_958, new_958, reader="cap").identity,
            c.Identity(c.SameItem.SAME, c.Reason.VERIFIED),
        )

    def test_shadow_diagnostic_record_shape_and_validation(self):
        with self.assertRaises(ValueError):
            kind_mod.ShadowDiagnostic("", None, "kind", "unresolved", "missing_proof")
        with self.assertRaises(ValueError):
            kind_mod.ShadowDiagnostic("bad\nreader", None, "kind", "unresolved", "missing_proof")
        req = derive_row(f"https://user:secret@{REPO}/pull/41?token=private", remotes={REPO})
        cand = derive_row(f"{REPO}#41", stored="stored", remotes={REPO}, digest="abc123")
        res = kind_mod.classify_pair(c, req, cand, reader="cap", current="same")
        record = res.diagnostic.to_dict()
        self.assertEqual(set(record), {"reader", "digest", "failed_component", "relation", "reason", "shadow", "current"})
        self.assertEqual(record["reader"], "cap")
        self.assertEqual(record["digest"], "abc123")
        self.assertEqual(record["current"], "same")
        self.assertEqual(record["shadow"], "unresolved")
        self.assertIsNotNone(record["failed_component"])
        self.assertNotIn("secret", repr(record))
        self.assertNotIn("private", repr(record))

    def test_seeded_kind_shorthand_d1a_property_matrix(self):
        rng = random.Random(SEED)
        domains = (kind_mod.NumberingDomain.UNKNOWN, kind_mod.NumberingDomain.SPLIT, kind_mod.NumberingDomain.SHARED)
        forms = ("pr", "issue", "shorthand", "unverified", "malformed")
        rows = {
            "pr": derive_row(f"https://{GITLAB}/-/merge_requests/7", stored="stored", remotes={GITLAB}, position=1, digest="d-pr"),
            "issue": derive_row(f"https://{GITLAB}/-/issues/7", stored="stored", remotes={GITLAB}, position=1, digest="d-iss"),
            "shorthand": derive_row(f"{GITLAB}#7", stored="stored", remotes={GITLAB}, position=1, digest="d-sh"),
            "unverified": derive_row(f"{GITLAB}#7", stored="stored", remotes=(), position=1, digest="d-unv"),
            "malformed": derive_row(f"https://{GITLAB}/pull/7/issues/7", stored="stored", remotes={GITLAB}, position=1, digest="d-mal"),
        }
        reqs = {
            "pr": derive_row(f"https://{GITLAB}/-/merge_requests/7", remotes={GITLAB}, position=3),
            "issue": derive_row(f"https://{GITLAB}/-/issues/7", remotes={GITLAB}, position=3),
            "shorthand": derive_row(f"{GITLAB}#7", remotes={GITLAB}, position=3),
            "unverified": derive_row(f"{GITLAB}#7", remotes=(), position=3),
            "malformed": derive_row(f"https://{GITLAB}/pull/7/issues/7", remotes={GITLAB}, position=3),
        }
        valid_d1a = preflight_mod.validate_d1a_preflight(
            c, target=f"{GITLAB}#7", response=preflight_response(GITLAB, "7"), source="adapter", position=3,
        )
        invalid_d1a = preflight_mod.validate_d1a_preflight(
            c, target=f"{GITLAB}#7", response=None, source="exit_only", position=3,
        )
        cells = list(itertools.product(domains, forms, forms, (False, True), ("none", "valid", "invalid")))
        rng.shuffle(cells)
        for domain, req_form, cand_form, poison, d1a_mode in cells:
            cohort = (rows["pr"], rows["issue"], rows["shorthand"]) if poison else (rows[cand_form],)
            d1a = valid_d1a if d1a_mode == "valid" else invalid_d1a if d1a_mode == "invalid" else None
            res = kind_mod.classify_pair(
                c, reqs[req_form], rows[cand_form], reader="matrix",
                cohort=cohort, proven_domain=domain, d1a=d1a,
            )
            if res.identity.relation is c.SameItem.UNRESOLVED:
                self.assertIsNotNone(res.diagnostic.failed_component, (domain, req_form, cand_form, poison, d1a_mode))
            if d1a_mode == "invalid":
                self.assertEqual(res.identity.relation, c.SameItem.UNRESOLVED)
            if cand_form in ("unverified", "malformed"):
                self.assertEqual(res.identity.relation, c.SameItem.UNRESOLVED)
            if req_form == "malformed" or (req_form == "unverified" and d1a_mode != "valid"):
                self.assertEqual(res.identity.relation, c.SameItem.UNRESOLVED)
            if domain is kind_mod.NumberingDomain.UNKNOWN and d1a_mode == "none" and {req_form, cand_form} == {"pr", "issue"}:
                self.assertEqual(res.identity.relation, c.SameItem.UNRESOLVED)
            if domain is kind_mod.NumberingDomain.SPLIT and d1a_mode == "none" and {req_form, cand_form} == {"pr", "issue"}:
                self.assertEqual(res.identity.relation, c.SameItem.DISTINCT)
            if poison and domain is not kind_mod.NumberingDomain.SHARED and cand_form == "shorthand":
                self.assertNotEqual(res.identity.relation, c.SameItem.SAME)
