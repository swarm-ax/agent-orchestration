"""Contract checks for .github/workflows/native-release.yml."""

import json
from pathlib import Path
import re
import subprocess
import unittest

import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "native-release.yml"
PACKAGES_PATH = REPO_ROOT / "engine" / "npm" / "packages.json"
SHA_REF_RE = re.compile(r"^[^@\s]+@[0-9a-f]{40}$")
ASSET_RE = re.compile(r"agent-orchestration-(?:linux|darwin)-[a-z0-9-]+")


def _load_workflow():
    data = yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))
    if True in data and "on" not in data:
        data["on"] = data.pop(True)
    return data


def _active_assets():
    manifest = json.loads(PACKAGES_PATH.read_text(encoding="utf-8"))
    return sorted(entry["name"].split("/", 1)[1] for entry in manifest["platforms"])


class TestNativeReleaseWorkflow(unittest.TestCase):
    def test_targets_match_packages_json_without_darwin_x64(self):
        expected = _active_assets()
        self.assertEqual(
            expected,
            [
                "agent-orchestration-darwin-arm64",
                "agent-orchestration-linux-arm64-gnu",
                "agent-orchestration-linux-arm64-musl",
                "agent-orchestration-linux-x64-gnu",
                "agent-orchestration-linux-x64-musl",
            ],
        )
        text = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertNotIn("darwin-x64", text)
        workflow = _load_workflow()
        linux_text = json.dumps(workflow["jobs"]["build-linux"])
        macos_text = json.dumps(workflow["jobs"]["build-macos"])
        for asset in expected:
            if "darwin" in asset:
                self.assertIn(asset, macos_text)
            else:
                self.assertIn(asset, linux_text)
        found = set(ASSET_RE.findall(linux_text + "\n" + macos_text))
        self.assertEqual(sorted(found), expected)

    def test_least_privilege_permissions_and_pinned_actions(self):
        workflow = _load_workflow()
        self.assertEqual(workflow.get("permissions"), {"contents": "read"})
        for job_name, job in workflow["jobs"].items():
            perms = job.get("permissions")
            if job_name == "upload":
                self.assertEqual(perms, {"contents": "write"})
            elif perms is not None:
                self.assertEqual(perms, {"contents": "read"})
            for step in job.get("steps", []):
                uses = step.get("uses")
                if uses is not None:
                    self.assertRegex(uses, SHA_REF_RE, f"unpinned action in {job_name}: {uses}")

    def test_workflow_dispatch_never_uploads_to_release(self):
        workflow = _load_workflow()
        triggers = workflow["on"]
        self.assertIn("release", triggers)
        self.assertEqual(triggers["release"].get("types"), ["published"])
        self.assertIn("workflow_dispatch", triggers)
        dry_run = triggers["workflow_dispatch"]["inputs"]["dry_run"]
        self.assertEqual(dry_run["type"], "boolean")
        self.assertIs(dry_run["default"], True)

        upload_jobs = [
            (name, job)
            for name, job in workflow["jobs"].items()
            if "gh release upload" in json.dumps(job)
        ]
        self.assertEqual([name for name, _ in upload_jobs], ["upload"])
        upload_if = upload_jobs[0][1].get("if", "")
        self.assertIn("github.event_name == 'release'", upload_if)
        self.assertIn("startsWith(github.ref, 'refs/tags/v')", upload_if)
        self.assertNotIn("workflow_dispatch", upload_if)
        self.assertNotIn("AO_NPM_PUBLISH", WORKFLOW_PATH.read_text(encoding="utf-8"))

    def test_sibling_workflows_untouched_relative_to_origin_main(self):
        result = subprocess.run(
            [
                "git",
                "diff",
                "--name-only",
                "origin/main",
                "--",
                ".github/workflows/npm-publish.yml",
                ".github/workflows/native-engine.yml",
            ],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(result.stdout.strip(), "")


if __name__ == "__main__":
    unittest.main()
