"""Branch history and CI compatibility for automatic gate replay."""

import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests.test_repo import git, git_fixture, write
from tools import gate_diff as gates

setUpModule = isolate_module
ROOT = Path(__file__).resolve().parents[1]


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

    def test_diverged_ts_branch_skips_audited_non_replay_paths_and_fails_closed_in_ci(self):
        root = self.diverged_branch((f"{gates.SKILL}/scripts/orch_core.py",
                                    ".github/workflows/validate.yml", "tests/test_gate_diff.py"))
        self.commit_paths(root, ("engine/src/sample.ts",))
        with patch.dict(os.environ, CI=""):
            self.assertFalse(gates.replay_needed(root, "upstream"))
            self.commit_paths(root, (".github/workflows/local.yml", "tests/test_unrelated.py"))
            self.assertFalse(gates.replay_needed(root, "upstream"))
        with patch.dict(os.environ, CI="1"):
            self.assertTrue(gates.replay_needed(root, "upstream"))
            self.assertFalse(gates.replay_needed(root, "HEAD~1"))
            self.commit_paths(root, ("tools/future.py",))
            self.assertTrue(gates.replay_needed(root, "HEAD~1"))
            self.commit_paths(root, ("tests/fixtures/new-input.json",))
            self.assertTrue(gates.replay_needed(root, "HEAD~1"))

    def test_ci_replay_is_a_superset_of_local_replay_inputs(self):
        for path in (
            f"{gates.SKILL}/scripts/orch_core.py", f"{gates.SKILL}/assets/assets.example.yaml",
            "catalog.yaml", f"{gates.SKILL}/catalog.yaml", f"{gates.SKILL}/SKILL.md",
            f"{gates.SKILL}/references/changelog.md", f"{gates.SKILL}/references/changelog-archive-0.146.4.md",
            f"{gates.STORIES}/candidate-manifest-bind.json",
            f"{gates.behaviour.FIXTURES}/inputs/pools.yaml",
            "tools/gate_diff.py", "tools/gate_diff_paths.py", "tools/gate_diff_worker.py",
            "tools/behaviour.py", "tools/behaviour_git.py", "tools/gate_observations.py", "tools/repo_common.py",
            "tools/repo_golden.py", "tools/suite_weights.py",
        ):
            with self.subTest(path=path):
                self.assertTrue(gates.replay_path(path, local=True))
                self.assertTrue(gates.replay_path(path, local=False))

    def test_diverged_branch_replays_its_gate_paths_even_if_tips_match(self):
        paths = (f"{gates.SKILL}/scripts/orch_core.py", f"{gates.SKILL}/assets/assets.example.yaml",
                 "catalog.yaml", f"{gates.SKILL}/catalog.yaml", f"{gates.STORIES}/candidate-manifest-bind.json",
                 f"{gates.behaviour.FIXTURES}/inputs/pools.yaml", "tools/gate_diff.py",
                 "tools/gate_diff_worker.py", "tools/behaviour.py",
                 "tools/behaviour_git.py")
        for path in paths:
            with self.subTest(path=path), patch.dict(os.environ, CI=""):
                root = self.diverged_branch((path,))
                self.commit_paths(root, (path, "engine/src/sample.ts"))
                self.assertTrue(gates.replay_needed(root, "upstream"))

    def test_retired_branch_replays_its_archived_engine_against_historical_python(self):
        node = gates.behaviour.replay_node(ROOT)
        if node is None:
            self.skipTest("requires Node.js 26+")
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            inputs = Path(gates.behaviour.FIXTURES) / "inputs"
            shutil.copytree(ROOT / inputs, root / inputs)
            stories = root / gates.STORIES
            stories.mkdir(parents=True)
            (stories / "scope.json").write_text(json.dumps({
                "topology": {"merge_base": "B", "head": "H", "target": "refs/remotes/origin/main"},
                "ref": "EX-7", "events": [{"event": "scope", "expect": {"rc": 0, "action": "ok"}}],
            }))
            python = root / gates.behaviour.PYTHON_ENTRY
            python.parent.mkdir(parents=True)
            python.write_text('print("action: ok")\n')
            (root / gates.SKILL / "SKILL.md").touch()
            engine = root / gates.behaviour.ENGINE_ENTRY
            engine.parent.mkdir(parents=True)
            engine.write_text('console.log("action: stale base engine");\n')
            gates.git(root, "init", "-q")
            gates.git(root, "add", ".")
            commit = ("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qam")
            gates.git(root, *commit, "Historical")
            python.unlink()
            engine.write_text('console.log("action: ok");\n')
            gates.git(root, *commit, "Retire Python")
            with patch.dict(os.environ, PATH=str(node.parent) + os.pathsep + os.environ["PATH"]):
                lines = []
                self.assertEqual(gates.run(root, "HEAD^", lines.append), 0, lines)
                self.assertEqual(lines[-1], "ok: 1 gate stories, 0 warning(s)")
                engine.write_text('console.log("action: branch regression");\n')
                self.assertTrue(gates.replay_needed(root, "HEAD"))
                lines.clear()
                self.assertEqual(gates.run(root, "HEAD", lines.append), 1, lines)
                self.assertTrue(any("action: 'ok' -> 'branch regression'" in line for line in lines), lines)

    def test_missing_merge_base_requires_replay(self):
        root = git_fixture(self)
        unrelated = git(root, "commit-tree", "HEAD^{tree}", "-m", "Unrelated root").strip()
        with patch.dict(os.environ, CI=""):
            self.assertTrue(gates.replay_needed(root, unrelated))
