"""Contract tests for host-only native builds and S(X) native selection."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/native-engine.yml"
BUILD = "native-linux-host"
TEST_JOBS = ("native-linux-tests", "native-linux-must-answer")


def workflow_jobs(text):
    return dict(re.findall(r"(?ms)^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", text.split("jobs:\n")[1]))


def job_steps(text, job):
    """A job's steps in order, with each `- *alias` replaced by its anchored step."""
    anchors = {}
    for body in workflow_jobs(text).values():
        steps = []
        for step in re.split(r"(?m)^(?=      - )", body.split("    steps:\n", 1)[1]):
            step = re.sub(r"(?m)^      #.*\n", "", step).rstrip() + "\n"
            if not step.startswith("      - "):
                continue
            if alias := re.match(r"      - \*([\w-]+)\n", step):
                step = anchors[alias[1]]
            elif anchor := re.match(r"      - &([\w-]+)\n", step):
                anchors[anchor[1]] = step
            steps.append(step)
        if body == workflow_jobs(text)[job]:
            return steps
    raise AssertionError(f"no job {job}")


class NativeCrossJobAndSourceSelection(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = WORKFLOW.read_text(encoding="utf-8")
        cls.jobs = workflow_jobs(cls.text)

    def test_one_build_job_feeds_exactly_two_parallel_test_jobs(self):
        self.assertEqual(set(self.jobs), {"native-selection", BUILD, *TEST_JOBS, "native"})
        self.assertIn(f"needs: [native-selection, {BUILD}, {', '.join(TEST_JOBS)}]\n", self.jobs["native"])
        for job in TEST_JOBS:
            self.assertIn(f"    needs: [native-selection, {BUILD}]\n", self.jobs[job])
            self.assertIn("    if: ${{ needs.native-selection.outputs.run_host == 'true' && ", self.jobs[job])
        builds = [job for job in self.jobs if "tooling/native-build.ts \"$NATIVE_TARGET\"" in "".join(
            job_steps(self.text, job) if "    steps:\n" in self.jobs[job] else [])]
        self.assertEqual(builds, [BUILD])
        self.assertNotIn("run_cross:", self.jobs["native-selection"])
        self.assertNotIn("setup:cross", self.text)

    def test_test_jobs_run_only_the_bytes_the_build_job_recorded(self):
        build = self.jobs[BUILD]
        for output in ("orch_sha256", "artifact_name"):
            self.assertIn(f"      {output}: ${{{{ steps.binary.outputs.{output} }}}}\n", build)
        self.assertIn('digest=$(sha256sum "$RUNNER_TEMP/orch" | cut -d \' \' -f 1)', build)
        for part in ("github.run_id", "github.run_attempt", "inputs.head_sha || github.sha"):
            self.assertIn(part, build.split("ARTIFACT_NAME:", 1)[1].split("\n", 1)[0])
        upload = next(step for step in job_steps(self.text, BUILD) if "actions/upload-artifact@" in step)
        self.assertIn("retention-days: 1\n", upload)
        for job in TEST_JOBS:
            with self.subTest(job=job):
                steps = job_steps(self.text, job)
                download = next(i for i, step in enumerate(steps) if "actions/download-artifact@" in step)
                self.assertIn(f"name: ${{{{ needs.{BUILD}.outputs.artifact_name }}}}\n", steps[download])
                verify = steps[download + 1]
                self.assertIn(f"ORCH_SHA256: ${{{{ needs.{BUILD}.outputs.orch_sha256 }}}}\n", verify)
                self.assertLess(verify.index("sha256sum --check --strict"), verify.index("chmod +x"))
                self.assertNotIn("continue-on-error", verify)
                self.assertNotIn("$RUNNER_TEMP/orch", "".join(steps[:download]))

    def test_every_native_check_runs_in_its_job(self):
        expected = {
            BUILD: ("scriptc coverage tooling/projection-parity.ts", "scriptc coverage src/index-store/entry.ts",
                    "run-tests.ts --group native", "--self-check", ".source_hash == $hash"),
            TEST_JOBS[0]: ("pnpm test:daemon-native --orch", "hook probe", "bridge_checks.py",
                           "tests.test_engine_oracle tests.test_review_shadow\n",
                           "PROJECTION_NATIVE=1", "tests.test_index_settings tests.test_index_handoff",
                           "tests.test_command_api.TestCommandApi.test_hook_probe", "native-safe:",
                           "tooling/parity/installed-dispatch.ts"),
            TEST_JOBS[1]: ("tooling/parity/must-native.ts",),
        }
        for job, commands in expected.items():
            body = "".join(job_steps(self.text, job))
            for command in commands:
                with self.subTest(job=job, command=command):
                    self.assertIn(command, body)

    def test_only_the_build_job_saves_caches_and_only_after_success(self):
        for job in (*TEST_JOBS, "native"):
            self.assertNotIn("actions/cache/save@", "".join(job_steps(self.text, job)))
        saves = [step for step in job_steps(self.text, BUILD) if "actions/cache/save@" in step]
        self.assertEqual(len(saves), 3)
        for step in saves:
            self.assertIn("success() && env.NATIVE_CACHE_WRITE == 'true' &&", step)
            for status in ("always()", "failure()", "cancelled()"):
                self.assertNotIn(status, step)

    def test_compiler_cache_rotates_with_source_and_falls_back_to_compatible_builds(self):
        host = self.jobs["native-linux-host"]
        restore = host.split("id: compiler-cache\n", 1)[1].split("\n      - ", 1)[0]
        prefix = (
            "native-compiler-ubuntu-22.04-${{ runner.arch }}-${{ env.NATIVE_TARGET }}-ziglang-0.16.0-"
            "${{ hashFiles('engine/**/pnpm-lock.yaml', 'engine/package.json', 'engine/pnpm-workspace.yaml', "
            "'engine/tsconfig.json', 'engine/tooling/native-build.ts', 'engine/tooling/native-build-exchange.ts', 'engine/tooling/cross/exchange.zig', '.nvmrc') }}-"
        )
        self.assertIn("key: " + prefix + "${{ hashFiles('engine/src/**', ", restore)
        self.assertIn("restore-keys: |\n            " + prefix + "\n", restore + "\n")

        save = host.split("- name: Save native compiler caches\n", 1)[1].split("\n      - ", 1)[0]
        self.assertIn("env.NATIVE_CACHE_WRITE == 'true'", save)
        self.assertIn("steps.compiler-cache.outputs.cache-hit != 'true'", save)
        self.assertIn("key: ${{ steps.compiler-cache.outputs.cache-primary-key }}", save)

    def test_prepare_compiler_cache_preserves_partial_restores(self):
        prepare = next(step for step in job_steps(self.text, "native-linux-tests")
                       if "name: Prepare private compiler caches\n" in step)
        self.assertIn("COMPILER_MATCHED_KEY: ${{ steps.compiler-cache.outputs.cache-matched-key }}", prepare)
        self.assertIn(
            'if [ -z "$COMPILER_MATCHED_KEY" ]; then\n'
            '            rm -rf -- "$SCRIPTC_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR" "$ZIG_GLOBAL_CACHE_DIR"\n'
            '          fi\n',
            prepare,
        )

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
