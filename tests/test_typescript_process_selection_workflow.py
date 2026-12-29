"""Verify dynamic process-test shard wiring, zero-shard skip safety, full-run bypass, and marker gating in typescript.yml."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest

from tests._isolation import PROCESS_HANG_TIMEOUT

ROOT = Path(__file__).resolve().parents[1]


class TypeScriptProcessSelectionWorkflow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflow_text = (ROOT / ".github/workflows/typescript.yml").read_text()
        cls.jobs = dict(re.findall(r"(?ms)^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", cls.workflow_text.split("jobs:\n")[1]))
        cls.check_script = textwrap.dedent(
            cls.jobs["typescript"].split("        run: |\n", 1)[1].split("\n      - name:", 1)[0]
        )
        cls.process_script = textwrap.dedent(
            cls.jobs["ts-process"].split("- name: Run process shard\n", 1)[1].split("        run: |\n", 1)[1]
        )

    def run_aggregate(self, event, shards, full, results, *, run_suite="true", run_references="false", queue_shards=None):
        env = {
            **os.environ,
            "EVENT_NAME": event,
            "RUN_SUITE": run_suite,
            "RUN_REFERENCES": run_references,
            "PROCESS_SHARDS": shards,
            "QUEUE_SHARDS": shards if queue_shards is None else queue_shards,
            "PROCESS_FULL": full,
            "RESULTS": json.dumps(results),
        }
        return subprocess.run(["bash", "-e", "-c", self.check_script], env=env, capture_output=True, timeout=5)

    def test_queue_selection_runs_in_ts_selection_without_synchronous_weight_refresh(self):
        selection = self.jobs["ts-selection"]
        unit = self.jobs["ts-unit-and-gates"]
        queue_process = self.jobs["ts-process-queue"]
        for removed in (
            "Refresh weights from green land runs",
            "actions/runs/$id/logs",
            "land_process_weights",
            "AO_PROCESS_WEIGHT_OVERRIDES",
        ):
            self.assertNotIn(removed, self.workflow_text)
        guard = "if: github.event_name != 'pull_request' && inputs.queue_part != 'unit' && steps.changes.outputs.run_suite != 'false'"
        queue_steps = selection.split("- name: Check whether the candidate changes suite paths\n", 1)[1]
        for marker in (
            "uses: actions/setup-node@",
            "uses: pnpm/action-setup@",
            "id: pnpm-paths",
            "uses: actions/cache/restore@",
            "run: bash ../scripts/worktree-setup.sh",
            "id: queue-process-selection",
        ):
            step = next(part for part in queue_steps.split("\n      - ") if marker in part)
            self.assertIn(guard, step, marker)
        for output in (
            "queue_shards: ${{ github.event_name != 'pull_request' && inputs.queue_part != 'unit' && steps.queue-process-selection.outputs.shards || '' }}",
            "queue_process_full: ${{ github.event_name != 'pull_request' && inputs.queue_part != 'unit' && steps.queue-process-selection.outputs.full || '' }}",
            "RUNNER_POOL_CONFIG: .github/runner-pool.json",
            "GH_TOKEN: ${{ github.token }}",
        ):
            self.assertIn(output, selection)
        self.assertIn(
            'run: pnpm exec node tooling/select-process-tests.ts --event "$EVENT_NAME" '
            '--base "$CANDIDATE_BASE" --github-output "$GITHUB_OUTPUT"',
            selection,
        )
        self.assertNotIn("RUNNER_POOL_CONFIG", unit)
        self.assertNotIn("queue_shards:", unit)
        self.assertNotIn("AO_PROCESS_WEIGHT_OVERRIDES", queue_process)

    def test_typescript_shards_and_marker_contract(self):
        jobs = self.jobs
        for index in range(1, 5):
            self.assertNotIn(f"ts-process-{index}", jobs)
        unit_job, process = jobs["ts-unit-and-gates"], jobs["ts-process"]
        for output in (
            "diff_base: ${{ steps.diff-base.outputs.sha }}",
            "process_shards: ${{ steps.process-selection.outputs.shards }}",
            "process_full: ${{ steps.process-selection.outputs.full }}",
        ):
            self.assertIn(output, unit_job)
        pr_select = unit_job.split("- name: Select process test shards\n", 1)[1].split("\n      - ", 1)[0]
        self.assertIn("if: github.event_name == 'pull_request'", pr_select)
        self.assertIn(
            'run: pnpm exec node tooling/select-process-tests.ts --event "$EVENT_NAME" '
            '--base "$CANDIDATE_BASE" --github-output "$GITHUB_OUTPUT"',
            pr_select,
        )
        self.assertCountEqual(re.search(r"needs: \[(.+)\]", process)[1].split(", "), ["ts-selection", "ts-unit-and-gates"])
        self.assertIn(
            "if: ${{ github.event_name == 'pull_request' && !github.event.pull_request.draft"
            " && needs.ts-selection.outputs.run_suite != 'false' && needs.ts-unit-and-gates.result == 'success'"
            " && needs.ts-unit-and-gates.outputs.process_shards != '[]' }}",
            process,
        )
        self.assertNotIn("github.event_name != 'pull_request'", process)
        self.assertIn("timeout-minutes: 15\n", process)
        self.assertIn(
            "    strategy:\n      fail-fast: false\n      matrix:\n"
            "        shard: ${{ fromJSON(needs.ts-unit-and-gates.outputs.process_shards || '[\"1/8\",\"2/8\",\"3/8\",\"4/8\",\"5/8\",\"6/8\",\"7/8\",\"8/8\"]') }}\n",
            process,
        )
        self.assertIn("AO_PROCESS_SHARD: ${{ matrix.shard }}", process)
        self.assertIn("AO_PROCESS_BASE: ${{ needs.ts-unit-and-gates.outputs.diff_base }}", process)
        self.assertIn("AO_PROCESS_EVENT: ${{ github.event_name }}", process)
        self.assertIn("AO_PROCESS_FULL: ${{ needs.ts-unit-and-gates.outputs.process_full }}", process)
        self.assertIn('AO_REQUIRE_ENGINE_SANDBOX: "1"', process)
        self.assertIn("ts-process-queue", jobs)
        queue_process = jobs["ts-process-queue"]
        self.assertIn("    needs: ts-selection\n", queue_process)
        self.assertNotIn("ts-unit-and-gates", queue_process)
        self.assertIn(
            "if: ${{ github.event_name != 'pull_request' && inputs.queue_part != 'unit' && needs.ts-selection.outputs.run_suite != 'false' }}",
            queue_process,
        )
        self.assertIn("timeout-minutes: 35\n", queue_process)
        self.assertIn(
            "    strategy:\n      fail-fast: true\n      matrix:\n"
            "        shard: ${{ fromJSON(needs.ts-selection.outputs.queue_shards || '"
            + json.dumps([f"{i}/12" for i in range(1, 13)], separators=(",", ":")) + "') }}\n",
            queue_process,
        )
        self.assertIn("defaults: *engine-defaults\n", queue_process)
        self.assertIn("AO_PROCESS_SHARD: ${{ matrix.shard }}", queue_process)
        self.assertIn('AO_REQUIRE_ENGINE_SANDBOX: "1"', queue_process)
        for anchor in ("- *checkout", "- *node", "- *pnpm", "- *pnpm-paths", "- *pnpm-restore", "- *install"):
            self.assertIn(anchor, queue_process)
        self.assertIn(
            'run: pnpm exec node tooling/run-tests.ts --group process --shard "$AO_PROCESS_SHARD"',
            queue_process,
        )
        self.assertIn("run: pnpm exec node tooling/run-tests.ts --group exclusive", jobs["ts-bridge"])
        bridge_step = jobs["ts-bridge"].split("- name: Run Python bridge tests\n", 1)[1].split("- name:", 1)[0]
        self.assertIn("run: |\n          cd ..\n          python3 -m unittest ", bridge_step)
        self.assertNotIn("node_modules/.bin", bridge_step)
        self.assertIn("run: pnpm exec node tooling/run-tests.ts --group unit", unit_job)
        self.assertNotIn("--group native", self.workflow_text)
        native_smoke = (ROOT / ".github/workflows/native-engine.yml").read_text().split("- name: Build and smoke native executable", 1)[1]
        self.assertIn("command -v clang\n", native_smoke.split("- name:", 1)[0])
        self.assertIn("--group native", native_smoke.split("- name:", 1)[0])
        aggregate = jobs["typescript"]
        self.assertIn(
            "if: ${{ !cancelled() && inputs.queue_part == '' && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
            aggregate,
        )
        self.assertCountEqual(
            re.search(r"needs: \[(.+)\]", aggregate)[1].split(", "),
            ["ts-selection", "ts-references", "ts-unit-and-gates", "ts-bridge", "ts-process", "ts-process-queue"],
        )
        self.assertIn(
            "if: ${{ inputs.queue_part != 'unit' && needs.ts-selection.outputs.run_references == 'true' && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
            jobs["ts-references"],
        )
        queue_verify = jobs["ts-queue-verify"]
        self.assertCountEqual(
            re.search(r"needs: \[(.+)\]", queue_verify)[1].split(", "),
            ["ts-selection", "ts-references", "ts-bridge", "ts-process-queue"],
        )
        self.assertIn("if: ${{ !cancelled() && inputs.queue_part == 'heavy' }}", queue_verify)
        self.assertIn("timeout-minutes: 15\n", jobs["ts-references"])
        self.assertIn(
            "    strategy:\n      fail-fast: false\n      matrix:\n"
            '        shard: ["1/4", "2/4", "3/4", "4/4"]\n',
            jobs["ts-references"],
        )
        self.assertIn("AO_REFERENCES_SHARD: ${{ matrix.shard }}", jobs["ts-references"])
        self.assertIn("      - *build-test-cli\n", jobs["ts-references"])
        self.assertIn(
            'run: pnpm exec node tooling/run-tests.ts --group references --shard "$AO_REFERENCES_SHARD"\n',
            jobs["ts-references"],
        )
        for step in ("Check vendored CI recovery", "Ratchet Oxlint configuration", "Check runtime pin",
                     "Run fast gates", "Check production dependencies", "Check added comments"):
            self.assertIn(f"- name: {step}\n", aggregate)
            self.assertIn(f"- name: {step}\n", unit_job)
        marker_checkout, marker_compute = aggregate.split("- name: Compute validation marker", 1)
        self.assertIn("needs.ts-unit-and-gates.outputs.process_full == 'true'", marker_checkout.rsplit("uses: actions/checkout@", 1)[1])
        self.assertIn("needs.ts-selection.outputs.queue_process_full == 'true'", marker_checkout.rsplit("uses: actions/checkout@", 1)[1])
        self.assertIn("needs.ts-unit-and-gates.outputs.process_full == 'true'", marker_compute.split("- name: Upload validation marker", 1)[0])
        self.assertIn("needs.ts-selection.outputs.queue_process_full == 'true'", marker_compute.split("- name: Upload validation marker", 1)[0])
        self.assertIn("QUEUE_SHARDS: ${{ needs.ts-selection.outputs.queue_shards }}", aggregate)
        self.assertIn(
            "PROCESS_FULL: ${{ github.event_name == 'pull_request' && needs.ts-unit-and-gates.outputs.process_full"
            " || needs.ts-selection.outputs.queue_process_full }}",
            aggregate,
        )
        self.assertIn("steps.tests.outcome == 'success'", aggregate.split("- name: Upload validation marker")[1])

    @unittest.skipUnless(shutil.which("bash"), "requires bash from the workflow runner")
    def test_process_shard_skips_files_file_when_full_or_non_pr(self):
        with tempfile.TemporaryDirectory() as scratch:
            bin_dir, log = Path(scratch, "bin"), Path(scratch, "pnpm.log")
            bin_dir.mkdir()
            (bin_dir / "pnpm").write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> "{log}"\n')
            (bin_dir / "pnpm").chmod(0o755)
            base_env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "AO_PROCESS_SHARD": "1/4",
                        "AO_PROCESS_BASE": "a" * 40}
            for event, full, selective in (
                ("pull_request", "true", False),
                ("pull_request", "", False),
                ("merge_group", "true", False),
                ("merge_group", "false", False),
                ("push", "false", False),
                ("pull_request", "false", True),
            ):
                with self.subTest(event=event, full=full):
                    log.unlink(missing_ok=True)
                    env = {**base_env, "AO_PROCESS_EVENT": event, "AO_PROCESS_FULL": full}
                    checked = subprocess.run(["bash", "-e", "-c", self.process_script], env=env, capture_output=True, text=True, timeout=5)
                    self.assertEqual(checked.returncode, 0, checked.stderr)
                    calls = log.read_text().splitlines()
                    if selective:
                        self.assertEqual(len(calls), 2)
                        self.assertIn("tooling/select-process-tests.ts --event pull_request", calls[0])
                        self.assertIn("--write-files", calls[0])
                        self.assertIn("tooling/run-tests.ts --group process --shard 1/4 --files-file", calls[1])
                    else:
                        self.assertEqual(calls, ["exec node tooling/run-tests.ts --group process --shard 1/4"])

    @unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "requires bash and jq from the workflow runner")
    def test_typescript_required_check_rejects_incomplete_results(self):
        suite_jobs = ("ts-unit-and-gates", "ts-bridge", "ts-process", "ts-process-queue")
        full_shards = '["1/8","2/8","3/8","4/8","5/8","6/8","7/8","8/8"]'
        cases = []
        for event, selection, references, shards, full, unit, bridge, process, process_queue, refs in (
            ("pull_request", "true", "false", full_shards, "true", "success", "success", "success", "skipped", "skipped"),
            ("pull_request", "true", "false", '["1/2","2/2"]', "false", "success", "success", "success", "skipped", "skipped"),
            ("pull_request", "true", "false", '["1/1"]', "false", "success", "success", "success", "skipped", "skipped"),
            ("pull_request", "true", "false", "[]", "false", "success", "success", "skipped", "skipped", "skipped"),
            ("merge_group", "true", "false", full_shards, "true", "success", "success", "skipped", "success", "skipped"),
            ("push", "true", "false", full_shards, "true", "success", "success", "skipped", "success", "skipped"),
            ("pull_request", "false", "false", "", "", "skipped", "skipped", "skipped", "skipped", "skipped"),
            ("pull_request", "false", "true", "", "", "skipped", "skipped", "skipped", "skipped", "success"),
            ("merge_group", "false", "false", "", "", "skipped", "skipped", "skipped", "skipped", "skipped"),
            ("merge_group", "false", "true", "", "", "skipped", "skipped", "skipped", "skipped", "success"),
            ("push", "false", "false", "", "", "skipped", "skipped", "skipped", "skipped", "skipped"),
            ("push", "false", "true", "", "", "skipped", "skipped", "skipped", "skipped", "success"),
        ):
            complete = {
                "ts-selection": {"result": "success"},
                "ts-references": {"result": refs},
                "ts-unit-and-gates": {"result": unit},
                "ts-bridge": {"result": bridge},
                "ts-process": {"result": process},
                "ts-process-queue": {"result": process_queue},
            }
            cases.extend([
                (event, selection, references, shards, full, complete, True),
                (event, "", references, shards, full, complete, False),
                (event, selection, "", shards, full, complete, False),
            ])
            for name in complete:
                cases.append((event, selection, references, shards, full, {k: v for k, v in complete.items() if k != name}, False))
                for bad in {"success", "skipped", "failure", "cancelled"} - {complete[name]["result"]}:
                    cases.append((event, selection, references, shards, full, {**complete, name: {"result": bad}}, False))
        for selection_result in ("failure", "cancelled", "skipped"):
            results = {"ts-selection": {"result": selection_result}, "ts-references": {"result": "skipped"},
                       **{name: {"result": "skipped"} for name in suite_jobs}}
            cases.append(("pull_request", "", "", "", "", results, False))
            cases.append(("merge_group", "", "", "", "", results, False))
        for event, decision, run_references, shards, full, results, expected in cases:
            with self.subTest(event=event, decision=decision, references=run_references, shards=shards, full=full):
                checked = self.run_aggregate(event, shards, full, results, run_suite=decision, run_references=run_references)
                self.assertEqual(checked.returncode == 0, expected, checked.stderr)

    @unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "requires bash and jq from the workflow runner")
    def test_zero_shards_passes_in_pr_while_unit_failure_and_non_pr_partial_fail_closed(self):
        full_shards = '["1/8","2/8","3/8","4/8","5/8","6/8","7/8","8/8"]'
        ok_skipped = {
            "ts-selection": {"result": "success"},
            "ts-references": {"result": "skipped"},
            "ts-unit-and-gates": {"result": "success"},
            "ts-bridge": {"result": "success"},
            "ts-process": {"result": "skipped"},
            "ts-process-queue": {"result": "skipped"},
        }
        ok_pr_ran = {**ok_skipped, "ts-process": {"result": "success"}}
        ok_queue_ran = {**ok_skipped, "ts-process-queue": {"result": "success"}}

        for unit_state in ("failure", "cancelled", "skipped"):
            failed_unit = {**ok_skipped, "ts-unit-and-gates": {"result": unit_state}}
            for shards, full in (("[]", "false"), ("", ""), (full_shards, "true")):
                with self.subTest(unit_state=unit_state, shards=shards, full=full):
                    self.assertNotEqual(self.run_aggregate("pull_request", shards, full, failed_unit).returncode, 0)

        for event, shards, full, results in (
            ("merge_group", "[]", "false", ok_skipped),
            ("merge_group", "[]", "true", ok_skipped),
            ("merge_group", '["1/2","2/2"]', "false", ok_queue_ran),
            ("merge_group", full_shards, "true", ok_pr_ran),
            ("push", "[]", "false", ok_skipped),
            ("push", '["1/1"]', "false", ok_queue_ran),
            ("push", full_shards, "true", ok_pr_ran),
            ("pull_request", "[]", "true", ok_skipped),
            ("pull_request", "[]", "false", ok_pr_ran),
            ("pull_request", "[]", "false", ok_queue_ran),
            ("pull_request", '["1/2","2/2"]', "false", ok_skipped),
            ("pull_request", full_shards, "true", ok_queue_ran),
            ("pull_request", "", "false", ok_pr_ran),
            ("pull_request", full_shards, "", ok_pr_ran),
            ("pull_request", '["1/4","2/4"]', "false", ok_pr_ran),
            ("pull_request", json.dumps([f"{i}/9" for i in range(1, 10)]), "false", ok_pr_ran),
            ("pull_request", json.dumps([f"{i}/12" for i in range(1, 13)]), "false", ok_pr_ran),
            ("merge_group", json.dumps([f"{i}/13" for i in range(1, 14)]), "true", ok_queue_ran),
            ("pull_request", "[1,2]", "false", ok_pr_ran),
            ("pull_request", '[] ["1/1"]', "false", ok_pr_ran),
            ("pull_request", "not-json", "false", ok_pr_ran),
        ):
            with self.subTest(rejected=(event, shards, full)):
                self.assertNotEqual(self.run_aggregate(event, shards, full, results).returncode, 0)

        for event, shards, full, results in (
            ("pull_request", json.dumps([f"{i}/8" for i in range(1, 9)]), "true", ok_pr_ran),
            ("merge_group", json.dumps([f"{i}/8" for i in range(1, 9)]), "true", ok_queue_ran),
            ("merge_group", json.dumps([f"{i}/12" for i in range(1, 13)]), "true", ok_queue_ran),
        ):
            with self.subTest(accepted=(event, shards, full)):
                checked = self.run_aggregate(event, shards, full, results)
                self.assertEqual(checked.returncode, 0, checked.stderr)

    @unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "requires bash and jq from the workflow runner")
    def test_queue_aggregator_validates_queue_shards(self):
        def shards(count):
            return json.dumps([f"{i}/{count}" for i in range(1, count + 1)])

        green = {
            "ts-selection": {"result": "success"},
            "ts-references": {"result": "skipped"},
            "ts-unit-and-gates": {"result": "success"},
            "ts-bridge": {"result": "success"},
            "ts-process": {"result": "skipped"},
            "ts-process-queue": {"result": "success"},
        }
        for queue_shards, expected in (
            *((shards(count), True) for count in range(2, 13)),
            ("", True),
            (shards(1), False), (shards(13), False), ("[]", False), (" ", False), ('["1/3","2/3"]', False),
            ("not-json", False), ("null", False), ('[] ["1/2","2/2"]', False),
        ):
            with self.subTest(queue_shards=queue_shards):
                checked = self.run_aggregate("merge_group", shards(8), "true", green, queue_shards=queue_shards)
                self.assertEqual(checked.returncode == 0, expected, checked.stderr)
        fallback = re.search(r"outputs\.queue_shards \|\| '([^']+)'", self.jobs["ts-process-queue"])[1]
        self.assertEqual(json.loads(fallback), json.loads(shards(12)))
        self.assertIn(f"shards='{fallback}'\n", self.check_script)
        for result in ("skipped", "failure"):
            broken = {**green, "ts-process-queue": {"result": result}}
            checked = self.run_aggregate("merge_group", "", "true", broken, queue_shards="")
            self.assertNotEqual(checked.returncode, 0)
        pull_request = {**green, "ts-process": {"result": "success"}, "ts-process-queue": {"result": "skipped"}}
        checked = self.run_aggregate("pull_request", shards(1), "false", pull_request, queue_shards="")
        self.assertEqual(checked.returncode, 0, checked.stderr)

    @unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "requires bash and jq from the workflow runner")
    def test_queue_aggregator_fails_when_process_queue_or_unit_is_skipped_cancelled_or_failed(self):
        full_shards = '["1/8","2/8","3/8","4/8","5/8","6/8","7/8","8/8"]'
        queue_green = {
            "ts-selection": {"result": "success"},
            "ts-references": {"result": "skipped"},
            "ts-unit-and-gates": {"result": "success"},
            "ts-bridge": {"result": "success"},
            "ts-process": {"result": "skipped"},
            "ts-process-queue": {"result": "success"},
        }
        for event in ("merge_group", "push", "workflow_dispatch"):
            with self.subTest(event=event, case="unit-failure-queue-not-started"):
                res = {**queue_green, "ts-unit-and-gates": {"result": "failure"},
                       "ts-process-queue": {"result": "skipped"}}
                for shards, full in ((full_shards, "true"), ("", "")):
                    self.assertNotEqual(self.run_aggregate(event, shards, full, res).returncode, 0)
            with self.subTest(event=event, case="green"):
                self.assertEqual(self.run_aggregate(event, full_shards, "true", queue_green).returncode, 0)
            with self.subTest(event=event, case="process-queue-skipped"):
                res = {**queue_green, "ts-process-queue": {"result": "skipped"}}
                self.assertNotEqual(self.run_aggregate(event, full_shards, "true", res).returncode, 0)
            with self.subTest(event=event, case="process-queue-cancelled"):
                res = {**queue_green, "ts-process-queue": {"result": "cancelled"}}
                self.assertNotEqual(self.run_aggregate(event, full_shards, "true", res).returncode, 0)
            with self.subTest(event=event, case="process-queue-failure"):
                res = {**queue_green, "ts-process-queue": {"result": "failure"}}
                self.assertNotEqual(self.run_aggregate(event, full_shards, "true", res).returncode, 0)
            with self.subTest(event=event, case="unit-skipped"):
                res = {**queue_green, "ts-unit-and-gates": {"result": "skipped"}}
                self.assertNotEqual(self.run_aggregate(event, full_shards, "true", res).returncode, 0)
                self.assertNotEqual(self.run_aggregate(event, "", "", res).returncode, 0)
            with self.subTest(event=event, case="unit-cancelled"):
                res = {**queue_green, "ts-unit-and-gates": {"result": "cancelled"}}
                self.assertNotEqual(self.run_aggregate(event, full_shards, "true", res).returncode, 0)
                self.assertNotEqual(self.run_aggregate(event, "", "", res).returncode, 0)
            with self.subTest(event=event, case="unit-failure"):
                res = {**queue_green, "ts-unit-and-gates": {"result": "failure"}}
                self.assertNotEqual(self.run_aggregate(event, full_shards, "true", res).returncode, 0)
                self.assertNotEqual(self.run_aggregate(event, "", "", res).returncode, 0)

    @unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "requires bash and jq from the workflow runner")
    def test_run_suite_false_skips_both_process_jobs_and_keeps_aggregator_green(self):
        for job_name in ("ts-process", "ts-process-queue"):
            self.assertIn("needs.ts-selection.outputs.run_suite != 'false'", self.jobs[job_name])
        for event in ("pull_request", "merge_group", "push"):
            for run_references, refs_result in (("false", "skipped"), ("true", "success")):
                skipped_all = {
                    "ts-selection": {"result": "success"},
                    "ts-references": {"result": refs_result},
                    "ts-unit-and-gates": {"result": "skipped"},
                    "ts-bridge": {"result": "skipped"},
                    "ts-process": {"result": "skipped"},
                    "ts-process-queue": {"result": "skipped"},
                }
                with self.subTest(event=event, run_references=run_references):
                    checked = self.run_aggregate(
                        event, "", "", skipped_all, run_suite="false", run_references=run_references
                    )
                    self.assertEqual(checked.returncode, 0, checked.stderr)
                for unexpected in ("ts-process", "ts-process-queue"):
                    with self.subTest(event=event, run_references=run_references, unexpected=unexpected):
                        bad = {**skipped_all, unexpected: {"result": "success"}}
                        self.assertNotEqual(
                            self.run_aggregate(event, "", "", bad, run_suite="false", run_references=run_references).returncode,
                            0,
                        )

    @unittest.skipUnless(shutil.which("git") and shutil.which("bash"), "requires bash and git from the workflow runner")
    def test_knip_fragment_only_change_runs_the_suite(self):
        step = self.jobs["ts-selection"].split("- name: Check whether the candidate changes suite paths\n", 1)[1]
        script = textwrap.dedent(step.split("        run: |\n", 1)[1].split("\n      - ", 1)[0])
        with tempfile.TemporaryDirectory() as scratch:
            repo, output = Path(scratch, "repo"), Path(scratch, "github-output")
            repo.mkdir()
            env = {**os.environ, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
                   "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.invalid",
                   "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.invalid"}

            def git(*args):
                return subprocess.run(["git", *args], cwd=repo, env=env, check=True, capture_output=True,
                                      text=True, timeout=10).stdout.strip()

            git("init", "-q")
            git("commit", "-q", "--allow-empty", "-m", "base")
            for changed, expected in (("docs/note.md", "false"), ("engine/knip.d/sample.json", "true")):
                with self.subTest(changed=changed):
                    base = git("rev-parse", "HEAD")
                    path = repo / changed
                    path.parent.mkdir(parents=True)
                    path.write_text("{}\n")
                    git("add", "-A")
                    git("commit", "-qm", changed)
                    output.unlink(missing_ok=True)
                    checked = subprocess.run(
                        ["bash", "-e", "-c", script], cwd=repo, capture_output=True, text=True, timeout=10,
                        env={**env, "PRIOR": "", "CANDIDATE_BASE": base, "GITHUB_OUTPUT": str(output),
                             "GITHUB_EVENT_NAME": "pull_request"},
                    )
                    self.assertEqual(checked.returncode, 0, checked.stderr)
                    self.assertIn(f"run_suite={expected}\n", output.read_text())

    @unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "requires bash and jq from the workflow runner")
    def test_ts_queue_verify_fails_closed_for_heavy_queue_part(self):
        script = textwrap.dedent(self.jobs["ts-queue-verify"].split("        run: |\n", 1)[1])

        def run_verify(shards, full, results, *, run_suite="true", run_references="false"):
            env = {**os.environ, "RUN_SUITE": run_suite, "RUN_REFERENCES": run_references,
                   "QUEUE_SHARDS": shards, "PROCESS_FULL": full, "RESULTS": json.dumps(results)}
            return subprocess.run(["bash", "-e", "-c", script], env=env, capture_output=True, timeout=PROCESS_HANG_TIMEOUT)

        shards = '["1/8","2/8","3/8","4/8","5/8","6/8","7/8","8/8"]'
        green = {"ts-selection": {"result": "success"}, "ts-references": {"result": "skipped"},
                 "ts-bridge": {"result": "success"}, "ts-process-queue": {"result": "success"}}
        self.assertEqual(run_verify(shards, "true", green).returncode, 0)
        self.assertEqual(run_verify("", "true", green).returncode, 0)
        self.assertNotEqual(run_verify(shards, "false", green).returncode, 0)
        self.assertNotEqual(run_verify("[]", "true", green).returncode, 0)
        for job_name in ("ts-selection", "ts-bridge", "ts-process-queue"):
            for bad in ("skipped", "failure", "cancelled"):
                self.assertNotEqual(run_verify(shards, "true", {**green, job_name: {"result": bad}}).returncode, 0)
        skipped = {**green, "ts-bridge": {"result": "skipped"}, "ts-process-queue": {"result": "skipped"}}
        self.assertEqual(run_verify("", "", skipped, run_suite="false").returncode, 0)
        self.assertEqual(run_verify("", "", {**skipped, "ts-references": {"result": "success"}},
                                    run_suite="false", run_references="true").returncode, 0)
        self.assertNotEqual(run_verify("", "", skipped, run_suite="false", run_references="true").returncode, 0)
