"""Tests for shadow locality (H1/A1/H7), policy history (R2-4/S3), H4 manual controls, and AST purity."""

import ast
import itertools
import os
from pathlib import Path
import random
import subprocess
import tempfile
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tools import repo_gate_imports

setUpModule = isolate_module

loc = orch._sibling_module("orch_gate_identity_locality")
io_mod = orch._sibling_module("orch_identity_locality_io")
SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts"
SEED = 91008
SHA_A = "a" * 40
SHA_B = "b" * 40
SHA_C = "c" * 40
SHA_D = "d" * 40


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


class PureModuleAstPurityTests(unittest.TestCase):
    def test_locality_and_moves_modules_pass_gate_import_ast_purity(self):
        sources = {
            Path(path.name): path.read_text(encoding="utf-8")
            for path in sorted(SCRIPTS_DIR.glob("orch_*.py"))
        }
        paths = {repo_gate_imports._source_module(path): path for path in sources}
        for filename in ("orch_gate_identity_locality.py", "orch_gate_identity_moves.py"):
            rel = Path(filename)
            tree = ast.parse(sources[rel], filename=filename, feature_version=(3, 10))
            for role in ("contract", "rule"):
                with self.subTest(module=filename, role=role):
                    violations = [
                        (line, offender, edit)
                        for line, offender, edit, _ in repo_gate_imports._inspect_module(tree, rel, role, paths)
                        if edit
                    ]
                    self.assertEqual(violations, [])


class DirectLocalityWitnessTests(unittest.TestCase):
    def test_witness1_same_authority_and_full_path_verified_vs_failed_claim(self):
        req = loc.RowLocalityInput(
            row_id="req", project="beta", item_tokens=("41",),
            authority="forge.example", repo_path="team/alpha", path_verified=True,
        )
        verified_cand = loc.RowLocalityInput(
            row_id="c1", project="alpha", item_tokens=("41",),
            authority="FORGE.EXAMPLE", repo_path="team/alpha", path_verified=True,
        )
        failed_claim_cand = loc.RowLocalityInput(
            row_id="c2", project="alpha", item_tokens=("41",),
            authority="forge.example", repo_path="team/alpha", path_verified=False,
        )
        ev = loc.LocalityEvidence()
        res_verified = loc.evaluate_direct_locality(req, verified_cand, ev)
        self.assertTrue(res_verified.local)
        self.assertFalse(res_verified.same_project)
        self.assertFalse(res_verified.deny_only)
        self.assertEqual(res_verified.witnesses, (loc.LocalityWitnessKind.PATH_OR_ALIAS,))

        res_failed = loc.evaluate_direct_locality(req, failed_claim_cand, ev)
        self.assertTrue(res_failed.local)
        self.assertTrue(res_failed.deny_only)
        self.assertFalse(res_failed.can_establish_same)
        self.assertFalse(res_failed.can_authorize_transfer)
        self.assertEqual(res_failed.witnesses, (loc.LocalityWitnessKind.PATH_OR_ALIAS,))

    def test_witness1_github_case_folding_vs_other_hosts(self):
        gh_req = loc.RowLocalityInput("r", "p1", ("7",), authority="github.com", repo_path="Team/App", path_verified=True)
        gh_cand = loc.RowLocalityInput("c", "p2", ("7",), authority="github.com", repo_path="team/app", path_verified=True)
        self.assertTrue(loc.evaluate_direct_locality(gh_req, gh_cand, loc.LocalityEvidence()).local)

        gl_req = loc.RowLocalityInput("r", "p1", ("7",), authority="gitlab.example", repo_path="Team/App", path_verified=True)
        gl_cand = loc.RowLocalityInput("c", "p2", ("7",), authority="gitlab.example", repo_path="team/app", path_verified=True)
        self.assertFalse(loc.evaluate_direct_locality(gl_req, gl_cand, loc.LocalityEvidence()).local)

    def test_witness1_rejects_shared_host_basename_unrelated_alias_and_dir_name(self):
        req = loc.RowLocalityInput(
            row_id="req", project="beta", item_tokens=("41",),
            authority="forge.example", repo_path="org2/web", path_verified=True,
            checkout_identity="web",
        )
        cases = (
            ("shared-host", loc.RowLocalityInput("c1", "alpha", ("41",), authority="forge.example", repo_path="org1/other", path_verified=True)),
            ("shared-basename", loc.RowLocalityInput("c2", "alpha", ("41",), authority="forge.example", repo_path="org1/web", path_verified=True)),
            ("dir-name-only", loc.RowLocalityInput("c3", "alpha", ("41",), checkout_identity="web")),
            ("bare-host-only", loc.RowLocalityInput("c4", "alpha", ("41",), checkout_identity="forge.example")),
        )
        ev = loc.LocalityEvidence(
            aliases=(("zzz", "alpha"), ("alpha", "alpha")),
            checkout_identities=("web", "forge.example", "forge.example/org2/web"),
        )
        for label, cand in cases:
            with self.subTest(case=label):
                res = loc.evaluate_direct_locality(req, cand, ev)
                self.assertFalse(res.local)
                self.assertEqual(res.witnesses, ())

    def test_witness1_verified_alias_and_checkout_fetch_identity(self):
        req = loc.RowLocalityInput("req", "new-app", ("41",))
        cand = loc.RowLocalityInput("c1", "legacy-app", ("41",))
        ev = loc.LocalityEvidence(aliases=(("legacy-app", "mid-app"), ("mid-app", "new-app")))
        res = loc.evaluate_direct_locality(req, cand, ev)
        self.assertTrue(res.local)
        self.assertTrue(res.same_project)
        self.assertTrue(res.can_establish_same)
        self.assertEqual(res.witnesses, (loc.LocalityWitnessKind.PATH_OR_ALIAS,))

        req_fetch = loc.RowLocalityInput("req", "beta", ("41",))
        cand_fetch = loc.RowLocalityInput("c2", "alpha", ("41",), checkout_identity="forge.example/team/shared")
        ev_fetch = loc.LocalityEvidence(checkout_identities=("forge.example/team/shared",))
        res_fetch = loc.evaluate_direct_locality(req_fetch, cand_fetch, ev_fetch)
        self.assertTrue(res_fetch.local)
        self.assertFalse(res_fetch.same_project)
        self.assertEqual(res_fetch.witnesses, (loc.LocalityWitnessKind.PATH_OR_ALIAS,))

    def test_witness2_all_six_commit_fields_and_failed_lookup_does_not_cancel(self):
        req = loc.RowLocalityInput("req", "other", ("41",), authority="forge.example", repo_path="t/r", path_verified=True)
        for field in loc.COMMIT_WITNESS_FIELDS:
            with self.subTest(field=field):
                commits = io_mod.extract_row_commits({field: SHA_A})
                self.assertEqual(commits, (SHA_A,))
                cand = loc.RowLocalityInput("c", "checkout", ("41",), commits=commits)
                res = loc.evaluate_direct_locality(req, cand, loc.LocalityEvidence(present_commits=frozenset({SHA_A})))
                self.assertTrue(res.local)
                self.assertFalse(res.same_project)
                self.assertEqual(res.witnesses, (loc.LocalityWitnessKind.COMMIT_OR_LINEAGE,))

        cand_with_path = loc.RowLocalityInput(
            "c", "checkout", ("41",), authority="forge.example", repo_path="t/r", path_verified=True, commits=(SHA_B,),
        )
        res_failed_lookup = loc.evaluate_direct_locality(req, cand_with_path, loc.LocalityEvidence(present_commits=frozenset()))
        self.assertTrue(res_failed_lookup.local)
        self.assertEqual(res_failed_lookup.witnesses, (loc.LocalityWitnessKind.PATH_OR_ALIAS,))

    def test_witness3_repo_name_history_is_strictly_deny_only(self):
        req = loc.RowLocalityInput("req", "other", ("EX-7",))
        cand = loc.RowLocalityInput("c1", "checkout", ("EX-7",))
        ev = loc.LocalityEvidence(declared_repo_history=frozenset({"checkout", "other"}))
        res = loc.evaluate_direct_locality(req, cand, ev)
        self.assertTrue(res.local)
        self.assertFalse(res.same_project)
        self.assertTrue(res.deny_only)
        self.assertFalse(res.can_establish_same)
        self.assertFalse(res.can_authorize_transfer)
        self.assertEqual(res.witnesses, (loc.LocalityWitnessKind.REPO_NAME_HISTORY,))

    def test_witness4_scoped_relation_connects_subjects(self):
        req = loc.RowLocalityInput("req", "beta", ("41",), subject_id="pr:41")
        cand = loc.RowLocalityInput("c1", "alpha", ("EX-7",), subject_id="plan:EX-7")
        ev = loc.LocalityEvidence(scoped_relations=frozenset({("pr:41", "plan:EX-7")}))
        res = loc.evaluate_direct_locality(req, cand, ev)
        self.assertTrue(res.local)
        self.assertFalse(res.deny_only)
        self.assertEqual(res.witnesses, (loc.LocalityWitnessKind.SCOPED_RELATION,))

    def test_shared_checkout_alone_never_connects_different_items(self):
        req = loc.RowLocalityInput("req", "checkout", ("41",), authority="forge.example", repo_path="t/r", path_verified=True)
        cand = loc.RowLocalityInput("c1", "checkout", ("5",), authority="forge.example", repo_path="t/r", path_verified=True, commits=(SHA_A,))
        ev = loc.LocalityEvidence(present_commits=frozenset({SHA_A}))
        res = loc.evaluate_direct_locality(req, cand, ev)
        self.assertFalse(res.local)


class AttemptAggregationAndAntiBridgeTests(unittest.TestCase):
    def test_aggregates_within_original_project_and_bound_attempt_only(self):
        req = loc.RowLocalityInput("req", "wt-abc", ("41",))
        candidates = (
            loc.RowLocalityInput("r1", "checkout", ("41",), commits=(SHA_A,), attempt_key="att-1"),
            loc.RowLocalityInput("r2", "checkout", ("41",), commits=(), attempt_key="att-1"),
            loc.RowLocalityInput("r3", "checkout", ("41",), commits=(), attempt_key=None),
            loc.RowLocalityInput("r4", "checkout", ("41",), commits=(), attempt_key="att-2"),
            loc.RowLocalityInput("r5", "beta", ("41",), commits=(SHA_B,), attempt_key="att-1"),
            loc.RowLocalityInput("r6", "checkout", ("5",), commits=(), attempt_key="att-1"),
            loc.RowLocalityInput("r7", "checkout", ("41",), commits=(), parent_row_id="r1", parent_conflict=True),
        )
        ev = loc.LocalityEvidence(present_commits=frozenset({SHA_A}))
        results = {res.row_id: res for res in loc.aggregate_locality(req, candidates, ev)}

        self.assertTrue(results["r1"].local)
        self.assertFalse(results["r1"].aggregated_from_attempt)
        self.assertTrue(results["r2"].local)
        self.assertTrue(results["r2"].aggregated_from_attempt)
        self.assertTrue(results["r3"].local)
        self.assertTrue(results["r3"].aggregated_from_attempt)
        self.assertFalse(results["r4"].local)
        self.assertFalse(results["r5"].local)
        self.assertFalse(results["r6"].local)
        self.assertFalse(results["r7"].local)

    def test_unique_bound_parent_inherits_witness_and_alias_cycle_is_deterministic(self):
        req = loc.RowLocalityInput("req", "other", ("41",))
        parent = loc.RowLocalityInput("p1", "checkout", ("41",), commits=(SHA_A,), attempt_key="att-p")
        child = loc.RowLocalityInput("c1", "checkout", ("41",), commits=(), attempt_key="att-c", parent_row_id="p1", parent_conflict=False)
        results = {res.row_id: res for res in loc.aggregate_locality(req, (parent, child), loc.LocalityEvidence(present_commits=frozenset({SHA_A})))}
        self.assertTrue(results["c1"].local)
        self.assertTrue(results["c1"].aggregated_from_attempt)

        cycle = loc.resolve_project_aliases({"zeta": "alpha", "alpha": "zeta"})
        self.assertEqual(cycle, {"zeta": "alpha", "alpha": "alpha"})

    def test_parent_conflict_vetoes_parent_inheritance_and_sibling_seeding(self):
        req = loc.RowLocalityInput("req", "other", ("41",))
        ev = loc.LocalityEvidence(present_commits=frozenset({SHA_A}))

        conflicting_parent = loc.RowLocalityInput(
            "p1", "checkout", ("41",), commits=(SHA_A,), parent_conflict=True,
        )
        child = loc.RowLocalityInput(
            "c1", "checkout", ("41",), commits=(), parent_row_id="p1", parent_conflict=False,
        )
        parent_res = {res.row_id: res for res in loc.aggregate_locality(req, (conflicting_parent, child), ev)}
        self.assertTrue(parent_res["p1"].local)
        self.assertFalse(parent_res["c1"].local)

        conflicting_sibling = loc.RowLocalityInput(
            "s1", "checkout", ("41",), commits=(SHA_A,), attempt_key="att-1", parent_conflict=True,
        )
        clean_sibling_attempt = loc.RowLocalityInput(
            "s2", "checkout", ("41",), commits=(), attempt_key="att-1", parent_conflict=False,
        )
        clean_sibling_project = loc.RowLocalityInput(
            "s3", "checkout", ("41",), commits=(), attempt_key=None, parent_conflict=False,
        )
        sib_res = {
            res.row_id: res
            for res in loc.aggregate_locality(req, (conflicting_sibling, clean_sibling_attempt, clean_sibling_project), ev)
        }
        self.assertTrue(sib_res["s1"].local)
        self.assertFalse(sib_res["s2"].local)
        self.assertFalse(sib_res["s3"].local)

    def test_anti_bridge_never_propagates_transitively_through_another_project_or_item(self):
        req = loc.RowLocalityInput("req", "gamma", ("41",))
        candidates = (
            loc.RowLocalityInput("alpha-41", "alpha", ("41",), commits=(SHA_A, SHA_B), attempt_key="a1"),
            loc.RowLocalityInput("beta-41", "beta", ("41",), commits=(SHA_B, SHA_C), attempt_key="a1"),
            loc.RowLocalityInput("alpha-5", "alpha", ("5",), commits=(SHA_A,), attempt_key="a2"),
            loc.RowLocalityInput("alpha-42", "alpha", ("42",), commits=(), attempt_key="a2"),
        )
        ev = loc.LocalityEvidence(present_commits=frozenset({SHA_A}))
        results = {res.row_id: res for res in loc.aggregate_locality(req, candidates, ev)}
        self.assertTrue(results["alpha-41"].local)
        self.assertFalse(results["beta-41"].local)
        self.assertFalse(results["alpha-5"].local)
        self.assertFalse(results["alpha-42"].local)


class S3AndS5ConflictHoldTests(unittest.TestCase):
    def test_r24_history_hold_names_exact_next_command_and_a1_exception_interaction(self):
        hold_review = loc.format_r24_history_conflict_hold(
            "other", "EX-7", operation="review",
            authoritative_projects=("other",),
            declared_repo_history=frozenset({"checkout", "other"}),
        )
        self.assertEqual(hold_review.rc, 3)
        self.assertEqual(hold_review.verb, "review")
        self.assertEqual(
            hold_review.action_line,
            'action: hold review; name the canonical project and run orch.py review-round --cap '
            '--repo-dir other --repo-name "$CANONICAL_PROJECT" --ref EX-7 --ledger ledger.jsonl --catalog catalog.yaml',
        )
        self.assertEqual(hold_review.verified_projects, ("other",))
        self.assertEqual(hold_review.historical_excluded, ("checkout",))
        self.assertEqual(hold_review.data_lines, ("verified projects: other",))
        self.assertNotIn("checkout", hold_review.action_line)
        self.assertNotIn("checkout", "\n".join(hold_review.data_lines))
        self.assertIn("deny-only", hold_review.a1_verified_project_interaction)
        self.assertIn("A1", hold_review.a1_verified_project_interaction)

        hold_land = loc.format_r24_history_conflict_hold(
            "other", "EX-7", operation="landing",
            authoritative_projects=(),
            declared_repo_history=frozenset({"checkout"}),
        )
        self.assertTrue(hold_land.action_line.startswith("action: hold landing;"))
        self.assertEqual(hold_land.data_lines, ())
        self.assertEqual(hold_land.verified_projects, ())
        self.assertEqual(hold_land.historical_excluded, ("checkout",))

    def test_foreign_land_hold_s5_template(self):
        hold = loc.format_foreign_land_hold("wt-abc", "forge.example/test/checkout#41")
        self.assertEqual(
            hold.action_line,
            'action: hold landing; run orch.py land-check --repo wt-abc --repo-name "$CANONICAL_PROJECT" '
            "--ref 'forge.example/test/checkout#41' --risk low --base \"$REVIEW_BASE\" --head \"$REVIEW_HEAD\" "
            "--ledger ledger.jsonl --catalog catalog.yaml",
        )


class H4OrdinaryManualControlsTests(unittest.TestCase):
    def test_single_recorded_project_resolves_for_unnamed_manual_land_without_persisting_alias(self):
        cand = loc.ManualControlCandidate(
            project="checkout", base=SHA_A, head=SHA_B,
            on_current_lineage=True, full_eligible_review=True, matching_implementation=True,
        )
        facts = loc.ManualControlInput(
            explicit_project=None, is_unnamed_manual_land_or_plan=True,
            verified_base=SHA_A, verified_head=SHA_B, candidates=(cand,),
            possible_spend=1, spend_limit=2,
        )
        res = loc.resolve_ordinary_manual_project(facts)
        self.assertEqual(res.status, loc.ManualResolutionStatus.RESOLVED)
        self.assertEqual(res.resolved_project, "checkout")
        self.assertFalse(res.persist_alias)
        self.assertFalse(res.used_basename)

    def test_h4_disabled_by_explicit_conflict_two_labels_or_controlling_history(self):
        good = loc.ManualControlCandidate("checkout", SHA_A, SHA_B, True, True, True)
        second_label = loc.ManualControlCandidate("other", SHA_A, SHA_B, True, True, True)
        blocked = loc.ManualControlCandidate("checkout", SHA_A, SHA_B, True, True, True, has_blocker=True)

        conflict = loc.resolve_ordinary_manual_project(loc.ManualControlInput(
            explicit_project="wt-abc", is_unnamed_manual_land_or_plan=True,
            verified_base=SHA_A, verified_head=SHA_B, candidates=(good,),
        ))
        self.assertEqual(conflict.status, loc.ManualResolutionStatus.LABEL_CONFLICT)

        two_labels = loc.resolve_ordinary_manual_project(loc.ManualControlInput(
            explicit_project=None, is_unnamed_manual_land_or_plan=True,
            verified_base=SHA_A, verified_head=SHA_B, candidates=(good, second_label),
        ))
        self.assertEqual(two_labels.status, loc.ManualResolutionStatus.MISSING_PROJECT)

        for label, extra in (
            ("capped-rnf", dict(possible_spend=2, spend_limit=2)),
            ("known-controlling", dict(known_controlling_history=True)),
            ("blocker", dict(candidates=(good, blocked))),
            ("off-lineage", dict(candidates=(loc.ManualControlCandidate("checkout", SHA_A, SHA_B, False, True, True),))),
            ("missing-impl", dict(candidates=(loc.ManualControlCandidate("checkout", SHA_A, SHA_B, True, True, False),))),
            ("blank-project-candidate", dict(candidates=(good, loc.ManualControlCandidate("   ", SHA_A, SHA_B, True, True, True)))),
        ):
            with self.subTest(case=label):
                kwargs = dict(
                    explicit_project=None, is_unnamed_manual_land_or_plan=True,
                    verified_base=SHA_A, verified_head=SHA_B, candidates=(good,),
                )
                kwargs.update(extra)
                res = loc.resolve_ordinary_manual_project(loc.ManualControlInput(**kwargs))
                self.assertEqual(res.status, loc.ManualResolutionStatus.MISSING_PROJECT)
                self.assertIsNone(res.resolved_project)


class GitLocalityAdapterTests(unittest.TestCase):
    def test_batch_check_commits_and_committed_repo_name_history_exclude_inferred(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "inferred-dir"
            root.mkdir()
            _git(root, "init", "-q")
            _git(root, "remote", "add", "origin", "https://forge.example/org/inferred-remote.git")
            (root / ".agents").mkdir()
            policy = root / ".agents/orchestration.md"
            policy.write_text("## Orchestration\n- Repo-name: checkout\n", encoding="utf-8")
            _git(root, "add", ".agents/orchestration.md")
            _git(root, "commit", "-qm", "declare checkout")
            first_sha = _git(root, "rev-parse", "HEAD")

            policy.write_text("## Orchestration\n- Repo-name: other\n", encoding="utf-8")
            _git(root, "commit", "-qam", "rename to other")
            second_sha = _git(root, "rev-parse", "HEAD")
            tree_sha = _git(root, "rev-parse", "HEAD^{tree}")

            present = io_mod.batch_check_present_commits(str(root), (first_sha, second_sha, tree_sha, SHA_D))
            self.assertEqual(present, frozenset({first_sha, second_sha}))

            history = io_mod.read_committed_repo_name_history(orch, str(root), base_tip=first_sha)
            self.assertEqual(history.current_authoritative, "other")
            self.assertEqual(history.committed_names, frozenset({"checkout", "other"}))
            self.assertEqual(history.historical_only_names, frozenset({"checkout"}))
            self.assertNotIn("inferred-dir", history.committed_names)
            self.assertNotIn("inferred-remote", history.committed_names)

            evidence = io_mod.gather_locality_evidence(
                orch, str(root),
                raw_assets={"preferences": {"ledger": {"repo_aliases": {"old-other": "other"}}}},
                rows=({"old_head": first_sha},),
                base_tip=first_sha,
            )
            self.assertIn(first_sha, evidence.present_commits)
            self.assertIn("checkout", evidence.declared_repo_history)
            self.assertIn("forge.example/org/inferred-remote", evidence.checkout_identities)
            self.assertEqual(evidence.authoritative_projects, ("old-other", "other"))

    def test_agents_md_policy_history_is_also_read_deny_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "agents-dir"
            root.mkdir()
            _git(root, "init", "-q")
            agents_md = root / "AGENTS.md"
            agents_md.write_text("## Orchestration\n- Repo-name: alpha-legacy\n", encoding="utf-8")
            _git(root, "add", "AGENTS.md")
            _git(root, "commit", "-qm", "declare in AGENTS.md")
            agents_md.write_text("## Orchestration\n- Repo-name: alpha-now\n", encoding="utf-8")
            _git(root, "commit", "-qam", "rename in AGENTS.md")
            history = io_mod.read_committed_repo_name_history(orch, str(root))
            self.assertEqual(history.current_authoritative, "alpha-now")
            self.assertEqual(history.historical_only_names, frozenset({"alpha-legacy"}))

            aliased_history = io_mod.read_committed_repo_name_history(
                orch, str(root), aliases={"alpha-legacy": "alpha-now"},
            )
            self.assertEqual(aliased_history.current_authoritative, "alpha-now")
            self.assertEqual(aliased_history.historical_only_names, frozenset())

            option_tip_history = io_mod.read_committed_repo_name_history(
                orch, str(root), base_tip="--all",
            )
            self.assertEqual(option_tip_history.current_authoritative, "alpha-now")
            self.assertEqual(option_tip_history.historical_only_names, frozenset({"alpha-legacy"}))
            self.assertIsNone(io_mod._safe_base_tip("--all"))
            self.assertIsNone(io_mod._safe_base_tip("not-a-sha"))
            self.assertEqual(io_mod._safe_base_tip(SHA_A), SHA_A)
            self.assertEqual(io_mod.extract_row_commits({"base": "a" * 50}), ())
            self.assertFalse(
                loc.evaluate_direct_locality(
                    loc.RowLocalityInput("r", "other", ("41",)),
                    loc.RowLocalityInput("c", "checkout", ("41",), commits=("a" * 50,)),
                    loc.LocalityEvidence(present_commits=frozenset({"a" * 50})),
                ).local
            )


class LocalityPropertyTests(unittest.TestCase):
    def test_seeded_locality_invariants(self):
        axes = (
            ("checkout", "other", "wt-abc"),
            ("checkout", "other", "beta"),
            ("41", "42"),
            (False, True),
            (False, True),
            (False, True),
            (False, True),
        )
        rng = random.Random(SEED)
        cells = list(itertools.product(*axes))
        rng.shuffle(cells)

        def check_cell(cell):
            req_proj, cand_proj, cand_tok, same_path, commit_hit, history_hit, path_verified = cell
            req = loc.RowLocalityInput(
                "req", req_proj, ("41",),
                authority="forge.example", repo_path="team/alpha", path_verified=path_verified,
            )
            cand = loc.RowLocalityInput(
                "cand", cand_proj, (cand_tok,),
                authority="forge.example",
                repo_path="team/alpha" if same_path else "team/beta",
                path_verified=path_verified,
                commits=(SHA_A,) if commit_hit else (SHA_D,),
            )
            ev = loc.LocalityEvidence(
                present_commits=frozenset({SHA_A}),
                declared_repo_history=frozenset({cand_proj}) if history_hit else frozenset(),
            )
            res = loc.evaluate_direct_locality(req, cand, ev)
            if cand_tok != "41":
                return None if not res.local else ("disjoint-token-local", res)
            if req_proj == cand_proj:
                return None if (res.local and res.same_project and res.can_establish_same) else ("same-project", res)
            expected_local = same_path or commit_hit or history_hit
            if res.local != expected_local:
                return ("local-mismatch", expected_local, res)
            if res.can_establish_same:
                return ("unlike-can-establish-same", res)
            only_deny = (history_hit or (same_path and not path_verified)) and not commit_hit and not (same_path and path_verified)
            if res.local and res.deny_only != only_deny:
                return ("deny-only-mismatch", only_deny, res)
            return None

        for cell in cells:
            err = check_cell(cell)
            if err is not None:
                while True:
                    for i, axis in enumerate(axes):
                        simpler = (*cell[:i], axis[0], *cell[i + 1:])
                        if simpler != cell and check_cell(simpler) is not None:
                            cell = simpler
                            break
                    else:
                        self.fail((SEED, cell, check_cell(cell)))
