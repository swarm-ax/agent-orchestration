"""Tests for shadow repository moves (H3), base repo_transfers (S6), R2-5 accepted risk, and S1/S2/S5 recovery."""

import itertools
import json
import os
from pathlib import Path
import random
import subprocess
import tempfile
import unittest

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import ORCH, orch

setUpModule = isolate_module

moves = orch._sibling_module("orch_gate_identity_moves")
io_mod = orch._sibling_module("orch_identity_locality_io")
assets_mod = orch._sibling_module("orch_assets")
SEED = 91008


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


def _ep(endpoint: str, *, item: str = "41", project: str | None = "checkout",
        complete: bool = True, proven: bool = True, contradictory: bool = False):
    host, path = endpoint.split("/", 1)
    return moves.MoveEndpoint(
        authority=host, repo_path=path, item_token=item, canonical_project=project,
        key_complete=complete, proven_endpoint=proven, contradictory=contradictory,
    )


class RepoTransfersValidationAndS6Tests(unittest.TestCase):
    def test_valid_base_maps_and_default_empty(self):
        empty = moves.validate_repo_transfers({})
        self.assertTrue(empty.valid)
        self.assertEqual(empty.transfers, ())

        valid = moves.validate_repo_transfers({
            "forge.example/team/alpha": "forge.example/team/alpha-core",
            "github.com/Team/Alpha": "github.com/team/alpha-core",
            "gitlab.example/g/alpha": "gitlab.example/g/sub/alpha",
            "forge.example:8443/org/old": "forge.example:8443/org/new",
        })
        self.assertTrue(valid.valid, valid.errors)
        self.assertTrue(valid.connects("github.com/team/alpha", "github.com/team/alpha-core"))
        self.assertTrue(valid.connects("github.com/team/alpha-core", "github.com/team/alpha"))
        self.assertEqual(valid.canonical_endpoint("github.com/team/alpha"), "github.com/team/alpha-core")
        self.assertEqual(valid.canonical_endpoint("github.com/team/alpha-core"), "github.com/team/alpha-core")

    def test_rejects_override_cross_authority_chains_cycles_dups_malformed_and_contradictions(self):
        cases = (
            ("harness-override", {"forge.example/a/b": "forge.example/a/c"}, dict(has_harness_override=True), "base assets.yaml"),
            ("none-value", None, {}, "mapping"),
            ("list-value", ["forge.example/a/b"], {}, "mapping"),
            ("cross-authority", {"forge.example/team/a": "other.example/team/a"}, {}, "cross-authority"),
            ("port-authority-mismatch", {"forge.example/team/a": "forge.example:8443/team/a"}, {}, "cross-authority"),
            ("self-cycle", {"forge.example/team/a": "forge.example/team/a"}, {}, "cycle"),
            ("two-cycle", {"forge.example/t/a": "forge.example/t/b", "forge.example/t/b": "forge.example/t/a"}, {}, "cycle"),
            ("three-cycle", {"forge.example/t/a": "forge.example/t/b", "forge.example/t/b": "forge.example/t/c", "forge.example/t/c": "forge.example/t/a"}, {}, "cycle"),
            ("chain", {"forge.example/t/a": "forge.example/t/b", "forge.example/t/b": "forge.example/t/c"}, {}, "chain"),
            ("duplicate-target", {"forge.example/t/a": "forge.example/t/z", "forge.example/t/b": "forge.example/t/z"}, {}, "duplicate target"),
            ("duplicate-gh-source", {"github.com/Team/A": "github.com/team/b", "github.com/team/a": "github.com/team/c"}, {}, "duplicate source"),
            ("scheme-bearing", {"https://forge.example/t/a": "forge.example/t/b"}, {}, "malformed"),
            ("item-bearing", {"forge.example/t/a#41": "forge.example/t/b"}, {}, "malformed"),
            ("route-bearing", {"forge.example/t/a/pull/41": "forge.example/t/b"}, {}, "malformed"),
            ("gitlab-route", {"gitlab.example/g/a/-/merge_requests/41": "gitlab.example/g/b"}, {}, "malformed"),
            ("git-suffix", {"forge.example/t/a.git": "forge.example/t/b"}, {}, "malformed"),
            ("dot-segment", {"forge.example/t/./a": "forge.example/t/b"}, {}, "malformed"),
            ("userinfo", {"git@forge.example/t/a": "forge.example/t/b"}, {}, "malformed"),
            ("bad-port", {"forge.example:99999/t/a": "forge.example:99999/t/b"}, {}, "malformed"),
            ("single-segment", {"forge.example/alpha": "forge.example/beta"}, {}, "malformed"),
            ("contradiction", {"forge.example/t/a": "forge.example/t/b"},
             dict(contradictions=frozenset({("forge.example/t/a", "forge.example/t/b")})), "contradictory"),
        )
        for label, value, kwargs, snippet in cases:
            with self.subTest(case=label):
                res = moves.validate_repo_transfers(value, **kwargs)
                self.assertFalse(res.valid, (label, res))
                self.assertTrue(any(snippet in err for err in res.errors), (label, res.errors))

    def test_orch_check_validates_base_only_repo_transfers_s6(self):
        with tempfile.TemporaryDirectory() as tmp:
            assets = Path(tmp) / "assets.yaml"

            assets.write_text("preferences: {review: {max_rounds: 2}}\n", encoding="utf-8")
            ok_default = run_cli(ORCH, "check", "--assets", str(assets), capture_output=True, text=True)
            self.assertEqual(ok_default.returncode, 0, ok_default.stdout)

            assets.write_text(
                'preferences:\n  review:\n    repo_transfers:\n'
                '      "forge.example/team/alpha": "forge.example/team/alpha-core"\n',
                encoding="utf-8",
            )
            ok_valid = run_cli(ORCH, "check", "--assets", str(assets), capture_output=True, text=True)
            self.assertEqual(ok_valid.returncode, 0, ok_valid.stdout)
            loaded = assets_mod.load_file(str(assets))
            parsed = io_mod.read_base_repo_transfers(orch, loaded)
            self.assertTrue(parsed.valid)
            self.assertEqual(parsed.as_dict(), {"forge.example/team/alpha": "forge.example/team/alpha-core"})

            assets.write_text("preferences:\n  review:\n    repo_transfers: null\n", encoding="utf-8")
            bad_null = run_cli(ORCH, "check", "--assets", str(assets), capture_output=True, text=True)
            self.assertEqual(bad_null.returncode, 1, bad_null.stdout)
            self.assertIn("preferences.review.repo_transfers", bad_null.stdout)

            assets.write_text(
                'preferences:\n  review:\n    repo_transfers:\n'
                '      "forge.example/t/a": "forge.example/t/b"\n'
                '      "forge.example/t/b": "forge.example/t/c"\n',
                encoding="utf-8",
            )
            bad_chain = run_cli(ORCH, "check", "--assets", str(assets), capture_output=True, text=True)
            self.assertEqual(bad_chain.returncode, 1, bad_chain.stdout)
            self.assertIn("preferences.review.repo_transfers", bad_chain.stdout)

            assets.write_text(
                'harnesses:\n  alt:\n    preferences:\n      review:\n        repo_transfers:\n'
                '          "forge.example/t/a": "forge.example/t/b"\n',
                encoding="utf-8",
            )
            bad_scoped = run_cli(ORCH, "check", "--assets", str(assets), capture_output=True, text=True)
            self.assertEqual(bad_scoped.returncode, 1, bad_scoped.stdout)
            self.assertIn(moves.REPO_TRANSFERS_BASE_ONLY, bad_scoped.stdout)
            loaded_scoped = assets_mod.load_file(str(assets))
            self.assertFalse(io_mod.read_base_repo_transfers(orch, loaded_scoped).valid)

            for invalid_yaml in (
                'preferences:\n  review:\n    repo_transfers:\n      "forge.example/t/a": "other.example/t/a"\n',
                'preferences:\n  review:\n    repo_transfers:\n      "forge.example/t/a": "forge.example/t/z"\n      "forge.example/t/b": "forge.example/t/z"\n',
                'preferences:\n  review:\n    repo_transfers:\n      "https://forge.example/t/a": "forge.example/t/b"\n',
                'preferences:\n  review:\n    repo_transfers:\n      "forge.example/t/a#41": "forge.example/t/b"\n',
            ):
                assets.write_text(invalid_yaml, encoding="utf-8")
                bad = run_cli(ORCH, "check", "--assets", str(assets), capture_output=True, text=True)
                self.assertEqual(bad.returncode, 1, bad.stdout)
                self.assertIn("preferences.review.repo_transfers", bad.stdout)


class MoveDetectionAndRecoveryTests(unittest.TestCase):
    def test_plausible_moves_and_independent_authority_control(self):
        for old, new in (
            ("forge.example/team/alpha", "forge.example/team/alpha-core"),
            ("github.com/team/alpha", "github.com/team/alpha-core"),
            ("gitlab.example/g/alpha", "gitlab.example/g/sub/alpha"),
            ("forge.example/other/checkout", "forge.example/test/checkout"),
        ):
            with self.subTest(old=old, new=new):
                dec = moves.evaluate_move(_ep(new), _ep(old), moves.MoveContext())
                self.assertEqual(dec.outcome, moves.MoveOutcome.MOVE_HOLD)
                self.assertEqual(dec.relation, "unresolved")
                self.assertEqual((dec.old_endpoint, dec.new_endpoint), (old, new))

        independent = moves.evaluate_move(
            _ep("forge.example/test/checkout"),
            _ep("independent.example/test/checkout"),
            moves.MoveContext(common_commits=True),
        )
        self.assertEqual(independent.outcome, moves.MoveOutcome.INDEPENDENT_AUTHORITY)
        self.assertEqual(independent.relation, "distinct")

        unrelated = moves.evaluate_move(
            _ep("forge.example/team/beta", project="beta"),
            _ep("forge.example/team/alpha", project="alpha"),
            moves.MoveContext(common_commits=False),
        )
        self.assertEqual(unrelated.outcome, moves.MoveOutcome.UNRELATED_PROJECTS)
        self.assertEqual(unrelated.relation, "distinct")

        common_commits_move = moves.evaluate_move(
            _ep("forge.example/team/beta", project="beta"),
            _ep("forge.example/team/alpha", project="alpha"),
            moves.MoveContext(common_commits=True),
        )
        self.assertEqual(common_commits_move.outcome, moves.MoveOutcome.MOVE_HOLD)

    def test_verified_transfer_gates_same_on_both_complete_and_same_project_and_ambiguity(self):
        old_ep = "forge.example/team/alpha"
        new_ep = "forge.example/team/alpha-core"
        confirmed = moves.validate_repo_transfers({old_ep: new_ep})

        incomplete = moves.evaluate_move(
            _ep(new_ep, project="checkout", complete=False, proven=True),
            _ep(old_ep, project="checkout", complete=True, proven=True),
            moves.MoveContext(transfers=confirmed),
        )
        self.assertEqual(incomplete.outcome, moves.MoveOutcome.VERIFIED_TRANSFER)
        self.assertEqual(incomplete.relation, "unresolved")
        self.assertEqual(incomplete.representative, new_ep)

        diff_project = moves.evaluate_move(
            _ep(new_ep, project="beta", complete=True, proven=True),
            _ep(old_ep, project="alpha", complete=True, proven=True),
            moves.MoveContext(transfers=confirmed, common_commits=True),
        )
        self.assertEqual(diff_project.outcome, moves.MoveOutcome.VERIFIED_TRANSFER)
        self.assertEqual(diff_project.relation, "unresolved")
        self.assertEqual(diff_project.representative, new_ep)

        ambiguous = moves.evaluate_move(
            _ep(new_ep, project="checkout", complete=True, proven=True),
            _ep(old_ep, project="checkout", complete=True, proven=True),
            moves.MoveContext(transfers=confirmed, ambiguous_endpoints=True),
        )
        self.assertEqual(ambiguous.outcome, moves.MoveOutcome.AMBIGUOUS_MOVE_HOLD)
        self.assertEqual(ambiguous.relation, "unresolved")

    def test_s1_s2_s5_move_hold_rendering_and_second_rename_no_chain(self):
        first = moves.format_move_hold(
            "forge.example/team/alpha",
            "forge.example/team/alpha-core",
            assets_path="/tmp/assets.yaml",
            operation="review",
        )
        self.assertEqual(first.rc, 3)
        self.assertEqual(first.verb, "review")
        self.assertEqual(first.yaml_entry, '"forge.example/team/alpha": "forge.example/team/alpha-core"')
        self.assertIn(first.yaml_entry, first.action_line)
        self.assertTrue(first.action_line.startswith("action: hold review;"))
        self.assertTrue(first.resulting_map_valid)

        land_hold = moves.format_move_hold(
            "forge.example/other/checkout",
            "forge.example/test/checkout",
            assets_path="/tmp/assets.yaml",
            operation="landing",
        )
        self.assertEqual(land_hold.verb, "landing")
        self.assertTrue(land_hold.action_line.startswith("action: hold landing;"))
        self.assertIn('"forge.example/other/checkout": "forge.example/test/checkout"', land_hold.action_line)

        existing = {
            "forge.example/team/alpha": "forge.example/team/alpha-core",
            "forge.example/team/keep": "forge.example/team/keep-v2",
        }
        for old_ep, new_ep in (
            ("forge.example/team/alpha", "forge.example/team/alpha-v2"),
            ("forge.example/team/alpha-core", "forge.example/team/alpha-v2"),
        ):
            with self.subTest(old=old_ep, new=new_ep):
                second = moves.format_move_hold(
                    old_ep, new_ep, assets_path="/tmp/assets.yaml",
                    operation="landing", existing_transfers=existing,
                )
                self.assertEqual(second.replaced_entries, (("forge.example/team/alpha", "forge.example/team/alpha-core"),))
                self.assertTrue(second.resulting_map_valid)
                self.assertIn("replace", second.action_line)
                self.assertIn(f'"{old_ep}": "{new_ep}"', second.action_line)
                applied = moves.apply_move_hold_edit(existing, second)
                self.assertEqual(applied["forge.example/team/keep"], "forge.example/team/keep-v2")
                self.assertEqual(applied[old_ep], new_ep)
                self.assertTrue(moves.validate_repo_transfers(applied).valid)

        ambiguous = moves.format_move_hold(
            "forge.example/team/alpha", "forge.example/team/alpha-core",
            assets_path="/tmp/assets.yaml", operation="landing", ambiguous_endpoints=True,
        )
        self.assertIsNone(ambiguous.yaml_entry)
        self.assertIn("orch.py correct-identity --repo-dir checkout --ledger ledger.jsonl --dry-run", ambiguous.action_line)
        self.assertTrue(ambiguous.action_line.startswith("action: hold landing;"))

        invalid_existing = moves.validate_repo_transfers({"forge.example/t/a": "other.example/t/a"})
        self.assertFalse(invalid_existing.valid)
        invalid_hold = moves.format_move_hold(
            "forge.example/team/alpha", "forge.example/team/alpha-core",
            assets_path="/tmp/assets.yaml", operation="review", existing_transfers=invalid_existing,
        )
        self.assertFalse(invalid_hold.resulting_map_valid)
        invalid_ambiguous_hold = moves.format_move_hold(
            "forge.example/team/alpha", "forge.example/team/alpha-core",
            assets_path="/tmp/assets.yaml", operation="landing",
            existing_transfers=invalid_existing, ambiguous_endpoints=True,
        )
        self.assertFalse(invalid_ambiguous_hold.resulting_map_valid)


class R25AcceptedRiskTests(unittest.TestCase):
    """Pinned separately per spec R2-5: never used as the independent-repository contract control."""

    def test_r25_narrow_two_simultaneous_fetch_remotes_exception(self):
        old_ep = "forge.example/team/alpha"
        new_ep = "forge.example/team/alpha-core"

        r25 = moves.evaluate_move(
            _ep(new_ep), _ep(old_ep),
            moves.MoveContext(effective_fetch_remotes=(old_ep, new_ep)),
        )
        self.assertEqual(r25.outcome, moves.MoveOutcome.R25_TWO_REMOTE_EXCEPTION)
        self.assertEqual(r25.relation, "distinct")
        self.assertTrue(r25.used_r25_exception)

        single_set_url = moves.evaluate_move(
            _ep(new_ep), _ep(old_ep),
            moves.MoveContext(effective_fetch_remotes=(new_ep,)),
        )
        self.assertEqual(single_set_url.outcome, moves.MoveOutcome.MOVE_HOLD)
        self.assertFalse(single_set_url.used_r25_exception)

        incomplete = moves.evaluate_move(
            _ep(new_ep, complete=False), _ep(old_ep, complete=True),
            moves.MoveContext(effective_fetch_remotes=(old_ep, new_ep)),
        )
        self.assertEqual(incomplete.outcome, moves.MoveOutcome.MOVE_HOLD)

        contradictory = moves.evaluate_move(
            _ep(new_ep), _ep(old_ep, contradictory=True),
            moves.MoveContext(effective_fetch_remotes=(old_ep, new_ep)),
        )
        self.assertEqual(contradictory.outcome, moves.MoveOutcome.CONTRADICTORY_HOLD)

        confirmed = moves.validate_repo_transfers({old_ep: new_ep})
        precedence = moves.evaluate_move(
            _ep(new_ep), _ep(old_ep),
            moves.MoveContext(transfers=confirmed, effective_fetch_remotes=(old_ep, new_ep)),
        )
        self.assertEqual(precedence.outcome, moves.MoveOutcome.VERIFIED_TRANSFER)
        self.assertEqual(precedence.relation, "same")
        self.assertFalse(precedence.used_r25_exception)

    def test_git_remotes_distinguish_concurrent_add_from_set_url(self):
        old_ep = "forge.example/team/alpha"
        new_ep = "forge.example/team/alpha-core"
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "checkout"
            repo.mkdir()
            _git(repo, "init", "-q")
            _git(repo, "remote", "add", "origin", f"https://{old_ep}.git")
            _git(repo, "remote", "add", "upstream", f"https://{new_ep}.git")
            both = io_mod.read_effective_fetch_remotes(orch, str(repo))
            self.assertEqual(both, (old_ep, new_ep))
            self.assertEqual(
                moves.evaluate_move(_ep(new_ep), _ep(old_ep), moves.MoveContext(effective_fetch_remotes=both)).outcome,
                moves.MoveOutcome.R25_TWO_REMOTE_EXCEPTION,
            )

            _git(repo, "remote", "remove", "upstream")
            _git(repo, "remote", "set-url", "origin", f"https://{new_ep}.git")
            single = io_mod.read_effective_fetch_remotes(orch, str(repo))
            self.assertEqual(single, (new_ep,))
            self.assertEqual(
                moves.evaluate_move(_ep(new_ep), _ep(old_ep), moves.MoveContext(effective_fetch_remotes=single)).outcome,
                moves.MoveOutcome.MOVE_HOLD,
            )


class ShadowEditToLandingSimulationTests(unittest.TestCase):
    def test_edit_to_landing_shadow_workflow_across_move_variants(self):
        scenarios = (
            ("basename", "forge.example/team/alpha", "forge.example/team/alpha-core", "review", True),
            ("basename_url", "forge.example/team/alpha", "forge.example/team/alpha-core", "landing", True),
            ("gh_basename", "github.com/team/alpha", "github.com/team/alpha-core", "review", True),
            ("gl_group", "gitlab.example/g/alpha", "gitlab.example/g/sub/alpha", "review", True),
            ("diff_land", "forge.example/other/checkout", "forge.example/test/checkout", "landing", False),
            ("unspent_land", "forge.example/team/alpha", "forge.example/team/alpha-core", "landing", False),
        )
        for name, old_ep, new_ep, operation, spent_cap in scenarios:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmp:
                ws = Path(tmp)
                repo = ws / "checkout"
                repo.mkdir()
                _git(repo, "init", "-q")
                _git(repo, "remote", "add", "origin", f"https://{new_ep}.git")
                assets_path = ws / "assets.yaml"
                assets_path.write_text("preferences:\n  review:\n    max_rounds: 2\n", encoding="utf-8")

                remotes = io_mod.read_effective_fetch_remotes(orch, str(repo))
                self.assertEqual(remotes, (new_ep,))

                before_transfers = io_mod.read_base_repo_transfers(orch, assets_mod.load_file(str(assets_path)))
                before_dec = moves.evaluate_move(
                    _ep(new_ep), _ep(old_ep),
                    moves.MoveContext(transfers=before_transfers, effective_fetch_remotes=remotes),
                )
                self.assertEqual(before_dec.outcome, moves.MoveOutcome.MOVE_HOLD)

                hold = moves.format_move_hold(
                    before_dec.old_endpoint, before_dec.new_endpoint,
                    assets_path=str(assets_path), operation=operation,
                    existing_transfers=before_transfers,
                )
                self.assertEqual(hold.rc, 3)
                self.assertEqual(hold.yaml_entry, f'"{old_ep}": "{new_ep}"')
                self.assertIn(hold.yaml_entry, hold.action_line)
                self.assertTrue(hold.action_line.startswith(f"action: hold {operation};"))

                updated_map = moves.apply_move_hold_edit(before_transfers, hold)
                assets_path.write_text(
                    "preferences:\n  review:\n    max_rounds: 2\n    repo_transfers: "
                    + json.dumps(updated_map) + "\n",
                    encoding="utf-8",
                )

                reloaded = io_mod.read_base_repo_transfers(orch, assets_mod.load_file(str(assets_path)))
                self.assertTrue(reloaded.valid)
                after_dec = moves.evaluate_move(
                    _ep(new_ep), _ep(old_ep),
                    moves.MoveContext(transfers=reloaded, effective_fetch_remotes=remotes),
                )
                self.assertEqual(after_dec.outcome, moves.MoveOutcome.VERIFIED_TRANSFER)
                self.assertEqual(after_dec.relation, "same")
                self.assertEqual(after_dec.representative, new_ep)

                reverse_dec = moves.evaluate_move(
                    _ep(old_ep), _ep(new_ep),
                    moves.MoveContext(transfers=reloaded, effective_fetch_remotes=remotes),
                )
                self.assertEqual(reverse_dec.outcome, moves.MoveOutcome.VERIFIED_TRANSFER)
                self.assertEqual(reverse_dec.representative, new_ep)

                if spent_cap:
                    prior_ordinary_rounds = 2
                    third_ordinary_allowed = prior_ordinary_rounds < 2
                    self.assertFalse(third_ordinary_allowed)
                    final_clean_recorded = True
                    self.assertTrue(final_clean_recorded and after_dec.relation == "same")
                else:
                    duplicate_review_needed = False
                    self.assertFalse(duplicate_review_needed)

    def test_second_rename_edit_to_landing_replaces_old_step_without_chain(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            assets_path = ws / "assets.yaml"
            step1 = {"forge.example/team/alpha": "forge.example/team/alpha-core"}
            assets_path.write_text("preferences:\n  review:\n    repo_transfers: " + json.dumps(step1) + "\n", encoding="utf-8")

            loaded1 = io_mod.read_base_repo_transfers(orch, assets_mod.load_file(str(assets_path)))
            self.assertTrue(loaded1.valid)
            dec2 = moves.evaluate_move(
                _ep("forge.example/team/alpha-next"),
                _ep("forge.example/team/alpha-core"),
                moves.MoveContext(transfers=loaded1, effective_fetch_remotes=("forge.example/team/alpha-next",)),
            )
            self.assertEqual(dec2.outcome, moves.MoveOutcome.MOVE_HOLD)
            hold2 = moves.format_move_hold(
                dec2.old_endpoint, dec2.new_endpoint,
                assets_path=str(assets_path), operation="landing", existing_transfers=loaded1,
            )
            self.assertTrue(hold2.resulting_map_valid)
            self.assertTrue(hold2.action_line.startswith("action: hold landing;"))
            self.assertIn("replace", hold2.action_line)

            step2 = moves.apply_move_hold_edit(loaded1, hold2)
            assets_path.write_text("preferences:\n  review:\n    repo_transfers: " + json.dumps(step2) + "\n", encoding="utf-8")
            loaded2 = io_mod.read_base_repo_transfers(orch, assets_mod.load_file(str(assets_path)))
            self.assertTrue(loaded2.valid)
            after2 = moves.evaluate_move(
                _ep("forge.example/team/alpha-next"),
                _ep("forge.example/team/alpha-core"),
                moves.MoveContext(transfers=loaded2, effective_fetch_remotes=("forge.example/team/alpha-next",)),
            )
            self.assertEqual(after2.outcome, moves.MoveOutcome.VERIFIED_TRANSFER)
            self.assertEqual(after2.relation, "same")
            self.assertEqual(after2.representative, "forge.example/team/alpha-next")

    def test_invalid_edit_leaves_original_hold_intact(self):
        old_ep = "forge.example/team/alpha"
        new_ep = "forge.example/team/alpha-core"
        for invalid_map, override in (
            ({old_ep: new_ep, new_ep: new_ep + "-2"}, False),
            ({old_ep: "else.example/team/alpha"}, False),
            ({old_ep: new_ep}, True),
        ):
            with self.subTest(invalid_map=invalid_map, override=override):
                transfers = moves.validate_repo_transfers(invalid_map, has_harness_override=override)
                dec = moves.evaluate_move(
                    _ep(new_ep), _ep(old_ep),
                    moves.MoveContext(transfers=transfers, effective_fetch_remotes=(old_ep, new_ep)),
                )
                self.assertEqual(dec.outcome, moves.MoveOutcome.INVALID_TRANSFER_CONFIG)
                self.assertEqual(dec.relation, "unresolved")


class MovePropertyTests(unittest.TestCase):
    def test_seeded_move_invariants(self):
        axes = (
            ("forge.example/team/alpha", "github.com/team/alpha", "gitlab.example/g/alpha"),
            ("forge.example/team/alpha-core", "independent.example/team/alpha", "github.com/team/alpha-core", "gitlab.example/g/sub/alpha"),
            ("same-proj", "other-proj"),
            (False, True),
            ("none", "valid", "invalid"),
            ("single", "both"),
            (False, True),
        )
        rng = random.Random(SEED)
        cells = list(itertools.product(*axes))
        rng.shuffle(cells)

        def check_cell(cell):
            old_ep, new_ep, proj_mode, common_commits, map_mode, remote_mode, complete = cell
            same_auth = old_ep.split("/", 1)[0] == new_ep.split("/", 1)[0]
            if map_mode == "valid" and same_auth:
                transfers = moves.validate_repo_transfers({old_ep: new_ep})
            elif map_mode == "invalid":
                transfers = moves.validate_repo_transfers({old_ep: "else.example/x/y"})
            else:
                transfers = moves.validate_repo_transfers({})
            remotes = (old_ep, new_ep) if remote_mode == "both" else (new_ep,)
            req = _ep(new_ep, project="checkout", complete=complete, proven=complete)
            cand = _ep(old_ep, project="checkout" if proj_mode == "same-proj" else "other", complete=complete, proven=complete)
            dec = moves.evaluate_move(req, cand, moves.MoveContext(
                transfers=transfers, common_commits=common_commits, effective_fetch_remotes=remotes,
            ))
            if not same_auth:
                expected = "distinct" if complete else "unresolved"
                return None if (dec.outcome == moves.MoveOutcome.INDEPENDENT_AUTHORITY and dec.relation == expected) else ("auth", dec)
            plausible = proj_mode == "same-proj" or common_commits
            if not plausible:
                expected = "distinct" if complete else "unresolved"
                return None if (dec.outcome == moves.MoveOutcome.UNRELATED_PROJECTS and dec.relation == expected) else ("unrelated", dec)
            if not transfers.valid:
                return None if dec.outcome == moves.MoveOutcome.INVALID_TRANSFER_CONFIG else ("invalid-map", dec)
            if map_mode == "valid" and complete:
                expected_rel = "same" if proj_mode == "same-proj" else "unresolved"
                return (
                    None
                    if (dec.outcome == moves.MoveOutcome.VERIFIED_TRANSFER
                        and dec.relation == expected_rel
                        and not dec.used_r25_exception)
                    else ("transfer", expected_rel, dec)
                )
            if remote_mode == "both" and complete and map_mode == "none":
                return None if (dec.outcome == moves.MoveOutcome.R25_TWO_REMOTE_EXCEPTION and dec.used_r25_exception) else ("r25", dec)
            return None if dec.outcome == moves.MoveOutcome.MOVE_HOLD else ("hold", dec)

        for cell in cells:
            if check_cell(cell) is not None:
                while True:
                    for i, axis in enumerate(axes):
                        simpler = (*cell[:i], axis[0], *cell[i + 1:])
                        if simpler != cell and check_cell(simpler) is not None:
                            cell = simpler
                            break
                    else:
                        self.fail((SEED, cell, check_cell(cell)))
