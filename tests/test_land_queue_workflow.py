"""Contract tests for the shadow and live land queue: isolation of the App token, the job graph and the triggers."""

from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest

from tests._isolation import isolate_module

setUpModule = isolate_module
WORKFLOWS = Path(__file__).resolve().parents[1] / ".github/workflows"
SUITES = ("validate", "typescript-unit", "typescript", "native-engine")
PREFLIGHT = ("preflight", "preflight-base-check")
EARLY = tuple(f"on-fail-{suite}" for suite in (*SUITES, "engine-build"))
CONTROL = ("plan", "finalize", "certify-and-land")
FINAL = CONTROL[1:]
ENABLED = ("(vars.LAND_QUEUE_LIVE == 'true' || vars.LAND_QUEUE_SHADOW == 'true')", "vars.LAND_QUEUE_PAUSED != 'true'")
LIVE = "${{ vars.LAND_QUEUE_LIVE == 'true' && 'live' || 'shadow' }}"
LANE = "${{ inputs.lane == '1' && '1' || '0' }}"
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


def coordinator(body):
    """The one coordinator command of a control job."""
    [script] = [script for script in scripts(body) if "coordinator.ts" in script]
    return script


class LandQueueWorkflow(unittest.TestCase):
    def setUp(self):
        self.text = read("land-queue")
        self.jobs = jobs(self.text)

    def test_triggers_run_name_and_concurrency(self):
        self.assertIn("\nrun-name: ${{ inputs.backoff_wake == 'true' && 'ao-land-queue-backoff' || 'ao-land-queue' }} "
                      "${{ inputs.batch_id || "
                      "format('{0}-{1}', github.run_id, github.run_attempt) }}\n", self.text)
        triggers = self.text.split("\non:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(re.findall(r"(?m)^  (\w+):", triggers), ["workflow_dispatch", "schedule"])
        self.assertEqual(re.findall(r"(?m)^      (\w+):", triggers), ["batch_id", "pr_numbers", "bisect_depth",
                                                                      "base_sha", "probe_tree", "lane", "backoff_wake"])
        self.assertIn('      lane: { type: string, default: "0", description: "Physical validation lane (0 or 1)" }\n', triggers)
        self.assertIn('[{ cron: "2-57/5 * * * *" }]', triggers)
        self.assertIn("format('ao-land-queue-lane-{0}', inputs.lane == '1' && '1' || '0')", self.text)
        self.assertIn("\n  cancel-in-progress: false\n", self.text.split("\nconcurrency:\n", 1)[1].split("\npermissions:", 1)[0])
        self.assertEqual(self.text.count("cancel-in-progress: true"), 0)

    def test_serial_probe_replaces_an_older_pending_wake(self):
        concurrency = self.text.split("\nconcurrency:\n", 1)[1].split("\npermissions:", 1)[0]
        pending_lane = ["older wake"]
        if "queue: max" not in concurrency:
            pending_lane.clear()
        pending_lane.append("serial probe")
        self.assertEqual(pending_lane, ["serial probe"])

    def test_backoff_wake_uses_a_detached_environment_timer(self):
        wake = self.jobs["wake-after-backoff"]
        self.assertIn("inputs.backoff_wake == 'true'", condition(wake))
        self.assertIn("vars.LAND_QUEUE_BACKOFF_WAKE == 'true'", condition(wake))
        for guard in ENABLED:
            self.assertIn(guard, condition(wake))
        self.assertIn("github.ref == 'refs/heads/main'", condition(wake))
        self.assertIn("    environment: land-queue-backoff\n", wake)
        self.assertIn("    permissions: { actions: write }\n", wake)
        self.assertEqual(scripts(wake), [' gh workflow run land-queue.yml --ref main -f lane="$LANE"\n'])
        self.assertNotRegex(wake, r"needs:|sleep|checkout|\$\{\{ secrets\.")
        self.assertIn("inputs.backoff_wake != 'true'", condition(self.jobs["plan"]))
        self.assertIn("format('ao-land-queue-wake-{0}', github.run_id)", self.text)

    def test_only_control_jobs_share_the_state_group(self):
        """Simultaneous failures cannot evict a waiting judge or plan; validation stays parallel."""
        state = "    concurrency: { group: ao-land-queue-state, queue: max }\n"
        for name, body in self.jobs.items():
            with self.subTest(job=name):
                self.assertEqual(body.count("concurrency:"), int(name in (*CONTROL, *EARLY)))
                self.assertEqual(body.count(state), int(name in (*CONTROL, *EARLY)))

    def test_flaky_evidence_dispatch_is_bounded_and_detached(self):
        self.assertNotIn("record-green-bisection", self.jobs)
        certify = self.jobs["certify-and-land"]
        self.assertIn('timeout 5s gh workflow run flaky-rule-gap.yml --ref main', certify)
        self.assertRegex(certify, r'\|\|\s+echo "::warning::')
        self.assertNotIn("issues: write", self.text)
        detached = jobs(read("flaky-rule-gap"))["record-green-bisection"]
        self.assertIn("github.event_name == 'workflow_dispatch'", condition(detached))
        self.assertIn("github.ref == 'refs/heads/main'", condition(detached))

    def test_every_control_job_gets_a_lane_of_zero_or_one(self):
        self.assertEqual(self.text.count("inputs.lane"), 5)
        for name in ("plan", "finalize"):
            self.assertIn(f"          LANE: {LANE}\n", self.jobs[name])
        for name in CONTROL:
            self.assertIn('--lane="$LANE"', coordinator(self.jobs[name]))

    def test_job_graph(self):
        self.assertEqual(set(self.jobs), {*CONTROL, *PREFLIGHT, *SUITES, "engine-build", *EARLY, "wake-after-backoff"})
        for name in FINAL:
            suites = (*SUITES, "engine-build") if name == "certify-and-land" else SUITES
            hooks = tuple(f"on-fail-{suite}" for suite in suites)
            dependencies = ("plan", *PREFLIGHT, *suites, *hooks)
            self.assertIn(f"    needs: [{', '.join(dependencies)}]\n", self.jobs[name])
        for suite in SUITES:
            self.assertIn("needs.%s.result" % suite, self.jobs["finalize"])
        self.assertIn("        env: &verdict\n", self.jobs["finalize"])
        self.assertIn("        env: *verdict\n", self.jobs["certify-and-land"])
        for name in FINAL:
            script = coordinator(self.jobs[name])
            self.assertIn('--typescript-unit="$TYPESCRIPT_UNIT_RESULT"', script)
            self.assertIn('--typescript="$TYPESCRIPT_RESULT"', script)

    def test_typescript_unit_fast_fail_is_decoupled_from_process_queue_and_runs_in_parallel(self):
        unit = self.jobs["typescript-unit"]
        heavy = self.jobs["typescript"]
        hook = self.jobs["on-fail-typescript-unit"]
        self.assertIn("    needs: [plan, preflight]\n", unit)
        self.assertIn("    needs: [plan, preflight]\n", heavy)
        self.assertNotIn("typescript-unit", heavy)
        self.assertNotIn("typescript", unit.replace("typescript.yml", ""))
        self.assertIn("    needs: [plan, typescript-unit]\n", hook)
        self.assertNotIn("needs.typescript.", hook)
        self.assertNotIn("ts-process-queue", hook)
        self.assertIn("      queue_part: unit\n", unit)
        self.assertIn("      queue_part: heavy\n", heavy)
        ts_workflow = read("typescript")
        self.assertNotRegex(ts_workflow, r"land-queue-publisher|LAND_APP_PRIVATE_KEY|:\s*write\b")

    def test_preflight_checks_the_candidate_and_checks_the_base_only_after_failure(self):
        candidate, base = (self.jobs[name] for name in PREFLIGHT)
        self.assertIn("    needs: [plan]\n", candidate)
        self.assertIn("    if: needs.plan.outputs.has_batch == 'true' && vars.LAND_QUEUE_PREFLIGHT != 'false'\n",
                      candidate)
        self.assertIn("    needs: [plan, preflight]\n", base)
        self.assertEqual(condition(base), "failure() && needs.plan.result == 'success' && "
                         "needs.plan.outputs.has_batch == 'true' && needs.preflight.result == 'failure'")
        for body in (candidate, base):
            self.assertEqual(re.findall(r"(?m)^    ([\w-]+):", body), ["needs", "if", "permissions", "uses", "with"])
            self.assertIn("    uses: ./.github/workflows/land-queue-preflight.yml # zizmor: ignore[self-repository]\n",
                          body)
        self.assertEqual(candidate.split("    with:\n")[1].strip().splitlines(), [
            "base_sha: ${{ needs.plan.outputs.base_sha }}",
            "      head_sha: ${{ needs.plan.outputs.candidate_sha }}",
        ])
        self.assertEqual(base.split("    with:\n")[1].strip(), "head_sha: ${{ needs.plan.outputs.base_sha }}")

    def test_heavy_validation_runs_only_after_a_successful_or_skipped_preflight(self):
        for job in (*SUITES, "engine-build"):
            with self.subTest(job=job):
                output = "engine_build" if job == "engine-build" else "has_batch"
                self.assertIn("    needs: [plan, preflight]\n", self.jobs[job])
                self.assertEqual(condition(self.jobs[job]),
                                 "${{ !cancelled() && needs.plan.result == 'success' && "
                                 f"needs.plan.outputs.{output} == 'true' && "
                                 "(needs.preflight.result == 'success' || needs.preflight.result == 'skipped') }}")

    def test_both_finalizers_pass_the_preflight_verdicts(self):
        verdict = self.jobs["finalize"].split("        env: &verdict\n")[1].split("        run:")[0]
        self.assertIn("          PREFLIGHT_RESULT: ${{ needs.preflight.result }}\n", verdict)
        self.assertIn("          PREFLIGHT_BASE_RESULT: ${{ needs.preflight-base-check.result }}\n", verdict)
        for name in FINAL:
            script = coordinator(self.jobs[name])
            self.assertIn('--preflight="$PREFLIGHT_RESULT"', script)
            self.assertIn('--preflight-base="$PREFLIGHT_BASE_RESULT"', script)

    def test_early_judges_wait_only_for_their_own_failure_and_skip_green(self):
        for name, suite in zip(EARLY, (*SUITES, "engine-build")):
            with self.subTest(suite=suite):
                body = self.jobs[name]
                self.assertIn(f"    needs: [plan, {suite}]\n", body)
                self.assertTrue(condition(body).startswith(f"failure() && needs.{suite}.result == 'failure' && "))
                self.assertIn("needs.plan.outputs.has_batch == 'true'", condition(body))
                self.assertIn("vars.LAND_QUEUE_PAUSED != 'true'", condition(body))
                self.assertIn("    environment: land-queue-publisher\n", body)
        first, *rest = EARLY
        self.assertIn("    outputs: &early-outputs\n      handled: ${{ steps.judge.outputs.handled }}\n",
                      self.jobs[first])
        self.assertIn("    steps: &early-verdict\n      - *checkout\n      - *node\n", self.jobs[first])
        self.assertIn("      - name: Judge the failed suite and stop sibling jobs\n        id: judge\n",
                      self.jobs[first])
        for name in rest:
            self.assertIn("    outputs: *early-outputs\n", self.jobs[name])
            self.assertIn("    steps: *early-verdict\n", self.jobs[name])
        self.assertIn("          FAILED_JOB: ${{ github.job }}\n", self.jobs[first])
        self.assertIn('--failed-suite="${FAILED_JOB#on-fail-}"', coordinator(self.jobs[first]))
        self.assertNotIn("permission-statuses", self.jobs[first])

    def test_final_judges_wait_for_hooks_and_fail_closed_across_all_paths(self):
        def eval_expr(expr, *, needs, vars_, cancelled=False):
            def lookup(path):
                parts = path.split(".")
                cur = {"needs": needs, "vars": vars_}[parts[0]]
                for part in parts[1:]:
                    cur = cur.get(part, "") if isinstance(cur, dict) else ""
                return cur

            def eval_atom(atom):
                atom = atom.strip()
                if atom == "always()":
                    return True
                if atom == "failure()":
                    return any(node.get("result") == "failure" for node in needs.values())
                if atom == "!cancelled()":
                    return not cancelled
                match = re.fullmatch(r"([\w.-]+)\s*(==|!=)\s*'([^']*)'", atom)
                self.assertIsNotNone(match, atom)
                left, op, right = match.groups()
                return lookup(left) == right if op == "==" else lookup(left) != right

            return all(eval_atom(part) for part in expr.split(" && "))

        for name in FINAL:
            with self.subTest(job=name):
                self.assertTrue(condition(self.jobs[name]).startswith("always() && "))
                self.assertNotIn("--failed-suite", coordinator(self.jobs[name]))
        self.assertIn("--engine-build=", coordinator(self.jobs["certify-and-land"]))
        self.assertNotIn("force-cancel", self.text)

        live_cond = condition(self.jobs["certify-and-land"])
        shadow_cond = condition(self.jobs["finalize"])
        base_live = {"LAND_QUEUE_LIVE": "true", "LAND_QUEUE_PAUSED": "false"}
        base_shadow = {"LAND_QUEUE_LIVE": "false", "LAND_QUEUE_PAUSED": "false"}

        def make_needs(mode, overrides=None):
            node = {
                "plan": {"result": "success", "outputs": {"has_batch": "true", "mode": mode}},
                "preflight": {"result": "success", "outputs": {}},
                "preflight-base-check": {"result": "skipped", "outputs": {}},
                "validate": {"result": "success", "outputs": {"behaviour_verified": "true"}},
                "typescript-unit": {"result": "success", "outputs": {}},
                "typescript": {"result": "success", "outputs": {}},
                "native-engine": {"result": "success", "outputs": {}},
                "engine-build": {"result": "skipped", "outputs": {}},
                **{hook: {"result": "skipped", "outputs": {}} for hook in EARLY},
            }
            if overrides:
                node.update(overrides)
            return node

        with self.subTest("green path"):
            self.assertTrue(eval_expr(live_cond, needs=make_needs("live"), vars_=base_live))
            self.assertTrue(eval_expr(shadow_cond, needs=make_needs("shadow"), vars_=base_shadow))

        with self.subTest("red suite handled by on-fail-* skips finalizer"):
            for hook, suite in zip(EARLY, (*SUITES, "engine-build")):
                overrides = {
                    suite: {"result": "failure", "outputs": {}},
                    hook: {"result": "success", "outputs": {"handled": "true"}},
                }
                self.assertFalse(eval_expr(live_cond, needs=make_needs("live", overrides), vars_=base_live), hook)
                if hook != "on-fail-engine-build":
                    self.assertFalse(
                        eval_expr(shadow_cond, needs=make_needs("shadow", overrides), vars_=base_shadow), hook,
                    )

        with self.subTest("fallback when on-fail-* fails, cancels, times out, or defers"):
            for state in (
                {"result": "failure", "outputs": {}},
                {"result": "cancelled", "outputs": {}},
                {"result": "success", "outputs": {"handled": ""}},
                {"result": "success", "outputs": {"handled": "false"}},
            ):
                overrides = {"typescript": {"result": "failure", "outputs": {}}, "on-fail-typescript": state}
                self.assertTrue(eval_expr(live_cond, needs=make_needs("live", overrides), vars_=base_live), state)
                self.assertTrue(eval_expr(shadow_cond, needs=make_needs("shadow", overrides), vars_=base_shadow), state)

        with self.subTest("fallback on preflight failure"):
            preflight_fail = {
                "preflight": {"result": "failure", "outputs": {}},
                "preflight-base-check": {"result": "success", "outputs": {}},
                **{suite: {"result": "skipped", "outputs": {}} for suite in (*SUITES, "engine-build")},
            }
            self.assertTrue(eval_expr(live_cond, needs=make_needs("live", preflight_fail), vars_=base_live))
            self.assertTrue(eval_expr(shadow_cond, needs=make_needs("shadow", preflight_fail), vars_=base_shadow))

        with self.subTest("fallback when validate succeeds without behaviour_verified"):
            unverified = {"validate": {"result": "success", "outputs": {"behaviour_verified": "false"}}}
            self.assertTrue(eval_expr(live_cond, needs=make_needs("live", unverified), vars_=base_live))
            self.assertTrue(eval_expr(shadow_cond, needs=make_needs("shadow", unverified), vars_=base_shadow))
            self.assertIn(
                "VALIDATE_RESULT: ${{ needs.validate.result == 'success' && "
                "needs.validate.outputs.behaviour_verified != 'true' && 'failure' || needs.validate.result }}",
                self.jobs["finalize"],
            )

        with self.subTest("fallback on normal or manual run cancellation"):
            cancelled_run = {
                "validate": {"result": "cancelled", "outputs": {}},
                "typescript-unit": {"result": "cancelled", "outputs": {}},
                "typescript": {"result": "cancelled", "outputs": {}},
                "native-engine": {"result": "cancelled", "outputs": {}},
                "engine-build": {"result": "cancelled", "outputs": {}},
                **{hook: {"result": "cancelled", "outputs": {}} for hook in EARLY},
            }
            self.assertTrue(
                eval_expr(live_cond, needs=make_needs("live", cancelled_run), vars_=base_live, cancelled=True),
            )
            self.assertTrue(
                eval_expr(shadow_cond, needs=make_needs("shadow", cancelled_run), vars_=base_shadow, cancelled=True),
            )

    def test_the_kill_switch_and_the_mode_choose_exactly_one_final_job(self):
        self.assertEqual(condition(self.jobs["plan"]), " && ".join((*ENABLED, "github.ref == 'refs/heads/main'", "inputs.backoff_wake != 'true'")))
        self.assertIn(f"      mode: {LIVE}\n", self.jobs["plan"])
        self.assertIn(f"          MODE: {LIVE}\n", self.jobs["plan"])
        planned = "always() && needs.plan.result == 'success' && needs.plan.outputs.has_batch == 'true' && "
        unpaused = " && vars.LAND_QUEUE_PAUSED != 'true'"
        shadow_unhandled = " && ".join(f"needs.on-fail-{suite}.outputs.handled != 'true'" for suite in SUITES)
        live_unhandled = " && ".join(f"needs.{hook}.outputs.handled != 'true'" for hook in EARLY)
        self.assertEqual(
            condition(self.jobs["finalize"]),
            planned + "needs.plan.outputs.mode == 'shadow' && vars.LAND_QUEUE_LIVE != 'true'" + unpaused
            + " && " + shadow_unhandled,
        )
        self.assertEqual(
            condition(self.jobs["certify-and-land"]),
            planned + "needs.plan.outputs.mode == 'live' && vars.LAND_QUEUE_LIVE == 'true'" + unpaused
            + " && " + live_unhandled,
        )

    def test_plan_a_batch_exports_the_engine_seal_flag(self):
        step = self.jobs["plan"].split("      - name: Plan a batch\n", 1)[1].split("\n      - ", 1)[0]
        env = step.split("        env:\n", 1)[1].split("        run:", 1)[0]
        self.assertIn("          LAND_QUEUE_SEAL: ${{ vars.LAND_QUEUE_SEAL }}\n", env)

    def test_a_bisection_probe_is_pinned_to_its_base_and_tree(self):
        self.assertIn("          EXPECTED_BASE_SHA: ${{ inputs.base_sha }}\n", self.jobs["plan"])
        self.assertIn('--expected-base-sha="$EXPECTED_BASE_SHA"', coordinator(self.jobs["plan"]))
        self.assertIn("          PROBE_TREE: ${{ inputs.probe_tree }}\n", self.jobs["plan"])
        self.assertIn('--expected-probe-tree="$PROBE_TREE"', coordinator(self.jobs["plan"]))

    def test_validation_jobs_get_no_environment_secret_or_token(self):
        self.assertIn("\npermissions: {}\n", self.text)
        for suite in SUITES:
            with self.subTest(suite=suite):
                body = self.jobs[suite]
                workflow_file = "typescript" if suite == "typescript-unit" else suite
                self.assertIn(LEAST, body)
                self.assertIn(f"    uses: ./.github/workflows/{workflow_file}.yml #", body)
                keys = re.findall(r"(?m)^    ([\w-]+):", body)
                self.assertEqual(keys, ["needs", "if", "permissions", "uses", "with"])
                self.assertNotRegex(body, r"environment|secrets|token")
        self.assertEqual(self.jobs["validate"].split("    with: ", 1)[1].strip(), textwrap.dedent("""\
            &batch
                  base_sha: ${{ needs.plan.outputs.base_sha }}
                  head_sha: ${{ needs.plan.outputs.candidate_sha }}"""))
        self.assertTrue(self.jobs["native-engine"].rstrip().endswith("    with: *batch"))
        for suite, part in (("typescript-unit", "unit"), ("typescript", "heavy")):
            self.assertEqual(self.jobs[suite].split("    with:\n", 1)[1].strip().splitlines(), [
                "base_sha: ${{ needs.plan.outputs.base_sha }}",
                "      head_sha: ${{ needs.plan.outputs.candidate_sha }}",
                f"      queue_part: {part}",
            ])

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
                self.assertIn(f"    timeout-minutes: {15 if name == 'certify-and-land' else 10}", body)
                self.assertIn(f"coordinator.ts {commands[name]} ", body)
                self.assertEqual(len(scripts(body)), {"plan": 3, "certify-and-land": 2}.get(name, 1))

    def test_jobs_that_plan_batches_install_before_the_app_token(self):
        app = "actions/create-github-app-token@"
        plan = self.jobs["plan"]
        order = [plan.index(part) for part in (
            "with: { ref: refs/heads/main, fetch-depth: 0, persist-credentials: false }",
            "uses: pnpm/action-setup@",
            "with: { package_json_file: engine/package.json }",
            "run: pnpm -C engine install --frozen-lockfile --ignore-scripts", app,
        )]
        self.assertEqual(order, sorted(order))
        self.assertNotIn("        if:", plan[order[1]:order[-1]])
        for name in (*FINAL, *EARLY):
            with self.subTest(job=name):
                self.assertNotRegex(
                    self.jobs[name],
                    r"(?m)^\s*(?:-\s+\*(?:pnpm|install)\b|uses:\s+pnpm/action-setup@|run:.*pnpm\s+-C\s+engine\s+install)",
                )

    def test_the_engine_build_runs_candidate_code_without_any_credential(self):
        body = self.jobs["engine-build"]
        self.assertEqual(re.findall(r"(?m)^    ([\w-]+):", body), ["needs", "if", "permissions", "uses", "with"])
        self.assertNotRegex(body, r"environment|secrets|token")
        plan = self.jobs["plan"]
        order = [plan.index(part) for part in (
            "actions/create-github-app-token@", "coordinator.ts plan", "engine-publication.ts")]
        self.assertEqual(order, sorted(order))
        self.assertIn("      hash_defect: ${{ steps.engine.outputs.hash_defect }}\n", plan)
        self.assertIn("      HASH_DEFECT: ${{ needs.plan.outputs.hash_defect }}\n", self.jobs["certify-and-land"])
        self.assertIn('--hash-defect="$HASH_DEFECT"', coordinator(self.jobs["certify-and-land"]))
        hashing = plan.split("      - name: Compute the candidate source hash\n", 1)[1]
        self.assertIn("        if: >-\n          steps.plan.outputs.has_batch == 'true' && "
                      "vars.LAND_QUEUE_LIVE == 'true' &&\n          vars.ENGINE_PUBLISH_LIVE == 'true'\n", hashing)
        self.assertIn("          GH_TOKEN: ${{ github.token }}\n", hashing)
        self.assertNotIn("steps.app", hashing)

    def test_the_engine_build_keeps_files_only_for_a_publication(self):
        self.assertIn("      engine_upload: ${{ steps.engine.outputs.engine_upload }}\n", self.jobs["plan"])
        inputs = dict(re.findall(r"(?m)^      (\w+): (.+)$", self.jobs["engine-build"].split("    with:\n")[1]))
        publishes = "${{ needs.plan.outputs.engine_upload == 'true' }}"
        self.assertEqual(inputs, {
            "sha": "${{ needs.plan.outputs.candidate_sha }}", "source_hash": "${{ needs.plan.outputs.source_hash }}",
            "manifest": publishes, "upload": publishes, "verify_only": publishes.replace("==", "!=")})
        for name in ("on-fail-engine-build", "certify-and-land"):
            self.assertNotIn("engine_upload", self.jobs[name])

    def test_write_permissions_are_scoped_to_their_jobs(self):
        granted = {name: re.search(r"(?m)^    permissions: (\{.*?\})", body)[1] for name, body in self.jobs.items()}
        reads = "{ actions: read, contents: read }"
        self.assertEqual(granted, {
            **dict.fromkeys((*SUITES, "engine-build"), reads),
            "plan": "{ actions: read, checks: read, contents: read }",
            **dict.fromkeys(PREFLIGHT, "{ contents: read }"),
            **dict.fromkeys((*EARLY, "finalize"), "{ actions: read, checks: read, contents: read }"),
            "certify-and-land": "{ actions: read, checks: read, contents: read, statuses: write }",
            "wake-after-backoff": "{ actions: write }",
        })
        self.assertEqual(self.text.count("statuses: write"), 2)

    def test_app_token_writes_to_pull_requests_and_statuses_only_in_live_mode(self):
        granted = {name: dict(re.findall(r"permission-([\w-]+): (.+)", self.jobs[name])) for name in CONTROL}
        self.assertIn("          LAND_QUEUE_REQUIRE_REVIEW_GATE: "
                      "${{ vars.LAND_QUEUE_REQUIRE_REVIEW_GATE || 'false' }}\n", self.jobs["plan"])
        self.assertEqual(granted["plan"], {
            "statuses": "read",
            "actions": "write", "contents": "write", "workflows": "write",
            "pull-requests": "${{ vars.LAND_QUEUE_LIVE == 'true' && 'write' || 'read' }}"})
        self.assertEqual(granted["finalize"], {
            "actions": "${{ vars.LAND_QUEUE_BACKOFF_WAKE == 'true' && 'write' || '' }}",
            "contents": "write", "pull-requests": "read",
        })
        self.assertEqual(granted["certify-and-land"], dict.fromkeys(
            ("actions", "contents", "pull-requests", "statuses", "workflows"), "write"))

    def test_every_action_is_pinned_and_no_expression_reaches_a_shell(self):
        for action in re.findall(r"(?m)^\s*(?:- )?uses: (\S+)", self.text):
            self.assertRegex(action, r"^(?:\./\.github/workflows/[\w-]+\.yml|[^@]+@[0-9a-f]{40})$")
        self.assertTrue(scripts(self.text))
        for script in scripts(self.text):
            self.assertNotIn("${{", script)
        self.assertNotIn("continue-on-error", self.text)

    def test_no_label_trigger_workflow(self):
        self.assertFalse((WORKFLOWS / "land-queue-trigger.yml").exists())


class LandQueuePreflight(unittest.TestCase):
    text = read("land-queue-preflight")

    def test_isolated_read_only_call(self):
        self.assertIn("on:\n  workflow_call:", self.text)
        self.assertIn("head_sha:\n        required: true\n        type: string", self.text)
        self.assertIn("base_sha:\n        required: false\n        type: string", self.text)
        self.assertEqual(re.findall(r"permissions:.*", self.text), ["permissions: { contents: read }"])
        self.assertNotRegex(self.text, r"secrets|environment:|concurrency:|land-queue-publisher|ao-land-queue-state")
        self.assertNotIn("continue-on-error", self.text)
        for script in scripts(self.text):
            self.assertNotIn("${{", script)
        checkout = self.text.split("uses: actions/checkout@")[1].split("      - ")[0]
        self.assertIn('GIT_HTTP_LOW_SPEED_LIMIT: "1000"', checkout)
        self.assertIn('GIT_HTTP_LOW_SPEED_TIME: "30"', checkout)
        self.assertIn("persist-credentials: false", checkout)
        self.assertIn("package-manager-cache: false", self.text)
        self.assertIn("node-version-file: .nvmrc", self.text)
        actions = re.findall(r"uses: ([^@]+)@[0-9a-f]{40}", self.text)
        self.assertEqual(actions, ["actions/checkout", "actions/setup-node", "pnpm/action-setup", "actions/cache/restore"])
        self.assertEqual(self.text.count("uses:"), len(actions))

    def test_guard_precedes_every_tool_and_only_static_checks_run(self):
        guard, paths, install, checks = scripts(self.text)
        safe = "env -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_OUTPUT pnpm --config.ignore-pnpmfile=true "
        self.assertIn(safe + "store path", paths)
        self.assertIn(safe + "config get cache-dir", paths)
        self.assertIn("""trap ': > "$GITHUB_ENV"; : > "$GITHUB_PATH"' EXIT""", paths)
        self.assertIn('"$metadata" > "$GITHUB_OUTPUT"', paths)
        for variable in ("store", "metadata"):
            for separator in (r"\n", r"\r"):
                self.assertIn(f""""${variable}" != *$'{separator}'*""", paths)
        install = textwrap.dedent(install.removeprefix(" |\n"))
        checks = textwrap.dedent(checks.removeprefix(" |\n"))
        self.assertIn("git diff --name-only --no-renames -z", guard)
        after = self.text.split(guard)[1]
        steps = after.split("      - ")[1:]
        self.assertEqual(len(steps), 6)
        for step in steps:
            self.assertIn("if: steps.guard.outputs.check == 'true'", step)
        scrub = """trap ': > "$GITHUB_ENV"; : > "$GITHUB_PATH"; : > "$GITHUB_OUTPUT"' EXIT"""
        clean = "env -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_OUTPUT pnpm "
        command = "-C engine install --frozen-lockfile --ignore-scripts --ignore-pnpmfile"
        self.assertEqual(install.strip().splitlines()[-1].strip(), clean + command)
        self.assertEqual(install.strip().splitlines()[:-1], [scrub])
        self.assertIn("name: Check types and lint", after)
        self.assertEqual([line.strip() for line in checks.strip().splitlines()], [
            scrub, safe + "exec oxlint --type-aware --type-check --deny-warnings .",
        ])
        self.assertNotIn("tsrs", self.text)

    def test_guard_handles_root_nested_and_unusual_names_and_checks_the_base(self):
        guard = textwrap.dedent(scripts(self.text)[0].removeprefix(" |\n"))
        fake_git = """
        git() {
          if [[ "$1" == rev-parse ]]; then echo "$HEAD_SHA"; return; fi
          [[ "${@: -2:1}" == "$BASE_SHA" && "${@: -1}" == "$HEAD_SHA" ]] || return 1
          printf '%s\\0' ordinary.ts "$CHANGED"
        }
        """
        head = "a" * 40

        def runs(path, base="b" * 40):
            with tempfile.TemporaryDirectory() as temp:
                output = Path(temp) / "output"
                output.touch()
                env = dict(HEAD_SHA=head, BASE_SHA=base, RUNNER_TEMP=temp, GITHUB_OUTPUT=str(output), CHANGED=path)
                subprocess.run(["bash", "-ec", fake_git + guard], env=env, check=True, timeout=5)
                return output.read_text() == "check=true\n"

        for name in (
            "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", ".pnpmfile.cjs",
            "pnpmfile.cjs", ".nvmrc", "tsconfig.json", ".oxlintrc.json", "knip.config.ts",
        ):
            for prefix in ("", "engine/", "nested/odd\n path/"):
                self.assertFalse(runs(prefix + name), prefix + name)
        for suffix in ("", "-preflight"):
            self.assertFalse(runs(f".github/workflows/land-queue{suffix}.yml"))
        self.assertTrue(runs("app/src/queue.ts"))
        self.assertTrue(runs("package.json", ""))
        self.assertTrue(runs("package.json", head))


if __name__ == "__main__":
    unittest.main()
