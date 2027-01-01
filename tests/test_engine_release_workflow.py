"""Run the steps of engine-release.yml with a fake `gh`: reuse a published engine or build it in three jobs."""

import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from tests._isolation import PROCESS_HANG_TIMEOUT

try:
    import yaml
except ModuleNotFoundError:
    yaml = None

ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / ".github/workflows/engine-release.yml").read_text(encoding="utf-8")
BUILDER = (ROOT / ".github/workflows/engine-build.yml").read_text(encoding="utf-8")
HASH = "a" * 64
TAG = "engine-src-" + HASH
SIGNER = "example/repo/.github/workflows/engine-publish.yml"
TARGETS = "linux-x64-gnu linux-x64-musl linux-arm64-gnu linux-arm64-musl darwin-arm64".split()
BINARIES = ["agent-orchestration-" + name for name in (*TARGETS, "node.mjs")]
LEGS = {"linux-x64": [BINARIES[0], BINARIES[1], BINARIES[5]], "linux-arm64": BINARIES[2:4], "darwin-arm64": BINARIES[4:5]}
FAKE_GH = r'''#!/bin/bash
printf '%s\n' "$*" >> "$FAKE/calls"
out=; name=; prev=
for arg in "$@"; do
  case "$prev" in --dir) out=$arg ;; --name) name=$arg ;; esac
  prev=$arg
done
case "$1 $2" in
  "api repos/example/repo/git/matching-refs/tags/"*) cat "$FAKE/tags" ;;
  "api repos/example/repo/actions/artifacts/7/zip") cat "$FAKE/assets.zip" ;;
  "release view") cat "$FAKE/view"; exit "$(cat "$FAKE/view-rc")" ;;
  "release download") mkdir -p "$out"; cp "$FAKE"/release/* "$out" ;;
  "run download") cp "$FAKE/$name"/* "$out" ;;
  "attestation verify") [ "$3" != "$(cat "$FAKE/unsigned" 2>/dev/null)" ] ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac
'''


def sha(data):
    return hashlib.sha256(data).hexdigest()


def sums(names):
    return base64.b64encode("".join(f"{sha(name.encode())}  {name}\n" for name in names).encode()).decode()


@unittest.skipUnless(yaml is not None and shutil.which("jq"), "requires PyYAML and jq")
class EngineRelease(unittest.TestCase):
    def setUp(self):
        self.workflow = yaml.safe_load(SOURCE)
        self.jobs = self.workflow["jobs"]
        self.builder = yaml.safe_load(BUILDER)["jobs"]
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.bin = self.root / "bin"
        self.temp = self.root / "temp"
        for directory in (self.bin, self.temp, self.root / "release"):
            directory.mkdir()
        self.tool("gh", FAKE_GH)
        self.write("tags", "1\n")
        self.write("view", "false\n")
        self.write("view-rc", "0")

    def write(self, name, text):
        (self.root / name).write_text(text)

    def tool(self, name, text):
        path = self.bin / name
        path.write_text(text)
        path.chmod(0o755)

    def step(self, job, name):
        jobs = self.builder if job == "build" else self.jobs
        return next(step for step in jobs[job]["steps"] if step.get("name") == name)

    def execute(self, job, name, **env):
        self.output = self.root / "output"
        self.output.write_text("")
        base = {
            "PATH": f"{self.bin}:{os.environ['PATH']}", "HOME": str(self.root), "FAKE": str(self.root),
            "RUNNER_TEMP": str(self.temp), "GITHUB_ENV": str(self.root / "env"), "GITHUB_OUTPUT": str(self.output),
            "GITHUB_STEP_SUMMARY": str(self.root / "summary"), "GITHUB_REPOSITORY": "example/repo",
            "GITHUB_RUN_ID": "42", "GITHUB_SERVER_URL": "https://github.com", "ASSETS": str(self.temp / "engine-assets"),
        }
        return subprocess.run(["bash", "-eo", "pipefail", "-c", self.step(job, name)["run"]], env={**base, **env},
                              cwd=self.root, capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT)

    def outputs(self):
        return dict(line.split("=", 1) for line in self.output.read_text().splitlines())

    def calls(self):
        path = self.root / "calls"
        return path.read_text().splitlines() if path.exists() else []

    def published(self, **changes):
        """The seven files of a valid engine-src release; `changes` replace manifest fields."""
        def asset(name):
            (self.root / "release" / name).write_text(name)
            return {"sha256": sha(name.encode())}
        manifest = {"schema": 2, "release_tag": TAG, "source_hash": HASH, "node": asset(BINARIES[5]),
                    "assets": {target: asset("agent-orchestration-" + target) for target in TARGETS}, **changes}
        self.write("release/manifest.json", json.dumps(manifest))
        return manifest

    def check(self):
        shutil.rmtree(self.temp)
        self.temp.mkdir()
        self.tool("node", f"#!/bin/sh\necho {HASH}\n")
        return self.execute("check", "Find and verify the published engine of this source")

    def refused(self, message):
        result = self.check()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(message, result.stderr + result.stdout)
        self.assertNotIn("build", self.outputs())

    def test_a_verified_release_is_reused_without_a_build(self):
        self.published()
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stderr)
        outputs = self.outputs()
        self.assertEqual((outputs["build"], outputs["source_hash"]), ("false", HASH))
        self.assertEqual(sorted(base64.b64decode(outputs["sums"]).decode().splitlines()),
                         sorted(base64.b64decode(sums(BINARIES)).decode().splitlines()))
        self.assertEqual({path.name for path in (self.temp / "engine-assets").iterdir()}, set(BINARIES))
        verified = [call for call in self.calls() if call.startswith("attestation verify")]
        self.assertEqual({call.split()[2] for call in verified}, {"manifest.json", *BINARIES})
        for call in verified:
            self.assertTrue(call.endswith(
                f"--repo example/repo --source-ref refs/heads/main --signer-workflow {SIGNER}"), call)
        self.assertEqual(self.jobs["build"]["if"], "needs.check.outputs.build == 'true'")

    def test_only_an_absent_tag_and_release_lead_to_a_build(self):
        self.write("view", "release not found\n")
        self.write("view-rc", "1")
        self.refused("the tag exists without a release")
        self.write("tags", "0\n")
        self.assertEqual(self.check().returncode, 0)
        self.assertEqual(self.outputs(), {"source_hash": HASH, "build": "true"})
        self.assertNotIn("release download", "\n".join(self.calls()))
        self.write("view", "HTTP 502\n")
        self.refused("HTTP 502")

    def test_an_invalid_or_partial_release_stops_the_run(self):
        self.published()
        self.write("view", "true\n")
        self.refused("the release is a draft")
        self.write("view", "false\n")
        for name in ("manifest.json", BINARIES[3]):
            self.write("unsigned", name + "\n")
            self.refused(f"the provenance of {name} does not verify")
        (self.root / "unsigned").unlink()
        self.write("release/" + BINARIES[4], "tampered")
        self.refused("a file differs from its SHA-256")
        self.published()
        self.write("release/extra", "")
        self.refused("exactly the seven expected files")
        (self.root / "release/extra").unlink()
        (self.root / "release" / BINARIES[0]).unlink()
        self.refused("exactly the seven expected files")
        for changes in ({"schema": 1}, {"source_hash": "b" * 64}, {"release_tag": "engine-src-" + "b" * 64}):
            self.published(**changes)
            self.refused("manifest.json describes another engine")
        assets = self.published()["assets"]
        self.published(assets={target: assets[target] for target in TARGETS[:4]})
        self.refused("manifest.json lists other files")

    def test_three_legs_share_lowered_input_only_on_linux(self):
        self.assertEqual(self.jobs["build"]["uses"], "./.github/workflows/engine-build.yml")
        self.assertEqual(self.jobs["build"]["with"], {
            "sha": "${{ needs.check.outputs.sha }}", "source_hash": "${{ needs.check.outputs.source_hash }}",
            "manifest": False, "restore_cache": False})
        restore, = [step for step in self.builder["build"]["steps"]
                    if step.get("uses", "").startswith("actions/cache/restore@")]
        self.assertEqual(restore["if"], "inputs.restore_cache")
        build = self.builder["build"]
        self.assertEqual(build["strategy"]["matrix"], {"build": list(LEGS)})
        self.tool("node", '#!/bin/bash\n[ -d "$SCRIPTC_CACHE_DIR" ] || exit 8\n'
                          '[ "$AO_BUILD_SOURCE_HASH" = "$SOURCE_HASH" ] || exit 7\n'
                          'printf "%s\\n" "$*" >> "$FAKE/node-calls"\n'
                          'while [ $# -gt 0 ]; do case "$1" in --emit-lowered) touch "$2" ;;\n'
                          '  --from-lowered) [ -f "$2" ] || exit 6 ;; esac; shift; done\n')
        (self.root / "engine").mkdir()
        for leg, files in LEGS.items():
            with self.subTest(leg):
                shutil.rmtree(self.temp)
                self.temp.mkdir()
                self.write("node-calls", "")
                stale = self.temp / "scriptc-cache"
                stale.mkdir()
                result = self.execute("build", "Build the targets of this leg", BUILD=leg, SOURCE_HASH=HASH)
                self.assertEqual(result.returncode, 0, result.stderr)
                calls = (self.root / "node-calls").read_text().splitlines()
                self.assertEqual([Path(next(word for word in call.split() if "/agent-orchestration-" in word)).name
                                  for call in calls], files)
                linux = leg != "darwin-arm64"
                self.assertEqual([("--emit-lowered" in call, "--from-lowered" in call) for call in calls[:2]],
                                 [(True, False), (False, True)] if linux else [(False, False)])
                self.assertFalse((self.temp / "native.lowered").exists())
                self.assertFalse(stale.exists())
        self.assertNotEqual(self.execute("build", "Build the targets of this leg", BUILD="other",
                                         SOURCE_HASH=HASH, RUNNER_TEMP=str(self.root)).returncode, 0)
        smoke = self.step("build", "Verify executable identities and smoke-test musl and Node")
        self.assertEqual(smoke["if"], "matrix.build == 'linux-x64'")
        self.assertIn("--no-hide-source --musl-smoke", smoke["run"])

    def collect(self, **env):
        shutil.rmtree(self.temp)
        self.temp.mkdir()
        empty = {"PUBLISHED": "", "LINUX_X64": "", "LINUX_ARM64": "", "DARWIN_ARM64": ""}
        return self.execute("assemble", "Collect the six verified files", **{**empty, "VERSION": "1.2.3", **env})

    def test_assemble_takes_either_way_and_checks_every_sum(self):
        built = {leg.upper().replace("-", "_"): sums(files) for leg, files in LEGS.items()}
        for leg, files in {**LEGS, "published": BINARIES}.items():
            (self.root / f"engine-build-{leg}").mkdir()
            for name in files:
                self.write(f"engine-build-{leg}/{name}", name)
        for env in (built, {"PUBLISHED": sums(BINARIES)}):
            result = self.collect(**env)
            self.assertEqual(result.returncode, 0, result.stderr)
            collected = self.temp / "release/engine-v1.2.3"
            self.assertEqual({path.name for path in collected.iterdir()}, set(BINARIES))
        self.assertNotEqual(self.collect(**{**built, "LINUX_ARM64": ""}).returncode, 0)
        self.write("engine-build-linux-arm64/" + BINARIES[2], "tampered")
        self.assertNotEqual(self.collect(**built).returncode, 0)

    def test_release_takes_only_the_files_that_assemble_digested(self):
        names = ["manifest.json", "engine.txt", *BINARIES]
        listing = "".join(f"{sha(name.encode())}  {name}\n" for name in [*names[:2], *sorted(BINARIES)])
        expected = sha(listing.encode())
        self.assertIn("sha256sum manifest.json engine.txt agent-orchestration-* | sha256sum",
                      self.step("assemble", "Write manifest.json and engine.txt")["run"])

        def verify(files):
            shutil.rmtree(self.temp)
            self.temp.mkdir()
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w") as archive:
                for name, text in files.items():
                    archive.writestr(name, text)
            (self.root / "assets.zip").write_bytes(buffer.getvalue())
            return self.execute("release", "Require the exact files that assemble checked", ARTIFACT_ID="7",
                                EXPECTED=expected, LC_ALL="C").returncode

        good = {name: name for name in names}
        self.assertEqual(verify(good), 0)
        self.assertNotEqual(verify({**good, "engine.txt": "tampered"}), 0)
        self.assertNotEqual(verify({**good, "extra": ""}), 0)
        self.assertNotEqual(verify({name: name for name in names[1:]}), 0)

    def test_jobs_after_a_skipped_build_still_run_and_never_after_a_failure(self):
        self.assertEqual({name: job.get("needs") for name, job in self.jobs.items()},
                         {"check": None, "build": "check", "assemble": ["check", "build"], "release": ["check", "assemble"]})
        self.assertEqual(
            self.jobs["assemble"]["if"],
            "${{ !cancelled() && needs.check.result == 'success' && (needs.build.result == 'success' || "
            "(needs.build.result == 'skipped' && needs.check.outputs.build == 'false')) }}")
        self.assertEqual(self.jobs["release"]["if"],
                         "${{ !cancelled() && needs.assemble.result == 'success' && github.event_name == 'push' }}")

    def test_permissions_pins_and_interpolation(self):
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        self.assertIs(self.workflow["concurrency"]["cancel-in-progress"], False)
        self.assertEqual({name: job["permissions"] for name, job in self.jobs.items()}, {
            "check": {"contents": "read", "attestations": "read"},
            "build": {"contents": "read", "actions": "read"},
            "assemble": {"contents": "read", "actions": "read"},
            "release": {"contents": "write", "id-token": "write", "attestations": "write", "actions": "read"},
        })
        for job in [*self.jobs.values(), *self.builder.values()]:
            for step in job.get("steps", []):
                self.assertNotIn("${{", step.get("run", ""))
                if "uses" in step:
                    self.assertRegex(step["uses"], r"@[0-9a-f]{40}$")
                if step.get("uses", "").startswith("actions/checkout@"):
                    self.assertIs(step["with"]["persist-credentials"], False)
        self.assertFalse(any("checkout" in step.get("uses", "") for step in self.jobs["release"]["steps"]))
        self.assertIsNone(re.search(r"uses: actions/cache|restore-keys", SOURCE))


if __name__ == "__main__":
    unittest.main()
