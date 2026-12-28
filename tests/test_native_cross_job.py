"""Contract tests for host-only native builds and S(X) native selection."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/native-engine.yml"


def workflow_jobs(text):
    return dict(re.findall(r"(?ms)^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", text.split("jobs:\n")[1]))


class NativeCrossJobAndSourceSelection(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = WORKFLOW.read_text(encoding="utf-8")
        cls.jobs = workflow_jobs(cls.text)

    def test_host_is_the_only_build_dependency(self):
        self.assertEqual(set(self.jobs), {"native-selection", "native-linux-host", "native"})
        self.assertIn("needs: [native-selection, native-linux-host]\n", self.jobs["native"])
        self.assertNotIn("run_cross:", self.jobs["native-selection"])
        self.assertNotIn("setup:cross", self.text)

    def test_launcher_paths_trigger_native_host_parity(self):
        selection = self.jobs["native-selection"]
        paths = selection.split('if git diff --quiet --no-renames "$CANDIDATE_BASE" HEAD -- engine/src/slice-router/host-shape/must-answer.json', 1)[1].split("; then", 1)[0]
        for path in (
            "engine/tooling/parity/must-native-host.ts",
            "skills/agent-orchestration/scripts/orch",
            "skills/agent-orchestration/scripts/orch-launcher.sh",
            "skills/agent-orchestration/scripts/orch.py",
        ):
            self.assertIn(path, paths.split())

    def test_no_workflow_or_test_references_old_cross_matrix_job_names(self):
        old_names = ("native-linux-cross (", "Native cross-build (")
        for directory in (ROOT / ".github/workflows", ROOT / "tests"):
            for path in sorted(directory.iterdir()):
                if not path.is_file() or path == Path(__file__).resolve():
                    continue
                content = path.read_text(encoding="utf-8")
                for old in old_names:
                    self.assertNotIn(old, content, f"{path} still references {old!r}")

    def test_native_selection_refines_merge_group_and_push_with_fail_closed_source_hash(self):
        selection = self.jobs["native-selection"]
        for key in ("run_suite", "run_host"):
            self.assertIn(
                f"{key}: ${{{{ steps.source-hash.outputs.{key} || steps.changes.outputs.{key} }}}}",
                selection,
            )
        refinement = selection.split("id: hash-node\n", 1)[1]
        hash_node = refinement.split("\n      - ", 1)[0]
        hash_node_if = hash_node.split("if:", 1)[1].split("continue-on-error:", 1)[0]
        self.assertNotIn("pull_request", hash_node_if)
        self.assertIn("steps.changes.outputs.run_suite == 'true'", hash_node_if)
        self.assertIn("github.event_name == 'merge_group' || github.event_name == 'push'", hash_node_if)
        self.assertIn("steps.diff-base.outputs.sha != ''", hash_node_if)
        for step_id in ("hash-node", "hash-pnpm", "hash-cache-paths", "hash-toolchain-cache", "hash-deps", "source-hash"):
            block = selection.split(f"id: {step_id}\n", 1)[1].split("\n      - ", 1)[0]
            self.assertIn("continue-on-error: true", block, step_id)
        source_hash = selection.split("id: source-hash\n", 1)[1]
        self.assertIn("if: steps.hash-deps.outcome == 'success'", source_hash)
        self.assertIn("CANDIDATE_BASE: ${{ steps.diff-base.outputs.sha }}", source_hash)
        self.assertIn("PRIOR_HOST: ${{ steps.prior-host.outputs.verified }}", source_hash)
        self.assertIn("run: node engine/tooling/native-source-selection.ts", source_hash)
