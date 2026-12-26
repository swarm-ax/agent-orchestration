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
            "${{ github.event.pull_request.number || github.ref }}\n"
            "  cancel-in-progress: true",
        )
        selection = text.split("\n  unit_selection:\n", 1)[1].split("\n  unit:\n", 1)[0]
        self.assertIn("id: workflow-hash\n", selection)
        self.assertIn("sha256sum .github/workflows/validate.yml", selection)
        self.assertIn("name: Workflow hash ${{ steps.workflow-hash.outputs.sha256 }} "
                      "base ${{ steps.diff-base.outputs.sha }} "
                      "tree ${{ steps.workflow-hash.outputs.tree }}\n", selection)
        metadata = text.split("\n  edited-metadata:\n", 1)[1].split("\n  repo-rules-check:", 1)[0]
        self.assertIn("((github.event.action == 'edited' && github.event.changes.base == null) || "
                      "github.event.action == 'ready_for_review')", metadata)
        self.assertIn("timeout-minutes: 2\n", metadata)
        self.assertIn("actions: read\n      contents: read\n", metadata)
        self.assertNotIn("pull-requests:", metadata)
        self.assertNotIn("write", metadata)
        self.assertIn("fetch-depth: 2", metadata)
        self.assertIn("persist-credentials: false", metadata)
        self.assertIn("/.github/workflows/validate.yml\n", metadata)
        self.assertIn("/engine/tooling/ci-edit-reuse.ts\n", metadata)
        self.assertIn("run: node engine/tooling/ci-edit-reuse.ts\n", metadata)
        self.assertIn("rules_verified: ${{ steps.prior.outputs.rules_verified }}", metadata)
        rules = text.split("\n  repo-rules-check:\n")[1].split("\n  gate-fuzz:")[0]
        self.assertIn("needs.edited-metadata.outputs.verified == 'true' && "
                      "needs.edited-metadata.outputs.rules_verified == 'true'", rules)
        before = rules.split("python3 -I tools/repo.py check-pr --base")[0]
        self.assertNotEqual(before, rules)
        self.assertIn(
            "      - run: pip install ruff==0.15.6\n"
            "      - name: Find the diff base\n"
            "        id: diff-base\n"
            "        if: github.event_name == 'pull_request'\n"
            "        env:\n"
            "          EVENT_BASE: ${{ github.event.pull_request.base.sha }}\n"
            "        run: python3 -I tools/ci_diff_base.py\n"
            "      - name: Check required sections",
            before,
        )
        self.assertNotIn("if: env.METADATA_ONLY", before)
        aggregate = text.split("\n  validate:\n", 1)[1]
        self.assertIn("AO_METADATA: ${{ ((github.event.action == 'edited' && "
                      "github.event.changes.base == null) || github.event.action == 'ready_for_review') && "
                      "needs.edited-metadata.result == 'success' && "
                      "needs.edited-metadata.outputs.verified == 'true' }}", aggregate)


@unittest.skipUnless(shutil.which("sha256sum") and shutil.which("awk"), "requires Actions runner utilities")
class Reuse(unittest.TestCase):
    def test_unit_selection_workflow_hash_step_matches_file_sha256(self):
        import hashlib

        selection = workflow("validate").split("\n  unit_selection:\n", 1)[1].split("\n  unit:\n", 1)[0]
        step = selection.split("id: workflow-hash\n", 1)[1].split("\n      - name:", 1)[0]
        command = re.search(r"(?m)^        run: (.+)$", step)[1]
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "output"
            output.write_text("", encoding="utf-8")
            result = subprocess.run(
                ["bash", "-eo", "pipefail", "-c", command],
                cwd=ROOT.parents[1],
                env=dict(os.environ, GITHUB_OUTPUT=str(output)),
                text=True,
                capture_output=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            expected = hashlib.sha256((ROOT / "validate.yml").read_bytes()).hexdigest()
            tree = subprocess.check_output(
                ["git", "rev-parse", "HEAD^{tree}"], cwd=ROOT.parents[1], text=True,
            ).strip()
            self.assertEqual(output.read_text(encoding="utf-8"), f"sha256={expected}\ntree={tree}\n")


WORKFLOWS = ("validate", "typescript", "native-engine", "concurrency", "native-engine-macos", "actionlint", "maintenance")
DRAFT_GUARD = "github.event_name != 'pull_request' || !github.event.pull_request.draft"


class PullRequestLifecycle(unittest.TestCase):
    def test_drafts_start_no_jobs_and_ready_runs_required_checks(self):
        required = {}
        for name in WORKFLOWS:
            with self.subTest(workflow=name):
                triggers, jobs = workflow(name).split("\njobs:\n", 1)
                types = re.search(r"(?m)^    types: \[([^\]]+)\]", triggers)[1].split(", ")
                self.assertEqual(set(types), {"opened", "reopened", "synchronize", "ready_for_review"}
                                 | ({"edited"} if name == "validate" else set()))
                jobs = dict(re.findall(r"(?ms)^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", jobs))
                for job, body in jobs.items():
                    guard = re.search(r"(?m)^    if: (.+)$", body)[1]
                    self.assertTrue(
                        DRAFT_GUARD in guard
                        or "github.event_name != 'pull_request'" == guard
                        or "github.event_name == 'schedule'" in guard
                        or ("github.event_name == 'pull_request'" in guard
                            and guard.endswith("&& !github.event.pull_request.draft }}")),
                        (name, job, guard),
                    )
                if name in ("validate", "typescript", "native-engine"):
                    self.assertRegex(triggers, r"(?m)^  merge_group:$")
                    self.assertNotIn("\n    paths:", triggers)
                    job = name if name != "native-engine" else "native"
                    aggregate = jobs[job]
                    self.assertIn("if: ${{ !cancelled() && (" + DRAFT_GUARD + ") }}", aggregate)
                    check = re.search(r"(?m)^    name: (.+)$", aggregate)
                    required[name] = check[1] if check else job

        ruleset = ROOT.parent / "rulesets/main-merge-queue.json"
        config = json.loads(ruleset.read_text())
        self.assertEqual(config["enforcement"], "active")
        self.assertIn("refs/heads/main", config["conditions"]["ref_name"]["include"])
        rules = {rule["type"]: rule["parameters"] for rule in config["rules"]}
        self.assertEqual(rules["merge_queue"]["grouping_strategy"], "ALLGREEN")
        self.assertCountEqual(required.values(), [
            check["context"] for check in rules["required_status_checks"]["required_status_checks"]
        ])

    def test_no_write_token_in_validate_and_close_runs_without_candidate_code(self):
        validate = workflow("validate")
        self.assertNotIn("cancel-older-heads", validate)
        self.assertNotIn("cancel-obsolete-merge-groups", validate)
        self.assertNotIn("actions: write", validate)

        close = workflow("cancel-closed-pr-runs")
        self.assertEqual(close.split("\non:\n", 1)[1].split("\n\n", 1)[0],
                         "  pull_request:\n    types: [closed]")
        self.assertIn("permissions:\n  actions: write\n  contents: read\n", close)
        self.assertIn("if: github.event.pull_request.head.repo.full_name == github.repository\n", close)
        for code in ("uses:", "checkout", "tools/"):
            self.assertNotIn(code, close)
        self.assertNotIn("${{", close.split("        run: |\n", 1)[1])


@unittest.skipUnless(shutil.which("jq") and shutil.which("timeout"), "requires Actions runner utilities")
class CancelClosedRuns(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        gh = self.root / "gh"
        gh.write_text(
            '#!/bin/bash\nprintf "%s\\n" "$*" >> calls\n'
            'case "$5" in */workflows/*)\n'
            '  if [[ "$5" = */workflows/validate.yml/runs ]]; then cat runs; exit "$LIST_STATUS"; fi\n'
            '  printf \'{"workflow_runs":[]}\\n\'; exit 0;;\n'
            'esac\n'
            'if [ "$3" = POST ]; then exit "$CANCEL_STATUS"; fi\n'
            'printf "%s\\n" "$LIVE_STATUS"\n'
        )
        gh.chmod(0o755)

    def run_script(self, *pages, list_status=0, cancel_status=0, live_status="in_progress"):
        script = dedent(workflow("cancel-closed-pr-runs").split("        run: |\n", 1)[1])
        (self.root / "runs").write_text("".join(json.dumps(dict(workflow_runs=page)) + "\n" for page in pages))
        (self.root / "calls").write_text("")
        result = subprocess.run(
            ["bash", "-e", "-c", script], cwd=self.root, text=True, capture_output=True,
            env=dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}", GITHUB_REPOSITORY=REPO,
                     HEAD_SHA=SHA, HEAD_REF="feature/x", PR_NUMBER="7", CLOSED_AT="2026-01-01T00:00:02Z",
                     LIST_STATUS=str(list_status),
                     CANCEL_STATUS=str(cancel_status), LIVE_STATUS=live_status),
        )
        calls = (self.root / "calls").read_text().splitlines()
        cancelled = [call.split()[-1] for call in calls if " -X POST " in call]
        return result, calls, cancelled

    def run_data(self, run_id, **overrides):
        return dict(dict(id=run_id, status="in_progress", head_sha=SHA, head_branch="feature/x", event="pull_request",
                         head_repository=dict(full_name=REPO), pull_requests=[dict(number=7)],
                         created_at="2026-01-01T00:00:01Z"), **overrides)

    def cancel_urls(self, *ids):
        return [f"repos/{REPO}/actions/runs/{run_id}/cancel" for run_id in ids]

    def test_cancels_all_active_runs_on_every_page_for_only_the_closed_pr_head(self):
        result, calls, cancelled = self.run_script(
            [self.run_data(1), self.run_data(2, status="queued"), self.run_data(3, status="completed"),
             self.run_data(4, head_sha="b" * 40), self.run_data(5, event="merge_group")],
            [self.run_data(6, status="waiting"), self.run_data(7, pull_requests=[dict(number=8)]),
             self.run_data(8, head_repository=dict(full_name="fork/repo")), self.run_data(9, pull_requests=[]),
             self.run_data(10, head_sha=None), self.run_data("bad-id"), self.run_data(11, status=None),
             self.run_data(12, head_branch="feature/other", pull_requests=[]),
             self.run_data(13, status="pending"), self.run_data(14, status="requested")],
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([call for call in calls if " -X GET " in call], [
            f"api --paginate -X GET repos/{REPO}/actions/workflows/{name}.yml/runs "
            f"-f event=pull_request -f head_sha={SHA} -f branch=feature/x -f per_page=100" for name in WORKFLOWS
        ])
        self.assertEqual(cancelled, self.cancel_urls(1, 2, 6, 9, 13, 14))

    def test_delayed_cancellation_leaves_new_runs_on_a_reopened_head_alone(self):
        result, _, cancelled = self.run_script([
            self.run_data(1, created_at="2026-01-01T00:00:02Z"),
            self.run_data(2, created_at="2026-01-01T00:00:03Z"),
            self.run_data(3, created_at=None),
        ])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(cancelled, self.cancel_urls(1))

    def test_surfaces_api_errors_but_tolerates_runs_finishing_before_cancellation(self):
        result, calls, cancelled = self.run_script([self.run_data(1)], list_status=1)
        self.assertEqual((result.returncode, len(calls), cancelled), (1, len(WORKFLOWS), []))
        for status, code in (("completed", 0), ("in_progress", 1)):
            with self.subTest(status=status):
                result, _, cancelled = self.run_script([self.run_data(1)], cancel_status=1, live_status=status)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(cancelled, self.cancel_urls(1))
