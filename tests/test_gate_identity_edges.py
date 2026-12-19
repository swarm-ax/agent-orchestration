"""Unit and property tests for shadow owner legacy_item_refs and linked-issue scoped edges."""

import ast
from pathlib import Path
import random
import unittest

from tests._orch_test_support import orch
from tools import repo_gate_imports

c = orch._sibling_module("orch_gate_contract")
owner_mod = orch._sibling_module("orch_gate_identity_edges")
issue_mod = orch._sibling_module("orch_gate_identity_issue_edges")
plan_mod = orch._sibling_module("orch_gate_identity_plan_edges")
SCRIPTS = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts"

REPO = "forge.example/test/checkout"
OTHER_REPO = "forge.example/other/checkout"
GITLAB = "gitlab.example/g/r"
GITHUB = "github.com/team/example"
BITBUCKET = "bitbucket.org/team/checkout"
BASE_SHA = "5a1d0a29b397bb477ce3ddd313112ac7cf0fc792"
HEAD_SHA = "8b2baffcf985433d537d542586eebc51d4c7d637"
ALT_SHA = "fac82f5178d69cbff5d7b126d23aed4cc389f0b2"
MOVED_SHA = "55575566e0fa49798859754afd4abe823ef4d36c"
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


def make_issue_row(
    raw, *, event, base=BASE_SHA, head=HEAD_SHA, project="checkout", stored="stored",
    remotes=(), digest=None, position=None, eligible_review=True, blocking=False, stored_ref=None,
):
    derived = derive_row(
        raw, project=project, stored=stored, remotes=remotes, position=position, digest=digest, stored_ref=stored_ref,
    )
    return issue_mod.LinkedIssueRow(
        row=derived,
        event=event,
        base=base,
        head=head,
        digest=digest,
        position=position,
        raw_ref=stored_ref if stored_ref is not None else (orch._clean_ref(raw) if stored == "legacy" else raw),
        eligible_review=eligible_review,
        blocking=blocking,
    )


class GateIdentityEdgePurityTests(unittest.TestCase):
    def test_all_slice_3c_modules_satisfy_gate_import_ast_purity(self):
        for module_name in (
            "orch_gate_identity_edges",
            "orch_gate_identity_issue_edges",
            "orch_gate_identity_plan_edges",
        ):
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


class LegacyItemRefsValidatorTests(unittest.TestCase):
    def test_empty_and_absent_base_assets_default_to_empty(self):
        for assets in (None, {}, {"preferences": {}}, {"preferences": {"review": {}}}):
            res = owner_mod.validate_legacy_item_refs(orch, assets)
            self.assertTrue(res.valid, assets)
            self.assertEqual(res.edges, ())
            self.assertIsNone(res.failed_component)
            self.assertEqual(res.diagnostic.to_dict()["edge_kind"], "owner_legacy_ref")
        direct = owner_mod.validate_legacy_item_refs_map({}, present=False)
        self.assertTrue(direct.valid)
        self.assertEqual(direct.edges, ())

    def test_harness_override_rejected_even_when_empty_or_base_valid(self):
        base_valid = {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "PR-41"}}}}}
        cases = (
            {"harnesses": {"fixture": {"preferences": {"review": {"legacy_item_refs": {}}}}}},
            {"harnesses": {"fixture": {"preferences": {"review": {"legacy_item_refs": None}}}}},
            {**base_valid, "harnesses": {"codex": {"preferences": {"review": {"legacy_item_refs": {}}}}}},
        )
        for assets in cases:
            with self.subTest(assets=assets):
                res = owner_mod.validate_legacy_item_refs(orch, assets)
                self.assertFalse(res.valid)
                self.assertEqual(res.reason_code, "harness_override")
                self.assertEqual(res.failed_component, "legacy_item_refs")
                resolved = owner_mod.resolve_legacy_owner_edge(c, res, target=f"{REPO}#41", expected_project="checkout")
                self.assertFalse(resolved.matched)
                self.assertEqual(resolved.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))
        direct_override = owner_mod.validate_legacy_item_refs_map({}, harness_override=True)
        self.assertFalse(direct_override.valid)
        self.assertEqual(direct_override.reason_code, "harness_override")

    def test_rejection_matrix_malformed_duplicate_and_conflicting(self):
        cases = (
            ("malformed_assets", ["not-a-map"]),
            ("malformed_map", {"preferences": {"review": {"legacy_item_refs": None}}}),
            ("malformed_map", {"preferences": {"review": {"legacy_item_refs": ["bad"]}}}),
            ("malformed_entry", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout"}}}}}),
            ("malformed_entry", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "PR-41", "extra": "1"}}}}}),
            ("invalid_target", {"preferences": {"review": {"legacy_item_refs": {"test/checkout#41": {"repo": "checkout", "ref": "PR-41"}}}}}),
            ("invalid_target", {"preferences": {"review": {"legacy_item_refs": {"#41": {"repo": "checkout", "ref": "PR-41"}}}}}),
            ("invalid_target", {"preferences": {"review": {"legacy_item_refs": {f"https://{REPO}/pull/41": {"repo": "checkout", "ref": "PR-41"}}}}}),
            ("invalid_target", {"preferences": {"review": {"legacy_item_refs": {"forge.example:99999/test/checkout#41": {"repo": "checkout", "ref": "PR-41"}}}}}),
            ("invalid_target", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#041": {"repo": "checkout", "ref": "PR-41"}}}}}),
            ("invalid_target", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}.git#41": {"repo": "checkout", "ref": "PR-41"}}}}}),
            ("invalid_repo", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "../bad", "ref": "PR-41"}}}}}),
            ("invalid_repo", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "..", "ref": "PR-41"}}}}}),
            ("invalid_ref", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "current-task"}}}}}),
            ("invalid_ref", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": f"ssh://git@{REPO}#41"}}}}}),
            ("invalid_ref", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "bad\nref"}}}}}),
            ("duplicate_target", {"preferences": {"review": {"legacy_item_refs": {
                "github.com/Team/Example#41": {"repo": "checkout", "ref": "PR-41"},
                "github.com/team/example#41": {"repo": "checkout", "ref": "release-41"},
            }}}}),
            ("duplicate_target", {"preferences": {"review": {"legacy_item_refs": {
                "forge.example:443/test/checkout#41": {"repo": "checkout", "ref": "PR-41"},
                f"{REPO}#41": {"repo": "checkout", "ref": "release-41"},
            }}}}),
            ("duplicate_label", {"preferences": {"review": {"legacy_item_refs": {
                f"{REPO}#41": {"repo": "checkout", "ref": "PR-41"},
                f"{OTHER_REPO}#41": {"repo": "other", "ref": "pr-41"},
            }}}}),
            ("duplicate_label", {"preferences": {"review": {"legacy_item_refs": {
                f"{REPO}#41": {"repo": "checkout", "ref": "release-candidate"},
                f"{REPO}#42": {"repo": "checkout", "ref": "Release-Candidate"},
            }}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": f"{REPO}#41"}}}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "#42"}}}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "PR-42"}}}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "test/checkout#42"}}}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": f"{OTHER_REPO}#41"}}}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": f"https://{OTHER_REPO}/pull/41"}}}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": f"https://{REPO}/issues/41"}}}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "https:-forge.example-other-checkout-pull-41"}}}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "https:-forge.example-test-checkout-issues-41"}}}}}),
            ("conflicting_identity", {"preferences": {"review": {"legacy_item_refs": {f"{REPO}#41": {"repo": "checkout", "ref": "forge.example-other-checkout#41"}}}}}),
        )
        for expected_reason, assets in cases:
            with self.subTest(expected=expected_reason, assets=assets):
                res = owner_mod.validate_legacy_item_refs(orch, assets)
                self.assertFalse(res.valid)
                self.assertEqual(res.reason_code, expected_reason)

    def test_valid_edges_project_check_and_strict_scoped_consumers(self):
        mapping = {
            f"{REPO}#41": {"repo": "checkout", "ref": "PR-41"},
            f"{REPO}#42": {"repo": "checkout", "ref": "test/checkout#42"},
            f"{REPO}#43": {"repo": "checkout", "ref": f"https://{REPO}/pull/43"},
            f"{REPO}#44": {"repo": "checkout", "ref": "release-candidate"},
            f"{GITLAB}#7": {"repo": "checkout", "ref": f"https://{GITLAB}/-/merge_requests/7"},
            f"{GITHUB}#9": {"repo": "checkout", "ref": f"https://{GITHUB}/issues/9"},
            f"{BITBUCKET}#11": {"repo": "checkout", "ref": f"https://{BITBUCKET}/pull-requests/11"},
        }
        val = owner_mod.validate_legacy_item_refs(orch, {"preferences": {"review": {"legacy_item_refs": mapping}}})
        self.assertTrue(val.valid)
        self.assertEqual(len(val.edges), len(mapping))
        for edge in val.edges:
            self.assertFalse(edge.global_alias)
            self.assertFalse(edge.unrestricted_transfer)

        # Resolve for correct project, alias project, wrong project, missing project, and unmapped target.
        ok = owner_mod.resolve_legacy_owner_edge(c, val, target=f"{REPO}#41", expected_project="checkout")
        self.assertTrue(ok.matched)
        self.assertEqual(ok.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))

        aliased = owner_mod.resolve_legacy_owner_edge(
            c, val, target=f"{REPO}#41", expected_project="alias-co", aliases={"alias-co": "checkout"},
        )
        self.assertTrue(aliased.matched)

        wrong = owner_mod.resolve_legacy_owner_edge(c, val, target=f"{REPO}#41", expected_project="other")
        self.assertFalse(wrong.matched)
        self.assertEqual(wrong.reason_code, "wrong_project")
        self.assertEqual(wrong.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY))

        missing_proj = owner_mod.resolve_legacy_owner_edge(c, val, target=f"{REPO}#41", expected_project=None)
        self.assertFalse(missing_proj.matched)
        self.assertEqual(missing_proj.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROJECT))

        unmapped = owner_mod.resolve_legacy_owner_edge(c, val, target=f"{REPO}#99", expected_project="checkout")
        self.assertFalse(unmapped.matched)
        self.assertEqual(unmapped.identity, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT))

        edge = ok.edge
        # Authorized exception approval_ref requires exact repo, matching ref, and exact range.
        good_approval = owner_mod.match_legacy_owner_edge(
            c, edge, consumer="approval_ref", candidate_repo="checkout", candidate_ref="PR-41",
            candidate_range=(BASE_SHA, HEAD_SHA), request_range=(BASE_SHA, HEAD_SHA), digest="d-ap",
        )
        self.assertTrue(good_approval.matched)
        self.assertEqual(good_approval.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertEqual(good_approval.diagnostic.digest, "d-ap")

        stale_approval = owner_mod.match_legacy_owner_edge(
            c, edge, consumer="approval_ref", candidate_repo="checkout", candidate_ref="PR-41",
            candidate_range=(BASE_SHA, BASE_SHA), request_range=(BASE_SHA, HEAD_SHA),
        )
        self.assertFalse(stale_approval.matched)
        self.assertEqual(stale_approval.reason_code, "range_mismatch")

        other_repo_approval = owner_mod.match_legacy_owner_edge(
            c, edge, consumer="approval_ref", candidate_repo="other", candidate_ref="PR-41",
            candidate_range=(BASE_SHA, HEAD_SHA), request_range=(BASE_SHA, HEAD_SHA),
        )
        self.assertFalse(other_repo_approval.matched)
        self.assertEqual(other_repo_approval.reason_code, "wrong_project")

        # Followup consumer matches exact scoped edge.
        good_fu = owner_mod.match_legacy_owner_edge(
            c, edge, consumer="followup", candidate_repo="checkout", candidate_ref="pr-41",
        )
        self.assertTrue(good_fu.matched)

        # No global alias or unrestricted transfer to cap_spend or review_evidence.
        for forbidden in ("cap_spend", "review_evidence", "global_alias", "dispatch"):
            denied = owner_mod.match_legacy_owner_edge(
                c, edge, consumer=forbidden, candidate_repo="checkout", candidate_ref="PR-41",
                candidate_range=(BASE_SHA, HEAD_SHA), request_range=(BASE_SHA, HEAD_SHA),
            )
            self.assertFalse(denied.matched, forbidden)
            self.assertEqual(denied.reason_code, "disallowed_consumer")
            self.assertFalse(denied.global_alias)
            self.assertFalse(denied.unrestricted_transfer)

    def test_r1_b1_case_sensitivity_and_nits_1_2_in_legacy_item_refs(self):
        # B1: non-github.com path case and opaque item IDs are distinct, never folded.
        distinct_cases = owner_mod.validate_legacy_item_refs(orch, {"preferences": {"review": {"legacy_item_refs": {
            "gitlab.example/Team/Alpha#41": {"repo": "a", "ref": "r1"},
            "gitlab.example/team/alpha#41": {"repo": "b", "ref": "r2"},
            f"{REPO}#EX-7": {"repo": "checkout", "ref": "plan-upper"},
            f"{REPO}#ex-7": {"repo": "checkout", "ref": "plan-lower"},
        }}}})
        self.assertTrue(distinct_cases.valid, distinct_cases)
        self.assertEqual(len(distinct_cases.edges), 4)
        self.assertEqual(distinct_cases.edge_for_target("gitlab.example/Team/Alpha#41").repo, "a")
        self.assertEqual(distinct_cases.edge_for_target("gitlab.example/team/alpha#41").repo, "b")
        self.assertEqual(distinct_cases.edge_for_target(f"{REPO}#EX-7").ref, "plan-upper")
        self.assertEqual(distinct_cases.edge_for_target(f"{REPO}#ex-7").ref, "plan-lower")

        # B1: non-github.com mismatched path/opaque case refs must be rejected as conflicting_identity.
        for bad_target, bad_ref in (
            (f"{REPO}#EX-7", f"{REPO}#ex-7"),
            ("forge.example/Team/Repo#41", "https://forge.example/team/repo/pull/41"),
            ("forge.example/Team/Repo#41", "team/repo#41"),
        ):
            res = owner_mod.validate_legacy_item_refs(orch, {"preferences": {"review": {"legacy_item_refs": {
                bad_target: {"repo": "checkout", "ref": bad_ref},
            }}}})
            self.assertFalse(res.valid, (bad_target, bad_ref))
            self.assertEqual(res.reason_code, "conflicting_identity")

        # B1: github.com hostless refs fold symmetrically at validation and consumption; non-github.com stay distinct.
        gh_val = owner_mod.validate_legacy_item_refs(orch, {"preferences": {"review": {"legacy_item_refs": {
            f"{GITHUB}#41": {"repo": "checkout", "ref": "Team/Example#41"},
        }}}})
        self.assertTrue(gh_val.valid)
        gh_match = owner_mod.match_legacy_owner_edge(
            c, gh_val.edges[0], consumer="followup", candidate_repo="checkout", candidate_ref="team/example#41",
        )
        self.assertTrue(gh_match.matched)

        non_gh_hostless = owner_mod.validate_legacy_item_refs(orch, {"preferences": {"review": {"legacy_item_refs": {
            "forge.example/Team/Repo#41": {"repo": "a", "ref": "Team/Repo#41"},
            "forge.example/team/repo#41": {"repo": "b", "ref": "team/repo#41"},
        }}}})
        self.assertTrue(non_gh_hostless.valid, non_gh_hostless)

        # F1: cross-host hostless collision when either side is github.com must fail closed as duplicate_label.
        for pair in (
            {"github.com/Team/Repo#41": {"repo": "a", "ref": "team/repo#41"}, "forge.example/Team/Repo#41": {"repo": "b", "ref": "Team/Repo#41"}},
            {"forge.example/Team/Repo#41": {"repo": "b", "ref": "Team/Repo#41"}, "github.com/Team/Repo#41": {"repo": "a", "ref": "team/repo#41"}},
        ):
            cross = owner_mod.validate_legacy_item_refs(orch, {"preferences": {"review": {"legacy_item_refs": pair}}})
            self.assertFalse(cross.valid, pair)
            self.assertEqual(cross.reason_code, "duplicate_label")

        # Nit 1: multi-route web URLs must be rejected.
        multi_url = owner_mod.validate_legacy_item_refs(orch, {"preferences": {"review": {"legacy_item_refs": {
            "forge.example/a/b/pull/1#2": {"repo": "checkout", "ref": "https://forge.example/a/b/pull/1/pull/2"},
        }}}})
        self.assertFalse(multi_url.valid)

        # Nit 2: flattened legacy route nav tails (-conversation, -commits-<sha>, -files) and non-http prefixes.
        for bad_flat in (
            "https:-forge.example-other-repo-pull-42-conversation",
            "https:-forge.example-other-repo-pull-42-commits-deadbeef",
            "ssh:-git-forge.example-other-repo-pull-41",
            "foo-pull-41",
        ):
            res = owner_mod.validate_legacy_item_refs(orch, {"preferences": {"review": {"legacy_item_refs": {
                f"{REPO}#41": {"repo": "checkout", "ref": bad_flat},
            }}}})
            self.assertFalse(res.valid, bad_flat)
            self.assertEqual(res.reason_code, "conflicting_identity", bad_flat)

        good_nav = owner_mod.validate_legacy_item_refs(orch, {"preferences": {"review": {"legacy_item_refs": {
            f"{REPO}#41": {"repo": "checkout", "ref": "https:-forge.example-test-checkout-pull-41-files"},
        }}}})
        self.assertTrue(good_nav.valid, good_nav)


class LinkedIssueScopedEdgeTests(unittest.TestCase):
    def test_unique_live_link_and_matching_typed_impl_and_review_grants_within_edge(self):
        issue_ref = f"{REPO}#17"
        rows = (
            make_issue_row(issue_ref, event="implementation", remotes={REPO}, digest="d-impl", position=1),
            make_issue_row(issue_ref, event="review-round", remotes={REPO}, digest="d-rev", position=2),
        )
        res = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[issue_ref], live_source="adapter", rows=rows,
        )
        self.assertTrue(res.granted)
        self.assertIsNotNone(res.edge)
        self.assertEqual(res.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertFalse(res.global_alias)
        self.assertFalse(res.moves_cap_spend)
        self.assertEqual(res.edge.issue_target, issue_ref)
        self.assertEqual(res.edge.implementation_digest, "d-impl")
        self.assertEqual(res.edge.review_digest, "d-rev")
        self.assertEqual(res.diagnostic.to_dict()["edge_kind"], "linked_issue")

        # Within-edge comparison allows evidence at exact range ONLY; denies cap_spend, global_alias, and other ranges.
        ev_ok = issue_mod.compare_within_linked_issue_edge(c, res.edge, rows[1], consumer="evidence")
        self.assertTrue(ev_ok.matched)
        self.assertEqual(ev_ok.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertFalse(ev_ok.moves_cap_spend)
        self.assertFalse(ev_ok.global_alias)

        for forbidden in ("cap_spend", "global_alias", "selection", "escalation"):
            denied = issue_mod.compare_within_linked_issue_edge(c, res.edge, rows[1], consumer=forbidden)
            self.assertFalse(denied.matched, forbidden)
            self.assertEqual(denied.reason_code, "disallowed_consumer")
            self.assertFalse(denied.moves_cap_spend)
            self.assertFalse(denied.global_alias)

        other_range_row = make_issue_row(issue_ref, event="review-round", head=ALT_SHA, remotes={REPO}, digest="d-old")
        other_cmp = issue_mod.compare_within_linked_issue_edge(c, res.edge, other_range_row, consumer="evidence")
        self.assertFalse(other_cmp.matched)
        self.assertEqual(other_cmp.reason_code, "range_mismatch")
        self.assertEqual(other_cmp.identity, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT))

        other_range_blocker = make_issue_row(
            issue_ref, event="review-round", head=ALT_SHA, remotes={REPO}, digest="d-blk", blocking=True, eligible_review=False,
        )
        blk_cmp = issue_mod.compare_within_linked_issue_edge(c, res.edge, other_range_blocker, consumer="evidence")
        self.assertFalse(blk_cmp.matched)
        self.assertEqual(blk_cmp.identity, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF))

    def test_legacy_flattened_issue_urls_and_rejection_of_unsafe_spellings(self):
        positive_cases = (
            (REPO, f"{REPO}#17", f"https://{REPO}/issues/17"),
            (REPO, f"{REPO}#17", f"http://{REPO}/issues/17"),
            (GITLAB, f"{GITLAB}#17", f"https://{GITLAB}/-/issues/17"),
            (GITHUB, f"{GITHUB}#17", "https://github.com/Team/Example/issues/17"),
        )
        for repo, issue_target, raw_url in positive_cases:
            with self.subTest(raw_url=raw_url):
                flat = orch._clean_ref(raw_url)
                rows = (
                    make_issue_row(raw_url, event="implementation", stored="legacy", stored_ref=flat, digest="d-i"),
                    make_issue_row(raw_url, event="review-round", stored="legacy", stored_ref=flat, digest="d-r"),
                )
                res = issue_mod.evaluate_linked_issue_edge(
                    c, pr_target=f"{repo}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
                    live_links=[issue_target], live_source="github", rows=rows,
                )
                self.assertTrue(res.granted, res)

        # Reject non-GitHub path case mismatch, wrong repo flattened, PR route flattened, bare #17, and 64-char truncation.
        long_repo = "forge.example/very-long-organization-name/very-long-repository-name"
        long_url = f"https://{long_repo}/issues/17"
        self.assertEqual(len(orch._clean_ref(long_url)), 64)
        negative_cases = (
            (REPO, f"{REPO}#17", "https:-forge.example-Test-Checkout-issues-17"),
            (REPO, f"{REPO}#17", f"https:-{OTHER_REPO.replace('/', '-')}-issues-17"),
            (REPO, f"{REPO}#17", f"https:-{REPO.replace('/', '-')}-pull-17"),
            (REPO, f"{REPO}#17", "#17"),
            (REPO, f"{REPO}#17", "PR-17"),
            (long_repo, f"{long_repo}#17", orch._clean_ref(long_url)),
        )
        for repo, issue_target, bad_label in negative_cases:
            with self.subTest(bad_label=bad_label):
                rows = (
                    make_issue_row(bad_label, event="implementation", stored="legacy", stored_ref=bad_label, digest="d-i"),
                    make_issue_row(bad_label, event="review-round", stored="legacy", stored_ref=bad_label, digest="d-r"),
                )
                res = issue_mod.evaluate_linked_issue_edge(
                    c, pr_target=f"{repo}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
                    live_links=[issue_target], live_source="adapter", rows=rows,
                )
                self.assertFalse(res.granted, bad_label)

        # On non-github.com (split/unknown), an explicit MR route for #17 cannot satisfy linked issue #17.
        gl_mr = f"https://{GITLAB}/-/merge_requests/17"
        gl_rows = (
            make_issue_row(gl_mr, event="implementation", remotes={GITLAB}, digest="d-gl-i"),
            make_issue_row(gl_mr, event="review-round", remotes={GITLAB}, digest="d-gl-r"),
        )
        gl_res = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{GITLAB}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[f"{GITLAB}#17"], live_source="adapter", rows=gl_rows,
        )
        self.assertFalse(gl_res.granted)
        self.assertEqual(gl_res.reason_code, "missing_implementation")

    def test_missing_multiple_stale_ambiguous_and_blocker_preservation_matrix(self):
        i17, i18 = f"{REPO}#17", f"{REPO}#18"
        base_rows = (
            make_issue_row(i17, event="implementation", remotes={REPO}, digest="d-i17"),
            make_issue_row(i17, event="review-round", remotes={REPO}, digest="d-r17"),
        )

        # Missing link, non-live source, malformed link, self-link, cross-repo link.
        for reason, links, source in (
            ("missing_link", [], "adapter"),
            ("missing_link", None, "adapter"),
            ("not_live", [i17], "forge_state"),
            ("not_live", [i17], None),
            ("malformed_link", ["not-a-target"], "adapter"),
            ("self_link", [f"{REPO}#41"], "adapter"),
            ("repo_mismatch", [f"{OTHER_REPO}#17"], "adapter"),
        ):
            with self.subTest(reason=reason):
                res = issue_mod.evaluate_linked_issue_edge(
                    c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
                    live_links=links, live_source=source, rows=base_rows,
                )
                self.assertFalse(res.granted)
                self.assertEqual(res.reason_code, reason)

        # Multiple links grant nothing AND preserve blockers from all plausible links.
        multi_rows = (
            *base_rows,
            make_issue_row(i18, event="review-round", head=ALT_SHA, remotes={REPO}, digest="d-blk18", blocking=True, eligible_review=False),
        )
        multi = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[i17, i18], live_source="adapter", rows=multi_rows,
        )
        self.assertFalse(multi.granted)
        self.assertEqual(multi.reason_code, "multiple_links")
        self.assertEqual(multi.possible_blockers, ("d-blk18",))
        self.assertTrue(multi.has_possible_blockers)

        # Blocker on earlier range of bound issue prevents granting even when current range has clean review.
        earlier_blocker_rows = (
            *base_rows,
            make_issue_row(i17, event="review-round", head=ALT_SHA, remotes={REPO}, digest="d-old-blk", blocking=True, eligible_review=False),
        )
        blocked = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[i17], live_source="adapter", rows=earlier_blocker_rows,
        )
        self.assertFalse(blocked.granted)
        self.assertEqual(blocked.reason_code, "possible_blocker")
        self.assertEqual(blocked.possible_blockers, ("d-old-blk",))

        # Missing/ambiguous impl or review at exact range.
        for reason, subset in (
            ("missing_implementation", (base_rows[1],)),
            ("missing_review", (base_rows[0],)),
            ("ambiguous_implementation", (*base_rows, make_issue_row(i17, event="implementation", remotes={REPO}, digest="d-i17-2"))),
            ("ambiguous_review", (*base_rows, make_issue_row(i17, event="review-round", remotes={REPO}, digest="d-r17-2"))),
            ("missing_implementation", (
                make_issue_row(i17, event="implementation", head=ALT_SHA, remotes={REPO}, digest="d-i-other"),
                base_rows[1],
            )),
            ("missing_review", (
                base_rows[0],
                make_issue_row(i17, event="review-round", head=ALT_SHA, remotes={REPO}, digest="d-r-other"),
            )),
        ):
            with self.subTest(reason=reason):
                res = issue_mod.evaluate_linked_issue_edge(
                    c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
                    live_links=[i17], live_source="adapter", rows=subset,
                )
                self.assertFalse(res.granted)
                self.assertEqual(res.reason_code, reason)

    def test_execution_recheck_detects_every_drift_and_preserves_blockers(self):
        i17, i18 = f"{REPO}#17", f"{REPO}#18"
        rows = (
            make_issue_row(i17, event="implementation", remotes={REPO}, digest="d-i17"),
            make_issue_row(i17, event="review-round", remotes={REPO}, digest="d-r17"),
        )
        initial = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[i17], live_source="adapter", rows=rows,
        )
        self.assertTrue(initial.granted)

        # Unchanged execution state remains granted.
        still_ok = issue_mod.recheck_linked_issue_edge(
            c, initial, execution_target=f"{REPO}#41", execution_base=BASE_SHA, execution_head=HEAD_SHA,
            execution_live_links=[i17], execution_source="adapter", rows=rows,
        )
        self.assertTrue(still_ok.granted)

        # Every drift mode fails closed.
        blocker_17 = make_issue_row(i17, event="review-round", remotes={REPO}, digest="d-new-blk", blocking=True, eligible_review=False)
        drifts = (
            ("range_drift", dict(execution_target=f"{REPO}#41", execution_base=BASE_SHA, execution_head=MOVED_SHA, execution_live_links=[i17], execution_source="adapter", rows=rows)),
            ("range_drift", dict(execution_target=f"{REPO}#41", execution_base=ALT_SHA, execution_head=HEAD_SHA, execution_live_links=[i17], execution_source="adapter", rows=rows)),
            ("link_removed", dict(execution_target=f"{REPO}#41", execution_base=BASE_SHA, execution_head=HEAD_SHA, execution_live_links=[], execution_source="adapter", rows=(*rows, blocker_17))),
            ("link_changed", dict(execution_target=f"{REPO}#41", execution_base=BASE_SHA, execution_head=HEAD_SHA, execution_live_links=[i18], execution_source="adapter", rows=(*rows, blocker_17))),
            ("multiple_links", dict(execution_target=f"{REPO}#41", execution_base=BASE_SHA, execution_head=HEAD_SHA, execution_live_links=[i17, i18], execution_source="adapter", rows=rows)),
            ("not_live", dict(execution_target=f"{REPO}#41", execution_base=BASE_SHA, execution_head=HEAD_SHA, execution_live_links=[i17], execution_source="forge_state", rows=rows)),
            ("target_drift", dict(execution_target=f"{REPO}#42", execution_base=BASE_SHA, execution_head=HEAD_SHA, execution_live_links=[i17], execution_source="adapter", rows=rows)),
            ("possible_blocker", dict(execution_target=f"{REPO}#41", execution_base=BASE_SHA, execution_head=HEAD_SHA, execution_live_links=[i17], execution_source="adapter", rows=(*rows, blocker_17))),
        )
        for expected, kwargs in drifts:
            with self.subTest(expected=expected):
                rechecked = issue_mod.recheck_linked_issue_edge(c, initial, **kwargs)
                self.assertFalse(rechecked.granted)
                self.assertEqual(rechecked.reason_code, expected)
                if blocker_17 in kwargs["rows"]:
                    self.assertIn("d-new-blk", rechecked.possible_blockers)

        # Nit 4: execution_target=None must fail closed as target_drift.
        missing_target = issue_mod.recheck_linked_issue_edge(
            c, initial, execution_target=None, execution_base=BASE_SHA, execution_head=HEAD_SHA,
            execution_live_links=[i17], execution_source="adapter", rows=rows,
        )
        self.assertFalse(missing_target.granted)
        self.assertEqual(missing_target.reason_code, "target_drift")

    def test_r1_b1_b3_b4_and_nits_in_linked_issue_edges(self):
        # B1: case-sensitive non-github.com links must not collapse or report false self_link.
        iu, il = "forge.example/Team/Repo#17", "forge.example/team/repo#17"
        case_rows = (
            make_issue_row(iu, event="implementation", remotes={"forge.example/Team/Repo"}, digest="d-iu"),
            make_issue_row(iu, event="review-round", remotes={"forge.example/Team/Repo"}, digest="d-ru"),
            make_issue_row(il, event="review-round", remotes={"forge.example/team/repo"}, digest="d-blk-il", blocking=True, eligible_review=False),
        )
        multi = issue_mod.evaluate_linked_issue_edge(
            c, pr_target="forge.example/Team/Repo#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[iu, il], live_source="adapter", rows=case_rows,
        )
        self.assertFalse(multi.granted)
        self.assertEqual(multi.reason_code, "multiple_links")

        diff_case_repo = issue_mod.evaluate_linked_issue_edge(
            c, pr_target="forge.example/Team/Checkout#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=["forge.example/test/checkout#41"], live_source="adapter", rows=(),
        )
        self.assertFalse(diff_case_repo.granted)
        self.assertEqual(diff_case_repo.reason_code, "repo_mismatch")

        # B3: proven different repo / MR route or contradictory derivation must NEVER fall through to raw_ref/spelling.
        spoof_derived = derive_row(f"https://{OTHER_REPO}/merge_requests/17", remotes={OTHER_REPO}, digest="d-other")
        spoof_rows = (
            issue_mod.LinkedIssueRow(spoof_derived, "implementation", BASE_SHA, HEAD_SHA, "d-si", 0, f"https://{REPO}/issues/17", True, False),
            issue_mod.LinkedIssueRow(spoof_derived, "review-round", BASE_SHA, HEAD_SHA, "d-sr", 1, f"https://{REPO}/issues/17", True, False),
        )
        spoof_res = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[f"{REPO}#17"], live_source="adapter", rows=spoof_rows,
        )
        self.assertFalse(spoof_res.granted)

        flat_gl = orch._clean_ref(f"https://{GITLAB}/-/issues/17")
        contra_row = orch._refs.source_row(
            orch, {"repo": "checkout", "ref": flat_gl, "ref_identity": orch._refs.resolve_ref(orch, f"https://{GITLAB}/-/merge_requests/17", "checkout", {GITLAB})},
            position=0, digest="d-contra",
        )
        contra_res = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{GITLAB}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[f"{GITLAB}#17"], live_source="adapter",
            rows=(
                issue_mod.LinkedIssueRow(contra_row, "implementation", BASE_SHA, HEAD_SHA, "d-ci", 0, flat_gl, True, False),
                issue_mod.LinkedIssueRow(contra_row, "review-round", BASE_SHA, HEAD_SHA, "d-cr", 1, flat_gl, True, False),
            ),
        )
        self.assertFalse(contra_res.granted)

        # B4: malformed link beside a valid link must STILL preserve possible blockers from the valid link.
        i17 = f"{REPO}#17"
        blk17 = make_issue_row(i17, event="review-round", remotes={REPO}, digest="d-blk17", blocking=True, eligible_review=False)
        mal_res = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[i17, "not-a-target"], live_source="adapter", rows=(blk17,),
        )
        self.assertFalse(mal_res.granted)
        self.assertEqual(mal_res.reason_code, "malformed_link")
        self.assertEqual(mal_res.possible_blockers, ("d-blk17",))

        # Nit 1: multi-route web URL rejected in linked-issue matching.
        self.assertIsNone(issue_mod._issue_parse_web_url("https://forge.example/a/b/pull/1/issues/17"))

        # Nit 9b: two distinct None-digest reviews at the same position must NOT collapse into one.
        dup_none_rows = (
            make_issue_row(i17, event="implementation", remotes={REPO}, digest=None, position=0),
            make_issue_row(i17, event="review-round", remotes={REPO}, digest=None, position=1),
            make_issue_row(i17, event="review-round", remotes={REPO}, digest=None, position=1),
        )
        amb_none = issue_mod.evaluate_linked_issue_edge(
            c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[i17], live_source="adapter", rows=dup_none_rows,
        )
        self.assertFalse(amb_none.granted)
        self.assertEqual(amb_none.reason_code, "ambiguous_review")

        # Nit 9c: port-443 normalized authority matches between pr_target and live_links.
        port_rows = (
            make_issue_row(i17, event="implementation", remotes={REPO}, digest="d-pi"),
            make_issue_row(i17, event="review-round", remotes={REPO}, digest="d-pr"),
        )
        port_res = issue_mod.evaluate_linked_issue_edge(
            c, pr_target="forge.example:443/test/checkout#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
            live_links=[i17], live_source="adapter", rows=port_rows,
        )
        self.assertTrue(port_res.granted, port_res)


class ScopedEdgesPropertyTests(unittest.TestCase):
    def test_seeded_91008_legacy_owner_one_to_one_and_scope_invariants(self):
        rng = random.Random(SEED)
        hosts = ("forge.example", "github.com", "gitlab.example")
        projects = ("checkout", "alpha", "beta")
        consumers = ("approval_ref", "followup", "cap_spend", "review_evidence", "global_alias")

        for trial in range(120):
            host = rng.choice(hosts)
            path = f"team/repo-{trial % 4}"
            num = str(10 + (trial % 30))
            target = f"{host}/{path}#{num}"
            repo = rng.choice(projects)
            ref_choice = rng.choice(("pr", "short", "url", "unscoped", "conflict_num", "conflict_host", "harness"))
            if ref_choice == "pr":
                ref = f"PR-{num}"
            elif ref_choice == "short":
                ref = f"#{num}"
            elif ref_choice == "url":
                seg = "-/merge_requests" if host == "gitlab.example" else "pull"
                ref = f"https://{host}/{path}/{seg}/{num}"
            elif ref_choice == "unscoped":
                ref = f"legacy-plan-{num}"
            elif ref_choice == "conflict_num":
                ref = f"PR-{int(num) + 1}"
            elif ref_choice == "conflict_host":
                ref = f"https://evil.example/{path}/pull/{num}"
            else:
                ref = f"PR-{num}"

            assets = {"preferences": {"review": {"legacy_item_refs": {target: {"repo": repo, "ref": ref}}}}}
            if ref_choice == "harness":
                assets["harnesses"] = {"h1": {"preferences": {"review": {"legacy_item_refs": {}}}}}

            val = owner_mod.validate_legacy_item_refs(orch, assets)
            should_be_valid = ref_choice in ("pr", "short", "url", "unscoped")
            self.assertEqual(val.valid, should_be_valid, (trial, ref_choice, val))
            if not val.valid:
                continue
            self.assertEqual(len(val.edges), 1)
            edge = val.edges[0]
            self.assertFalse(edge.global_alias)
            self.assertFalse(edge.unrestricted_transfer)
            req_proj = rng.choice(projects)
            resolved = owner_mod.resolve_legacy_owner_edge(c, val, target=target, expected_project=req_proj)
            self.assertEqual(resolved.matched, req_proj == repo)

            consumer = rng.choice(consumers)
            same_range = rng.choice((True, False))
            cand_range = (BASE_SHA, HEAD_SHA) if same_range else (BASE_SHA, ALT_SHA)
            matched = owner_mod.match_legacy_owner_edge(
                c, edge, consumer=consumer, candidate_repo=req_proj, candidate_ref=ref,
                candidate_range=cand_range, request_range=(BASE_SHA, HEAD_SHA),
            )
            expect_match = (
                consumer in ("approval_ref", "followup")
                and req_proj == repo
                and (consumer == "followup" or same_range)
            )
            self.assertEqual(matched.matched, expect_match, (trial, consumer, req_proj, repo, same_range))

    def test_seeded_91008_linked_issue_oracle_invariants(self):
        rng = random.Random(SEED + 1)
        issue_pool = (f"{REPO}#17", f"{REPO}#18", f"{OTHER_REPO}#19")
        sources = ("adapter", "github", "forge_state", None)
        ranges = ((BASE_SHA, HEAD_SHA), (BASE_SHA, ALT_SHA), (ALT_SHA, MOVED_SHA))

        for trial in range(150):
            k = rng.choice((0, 1, 1, 1, 2))
            links = rng.sample(issue_pool, k)
            source = rng.choice(sources)
            rows = []
            # Build random rows across the issue pool.
            for idx in range(rng.randint(0, 5)):
                issue = rng.choice(issue_pool)
                ev = rng.choice(("implementation", "review-round"))
                b_sha, h_sha = rng.choice(ranges)
                use_flat = rng.choice((True, False))
                blk = ev == "review-round" and rng.random() < 0.2
                elig = ev == "review-round" and not blk and rng.random() < 0.85
                repo_part, _, num = issue.partition("#")
                if use_flat:
                    flat = orch._clean_ref(f"https://{repo_part}/issues/{num}")
                    row = make_issue_row(
                        f"https://{repo_part}/issues/{num}", event=ev, base=b_sha, head=h_sha,
                        stored="legacy", stored_ref=flat, digest=f"d-{trial}-{idx}", eligible_review=elig, blocking=blk,
                    )
                else:
                    row = make_issue_row(
                        issue, event=ev, base=b_sha, head=h_sha, remotes={repo_part},
                        digest=f"d-{trial}-{idx}", eligible_review=elig, blocking=blk,
                    )
                rows.append(row)

            res = issue_mod.evaluate_linked_issue_edge(
                c, pr_target=f"{REPO}#41", pr_project="checkout", verified_base=BASE_SHA, verified_head=HEAD_SHA,
                live_links=links, live_source=source, rows=rows,
            )
            self.assertFalse(res.global_alias)
            self.assertFalse(res.moves_cap_spend)

            # Independent oracle.
            same_repo_links = [item for item in links if item.startswith(f"{REPO}#")]
            expected_blockers = tuple(
                r.digest for r in rows
                if r.blocking and any(
                    r.raw_ref == item or r.raw_ref == orch._clean_ref(f"https://{REPO}/issues/{item.split('#')[1]}")
                    for item in same_repo_links
                )
            )
            self.assertEqual(res.possible_blockers, expected_blockers, (trial, links, res))

            oracle_granted = False
            if source in ("adapter", "github") and len(links) == 1 and len(same_repo_links) == 1 and not expected_blockers:
                target_issue = links[0]
                flat_issue = orch._clean_ref(f"https://{REPO}/issues/{target_issue.split('#')[1]}")
                matching_impls = [
                    r.digest for r in rows
                    if r.event == "implementation" and (r.base, r.head) == (BASE_SHA, HEAD_SHA)
                    and r.raw_ref in (target_issue, flat_issue)
                ]
                matching_revs = [
                    r.digest for r in rows
                    if r.event == "review-round" and r.eligible_review and not r.blocking
                    and (r.base, r.head) == (BASE_SHA, HEAD_SHA)
                    and r.raw_ref in (target_issue, flat_issue)
                ]
                oracle_granted = len(set(matching_impls)) == 1 and len(set(matching_revs)) == 1

            self.assertEqual(res.granted, oracle_granted, (trial, links, source, res))


if __name__ == "__main__":
    unittest.main()
