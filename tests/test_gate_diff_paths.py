"""Branch history and CI compatibility for automatic gate replay."""

import os
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests.test_repo import git, git_fixture, write
from tools import gate_diff as gates

setUpModule = isolate_module


class GateDiffPaths(unittest.TestCase):
    def diverged_branch(self, upstream):
        root = git_fixture(self)
        branch = git(root, "branch", "--show-current").strip()
        git(root, "switch", "-qc", "upstream")
        self.commit_paths(root, upstream)
        git(root, "switch", "-q", branch)
        return root

    @staticmethod
    def commit_paths(root, paths):
        for path in paths:
            write(root, path, "changed\n")
        git(root, "add", "--", *paths)
        git(root, "commit", "-qm", "Change replay paths")

    def test_diverged_ts_branch_skips_local_replay_and_keeps_ci_replay(self):
        root = self.diverged_branch((f"{gates.SKILL}/scripts/orch_core.py",
                                    ".github/workflows/validate.yml", "tests/test_gate_diff.py"))
        self.commit_paths(root, ("engine/src/sample.ts",))
        with patch.dict(os.environ, CI=""):
            self.assertFalse(gates.replay_needed(root, "upstream"))
            self.commit_paths(root, (".github/workflows/local.yml", "tests/test_unrelated.py"))
            self.assertFalse(gates.replay_needed(root, "upstream"))
        with patch.dict(os.environ, CI="1"):
            self.assertTrue(gates.replay_needed(root, "upstream"))
            self.assertTrue(gates.replay_needed(root, "HEAD~1"))

    def test_diverged_branch_replays_its_gate_paths_even_if_tips_match(self):
        paths = (f"{gates.SKILL}/scripts/orch_core.py", f"{gates.SKILL}/assets/assets.example.yaml",
                 "catalog.yaml", f"{gates.SKILL}/catalog.yaml", f"{gates.STORIES}/candidate-manifest-bind.json",
                 f"{gates.behaviour.FIXTURES}/inputs/pools.yaml", "tools/gate_diff.py",
                 "tools/gate_diff_worker.py", "tools/behaviour.py")
        for path in paths:
            with self.subTest(path=path), patch.dict(os.environ, CI=""):
                root = self.diverged_branch((path,))
                self.commit_paths(root, (path, "engine/src/sample.ts"))
                self.assertTrue(gates.replay_needed(root, "upstream"))

    def test_missing_merge_base_requires_replay(self):
        root = git_fixture(self)
        unrelated = git(root, "commit-tree", "HEAD^{tree}", "-m", "Unrelated root").strip()
        with patch.dict(os.environ, CI=""):
            self.assertTrue(gates.replay_needed(root, unrelated))
