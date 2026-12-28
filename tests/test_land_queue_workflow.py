"""Contract tests for the shadow and live land queue: isolation of the App token, the job graph and the trigger."""

import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest

from tests._isolation import isolate_module

setUpModule = isolate_module
WORKFLOWS = Path(__file__).resolve().parents[1] / ".github/workflows"
SUITES = ("validate", "typescript", "native-engine")
CONTROL = ("plan", "finalize", "certify-and-land")
FINAL = CONTROL[1:]
ENABLED = ("(vars.LAND_QUEUE_LIVE == 'true' || vars.LAND_QUEUE_SHADOW == 'true')", "vars.LAND_QUEUE_PAUSED != 'true'")
LIVE = "${{ vars.LAND_QUEUE_LIVE == 'true' && 'live' || 'shadow' }}"
LEAST = "    permissions: { actions: read, contents: read }\n"


def read(name):
    return (WORKFLOWS / f"{name}.yml").read_text(encoding="utf-8")


def jobs(text):
    return dict(re.findall(r"^  ([\w-]+):\n((?:    .*\n|\n)*)", text.split("\njobs:\n", 1)[1], re.MULTILINE))


def condition(body):
    """The folded if: of a job as one line."""
    return " ".join(re.search(r"(?m)^    if: >-\n((?:      .*\n)+)", body)[1].split())


def scripts(text):
    """The body of every run: step, whether it is folded, literal or on one line."""
    return [match[2] for match in re.finditer(r"(?m)^( +)run:((?:.*\n)(?:\1 +.*\n)*)", text)]


class LandQueueWorkflow(unittest.TestCase):
    def setUp(self):
        self.text = read("land-queue")
        self.jobs = jobs(self.text)

    def test_triggers_run_name_and_concurrency(self):
        self.assertIn("\nrun-name: ao-land-queue ${{ inputs.batch_id || "
                      "format('{0}-{1}', github.run_id, github.run_attempt) }}\n", self.text)
        triggers = self.text.split("\non:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(re.findall(r"(?m)^  (\w+):", triggers), ["workflow_dispatch", "schedule"])
        self.assertEqual(re.findall(r"(?m)^      (\w+):", triggers), ["batch_id", "pr_numbers", "bisect_depth",
                                                                      "base_sha", "probe_tree"])
        self.assertIn('[{ cron: "*/5 * * * *" }]', triggers)
        self.assertIn("\nconcurrency: { group: ao-land-queue-main, cancel-in-progress: false }\n", self.text)
        self.assertNotIn("cancel-in-progress: true", self.text)

    def test_job_graph(self):
        self.assertEqual(set(self.jobs), {*CONTROL, *SUITES})
        for suite in SUITES:
            self.assertIn("    needs: [plan]\n    if: needs.plan.outputs.has_batch == 'true'\n", self.jobs[suite])
        for name in FINAL:
            self.assertIn("    needs: [plan, validate, typescript, native-engine]\n", self.jobs[name])
        for suite in SUITES:
            self.assertIn("${{ needs.%s.result }}" % suite, self.jobs["finalize"])
        self.assertIn("        env: &verdict\n", self.jobs["finalize"])
        self.assertIn("        env: *verdict\n", self.jobs["certify-and-land"])

    def test_the_kill_switch_and_the_mode_choose_exactly_one_final_job(self):
        self.assertEqual(condition(self.jobs["plan"]), " && ".join((*ENABLED, "github.ref == 'refs/heads/main'")))
        self.assertIn(f"      mode: {LIVE}\n", self.jobs["plan"])
        self.assertIn(f"          MODE: {LIVE}\n", self.jobs["plan"])
        planned = "always() && needs.plan.result == 'success' && needs.plan.outputs.has_batch == 'true' && "
        unpaused = " && vars.LAND_QUEUE_PAUSED != 'true'"
        self.assertEqual(condition(self.jobs["finalize"]), planned + "needs.plan.outputs.mode == 'shadow' && "
                         "vars.LAND_QUEUE_LIVE != 'true'" + unpaused)
        self.assertEqual(condition(self.jobs["certify-and-land"]), planned + "needs.plan.outputs.mode == 'live' && "
                         "vars.LAND_QUEUE_LIVE == 'true'" + unpaused)

    def test_a_bisection_probe_is_pinned_to_its_base_and_tree(self):
        self.assertIn("          EXPECTED_BASE_SHA: ${{ inputs.base_sha }}\n", self.jobs["plan"])
        self.assertIn('--expected-base-sha="$EXPECTED_BASE_SHA"', scripts(self.jobs["plan"])[0])
        self.assertIn("          PROBE_TREE: ${{ inputs.probe_tree }}\n", self.jobs["plan"])
        self.assertIn('--expected-probe-tree="$PROBE_TREE"', scripts(self.jobs["plan"])[0])

    def test_validation_jobs_get_no_environment_secret_or_token(self):
        self.assertIn("\npermissions: {}\n", self.text)
        for suite in SUITES:
            with self.subTest(suite=suite):
                body = self.jobs[suite]
                self.assertIn(LEAST, body)
                self.assertIn(f"    uses: ./.github/workflows/{suite}.yml #", body)
                keys = re.findall(r"(?m)^    ([\w-]+):", body)
                self.assertEqual(keys, ["needs", "if", "permissions", "uses", "with"])
                self.assertNotRegex(body, r"environment|secrets|token")
        self.assertEqual(self.jobs["validate"].split("    with: ", 1)[1].strip(), textwrap.dedent("""\
            &batch
                  base_sha: ${{ needs.plan.outputs.base_sha }}
                  head_sha: ${{ needs.plan.outputs.candidate_sha }}"""))
        for suite in SUITES[1:]:
            self.assertTrue(self.jobs[suite].rstrip().endswith("    with: *batch"))

    def test_control_jobs_run_only_main_with_an_isolated_app_token(self):
        self.assertIn("      - &checkout\n", self.jobs["plan"])
        self.assertIn("with: { ref: refs/heads/main, fetch-depth: 0, persist-credentials: false }", self.jobs["plan"])
        self.assertEqual(self.text.count("actions/checkout@"), 1)
        for name in FINAL:
            self.assertIn("      - *checkout\n      - *node\n", self.jobs[name])
        commands = {"plan": 'plan --mode="$MODE"', "finalize": "finalize --mode=shadow",
                    "certify-and-land": "finalize --mode=live"}
        for name in CONTROL:
            with self.subTest(job=name):
                body = self.jobs[name]
                self.assertIn("    environment: land-queue-publisher\n", body)
                self.assertRegex(body, r"uses: actions/create-github-app-token@[0-9a-f]{40} # v")
                for line in ("app-id: ${{ vars.LAND_APP_ID }}", "private-key: ${{ secrets.LAND_APP_PRIVATE_KEY }}",
                             "repositories: ${{ github.event.repository.name }}"):
                    self.assertIn(f"          {line}\n", body)
                self.assertIn("    timeout-minutes: 10\n", body)
                self.assertIn(f"coordinator.ts {commands[name]} ", body)
                self.assertEqual(len(scripts(body)), 1)

    def test_only_the_live_job_token_can_write_and_only_statuses(self):
        granted = {name: re.search(r"(?m)^    permissions: (\{.*?\})", body)[1] for name, body in self.jobs.items()}
        reads = "{ actions: read, contents: read }"
        self.assertEqual(granted, {
            **dict.fromkeys(("plan", *SUITES), reads),
            "finalize": "{ actions: read, checks: read, contents: read }",
            "certify-and-land": "{ actions: read, checks: read, contents: read, statuses: write }",
        })
        self.assertEqual(self.text.count("statuses: write"), 2)

    def test_app_token_writes_to_pull_requests_and_statuses_only_in_live_mode(self):
        granted = {name: dict(re.findall(r"permission-([\w-]+): (.+)", self.jobs[name])) for name in CONTROL}
        self.assertEqual(granted["plan"], {
            "actions": "write", "contents": "write", "workflows": "write",
            "pull-requests": "${{ vars.LAND_QUEUE_LIVE == 'true' && 'write' || 'read' }}"})
        self.assertEqual(granted["finalize"], {"contents": "write", "pull-requests": "read"})
        self.assertEqual(granted["certify-and-land"], dict.fromkeys(
            ("actions", "contents", "pull-requests", "statuses", "workflows"), "write"))

    def test_every_action_is_pinned_and_no_expression_reaches_a_shell(self):
        for name in ("land-queue", "land-queue-trigger"):
            text = read(name)
            for action in re.findall(r"(?m)^\s*(?:- )?uses: (\S+)", text):
                self.assertRegex(action, r"^(?:\./\.github/workflows/[\w-]+\.yml|[^@]+@[0-9a-f]{40})$")
            self.assertTrue(scripts(text))
            for script in scripts(text):
                self.assertNotIn("${{", script)
            self.assertNotIn("continue-on-error", text)


class LandQueueTrigger(unittest.TestCase):
    def setUp(self):
        self.text = read("land-queue-trigger")
        self.job = jobs(self.text)["dispatch"]

    def test_only_a_same_repository_land_label_dispatches(self):
        self.assertRegex(self.text, r"\n  pull_request_target:.*\n    types: \[labeled\]\n    branches: \[main\]\n")
        self.assertIn("\npermissions: { actions: write, contents: read }\n\n", self.text)
        self.assertEqual(condition(self.job), " && ".join((
            *ENABLED,
            "(github.event.label.name == 'land' || github.event.label.name == 'land-urgent')",
            "!github.event.pull_request.head.repo.fork",
            "github.event.pull_request.head.repo.full_name == github.repository",
        )))

    def test_it_never_checks_out_or_runs_pull_request_code(self):
        self.assertNotIn("uses:", self.text)
        self.assertNotIn("secrets.", self.text)
        self.assertEqual(re.findall(r"\$\{\{ (.*?) \}\}", self.text), ["github.token"])

    def dispatch(self, *statuses, broken=False):
        """Run the step with a fake gh that applies the real --jq filter."""
        script = textwrap.dedent(scripts(self.text)[0].split("|\n", 1)[1])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rows = ", ".join('{"status": "%s"}' % status for status in statuses)
            (root / "runs.json").write_text('{"workflow_runs": [%s]}' % rows, encoding="utf-8")
            fake = root / "gh"
            fake.write_text(textwrap.dedent("""\
                #!/usr/bin/env bash
                echo "$*" >> "$FAKE/calls"
                [ -z "$BROKEN" ] || exit 1
                [ "$3" = GET ] || exit 0
                jq -r "${@: -1}" "$FAKE/runs.json"
                """), encoding="utf-8")
            fake.chmod(0o755)
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "FAKE": tmp,
                   "BROKEN": "1" if broken else "", "GITHUB_REPOSITORY": "o/r"}
            done = subprocess.run(["bash", "-e", "-c", script], env=env, capture_output=True, text=True)
            return done.returncode, (root / "calls").read_text(encoding="utf-8").splitlines()

    def test_bursts_dispatch_one_waiting_run(self):
        posted = "api -X POST repos/o/r/actions/workflows/land-queue.yml/dispatches -f ref=main"
        for statuses in ((), ("completed",), ("in_progress", "completed")):
            code, calls = self.dispatch(*statuses)
            self.assertEqual((code, calls[1:]), (0, [posted]), statuses)
        for waiting in ("queued", "pending", "waiting", "requested"):
            code, calls = self.dispatch("in_progress", waiting)
            self.assertEqual((code, len(calls)), (0, 1), waiting)

    def test_a_failed_lookup_fails_the_step_without_dispatching(self):
        code, calls = self.dispatch(broken=True)
        self.assertNotEqual(code, 0)
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
