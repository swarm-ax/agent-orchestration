"""Contract tests for producing sealed engine artifacts in the main merge queue."""

import re
import unittest

from tests.test_native_cross_job import WORKFLOW, workflow_jobs


GUARD = "github.event_name == 'merge_group' && github.event.merge_group.base_ref == 'refs/heads/main'"
ASSETS = "${{ runner.temp }}/engine-assets/*"
JOBS = {
    "native-linux-host": "engine-linux-x64-gnu",
    "native-linux-cross": "engine-cross-and-node",
}


class NativeMergeGroupArtifacts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = WORKFLOW.read_text(encoding="utf-8")
        cls.jobs = workflow_jobs(cls.text)

    def step(self, job, name):
        steps = self.jobs[job].split("\n      - ")
        matches = [step for step in steps if step.startswith(f"name: {name}\n")]
        self.assertEqual(len(matches), 1, f"{job}: {name}")
        return matches[0]

    def assert_order(self, text, *parts):
        pos = 0
        for part in parts:
            found = text.find(part, pos)
            self.assertNotEqual(found, -1, f"Missing or out of order: {part}")
            pos = found + len(part)

    def test_permissions_and_secrets(self):
        self.assertRegex(self.text, r"(?m)^permissions:\n  contents: read\n  actions: read\n\n")
        for job, body in self.jobs.items():
            with self.subTest(job=job):
                permissions = re.search(r"(?m)^    permissions:\n((?:^      [^\n]+\n)+)", body)
                if job in JOBS:
                    self.assertIsNotNone(permissions)
                    self.assertEqual(dict(line.strip().split(": ") for line in permissions[1].splitlines()),
                                     {"contents": "read", "actions": "read",
                                      "id-token": "write", "attestations": "write"})
                else:
                    self.assertIsNone(permissions)
        self.assertNotRegex(self.text, r"\bsecrets\s*[.\[]")

    def test_actions_attest_then_upload_the_same_staged_files(self):
        for job, artifact in JOBS.items():
            with self.subTest(job=job):
                attest = self.step(job, "Attest engine build provenance")
                upload = self.step(job, "Upload verified engine artifacts")
                for step in (attest, upload):
                    self.assertIn(f"        if: {GUARD}\n", step)
                    self.assertNotIn("continue-on-error:", step)
                self.assertIn(
                    "uses: actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8 # v4.2.2",
                    attest,
                )
                self.assertIn(f"          subject-path: {ASSETS}", attest.splitlines())
                self.assertIn(
                    "uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2",
                    upload,
                )
                for setting in (f"name: {artifact}-${{{{ github.sha }}}}", f"path: {ASSETS}",
                                "retention-days: 3", "if-no-files-found: error"):
                    self.assertIn(f"          {setting}", upload.splitlines())

    def test_host_stages_the_verified_binary(self):
        stage = self.step("native-linux-host", "Stage verified host engine")
        self.assertIn(f"        if: {GUARD}\n", stage)
        self.assertIn(
            'install -Dm0755 "$RUNNER_TEMP/orch" "$RUNNER_TEMP/engine-assets/agent-orchestration-linux-x64-gnu"',
            stage,
        )
        self.assert_order(
            self.jobs["native-linux-host"],
            "Build and smoke native executable",
            "Answer must-answer rows natively",
            "Verify native CLI handling of invalid values and directory permissions",
            "Verify an installed dispatch receipt without the build checkout",
            "Stage verified host engine",
            "Attest engine build provenance",
            "Upload verified engine artifacts",
        )

    def test_cross_stages_binaries_before_scratch_cleanup(self):
        cross = self.step("native-linux-cross", "Cross-build and verify executables")
        self.assertIn(f"PUBLISH_ENGINE: ${{{{ {GUARD} }}}}\n", cross)
        self.assert_order(
            cross,
            "scratch=$(mktemp -d)",
            "trap 'rm -rf -- \"$scratch\"' EXIT",
            'native-build.ts linux-x64-musl "$scratch/orch-linux-x64-musl"',
            'env -i "$scratch/orch-linux-x64-musl" --self-check',
            "'.schema == 2 and .source_hash == $hash'",
            'TMPDIR=/tmp node tooling/parity/must-native.ts "$scratch/orch-linux-x64-musl" --no-hide-source --musl-smoke',
            "for target in linux-arm64-gnu linux-arm64-musl darwin-arm64; do",
            '--skip-coverage "$coverage"',
            'if [ "$PUBLISH_ENGINE" = true ]; then',
            "for target in linux-x64-musl linux-arm64-gnu linux-arm64-musl darwin-arm64; do",
            'install -Dm0755 "$scratch/orch-$target" "$assets/agent-orchestration-$target"',
        )
        self.assertIn('assets="$RUNNER_TEMP/engine-assets"', cross)

    def test_exact_node_bundle_passes_stamp_and_parity_before_attestation(self):
        job = "native-linux-cross"
        bundle = self.step(job, "Build and verify the Node 26 bundle")
        self.assertIn(f"        if: {GUARD}\n", bundle)
        self.assertIn('assets="$RUNNER_TEMP/engine-assets"', bundle)
        self.assert_order(
            bundle,
            'AO_BUILD_SOURCE_HASH="$source_hash" node tooling/build-node-bundle.ts "$assets/agent-orchestration-node.mjs"',
            'bundle="$assets/agent-orchestration-node.mjs"',
            "node_bin=$(command -v node)",
            'clean=$(env -i "$node_bin" "$bundle" --self-check)',
            "COMPILED_ENGINE_SOURCE_HASH=spoof AO_BUILD_SOURCE_HASH=spoof "
            'AO_BUILD_ENGINE_VERSION=spoof AO_BUILD_SOURCE_TREE=spoof "$node_bin" "$bundle" --self-check',
            '[ "$clean" = "$spoofed" ]',
            'jq -e --arg hash "$source_hash"',
            "'.schema == 2 and .source_hash == $hash'",
            r'''printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$node_bin" "$bundle" > "$wrapper"''',
            'chmod 0755 "$wrapper"',
            'TMPDIR=/tmp node tooling/parity/must-native.ts "$wrapper" --no-hide-source --musl-smoke',
        )
        self.assert_order(
            self.jobs[job],
            "Cross-build and verify executables",
            "Build and verify the Node 26 bundle",
            "Attest engine build provenance",
            "Upload verified engine artifacts",
        )

    def test_pr_validation_reuse_cannot_skip_producing_selected_queue_artifacts(self):
        full = self.step("native-selection", "Probe reusable validation")
        host = self.step("native-selection", "Probe reusable host validation")
        self.assertIn(f"!({GUARD})", full)
        self.assertIn("github.event.merge_group.base_ref != 'refs/heads/main'", host)
