"""The queue verifies the host and reuses PR markers without producing assets."""

import unittest

from tests.test_native_cross_job import WORKFLOW, workflow_jobs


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
        self.assertEqual(self.text.count("actions/upload-artifact@"), 2)
        for job, key in (("native-linux-host", "host-key"), ("native", "validation-key")):
            compute, upload = self.jobs[job].split(f"id: {key}\n")[1].split("\n      - ")
            self.assertIn("github.event_name == 'pull_request'", compute)
            self.assertNotIn("merge_group", compute)
            self.assertIn(f"if: steps.{key}.outputs.marker != ''", upload)
            self.assertIn("path: ${{ runner.temp }}/validation-key.txt", upload)

    def test_queue_can_reuse_both_probes_on_main(self):
        selection = self.jobs["native-selection"]
        for probe in ("prior-validation", "prior-host"):
            step = selection.split(f"id: {probe}\n")[1].split("\n      - ")[0]
            self.assertNotIn("base_ref", step)
            self.assertIn("steps.probe-python.outcome == 'success'", step)
            if probe == "prior-host":
                self.assertIn("github.event_name == 'merge_group'", step)
                self.assertIn("steps.prior-validation.outputs.verified != 'true'", step)

    def test_host_keeps_release_build_and_parity(self):
        host = self.jobs["native-linux-host"]
        for command in ("scriptc coverage", 'node tooling/native-build.ts "$NATIVE_TARGET"',
                        "tooling/parity/must-native.ts", "native-safe:", "tooling/parity/installed-dispatch.ts"):
            self.assertIn(command, host)
        self.assertIn('node tooling/native-build.ts "$NATIVE_TARGET" "$scratch/orch")', host)
        self.assertNotIn("--skip-coverage", host)
        self.assertNotIn("--optimization dev", host)
