"""Exercise validation marker provenance, scope, and fallback."""

from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tools import validation_key as keys

NOW = datetime(2026, 12, 20, 14, 0, tzinfo=timezone.utc)
BASE = "a" * 40
HEAD = "b" * 40
PR = "c" * 40
KEY = "d" * 64
MARKER = f"validation-key-{KEY}"
REPO = 123
RUN = 456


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
            "status": "ahead", "behind_by": 0, "merge_base_commit": {"sha": BASE}, "files": [{"filename": "change"}],
        }
        job, steps = keys.WORKFLOWS[workflow]
        self.steps = [self.step(name) for name in (*steps, keys.UPLOAD)]
        if source == "pull_request" and workflow == "typescript":
            self.steps.append(self.step("Check added comments"))
        self.jobs = [{"name": job, "status": "completed", "conclusion": "success", "head_sha": source_head,
                      "steps": self.steps}]
        if workflow == "validate":
            self.jobs.extend({"name": name, "status": "completed", "conclusion": "success", "head_sha": source_head}
                             for name in ("validate", "Select unit shards", "Gate fuzz"))
            self.jobs.append({"name": "edited-metadata", "conclusion": "skipped"})

    def step(self, name):
        return {"name": name, "status": "completed", "conclusion": "success",
                "started_at": (NOW - timedelta(seconds=2)).isoformat(), "completed_at": NOW.isoformat()}

    def api(self, uri):
        return {
            f"actions/artifacts?name={MARKER}&per_page=20": {"artifacts": [self.artifact]},
            f"actions/runs/{RUN}": self.run,
            f"compare/{BASE}...{PR}": self.comparison,
            f"actions/runs/{RUN}/attempts/1/jobs?per_page=100": {"jobs": self.jobs, "total_count": len(self.jobs)},
        }[uri]

    def probe(self):
        return keys.probe_validation(self.api, REPO, self.workflow, self.target, HEAD, BASE, KEY, NOW)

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
            {"files": [{"filename": keys.PRODUCER}]},
            {"files": [{"filename": keys.workflow_path("typescript")}]},
            {"files": [{"filename": "renamed", "previous_filename": keys.PRODUCER}]},
        ):
            with self.subTest(change=change):
                self.fixture()
                self.comparison.update(change)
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

    def test_rejects_metadata_run_and_missing_validate_job(self):
        self.fixture("validate")
        self.jobs[-1]["conclusion"] = "success"
        self.assertFalse(self.probe())
        for index in range(1, 5):
            self.fixture("validate")
            self.jobs.pop(index)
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

    def invoke(self, mode, **env):
        with patch.dict(keys.os.environ, self.env | env, clear=True), patch.object(
            keys.sys, "argv", [keys.PRODUCER, mode, "typescript"],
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

    def test_api_failure_timeout_or_malformed_response_cannot_verify(self):
        for error in (subprocess.CalledProcessError(1, "gh"), subprocess.TimeoutExpired("gh", 4),
                      TimeoutError(), json.JSONDecodeError("json", "", 0)):
            with self.subTest(error=error), patch.object(keys, "validation_command", side_effect=error):
                self.invoke("probe", GITHUB_EVENT_NAME="merge_group")
                self.assertFalse(self.output.exists())
        with patch.object(keys, "validation_command", return_value=b'{"artifacts": []}'):
            self.invoke("probe", GITHUB_EVENT_NAME="push")
            self.assertFalse(self.output.exists())
