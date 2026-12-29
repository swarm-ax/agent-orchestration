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
    def test_repo_rules_keep_full_checkout_and_validation_key(self):
        _, jobs, _ = job_guards("validate")
        self.assertEqual(set(jobs), {"validate", "behaviour", "require-behaviour"})
        body = jobs["validate"]
        self.assertRegex(body, r"fetch-depth: 0\b")
        self.assertIn("tools/validation_key.py probe validate", body)
        self.assertIn("tools/validation_key.py compute validate", body)

    def test_behaviour_runs_in_parallel_and_requires_a_successful_result(self):
        _, jobs, guards = job_guards("validate")
        replay = jobs["behaviour"]
        self.assertNotIn("    needs:", replay)
        self.assertNotIn("    needs:", jobs["validate"])
        for reuse in ("edited-metadata", "gate-reuse", "validation-key", "continue-on-error"):
            self.assertNotIn(reuse, replay)
        gate = jobs["require-behaviour"]
        for event in ("pull_request", "merge_group", "workflow_dispatch", "schedule"):
            env = {"github.event_name": event, "github.event.pull_request.draft": False, "cancelled()": False}
            self.assertTrue(eval_actions_if(guards["behaviour"], env))
            self.assertTrue(eval_actions_if(guards["require-behaviour"], env))
        self.assertIn("    needs: behaviour", gate)
        self.assertIn("BEHAVIOUR_RESULT: ${{ needs.behaviour.result }}", gate)
        command = dedent(gate.split("        run: |\n", 1)[1])
        for result in ("success", "failure", "skipped", "cancelled", ""):
            with self.subTest(result=result), tempfile.TemporaryDirectory() as scratch:
                output = Path(scratch) / "output"
                output.touch()
                run = subprocess.run(["bash", "-e", "-c", command],
                                     env={**os.environ, "BEHAVIOUR_RESULT": result, "GITHUB_OUTPUT": str(output)},
                                     text=True, capture_output=True, timeout=10)
                self.assertEqual(run.returncode == 0, result == "success", run.stdout + run.stderr)
                self.assertEqual(output.read_text(), "verified=true\n" if result == "success" else "")

    def test_behaviour_workflow_replays_only_for_a_valid_selection(self):
        _, jobs, _ = job_guards("validate")
        replay = jobs["behaviour"]
        self.assertIn('python3 -I tools/repo.py behaviour --select-base "$DIFF_BASE"', replay)
        self.assertIn("DIFF_BASE: ${{ steps.diff-base.outputs.sha }}", replay)
        execution = replay.split("      - name: Replay behaviour\n", 1)[1]
        self.assertIn("SELECTION: ${{ steps.behaviour-selection.outputs.selection }}", execution)
        command = dedent(execution.split("        run: |\n", 1)[1])
        for selection, replay_rc, succeeds, calls in (
            ("run", 0, True, 1), ("run", 7, False, 1),
            ("skip", 0, True, 0), ("", 0, False, 0), ("unknown", 0, False, 0),
        ):
            with self.subTest(selection=selection, replay_rc=replay_rc):
                fake = 'python3() { echo invoked; return "$REPLAY_RC"; }\n'
                run = subprocess.run(["bash", "-e", "-c", fake + command],
                                     env={**os.environ, "SELECTION": selection, "REPLAY_RC": str(replay_rc)},
                                     text=True, capture_output=True, timeout=10)
                self.assertEqual(run.returncode == 0, succeeds, run.stdout + run.stderr)
                self.assertEqual(run.stdout.splitlines().count("invoked"), calls)

    def test_validate_caches_only_verified_ruff_wheels(self):
        body = workflow("validate").split("\n  validate:\n", 1)[1]
        cache, download, install = (body.split(f"      - name: {name}\n", 1)[1].split("\n      - ", 1)[0]
                                    for name in ("Cache Ruff wheel", "Download Ruff wheel", "Install Ruff"))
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
            "${{ inputs.head_sha || github.event.pull_request.number || github.ref }}\n"
            "  cancel-in-progress: true",
        )
        body = text.split("\n  validate:\n", 1)[1]
        perms = body.split("permissions:\n", 1)[1].split("    steps:\n", 1)[0]
        self.assertEqual(perms, "      actions: read\n      contents: read\n")
        self.assertNotIn("pull-requests:", perms)
        self.assertNotIn("write", perms)
        self.assertIn("persist-credentials: false", body)
        self.assertIn("id: edited-metadata\n", body)
        self.assertIn("((github.event.action == 'edited' && github.event.changes.base == null) || "
                      "github.event.action == 'ready_for_review')", body)
        self.assertIn("run: node engine/tooling/ci-edit-reuse.ts\n", body)
        self.assertIn("id: workflow-hash\n", body)
        self.assertIn("sha256sum .github/workflows/validate.yml", body)
        self.assertIn("name: Workflow hash ${{ steps.workflow-hash.outputs.sha256 }} "
                      "base ${{ steps.diff-base.outputs.sha }} "
                      "tree ${{ steps.workflow-hash.outputs.tree }}\n", body)
        self.assertIn("steps.edited-metadata.outputs.verified == 'true' && "
                      "steps.edited-metadata.outputs.rules_verified == 'true'", body)
        before = body.split("python3 -I tools/repo.py check-pr --base")[0]
        self.assertNotEqual(before, body)
        self.assertIn("      - name: Check required sections in skill PR bodies\n"
                      "        if: github.event_name == 'pull_request'\n", body)
        check_pr = body.split("      - name: Check required sections in skill PR bodies\n", 1)[1].split("\n      - name:", 1)[0]
        self.assertNotIn("edited-metadata", check_pr)


@unittest.skipUnless(shutil.which("sha256sum") and shutil.which("awk"), "requires Actions runner utilities")
class Reuse(unittest.TestCase):
    def test_unit_selection_workflow_hash_step_matches_file_sha256(self):
        import hashlib

        body = workflow("validate").split("\n  validate:\n", 1)[1]
        step = body.split("id: workflow-hash\n", 1)[1].split("\n      - name:", 1)[0]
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
_EXPR_TOKENS = re.compile(r"\s*(?:(&&|\|\||==|!=|[()!])|'([^']*)'|([A-Za-z_][\w.-]*(?:\(\))?))")


def eval_actions_if(expr, env):
    """Evaluate a GitHub Actions job `if:` expression strictly, failing on unknown syntax or symbols."""
    raw = expr.strip()
    if raw.startswith("${{"):
        if not raw.endswith("}}"):
            raise AssertionError(f"unterminated expression: {expr!r}")
        raw = raw[3:-2].strip()
    tokens, pos = [], 0
    while pos < len(raw):
        match = _EXPR_TOKENS.match(raw, pos)
        if not match or match.end() == pos:
            raise AssertionError(f"unsupported token at {pos} in {expr!r}: {raw[pos:]!r}")
        op, string, ident = match.groups()
        tokens.append(("op", op) if op is not None else ("str", string) if string is not None else ("id", ident))
        pos = match.end()

    index = 0

    def peek():
        return tokens[index] if index < len(tokens) else (None, None)

    def consume(expected=None):
        nonlocal index
        tok = peek()
        if expected is not None and tok != expected:
            raise AssertionError(f"expected {expected} at {index} in {expr!r}, got {tok}")
        index += 1
        return tok

    def parse_or():
        val = parse_and()
        while peek() == ("op", "||"):
            consume()
            right = parse_and()
            val = bool(val) or bool(right)
        return val

    def parse_and():
        val = parse_eq()
        while peek() == ("op", "&&"):
            consume()
            right = parse_eq()
            val = bool(val) and bool(right)
        return val

    def parse_eq():
        val = parse_unary()
        while peek() in {("op", "=="), ("op", "!=")}:
            _, op = consume()
            right = parse_unary()
            val = (val == right) if op == "==" else (val != right)
        return val

    def parse_unary():
        if peek() == ("op", "!"):
            consume()
            return not bool(parse_unary())
        if peek() == ("op", "("):
            consume()
            val = parse_or()
            consume(("op", ")"))
            return val
        kind, text = consume()
        if kind == "str":
            return text
        if kind == "id":
            if text in {"null", "true", "false"}:
                return {"null": None, "true": True, "false": False}[text]
            if text not in env:
                raise AssertionError(f"unmapped symbol {text!r} in {expr!r}")
            return env[text]
        raise AssertionError(f"unexpected token {(kind, text)} in {expr!r}")

    result = bool(parse_or())
    if index != len(tokens):
        raise AssertionError(f"trailing tokens {tokens[index:]} in {expr!r}")
    return result


def job_guards(name):
    triggers, jobs_text = workflow(name).split("\njobs:\n", 1)
    jobs = dict(re.findall(r"(?ms)^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", jobs_text))
    guards = {job: re.search(r"(?m)^    if: (.+)$", body)[1] for job, body in jobs.items()}
    return triggers, jobs, guards


class PullRequestLifecycle(unittest.TestCase):
    def _base_env(self, event, *, draft=False, action="synchronize", base_changed=False,
                  run_suite="true", run_references="false", process_shards='["1/4","2/4","3/4","4/4"]',
                  unit_result="success"):
        return {
            "cancelled()": False,
            "github.event_name": event,
            "github.event.action": action,
            "github.event.changes.base": {"sha": SHA} if base_changed else None,
            "github.event.pull_request.draft": draft,
            "inputs.queue_part": "",
            "needs.edited-metadata.result": "skipped",
            "needs.edited-metadata.outputs.verified": "",
            "needs.unit_selection.result": "success",
            "needs.unit_selection.outputs.shards": '["1/1"]',
            "needs.ts-selection.outputs.run_suite": run_suite,
            "needs.ts-selection.outputs.run_references": run_references,
            "needs.ts-unit-and-gates.result": unit_result,
            "needs.ts-unit-and-gates.outputs.process_shards": process_shards,
            "needs.native-selection.outputs.run_host": "true",
            "needs.concurrency.result": "failure",
        }

    def test_drafts_start_no_jobs_and_ready_runs_required_checks(self):
        expected_ready_pr = {
            "validate": {"validate", "behaviour", "require-behaviour"},
            "typescript": {"ts-selection", "ts-unit-and-gates", "ts-bridge", "ts-process", "typescript"},
            "native-engine": {"native-selection", "native-linux-host", "native-linux-tests",
                              "native-linux-must-answer", "native"},
            "concurrency": {"concurrency"},
            "native-engine-macos": {"native"},
            "actionlint": {"actionlint"},
            "maintenance": {"zizmor"},
        }
        required = {}
        for name in WORKFLOWS:
            with self.subTest(workflow=name):
                triggers, jobs, guards = job_guards(name)
                types = re.search(r"(?m)^    types: \[([^\]]+)\]", triggers)[1].split(", ")
                self.assertEqual(set(types), {"opened", "reopened", "synchronize", "ready_for_review"}
                                 | ({"edited"} if name == "validate" else set()))
                for action in ("opened", "reopened", "synchronize", "edited", "ready_for_review"):
                    for base_changed in (False, True):
                        draft_env = self._base_env("pull_request", draft=True, action=action,
                                                   base_changed=base_changed, run_references="true")
                        for job, guard in guards.items():
                            self.assertFalse(
                                eval_actions_if(guard, draft_env),
                                (name, job, action, base_changed, guard),
                            )
                ready_env = self._base_env("pull_request", draft=False, action="ready_for_review")
                ready_started = {job for job, guard in guards.items() if eval_actions_if(guard, ready_env)}
                expected = set(expected_ready_pr[name])
                self.assertEqual(ready_started, expected, (name, ready_started, expected))
                if name in ("validate", "typescript", "native-engine"):
                    self.assertRegex(triggers, r"(?m)^  merge_group:$")
                    pr_trigger = re.search(r"(?ms)^  pull_request:\n((?:    .+\n?)*)", triggers)[1]
                    self.assertNotIn("\n    paths:", "\n" + pr_trigger)
                    job = name if name != "native-engine" else "native"
                    aggregate = jobs[job]
                    expected_if = (
                        "if: ${{ !cancelled() && inputs.queue_part == '' && (" + DRAFT_GUARD + ") }}"
                        if name == "typescript"
                        else "if: ${{ !cancelled() && (" + DRAFT_GUARD + ") }}"
                    )
                    self.assertIn(expected_if, aggregate)
                    check = re.search(r"(?m)^    name: (.+)$", aggregate)
                    required[name] = check[1] if check else job

        ruleset = ROOT.parent / "rulesets/main-merge-queue.json"
        config = json.loads(ruleset.read_text())
        self.assertEqual(config["enforcement"], "active")
        self.assertEqual(config["bypass_actors"], [])
        self.assertIn("refs/heads/main", config["conditions"]["ref_name"]["include"])
        rules = {rule["type"]: rule.get("parameters") for rule in config["rules"]}
        self.assertIn("deletion", rules)
        self.assertIn("non_fast_forward", rules)
        self.assertNotIn("merge_queue", rules)
        self.assertCountEqual(required.values(), ["validate", "typescript", "Native engine (ubuntu-22.04)"])
        self.assertFalse(rules["required_status_checks"]["strict_required_status_checks_policy"])
        self.assertEqual(
            [(check["context"], check["integration_id"])
             for check in rules["required_status_checks"]["required_status_checks"]],
            [("ao-land-verified", 15368), ("ao-land-certified", 6437517)],
        )

    def test_typescript_event_routing_overlaps_queue_and_keeps_pull_request_sequential(self):
        triggers, jobs, guards = job_guards("typescript")
        push_trigger = triggers.split("\n  push:\n", 1)[1].split("\n  merge_group:\n", 1)[0]
        self.assertIn("    paths:\n", push_trigger)
        self.assertIn("      - engine/pnpm-lock.yaml\n", push_trigger)
        self.assertIn("\n  workflow_dispatch:", triggers)
        self.assertEqual(set(jobs), {
            "ts-selection", "ts-unit-and-gates", "ts-bridge",
            "ts-process", "ts-process-queue", "ts-references", "typescript", "ts-queue-verify",
        })
        self.assertCountEqual(
            re.search(r"needs: \[(.+)\]", jobs["ts-process"])[1].split(", "),
            ["ts-selection", "ts-unit-and-gates"],
        )
        self.assertIn("    needs: ts-selection\n", jobs["ts-process-queue"])
        self.assertNotIn("ts-unit-and-gates", jobs["ts-process-queue"])
        self.assertIn("ts-process-queue", re.search(r"needs: \[(.+)\]", jobs["typescript"])[1].split(", "))

        pr_env = self._base_env("pull_request", draft=False)
        self.assertEqual(
            {job for job, guard in guards.items() if eval_actions_if(guard, pr_env)},
            {"ts-selection", "ts-unit-and-gates", "ts-bridge", "ts-process", "typescript"},
        )
        pr_zero_env = self._base_env("pull_request", draft=False, process_shards="[]")
        self.assertEqual(
            {job for job, guard in guards.items() if eval_actions_if(guard, pr_zero_env)},
            {"ts-selection", "ts-unit-and-gates", "ts-bridge", "typescript"},
        )
        for event in ("merge_group", "push", "workflow_dispatch"):
            with self.subTest(event=event, unit_result="success"):
                queue_env = self._base_env(event, draft=None)
                self.assertEqual(
                    {job for job, guard in guards.items() if eval_actions_if(guard, queue_env)},
                    {"ts-selection", "ts-unit-and-gates", "ts-bridge", "ts-process-queue", "typescript"},
                )
            with self.subTest(event=event, run_suite="false"):
                skip_env = self._base_env(event, draft=None, run_suite="false", run_references="false")
                self.assertEqual(
                    {job for job, guard in guards.items() if eval_actions_if(guard, skip_env)},
                    {"ts-selection", "typescript"},
                )

    def test_typescript_queue_shards_start_in_parallel_with_unit_and_gates(self):
        _, _, guards = job_guards("typescript")
        for event in ("merge_group", "push", "workflow_dispatch"):
            for unit_result in ("failure", "cancelled", "skipped"):
                with self.subTest(event=event, unit_result=unit_result):
                    queue_env = self._base_env(event, draft=None, unit_result=unit_result)
                    self.assertEqual(
                        {job for job, guard in guards.items() if eval_actions_if(guard, queue_env)},
                        {"ts-selection", "ts-unit-and-gates", "ts-bridge", "ts-process-queue", "typescript"},
                    )
        for unit_result in ("failure", "cancelled", "skipped"):
            with self.subTest(event="pull_request", unit_result=unit_result):
                pr_env = self._base_env("pull_request", draft=False, unit_result=unit_result)
                self.assertEqual(
                    {job for job, guard in guards.items() if eval_actions_if(guard, pr_env)},
                    {"ts-selection", "ts-unit-and-gates", "ts-bridge", "typescript"},
                )

    def test_no_write_token_in_validate_and_close_runs_without_candidate_code(self):
        validate = workflow("validate")
        self.assertNotIn("cancel-older-heads", validate)
        self.assertNotIn("cancel-obsolete-merge-groups", validate)
        self.assertNotIn("actions: write", validate)

        close = workflow("cancel-closed-pr-runs")
        self.assertEqual(close.split("\non:\n", 1)[1].split("\n\n", 1)[0],
                         "  pull_request:\n    types: [closed]")
        self.assertIn("permissions:\n  actions: write\n  contents: read\n", close)
        self.assertIn(
            "if: github.event.pull_request.head.repo.full_name == github.repository"
            " && !github.event.pull_request.merged\n",
            close,
        )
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
