"""A land-queue batch calls the three required workflows and is validated like a merge_group candidate."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest

from tests._isolation import isolate_module
from tests.test_ci_diff_base import job, step_env
from tests.test_repo import git, git_fixture, repo, write
from tools import validation_key as keys
from tools.repo_common import SKILL_PATH

setUpModule = isolate_module
ROOT = Path(__file__).resolve().parents[1]
FIRST_JOBS = {"validate": "validate", "typescript": "ts-selection", "native-engine": "native-selection"}
BASE, HEAD, CALLER = "a" * 40, "b" * 40, "c" * 40
VERIFY = "Verify the batch candidate"
ENGINE_SRC = "engine/" + "src/"
MARKERS = SKILL_PATH + "engine-changes/"
EVENTS = {
    "pull_request": {"github.event.pull_request.number": "7", "github.event.pull_request.base.sha": BASE,
                     "github.base_ref": "main", "github.ref": "refs/pull/7/merge"},
    "merge_group": {"github.event.merge_group.base_sha": BASE, "github.event.merge_group.base_ref": "refs/heads/main",
                    "github.ref": "refs/heads/gh-readonly-queue/main/pr-7"},
    "push": {"github.event.before": BASE, "github.ref": "refs/heads/main"},
    "workflow_dispatch": {"github.ref": "refs/heads/main"},
    "schedule": {"github.ref": "refs/heads/main"},
}
BATCH_CALLERS = ("workflow_dispatch", "schedule")


def text(name):
    return (ROOT / f".github/workflows/{name}.yml").read_text(encoding="utf-8")


def expression(source, context):
    """Evaluate an Actions expression: `&&` and `||` return operands, and a missing property equals ''."""
    source = source.strip().removeprefix("${{").removesuffix("}}").strip()
    operators = {"&&": " and ", "||": " or ", "!": " not ", "==": "==", "!=": "!=", "(": "(", ")": ")", ",": ","}

    def token(match):
        word = match[0]
        if word in operators or word.startswith("'"):
            return operators.get(word, word)
        if word in ("contains", "cancelled", "format"):
            return word
        if not word.startswith(("github.", "inputs.", "steps.", "needs.", "runner.")):
            raise AssertionError(f"unsupported symbol {word!r} in {source!r}")
        return repr(context.get(word, ""))

    python = re.sub(r"'[^']*'|&&|\|\||==|!=|[!(),]|[\w.-]+", token, source)
    return eval(python, {
        "contains": lambda whole, part: part in whole,
        "cancelled": lambda: False,
        "format": lambda template, *args: template.format(*args),
    })


def context(name, event, *, batch=False, **extra):
    values = {"github.event_name": event, "github.sha": CALLER, "runner.os": "Linux", **EVENTS[event],
              "github.workflow_ref": f"o/r/.github/workflows/{'land-queue' if batch else name}.yml@refs/heads/main"}
    return values | ({"inputs.base_sha": BASE, "inputs.head_sha": HEAD} if batch else {}) | extra


def condition(step):
    found = re.search(r"(?m)^        if: (>-\n(?:          .+\n?)+|.+)", step)
    return found[1].removeprefix(">-\n").replace("\n", " ")


def script(step):
    return textwrap.dedent(step.split("        run: |\n", 1)[1])


def native_cache_write():
    return re.search(r"NATIVE_CACHE_WRITE: >-\n((?:    .+\n)+)", text("native-engine"))[1].replace("\n", " ")


def checkouts(name):
    """Every checkout's `with:` text; YAML aliases reuse one of them."""
    return [re.split(r"\n      - |\n\n  ", part, maxsplit=1)[0]
            for part in text(name).split("uses: actions/checkout@")[1:]]


def expanded_steps(name):
    """Every job step's text in order, with each `- *alias` replaced by its anchored step."""
    anchors, steps = {}, []
    for block in re.findall(r"(?m)^    steps:\n((?:(?:      .*)?\n)+)", text(name) + "\n"):
        for step in re.split(r"(?m)^(?=      - )", block):
            if not step.startswith("      - "):
                continue
            step = step.rstrip() + "\n"
            alias = re.match(r"      - \*([\w-]+)\n", step)
            if anchor := re.match(r"      - &([\w-]+)\n", step):
                anchors[anchor[1]] = step
            steps.append(anchors[alias[1]] if alias else step)
    return steps


def run(command, cwd, env):
    return subprocess.run(["bash", "-e", "-o", "pipefail", "-c", command], cwd=cwd, env={**os.environ, **env},
                          capture_output=True, text=True, timeout=30)


class Contract(unittest.TestCase):
    def test_both_commit_inputs_are_required_strings(self):
        for name in FIRST_JOBS:
            with self.subTest(workflow=name):
                call = text(name).split("\n  workflow_call:\n", 1)[1].split("\n\n", 1)[0]
                inputs = dict(re.findall(r"(?m)^      (\w+):\n((?:        .+(?:\n|\Z))+)", call))
                expected = ["base_sha", "head_sha", "queue_part"] if name == "typescript" else ["base_sha", "head_sha"]
                self.assertEqual(list(inputs), expected)
                for key in ("base_sha", "head_sha"):
                    self.assertIn("        required: true\n        type: string", inputs[key])
                    self.assertNotIn("default:", inputs[key])
                if name == "typescript":
                    self.assertIn("        required: false\n        type: string", inputs["queue_part"])
                    self.assertNotIn("default:", inputs["queue_part"])

    def test_land_queue_requires_positive_behaviour_proof_for_successful_validation(self):
        validate = text("validate")
        self.assertIn("value: ${{ jobs.require-behaviour.outputs.verified }}", validate)
        finalizer = text("land-queue").split("        env: &verdict\n", 1)[1]
        value = re.search(r"(?m)^          VALIDATE_RESULT: (.+)$", finalizer)[1]
        for result, proof, expected in (
            ("success", "true", "success"),
            ("success", "", "failure"),
            ("success", "false", "failure"),
            ("failure", "", "failure"),
            ("skipped", "", "skipped"),
            ("cancelled", "", "cancelled"),
        ):
            with self.subTest(result=result, proof=proof):
                env = {"needs.validate.result": result, "needs.validate.outputs.behaviour_verified": proof}
                self.assertEqual(expression(value, env), expected)

    def test_every_checkout_uses_the_candidate_and_keeps_the_default_ref_otherwise(self):
        for name, count in (("validate", 1), ("typescript", 4), ("native-engine", 4)):
            refs = [re.search(r"\bref: \"?(\$\{\{ .+? \}\})", step) for step in checkouts(name)]
            self.assertEqual(len(refs), count)
            for ref in refs:
                self.assertIsNotNone(ref, name)
                for event in BATCH_CALLERS:
                    self.assertEqual(expression(ref[1], context(name, event, batch=True)), HEAD)
                for event in EVENTS:
                    self.assertEqual(expression(ref[1], context(name, event)), CALLER if name == "validate" else "")

    def test_candidate_check_runs_only_for_calls_and_before_any_use_of_the_base(self):
        for name, first in FIRST_JOBS.items():
            steps, _ = job(name, first)
            guard = condition(steps[VERIFY])
            order = list(steps)
            self.assertLess(order.index(VERIFY), order.index("diff-base"))
            self.assertNotIn("continue-on-error", steps[VERIFY])
            for event in EVENTS:
                with self.subTest(workflow=name, event=event):
                    self.assertFalse(expression(guard, context(name, event)))
                    self.assertTrue(expression(guard, context(name, event, batch=True)))
                    for missing in ({"inputs.base_sha": ""}, {"inputs.head_sha": ""},
                                    {"inputs.base_sha": "", "inputs.head_sha": ""}):
                        self.assertTrue(expression(guard, context(name, event, batch=True, **missing)))

    def test_concurrency_separates_batches_and_keeps_existing_groups(self):
        def render(template, ctx):
            return re.sub(r"\$\{\{.*?\}\}", lambda match: str(expression(match[0], ctx)), template)

        for name in FIRST_JOBS:
            group = re.search(r"(?m)^  group: (.+)$", text(name))[1]
            for event, values in EVENTS.items():
                with self.subTest(workflow=name, event=event):
                    expected_tail = values.get("github.event.pull_request.number", values["github.ref"])
                    self.assertTrue(render(group, context(name, event)).endswith(f"-{expected_tail}"))
                    self.assertTrue(render(group, context(name, event, batch=True)).endswith(f"-{HEAD}"))
        ts_group = re.search(r"(?m)^  group: (.+)$", text("typescript"))[1]
        for event in BATCH_CALLERS:
            with self.subTest(workflow="typescript", event=event):
                keys = {
                    part: render(ts_group, context("typescript", event, batch=True, **{"inputs.queue_part": part}))
                    for part in ("", "unit", "heavy")
                }
                self.assertEqual(len(set(keys.values())), 3, keys)
                self.assertTrue(keys[""].endswith(f"-{HEAD}"))
                self.assertTrue(keys["unit"].endswith(f"-{HEAD}-unit"))
                self.assertTrue(keys["heavy"].endswith(f"-{HEAD}-heavy"))

    def test_batch_takes_the_merge_group_route_and_other_events_keep_theirs(self):
        places = (
            ("validate", "validate", "selection", "AO_EVENT"),
            ("typescript", "ts-selection", "queue-process-selection", "EVENT_NAME"),
            ("typescript", "typescript", "tests", "EVENT_NAME"),
        )
        for name, job_name, step, variable in places:
            env = step_env(job(name, job_name)[0][step])
            for event in EVENTS:
                with self.subTest(workflow=name, step=step, event=event):
                    self.assertEqual(expression(env[variable], context(name, event)), event)
                    self.assertEqual(expression(env[variable], context(name, event, batch=True)), "merge_group")

    def test_batch_enables_the_queue_steps_and_no_marker_or_cache_writes(self):
        """`None` marks steps that stay off even when the caller's own event would run them."""
        on = {"steps.diff-base.outputs.sha": BASE, "steps.changes.outputs.run_suite": "true",
              "steps.probe-python.outcome": "success", "needs.ts-selection.outputs.run_suite": "true",
              "needs.ts-selection.outputs.queue_process_full": "true",
              "needs.ts-unit-and-gates.outputs.process_full": "true", "needs.native-selection.outputs.run_suite": "true",
              "needs.native-selection.outputs.run_host": "true", "steps.marker-checkout.outcome": "success",
              "steps.marker-python.outcome": "success"}
        cases = (
            ("validate", "validate", "diff-base", {"pull_request", "merge_group"}, True),
            ("validate", "validate", "gate-reuse", {"merge_group"}, None),
            ("validate", "validate", "validation-key", {"pull_request"}, False),
            ("typescript", "ts-selection", "validation-source", {"merge_group"}, None),
            ("typescript", "ts-selection", "queue-process-selection", {"merge_group", "push", "workflow_dispatch", "schedule"}, True),
            ("typescript", "typescript", "validation-key", {"pull_request", "merge_group"}, None),
            ("native-engine", "native-selection", "validation-source", {"merge_group", "push"}, None),
            ("native-engine", "native-selection", "prior-host", {"merge_group"}, False),
            ("native-engine", "native-selection", "hash-node", {"merge_group", "push"}, True),
            ("native-engine", "native", "host-key", {"pull_request"}, False),
            ("native-engine", "native", "marker-checkout", {"pull_request", "merge_group"}, None),
            ("native-engine", "native", "marker-python", {"pull_request", "merge_group"}, None),
            ("native-engine", "native", "validation-key", {"pull_request", "merge_group"}, None),
        )
        for name, job_name, step, events, in_batch in cases:
            guard = condition(job(name, job_name)[0][step])
            with self.subTest(workflow=name, step=step):
                self.assertEqual({event for event in EVENTS if expression(guard, context(name, event, **on))}, events)
                callers = [event for event in EVENTS if event != "pull_request"] if in_batch is None else BATCH_CALLERS
                for event in callers:
                    self.assertEqual(bool(expression(guard, context(name, event, batch=True, **on))), bool(in_batch), event)
        save = re.search(r"actions/cache/save@.+\n        if: (.+)", text("typescript"))[1]
        native = native_cache_write()
        for name, guard, events, batch_events in (
            ("typescript", save, {"merge_group", "push", "workflow_dispatch"}, set()),
            ("native-engine", native, {"merge_group", "push"}, set(BATCH_CALLERS)),
        ):
            self.assertEqual({event for event in EVENTS if expression(guard, context(name, event))}, events)
            written = {event for event in EVENTS if expression(guard, context(name, event, batch=True))}
            self.assertEqual(written - {"push", "merge_group"}, batch_events)

    def test_native_batch_writes_caches_only_from_the_first_lane_on_main(self):
        guard = native_cache_write()

        def writes(event, batch=True, **extra):
            return bool(expression(guard, context("native-engine", event, batch=batch, **extra)))

        self.assertTrue(writes("push", batch=False))
        self.assertTrue(writes("merge_group", batch=False))
        for event, extra in (("push", {"github.ref": "refs/heads/topic"}),
                             ("merge_group", {"github.event.merge_group.base_ref": "refs/heads/topic"}),
                             ("pull_request", {}), ("workflow_dispatch", {}), ("schedule", {})):
            with self.subTest(event=event, extra=extra):
                self.assertFalse(writes(event, batch=False, **extra))
        for event in BATCH_CALLERS:
            for lane in ("", "0", "1"):
                for depth in ("", "0", "1", "2", "3", "4"):
                    with self.subTest(event=event, lane=lane, bisect_depth=depth):
                        inputs = {"github.event.inputs.lane": lane, "github.event.inputs.bisect_depth": depth}
                        self.assertEqual(writes(event, **inputs), lane != "1" and depth in ("", "0"))
            self.assertFalse(writes(event, **{"github.ref": "refs/heads/topic"}))
        self.assertFalse(writes("pull_request"))

    def test_batch_runs_queue_process_shards(self):
        _, jobs_text = text("typescript").split("\njobs:\n", 1)
        guards = dict(re.findall(r"(?ms)^  ([\w-]+):\n(?:(?!^  [\w-]+:\n).)*?^    if: ([^\n]+)$", jobs_text))
        needs = {"needs.ts-selection.outputs.run_suite": "true"}
        for event in BATCH_CALLERS:
            started = {name for name, guard in guards.items()
                       if expression(guard, context("typescript", event, batch=True, **needs))}
            self.assertEqual(started, {"ts-selection", "ts-unit-and-gates", "ts-bridge", "ts-process-queue", "typescript"})
            unit_started = {
                name for name, guard in guards.items()
                if expression(guard, context("typescript", event, batch=True, **needs, **{"inputs.queue_part": "unit"}))
            }
            self.assertEqual(unit_started, {"ts-selection", "ts-unit-and-gates"})
            heavy_started = {
                name for name, guard in guards.items()
                if expression(guard, context("typescript", event, batch=True, **needs, **{"inputs.queue_part": "heavy"}))
            }
            self.assertEqual(heavy_started, {"ts-selection", "ts-bridge", "ts-process-queue", "ts-queue-verify"})
            self.assertEqual(unit_started & heavy_started, {"ts-selection"})


@unittest.skipUnless(shutil.which("bash") and shutil.which("git"), "requires bash and git from the workflow runner")
class Scripts(unittest.TestCase):
    def setUp(self):
        self.root = Path(git_fixture(self))
        self.base = self.commit("base.txt")
        self.head = self.commit("head.txt")

    def commit(self, path, content="x\n"):
        write(self.root, path, content)
        git(self.root, "add", "-A")
        git(self.root, "commit", "-qm", path)
        return git(self.root, "rev-parse", "HEAD").strip()

    def stubs(self, *names):
        """Commands that only log their arguments."""
        folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        for name in names:
            (folder / name).write_text(f'#!/bin/sh\nprintf "%s\\n" "{name} $*" >> "{folder}/log"\n')
            (folder / name).chmod(0o755)
        return folder, {"PATH": f"{folder}:{os.environ['PATH']}"}

    def test_candidate_check_fails_closed(self):
        source = self.root / ".validation-source"
        git(self.root, "worktree", "add", "-q", "--detach", str(source), self.base)
        for name, first in FIRST_JOBS.items():
            command = script(job(name, first)[0][VERIFY])
            for base, head, event, allowed in (
                (self.base, self.head, "workflow_dispatch", True), (self.base, self.head, "schedule", True),
                (self.base, self.head, "pull_request", False), ("", "", "workflow_dispatch", False),
                ("", self.head, "workflow_dispatch", False), (self.base, "", "workflow_dispatch", False),
                (self.base[:12], self.head, "workflow_dispatch", False), ("main", self.head, "workflow_dispatch", False),
                (self.base.upper() + "0", self.head, "workflow_dispatch", False),
                (self.base + "\n", self.head, "workflow_dispatch", False),
                (self.base, self.head[:12], "workflow_dispatch", False), (self.base, "HEAD", "workflow_dispatch", False),
                (self.base, self.base, "workflow_dispatch", False), (self.base, "f" * 40, "workflow_dispatch", False),
            ):
                with self.subTest(workflow=name, base=base, head=head, event=event):
                    env = {"BATCH_BASE": base, "BATCH_HEAD": head, "GITHUB_EVENT_NAME": event, "SOURCE": "."}
                    checked = run(command, self.root, env)
                    self.assertEqual(checked.returncode, 0 if allowed else 1, checked.stdout + checked.stderr)
                    self.assertEqual("::error::" in checked.stdout, not allowed)
            if name != "validate":
                env = {"BATCH_BASE": self.base, "GITHUB_EVENT_NAME": "schedule", "SOURCE": ".validation-source"}
                self.assertEqual(run(command, self.root, env | {"BATCH_HEAD": self.base}).returncode, 0)
                self.assertEqual(run(command, self.root, env | {"BATCH_HEAD": self.head}).returncode, 1)
            if name == "typescript":
                for part, allowed in (("", True), ("unit", True), ("heavy", True), ("fast", False), ("unit\n", False)):
                    with self.subTest(queue_part=part):
                        env = {"BATCH_BASE": self.base, "BATCH_HEAD": self.head, "GITHUB_EVENT_NAME": "workflow_dispatch",
                               "SOURCE": ".", "QUEUE_PART": part}
                        checked = run(command, self.root, env)
                        self.assertEqual(checked.returncode, 0 if allowed else 1, checked.stdout + checked.stderr)

    def test_oxlint_never_compares_a_batch_with_the_previous_commit(self):
        command = script(job("typescript", "ts-unit-and-gates")[0]["oxlint"])
        engine = self.root / "engine"
        engine.mkdir(exist_ok=True)
        for batch, candidate, compared in (
            (self.base, self.base, self.base), (self.base, "", None), (self.base, self.head, None),
            ("main", "main", None), ("", "", self.base), ("", self.head, self.head),
        ):
            with self.subTest(batch=batch, candidate=candidate):
                folder, env = self.stubs("pnpm")
                checked = run(command, engine, env | {
                    "BATCH_BASE": batch, "CANDIDATE_BASE": candidate, "GITHUB_EVENT_NAME": "workflow_dispatch",
                    "GITHUB_STEP_SUMMARY": str(folder / "summary")})
                self.assertEqual(checked.returncode, 0 if compared else 1, checked.stderr)
                if compared:
                    self.assertIn(f"swarmready-config-ratchet --base {compared} ", (folder / "log").read_text())
                else:
                    self.assertFalse((folder / "log").exists())

    def test_rules_step_checks_a_batch_as_a_merge_group(self):
        step = job("validate", "validate")[0]["rules"]
        reused, computed = "steps.gate-reuse.outputs.verified", {"steps.diff-base.outputs.sha": BASE}
        for event, batch, extra, expected in (
            ("workflow_dispatch", True, {}, f"--base {BASE} --merge-group"),
            ("schedule", True, {}, f"--base {BASE} --merge-group"),
            ("merge_group", False, {reused: "true"}, f"--base {BASE} --merge-group --skip-gate-diff"),
            ("workflow_dispatch", True, {"github.base_ref": "main"}, f"--base {BASE} --merge-group"),
            ("merge_group", False, {}, f"--base {BASE} --merge-group"),
            ("pull_request", False, {}, f"--base {BASE}"), ("workflow_dispatch", False, {}, ""),
        ):
            with self.subTest(event=event, batch=batch, extra=extra):
                folder, env = self.stubs("python3", "node")
                diffed = {} if (event, batch) == ("workflow_dispatch", False) else computed
                values = context("validate", event, batch=batch, **diffed, **extra)
                env |= {key: str(expression(value, values)) for key, value in step_env(step).items()
                        if key not in ("GH_TOKEN",)}
                self.assertEqual(run(script(step), self.root, env).returncode, 0)
                rules, pins = (folder / "log").read_text().splitlines()
                self.assertEqual(rules, f"python3 -I tools/repo.py check {expected}".rstrip())
                self.assertEqual(f"--base {BASE}" in pins, bool(expected))


@unittest.skipUnless(shutil.which("bash") and shutil.which("git"), "requires bash and git from the workflow runner")
class BatchNeverReusesMarkers(unittest.TestCase):
    """A pull request's marker can match a batch it does not prove, so a batch must not probe at all."""

    def setUp(self):
        self.root = Path(git_fixture(self))
        for path in (keys.workflow_path("typescript"), keys.PRODUCER, "tools/batch_merges.py"):
            write(self.root, path, (ROOT / path).read_text(encoding="utf-8"))
        write(self.root, ".nvmrc", "26.15.0\n")
        write(self.root, "engine/" + "package.json", '{"devEngines":{"packageManager":{"version":"11.0.0"}}}')
        write(self.root, keys.OX_CONFIG, "{}")
        self.main = self.commit("trust inputs")
        self.scratch = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.scratch)

    def commit(self, message):
        git(self.root, "add", "-A")
        git(self.root, "commit", "-qm", message)
        return git(self.root, "rev-parse", "HEAD").strip()

    def pull_request(self, path, parent=None):
        git(self.root, "checkout", "-q", "--detach", parent or self.main)
        write(self.root, path, "change\n")
        return self.commit(path)

    def merge(self, base, *heads, message="land"):
        git(self.root, "checkout", "-q", "--detach", base)
        for head in heads:
            git(self.root, "merge", "-q", "--no-ff", "-m", message, head)
        return git(self.root, "rev-parse", "HEAD").strip()

    def invoke(self, command, **env):
        output = self.scratch / "output"
        output.write_text("")
        result = run(command, self.root, {
            "PATH": f"{self.scratch}:{os.environ['PATH']}", "GITHUB_OUTPUT": str(output),
            "RUNNER_TEMP": str(self.scratch), "RUNNER_OS": "Linux", "RUNNER_ARCH": "X64", "ImageOS": "ubuntu",
            "ImageVersion": "1", "GITHUB_REPOSITORY": "o/r", "GITHUB_REPOSITORY_ID": "123", "GITHUB_RUN_ATTEMPT": "1",
            **env})
        self.assertEqual(result.returncode, 0, result.stderr)
        return output.read_text().strip()

    def publish_marker(self, base, head, batch_base):
        """Compute a pull request's marker on its merge ref and serve that run from a fake `gh`."""
        merge_ref, event = self.merge(base, head, message="refs/pull/1/merge"), self.scratch / "event.json"
        event.write_text(json.dumps({"action": "opened", "pull_request": {"head": {"repo": {"id": 123}}}}))
        marker = self.invoke("python3 -I tools/validation_key.py compute typescript", GITHUB_EVENT_NAME="pull_request",
                             GITHUB_SHA=merge_ref, BASE_SHA=base, GITHUB_EVENT_PATH=str(event)).removeprefix("marker=")
        self.assertRegex(marker, r"^validation-key-[0-9a-f]{64}$")
        self.marker = marker
        now, repo_id = datetime.now(timezone.utc).isoformat(), {"id": 123}
        behind = int(batch_base != self.main)
        done = {"status": "completed", "conclusion": "success"}
        job_name, steps = keys.WORKFLOWS["typescript"]
        steps = [{"name": name, **done, "started_at": now, "completed_at": now}
                 for name in (*steps, "Check added comments", keys.UPLOAD)]
        responses = {
            f"actions/artifacts?name={marker}&per_page=20": {"artifacts": [{
                "name": marker, "expired": False, "created_at": now, "workflow_run": {
                    "id": 9, "repository_id": 123, "head_repository_id": 123, "head_sha": head}}]},
            "actions/runs/9": {"id": 9, "event": "pull_request", **done, "path": keys.workflow_path("typescript"),
                               "head_sha": head, "repository": repo_id, "head_repository": repo_id, "run_attempt": 1},
            f"compare/{batch_base}...{head}": {
                "status": "diverged" if behind else "ahead", "behind_by": behind, "base_commit": {"sha": batch_base},
                "merge_base_commit": {"sha": self.main}, "files": [{"filename": f"{ENGINE_SRC}one.ts"}]},
            "actions/runs/9/attempts/1/jobs?per_page=100": {
                "total_count": 1, "jobs": [{"name": job_name, **done, "head_sha": head, "steps": steps}]},
        }
        (self.scratch / "responses.json").write_text(json.dumps(responses))
        fake = self.scratch / "gh"
        fake.write_text(f"#!{sys.executable}\nimport json, sys\n"
                        f"served = json.load(open({str(self.scratch / 'responses.json')!r}))\n"
                        "path = sys.argv[2].removeprefix('repos/o/r/')\n"
                        "empty = {'artifacts': []} if path.startswith('actions/artifacts?') else None\n"
                        "print(json.dumps(served.get(path, empty)))\n")
        fake.chmod(0o755)

    def assert_batch_runs_in_full(self, base, head):
        """The marker matches this candidate; no caller may probe it, so the selection runs the suite."""
        queue = {"BASE_SHA": base, "GITHUB_EVENT_NAME": "merge_group", "GITHUB_SHA": head}
        self.assertEqual(self.invoke("python3 -I tools/validation_key.py compute typescript", **queue),
                         f"marker={self.marker}")
        several = git(self.root, "rev-parse", f"{head}^1").strip() != base
        self.assertEqual(self.invoke("python3 -I tools/validation_key.py probe typescript", **queue),
                         "" if several else "verified=true")
        for name, step, earlier in (
            ("validate", "gate-reuse", ()), ("typescript", "validation-source", ()),
            ("typescript", "prior-validation", ("validation-source",)),
            ("native-engine", "validation-source", ()), ("native-engine", "probe-python", ("validation-source",)),
            ("native-engine", "prior-validation", ("probe-python",)), ("native-engine", "prior-host", ("probe-python",)),
        ):
            guard = condition(job(name, FIRST_JOBS[name])[0][step])
            skipped = {f"steps.{item}.outcome": "skipped" for item in earlier}
            for event in BATCH_CALLERS:
                values = context(name, event, batch=True, **{"inputs.base_sha": base, "inputs.head_sha": head}, **skipped)
                self.assertFalse(expression(guard, values), (name, step, event))
        for name in ("typescript", "native-engine"):
            selected = self.invoke(textwrap.dedent(re.split(r"\n\n  \S", script(
                job(name, FIRST_JOBS[name])[0]["changes"]), maxsplit=1)[0]),
                PRIOR="", PRIOR_HOST="", CANDIDATE_BASE=base, GITHUB_EVENT_NAME="workflow_dispatch")
            self.assertIn("run_suite=true", selected.splitlines())

    def test_single_pull_request(self):
        one = self.pull_request(f"{ENGINE_SRC}one.ts")
        self.publish_marker(self.main, one, self.main)
        self.assert_batch_runs_in_full(self.main, self.merge(self.main, one))

    def test_second_pull_request_changes_only_docs(self):
        one, docs = self.pull_request(f"{ENGINE_SRC}one.ts"), self.pull_request("docs/note.md")
        self.publish_marker(self.main, one, self.main)
        self.assert_batch_runs_in_full(self.main, self.merge(self.main, one, docs))

    def test_stacked_engine_pull_requests(self):
        lower = self.pull_request(f"{ENGINE_SRC}one.ts")
        upper = self.pull_request(f"{ENGINE_SRC}two.ts", lower)
        self.publish_marker(lower, upper, self.main)
        self.assert_batch_runs_in_full(self.main, self.merge(self.main, lower, upper))

    def test_batch_that_cancels_its_engine_changes_still_runs_the_marker_gate(self):
        steps = job("typescript", "ts-selection")[0]
        selection = textwrap.dedent(re.split(r"\n\n  \S", script(steps["changes"]), maxsplit=1)[0])
        git(self.root, "checkout", "-q", "--detach", self.main)
        write(self.root, f"{MARKERS}0123456789abcdef", "")
        adds = self.pull_request(f"{ENGINE_SRC}one.ts", self.commit("marker"))
        git(self.root, "rm", "-q", f"{ENGINE_SRC}one.ts")
        undoes = self.commit("undo")
        docs = [self.pull_request(f"docs/{name}.md") for name in ("one", "two")]
        for heads, suite in (((adds, undoes), "true"), (docs, "false")):
            head = self.merge(self.main, *heads)
            for event in BATCH_CALLERS:
                with self.subTest(suite=suite, event=event):
                    values = context("typescript", event, batch=True, **{"inputs.base_sha": self.main,
                                                                         "inputs.head_sha": head})
                    base = expression(step_env(steps["diff-base"])["EVENT_BASE"], values)
                    self.assertEqual(base, self.main)
                    selected = self.invoke(selection, PRIOR="", CANDIDATE_BASE=base, GITHUB_EVENT_NAME=event)
                    self.assertEqual(selected.split(), [f"run_suite={suite}", "run_references=false"])

    def test_main_diverged_with_docs(self):
        one, moved = self.pull_request(f"{ENGINE_SRC}one.ts"), self.pull_request("docs/landed.md")
        self.publish_marker(self.main, one, moved)
        self.assert_batch_runs_in_full(moved, self.merge(moved, one))


class TwoEnginePullRequests(unittest.TestCase):
    """The engine-marker.ts half of this batch is in engine-marker.process.test.ts, which has its dependencies."""

    def batch(self, *markers):
        root = git_fixture(self)
        main = git(root, "rev-parse", "HEAD").strip()
        heads = []
        for index, (marker, content) in enumerate(markers):
            git(root, "checkout", "-q", "--detach", main)
            write(root, f"{ENGINE_SRC}change{index}.ts", f"export const change = {index};\n")
            write(root, MARKERS + marker, content)
            git(root, "add", "-A")
            git(root, "commit", "-qm", f"engine change {index}")
            heads.append(git(root, "rev-parse", "HEAD").strip())
        git(root, "checkout", "-q", "--detach", main)
        for head in heads:
            git(root, "merge", "-q", "--no-ff", "-m", "land", head)
        self.assertEqual(git(root, "rev-parse", "HEAD~2").strip(), main)
        lines = []
        return repo.cmd_check(root, main, out=lines.append, merge_group=True), lines

    def test_repo_rules_accept_both_markers_against_origin_main(self):
        code, lines = self.batch(("0123456789ab", ""), ("ba9876543210", ""))
        self.assertEqual(code, 0, lines)

    def test_repo_rules_reject_an_invalid_marker_from_either_pull_request(self):
        valid = ("0123456789ab", "")
        for invalid in (("not-hex", ""), ("ba9876543210", "text\n"), ("ba98", "")):
            for markers in ((valid, invalid), (invalid, valid)):
                with self.subTest(markers=markers):
                    code, lines = self.batch(*markers)
                    self.assertEqual(code, 1, lines)
                    self.assertTrue(any("guarded changes require exactly one new fragment" in line for line in lines), lines)


class CheckoutStallGuard(unittest.TestCase):
    """actions/checkout's git inherits these variables; an aborted fetch is retried and then fails the job."""

    def test_every_network_git_step_and_no_other_scope_sets_the_guard(self):
        guard = ['GIT_HTTP_LOW_SPEED_LIMIT: "1000"', 'GIT_HTTP_LOW_SPEED_TIME: "30"']
        for name, checkout_count, fetch_count in (("validate", 2, 0), ("typescript", 8, 0), ("native-engine", 6, 2)):
            with self.subTest(workflow=name):
                steps = expanded_steps(name)
                checkout = [step for step in steps if "uses: actions/checkout@" in step]
                fetch = [step for step in steps if re.search(r"\bgit (fetch|clone|pull|ls-remote)\b", step)]
                self.assertEqual((len(checkout), len(fetch)), (checkout_count, fetch_count))
                for step in checkout + fetch:
                    self.assertIn("        env:\n" + "".join(f"          {line}\n" for line in guard), step)
                # Any other GIT_* variable makes the engine defer to Python, which fails its parity tests.
                outside = text(name)
                for step in checkout + fetch:
                    outside = outside.replace(step, "")
                self.assertNotRegex(outside, r"\bGIT_\w+\s*[:=]")

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_git_aborts_a_stalled_http_transfer(self):
        listener = socket.create_server(("127.0.0.1", 0))
        listener.settimeout(0.2)
        accepted, stop = [], threading.Event()

        def stall():
            try:
                while not stop.is_set():
                    try:
                        connection, _ = listener.accept()
                    except socket.timeout:
                        continue
                    with connection:
                        accepted.append(True)
                        stop.wait(30)
            finally:
                listener.close()

        server = threading.Thread(target=stall, daemon=True)
        port = listener.getsockname()[1]
        server.start()
        try:
            env = {key: value for key, value in os.environ.items()
                   if not key.startswith("GIT_") and not key.lower().endswith("_proxy")}
            env |= {"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0",
                    "GIT_HTTP_LOW_SPEED_LIMIT": "1000", "GIT_HTTP_LOW_SPEED_TIME": "2", "LC_ALL": "C"}
            with tempfile.TemporaryDirectory() as directory:
                env["GIT_CEILING_DIRECTORIES"] = str(Path(directory).resolve().parent)
                started = time.monotonic()
                result = subprocess.run(["git", "ls-remote", f"http://127.0.0.1:{port}/repo.git"], cwd=directory,
                                        env=env, capture_output=True, text=True, timeout=20, check=False)
                elapsed = time.monotonic() - started
        finally:
            stop.set()
            server.join(timeout=5)
        self.assertFalse(server.is_alive())
        self.assertTrue(accepted)
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertLess(elapsed, 10, result.stderr)
        self.assertIn("Operation too slow. Less than 1000 bytes/sec", result.stderr)


if __name__ == "__main__":
    unittest.main()
