"""Validate the native release binary workflow contract without PyYAML."""

import json
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/native-release.yml"
NPM_WORKFLOW = ROOT / ".github/workflows/npm-publish.yml"
MANIFEST = ROOT / "engine/npm/packages.json"
UPLOAD_IF = "github.event_name == 'release' && startsWith(github.ref, 'refs/tags/v')"
USES_RE = re.compile(r"^\s*(?:-\s*)?uses\s*:\s*['\"]?([^'\"#\s]+)", re.MULTILINE)
SHA_PIN_RE = re.compile(r"@[0-9a-f]{40}$")


def check_upload_guard(text):
    before_upload, sep, upload = text.partition("\n  upload:\n")
    if not sep:
        raise AssertionError("missing upload job block")
    if "contents: write" in before_upload or "write-all" in text:
        raise AssertionError("write permissions found outside upload job")
    lines = upload.splitlines()
    if_lines = [line for line in lines if re.match(r"^    if\s*:", line)]
    if if_lines != [f"    if: {UPLOAD_IF}"]:
        raise AssertionError(f"unexpected upload if: lines: {if_lines!r}")
    if "\n    permissions:\n      contents: write\n" not in "\n" + upload:
        raise AssertionError("upload job missing contents: write permission")


class NativeReleaseWorkflow(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text(encoding="utf-8")

    def test_permissions_and_upload_guard(self):
        self.assertIn("\npermissions:\n  contents: read\n", self.text)
        check_upload_guard(self.text)

    def test_upload_guard_rejects_dry_run_override(self):
        mutated = self.text.replace(
            f"    if: {UPLOAD_IF}",
            f"    if: {UPLOAD_IF} || inputs.dry_run == false",
            1,
        )
        with self.assertRaises(AssertionError):
            check_upload_guard(mutated)

    def test_dry_run_defaults_to_true(self):
        dispatch = self.text.split("\n  workflow_dispatch:\n", 1)[1].split("\n\npermissions:\n", 1)[0]
        self.assertIn("\n      dry_run:\n", dispatch)
        self.assertIn("\n        default: true\n", dispatch + "\n")

    def test_actions_are_sha_pinned(self):
        uses = USES_RE.findall(self.text)
        self.assertEqual(len(uses), 11)
        for ref in uses:
            self.assertRegex(ref, SHA_PIN_RE)

    def test_active_targets_match_manifest(self):
        non_comment = "\n".join(
            line for line in self.text.splitlines() if not line.lstrip().startswith("#")
        )
        manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
        targets = [entry["name"].split("/", 1)[1] for entry in manifest["platforms"]]
        self.assertEqual(len(targets), 5)
        for target in targets:
            self.assertIn(target, non_comment)
        self.assertNotIn("darwin-x64", non_comment)

    def job(self, name, text=None):
        text = self.text if text is None else text
        block = text.split(f"\n  {name}:\n", 1)[1]
        return re.split(r"\n  [a-z][a-z-]*:\n", block, maxsplit=1)[0]

    def test_all_targets_build_on_linux(self):
        build = self.job("build-linux")
        self.assertIn("runs-on: ubuntu-22.04", build)
        self.assertIn("linux-arm64-musl darwin-arm64; do", build)
        self.assertIn("release-assets/agent-orchestration-darwin-arm64\n", build)
        self.assertNotIn("\n  build-macos:\n", self.text)
        self.assertIn("    needs: [build-linux]\n", self.job("package"))

    def test_macos_smoke_never_blocks_upload(self):
        smoke = self.job("smoke-macos")
        self.assertIn("    runs-on: macos-15\n", smoke)
        self.assertIn("    continue-on-error: true\n", smoke)
        self.assertIn("    timeout-minutes: 10\n", smoke)
        self.assertIn("if: ${{ !success() }}", smoke)
        self.assertIn("GITHUB_STEP_SUMMARY", smoke)
        needs = re.findall(r"^    needs: \[([^]]*)\]", self.text, re.MULTILINE)
        self.assertTrue(needs)
        self.assertFalse(any("smoke-macos" in entry for entry in needs))

    def test_npm_release_verifies_assets_before_publish(self):
        text = NPM_WORKFLOW.read_text(encoding="utf-8")
        publish = self.job("publish", text)
        download, sep, rest = publish.partition("      - name: Download and verify GitHub Release assets\n")
        self.assertTrue(sep)
        self.assertIn("vars.AO_NPM_PUBLISH == '1'", publish.splitlines()[0])
        self.assertTrue(rest.startswith("        if: github.event_name == 'release'\n"))
        step, sep, final = rest.partition("      - name: Publish and verify\n")
        self.assertTrue(sep)
        self.assertIn("sha256sum --strict -c SHA256SUMS", step)
        self.assertIn("python3 -m tools.npm_stage", step)
        self.assertIn('--release-assets "$NPM_RELEASE_ASSETS"', final)
        for ref in USES_RE.findall(text):
            self.assertRegex(ref, SHA_PIN_RE)
