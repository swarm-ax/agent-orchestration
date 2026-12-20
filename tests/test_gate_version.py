"""Review transitions require verified Git evidence even with matching hashes."""

import unittest
from dataclasses import replace
from unittest.mock import Mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch

setUpModule = isolate_module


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
            observed = self.obs.adapter_range(self.v.Coordinates(self.new.base, self.new.head), source)
            self.assertEqual(observed.source, source)
            self.assertEqual(observed.target.tip, self.new.base)
            wrong = self.obs.adapter_range(self.v.Coordinates(self.new.base, self.old.head), source)
            self.assertIn("--head " + self.new.head, wrong.recovery)
