"""Verify dynamic process-test shard wiring, zero-shard skip safety, and marker gating in typescript.yml."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[1]


class TypeScriptProcessSelectionWorkflow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        workflow = (ROOT / ".github/workflows/typescript.yml").read_text()
        cls.jobs = dict(re.findall(r"(?ms)^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", workflow.split("jobs:\n")[1]))
        aggregate = cls.jobs["typescript"]
        cls.check_script = textwrap.dedent(
            aggregate.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0]
        )

    def run_aggregate(self, event, shards, full, results, *, run_suite="true", run_references="false"):
        env = {
            **os.environ,
            "EVENT_NAME": event,
            "RUN_SUITE": run_suite,
            "RUN_REFERENCES": run_references,
            "PROCESS_SHARDS": shards,
            "PROCESS_FULL": full,
            "RESULTS": json.dumps(results),
        }
        return subprocess.run(["bash", "-e", "-c", self.check_script], env=env, capture_output=True, timeout=5)

    def test_selection_outputs_feed_matrix_and_gate_validation_marker_upload(self):
        unit_job = self.jobs["ts-unit-and-gates"]
        process_job = self.jobs["ts-process"]
        aggregate = self.jobs["typescript"]

        for output in (
            "diff_base: ${{ steps.diff-base.outputs.sha }}",
            "process_shards: ${{ steps.process-selection.outputs.shards }}",
            "process_full: ${{ steps.process-selection.outputs.full }}",
        ):
            self.assertIn(output, unit_job)
        self.assertIn(
            'run: pnpm exec node tooling/select-process-tests.ts --event "$EVENT_NAME" '
            '--base "$CANDIDATE_BASE" --github-output "$GITHUB_OUTPUT"',
            unit_job,
        )
        self.assertIn("AO_PROCESS_BASE: ${{ needs.ts-unit-and-gates.outputs.diff_base }}", process_job)
        self.assertIn("AO_PROCESS_EVENT: ${{ github.event_name }}", process_job)
        self.assertIn(
            'pnpm exec node tooling/select-process-tests.ts --event "$AO_PROCESS_EVENT" '
            '--base "$AO_PROCESS_BASE" --write-files "$selection_file"',
            process_job,
        )
        marker_checkout, marker_compute = aggregate.split("- name: Compute validation marker", 1)
        self.assertIn(
            "needs.ts-unit-and-gates.outputs.process_full == 'true'",
            marker_checkout.rsplit("uses: actions/checkout@", 1)[1],
        )
        self.assertIn(
            "needs.ts-unit-and-gates.outputs.process_full == 'true'",
            marker_compute.split("- name: Upload validation marker", 1)[0],
        )

    @unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "requires bash and jq from the workflow runner")
    def test_zero_shards_passes_in_pr_while_unit_failure_and_non_pr_partial_fail_closed(self):
        full_shards = '["1/4","2/4","3/4","4/4"]'
        ok_skipped = {
            "ts-selection": {"result": "success"},
            "ts-references": {"result": "skipped"},
            "ts-unit-and-gates": {"result": "success"},
            "ts-bridge": {"result": "success"},
            "ts-process": {"result": "skipped"},
        }
        ok_ran = {**ok_skipped, "ts-process": {"result": "success"}}

        for event, shards, full, results in (
            ("pull_request", "[]", "false", ok_skipped),
            ("pull_request", '["1/1"]', "false", ok_ran),
            ("pull_request", '["1/2","2/2"]', "false", ok_ran),
            ("pull_request", '["1/3","2/3","3/3"]', "false", ok_ran),
            ("pull_request", full_shards, "true", ok_ran),
            ("merge_group", full_shards, "true", ok_ran),
            ("push", full_shards, "true", ok_ran),
        ):
            with self.subTest(allowed=(event, shards, full)):
                checked = self.run_aggregate(event, shards, full, results)
                self.assertEqual(checked.returncode, 0, checked.stderr)

        for unit_state in ("failure", "cancelled", "skipped"):
            failed_unit = {**ok_skipped, "ts-unit-and-gates": {"result": unit_state}}
            for shards, full in (("[]", "false"), ("", ""), (full_shards, "true")):
                with self.subTest(unit_state=unit_state, shards=shards, full=full):
                    checked = self.run_aggregate("pull_request", shards, full, failed_unit)
                    self.assertNotEqual(checked.returncode, 0)

        for event, shards, full, results in (
            ("merge_group", "[]", "false", ok_skipped),
            ("merge_group", "[]", "true", ok_skipped),
            ("merge_group", '["1/2","2/2"]', "false", ok_ran),
            ("push", "[]", "false", ok_skipped),
            ("push", '["1/1"]', "false", ok_ran),
            ("pull_request", "[]", "true", ok_skipped),
            ("pull_request", "[]", "false", ok_ran),
            ("pull_request", '["1/2","2/2"]', "false", ok_skipped),
            ("pull_request", "", "false", ok_ran),
            ("pull_request", full_shards, "", ok_ran),
            ("pull_request", '["1/4","2/4"]', "false", ok_ran),
            ("pull_request", '["1/5","2/5","3/5","4/5","5/5"]', "false", ok_ran),
            ("pull_request", "[1,2]", "false", ok_ran),
            ("pull_request", "not-json", "false", ok_ran),
        ):
            with self.subTest(rejected=(event, shards, full)):
                checked = self.run_aggregate(event, shards, full, results)
                self.assertNotEqual(checked.returncode, 0)
