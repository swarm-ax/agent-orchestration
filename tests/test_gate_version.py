"""Review transitions require verified Git evidence even with matching hashes."""

import json
import shlex
import shutil
import unittest
from dataclasses import replace
from unittest.mock import Mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


def disable_verbatim(fixture):
    shim = fixture.root / "git"
    shim.write_text('#!/bin/sh\ncase " $* " in *" patch-id --verbatim "*) exit 129;; esac\n'
            f'exec {shlex.quote(shutil.which("git"))} "$@"\n')
    shim.chmod(0o700)
    fixture.env["PATH"] = str(fixture.root) + ":" + fixture.env["PATH"]


class VersionEvidenceTests(unittest.TestCase):
    def setUp(self):
        bridge = orch._sibling_module("orch_gate_version_io")
        self.obs = bridge.VersionObservation(orch, "/checkout", "github.com/team/example#7")
        self.v = self.obs.v
        self.old = self.v.VersionFacts(self.obs.subject, self.v.VersionSource("historical", "prior"),
                                       "a" * 40, "b" * 40, "c" * 40, "d" * 40, patch="same")
        self.new = replace(self.old, base="e" * 40, head="f" * 40, tree="1" * 40)

    def test_content_and_endpoint_changes_are_independent(self):
        classify = self.v.classify_version
        self.assertTrue(classify(self.old, self.old).exact)
        target = self.v.VersionTarget("main", self.new.base, "upstream")
        result = classify(self.old, replace(self.old, head=self.new.head, target=target))
        self.assertEqual(result.kind, "identical")
        self.assertTrue(result.head_moved and result.target_moved and not result.exact)
        for proof in (self.v.VersionReplay(False), self.v.VersionReplay(True, conflict=True),
                      self.v.VersionReplay(True, self.old.tree)):
            result = classify(self.old, self.new, proof)
            self.assertTrue(result.same_patch)
            self.assertEqual(result.kind, "patch-changed")
        self.assertEqual(classify(self.old, self.new).kind, "unknown")
        self.assertEqual(classify(self.old, replace(self.old, tree=self.new.tree)).kind, "unknown")

    def test_implicit_ort_requires_unique_historical_base(self):
        for implicit in (None, self.old.supplied, self.old.base):
            with self.subTest(implicit=implicit):
                self.obs.merge_base = Mock(return_value=implicit)
                self.obs.git = Mock(side_effect=[(0, ""), (129, "unknown option"), (0, self.new.tree + "\n"), (0, "tree\n")])
                proof = self.obs.replay(self.old, self.new)
                result = self.v.classify_version(self.old, self.new, proof)
                self.obs.merge_base.assert_called_once_with(self.new.base, self.old.head)
                self.assertEqual(self.obs.git.call_args_list[1].args,
                                 ("merge-tree", "--write-tree", "--merge-base=" + self.old.base, self.new.base, self.old.head))
                if implicit == self.old.base:
                    self.assertEqual(result.kind, "base-update-preserving-patch")
                else:
                    self.assertEqual(result.kind, "unknown")
                    self.assertIn("upgrade Git", result.error.recovery)
                    self.assertEqual(self.obs.git.call_count, 2)

    def test_replay_error_is_not_a_conflict(self):
        for failure in ((128, "unreadable"), (1, "fatal"), (0, "")):
            self.obs.git = Mock(side_effect=[(0, ""), failure, (0, "true\n")])
            proof = self.obs.replay(self.old, self.new)
            result = self.v.classify_version(self.old, self.new, proof)
            self.assertEqual(result.kind, "unknown")
            self.assertIn("git -C /checkout fetch --unshallow", result.error.recovery)
            self.assertEqual(result.error.endpoints, (self.old.base, self.old.head, self.new.base, self.new.head))

    def test_adapter_binds_only_the_observed_range(self):
        self.obs.target = Mock(head=self.new.head, tip=self.new.base, branch="main", remote="origin", reviewable=True)
        self.obs.objects = {self.new.head: self.new.head, self.new.base: self.new.base,
                            self.new.head + "^{tree}": self.new.tree}
        self.obs.merge_base = Mock(return_value=self.new.base)
        for kind in ("live", "snapshot"):
            source = self.v.VersionSource(kind, "read-1")
            row = {"patch_id": "same", "version_diff": "nonempty"}
            observed = self.obs.adapter_range(self.v.Coordinates(self.new.base, self.new.head), source, row)
            self.assertEqual((observed.patch, observed.diff), ("same", "nonempty"))
            self.assertEqual(observed.source, source)
            self.assertEqual(observed.target.tip, self.new.base)
            wrong = self.obs.adapter_range(self.v.Coordinates(self.new.base, self.old.head), source)
            self.assertIn("--head " + self.new.head, wrong.recovery)

    def test_linear_fix_missing_with_equal_merge_sets(self):
        core = Mock()
        core._git.side_effect = [(0, "")] * 5 + [(0, "1: abc = 1: def kept\n2: aaa < -: ------- fix\n")]
        with self.assertRaisesRegex(ValueError, "dropped commits"):
            orch._sibling_module("orch_review_inputs").range_diff_pair(
                core, ".", (self.old.base, self.old.head), (self.new.base, self.new.head))

    def test_retarget_does_not_replay(self):
        self.obs.read = Mock(return_value=replace(self.old, target=self.v.VersionTarget("old", self.old.base, None)))
        self.obs.replay = Mock()
        result = self.obs.compare({"run_id": "run"}, replace(
            self.new, target=self.v.VersionTarget("main", self.new.base, None)))
        self.assertEqual(result.kind, "patch-changed")
        self.obs.replay.assert_not_called()

    def test_classify_allow_rewrite_preserves_opt_in_and_anti_rollback(self):
        classify = self.v.classify_version
        clean_rewrite = self.v.VersionReplay(False, self.new.tree)
        self.assertEqual(classify(self.old, self.new, clean_rewrite).kind, "patch-changed")
        self.assertEqual(
            classify(self.old, self.new, clean_rewrite, allow_rewrite=True).kind,
            "base-rewrite-preserving-patch",
        )
        for proof in (
            self.v.VersionReplay(False),
            self.v.VersionReplay(False, conflict=True),
            self.v.VersionReplay(False, self.old.tree),
            self.v.VersionReplay(False, self.new.tree, conflict=True),
        ):
            self.assertEqual(classify(self.old, self.new, proof, allow_rewrite=True).kind, "patch-changed")
        old_t = replace(self.old, target=self.v.VersionTarget("feat/parent", self.old.base, None))
        new_t = replace(self.new, target=self.v.VersionTarget("main", self.new.base, None))
        self.assertEqual(classify(old_t, new_t, self.v.VersionReplay(True, self.new.tree)).kind, "patch-changed")
        self.assertEqual(
            classify(old_t, new_t, self.v.VersionReplay(True, self.new.tree), allow_rewrite=True).kind,
            "base-rewrite-preserving-patch",
        )
        self.assertEqual(
            classify(old_t, new_t, clean_rewrite, allow_rewrite=True).kind,
            "base-rewrite-preserving-patch",
        )
        self.assertEqual(classify(old_t, new_t, None, allow_rewrite=True).kind, "unknown")

    def test_replay_allow_rewrite_guards_and_rc129(self):
        # Rollback: new.base is ancestor of old.base
        self.obs.git = Mock(side_effect=[(1, ""), (0, "")])
        self.assertEqual(self.obs.replay(self.old, self.new, allow_rewrite=True), self.v.VersionReplay(False))
        # Disjoint history: merge-base returns 1
        self.obs.git = Mock(side_effect=[(1, ""), (1, ""), (1, "")])
        self.assertEqual(self.obs.replay(self.old, self.new, allow_rewrite=True), self.v.VersionReplay(False))
        # Git error on reverse ancestry or common merge-base -> Unavailable
        for responses in ([(1, ""), (128, "boom"), (0, "false\n")],
                          [(1, ""), (1, ""), (128, "boom"), (0, "false\n")]):
            self.obs.git = Mock(side_effect=responses)
            res = self.obs.replay(self.old, self.new, allow_rewrite=True)
            self.assertIsInstance(res, self.v.Unavailable)
            self.assertEqual(res.missing, "base ancestry")
        # rc=129 on --merge-base with non-ancestor base fails closed without fallback
        self.obs.git = Mock(side_effect=[(1, ""), (1, ""), (0, "c" * 40 + "\n"), (129, "unknown option")])
        self.obs.merge_base = Mock(return_value=self.old.base)
        res = self.obs.replay(self.old, self.new, allow_rewrite=True)
        self.assertIsInstance(res, self.v.Unavailable)
        self.assertEqual(res.missing, "explicit merge-base replay")
        self.assertIn("upgrade Git", res.recovery)
        self.obs.merge_base.assert_not_called()
        self.assertEqual(self.obs.git.call_count, 4)


class CapCoordinates(ReceiptFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.review_limit(1)
        self.ref = "forge.example/team/example#7"
        self.common = ["--ref", self.ref, "--repo-dir", str(self.checkout)]

    def test_foreign_cap_does_not_pin_and_missing_head_never_uses_checkout(self):
        self.scope()
        with self.ledger.open("a") as ledger:
            print(json.dumps(dict(event="review-cap", repo="foreign", ref="forge.example/team/foreign#7",
                                  decision="close-and-redesign")), file=ledger)
        self.record("ordinary", self.head, result="findings")
        self.advance("fix")
        cap = ["review-round", "--cap", *self.common]
        before = self.ledger.read_bytes()
        self.cli(*cap, "--base", self.base, rc=3)
        self.assertEqual(self.ledger.read_bytes(), before)
        self.cli(*cap, *self.range)
        rows = [json.loads(line) for line in self.ledger.read_bytes().split(b"\n") if line]
        self.assertEqual(rows[-1]["head"], self.head)

    def test_missing_verbatim_patch_support_cannot_fill_head(self):
        disable_verbatim(self)
        self.check_explicit_head()

    def test_final_import_and_replay_require_explicit_head(self):
        self.check_explicit_head()

    def check_explicit_head(self):
        self.scope()
        self.record("ordinary", self.head, result="findings")
        self.cli("review-round", "--cap", *self.common, *self.range)
        self.cli("dispatch-check", "--final-review", *self.common, "--role", "reviewer",
                 "--expected", "pool-b:engine-b@high", "--worker-run", "final")
        state = self.root / "state.json"
        state.write_text(json.dumps(dict(target=self.ref, base=self.base, base_ref="main", head=self.head)))
        (self.root / "report.md").write_text("VERDICT: clean\n")
        record = ["review-round", *self.common, "--run-id", "final", "--base", self.base, "--forge-state", str(state),
                  "--reviewer", "pool-b:engine-b@high", "--implementer", "engine-a", "--evidence", "checks:green"]
        for replay in (False, True):
            for remote in ("https://forge.example/team/example.git", "https://forge.example/fork/example.git", "."):
                self.git("remote", "set-url", "origin", remote)
                before = self.ledger.read_bytes()
                for result in (["--from-report", "report.md"], ["--result", "clean"]):
                    self.cli(*record, *result, rc=1)
                self.assertEqual(before, self.ledger.read_bytes())
                if not replay:
                    self.land(rc=3)
            self.cli(*record, "--head", self.head, "--from-report", "report.md")


class HistoricalCoverage(ReceiptFixture, unittest.TestCase):
    def check_source(self, result):
        from tools import behaviour
        self.review_limit(4)
        self.scope()
        self.record("a1", self.head)
        source = self.head
        if result:
            self.advance("intervening change")
            flags = ["--finding-class", "security"] if result == "findings" else []
            self.record("b", self.head, *flags, result=result)
            self.git("reset", "--hard", source)
            self.git("commit", "--amend", "-m", "Restore original patch")
        else:
            self.git("commit", "--amend", "-m", "Equivalent rewrite")
        self.head = self.git("rev-parse", "HEAD")
        self.assertNotEqual(source, self.head)
        self.assertEqual(self.git("rev-parse", source + "^{tree}"), self.git("rev-parse", "HEAD^{tree}"))
        self.range = ["--base", self.base, "--head", self.head]
        self.scope()
        if result:
            self.land(rc=3)
        old = f"{self.base}..{self.head}"
        self.base, self.head = behaviour.fixture_rebase(self.checkout, self.env, self.base, self.head, separate_fix=False)
        self.range = ["--base", self.base, "--head", self.head]
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref, *self.range,
                 "--run-id", "c", "--result", "clean", "--evidence", "checks:green", "--rebase-from", old,
                 "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high", rc=1 if result else 0)
        self.land(rc=3 if result else 0)

    def test_security_finding_breaks_carry(self):
        self.check_source("findings")

    def test_clean_change_breaks_carry(self):
        self.check_source("clean")

    def test_unbroken_source_carries(self):
        self.check_source(None)

    def check_uncontained_target_base_row(self, result):
        from tools import behaviour
        self.review_limit(4)
        self.scope()
        self.record("a1", self.head)
        self.git("commit", "--amend", "-m", "Equivalent rewrite")
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        self.scope()
        old = f"{self.base}..{self.head}"
        self.base, self.head = behaviour.fixture_rebase(self.checkout, self.env, self.base, self.head, separate_fix=False)
        self.range = ["--base", self.base, "--head", self.head]
        self.git("checkout", "-q", "--detach", self.base)
        (self.checkout / "sibling.txt").write_text("uncontained branch\n")
        self.git("add", "sibling.txt")
        self.git("commit", "-qm", "Sibling change")
        other = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "--detach", self.head)
        flags = ["--finding-class", "security"] if result == "findings" else []
        self.record("other", other, *flags, result=result, base=self.base)
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref, *self.range,
                 "--run-id", "c", "--result", "clean", "--evidence", "checks:green", "--rebase-from", old,
                 "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high", rc=1)
        self.land(rc=3)

    def test_uncontained_target_base_finding_breaks_carry(self):
        self.check_uncontained_target_base_row("findings")

    def test_uncontained_target_base_clean_breaks_carry(self):
        self.check_uncontained_target_base_row("clean")
