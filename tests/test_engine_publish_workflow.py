"""Exercise the post-merge publication boundary without GitHub credentials."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest
import zipfile

try:
    import yaml
except ModuleNotFoundError:
    yaml = None

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/engine-publish.yml"
HASH = "a" * 64
TARGETS = "linux-x64-gnu linux-x64-musl linux-arm64-gnu linux-arm64-musl darwin-arm64".split()


class EnginePublish(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflow = WORKFLOW.read_text()
        cls.verify, cls.publish = cls.workflow.split("\n  publish:\n")

    def script(self, name):
        step = self.workflow.split(f"- name: {name}\n")[1].split("\n      - ")[0]
        return textwrap.dedent(step.split("run: |\n")[1])

    def execute(self, script, root, **env):
        merged = {
            **os.environ,
            "RUNNER_TEMP": str(root),
            "ASSETS": str(root / "engine-assets"),
            "GITHUB_ENV": str(root / "env"),
            "GITHUB_OUTPUT": str(root / "output"),
            "GITHUB_STEP_SUMMARY": str(root / "summary"),
            "SOURCE_HASH": HASH,
            "GITHUB_REPOSITORY": "example/repo",
            "GITHUB_SHA": "b" * 40,
            "GITHUB_SERVER_URL": "https://github.com",
            "GITHUB_RUN_ID": "42",
            **env,
        }
        return subprocess.run(
            ["bash", "-euo", "pipefail", "-c", script],
            env=merged,
            cwd=ROOT, capture_output=True, text=True, timeout=30,
        )

    def test_permissions_and_gate(self):
        self.assertIn("push: { branches: [main] }", self.verify)
        self.assertIn("workflow_dispatch: {}", self.verify)
        self.assertNotIn("\nconcurrency:", self.workflow)
        self.assertIn(
            '    concurrency: { group: "engine-publish-verify-${{ github.event_name }}", cancel-in-progress: false }\n',
            self.verify,
        )
        self.assertIn(
            "    concurrency: { group: engine-publish-live, cancel-in-progress: false }\n",
            self.publish,
        )
        self.assertIn("permissions: { contents: read, actions: read }", self.verify)
        self.assertNotIn(": write", self.verify)
        self.assertNotIn("gh release create", self.verify)
        self.assertNotIn("actions/attest", self.verify)
        self.assertIn("    needs: verify\n", self.publish)
        gate = (
            "needs.verify.outputs.already_published != 'true' && "
            "needs.verify.outputs.verified == 'true' && vars.ENGINE_PUBLISH_LIVE == 'true' && "
            "github.event_name == 'push' && github.ref == 'refs/heads/main'"
        )
        self.assertIn(f"    if: {gate}\n", self.publish)
        self.assertIn("permissions: { contents: write, id-token: write, attestations: write, actions: read }",
                      self.publish)
        self.assertNotIn("secrets", self.workflow)
        for action in re.findall(r"uses: (\S+)", self.workflow):
            self.assertRegex(action, r"@[0-9a-f]{40}$")

    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_yaml_concurrency_and_no_expression_injection_in_run_steps(self):
        parsed = yaml.safe_load(self.workflow)
        self.assertNotIn("concurrency", parsed)
        self.assertEqual(
            parsed["jobs"]["verify"]["concurrency"],
            {"group": "engine-publish-verify-${{ github.event_name }}", "cancel-in-progress": False},
        )
        self.assertEqual(
            parsed["jobs"]["publish"]["concurrency"],
            {"group": "engine-publish-live", "cancel-in-progress": False},
        )
        run_steps = []
        for job_name, job in parsed["jobs"].items():
            for idx, step in enumerate(job["steps"]):
                if "run" in step:
                    run_steps.append((job_name, idx, step["run"]))
                    self.assertNotIn("${{", step["run"], f"{job_name}.steps[{idx}]")
        self.assertGreaterEqual(len(run_steps), 9)
        self.assertTrue(any("worktree-setup.sh" in run for _, _, run in run_steps))

    def test_clean_stamped_build(self):
        for forbidden in ("actions/cache", "gh run download", "native-engine.yml", "continue-on-error"):
            self.assertNotIn(forbidden, self.verify)
        self.assertIn("package-manager-cache: false", self.verify)
        self.assertIn("pnpm -C engine setup:cross", self.verify)
        build = self.script("Build the five POSIX targets")
        self.assertLess(build.index('export AO_BUILD_SOURCE_HASH="$source_hash"'),
                        build.index("node tooling/native-build.ts linux-x64-gnu"))
        self.assertIn('--coverage-out "$coverage"', build)
        self.assertIn('lowered="$RUNNER_TEMP/native.lowered"', build)
        self.assertIn('--coverage-out "$coverage" --emit-lowered "$lowered"', build)
        self.assertIn("for target in " + " ".join(TARGETS[1:-1]) + "; do", build)
        self.assertIn('--skip-coverage "$coverage" --from-lowered "$lowered"', build)
        self.assertIn(
            'node tooling/native-build.ts darwin-arm64 "$ASSETS/agent-orchestration-darwin-arm64" '
            '--skip-coverage "$coverage"',
            " ".join(build.replace("\\\n", " ").split()),
        )
        self.assertIn('node tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs"', build)
        self.assertEqual(self.verify.count("if: steps.release.outputs.build == 'true'"), 5)

    def test_scriptc_cache_is_clean_and_removed_on_exit(self):
        build = self.script("Build the five POSIX targets")
        stub = """
node() {
  [[ $(printenv SCRIPTC_CACHE_DIR) == "$RUNNER_TEMP/scriptc-cache" ]] || exit 90
  if [[ $1 == tooling/native-build.ts && $2 == linux-x64-gnu ]]; then
    [[ -d $SCRIPTC_CACHE_DIR && -z $(ls -A "$SCRIPTC_CACHE_DIR") ]] || exit 91
    touch "$SCRIPTC_CACHE_DIR/build-entry" "$RUNNER_TEMP/native.lowered"
    return "$BUILD_STATUS"
  fi
  [[ -f "$SCRIPTC_CACHE_DIR/build-entry" ]]
}
"""
        for status in (0, 42):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                cache = root / "scriptc-cache"
                cache.mkdir()
                (cache / "stale").touch()
                inherited = root / "inherited"
                inherited.mkdir()
                (inherited / "keep").touch()
                result = self.execute(stub + build, root, BUILD_STATUS=str(status),
                                      SCRIPTC_CACHE_DIR=str(inherited))
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertFalse(cache.exists())
                self.assertFalse((root / "native.lowered").exists())
                self.assertTrue((inherited / "keep").is_file())

    def test_skip_and_probe_errors(self):
        self.assertIn("LIVE_PUBLISH: ${{ vars.ENGINE_PUBLISH_LIVE == 'true' }}", self.verify)
        script = """
node() {
  if [[ $1 != --input-type=module ]]; then echo "$SOURCE_HASH"
  else echo "$PREVIOUS"; return "$STATUS"; fi
}
git() {
  if [[ $1 == cat-file ]]; then [[ $COMMIT_EXISTS == true ]]; return; fi
  [[ $RELEASE == tagged && $3 == --quiet ]]
}
gh() {
  if [[ $1 == api ]]; then
    if [[ $API_STATUS != 0 ]]; then echo "gh: API error" >&2; return "$API_STATUS"; fi
    echo "$LAST_VERIFIED_SHA"; return 0
  fi
  if [[ $RELEASE == present ]]; then return 0; fi
  if [[ $RELEASE == tagged ]]; then echo "release not found"; return 1; fi
  echo "$RELEASE"; return 1
}
""" + self.script("Check content identity")
        verified = "c" * 40
        missing = "release not found"
        for live, event, sha, commit_exists, api_status, previous, release, status, expected in (
            ("", "push", verified, "true", 0, HASH, missing, 0, "verified=false"),
            ("false", "push", verified, "true", 0, HASH, missing, 0, "verified=false"),
            ("true", "push", verified, "true", 0, HASH, missing, 0, "build=true"),
            ("true", "push", verified, "true", 0, HASH, "tagged", 0, None),
            ("true", "push", verified, "true", 0, HASH, "present", 0, "already_published=true"),
            # Three-push sequence: A (verified) -> B (superseded engine) -> C (docs with B's hash != A's hash)
            ("", "push", verified, "true", 0, "d" * 64, missing, 0, "build=true"),
            ("", "workflow_dispatch", verified, "true", 0, HASH, missing, 0, "build=true"),
            ("", "push", "", "true", 0, HASH, missing, 0, "build=true"),
            ("", "push", verified, "false", 0, HASH, missing, 0, "build=true"),
            ("", "push", verified, "true", 1, HASH, missing, 0, None),
            ("", "push", verified, "true", 0, HASH, "tagged", 0, None),
            ("", "push", verified, "true", 0, HASH, "present", 0, "already_published=true"),
            ("", "push", verified, "true", 0, HASH, "network error", 0, None),
            ("", "push", verified, "true", 0, HASH, missing, 1, None),
        ):
            with self.subTest(live=live, event=event, sha=sha, api_status=api_status, release=release, expected=expected), \
                    tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                result = self.execute(
                    script, root, LIVE_PUBLISH=live, GITHUB_EVENT_NAME=event, LAST_VERIFIED_SHA=sha,
                    COMMIT_EXISTS=commit_exists, API_STATUS=str(api_status), PREVIOUS=previous,
                    STATUS=str(status), RELEASE=release,
                )
                self.assertEqual(result.returncode == 0, expected is not None, result.stderr)
                if expected is None and release == "tagged":
                    self.assertIn("Tag exists without a matching release:", result.stderr)
                elif expected:
                    output = (root / "output").read_text()
                    self.assertIn(expected, output)
                    if expected != "build=true":
                        self.assertNotIn("build=true", output)
                        self.assertTrue((root / "summary").read_text())

    def test_immutable_attested_release(self):
        self.assertIn('gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag"', self.publish)
        self.assertIn('gh release view "$tag"', self.publish)
        self.assertEqual(self.publish.count("if: steps.recheck.outputs.already_published == 'false'"), 4)
        self.assertIn("actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8", self.publish)
        self.assertIn("subject-path: ${{ runner.temp }}/engine-assets/*", self.publish)
        self.assertLess(self.publish.index("Verified assets changed"), self.publish.index("Verified manifest metadata mismatch"))
        self.assertLess(self.publish.index("Verified manifest metadata mismatch"), self.publish.index("attest-build"))
        self.assertLess(self.publish.index("attest-build"), self.publish.index("gh release create"))
        self.assertIn('--target "$GITHUB_SHA" --latest=false', self.publish)
        self.assertNotIn("--clobber", self.workflow)
        self.assertNotIn("gh release delete", self.workflow)

    def test_identity_attestation(self):
        pin = "- uses: actions/attest@508db95dd578ae2727ebd6217d5ba78e4fbda05d # v4.2.1\n"
        self.assertEqual(self.publish.count(pin), 1)
        step = self.publish.split(pin)[1].split("\n      - ")[0]
        predicate = "https://github.com/swarm-ax/agent-orchestration/engine-identity/v1"
        self.assertEqual(
            textwrap.dedent(step),
            textwrap.dedent(f"""\
                if: steps.recheck.outputs.already_published == 'false'
                with:
                  subject-name: engine-identity
                  subject-digest: sha256:${{{{ needs.verify.outputs.identity }}}}
                  predicate-type: {predicate}
                  predicate-path: ${{{{ runner.temp }}}}/engine-assets/manifest.json"""),
        )
        self.assertIn("identity: ${{ steps.assets.outputs.identity }}", self.verify)
        self.assertIn("IDENTITY: ${{ needs.verify.outputs.identity }}", self.publish)
        self.assertLess(self.publish.index("Verified manifest metadata mismatch"), self.publish.index(pin))
        self.assertLess(self.publish.index(pin), self.publish.index("gh release create"))

    def test_publish_recheck_validates_hash_tag_and_release(self):
        script = """
gh() {
  if [[ $1 == api ]]; then
    if [[ $TAG_STATE == exists ]]; then echo '{"ref":"refs/tags/ok"}'; return 0; fi
    if [[ $TAG_STATE == missing ]]; then echo "gh: Not Found (HTTP 404)" >&2; return 1; fi
    echo "gh: Internal Server Error (HTTP 500)" >&2; return 1
  fi
  if [[ $RELEASE_STATE == exists ]]; then return 0; fi
  echo "$RELEASE_STATE"; return 1
}
""" + self.script("Recheck the release before publication")
        for source_hash, tag_state, release_state, expected in (
            (HASH, "missing", "release not found", "already_published=false"),
            (HASH, "exists", "release not found", None),
            (HASH, "exists", "exists", "already_published=true"),
            (HASH, "missing", "exists", "already_published=true"),
            (HASH, "error", "release not found", None),
            (HASH, "missing", "network error", None),
            ("not-a-hash", "missing", "release not found", None),
            ("A" * 64, "missing", "release not found", None),
            (HASH + "/extra", "missing", "release not found", None),
            ("", "missing", "release not found", None),
        ):
            with self.subTest(source_hash=source_hash, tag_state=tag_state, release_state=release_state), \
                    tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                result = self.execute(
                    script, root, SOURCE_HASH=source_hash, TAG_STATE=tag_state, RELEASE_STATE=release_state,
                )
                self.assertEqual(result.returncode == 0, expected is not None, result.stderr)
                if expected is None and tag_state == "exists" and release_state == "release not found":
                    self.assertIn("Tag exists without a matching release:", result.stderr)
                elif expected:
                    self.assertIn(expected, (root / "output").read_text())

    @unittest.skipUnless(shutil.which("jq") and shutil.which("node"), "requires jq and Node")
    def test_identity_and_smoke(self):
        script = self.script("Verify executable identities and smoke-test musl and Node")
        self.assertIn('env -i "$@" --self-check', script)
        self.assertIn('COMPILED_ENGINE_SOURCE_HASH=spoof AO_BUILD_SOURCE_HASH=spoof', script)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = root / "engine-assets"
            assets.mkdir()
            check = json.dumps({"schema": 2, "source_hash": HASH})
            for target in TARGETS[:2]:
                path = assets / f"agent-orchestration-{target}"
                path.write_text(f"#!/bin/sh\necho '{check}'\n")
                path.chmod(0o755)
            bundle = assets / "agent-orchestration-node.mjs"
            bundle.write_text(f"console.log('{check}')")
            smoke = """
node() {
  [[ $TMPDIR == /tmp && $1 == tooling/parity/must-native.ts && -x $2 ]]
  [[ $3 == --no-hide-source && $4 == --musl-smoke ]]
  "$2" --self-check > /dev/null
  basename "$2"
}
"""
            script = script.replace('check_identity "$ASSETS/', smoke + 'check_identity "$ASSETS/')
            result = self.execute(script, root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.splitlines()[-2:], ["agent-orchestration-linux-x64-musl", "orch-node"])
            for bad in ("console.log(process.env.AO_BUILD_SOURCE_HASH || 'clean')",
                        "console.log('{}')", f"console.log('{check.replace(HASH, 'b' * 64)}')"):
                bundle.write_text(bad)
                self.assertNotEqual(self.execute(script, root).returncode, 0)

    @unittest.skipUnless(shutil.which("node") and shutil.which("unzip") and shutil.which("jq"),
                         "requires Node, unzip, and jq")
    def test_manifest_and_verified_transfer(self):
        if int(subprocess.check_output(["node", "-p", "process.versions.node.split('.')[0]"], timeout=5)) < 24:
            self.skipTest("requires Node 24+")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = root / "engine-assets"
            assets.mkdir()
            for name in [*TARGETS, "node.mjs"]:
                (assets / f"agent-orchestration-{name}").write_text(name)
            result = self.execute(self.script("Write verified content manifest"), root)
            self.assertEqual(result.returncode, 0, result.stderr)
            manifest = json.loads((assets / "manifest.json").read_text())
            self.assertEqual(manifest["schema"], 2)
            self.assertEqual(manifest["merge_group_run_id"], "42")
            self.assertEqual(manifest["source_hash"], HASH)
            self.assertIn(json.dumps(manifest, indent=2), (root / "summary").read_text())
            output = dict(line.split("=") for line in (root / "output").read_text().splitlines())
            self.assertEqual(output["verified"], "true")
            # The same digest as `skill_identity` in the launcher, which the resolver must match.
            launcher = (ROOT / "skills/agent-orchestration/scripts/orch-launcher.sh").read_text()
            function = "skill_identity() {" + launcher.split("skill_identity() {")[1].split("\n}\n")[0]
            shell = subprocess.check_output(
                ["sh", "-c", function + '\n}\nskill=$1; skill_identity && echo "$id"', "sh",
                 str(ROOT / "skills/agent-orchestration")], text=True, timeout=30,
            ).strip()
            self.assertEqual(output["identity"], shell)
            script = 'gh() { cat fixture.zip; }\n' + self.script("Require the exact seven verified files")
            for case in ("valid", "changed", "missing", "extra"):
                dest = root / case
                dest.mkdir()
                with zipfile.ZipFile(dest / "fixture.zip", "w") as archive:
                    for path in assets.iterdir():
                        if case == "missing" and path.name == "manifest.json":
                            continue
                        archive.writestr(path.name, path.read_bytes() + (b"x" if case == "changed" else b""))
                    if case == "extra":
                        archive.writestr("other", "unexpected")
                result = self.execute(script, dest, ARTIFACT_ID="123", EXPECTED=output["digest"],
                                      IDENTITY=output["identity"])
                self.assertEqual(result.returncode == 0, case == "valid", result.stderr)

            for field, bad_value in (
                ("schema", 1),
                ("source_hash", "d" * 64),
                ("head_sha", "e" * 40),
                ("merge_group_run_id", "99"),
            ):
                with self.subTest(bad_manifest_field=field):
                    dest = root / f"bad-{field}"
                    dest.mkdir()
                    tampered = dict(manifest, **{field: bad_value})
                    tampered_bytes = (json.dumps(tampered, indent=2) + "\n").encode()
                    entries = {
                        path.name: (tampered_bytes if path.name == "manifest.json" else path.read_bytes())
                        for path in assets.iterdir()
                    }
                    with zipfile.ZipFile(dest / "fixture.zip", "w") as archive:
                        for name, data in entries.items():
                            archive.writestr(name, data)
                    ordered = ["manifest.json", *sorted(name for name in entries if name.startswith("agent-orchestration-"))]
                    lines = "".join(f"{hashlib.sha256(entries[name]).hexdigest()}  {name}\n" for name in ordered)
                    recomputed_digest = hashlib.sha256(lines.encode()).hexdigest()
                    result = self.execute(script, dest, ARTIFACT_ID="123", EXPECTED=recomputed_digest,
                                          IDENTITY=output["identity"])
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Verified manifest metadata mismatch", result.stdout + result.stderr)

            bad_hash_dir = root / "bad-source-hash"
            bad_hash_dir.mkdir()
            shutil.copy(root / "valid" / "fixture.zip", bad_hash_dir / "fixture.zip")
            result = self.execute(script, bad_hash_dir, SOURCE_HASH="not-hex", ARTIFACT_ID="123",
                                  EXPECTED=output["digest"], IDENTITY=output["identity"])
            self.assertNotEqual(result.returncode, 0)
            result = self.execute(script, bad_hash_dir, ARTIFACT_ID="123", EXPECTED=output["digest"],
                                  IDENTITY="not-hex")
            self.assertNotEqual(result.returncode, 0)
