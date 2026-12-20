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
USES_RE = re.compile(r"^\s*(?:-\s*)?uses\s*:\s*(.+?)\s*$")


def _active_assets():
    manifest = json.loads(PACKAGES_PATH.read_text(encoding="utf-8"))
    return sorted(entry["name"].split("/", 1)[1] for entry in manifest["platforms"])


def _strip_yaml_comment(line):
    in_single = False
    in_double = False
    index = 0
    while index < len(line):
        ch = line[index]
        if in_single:
            if ch == "'":
                if index + 1 < len(line) and line[index + 1] == "'":
                    index += 2
                    continue
                in_single = False
        elif in_double:
            if ch == "\\" and index + 1 < len(line):
                index += 2
                continue
            if ch == '"':
                in_double = False
        else:
            if ch == "'":
                in_single = True
            elif ch == '"':
                in_double = True
            elif ch == "#" and (index == 0 or line[index - 1].isspace()):
                return line[:index].rstrip()
        index += 1
    return line.rstrip()


def _unquote(value):
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        inner = value[1:-1]
        if value[0] == "'":
            return inner.replace("''", "'")
        return inner.replace('\\"', '"').replace("\\\\", "\\")
    return value


def _clean_lines(text):
    return [cleaned for raw in text.splitlines() if (cleaned := _strip_yaml_comment(raw)).strip()]


def _parse_flow_mapping(text):
    inner = text.strip()[1:-1].strip()
    if not inner:
        return {}
    result = {}
    for item in inner.split(","):
        if ":" not in item:
            continue
        key, value = item.split(":", 1)
        result[_unquote(key)] = _unquote(value)
    return result


def _parse_mapping_value(value, block_lines):
    value = value.strip()
    if value.startswith("{") and value.endswith("}"):
        return _parse_flow_mapping(value)
    if value:
        return _unquote(value)
    return _parse_kv_block(block_lines)


def _child_block(lines, key, indent):
    prefix = " " * indent
    key_re = re.compile(rf"^{prefix}{re.escape(key)}\s*:\s*(.*)$")
    for index, line in enumerate(lines):
        match = key_re.match(line)
        if not match:
            continue
        inline = match.group(1).strip()
        children = []
        for child in lines[index + 1:]:
            child_indent = len(child) - len(child.lstrip(" "))
            if child_indent <= indent:
                break
            children.append(child)
        return inline, children
    return None, None


def _top_level_sections(text):
    sections = {}
    current = None
    for line in _clean_lines(text):
        match = re.match(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$", line)
        if match and not line.startswith(" "):
            current = match.group(1)
            inline = match.group(2).strip()
            sections[current] = (inline, [])
        elif current is not None:
            sections[current][1].append(line)
    return sections


def _parse_kv_block(lines):
    result = {}
    for line in lines:
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        result[_unquote(key)] = _unquote(value)
    return result


def _parse_jobs(lines):
    jobs = {}
    current = None
    for line in lines:
        match = re.match(r"^  ([A-Za-z0-9_-]+)\s*:\s*$", line)
        if match:
            current = match.group(1)
            jobs[current] = []
        elif current is not None:
            jobs[current].append(line)
    return jobs


def _job_permissions(job_lines):
    inline, block = _child_block(job_lines, "permissions", 4)
    if inline is None:
        return None
    return _parse_mapping_value(inline, block)


def _job_if(job_lines):
    inline, _ = _child_block(job_lines, "if", 4)
    return "" if inline is None else _unquote(inline)


class TestNativeReleaseWorkflow(unittest.TestCase):
    def _assert_workflow_contracts(self, text):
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
        cleaned_text = "\n".join(_clean_lines(text))
        self.assertNotIn("darwin-x64", cleaned_text)
        sections = _top_level_sections(text)
        self.assertEqual(_parse_mapping_value(*sections["permissions"]), {"contents": "read"})

        jobs = _parse_jobs(sections["jobs"][1])
        linux_text = "\n".join(jobs["build-linux"])
        macos_text = "\n".join(jobs["build-macos"])
        for asset in expected:
            if "darwin" in asset:
                self.assertIn(asset, macos_text)
            else:
                self.assertIn(asset, linux_text)
        found = set(ASSET_RE.findall(linux_text + "\n" + macos_text))
        self.assertEqual(sorted(found), expected)

        for job_name, job_lines in jobs.items():
            perms = _job_permissions(job_lines)
            if job_name == "upload":
                self.assertEqual(perms, {"contents": "write"})
            elif perms is not None:
                self.assertEqual(perms, {"contents": "read"})
            for line in job_lines:
                match = USES_RE.match(line)
                if match:
                    ref = _unquote(match.group(1))
                    self.assertRegex(ref, SHA_REF_RE, f"unpinned action in {job_name}: {ref}")

        on_lines = sections["on"][1]
        release_inline, release_block = _child_block(on_lines, "release", 2)
        self.assertIsNotNone(release_inline)
        self.assertEqual(_parse_kv_block(release_block).get("types"), "[published]")

        dispatch_inline, dispatch_block = _child_block(on_lines, "workflow_dispatch", 2)
        self.assertIsNotNone(dispatch_inline)
        inputs_inline, inputs_block = _child_block(dispatch_block, "inputs", 4)
        self.assertIsNotNone(inputs_inline)
        dry_run_inline, dry_run_block = _child_block(inputs_block, "dry_run", 6)
        self.assertIsNotNone(dry_run_inline)
        dry_run = _parse_mapping_value(dry_run_inline, dry_run_block)
        self.assertEqual(dry_run.get("type"), "boolean")
        self.assertEqual(dry_run.get("default"), "true")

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
        self.assertNotIn("AO_NPM_PUBLISH", cleaned_text)

    def test_targets_match_packages_json_without_darwin_x64(self):
        text = WORKFLOW_PATH.read_text(encoding="utf-8")
        cleaned_text = "\n".join(_clean_lines(text))
        self.assertNotIn("darwin-x64", cleaned_text)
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
        jobs = _parse_jobs(_top_level_sections(text)["jobs"][1])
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
        self.assertEqual(_parse_mapping_value(*sections["permissions"]), {"contents": "read"})
        jobs = _parse_jobs(sections["jobs"][1])
        for job_name, job_lines in jobs.items():
            perms = _job_permissions(job_lines)
            if job_name == "upload":
                self.assertEqual(perms, {"contents": "write"})
            elif perms is not None:
                self.assertEqual(perms, {"contents": "read"})
            for line in job_lines:
                match = USES_RE.match(line)
                if match:
                    ref = _unquote(match.group(1))
                    self.assertRegex(ref, SHA_REF_RE, f"unpinned action in {job_name}: {ref}")

    def test_workflow_dispatch_never_uploads_to_release(self):
        text = WORKFLOW_PATH.read_text(encoding="utf-8")
        self._assert_workflow_contracts(text)

    def test_parser_rejects_comment_flow_spacing_and_input_bypass(self):
        base = WORKFLOW_PATH.read_text(encoding="utf-8")

        quoted_sha = base.replace(
            "uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
            'uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1" # v7.0.1',
            1,
        )
        self._assert_workflow_contracts(quoted_sha)

        mutations = [
            base.replace(
                "if: github.event_name == 'release' && startsWith(github.ref, 'refs/tags/v')",
                "if: startsWith(github.ref, 'refs/tags/v') # github.event_name == 'release'",
            ),
            base.replace(
                "    runs-on: ubuntu-22.04\n",
                "    permissions: {contents: write}\n    runs-on: ubuntu-22.04\n",
                1,
            ),
            base.replace(
                "uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
                "uses : actions/checkout@v7.0.1",
                1,
            ),
            base.replace(
                'node tooling/native-build.ts darwin-arm64 "$out/agent-orchestration-darwin-arm64"',
                'node tooling/native-build.ts darwin-arm64 "$out/native-darwin-arm64"',
            ).replace(
                'chmod 0755 "$out/agent-orchestration-darwin-arm64"',
                'chmod 0755 "$out/native-darwin-arm64"',
            ).replace(
                "path: ${{ runner.temp }}/release-assets/agent-orchestration-darwin-arm64",
                "path: ${{ runner.temp }}/release-assets/native-darwin-arm64 # agent-orchestration-darwin-arm64",
            ),
            base.replace(
                "default: true",
                "default: false\n      confirm:\n        type: boolean\n        default: true",
                1,
            ),
        ]
        for index, mutated in enumerate(mutations, start=1):
            with self.subTest(mutation=index):
                with self.assertRaises(AssertionError):
                    self._assert_workflow_contracts(mutated)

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
