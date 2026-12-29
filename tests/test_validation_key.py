"""Exercise validation marker provenance, scope, and fallback."""

from copy import deepcopy
from datetime import datetime, timedelta, timezone
import inspect
import json
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tools import validation_key as keys

NOW = datetime(2026, 12, 20, 14, 0, tzinfo=timezone.utc)
BASE = "a" * 40
HEAD = "b" * 40
PR = "c" * 40
ANCESTOR = "e" * 40
KEY = "d" * 64
MARKER = f"validation-key-{KEY}"
REPO = 123
RUN = 456
ROOT = Path(__file__).resolve().parents[1]


class Key(unittest.TestCase):
    def test_key_is_stable_and_binds_every_input(self):
        inputs = [HEAD, BASE, ["Linux", "X64", "ubuntu22", "version"], ["3.12.4", "26.15.0"],
                  b"workflow", b"producer"]
        original = keys.validation_key(*inputs)
        self.assertRegex(original, r"^[0-9a-f]{64}$")
        self.assertEqual(original, keys.validation_key(*deepcopy(inputs)))
        for index, item in enumerate(inputs):
            for value in (range(len(item)) if isinstance(item, list) else [None]):
                changed = deepcopy(inputs)
                if value is None:
                    changed[index] += b"x" if isinstance(item, bytes) else "x"
                else:
                    changed[index][value] += "x"
                self.assertNotEqual(original, keys.validation_key(*changed))

    def test_compute_reads_git_trees_and_refuses_changed_trust_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.check_output(["git", "-C", directory, *args], stderr=subprocess.PIPE).decode().strip()

            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            for name in (keys.workflow_path("validate"), keys.PRODUCER):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(name)
            git("add", ".")
            git("commit", "-qm", "base")
            base = git("rev-parse", "HEAD")
            (root / "candidate").touch()
            git("add", ".")
            git("commit", "-qm", "candidate")
            head = git("rev-parse", "HEAD")
            env = {
                "GITHUB_EVENT_NAME": "pull_request", "GITHUB_SHA": head, "RUNNER_OS": "Linux",
                "RUNNER_ARCH": "X64", "ImageOS": "ubuntu", "ImageVersion": "image",
            }

            with patch.object(keys, "validation_git", git), patch.object(keys, "validation_command", return_value=b"v22"), patch.object(
                keys, "Path", side_effect=lambda path: root / path,
            ):
                actual = keys.compute("validate", base, env)
                self.assertRegex(actual, r"^[0-9a-f]{64}$")
                self.assertEqual(actual, keys.compute("validate", base, env))
                with self.assertRaisesRegex(ValueError, "different base"):
                    keys.compute("validate", head, env)
                with self.assertRaisesRegex(ValueError, "unverified checkout"):
                    keys.compute("validate", base, env | {"GITHUB_SHA": PR})
                with self.assertRaisesRegex(ValueError, "unknown runner"):
                    keys.compute("validate", base, env | {"ImageVersion": ""})
                for changed in (keys.workflow_path("validate"), keys.PRODUCER):
                    (root / changed).write_text("changed")
                    git("commit", "-qam", "changed trust input")
                    with self.assertRaisesRegex(ValueError, "producer changed"):
                        keys.compute("validate", head, env | {"GITHUB_SHA": git("rev-parse", "HEAD")})
                    git("reset", "--hard", head)

    def test_scoped_keys_match_across_pr_queue_and_push_with_unrelated_drift(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.check_output(["git", "-C", directory, *args]).decode().strip()

            def commit(parent, path, value):
                git("checkout", "--quiet", "--detach", parent)
                write(path, value)
                git("add", ".")
                git("commit", "-qm", path)
                return git("rev-parse", "HEAD")

            def write(path, value):
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_text(value)

            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            for workflow in keys.WORKFLOWS:
                path = keys.workflow_path(workflow)
                write(path, (ROOT / path).read_text())
            write(keys.PRODUCER, "producer")
            write(".nvmrc", "26.15.0")
            write("engine/package.json", '{"devEngines":{"packageManager":{"version":"11.0.0"}}}')
            write(keys.OX_CONFIG, "{}")
            write("skills/agent-orchestration/catalog.yaml", "base")
            git("add", ".")
            git("commit", "-qm", "base")
            base = git("rev-parse", "HEAD")
            pr = commit(base, "engine/src/changed.ts", "candidate")
            drift = commit(base, "docs/unrelated.md", "drift")
            push_base = commit(drift, "changes/batch.md", "previous entry")
            queue = commit(push_base, "engine/src/changed.ts", "candidate")
            changed = commit(queue, "tests/test_projection_new.py", "new discovered suite input")
            policy = commit(queue, "docs/.eslintignore", "*.js")
            gate_base = commit(drift, "skills/agent-orchestration/catalog.yaml", "different base")
            gate_candidate = commit(gate_base, "engine/src/changed.ts", "candidate")
            git("checkout", "--quiet", "--detach", gate_candidate)
            write("skills/agent-orchestration/catalog.yaml", "base")
            git("commit", "-qam", "restore candidate catalog")
            gate_candidate = git("rev-parse", "HEAD")

            def compute(workflow, head, start, event):
                git("checkout", "--quiet", "--detach", head)
                env = {"GITHUB_SHA": head, "GITHUB_EVENT_NAME": event, "RUNNER_OS": "Linux",
                       "RUNNER_ARCH": "X64", "ImageOS": "ubuntu", "ImageVersion": "image"}
                return keys.compute(workflow, start, env)

            with patch.object(keys, "validation_git", git), patch.object(
                keys, "validation_command", return_value=b"v22",
            ), patch.object(keys, "Path", side_effect=lambda path: root / path):
                for workflow in keys.WORKFLOWS:
                    with self.subTest(workflow=workflow):
                        key = compute(workflow, pr, base, "pull_request")
                        self.assertEqual(key, compute(workflow, queue, drift, "merge_group"))
                        if workflow != "validate":
                            self.assertEqual(key, compute(workflow, queue, push_base, "push"))
                            self.assertNotEqual(key, compute(workflow, changed, drift, "merge_group"))
                        else:
                            self.assertNotEqual(key, compute(workflow, gate_candidate, gate_base, "merge_group"))
                with self.assertRaisesRegex(ValueError, "Oxlint policy inputs changed"):
                    compute("typescript", policy, drift, "merge_group")

    def test_suite_path_parser_rejects_unrecognized_commands(self):
        source = keys.SUITE_DIFF + "  'engine/' \\\n  \"$EXTRA_PATHS\"\nthen"
        with self.assertRaisesRegex(ValueError, "literal suite pathspec"):
            keys.suite_paths(source.encode())

    def test_the_typescript_key_also_binds_the_skill_files_its_references_job_reads(self):
        source = (ROOT / ".github/workflows/typescript.yml").read_bytes()
        suite = keys.suite_paths(source)
        self.assertEqual(keys.key_paths("typescript", source), (*suite, *keys.REFERENCE_PATHS))
        self.assertEqual(keys.key_paths("native-engine", source), suite)
        self.assertIn("key_paths(workflow, workflow_source)", inspect.getsource(keys.compute))
        text = source.decode()
        skipped = text.split("Engine tests read these skill files", 1)[1].split("-- ", 1)[1].splitlines()[0]
        self.assertEqual(tuple(re.findall(r"'([^']+)'", skipped)), keys.REFERENCE_PATHS)

    def test_input_digest_binds_modes_and_rejects_links_at_suite_paths(self):
        blob = "a" * 40
        paths = ("tests/fixtures/", "skills/agent-orchestration/catalog.yaml")
        path = "tests/fixtures/sample"
        self.assertNotEqual(keys.input_digest({path: f"100644 blob {blob}"}, paths),
                            keys.input_digest({path: f"100755 blob {blob}"}, paths))
        for link in (path, "tests/fixtures", "skills"):
            with self.subTest(link=link), self.assertRaisesRegex(ValueError, "not a regular Git blob"):
                keys.input_digest({link: f"120000 blob {blob}"}, paths)


class Probe(unittest.TestCase):
    def fixture(self, workflow="typescript", target="merge_group"):
        self.workflow = workflow
        self.target = target
        source, source_head = ("pull_request", PR) if target == "merge_group" else ("merge_group", HEAD)
        self.run = {
            "id": RUN, "path": keys.workflow_path(workflow), "event": source, "head_sha": source_head,
            "head_branch": "gh-readonly-queue/main/pr-1", "status": "completed", "conclusion": "success",
            "run_attempt": 1, "head_repository": {"id": REPO}, "repository": {"id": REPO},
        }
        self.artifact = {
            "name": MARKER, "expired": False, "created_at": NOW.isoformat(),
            "workflow_run": {"id": RUN, "repository_id": REPO, "head_repository_id": REPO, "head_sha": source_head},
        }
        self.comparison = {
            "status": "ahead", "behind_by": 0, "base_commit": {"sha": BASE},
            "merge_base_commit": {"sha": BASE}, "files": [{"filename": "change"}],
        }
        job, steps = keys.WORKFLOWS[workflow]
        self.steps = [self.step(name) for name in (*steps, keys.UPLOADS.get(workflow, keys.UPLOAD))]
        if source == "pull_request" and workflow == "typescript":
            self.steps.append(self.step("Check added comments"))
        if workflow == "validate":
            self.steps.append(self.step("Check prior edit reuse") | {"conclusion": "skipped"})
        self.jobs = [{"name": job, "status": "completed", "conclusion": "success", "head_sha": source_head,
                      "steps": self.steps}]
        self.jobs += [{"name": name, "status": "completed", "conclusion": "success", "head_sha": source_head,
                       "steps": [self.step(step) for step in proof]}
                      for name, proof in keys.PROOF_JOBS.get(workflow, {}).items()]

    def step(self, name):
        return {"name": name, "status": "completed", "conclusion": "success",
                "started_at": (NOW - timedelta(seconds=2)).isoformat(), "completed_at": NOW.isoformat()}

    def api(self, uri):
        return {
            f"actions/artifacts?name={MARKER}&per_page=20": {"artifacts": [self.artifact]},
            f"actions/runs/{RUN}": self.run,
            f"compare/{BASE}...{PR}": self.comparison,
            f"actions/runs/{RUN}/attempts/1/jobs?per_page=100": {"jobs": self.jobs, "total_count": len(self.jobs)},
            self.queue_query(): {"workflow_runs": []},
        }[uri]

    def queue_query(self):
        return (f"actions/workflows/{self.workflow}.yml/runs?"
                f"event=merge_group&status=success&head_sha={HEAD}&per_page=5")

    def probe(self, api=None):
        return keys.probe_validation(api or self.api, REPO, self.workflow, self.target, HEAD, BASE, KEY, NOW)

    def test_accepts_only_matching_full_runs(self):
        for workflow in keys.WORKFLOWS:
            with self.subTest(workflow=workflow):
                self.fixture(workflow)
                self.assertTrue(self.probe())
                self.comparison.update(status="identical", files=[])
                self.assertTrue(self.probe())
        for workflow in ("typescript", "native-engine"):
            with self.subTest(push=workflow):
                self.fixture(workflow, "push")
                self.assertTrue(self.probe())

    def test_rejects_run_identity_failures(self):
        for change in (
            {"id": 999}, {"path": "other"}, {"event": "push"}, {"head_sha": HEAD},
            {"head_repository": {"id": 999}}, {"repository": {"id": 999}},
            {"run_attempt": 2}, {"run_attempt": True}, {"status": "in_progress"}, {"conclusion": "failure"},
        ):
            with self.subTest(change=change):
                self.fixture()
                self.run.update(change)
                self.assertFalse(self.probe())

    def test_rejects_incomplete_or_untrusted_pr_comparison(self):
        for change in (
            {"status": "diverged"}, {"status": "behind"}, {"behind_by": 1}, {"behind_by": False},
            {"merge_base_commit": {"sha": HEAD}}, {"files": [{}] * 300}, {"files": None},
            {"base_commit": {"sha": HEAD}},
            {"files": [{"filename": keys.PRODUCER}]},
            {"files": [{"filename": keys.workflow_path("typescript")}]},
            {"files": [{"filename": "renamed", "previous_filename": keys.PRODUCER}]},
        ):
            with self.subTest(change=change):
                self.fixture()
                self.comparison.update(change)
                self.assertFalse(self.probe())

    def test_diverged_pr_requires_trusted_inputs_on_both_sides(self):
        self.fixture("validate")
        self.comparison.update(status="diverged", behind_by=2, merge_base_commit={"sha": ANCESTOR})
        with patch.object(keys, "validation_git", return_value="") as git:
            self.assertTrue(self.probe())
            git.assert_called_once_with(
                "diff", "--name-only", "--no-renames", "--ignore-submodules=none", ANCESTOR, BASE, "--",
                keys.workflow_path("validate"), keys.PRODUCER,
            )
        with patch.object(keys, "validation_git", return_value=keys.PRODUCER):
            self.assertFalse(self.probe())
        self.comparison["files"] = [{"filename": keys.PRODUCER}]
        with patch.object(keys, "validation_git", return_value=""):
            self.assertFalse(self.probe())

    def test_rejects_missing_failed_skipped_and_duplicate_jobs_or_steps(self):
        for status in ("failure", "skipped", "cancelled"):
            self.fixture()
            self.steps[0]["conclusion"] = status
            self.assertFalse(self.probe())
            self.fixture()
            self.jobs[0]["conclusion"] = status
            self.assertFalse(self.probe())
        for removed in range(len(keys.WORKFLOWS["typescript"][1]) + 2):
            self.fixture()
            self.steps.pop(removed)
            self.assertFalse(self.probe())
        self.fixture()
        self.steps.append(self.steps[0])
        self.assertFalse(self.probe())
        self.fixture()
        self.jobs.append(self.jobs[0])
        self.assertFalse(self.probe())
        self.fixture()
        self.jobs.clear()
        self.assertFalse(self.probe())

    def test_full_edited_run_can_be_reused_but_metadata_only_cannot(self):
        self.fixture("validate")
        self.steps[-1]["conclusion"] = "success"
        self.assertTrue(self.probe())
        self.steps[1]["conclusion"] = "skipped"
        self.steps[2]["conclusion"] = "skipped"
        self.assertFalse(self.probe())
        for index in range(len(keys.WORKFLOWS["validate"][1]) + 1):
            self.fixture("validate")
            self.steps.pop(index)
            self.assertFalse(self.probe())

    def test_rejects_unsigned_or_stale_marker_and_wrong_upload_window(self):
        for change in (
            {"name": "validation-key-wrong"}, {"expired": True},
            {"created_at": (NOW - timedelta(hours=2, seconds=1)).isoformat()},
            {"created_at": (NOW + timedelta(seconds=1)).isoformat()},
            {"created_at": (NOW - timedelta(minutes=5)).isoformat()},
            {"workflow_run": None}, {"workflow_run": {"id": RUN}},
        ):
            with self.subTest(change=change):
                self.fixture()
                self.artifact.update(change)
                self.assertFalse(self.probe())
        self.fixture()
        self.artifact["workflow_run"]["head_repository_id"] = 999
        self.assertFalse(self.probe())

    def test_queue_never_reuses_a_native_pr_run_that_skipped_the_suite(self):
        self.fixture("native-engine")
        self.assertTrue(self.probe())
        self.steps[-1]["conclusion"] = "skipped"
        self.assertFalse(self.probe())
        self.fixture("native-engine")
        self.assertFalse(self.probe(lambda uri: {"artifacts": []} if uri.startswith("actions/artifacts?") else self.api(uri)))

    def test_host_marker_needs_the_aggregate_upload_and_the_job_that_answered_the_rows(self):
        aggregate = {"name": "Native engine (ubuntu-22.04)", "status": "completed", "conclusion": "success",
                     "head_sha": PR, "steps": [self.step("Check native suite results"),
                                               self.step("Upload host validation marker"),
                                               self.step("Upload validation marker") | {"conclusion": "skipped"}]}
        rows = aggregate | {"name": "native-linux-must-answer",
                            "steps": [self.step("Answer must-answer rows natively")]}

        def verified(jobs):
            return keys.verified_jobs(lambda _: {"jobs": jobs, "total_count": len(jobs)}, RUN, PR, {
                keys.WORKFLOWS["native-engine-host"][0]: dict.fromkeys(
                    (*keys.WORKFLOWS["native-engine-host"][1], keys.UPLOADS["native-engine-host"]), "success"),
                **keys.PROOF_JOBS["native-engine-host"],
            })

        self.assertTrue(verified([aggregate, rows]))
        self.assertFalse(verified([aggregate]))
        self.assertFalse(verified([aggregate, rows | {"conclusion": "skipped"}]))
        workflow = (keys.Path(__file__).parents[1] / ".github/workflows/native-engine.yml").read_text()
        for name in (keys.UPLOADS["native-engine-host"], "Answer must-answer rows natively",
                     "Check native suite results"):
            self.assertIn(f"name: {name}\n", workflow)
        self.assertIn("\n  native-linux-must-answer:\n", workflow)

    def test_push_requires_exact_queue_commit_marker_and_real_build(self):
        self.fixture("native-engine", "push")
        self.artifact["workflow_run"]["head_sha"] = self.run["head_sha"] = PR
        self.assertFalse(self.probe())
        self.fixture("native-engine", "push")
        self.run["head_branch"] = "gh-readonly-queue/other/pr-1"
        self.assertFalse(self.probe())
        self.fixture("native-engine", "push")
        self.steps[-1]["conclusion"] = "skipped"
        self.assertFalse(self.probe())
        self.fixture("native-engine", "push")
        self.artifact["name"] = "wrong"
        self.assertFalse(self.probe())

    def test_push_accepts_queue_reuse_only_with_proven_path_and_pr_marker(self):
        layouts = {
            "typescript": ("ts-selection", "Run pnpm test", (
                "Check vendored CI recovery", "Ratchet Oxlint configuration", "Check runtime pin",
                "Run fast gates", "Check production dependencies", "Check added comments",
            )),
            "native-engine": ("native-selection", "Check native suite results", ()),
        }
        for workflow, (selection_job, aggregate_step, skipped_steps) in layouts.items():
            with self.subTest(workflow=workflow):
                self.fixture(workflow)
                self.target = "push"
                queue_run = self.run | {"id": RUN + 1, "head_sha": HEAD, "event": "merge_group",
                                        "created_at": NOW.isoformat()}
                select_steps = [
                    self.step("Probe reusable validation"),
                    self.step("Check out full suite source") | {"conclusion": "skipped"},
                    self.step("Check whether the candidate changes suite paths"),
                ]
                aggregate_steps = [
                    self.step(aggregate_step),
                    self.step("Upload validation marker") | {"conclusion": "skipped"},
                    *(self.step(name) | {"conclusion": "skipped"} for name in skipped_steps),
                ]
                queue_job = self.jobs[0] | {"head_sha": HEAD, "steps": aggregate_steps}
                selection = queue_job | {"name": selection_job, "steps": select_steps}

                def api(uri, queue_run=queue_run, queue_job=queue_job, selection=selection):
                    if uri == self.queue_query():
                        return {"workflow_runs": [queue_run]}
                    if uri == f"actions/runs/{RUN + 1}/attempts/1/jobs?per_page=100":
                        return {"jobs": [queue_job, selection], "total_count": 2}
                    return self.api(uri)

                self.assertTrue(self.probe(api))
                for run_change in ({"head_sha": PR}, {"run_attempt": 2}, {"conclusion": "failure"},
                                   {"head_branch": "main"}, {"created_at": (NOW - timedelta(hours=3)).isoformat()},
                                   {"head_repository": {"id": 999}}):
                    with patch.dict(queue_run, run_change):
                        self.assertFalse(self.probe(api), run_change)
                for step in (*select_steps, *aggregate_steps):
                    with patch.dict(step, {"conclusion": "cancelled"}):
                        self.assertFalse(self.probe(api), step)
                with patch.dict(select_steps[1], {"conclusion": "success"}):
                    self.assertFalse(self.probe(api))
                with patch.dict(selection, {"conclusion": "skipped"}):
                    self.assertFalse(self.probe(api))
                with patch.dict(self.artifact, {"expired": True}):
                    self.assertFalse(self.probe(api))
                with patch.dict(self.steps[0], {"conclusion": "skipped"}):
                    self.assertFalse(self.probe(api))


class Command(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.output = self.root / "output"
        self.event = self.root / "event"
        self.env = {
            "RUNNER_TEMP": temporary.name, "GITHUB_OUTPUT": str(self.output), "GITHUB_EVENT_PATH": str(self.event),
            "GITHUB_REPOSITORY_ID": str(REPO), "GITHUB_REPOSITORY": "owner/repo",
            "GITHUB_EVENT_NAME": "pull_request", "GITHUB_RUN_ATTEMPT": "1", "BASE_SHA": BASE, "GITHUB_SHA": HEAD,
        }

    def invoke(self, mode, workflow="typescript", **env):
        with patch.dict(keys.os.environ, self.env | env, clear=True), patch.object(
            keys.sys, "argv", [keys.PRODUCER, mode, workflow],
        ), patch.object(keys, "compute", return_value=KEY):
            keys.main()

    def test_only_same_repository_full_pr_produces_marker(self):
        for action, repo, attempt in (("edited", REPO, "1"), ("opened", 999, "1"), ("opened", REPO, "2"),
                                      ("opened", REPO, "1")):
            with self.subTest(action=action, repo=repo, attempt=attempt):
                self.event.write_text(json.dumps({"action": action, "pull_request": {"head": {"repo": {"id": repo}}}}))
                self.invoke("compute", GITHUB_RUN_ATTEMPT=attempt)
                if action == "opened" and repo == REPO and attempt == "1":
                    self.assertEqual(self.output.read_text(), f"marker={MARKER}\n")
                    self.assertEqual((self.root / "validation-key.txt").read_text(), f"{MARKER}\n")
                else:
                    self.assertFalse(self.output.exists())

    def test_typescript_probe_never_reuses_a_run_for_a_batch_of_merged_prs(self):
        artifacts = b'{"artifacts": []}'
        for count, workflow, target, probed in (
            ("2", "typescript", "merge_group", False), ("1", "typescript", "merge_group", True),
            ("2", "native-engine", "merge_group", True), ("2", "typescript", "push", True),
        ):
            with self.subTest(count=count, workflow=workflow, target=target), \
                 patch.object(keys, "validation_git", return_value=count), \
                 patch.object(keys, "probe_validation", return_value=True) as probe, \
                 patch.object(keys, "validation_command", return_value=artifacts):
                self.output.unlink(missing_ok=True)
                self.invoke("probe", workflow, GITHUB_EVENT_NAME=target)
                self.assertEqual(probe.called, probed)
                self.assertEqual(self.output.exists(), probed)

    def test_full_edited_validate_publishes_only_with_explicit_full_path(self):
        self.event.write_text(json.dumps({"action": "edited", "pull_request": {"head": {"repo": {"id": REPO}}}}))
        self.invoke("compute", "validate")
        self.invoke("compute", "validate", METADATA_ONLY="true")
        self.assertFalse(self.output.exists())
        self.invoke("compute", "validate", METADATA_ONLY="false")
        self.assertEqual(self.output.read_text(), f"marker={MARKER}\n")

    def test_api_failure_timeout_or_malformed_response_cannot_verify(self):
        for error in (subprocess.CalledProcessError(1, "gh"), subprocess.TimeoutExpired("gh", 4),
                      TimeoutError(), json.JSONDecodeError("json", "", 0)):
            with self.subTest(error=error), patch.object(keys, "validation_command", side_effect=error):
                self.invoke("probe", GITHUB_EVENT_NAME="merge_group")
                self.assertFalse(self.output.exists())
        with patch.object(keys, "validation_command", return_value=b'{"artifacts": []}'):
            self.invoke("probe", GITHUB_EVENT_NAME="push")
            self.assertFalse(self.output.exists())
