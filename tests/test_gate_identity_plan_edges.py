"""Unit and property tests for shadow plan refSw (A3) scoped transfer edge."""

from dataclasses import replace
import random
import unittest
from unittest import mock

from tests._orch_test_support import orch

c = orch._sibling_module("orch_gate_contract")
plan_mod = orch._sibling_module("orch_gate_identity_plan_edges")

REPO = "forge.example/test/checkout"
C = f"{REPO}#41"
FORGE_5 = f"{REPO}#5"

# Exact fixture SHAs from tests/_gate_budget_cases.py for refSw parity verification.
SHA_B = "5a1d0a29b397bb477ce3ddd313112ac7cf0fc792"
SHA_H = "8b2baffcf985433d537d542586eebc51d4c7d637"
SHA_H2 = "fac82f5178d69cbff5d7b126d23aed4cc389f0b2"
SHA_F = "55575566e0fa49798859754afd4abe823ef4d36c"
SHA_CHILD = "1111111111111111111111111111111111111111"
SHA_SIB = "2222222222222222222222222222222222222222"
SHA_B2 = "3333333333333333333333333333333333333333"
SEED = 91008

LINEAGE_MAIN = (
    (SHA_B, SHA_H),
    (SHA_H, SHA_H2),
    (SHA_H2, SHA_F),
    (SHA_F, SHA_CHILD),
    (SHA_B, SHA_SIB),
    (SHA_B2, SHA_CHILD),
)


def derive_row(raw, *, project="checkout", stored="stored", remotes=(), position=None, digest=None):
    row = {"repo": project, "ref": (
        raw if stored == "stored" and "/" in raw and "#" in raw and "://" not in raw else orch._clean_ref(raw)
    )}
    if stored != "legacy":
        row["ref_identity"] = orch._refs.resolve_ref(orch, raw, project, remotes)
    return orch._refs.source_row(
        orch, row, raw=raw if stored == "input" else None, position=position, digest=digest,
    )


def plan_row(raw, *, event, base=SHA_B, head=SHA_H, project="checkout", remotes=(), digest="d-scope", position=0):
    return plan_mod.PlanLedgerRow(
        row=derive_row(raw, project=project, stored="stored", remotes=remotes, position=position, digest=digest),
        event=event,
        base=base,
        head=head,
        digest=digest,
        position=position,
        raw_ref=raw,
    )


def ex7_history(project="checkout"):
    return (
        plan_row("EX-7", event="implementation", base=SHA_B, head=SHA_H, project=project, digest="d-ex7-scope", position=0),
        plan_row("EX-7", event="review-round", base=SHA_B, head=SHA_H, project=project, digest="d-ex7-r1", position=1),
        plan_row("EX-7", event="review-round", base=SHA_B, head=SHA_H2, project=project, digest="d-ex7-r2", position=2),
    )


class PlanRefSwCommandFormattingTests(unittest.TestCase):
    def test_exact_spec_refsw_command_with_variables_and_verified_shas(self):
        with_vars = plan_mod.format_refsw_hold_command(plan_ref="EX-7")
        self.assertEqual(
            with_vars,
            'orch.py review-round --cap --repo-dir checkout --repo-name "$CANONICAL_PROJECT" '
            '--ref EX-7 --base "$REVIEW_BASE" --head "$REVIEW_HEAD" --ledger ledger.jsonl --catalog catalog.yaml',
        )

        with_shas = plan_mod.format_refsw_hold_command(plan_ref="EX-7", base=SHA_B, head=SHA_F)
        self.assertEqual(
            with_shas,
            'orch.py review-round --cap --repo-dir checkout --repo-name "$CANONICAL_PROJECT" '
            f"--ref EX-7 --base {SHA_B} --head {SHA_F} --ledger ledger.jsonl --catalog catalog.yaml",
        )

        # Shell quoting for special paths/refs and no self-alias in hold action.
        quoted = plan_mod.format_refsw_hold_command(
            plan_ref="plan/one", repo_dir="wt dir", base="not-a-sha", head=SHA_F,
            ledger="my ledger.jsonl", catalog="cat.yaml",
        )
        self.assertIn("--repo-dir 'wt dir'", quoted)
        self.assertIn('--base "$REVIEW_BASE"', quoted)
        self.assertIn(f"--head {SHA_F}", quoted)
        self.assertIn("--ledger 'my ledger.jsonl'", quoted)

        for op, expected_verb in (("review", "hold review"), ("land", "hold landing")):
            action = plan_mod.format_refsw_hold_action(
                operation=op, plan_ref="EX-7", new_ref=C, base=SHA_B, head=SHA_F,
            )
            self.assertIn(f"action: {expected_verb};", action)
            self.assertIn("EX-7", action)
            self.assertIn(f"'{C}'", action)
            self.assertIn(with_shas, action)
            self.assertNotIn("repo_aliases", action)
            self.assertNotIn("map checkout to checkout", action)


class PlanRefSwEvaluationTests(unittest.TestCase):
    def test_refsw_positive_ranged_and_rangeless_denial_only(self):
        entries = ex7_history()
        req = derive_row(C, project="checkout", stored="input", remotes={REPO}, position=3)

        # Ranged review-round / land-check hits refSw 29 hold with exact command and coinciding labels.
        ranged = plan_mod.evaluate_plan_refsw(
            c, req, entries, request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_F,
            lineage=LINEAGE_MAIN, operation="land",
        )
        self.assertTrue(ranged.matched)
        self.assertTrue(ranged.denial_only)
        self.assertTrue(ranged.carries_restriction)
        self.assertTrue(ranged.coverage_recheck_required)
        self.assertFalse(ranged.binding_verified)
        self.assertEqual(ranged.identity, c.Identity(c.SameItem.UNRESOLVED, c.LabelConflict("checkout", "checkout")))
        self.assertEqual(
            ranged.hold_command,
            'orch.py review-round --cap --repo-dir checkout --repo-name "$CANONICAL_PROJECT" '
            f"--ref EX-7 --base {SHA_B} --head {SHA_F} --ledger ledger.jsonl --catalog catalog.yaml",
        )
        self.assertNotIn("repo_aliases", ranged.hold_action)
        self.assertEqual(ranged.diagnostic.digest, "d-ex7-scope")
        self.assertEqual(ranged.diagnostic.to_dict()["edge_kind"], "plan_ref_switch")

        # Range-less selection uses verified checkout target and tip for DENIAL ONLY (never grants even with binding).
        valid_binding = plan_mod.PlanChangeBinding(
            scope_digest="d-ex7-scope", project="checkout", base=SHA_B, head=SHA_F,
            target=C, plan_ref="EX-7", verified_target_proof=True,
        )
        rangeless = plan_mod.evaluate_plan_refsw(
            c, req, entries, request_raw_ref=C, checkout_target_base=SHA_B, checkout_tip=SHA_F,
            lineage=LINEAGE_MAIN, binding=valid_binding, operation="review",
        )
        self.assertTrue(rangeless.matched)
        self.assertTrue(rangeless.denial_only)
        self.assertFalse(rangeless.binding_verified)
        self.assertEqual(rangeless.identity, c.Identity(c.SameItem.UNRESOLVED, c.LabelConflict("checkout", "checkout")))
        self.assertEqual(rangeless.diagnostic.reason, "rangeless_denial_only")
        self.assertEqual(rangeless.hold_command, ranged.hold_command)

    def test_refsw_exclusion_matrix(self):
        req = derive_row(C, project="checkout", stored="input", remotes={REPO}, position=5)

        # 1. Stacked child starting at parent's head (H, H2, or F), both ranged and range-less.
        entries = ex7_history()
        for parent_head in (SHA_H, SHA_H2, SHA_F):
            with self.subTest(stacked_base=parent_head):
                res = plan_mod.evaluate_plan_refsw(
                    c, req, entries, request_raw_ref=C, supplied_base=parent_head, supplied_head=SHA_CHILD,
                    lineage=LINEAGE_MAIN,
                )
                self.assertFalse(res.matched)
                self.assertEqual(res.exclusion_reason, "stacked_child")
                self.assertEqual(res.identity, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT))
                self.assertFalse(res.carries_restriction)

        stacked_rangeless = plan_mod.evaluate_plan_refsw(
            c, req, entries, request_raw_ref=C, checkout_target_base=SHA_H2, checkout_tip=SHA_CHILD,
            lineage=LINEAGE_MAIN,
        )
        self.assertFalse(stacked_rangeless.matched)
        self.assertEqual(stacked_rangeless.exclusion_reason, "stacked_child")

        # 2. Independently scoped sibling (same base B, divergent branch SHA_SIB).
        sibling = plan_mod.evaluate_plan_refsw(
            c, req, entries, request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_SIB,
            lineage=LINEAGE_MAIN,
        )
        self.assertFalse(sibling.matched)
        self.assertEqual(sibling.exclusion_reason, "independent_sibling")

        # 3. Already identified different forge item (pre-existing scope for C before EX-7, or disjoint scope).
        pre_existing_forge = (
            plan_row(C, event="implementation", base=SHA_B, head=SHA_H, remotes={REPO}, digest="d-c-early", position=0),
            plan_row("EX-7", event="implementation", base=SHA_B, head=SHA_H, digest="d-ex7-late", position=1),
            plan_row("EX-7", event="review-round", base=SHA_B, head=SHA_H2, digest="d-ex7-r1", position=2),
        )
        already = plan_mod.evaluate_plan_refsw(
            c, req, pre_existing_forge, request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_F,
            lineage=LINEAGE_MAIN,
        )
        self.assertFalse(already.matched)
        self.assertEqual(already.exclusion_reason, "already_identified_forge")

        # 4. Unrelated old forge #5 (qualified, hostless, bare, URL) or external PR-41 can NEVER be a local-plan source.
        for non_local in (FORGE_5, "test/checkout#5", "#5", f"https://{REPO}/pull/5", "PR-41"):
            with self.subTest(non_local=non_local):
                forge_hist = (
                    plan_row(non_local, event="implementation", base=SHA_B, head=SHA_H, remotes={REPO}, digest="d-f5", position=0),
                    plan_row(non_local, event="review-round", base=SHA_B, head=SHA_H2, remotes={REPO}, digest="d-f5r", position=1),
                )
                res = plan_mod.evaluate_plan_refsw(
                    c, req, forge_hist, request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_F,
                    lineage=LINEAGE_MAIN,
                )
                self.assertFalse(res.matched)
                self.assertEqual(res.exclusion_reason, "no_local_plan_scope")

        # 5. Missing local implementation provenance (review-only), unreviewed scope, broken chain, different checkout, different base.
        for reason, mod_entries, extra in (
            ("no_local_plan_scope", entries[1:], {}),
            ("no_local_plan_scope", entries[:1], {}),
            ("no_local_plan_scope", (entries[0], plan_row("EX-7", event="review-round", base=SHA_B, head=SHA_SIB, digest="d-bad", position=1)), {}),
            ("different_checkout", entries, {"same_checkout": False}),
            ("base_mismatch", entries, {"supplied_base": SHA_B2, "supplied_head": SHA_CHILD}),
            ("missing_range", entries, {"supplied_base": None, "supplied_head": None}),
        ):
            with self.subTest(reason=reason):
                kwargs = dict(request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_F, lineage=LINEAGE_MAIN)
                kwargs.update(extra)
                res = plan_mod.evaluate_plan_refsw(c, req, mod_entries, **kwargs)
                self.assertFalse(res.matched)
                self.assertEqual(res.exclusion_reason, reason)

        # 6. Local request is not a forge change.
        local_req = derive_row("EX-8", project="checkout", stored="input", position=5)
        not_forge = plan_mod.evaluate_plan_refsw(
            c, local_req, entries, request_raw_ref="EX-8", supplied_base=SHA_B, supplied_head=SHA_F,
            lineage=LINEAGE_MAIN,
        )
        self.assertFalse(not_forge.matched)
        self.assertEqual(not_forge.exclusion_reason, "not_forge_change")

    def test_explicit_verified_plan_change_binding_and_rejection_matrix(self):
        entries = ex7_history()
        req = derive_row(C, project="checkout", stored="input", remotes={REPO}, position=3)

        good_binding = plan_mod.PlanChangeBinding(
            scope_digest="d-ex7-scope", project="checkout", base=SHA_B, head=SHA_F,
            target=C, plan_ref="EX-7", verified_target_proof=True,
        )
        bound = plan_mod.evaluate_plan_refsw(
            c, req, entries, request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_F,
            lineage=LINEAGE_MAIN, binding=good_binding,
        )
        self.assertTrue(bound.matched)
        self.assertTrue(bound.binding_verified)
        self.assertFalse(bound.denial_only)
        self.assertTrue(bound.carries_restriction)
        self.assertTrue(bound.coverage_recheck_required)
        self.assertEqual(bound.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))
        self.assertIsNone(bound.hold_command)

        # Fetch-proven web PR URL and aliased project also work with an explicit verified canonical binding.
        web_url = f"https://{REPO}/pull/41"
        web_req = derive_row(web_url, project="alias-co", stored="input", remotes={REPO}, position=3)
        bound_web = plan_mod.evaluate_plan_refsw(
            c, web_req, entries, request_raw_ref=web_url, supplied_base=SHA_B, supplied_head=SHA_F,
            lineage=LINEAGE_MAIN, binding=good_binding, aliases={"alias-co": "checkout"},
        )
        self.assertTrue(bound_web.binding_verified)
        self.assertEqual(bound_web.identity, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED))

        # Invalid bindings fail closed into the refSw 29 hold.
        bad_bindings = (
            ("unverified_target", plan_mod.PlanChangeBinding("d-ex7-scope", "checkout", SHA_B, SHA_F, C, "EX-7", False)),
            ("scope_digest_mismatch", plan_mod.PlanChangeBinding("d-wrong", "checkout", SHA_B, SHA_F, C, "EX-7", True)),
            ("scope_digest_mismatch", plan_mod.PlanChangeBinding("d-ex7-scope", "checkout", SHA_B, SHA_F, C, "EX-9", True)),
            ("project_mismatch", plan_mod.PlanChangeBinding("d-ex7-scope", "other", SHA_B, SHA_F, C, "EX-7", True)),
            ("range_mismatch", plan_mod.PlanChangeBinding("d-ex7-scope", "checkout", SHA_B, SHA_H2, C, "EX-7", True)),
            ("target_mismatch", plan_mod.PlanChangeBinding("d-ex7-scope", "checkout", SHA_B, SHA_F, f"{REPO}#42", "EX-7", True)),
        )
        for reason, bad in bad_bindings:
            with self.subTest(reason=reason):
                res = plan_mod.evaluate_plan_refsw(
                    c, req, entries, request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_F,
                    lineage=LINEAGE_MAIN, binding=bad,
                )
                self.assertTrue(res.matched)
                self.assertFalse(res.binding_verified)
                self.assertTrue(res.denial_only)
                self.assertEqual(res.diagnostic.reason, reason)
                self.assertIsNotNone(res.hold_command)

        # Ambiguous multiple local plans cannot be silently resolved by a single binding.
        two_plans = (
            *entries,
            plan_row("EX-8", event="implementation", base=SHA_B, head=SHA_H, digest="d-ex8-scope", position=3),
            plan_row("EX-8", event="review-round", base=SHA_B, head=SHA_H2, digest="d-ex8-r1", position=4),
        )
        amb = plan_mod.evaluate_plan_refsw(
            c, req, two_plans, request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_F,
            lineage=LINEAGE_MAIN, binding=good_binding,
        )
        self.assertTrue(amb.matched)
        self.assertFalse(amb.binding_verified)
        self.assertEqual(amb.diagnostic.reason, "ambiguous_plan_transfer")
        self.assertEqual(amb.identity, c.Identity(c.SameItem.UNRESOLVED, c.LabelConflict("checkout", "checkout")))

    def test_r1_b1_b2_and_nits_3_9a_in_plan_refsw(self):
        entries = ex7_history()
        req = derive_row(C, project="checkout", stored="input", remotes={REPO}, position=5)

        # B1: validate_plan_change_binding must preserve non-github.com path case.
        ps = plan_mod.index_plan_scopes(c, entries, lineage=LINEAGE_MAIN)[0]
        ok_case, err_case = plan_mod.validate_plan_change_binding(
            plan_mod.PlanChangeBinding("d-ex7-scope", "checkout", SHA_B, SHA_F, "forge.example/Test/Checkout#41", "EX-7", True),
            plan_scope=ps, request_target=C, request_project="checkout", request_base=SHA_B, request_head=SHA_F,
            lineage=LINEAGE_MAIN,
        )
        self.assertFalse(ok_case)
        self.assertEqual(err_case, "target_mismatch")

        # B2: unverified, cross-project, or unrelated-repo rows must NEVER suppress refSw as already_identified_forge.
        for raw, stored in (
            ("#41", "stored"),
            ("forge.example/other/repo#41", "legacy"),
            ("forge.example/other/repo#41", "stored"),
            ("other/repo#41", "stored"),
            ("https://evil.example/a/b/pull/41", "input"),
        ):
            with self.subTest(bypass=raw, stored=stored):
                other = plan_mod.PlanLedgerRow(
                    derive_row(raw, project="other", stored=stored, position=0, digest="d-x"),
                    event="implementation", base=SHA_B, head=SHA_H, digest="d-x", position=0, raw_ref=raw,
                )
                shifted_ex7 = (
                    plan_row("EX-7", event="implementation", base=SHA_B, head=SHA_H, digest="d-s", position=1),
                    plan_row("EX-7", event="review-round", base=SHA_B, head=SHA_H, digest="d-r1", position=2),
                    plan_row("EX-7", event="review-round", base=SHA_B, head=SHA_H2, digest="d-r2", position=3),
                )
                res = plan_mod.evaluate_plan_refsw(
                    c, req, (other, *shifted_ex7), request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_F,
                    lineage=LINEAGE_MAIN,
                )
                self.assertTrue(res.matched, (raw, res))
                self.assertTrue(res.denial_only)
                self.assertIsNotNone(res.hold_command)

        # Nit 3: explicit issue URL on non-github.com cannot be verified by a PR PlanChangeBinding.
        issue_url = f"https://{REPO}/issues/41"
        issue_req = derive_row(issue_url, project="checkout", stored="input", remotes={REPO}, position=5)
        binding = plan_mod.PlanChangeBinding("d-ex7-scope", "checkout", SHA_B, SHA_F, C, "EX-7", True)
        issue_res = plan_mod.evaluate_plan_refsw(
            c, issue_req, entries, request_raw_ref=issue_url, supplied_base=SHA_B, supplied_head=SHA_F,
            lineage=LINEAGE_MAIN, binding=binding,
        )
        self.assertTrue(issue_res.matched)
        self.assertFalse(issue_res.binding_verified)
        self.assertTrue(issue_res.denial_only)

        # Nit 9a: later row with position=None must NOT be treated as earlier than plan with position=10.
        late_entries = (
            plan_row("EX-7", event="implementation", base=SHA_B, head=SHA_H, digest="d-ex7-scope", position=10),
            plan_row("EX-7", event="review-round", base=SHA_B, head=SHA_H2, digest="d-ex7-r1", position=11),
            plan_mod.PlanLedgerRow(
                derive_row(C, project="checkout", stored="stored", remotes={REPO}, position=None, digest="d-late"),
                event="implementation", base=SHA_B, head=SHA_F, digest="d-late", position=None, raw_ref=C,
            ),
        )
        late_res = plan_mod.evaluate_plan_refsw(
            c, req, late_entries, request_raw_ref=C, supplied_base=SHA_B, supplied_head=SHA_F,
            lineage=LINEAGE_MAIN,
        )
        self.assertTrue(late_res.matched, late_res)
        self.assertTrue(late_res.denial_only)

        # F2: proven non-github.com issue implementation must NOT suppress PR refSw hold as already_identified_forge.
        pr_url, iss_url = f"https://{REPO}/pull/41", f"https://{REPO}/issues/41"
        pr_req = derive_row(pr_url, project="checkout", stored="input", remotes={REPO}, position=5)
        iss_impl = plan_row(iss_url, event="implementation", base=SHA_B, head=SHA_H, remotes={REPO}, digest="d-iss", position=0)
        shifted = (
            plan_row("EX-7", event="implementation", base=SHA_B, head=SHA_H, digest="d-s", position=1),
            plan_row("EX-7", event="review-round", base=SHA_B, head=SHA_H, digest="d-r1", position=2),
            plan_row("EX-7", event="review-round", base=SHA_B, head=SHA_H2, digest="d-r2", position=3),
        )
        f2_res = plan_mod.evaluate_plan_refsw(
            c, pr_req, (iss_impl, *shifted), request_raw_ref=pr_url, supplied_base=SHA_B, supplied_head=SHA_F,
            lineage=LINEAGE_MAIN,
        )
        self.assertTrue(f2_res.matched, f2_res)
        self.assertTrue(f2_res.denial_only)
        self.assertIsNotNone(f2_res.hold_command)


class PlanRefSwLinearScopeCollapseTests(unittest.TestCase):
    """Repeated `orch scope` updates of one local plan are one plan only along a linear chain."""

    @staticmethod
    def history(*scopes):
        """One implementation plus review round per (local_id, head, digest, project)."""
        entries = []
        for local_id, head, digest, project in scopes:
            for event, row_digest in (("implementation", digest), ("review-round", f"{digest}-r")):
                entries.append(plan_row(
                    local_id, event=event, head=head, project=project, digest=row_digest, position=len(entries),
                ))
        return tuple(entries)

    def linear(self):
        return self.history(*(
            ("EX-7", head, f"d{n}", "checkout") for n, head in enumerate((SHA_H, SHA_H2, SHA_F), 1)
        ))

    def evaluate(self, entries, *, head=SHA_F, lineage=LINEAGE_MAIN, digest=None):
        binding = digest and plan_mod.PlanChangeBinding(digest, "checkout", SHA_B, head, C, "EX-7", True)
        req = derive_row(C, project="checkout", stored="input", remotes={REPO}, position=20)
        return plan_mod.evaluate_plan_refsw(
            c, req, entries, request_raw_ref=C, supplied_base=SHA_B, supplied_head=head,
            lineage=lineage, binding=binding,
        )

    def assert_ambiguous(self, res):
        self.assertEqual(res.diagnostic.reason, "ambiguous_plan_transfer")
        self.assertFalse(res.binding_verified)
        self.assertIsNone(res.plan_scope)

    def test_three_linear_scope_updates_collapse_to_latest(self):
        entries = self.linear()
        self.assertEqual(len(plan_mod.index_plan_scopes(c, entries, lineage=LINEAGE_MAIN)), 3)
        res = self.evaluate(entries)
        self.assertEqual(res.diagnostic.reason, "refsw_collision")
        self.assertEqual(res.diagnostic.digest, "d3")
        self.assertEqual(res.plan_scope.head, SHA_F)
        self.assertTrue(res.denial_only)
        self.assertIsNotNone(res.hold_command)

    def test_binding_digest_selects_its_scope_else_latest(self):
        entries = self.linear()
        for digest in ("d1", "d2", "d3"):
            with self.subTest(digest=digest):
                res = self.evaluate(entries, digest=digest)
                self.assertTrue(res.binding_verified, res.diagnostic)
                self.assertEqual(res.plan_scope.scope_digest, digest)
        unknown = self.evaluate(entries, digest="d-unknown")
        self.assertEqual((unknown.plan_scope.scope_digest, unknown.diagnostic.reason), ("d3", "scope_digest_mismatch"))
        repeated = self.history(("EX-7", SHA_H, "dup", "checkout"), ("EX-7", SHA_H2, "dup", "checkout"))
        self.assertEqual(self.evaluate(repeated, digest="dup").plan_scope.head, SHA_H2)

    def test_divergent_heads_stay_ambiguous(self):
        lineage = ((SHA_B, SHA_H), (SHA_B, SHA_SIB), (SHA_H, SHA_F), (SHA_SIB, SHA_F))
        impl_h, review_h, impl_sib, _ = self.history(
            ("EX-7", SHA_H, "d1", "checkout"), ("EX-7", SHA_SIB, "d2", "checkout"),
        )
        merged = plan_row("EX-7", event="review-round", head=SHA_F, digest="d-merge", position=3)
        entries = (impl_h, review_h, impl_sib, merged)
        self.assertEqual(len(plan_mod.index_plan_scopes(c, entries, lineage=lineage)), 2)
        self.assert_ambiguous(self.evaluate(entries, lineage=lineage, digest="d1"))

    def test_missing_position_stays_ambiguous(self):
        later = plan_row("EX-7", event="implementation", head=SHA_H2, digest="d2", position=1)
        ancestor = plan_row("EX-7", event="implementation", head=SHA_H, digest="d1", position=None)
        review = plan_row("EX-7", event="review-round", head=SHA_H2, digest="d-r", position=3)
        entries = (later, ancestor, review)
        self.assertEqual(len(plan_mod.index_plan_scopes(c, entries, lineage=LINEAGE_MAIN)), 2)
        self.assert_ambiguous(self.evaluate(entries, digest="d1"))

    def test_identical_heads_stay_ambiguous(self):
        entries = self.history(("EX-7", SHA_H, "d1", "checkout"), ("EX-7", SHA_H, "d2", "checkout"))
        self.assertEqual(len(plan_mod.index_plan_scopes(c, entries, lineage=LINEAGE_MAIN)), 2)
        self.assert_ambiguous(self.evaluate(entries, digest="d1"))

    def test_different_plan_identity_stays_ambiguous(self):
        for local_id, project in (("EX-8", "checkout"), ("EX-7", "other")):
            with self.subTest(local_id=local_id, project=project):
                entries = self.history(("EX-7", SHA_H, "d1", "checkout"), (local_id, SHA_H2, "d2", project))
                self.assert_ambiguous(self.evaluate(entries, digest="d1"))

    def test_different_base_stays_ambiguous(self):
        first, second, _ = plan_mod.index_plan_scopes(c, self.linear(), lineage=LINEAGE_MAIN)
        pair = [first, replace(second, base=SHA_B2)]
        with mock.patch.object(plan_mod, "_plan_match_candidates", return_value=(pair, None)):
            self.assert_ambiguous(self.evaluate(self.linear(), digest="d1"))


class PlanRefSwPropertyTests(unittest.TestCase):
    def test_seeded_91008_plan_refsw_dag_and_binding_invariants(self):
        rng = random.Random(SEED + 2)
        req = derive_row(C, project="checkout", stored="input", remotes={REPO}, position=10)

        for trial in range(120):
            scenario = rng.choice((
                "refsw_ranged", "refsw_rangeless", "refsw_bound", "refsw_bad_binding",
                "stacked", "sibling", "forge5", "no_scope", "no_review", "diff_checkout",
            ))
            entries = list(ex7_history())
            same_checkout = True
            s_base, s_head = SHA_B, SHA_F
            co_base, co_head = None, None
            binding = None

            if scenario == "refsw_rangeless":
                s_base = s_head = None
                co_base, co_head = SHA_B, SHA_F
                if rng.choice((True, False)):
                    binding = plan_mod.PlanChangeBinding("d-ex7-scope", "checkout", SHA_B, SHA_F, C, "EX-7", True)
            elif scenario == "refsw_bound":
                binding = plan_mod.PlanChangeBinding("d-ex7-scope", "checkout", SHA_B, SHA_F, C, "EX-7", True)
            elif scenario == "refsw_bad_binding":
                binding = plan_mod.PlanChangeBinding(
                    "d-ex7-scope", "checkout", SHA_B, SHA_F, C, "EX-7", verified_target_proof=False,
                )
            elif scenario == "stacked":
                s_base, s_head = rng.choice((SHA_H, SHA_H2, SHA_F)), SHA_CHILD
            elif scenario == "sibling":
                s_base, s_head = SHA_B, SHA_SIB
            elif scenario == "forge5":
                entries = [
                    plan_row(FORGE_5, event="implementation", base=SHA_B, head=SHA_H, remotes={REPO}, digest="d-5", position=0),
                    plan_row(FORGE_5, event="review-round", base=SHA_B, head=SHA_H2, remotes={REPO}, digest="d-5r", position=1),
                ]
            elif scenario == "no_scope":
                entries = entries[1:]
            elif scenario == "no_review":
                entries = entries[:1]
            elif scenario == "diff_checkout":
                same_checkout = False

            res = plan_mod.evaluate_plan_refsw(
                c, req, entries, request_raw_ref=C, same_checkout=same_checkout,
                supplied_base=s_base, supplied_head=s_head, checkout_target_base=co_base, checkout_tip=co_head,
                lineage=LINEAGE_MAIN, binding=binding,
            )
            expect_match = scenario in ("refsw_ranged", "refsw_rangeless", "refsw_bound", "refsw_bad_binding")
            self.assertEqual(res.matched, expect_match, (trial, scenario, res))
            self.assertEqual(res.binding_verified, scenario == "refsw_bound", (trial, scenario, res))
            if expect_match:
                self.assertTrue(res.coverage_recheck_required)
                self.assertTrue(res.carries_restriction)
                if not res.binding_verified:
                    self.assertTrue(res.denial_only)
                    self.assertIsNotNone(res.hold_command)
                    self.assertIn('--repo-name "$CANONICAL_PROJECT"', res.hold_command)
                    self.assertNotIn("repo_aliases", res.hold_action)
            else:
                self.assertFalse(res.carries_restriction)


if __name__ == "__main__":
    unittest.main()
