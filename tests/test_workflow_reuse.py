"""Execute the workflow probes against local Actions responses."""

import json
import os
from pathlib import Path
import re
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
    def test_only_unit_uses_shallow_checkout(self):
        text = workflow("validate")
        for job, depth in (("unit", 1), ("unit_selection", 0), ("repo-rules-check", 0), ("gate-fuzz", 0)):
            with self.subTest(job=job):
                body = re.split(r"\n  [\w-]+:\n", text.split(f"\n  {job}:\n", 1)[1], maxsplit=1)[0]
                self.assertRegex(body, rf"fetch-depth: {depth}\b")
                if job == "repo-rules-check":
                    self.assertIn("tools/validation_key.py probe validate", body)
                    self.assertIn("tools/validation_key.py compute validate", body)

    def test_unit_caches_only_verified_ruff_wheels_for_shards_that_need_them(self):
        unit = workflow("validate").split("\n  unit:\n", 1)[1].split("\n  python_floor:", 1)[0]
        cache, download, install = (unit.split(f"      - name: {name}\n", 1)[1].split("\n      - ", 1)[0]
                                    for name in ("Cache Ruff wheel", "Download Ruff wheel", "Install Ruff"))
        for step in (cache, download, install):
            self.assertIn("!contains(fromJSON(needs.unit_selection.outputs.ruff_free || '[]'), matrix.shard)", step)
        self.assertRegex(cache, r"actions/cache@[a-f0-9]{40}")
        self.assertIn("path: ${{ runner.temp }}/ruff-wheel", cache)
        self.assertIn("${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('tools/ruff-ci.txt') }}", cache)
        self.assertNotIn("restore-keys:", cache)
        self.assertIn("steps.ruff-cache.outputs.cache-hit != 'true'", download)
        self.assertIn("--only-binary=:all:", download)
        self.assertIn("--no-index", install)
        for step in (download, install):
            self.assertIn("--require-hashes -r tools/ruff-ci.txt", step)
        self.assertRegex((ROOT.parents[1] / "tools/ruff-ci.txt").read_text(), r"ruff==0\.15\.6 --hash=sha256:[a-f0-9]{64}")

    def test_edits_share_cancellation_and_body_check_dependencies(self):
        text = workflow("validate")
        concurrency = text.split("\nconcurrency:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(
            concurrency,
            "  group: ${{ github.workflow }}-${{ github.event_name }}-"
            "${{ github.event.pull_request.number || github.ref }}-"
            "${{ github.event.action == 'edited' && github.event.changes.base == null && 'metadata' || 'code' }}\n"
            "  cancel-in-progress: true",
        )
        metadata = text.split("\n  edited-metadata:\n", 1)[1].split("\n  repo-rules-check:", 1)[0]
        self.assertIn("github.event.action == 'edited' && github.event.changes.base == null", metadata)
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

    def verified(self, jobs, status=0, **overrides):
        block = workflow("validate").split("id: prior\n", 1)[1].split("        run: |\n", 1)[1]
        script = dedent(block.split("\n      - ", 1)[0].split("\n  repo-rules-check:", 1)[0])
        run = dict(self.run_data, path=".github/workflows/validate.yml", event="pull_request", pull_requests=[self.pr])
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
        self.assertTrue(self.verified(jobs))
        self.assertTrue(self.verified(jobs[:-1] + [dict(name="unit", conclusion="skipped")]))
        for missing in jobs[:-1]:
            self.assertFalse(self.verified([job for job in jobs if job != missing]))
        for change in (dict(number=8), dict(head=dict(sha="c" * 40)),
                       dict(base=dict(self.pr["base"], sha="d" * 40))):
            self.assertFalse(self.verified(jobs, pull_requests=[dict(self.pr, **change)]))
        for override in (dict(status=1), dict(conclusion="failure"), dict(repository=dict(full_name="fork/repo")),
                         dict(event="push"), dict(head_sha="c" * 40), dict(pull_requests=[])):
            self.assertFalse(self.verified(jobs, **override))
        for self.changes in ({}, {"base": {}}, {"body": {}, "unknown": {}}):
            self.assertFalse(self.verified(jobs))


def cancel_job():
    return workflow("validate").split("\n  cancel-older-heads:\n", 1)[1].split("\n  unit_selection:\n", 1)[0]


class CancelOlderHeadsRouting(unittest.TestCase):
    def test_only_code_runs_of_same_repo_heads_hold_the_write_token_without_pr_code(self):
        text, job = workflow("validate"), cancel_job()
        self.assertIn(
            "    if: github.event_name == 'pull_request' && !(github.event.action == 'edited' && "
            "github.event.changes.base == null) && github.event.pull_request.head.repo.full_name == github.repository\n",
            job)
        self.assertIn("    continue-on-error: true\n    permissions:\n      actions: write\n      pull-requests: read\n"
                      "    steps:\n", job)
        self.assertEqual(text.count("actions: write"), 1)
        for code in ("uses:", "checkout", "tools/", "python", "${{"):
            self.assertNotIn(code, job.split("        run: |\n", 1)[1])
        self.assertNotIn("uses:", job)
        needs = re.findall(r"(?m)^    needs: (.+)$", text)
        self.assertTrue(needs)
        self.assertFalse([line for line in needs if "cancel-older-heads" in line])


@unittest.skipUnless(shutil.which("jq") and shutil.which("timeout"), "requires Actions runner utilities")
class CancelOlderHeads(unittest.TestCase):
    """Run the job's script with a fake gh: head X has run number OWN; head Y is newer."""

    OWN = 50
    X, Y, OLD = SHA, "e" * 40, "c" * 40

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        gh = self.root / "gh"
        gh.write_text('#!/bin/bash\nprintf "%s\\n" "$*" >> calls\n'
                      'case "$2" in */pulls/*) printf "%s" "$PULL"; exit "$PULL_STATUS";; esac\n'
                      'if [ "$3" = GET ]; then cat runs; exit "$LIST_STATUS"; fi\nexit "$CANCEL_STATUS"\n')
        gh.chmod(0o755)
        self.pr = dict(number=7, head=dict(sha=self.X, ref="feature/x", repo=dict(id=11)))

    def run_script(self, runs, *, current=None, pull_status=0, list_status=0, cancel_status=0, run_number=None):
        script = dedent(cancel_job().split("        run: |\n", 1)[1])
        (self.root / "runs").write_text(runs if isinstance(runs, str) else json.dumps(dict(workflow_runs=runs)))
        (self.root / "event").write_text(json.dumps(dict(action="synchronize", pull_request=self.pr)))
        (self.root / "calls").write_text("")
        result = subprocess.run(["bash", "-e", "-c", script], cwd=self.root, text=True, capture_output=True,
                                env=dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}", GITHUB_EVENT_PATH="event",
                                         GITHUB_REPOSITORY=REPO, HEAD_REF="feature/x",
                                         GITHUB_RUN_NUMBER=str(self.OWN) if run_number is None else run_number,
                                         PULL=f"7 {self.X}" if current is None else current,
                                         PULL_STATUS=str(pull_status), LIST_STATUS=str(list_status),
                                         CANCEL_STATUS=str(cancel_status)))
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = (self.root / "calls").read_text().splitlines()
        return calls, [call.split()[-1] for call in calls if "-X POST" in call], result.stdout

    def cancelled(self, runs, **options):
        return self.run_script(runs, **options)[1]

    def run_data(self, run_id, **overrides):
        data = dict(id=run_id, run_number=self.OWN - 1, status="in_progress", head_sha=self.OLD,
                    head_repository=dict(id=11), pull_requests=[dict(number=7)])
        return dict(data, **overrides)

    def cancel_url(self, *ids):
        return [f"repos/{REPO}/actions/runs/{run_id}/cancel" for run_id in ids]

    def test_cancels_only_unfinished_earlier_runs_of_older_heads_of_the_same_pull_request(self):
        runs = [self.run_data(1), self.run_data(2, status="queued", run_number=3),
                self.run_data(3, head_sha=self.X), self.run_data(4, run_number=self.OWN + 1),
                self.run_data(5, run_number=self.OWN, head_sha=self.X), self.run_data(6, status="completed"),
                self.run_data(7, pull_requests=[dict(number=8)]), self.run_data(8, head_repository=dict(id=12)),
                self.run_data(9, pull_requests=[]), self.run_data(10, run_number=self.OWN)]
        calls, cancelled, stdout = self.run_script(runs)
        self.assertEqual(calls[:2], [
            f"api repos/{REPO}/pulls/7 --jq \"\\(.number) \\(.head.sha)\"",
            f"api -X GET repos/{REPO}/actions/workflows/validate.yml/runs "
            "-f event=pull_request -f branch=feature/x -f per_page=100"])
        self.assertEqual(cancelled, self.cancel_url(1, 2))
        self.assertEqual(stdout, "Cancelled run 1\nCancelled run 2\n")

    def test_a_late_canceller_of_head_x_never_cancels_runs_of_newer_head_y(self):
        newer = [self.run_data(61, run_number=self.OWN + 1, head_sha=self.Y),
                 self.run_data(62, run_number=self.OWN + 2, head_sha=self.Y, status="queued")]
        # Y was pushed before X's canceller started: X is no longer the PR's head, so it does nothing at all.
        calls, cancelled, _ = self.run_script(newer + [self.run_data(1)], current=f"7 {self.Y}")
        self.assertEqual((len(calls), cancelled), (1, []))
        # Y was pushed after the head check: Y's runs were created after X's run, so their numbers are higher.
        self.assertEqual(self.cancelled(newer + [self.run_data(1)]), self.cancel_url(1))
        # Y's own canceller does cancel X's run.
        self.pr["head"]["sha"] = self.Y
        mine = self.run_data(50, run_number=self.OWN, head_sha=self.X)
        self.assertEqual(self.cancelled([mine], current=f"7 {self.Y}", run_number=str(self.OWN + 1)),
                         self.cancel_url(50))

    def test_does_nothing_when_it_cannot_tell_which_head_is_older(self):
        older = [self.run_data(1)]
        for options in (dict(run_number=""), dict(run_number="5O"), dict(run_number="50 51"),
                        dict(current=""), dict(current=f"7 {self.Y}"), dict(current=f"8 {self.X}"),
                        dict(pull_status=1, current='{"message": "Not Found"}')):
            with self.subTest(**options):
                calls, cancelled, _ = self.run_script(older, **options)
                self.assertEqual(cancelled, [])
                self.assertFalse([call for call in calls if "/actions/" in call])
        for event_head in ("", "a" * 39, None):
            with self.subTest(event_head=event_head):
                self.pr["head"]["sha"] = event_head
                calls, cancelled, _ = self.run_script(older, current=f"7 {event_head}")
                self.assertEqual((calls, cancelled), ([], []))
        self.pr["head"]["sha"] = self.X
        for field, values in (("run_number", (None, "49", 49.5, [49])), ("head_sha", (None, "", "C" * 40, 1)),
                              ("status", (None, "", "completed", "cancelled")), ("pull_requests", (None,))):
            for value in values:
                with self.subTest(field=field, value=value):
                    self.assertEqual(self.cancelled([self.run_data(1, **{field: value})]), [])
            with self.subTest(field=field, missing=True):
                run = self.run_data(1)
                del run[field]
                self.assertEqual(self.cancelled([run]), [])
        malformed = [self.run_data(1, pull_requests=None), self.run_data(2, run_number=None),
                     self.run_data(3, head_sha=None), self.run_data(4, status=None), self.run_data(5)]
        self.assertEqual(self.cancelled(malformed), self.cancel_url(5))

    def test_api_errors_and_read_only_tokens_never_fail_the_job(self):
        calls, cancelled, stdout = self.run_script('{"message": "Resource not accessible by integration"}',
                                                   list_status=1)
        self.assertEqual((len(calls), cancelled, stdout), (2, [], ""))
        calls, cancelled, stdout = self.run_script([self.run_data(1)], cancel_status=1)
        self.assertEqual(cancelled, self.cancel_url(1))
        self.assertEqual(stdout, "::notice::Could not cancel run 1\n")
