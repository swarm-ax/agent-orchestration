"""The queue verifies the host and reuses PR markers without producing assets."""

import unittest

from tests.test_native_cross_job import TEST_JOBS, WORKFLOW, job_steps, workflow_jobs


class NativeMergeGroupArtifacts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = WORKFLOW.read_text(encoding="utf-8")
        cls.jobs = workflow_jobs(cls.text)

    def test_read_only_and_only_pr_markers_uploaded(self):
        self.assertIn("permissions:\n  contents: read\n  actions: read\n\n", self.text)
        self.assertEqual(self.text.count("permissions:"), 1)
        for forbidden in (": write", "id-token:", "attest", "engine-assets", "secrets."):
            self.assertNotIn(forbidden, self.text)
        self.assertEqual(self.text.count("actions/upload-artifact@"), 3)

        for job in ("native-linux-host", *TEST_JOBS):
            self.assertNotIn("host-key", self.jobs[job])
        host_compute, host_upload = self.jobs["native"].split("id: host-key\n")[1].split("\n      - ")
        self.assertIn("needs.native-selection.outputs.run_host == 'true' && github.event_name == 'pull_request'",
                      host_compute)
        self.assertNotIn("merge_group", host_compute)
        self.assertIn("BASE_SHA: ${{ github.event.pull_request.base.sha }}", host_compute)
        self.assertIn("if: steps.host-key.outputs.marker != '' && steps.results.outcome == 'success'", host_upload)
        self.assertIn("name: Upload host validation marker\n", host_upload)
        self.assertIn("path: ${{ runner.temp }}/validation-key.txt", host_upload)

        marker_if = (
            "if: needs.native-selection.outputs.run_suite == 'true' && "
            "needs.native-selection.outputs.run_host == 'true' && "
            "(github.event_name == 'pull_request' || github.event_name == 'merge_group')"
        )
        setup_if = (
            "if: needs.native-selection.outputs.run_host == 'true' && (github.event_name == 'pull_request' || "
            "(github.event_name == 'merge_group' && needs.native-selection.outputs.run_suite == 'true'))"
        )
        _results, checkout, setup_python, validation_compute, validation_upload = (
            self.jobs["native"].split("\n      - ")[1:6]
        )
        for step in (checkout, setup_python):
            self.assertIn(setup_if, step)
        self.assertIn(marker_if, validation_compute)
        self.assertIn("id: validation-key\n", validation_compute)
        self.assertIn(
            "BASE_SHA: ${{ github.event.merge_group.base_sha || github.event.pull_request.base.sha || github.event.before }}",
            validation_compute,
        )
        self.assertIn("if: steps.validation-key.outputs.marker != ''", validation_upload)
        self.assertIn("path: ${{ runner.temp }}/validation-key.txt", validation_upload)

    def test_queue_can_reuse_both_probes_on_main(self):
        selection = self.jobs["native-selection"]
        for probe in ("prior-validation", "prior-host"):
            step = selection.split(f"id: {probe}\n")[1].split("\n      - ")[0]
            self.assertNotIn("base_ref", step)
            self.assertIn("steps.probe-python.outcome == 'success'", step)
            if probe == "prior-host":
                self.assertIn("github.event_name == 'merge_group'", step)
                self.assertIn("steps.prior-validation.outputs.verified != 'true'", step)

    def test_optional_marker_steps_cannot_time_out_a_verified_check(self):
        for job in ("native-linux-host", *TEST_JOBS):
            self.assertIn("\n    timeout-minutes: 25\n", self.jobs[job])
        native = self.jobs["native"]
        self.assertIn("\n    timeout-minutes: 15\n", native)
        results, checkout, setup_python, compute, upload, host_compute, host_upload = native.split("\n      - ")[1:]
        self.assertIn("name: Check native suite results\n", results)
        self.assertNotIn("continue-on-error", results)
        for step, minutes in ((checkout, 2), (setup_python, 2), (compute, 1), (upload, 2), (host_compute, 1),
                              (host_upload, 2)):
            self.assertIn("\n        continue-on-error: true\n", step)
            self.assertRegex(step, rf"\n        timeout-minutes: {minutes}(\n|$)")
            self.assertNotIn("always()", step)
            self.assertNotIn("failure()", step)
        self.assertIn("id: marker-checkout\n", checkout)
        self.assertIn("id: marker-python\n", setup_python)
        self.assertRegex(setup_python, r"\n        if: .* && steps\.marker-checkout\.outcome == 'success'\n")
        self.assertRegex(compute, r"\n        if: .* && steps\.marker-python\.outcome == 'success'\n")

    def test_host_keeps_release_build_and_parity(self):
        host = "".join(step for job in ("native-linux-host", *TEST_JOBS) for step in job_steps(self.text, job))
        for command in ("scriptc coverage", 'node tooling/native-build.ts "$NATIVE_TARGET"',
                        "tooling/parity/must-native.ts", "native-safe:", "tooling/parity/installed-dispatch.ts"):
            self.assertIn(command, host)
        self.assertIn('node tooling/native-build.ts "$NATIVE_TARGET" "$scratch/orch")', host)
        self.assertNotIn("--skip-coverage", host)
        self.assertNotIn("--optimization dev", host)
