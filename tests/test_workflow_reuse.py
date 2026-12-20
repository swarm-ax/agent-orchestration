"""Execute the workflow probes against local Actions responses."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from textwrap import dedent
import unittest

ROOT = Path(__file__).resolve().parents[1] / ".github/workflows"
SHA = "a" * 40
REPO = "example/repo"


def workflow(name):
    return (ROOT / f"{name}.yml").read_text(encoding="utf-8")


class ValidateRouting(unittest.TestCase):
    def test_edits_share_cancellation_and_body_check_dependencies(self):
        text = workflow("validate")
        self.assertIn("  group: ${{ github.workflow }}-${{ github.event_name }}-"
                      "${{ github.event.pull_request.number || github.ref }}\n  cancel-in-progress: true", text)
        self.assertIn("github.event.action == 'edited' && github.event.changes.base == null", text)
        rules = text.split("\n  repo-rules-check:\n")[1].split("\n  gate-fuzz:")[0]
        before = rules.split("python3 -I tools/repo.py check-pr --base")[0]
        self.assertNotEqual(before, rules)
        self.assertIn("      - run: pip install ruff==0.15.6\n      - name: Check required sections", before)
        self.assertNotIn("if: env.METADATA_ONLY", before)


@unittest.skipUnless(shutil.which("jq") and shutil.which("timeout"), "requires Actions runner utilities")
class Reuse(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for command, script in {
            "gh": 'case "$2" in */runs/42/attempts/1/jobs*) cat jobs;; *) cat runs;; esac\nexit "$API_STATUS"',
            "git": 'echo "$GITHUB_SHA"',
        }.items():
            path = self.root / command
            path.write_text("#!/bin/bash\n" + script)
            path.chmod(0o755)
        self.pr = dict(number=7, head=dict(sha=SHA),
                       base=dict(sha="b" * 40, ref="main", repo=dict(id=1, full_name=REPO)))
        self.run_data = dict(id=42, run_attempt=1, status="completed", conclusion="success",
                             head_sha=SHA, repository=dict(full_name=REPO), head_branch="gh-readonly-queue/main/pr-7")
        self.changes = {"body": {"from": "before"}}

    def verified(self, name, jobs, status=0, **overrides):
        marker = "id: prior\n" if name == "validate" else "id: prior-validation\n"
        block = workflow(name).split(marker, 1)[1].split("        run: |\n", 1)[1]
        script = dedent(block.split("\n      - ", 1)[0].split("\n  repo-rules-check:", 1)[0])
        run = dict(self.run_data, path=f".github/workflows/{name}.yml",
                   event="pull_request" if name == "validate" else "merge_group", pull_requests=[self.pr])
        run.update(overrides)
        for path, data in [("runs", dict(workflow_runs=[run])), ("jobs", dict(jobs=jobs)),
                           ("event", dict(changes=self.changes, pull_request=self.pr))]:
            (self.root / path).write_text(json.dumps(data))
        output = self.root / "output"
        output.write_text("")
        result = subprocess.run(["bash", "-eo", "pipefail", "-c", script], cwd=self.root,
                                env=dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}", API_STATUS=str(status),
                                         GITHUB_EVENT_PATH="event", GITHUB_SHA=SHA, GITHUB_REPOSITORY=REPO,
                                         GITHUB_OUTPUT="output"), text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        return output.read_text() == "verified=true\n"

    def test_edit_requires_full_run_for_same_revision(self):
        jobs = [dict(name=name, conclusion="success") for name in
                ("validate", "Gate fuzz", "Select unit shards", "Repository rules check", "unit (1/1)")]
        self.assertTrue(self.verified("validate", jobs))
        self.assertTrue(self.verified("validate", jobs[:-1] + [dict(name="unit", conclusion="skipped")]))
        for missing in jobs[:-1]:
            self.assertFalse(self.verified("validate", [job for job in jobs if job != missing]))
        for change in (dict(number=8), dict(head=dict(sha="c" * 40)),
                       dict(base=dict(self.pr["base"], sha="d" * 40))):
            self.assertFalse(self.verified("validate", jobs, pull_requests=[dict(self.pr, **change)]))
        for override in (dict(status=1), dict(conclusion="failure"), dict(repository=dict(full_name="fork/repo")),
                         dict(event="push"), dict(head_sha="c" * 40), dict(pull_requests=[])):
            self.assertFalse(self.verified("validate", jobs, **override))
        for self.changes in ({}, {"base": {}}, {"body": {}, "unknown": {}}):
            self.assertFalse(self.verified("validate", jobs))

    def test_push_requires_executed_linux_build(self):
        for name, job, step in (("typescript", "typescript", "Run pnpm test"),
                                ("native-engine", "Native engine (ubuntu-22.04)",
                                 "Cross-build and verify the other four POSIX targets")):
            text = workflow(name)
            self.assertIn("github.event_name == 'push' && github.ref == 'refs/heads/main' && runner.os == 'Linux'", text)
            self.assertIn("PRIOR: ${{ steps.prior-validation.outputs.verified }}", text)
            jobs = [dict(name=job, head_sha=SHA, conclusion="success", steps=[dict(name=step, conclusion="success")])]
            self.assertTrue(self.verified(name, jobs))
            for override in (dict(status=1), dict(event="push"), dict(head_sha="c" * 40), dict(conclusion="failure"),
                             dict(head_branch="gh-readonly-queue/other/pr-7"), dict(path="other.yml")):
                self.assertFalse(self.verified(name, jobs, **override))
            jobs[0]["steps"][0]["conclusion"] = "skipped"
            self.assertFalse(self.verified(name, jobs))
