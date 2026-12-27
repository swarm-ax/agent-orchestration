"""Contract tests for single-job native cross builds and S(X) native selection."""

from pathlib import Path
import re
import shutil
import subprocess
import textwrap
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

    def test_cross_builds_are_consolidated_into_one_job_with_shared_coverage(self):
        cross = self.jobs["native-linux-cross"]
        self.assertIn("name: Native cross-build\n", cross)
        self.assertIn("timeout-minutes: 20\n", cross)
        self.assertNotIn("strategy:", cross)
        self.assertNotIn("matrix:", cross)
        self.assertNotIn("continue-on-error", cross)
        self.assertNotIn("|| true", cross)
        self.assertIn("NATIVE_TARGET: cross", cross)
        self.assertEqual(cross.count("pnpm -C engine setup:cross"), 1)
        self.assertEqual(cross.count("*install-zig"), 1)
        self.assertEqual(cross.count("*restore-compiler"), 1)
        self.assertEqual(cross.count("*save-compiler"), 1)
        self.assertIn(
            'node tooling/native-build.ts linux-x64-musl "$scratch/orch-linux-x64-musl" \\\n'
            '            --coverage-out "$coverage"',
            cross,
        )
        self.assertIn("for target in linux-arm64-gnu linux-arm64-musl darwin-arm64; do", cross)
        self.assertIn(
            'node tooling/native-build.ts "$target" "$scratch/orch-$target" \\\n'
            '              --skip-coverage "$coverage"',
            cross,
        )

    def test_cross_job_executes_the_linux_release_before_building_other_targets(self):
        cross = self.jobs["native-linux-cross"]
        build = cross.index("node tooling/native-build.ts linux-x64-musl")
        stamp = cross.index('env -i "$scratch/orch-linux-x64-musl" --self-check')
        parity = cross.index(
            'node tooling/parity/must-native.ts "$scratch/orch-linux-x64-musl" --no-hide-source'
        )
        self.assertLess(build, stamp)
        self.assertLess(stamp, parity)
        self.assertLess(parity, cross.index("for target in linux-arm64-gnu"))

    def test_installed_launcher_fixtures_use_a_trusted_temporary_ancestor(self):
        host = self.jobs["native-linux-host"].split("- name: Answer must-answer rows natively", 1)[1]
        self.assertIn("TMPDIR: /tmp\n", host.split("\n      - ", 1)[0])
        cross = self.jobs["native-linux-cross"]
        self.assertIn("TMPDIR=/tmp node tooling/parity/must-native.ts", cross)

    def test_launcher_paths_trigger_native_host_parity(self):
        selection = self.jobs["native-selection"]
        paths = selection.split('if git diff --quiet --no-renames "$CANDIDATE_BASE" HEAD -- engine/src/slice-router/host-shape/must-answer.json', 1)[1].split("; then", 1)[0]
        for path in (
            "engine/tooling/parity/must-native-host.ts",
            "skills/agent-orchestration/scripts/orch",
            "skills/agent-orchestration/scripts/orch-launcher.sh",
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
        for key in ("run_suite", "run_host", "run_cross"):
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

    @unittest.skipUnless(shutil.which("bash"), "requires bash from the workflow runner")
    def test_required_check_reports_failure_not_skipped_on_upstream_failure_or_cancel(self):
        aggregate = self.jobs["native"]
        self.assertIn("name: Native engine (ubuntu-22.04)\n", aggregate)
        self.assertIn("needs: [native-selection, native-linux-host, native-linux-cross]\n", aggregate)
        self.assertIn(
            "if: ${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}\n",
            aggregate,
        )
        marker_guard = aggregate.split("id: validation-key\n", 1)[1].split("\n      - ", 1)[0]
        self.assertIn("needs.native-selection.outputs.run_suite == 'true'", marker_guard)
        self.assertIn("needs.native-selection.outputs.run_host == 'true'", marker_guard)

        script = textwrap.dedent(aggregate.split("        run: |\n", 1)[1].split("\n      - ", 1)[0])
        cases = (
            ({"RUN_SUITE": "false", "RUN_HOST": "false", "RUN_CROSS": "false",
              "SELECTION": "success", "HOST": "skipped", "CROSS": "skipped"}, True),
            ({"RUN_SUITE": "false", "RUN_HOST": "true", "RUN_CROSS": "false",
              "SELECTION": "success", "HOST": "success", "CROSS": "skipped"}, True),
            ({"RUN_SUITE": "", "RUN_HOST": "", "RUN_CROSS": "",
              "SELECTION": "failure", "HOST": "skipped", "CROSS": "skipped"}, False),
            ({"RUN_SUITE": "", "RUN_HOST": "", "RUN_CROSS": "",
              "SELECTION": "cancelled", "HOST": "skipped", "CROSS": "skipped"}, False),
            ({"RUN_SUITE": "false", "RUN_HOST": "false", "RUN_CROSS": "false",
              "SELECTION": "failure", "HOST": "skipped", "CROSS": "skipped"}, False),
            ({"RUN_SUITE": "false", "RUN_HOST": "false", "RUN_CROSS": "false",
              "SELECTION": "cancelled", "HOST": "skipped", "CROSS": "skipped"}, False),
            ({"RUN_SUITE": "false", "RUN_HOST": "true", "RUN_CROSS": "false",
              "SELECTION": "success", "HOST": "failure", "CROSS": "skipped"}, False),
            ({"RUN_SUITE": "false", "RUN_HOST": "true", "RUN_CROSS": "false",
              "SELECTION": "success", "HOST": "cancelled", "CROSS": "skipped"}, False),
            ({"RUN_SUITE": "false", "RUN_HOST": "true", "RUN_CROSS": "false",
              "SELECTION": "success", "HOST": "skipped", "CROSS": "skipped"}, False),
            ({"RUN_SUITE": "true", "RUN_HOST": "true", "RUN_CROSS": "true",
              "SELECTION": "success", "HOST": "success", "CROSS": "failure"}, False),
            ({"RUN_SUITE": "true", "RUN_HOST": "true", "RUN_CROSS": "true",
              "SELECTION": "success", "HOST": "success", "CROSS": "cancelled"}, False),
            ({"RUN_SUITE": "true", "RUN_HOST": "true", "RUN_CROSS": "true",
              "SELECTION": "success", "HOST": "success", "CROSS": "skipped"}, False),
            ({"RUN_SUITE": "false", "RUN_HOST": "false", "RUN_CROSS": "false",
              "SELECTION": "success", "HOST": "failure", "CROSS": "skipped"}, False),
            ({"RUN_SUITE": "false", "RUN_HOST": "false", "RUN_CROSS": "false",
              "SELECTION": "success", "HOST": "skipped", "CROSS": "cancelled"}, False),
        )
        for env, allowed in cases:
            with self.subTest(env=env):
                checked = subprocess.run(["bash", "-e", "-c", script], env=env, capture_output=True, timeout=5)
                self.assertEqual(checked.returncode == 0, allowed, checked.stderr)
