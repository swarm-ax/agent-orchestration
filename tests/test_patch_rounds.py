"""Review cap accounting across real Git histories."""

import json
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests.test_behaviour import behaviour
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class PatchRounds(ReceiptFixture, unittest.TestCase):
    def patches(self):
        return [row["patch_id"] for row in map(json.loads, self.ledger.read_text().splitlines())
                if row["event"] == "review-round"]

    def test_whitespace_and_repeated_delta(self):
        self.record("start", self.head)
        prior = self.head
        self.advance((self.checkout / "index.txt").read_text().strip() + " ")
        self.assertIn("round: 2/3", self.record("space", self.head, "--delta-from", prior))
        previous = self.head
        self.git("commit", "--allow-empty", "-qm", "metadata")
        head = self.git("rev-parse", "HEAD")
        self.assertIn("round: 2/3", self.record("empty", head, "--delta-from", previous))
        first, second, third = self.patches()
        self.assertNotEqual(first, second)
        self.assertEqual(second, third)

    def test_merge_excludes_target_but_counts_leading_commit_and_hidden_edit(self):
        self.record("start", self.head)
        self.advance("new work")
        [(base, merged)] = behaviour.fixture_automatic_merges(self.checkout, self.env, self.base, self.head, 1)
        self.assertIn("round: 2/3", self.record("merged", merged, base=base))
        self.assertIn("round: 2/3", self.record("repeat", merged, base=base))
        (self.checkout / "extra.txt").write_text("extra\n")
        self.git("add", "extra.txt")
        self.git("commit", "--amend", "--no-edit", "-q")
        self.assertIn("round: 3/3", self.record("extra", self.git("rev-parse", "HEAD"), base=base))
        self.assertEqual(len(set(self.patches())), 3)

    def test_rebase_then_real_delta(self):
        self.scope()
        self.record("start", self.head)
        base, fixed = behaviour.fixture_rebase(self.checkout, self.env, self.base, self.head)
        rebased = self.git("rev-parse", fixed + "^")
        self.cli("scope", "--repo", str(self.checkout), "--base", base, "--head", rebased, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        self.assertIn("round: 1/3", self.record("rebased", rebased, "--rebase-from", self.head, base=base))
        self.assertIn("round: 2/3", self.record("fix", fixed, "--delta-from", rebased, base=base))
        first, second, third = self.patches()
        self.assertEqual(first, second)
        self.assertNotEqual(second, third)

    def test_changed_range_diffs_reach_cap_and_full_repeat_is_free(self):
        self.scope()
        self.record("start", self.head)
        old = f"{self.base}..{self.head}"
        for i in (1, 2):
            base, _ = behaviour.fixture_rebase(self.checkout, self.env, self.base, self.head,
                                                separate_fix=False, suffix=str(i))
            (self.checkout / "index.txt").write_text(f"after\nattempt {i}\n")
            self.git("commit", "-qam", f"attempt {i}", "--amend")
            head = self.git("rev-parse", "HEAD")
            self.cli("scope", "--repo", str(self.checkout), "--base", base, "--ref", self.ref,
                     "--author", "pool-a:engine-a@high", "--author-role", "implementer")
            out = self.record(f"comparison-{i}", head, "--rebase-from", old, "--finding-class", "security",
                              result="findings", base=base)
            self.assertIn(f"round: {i + 1}/3", out)
            if i == 1:
                self.assertIn("round: 2/3", self.record("repeat", head, base=base))
        self.assertIn("review-round --cap", out)
        self.assertIn("review-round --cap", self.record("extra", head, base=base, rc=1))

    def test_reverting_a_fix_consumes_another_round(self):
        self.scope()
        original = (self.checkout / "index.txt").read_text().rstrip("\n")
        for i, content in enumerate((None, "fix attempt B", original), 1):
            head = self.head if content is None else self.advance(content)
            out = self.record(f"attempt-{i}", head, "--finding-class", "security", result="findings")
            self.assertIn(f"round: {i}/3", out)
        self.assertEqual(self.patches()[0], self.patches()[2])
        self.assertIn("review-round --cap", out)
        self.assertIn("review-round --cap", self.record("extra", self.advance("fix attempt B"), rc=1))

    def check_merge_regression(self, mode):
        self.configure_target(f'- Repo-name: example\n- Review-options: {{"round_counting": "{mode}"}}\n')
        self.scope()
        self.record("original", self.head)
        base, head = behaviour.fixture_merge(self.checkout, self.env, self.base, self.head)
        self.range = ["--base", base, "--head", head]
        self.cli("scope", "--repo", str(self.checkout), "--base", base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        source = ("--merge-from", f"{self.base}..{self.head}")
        out = self.record("resolution", head, *source, "--finding-class", "follow-up",
                          base=base, result="regression")
        self.record("reroll", head, *source, base=base)
        self.assertIn("stop-and-redesign", out)
        self.assertIn("hold landing", self.land(risk="low", rc=3))

    def test_merge_regression_blocks_in_patch_mode(self):
        self.check_merge_regression("patch")

    def test_merge_regression_blocks_in_review_mode(self):
        self.check_merge_regression("review")

    def test_legacy_rows_count_and_repeated_evidence_does_not_trigger_cap(self):
        self.scope()
        self.record("legacy", self.head)
        rows = list(map(json.loads, self.ledger.read_text().splitlines()))
        rows[-1].pop("patch_id")
        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
        for run in ("again", "repeat", "last"):
            self.assertIn("round: 2/3", self.record(run, self.head))
        self.assertIn("not been reached (2/3)", self.cli(
            "review-round", "--cap", "--repo-dir", str(self.checkout), "--ref", self.ref, rc=3))
        self.assertIn("dispatch reviewer", self.cli(
            "select", "--repo", "example", "--repo-dir", str(self.checkout), "--ref", self.ref,
            "--role", "reviewer", "--implementer", "engine-a", "--risk", "low", "--complexity", "standard",
            "--available", "pool-a:engine-a,pool-b:engine-b"))
        self.assertIn("action: land now", self.land())

    def test_changed_design_still_stops(self):
        self.record("initial", self.head)
        self.assertIn("stop-and-redesign", self.record("design", self.advance("new design"), result="design-gap"))

    def test_repeating_a_patch_cannot_use_cap_only_resolution_rules(self):
        self.record("review", self.head)
        self.record("finding", self.head, "--finding-class", "other", result="findings")
        out = self.record("repeat", self.head, "--finding-class", "other", "--resolves", "finding",
                          result="findings", rc=1)
        self.assertIn("needs a clean or non-blocking result", out)

    def test_invalid_counting_setting_names_the_key(self):
        (self.root / "pools.yaml").write_text("preferences: {review: {round_counting: sometimes}}\n")
        self.assertIn("review.round_counting", self.cli("check", rc=1))

    def moving_target(self, choice, *, verified=False):
        refs = ("PR-7", "example#7")
        if verified:
            self.git("remote", "set-url", "origin", "https://github.com/team/example.git")
            refs = ("github.com/team/example#7", "https://github.com/team/example/pull/7")
        path = self.checkout / "index.txt"
        lines = [f"line {n}\n" for n in range(10)]
        self.base = self.advance("".join(lines).rstrip())
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        heads = {}
        for ref, edit in zip(refs, ("A", "B"), strict=True):
            self.ref = ref
            self.git("checkout", "-q", "--detach", self.base)
            lines[5] = edit + "\n"
            heads[edit] = self.advance("".join(lines).rstrip())
            self.record(edit, heads[edit], "--finding-class", "security", result="findings")
        self.git("checkout", "-q", "--detach", self.base)
        path.write_text(path.read_text().replace("line 3", "updated context"))
        self.git("commit", "-qam", "move target")
        self.base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.git("cherry-pick", heads[choice])
        self.ref = refs[0]
        self.scope()
        return self.record("rebased", self.git("rev-parse", "HEAD"), "--finding-class", "security",
                           result="findings")

    def test_alternating_ref_spellings_cannot_hide_reverted_patch(self):
        out = self.moving_target("A")
        self.assertIn("round: 3/3", out)
        self.assertIn("review-round --cap", out)

    def test_uncertain_predecessor_does_not_give_patch_credit(self):
        self.assertIn("round: 3/3", self.moving_target("B"))
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        self.assertNotIn("preserved_from", next(r for r in rows if r.get("run_id") == "rebased"))

    def test_clean_rebase_uses_immediate_predecessor_across_ref_spellings(self):
        out = self.moving_target("B", verified=True)
        self.assertIn("round: 2/3", out)
        _, previous, current = self.patches()
        self.assertNotEqual(previous, current)
        rows = [row for row in map(json.loads, self.ledger.read_text().splitlines())
                if row["event"] == "review-round"]
        self.assertEqual(rows[-1]["preserved_from"], previous)
        cap = orch._sibling_module("orch_review_cap")
        self.assertEqual(cap.ordinary_rounds([rows[0], rows[-1]]), 2)

    def test_raw_predecessor_conflict_overrides_equal_fingerprint(self):
        self.record("old", self.head)
        rows = list(map(json.loads, self.ledger.read_text().strip().split("\n")))
        self.git("checkout", "-q", "--detach", self.base)
        target = self.advance("target conflict")
        self.git("update-ref", "refs/remotes/origin/main", target)
        self.git("commit", "--allow-empty", "-qm", "advance")
        tip = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", tip)
        head = self.advance("after")
        patch = orch._review_patch_id(self.checkout, tip, head)
        rows[-1].update(base=target, patch_id=patch[0].decode() + ":" + patch[1].hex())
        rows[-1].pop("charge_v1", None)
        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
        self.range = ["--base", tip, "--head", head]
        self.assertNotIn("land now", self.land(rc=3))
        self.assertIn("round: 2/3", self.record("resolution", head, base=tip))
        self.assertIn("round: 2/3", self.record("resolution", head, base=tip))
        self.assertEqual(self.patches()[0], self.patches()[1])

    def test_two_preserved_rebases_then_change_and_revert(self):
        self.assertIn("round: 1/3", self.record("first", self.head))
        for suffix in ("one", "two"):
            self.base, fixed = behaviour.fixture_rebase(self.checkout, self.env, self.base, self.head, suffix=suffix)
            self.head = self.git("rev-parse", fixed + "^")
            self.git("reset", "--hard", self.head)
            self.scope()
            self.assertIn("round: 1/3", self.record(suffix, self.head))
        original = (self.checkout / "index.txt").read_text().rstrip("\n")
        self.assertIn("round: 2/3", self.record("changed", self.advance("new")))
        self.advance(original)
        self.assertNotIn("land now", self.land(rc=3))
        self.assertIn("round: 3/3", self.record("returned", self.head))
        self.assertIn("round: 3/3", self.record("returned", self.head))

    def test_checkout_telemetry_is_not_range_evidence(self):
        self.scope()
        old = self.head
        current = self.advance("current")
        self.record("current", current)
        unrelated = self.git("commit-tree", current + "^{tree}", "-m", "unrelated")
        rows = list(map(json.loads, self.ledger.read_text().strip().split("\n")))
        for checkout, telemetry in ((self.base, old), (old, unrelated), (unrelated, {"invalid": True})):
            self.git("checkout", "-q", "--detach", checkout)
            rows[-1]["checkout_head"] = telemetry
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
            self.assertIn("round: 1/3", self.record("current", current))
            self.assertIn("action: land now", self.land())

    def test_missing_historical_objects_hold_without_spend(self):
        self.record("prior", self.head)
        rows = list(map(json.loads, self.ledger.read_text().strip().split("\n")))
        rows[-1]["head"] = "a" * 40
        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
        before = self.ledger.read_bytes()
        out = self.record("next", self.head, rc=1)
        self.assertIn("missing reviewed commits", out)
        self.assertIn(f"git -C {self.checkout} fetch origin refs/heads/main", out)
        self.assertIn("retry orch.py review-round", out)
        self.assertEqual(self.ledger.read_bytes(), before)

    def test_criss_cross_predecessor_holds_without_spend(self):
        self.record("prior", self.head)
        rows = list(map(json.loads, self.ledger.read_text().strip().split("\n")))
        tree = self.head + "^{tree}"
        side = self.git("commit-tree", tree, "-p", self.base, "-m", "side")
        left = self.git("commit-tree", tree, "-p", side, "-p", self.head, "-m", "left")
        right = self.git("commit-tree", tree, "-p", self.head, "-p", side, "-m", "right")
        rows[-1].update(base=left, head=right)
        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
        before = self.ledger.read_bytes()
        out = self.record("next", self.head, rc=1)
        self.assertIn(f"missing unique merge-base for {left} {right}", out)
        self.assertEqual(self.ledger.read_bytes(), before)


class SquashParentRebaseTests(ReceiptFixture, unittest.TestCase):
    def _rows(self):
        return [row for row in map(json.loads, self.ledger.read_text().splitlines())
                if row["event"] == "review-round"]

    def _setup_stack(self):
        """Root R -> parent P (2 commits) -> child C1 -> fix C2; main gets squash(P) + unrelated U."""
        root = self.base
        self.git("checkout", "-q", "--detach", root)
        (self.checkout / "parent.txt").write_text("parent 1\n", encoding="utf-8")
        self.git("add", "parent.txt")
        self.git("commit", "-qm", "parent 1")
        (self.checkout / "parent.txt").write_text("parent 2\n", encoding="utf-8")
        self.git("commit", "-qam", "parent 2")
        parent = self.git("rev-parse", "HEAD")
        (self.checkout / "child.txt").write_text("child initial\n", encoding="utf-8")
        self.git("add", "child.txt")
        self.git("commit", "-qm", "child initial")
        child1 = self.git("rev-parse", "HEAD")
        (self.checkout / "child.txt").write_text("child fixed\n", encoding="utf-8")
        self.git("commit", "-qam", "child fix")
        child2 = self.git("rev-parse", "HEAD")
        # Squash parent into main + unrelated commit U
        self.git("checkout", "-q", "--detach", root)
        (self.checkout / "parent.txt").write_text("parent 2\n", encoding="utf-8")
        self.git("add", "parent.txt")
        self.git("commit", "-qm", "squash parent")
        (self.checkout / "other.txt").write_text("unrelated main\n", encoding="utf-8")
        self.git("add", "other.txt")
        self.git("commit", "-qm", "unrelated main")
        main_tip = self.git("rev-parse", "HEAD")
        self.git("cherry-pick", f"{parent}..{child2}")
        rebased = self.git("rev-parse", "HEAD")
        return root, parent, child1, child2, main_tip, rebased

    def test_squash_parent_rebase_preserves_round_and_lands(self):
        _, parent, child1, child2, main_tip, rebased = self._setup_stack()
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.git("checkout", "-q", "--detach", child2)
        self.scope()
        self.assertIn("round: 1/3", self.record("r1", child1, "--finding-class", "security",
                                                base=parent, result="findings"))
        self.assertIn("round: 2/3", self.record("r2", child2, "--delta-from", child1, "--resolves", "r1", base=parent))
        prior_patch = self._rows()[-1]["patch_id"]
        self.base, self.head = main_tip, rebased
        self.range = ["--base", main_tip, "--head", rebased]
        self.git("checkout", "-q", "--detach", rebased)
        self.git("update-ref", "refs/remotes/origin/main", main_tip)
        self.scope()
        out = self.record("r3", rebased, "--rebase-from", f"{parent}..{child2}", base=main_tip)
        self.assertIn("round: 2/3", out)
        self.assertNotIn("final-review", out)
        last = self._rows()[-1]
        self.assertEqual(last["charge_v1"], 0)
        self.assertEqual(last["preserved_from"], prior_patch)
        self.assertIn("action: land now", self.land())

    def test_squash_parent_full_review_without_rebase_from_charges_zero(self):
        _, parent, child1, child2, main_tip, rebased = self._setup_stack()
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.scope()
        self.assertIn("round: 1/3", self.record("r1", child1, "--finding-class", "security",
                                                base=parent, result="findings"))
        self.assertIn("round: 2/3", self.record("r2", child2, base=parent))
        prior_patch = self._rows()[-1]["patch_id"]
        self.base, self.head = main_tip, rebased
        self.range = ["--base", main_tip, "--head", rebased]
        self.git("update-ref", "refs/remotes/origin/main", main_tip)
        self.scope()
        out = self.record("r3-full", rebased, base=main_tip)
        self.assertIn("round: 2/3", out)
        self.assertEqual(self._rows()[-1]["charge_v1"], 0)
        self.assertEqual(self._rows()[-1]["preserved_from"], prior_patch)

    def test_retarget_squash_and_merge_charge_zero_only_with_allow_rewrite(self):
        root, parent, _, child2, main_tip, rebased = self._setup_stack()
        bridge = orch._sibling_module("orch_gate_version_io")
        # Squash retarget (forward=False)
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.scope()
        self.assertIn("round: 1/3", self.record("r1", child2, base=parent))
        rows = list(map(json.loads, self.ledger.read_text().splitlines()))
        rows[-1]["version_target"] = ["feat/parent", parent, None]
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows))
        prior = rows[-1]
        self.base, self.head = main_tip, rebased
        self.range = ["--base", main_tip, "--head", rebased]
        self.git("update-ref", "refs/remotes/origin/main", main_tip)
        self.scope()
        obs = bridge.VersionObservation(orch, str(self.checkout), self.ref)
        obs.load_objects({"base": main_tip, "head": rebased}, prior)
        new_sq = obs.read({"base": main_tip, "head": rebased, "run_id": "sq"},
                          obs.v.VersionSource("manual", "sq"),
                          target=obs.v.VersionTarget("main", main_tip, None), resolved=main_tip)
        self.assertEqual(obs.compare(prior, new_sq).kind, "patch-changed")
        self.assertEqual(obs.compare(prior, new_sq, allow_rewrite=True).kind, "base-rewrite-preserving-patch")
        out = self.record("sq", rebased, base=main_tip)
        self.assertIn("round: 1/3", out)
        self.assertEqual(self._rows()[-1]["charge_v1"], 0)
        # 2-parent merge retarget (forward=True)
        self.git("checkout", "-q", "--detach", root)
        (self.checkout / "m.txt").write_text("m\n", encoding="utf-8")
        self.git("add", "m.txt")
        self.git("commit", "-qm", "main side")
        self.git("merge", "--no-ff", "-qm", "merge parent", parent)
        merge_tip = self.git("rev-parse", "HEAD")
        self.git("cherry-pick", f"{parent}..{child2}")
        merged_child = self.git("rev-parse", "HEAD")
        obs2 = bridge.VersionObservation(orch, str(self.checkout), self.ref)
        obs2.load_objects({"base": merge_tip, "head": merged_child}, prior)
        new_mg = obs2.read({"base": merge_tip, "head": merged_child, "run_id": "mg"},
                           obs2.v.VersionSource("manual", "mg"),
                           target=obs2.v.VersionTarget("main", merge_tip, None), resolved=merge_tip)
        self.assertEqual(obs2.compare(prior, new_mg).kind, "patch-changed")
        self.assertEqual(obs2.compare(prior, new_mg, allow_rewrite=True).kind, "base-rewrite-preserving-patch")
        self.base, self.head = merge_tip, merged_child
        self.range = ["--base", merge_tip, "--head", merged_child]
        self.git("update-ref", "refs/remotes/origin/main", merge_tip)
        self.scope()
        self.assertIn("round: 1/3", self.record("mg", merged_child, base=merge_tip))
        self.assertEqual(self._rows()[-1]["charge_v1"], 0)

    def test_preserves_and_post_cap_isolate_base_rewrite(self):
        _, parent, _, child2, main_tip, rebased = self._setup_stack()
        self.review_limit(1)
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.scope()
        self.record("r1", child2, "--finding-class", "security", base=parent, result="findings")
        final = self._rows()[-1]
        bridge = orch._sibling_module("orch_gate_version_io")
        obs = bridge.VersionObservation(orch, str(self.checkout), self.ref)
        self.assertFalse(obs.preserves((parent, child2), (main_tip, rebased)))
        self.base, self.head = main_tip, rebased
        self.range = ["--base", main_tip, "--head", rebased]
        self.git("update-ref", "refs/remotes/origin/main", main_tip)
        self.land(rc=3)
        from tests._orch_test_support import _Args
        a = _Args(repo_dir=str(self.checkout), ref=self.ref, assets=str(self.env["AGENT_ORCHESTRATION_ASSETS"]),
                  catalog=str(self.catalog), ledger=str(self.ledger), risk="high", cmd="land-check")
        update = orch._sibling_module("orch_cap_update")
        detail = update.patch_hold_detail(orch, a, str(self.checkout), "example", self.ref, final, main_tip, rebased)
        self.assertEqual(detail[0], "post-cap-range-ineligible")
        correction = orch._sibling_module("orch_review_correction")
        self.assertTrue(correction._changed(obs, final, main_tip, rebased))

    def test_base_rollback_charges_round(self):
        root, parent, _, child2, _, _ = self._setup_stack()
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.scope()
        self.assertIn("round: 1/3", self.record("r1", child2, base=parent))
        self.git("checkout", "-q", "--detach", root)
        self.git("cherry-pick", f"{parent}..{child2}")
        rolled = self.git("rev-parse", "HEAD")
        self.base, self.head = root, rolled
        self.range = ["--base", root, "--head", rolled]
        self.scope()
        out = self.record("r2", rolled, base=root)
        self.assertIn("round: 2/3", out)
        self.assertEqual(self._rows()[-1]["charge_v1"], 1)

    def test_disjoint_history_charges_round(self):
        _, parent, _, child2, _, _ = self._setup_stack()
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.scope()
        self.assertIn("round: 1/3", self.record("r1", child2, base=parent))
        orphan = self.git("commit-tree", parent + "^{tree}", "-m", "orphan base")
        self.git("checkout", "-q", "--detach", orphan)
        self.git("cherry-pick", f"{parent}..{child2}")
        orphan_head = self.git("rev-parse", "HEAD")
        self.base, self.head = orphan, orphan_head
        self.range = ["--base", orphan, "--head", orphan_head]
        self.git("update-ref", "refs/remotes/origin/main", orphan)
        self.scope()
        out = self.record("r2", orphan_head, base=orphan)
        self.assertIn("round: 2/3", out)
        self.assertEqual(self._rows()[-1]["charge_v1"], 1)

    def test_overlapping_squashed_parent_change_charges_round(self):
        root, parent, _, child2, _, _ = self._setup_stack()
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.scope()
        self.assertIn("round: 1/3", self.record("r1", child2, base=parent))
        # Squash modifies child.txt too -> conflict / altered tree
        self.git("checkout", "-q", "--detach", root)
        (self.checkout / "parent.txt").write_text("parent 2\n", encoding="utf-8")
        (self.checkout / "child.txt").write_text("conflicting from main\n", encoding="utf-8")
        self.git("add", "parent.txt", "child.txt")
        self.git("commit", "-qm", "squash with overlap")
        overlap_base = self.git("rev-parse", "HEAD")
        (self.checkout / "child.txt").write_text("child fixed\n", encoding="utf-8")
        self.git("commit", "-qam", "resolved child")
        overlap_head = self.git("rev-parse", "HEAD")
        self.base, self.head = overlap_base, overlap_head
        self.range = ["--base", overlap_base, "--head", overlap_head]
        self.git("update-ref", "refs/remotes/origin/main", overlap_base)
        self.scope()
        out = self.record("r2", overlap_head, base=overlap_base)
        self.assertIn("round: 2/3", out)
        self.assertEqual(self._rows()[-1]["charge_v1"], 1)

    def test_disjoint_parent_findings_block_and_fix_charges_round(self):
        _, parent, child1, child2, main_tip, rebased = self._setup_stack()
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.git("checkout", "-q", "--detach", child2)
        self.scope()
        self.assertIn("round: 1/3", self.record("r1", child1, "--finding-class", "security",
                                                base=parent, result="findings"))
        self.assertIn("round: 2/3", self.record("r2", child2, "--delta-from", child1, "--resolves", "r1", base=parent))
        self.base, self.head = main_tip, rebased
        self.range = ["--base", main_tip, "--head", rebased]
        self.git("checkout", "-q", "--detach", rebased)
        self.git("update-ref", "refs/remotes/origin/main", main_tip)
        self.scope()
        out = self.record("r3", rebased, "--rebase-from", f"{parent}..{child2}",
                          "--finding-class", "security", base=main_tip, result="findings")
        self.assertIn("round: 2/3", out)
        self.assertEqual(self._rows()[-1]["charge_v1"], 0)
        self.assertNotIn("land now", self.land(rc=3))
        (self.checkout / "child.txt").write_text("child adapted to main\n", encoding="utf-8")
        self.git("commit", "-qam", "adapt")
        fixed = self.git("rev-parse", "HEAD")
        self.head = fixed
        self.range = ["--base", main_tip, "--head", fixed]
        self.scope()
        out = self.record("r4", fixed, "--delta-from", rebased, base=main_tip)
        self.assertIn("round: 3/3", out)
        self.assertEqual(self._rows()[-1]["charge_v1"], 1)

    def test_one_byte_edit_and_union_conflict_on_non_ancestor_charge_round(self):
        root, parent, _, child2, main_tip, _ = self._setup_stack()
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.scope()
        self.assertIn("round: 1/3", self.record("r1", child2, base=parent))
        # 1-byte edit on non-ancestor base
        self.git("checkout", "-q", "--detach", main_tip)
        (self.checkout / "child.txt").write_text("child fixed!\n", encoding="utf-8")
        self.git("add", "child.txt")
        self.git("commit", "-qm", "child with 1 byte edit")
        edited = self.git("rev-parse", "HEAD")
        self.base, self.head = main_tip, edited
        self.range = ["--base", main_tip, "--head", edited]
        self.git("update-ref", "refs/remotes/origin/main", main_tip)
        self.scope()
        out = self.record("r2-byte", edited, base=main_tip)
        self.assertIn("round: 2/3", out)
        self.assertEqual(self._rows()[-1]["charge_v1"], 1)
        # Adjacent union insertion conflict on non-ancestor base
        self.git("checkout", "-q", "--detach", root)
        (self.checkout / "parent.txt").write_text("parent 2\n", encoding="utf-8")
        (self.checkout / "child.txt").write_text("main inserted line\n", encoding="utf-8")
        self.git("add", "parent.txt", "child.txt")
        self.git("commit", "-qm", "squash with adjacent insertion")
        union_base = self.git("rev-parse", "HEAD")
        (self.checkout / "child.txt").write_text("main inserted line\nchild fixed\n", encoding="utf-8")
        self.git("commit", "-qam", "union resolved")
        union_head = self.git("rev-parse", "HEAD")
        self.base, self.head = union_base, union_head
        self.range = ["--base", union_base, "--head", union_head]
        self.git("update-ref", "refs/remotes/origin/main", union_base)
        self.scope()
        out = self.record("r3-union", union_head, base=union_base)
        self.assertIn("round: 3/3", out)
        self.assertEqual(self._rows()[-1]["charge_v1"], 1)

    def test_missing_objects_and_git_rc129_fail_closed(self):
        import shlex
        import shutil
        _, parent, _, child2, main_tip, rebased = self._setup_stack()
        self.base, self.head = parent, child2
        self.range = ["--base", parent, "--head", child2]
        self.scope()
        self.record("r1", child2, base=parent)
        # Missing object
        rows = list(map(json.loads, self.ledger.read_text().splitlines()))
        rows[-1]["base"] = "b" * 40
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows))
        self.base, self.head = main_tip, rebased
        self.range = ["--base", main_tip, "--head", rebased]
        self.git("update-ref", "refs/remotes/origin/main", main_tip)
        out = self.record("r2-miss", rebased, base=main_tip, rc=1)
        self.assertIn("missing reviewed commits", out)
        self.assertIn("fetch", out)
        # Restore valid prior row and disable --merge-base (rc=129)
        rows[-1]["base"] = parent
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows))
        shim = self.root / "git"
        shim.write_text('#!/bin/sh\ncase " $* " in *"--merge-base="*) exit 129;; esac\n'
                        f'exec {shlex.quote(shutil.which("git"))} "$@"\n')
        shim.chmod(0o700)
        old_path = self.env["PATH"]
        self.env["PATH"] = str(self.root) + ":" + old_path
        try:
            out = self.record("r2-oldgit", rebased, base=main_tip, rc=1)
            self.assertIn("missing explicit merge-base replay", out)
            self.assertIn("upgrade Git", out)
        finally:
            self.env["PATH"] = old_path
