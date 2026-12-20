"""Contract checks for .github/workflows/native-release.yml."""

import json
from pathlib import Path
import re
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "native-release.yml"
PACKAGES_PATH = REPO_ROOT / "engine" / "npm" / "packages.json"
SHA_REF_RE = re.compile(r"^[^@\s]+@[0-9a-f]{40}$")
ASSET_RE = re.compile(r"agent-orchestration-(?:linux|darwin)-[a-z0-9-]+")
USES_RE = re.compile(r"^\s*(?:-\s*)?uses:\s*([^\s#]+)")


def _active_assets():
    manifest = json.loads(PACKAGES_PATH.read_text(encoding="utf-8"))
    return sorted(entry["name"].split("/", 1)[1] for entry in manifest["platforms"])


def _top_level_sections(text):
    sections = {}
    current = None
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line.startswith(" ") and line.endswith(":"):
            current = line[:-1].strip()
            sections[current] = []
        elif current is not None:
            sections[current].append(line)
    return sections


def _parse_kv_block(lines):
    result = {}
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        result[key.strip()] = value.strip()
    return result


def _parse_jobs(lines):
    jobs = {}
    current = None
    for line in lines:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if match:
            current = match.group(1)
            jobs[current] = []
        elif current is not None:
            jobs[current].append(line)
    return jobs


def _job_permissions(job_lines):
    perms = None
    in_perms = False
    for line in job_lines:
        if re.match(r"^    permissions:\s*$", line):
            in_perms = True
            perms = {}
            continue
        if in_perms:
            if line.startswith("      "):
                stripped = line.strip()
                if stripped and not stripped.startswith("#") and ":" in stripped:
                    key, value = stripped.split(":", 1)
                    perms[key.strip()] = value.strip()
            else:
                in_perms = False
    return perms


def _job_if(job_lines):
    for line in job_lines:
        match = re.match(r"^    if:\s*(.+?)\s*$", line)
        if match:
            return match.group(1)
    return ""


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
        jobs = _parse_jobs(_top_level_sections(text)["jobs"])
        linux_text = "\n".join(jobs["build-linux"])
        macos_text = "\n".join(jobs["build-macos"])
        for asset in expected:
            if "darwin" in asset:
                self.assertIn(asset, macos_text)
            else:
                self.assertIn(asset, linux_text)
        found = set(ASSET_RE.findall(linux_text + "\n" + macos_text))
        self.assertEqual(sorted(found), expected)

    def test_least_privilege_permissions_and_pinned_actions(self):
        sections = _top_level_sections(WORKFLOW_PATH.read_text(encoding="utf-8"))
        self.assertEqual(_parse_kv_block(sections["permissions"]), {"contents": "read"})
        jobs = _parse_jobs(sections["jobs"])
        for job_name, job_lines in jobs.items():
            perms = _job_permissions(job_lines)
            if job_name == "upload":
                self.assertEqual(perms, {"contents": "write"})
            elif perms is not None:
                self.assertEqual(perms, {"contents": "read"})
            for line in job_lines:
                match = USES_RE.match(line)
                if match:
                    self.assertRegex(match.group(1), SHA_REF_RE, f"unpinned action in {job_name}: {match.group(1)}")

    def test_workflow_dispatch_never_uploads_to_release(self):
        text = WORKFLOW_PATH.read_text(encoding="utf-8")
        sections = _top_level_sections(text)
        on_lines = sections["on"]
        self.assertRegex("\n".join(on_lines), r"(?m)^  release:\s*$")
        self.assertRegex("\n".join(on_lines), r"(?m)^    types:\s*\[published\]\s*$")
        self.assertRegex("\n".join(on_lines), r"(?m)^  workflow_dispatch:\s*$")
        self.assertRegex("\n".join(on_lines), r"(?m)^      dry_run:\s*$")
        self.assertRegex("\n".join(on_lines), r"(?m)^        type:\s*boolean\s*$")
        self.assertRegex("\n".join(on_lines), r"(?m)^        default:\s*true\s*$")

        jobs = _parse_jobs(sections["jobs"])
        upload_jobs = [
            (name, lines)
            for name, lines in jobs.items()
            if "gh release upload" in "\n".join(lines)
        ]
        self.assertEqual([name for name, _ in upload_jobs], ["upload"])
        upload_if = _job_if(upload_jobs[0][1])
        self.assertIn("github.event_name == 'release'", upload_if)
        self.assertIn("startsWith(github.ref, 'refs/tags/v')", upload_if)
        self.assertNotIn("workflow_dispatch", upload_if)
        self.assertNotIn("AO_NPM_PUBLISH", text)

    def test_sibling_workflows_untouched_relative_to_origin_main(self):
        ref = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", "origin/main"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
        )
        if ref.returncode != 0:
            self.skipTest("origin/main is not available in this checkout")
        result = subprocess.run(
            [
                "git",
                "diff",
                "--name-only",
                "origin/main...HEAD",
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
