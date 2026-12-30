"""Exercise the post-merge publication boundary without GitHub credentials."""

import base64
import hashlib
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import textwrap
import unittest
import warnings
import zipfile

from tests._engine_publish import HASH, PREDICATE, ROOT, TARGETS, EnginePublishCase, yaml


class EnginePublish(EnginePublishCase):
    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_batches_only_restore_zig_cache(self):
        restore, save = [s for s in yaml.safe_load(self.build)["steps"] if s.get("uses", "").startswith("actions/cache")]
        self.assertTrue(restore["uses"].startswith("actions/cache/restore@"))
        self.assertTrue(save["if"].startswith("github.event_name == 'push' && github.ref == 'refs/heads/main' &&"))

    def test_clean_stamped_build(self):
        for forbidden in ("actions/cache@", "native-engine.yml", "continue-on-error", "fail-fast"):
            self.assertNotIn(forbidden, self.workflow + self.builder)
        for job in (self.verify, self.build, self.assemble, self.prebuilt):
            self.assertIn("package-manager-cache: false", job)
        self.assertIn("pnpm -C engine setup:cross", self.build)
        self.assertIn("        build: [linux-x64, linux-arm64, darwin-arm64]\n", self.build)
        script = """
node() {
  [[ $AO_BUILD_SOURCE_HASH == "$SOURCE_HASH" ]] || exit 90
  echo "${@//$RUNNER_TEMP\\//}" >> "$RUNNER_TEMP/calls"
}
""" + self.script("Build the targets of this leg")
        first = "--coverage-out native-coverage.digest --emit-lowered native.lowered"
        then = "--skip-coverage native-coverage.digest --from-lowered native.lowered"
        native = "tooling/native-build.ts {0} engine-assets/agent-orchestration-{0} {1}"
        for leg, calls in (
            ("linux-x64", [native.format("linux-x64-gnu", first), native.format("linux-x64-musl", then),
                           "tooling/build-node-bundle.ts engine-assets/agent-orchestration-node.mjs"]),
            ("linux-arm64", [native.format("linux-arm64-gnu", first), native.format("linux-arm64-musl", then)]),
            ("darwin-arm64", [native.format("darwin-arm64", "").strip()]),
            ("other", None),
        ):
            with self.subTest(leg=leg), tempfile.TemporaryDirectory() as tmp:
                result = self.execute(script, Path(tmp), BUILD=leg)
                self.assertEqual(result.returncode == 0, calls is not None, result.stderr)
                if calls:
                    self.assertEqual((Path(tmp) / "calls").read_text().splitlines(), calls)

    def test_legs_transfer_their_files_with_checksums(self):
        legs = {"linux-x64": [*TARGETS[:2], "node.mjs"], "linux-arm64": TARGETS[2:4], "darwin-arm64": TARGETS[4:]}
        download = """
gh() {
  [[ "$*" == "run download 42 --repo example/repo --name engine-build-"*" --dir $ASSETS" ]] || return 9
  cp "$RUNNER_TEMP/../${7#engine-build-}/engine-assets/"* "$ASSETS/"
}
""" + self.script("Collect the files of the three legs")
        for case in ("valid", "changed", "missing", "extra", "no checksums"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                sums = {}
                for leg, names in legs.items():
                    assets = Path(tmp) / leg / "engine-assets"
                    assets.mkdir(parents=True)
                    for name in names:
                        (assets / f"agent-orchestration-{name}").write_text(name)
                    result = self.execute(self.script("Record the checksums of this leg"), assets.parent, BUILD=leg)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    key, value = (assets.parent / "output").read_text().strip().split("=", 1)
                    self.assertIn(f"{key}: ${{{{ steps.sums.outputs.{key} }}}}\n", self.build)
                    self.assertIn(f"{key.upper()}: ${{{{ needs.build.outputs.{key} }}}}\n", self.assemble)
                    sums[key.upper()] = value
                victim = assets / "agent-orchestration-darwin-arm64"
                if case == "changed":
                    victim.write_text("other")
                elif case == "missing":
                    victim.rename(assets.parent / "gone")
                    (assets / ".keep").touch()
                elif case == "extra":
                    (assets / "other").touch()
                elif case == "no checksums":
                    sums["DARWIN_ARM64"] = ""
                root = Path(tmp) / "assemble"
                root.mkdir()
                result = self.execute(download, root, **sums)
                self.assertEqual(result.returncode == 0, case == "valid", result.stderr)

    def test_scriptc_cache_is_clean_and_removed_on_exit(self):
        build = self.script("Build the targets of this leg")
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
                                      SCRIPTC_CACHE_DIR=str(inherited), BUILD="linux-x64")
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
  if [[ $RELEASE == present ]]; then echo "${ASSET_STATE:-false 7}"; return 0; fi
  if [[ $RELEASE == tagged ]]; then echo "release not found"; return 1; fi
  echo "$RELEASE"; return 1
}
""" + self.script("Check content identity")
        verified = "c" * 40
        missing = "release not found"
        for live, event, sha, commit_exists, api_status, previous, release, status, expected in (
            ("", "push", verified, "true", 0, HASH, missing, 0, "already_published=false"),
            ("false", "push", verified, "true", 0, HASH, missing, 0, "already_published=false"),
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
                    self.assertEqual(f"source_hash={HASH}" in output, expected != "already_published=false")
                    if expected != "build=true":
                        self.assertNotIn("build=true", output)
                        self.assertTrue((root / "summary").read_text())

    def test_immutable_attested_release(self):
        self.assertIn('gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag"', self.publish)
        self.assertIn('gh release view "$tag"', self.publish)
        self.assertEqual(self.publish.count("if: steps.recheck.outputs.already_published == 'false'"), 4)
        self.assertIn("actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8", self.publish)
        self.assertIn("subject-path: ${{ runner.temp }}/engine-assets/*", self.publish)
        self.assertLess(self.prebuilt.index("Verified assets changed"), self.prebuilt.index("Verified manifest metadata mismatch"))
        self.assertLess(self.publish.index("run: *seven-files"), self.publish.index("attest-build"))
        self.assertLess(self.publish.index("attest-build"), self.publish.index("gh release create"))
        self.assertIn('--target "$TARGET_SHA" --latest=false', self.publish)
        self.assertNotIn("--clobber", self.workflow)
        self.assertNotIn("gh release delete", self.workflow)

    def test_phase_order(self):
        order = [(self.publish + self.attest).index(text) for text in (
            "- name: Recheck the release", "actions/attest-build-provenance@", "gh release create",
            "- name: Verify the manifest of the immutable release",
            "- name: Check the existing identity attestations", "uses: actions/attest@",
        )]
        self.assertEqual(order, sorted(order))

    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_only_phase_a_depends_on_a_missing_release(self):
        jobs = yaml.safe_load(self.workflow)["jobs"]
        missing = "steps.recheck.outputs.already_published == 'false'"
        self.assertEqual(
            [[(step.get("name", step.get("uses", "").split("@")[0]), step.get("if")) for step in jobs[name]["steps"]]
             for name in ("publish-release", "attest-identity")],
            [[
                ("Recheck the release before publication", None),
                *((name, missing.replace("'false'", "'true'")) for name in (
                    "Verify the release that another run published", "Download the files of that release",
                    "Require the files that its manifest declares")),
                ("Require the exact seven verified files", missing),
                ("Require the files that the manifest declares", missing),
                ("actions/attest-build-provenance", missing),
                ("Create immutable content release", missing),
            ], [
                ("Verify the manifest of the immutable release", None),
                ("Check the existing identity attestations", None),
                ("actions/attest", "steps.existing.outputs.skip_attest != 'true'"),
            ]],
        )

    def test_identity_attestation(self):
        pin = "- uses: actions/attest@508db95dd578ae2727ebd6217d5ba78e4fbda05d # v4.2.1\n"
        self.assertEqual(self.attest.count(pin), 1)
        step = re.split(r"\n      - |\n\n  \S", self.attest.split(pin)[1])[0]
        self.assertEqual(
            textwrap.dedent(step).rstrip(),
            textwrap.dedent(f"""\
                if: steps.existing.outputs.skip_attest != 'true'
                with:
                  subject-name: engine-identity
                  subject-digest: sha256:${{{{ needs.verify.outputs.skill_identity }}}}
                  predicate-type: {PREDICATE}
                  predicate-path: ${{{{ steps.manifest.outputs.path }}}}"""),
        )
        self.assertIn(f"PREDICATE_TYPE: {PREDICATE}\n", self.attest)
        self.assertIn("skill_identity: ${{ steps.identity.outputs.skill_identity }}", self.verify)
        self.assertIn("SKILL_IDENTITY: ${{ needs.verify.outputs.skill_identity }}", self.attest)

    @unittest.skipUnless(shutil.which("node"), "requires Node")
    def test_skill_identity_matches_the_launcher(self):
        if int(subprocess.check_output(["node", "-p", "process.versions.node.split('.')[0]"], timeout=5)) < 24:
            self.skipTest("requires Node 24+")
        step = self.verify.split("- name: Compute the skill identity\n")[1].split("\n      - ")[0]
        self.assertIn("if: steps.release.outputs.source_hash != ''\n", step)
        launcher = (ROOT / "skills/agent-orchestration/scripts/orch-launcher.sh").read_text()
        function = "skill_identity() {" + launcher.split("skill_identity() {")[1].split("\n}\n")[0]
        shell = subprocess.check_output(
            ["sh", "-c", function + '\n}\nskill=$1; skill_identity && echo "$id"', "sh",
             str(ROOT / "skills/agent-orchestration")], text=True, timeout=30,
        ).strip()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            result = self.execute(self.script("Compute the skill identity"), root)
            self.assertEqual(result.returncode, 0, result.stderr)
            output = dict(line.split("=", 1) for line in (root / "output").read_text().splitlines())
        self.assertEqual(output["skill_identity"], shell)
        self.assertEqual(hashlib.sha256(base64.b64decode(output["skill_identity_text"])).hexdigest(), shell)

    @unittest.skipUnless(shutil.which("jq"), "requires jq")
    def test_release_manifest_is_verified_before_reuse_and_attesting(self):
        reuse = self.verify.split("- name: Verify the existing release\n")[1].split("\n      - ")[0]
        self.assertIn("if: steps.release.outputs.already_published == 'true'\n", reuse)
        self.assertIn("run: &verify-manifest |\n", reuse)
        again = self.attest.split("- name: Verify the manifest of the immutable release\n")[1].split("\n      - ")[0]
        self.assertIn("run: *verify-manifest", again)
        script = """
gh() {
  echo "$*" >> "$RUNNER_TEMP/calls"
  if [[ $1 == release ]]; then
    [[ $DOWNLOAD == ok ]] || return 1
    printf '%s' "$RELEASE_MANIFEST" > "$RUNNER_TEMP/release-manifest/manifest.json"
  else [[ $PROVENANCE == ok ]]; fi
}
""" + self.script("Verify the existing release")
        good = {"schema": 2, "source_hash": HASH, "release_tag": f"engine-src-{HASH}"}
        for case, manifest, download, provenance in (
            ("valid", good, "ok", "ok"),
            ("missing asset", good, "fail", "ok"),
            ("untrusted", good, "ok", "fail"),
            ("schema", {**good, "schema": 1}, "ok", "ok"),
            ("source hash", {**good, "source_hash": "d" * 64}, "ok", "ok"),
            ("tag", {**good, "release_tag": "engine-src-other"}, "ok", "ok"),
        ):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                result = self.execute(script, root, RELEASE_MANIFEST=json.dumps(manifest),
                                      DOWNLOAD=download, PROVENANCE=provenance)
                self.assertEqual(result.returncode == 0, case == "valid", result.stderr)
                path = root / "release-manifest/manifest.json"
                if case != "valid":
                    self.assertFalse((root / "output").exists())
                    continue
                self.assertEqual((root / "output").read_text(), f"path={path}\n")
                self.assertEqual((root / "calls").read_text().splitlines(), [
                    f"release download engine-src-{HASH} --repo example/repo --pattern manifest.json --dir {path.parent}",
                    f"attestation verify {path} --repo example/repo "
                    "--signer-workflow example/repo/.github/workflows/engine-publish.yml --source-ref refs/heads/main",
                ])

    @unittest.skipUnless(shutil.which("jq"), "requires jq")
    def test_identity_attestation_is_idempotent_and_never_conflicts(self):
        script = """
gh() {
  if [[ $1 == api ]]; then
    [[ $* == *" --paginate "*"/attestations/sha256:$SKILL_IDENTITY -f predicate_type=$PREDICATE_TYPE "* ]] || exit 90
    case $COUNT in
      404) echo '{"message":"Not Found"}'; echo "gh: Not Found (HTTP 404)" >&2; return 1 ;;
      500) echo "gh: Internal Server Error (HTTP 500)" >&2; return 1 ;;
      "100 404") echo 100; echo "gh: Not Found (HTTP 404)" >&2; return 1 ;;
      *) printf '%s\n' $COUNT; return 0 ;;
    esac
  fi
  [[ "$1 $2 $(sha256sum < "$3")" == "attestation verify $SKILL_IDENTITY  -" ]] || exit 91
  [[ $* == *" --predicate-type $PREDICATE_TYPE --signer-workflow $GITHUB_REPOSITORY/.github/workflows/engine-publish.yml --source-ref refs/heads/main --limit 1000 "* ]] || exit 92
  [[ $FOUND != untrusted ]] || return 1
  printf '%s' "$FOUND"
}
""" + self.script("Check the existing identity attestations")
        manifest = {"schema": 2, "source_hash": HASH, "assets": {"linux-x64-gnu": {"sha256": "1" * 64, "bytes": 7}}}
        other_engine = {**manifest, "source_hash": "d" * 64}
        other_digest = {**manifest, "assets": {"linux-x64-gnu": {"sha256": "2" * 64, "bytes": 7}}}

        def found(*predicates):
            return json.dumps([{"verificationResult": {"statement": {"predicate": p}}} for p in predicates])

        text = b"1.2.3\n" + b"a" * 12 + b"\n"
        identity = hashlib.sha256(text).hexdigest()
        encoded = base64.b64encode(text).decode()
        different = "is already attested for a different engine"
        for case, count, attested, encoded_text, skip, error in (
            ("none", "0", "", encoded, "false", ""),
            ("not found", "404", "", encoded, "false", ""),
            ("same", "1", found(manifest), encoded, "true", ""),
            ("same twice", "2", found(manifest, manifest), encoded, "true", ""),
            ("other engine", "1", found(other_engine), encoded, None, different),
            ("other digest", "1", found(other_digest), encoded, None, different),
            ("mixed", "2", found(manifest, other_engine), encoded, None, different),
            ("one of two verifies", "2", found(manifest), encoded, None, "Only 1 of 2 attestations"),
            ("empty answer", "1", "[]", encoded, None, "Only 0 of 1 attestations"),
            ("two pages", "100 1", found(*[manifest] * 101), encoded, "true", ""),
            ("second page conflicts", "100 1", found(*[manifest] * 100, other_engine), encoded, None, different),
            ("second page dropped", "100 1", found(*[manifest] * 100), encoded, None, "Only 100 of 101"),
            ("second page fails", "100 404", "", encoded, None, "HTTP 404"),
            ("over the gh limit", "1000 1", found(manifest), encoded, None, "too many to verify"),
            ("no count", "", "", encoded, None, "Invalid attestation count"),
            ("untrusted", "1", "untrusted", encoded, None, "Cannot verify the existing attestations"),
            ("API error", "500", "", encoded, None, "HTTP 500"),
            ("wrong text", "0", "", base64.b64encode(b"x").decode(), None, "does not hash to"),
        ):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / "manifest.json").write_text(json.dumps(manifest, indent=2))
                result = self.execute(
                    script, root, COUNT=count, FOUND=attested, SKILL_IDENTITY=identity,
                    SKILL_IDENTITY_TEXT=encoded_text, MANIFEST=str(root / "manifest.json"), PREDICATE_TYPE=PREDICATE,
                )
                if skip is None:
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn(error, result.stderr)
                    self.assertFalse((root / "output").exists())
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual((root / "output").read_text(), f"skip_attest={skip}\n")

    def test_publish_recheck_validates_hash_tag_and_release(self):
        script = """
gh() {
  if [[ $1 == api ]]; then
    if [[ $TAG_STATE == exists ]]; then echo '{"ref":"refs/tags/ok"}'; return 0; fi
    if [[ $TAG_STATE == missing ]]; then echo "gh: Not Found (HTTP 404)" >&2; return 1; fi
    echo "gh: Internal Server Error (HTTP 500)" >&2; return 1
  fi
  if [[ $RELEASE_STATE == exists ]]; then echo "false 7"; return 0; fi
  if [[ $RELEASE_STATE == partial ]]; then echo "true 3"; return 0; fi
  echo "$RELEASE_STATE"; return 1
}
""" + self.script("Recheck the release before publication")
        for source_hash, tag_state, release_state, expected in (
            (HASH, "missing", "release not found", "already_published=false"),
            (HASH, "exists", "release not found", None),
            (HASH, "exists", "exists", "already_published=true"),
            (HASH, "missing", "exists", "already_published=true"),
            (HASH, "missing", "partial", None),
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
            result = self.execute(self.script("Write verified content manifest"), root, TARGET_SHA="f" * 40)
            self.assertEqual(result.returncode, 0, result.stderr)
            manifest = json.loads((assets / "manifest.json").read_text())
            self.assertEqual(manifest["schema"], 2)
            self.assertEqual(manifest["merge_group_run_id"], "42")
            self.assertEqual(manifest["head_sha"], "f" * 40)
            self.assertEqual(manifest["source_hash"], HASH)
            self.assertIn(json.dumps(manifest, indent=2), (root / "summary").read_text())
            output = dict(line.split("=") for line in (root / "output").read_text().splitlines())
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
                                      TARGET_SHA="f" * 40)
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
                                          TARGET_SHA="f" * 40)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Verified manifest metadata mismatch", result.stdout + result.stderr)

            bad_hash_dir = root / "bad-source-hash"
            bad_hash_dir.mkdir()
            shutil.copy(root / "valid" / "fixture.zip", bad_hash_dir / "fixture.zip")
            result = self.execute(script, bad_hash_dir, SOURCE_HASH="not-hex", ARTIFACT_ID="123",
                                  EXPECTED=output["digest"])
            self.assertNotEqual(result.returncode, 0)

            expected = sorted(path.name for path in assets.iterdir())
            link = zipfile.ZipInfo(expected[0])
            link.external_attr = (stat.S_IFLNK | 0o777) << 16
            dos_directory = zipfile.ZipInfo(expected[0])
            dos_directory.external_attr = 0x10
            for case, entries in {
                "traversal": [*expected, "../escape"],
                "absolute": [*expected, str(root / "escape")],
                "traversal in place of a file": [*expected[1:], "../" + expected[0]],
                "duplicate": [*expected, expected[0]],
                "duplicate in place of a file": [*expected[1:], expected[1]],
                "symlink": [link, *expected[1:]],
                "directory": [*expected, "sub/"],
                "DOS directory flag": [dos_directory, *expected[1:]],
            }.items():
                with self.subTest(archive=case):
                    dest = root / case
                    dest.mkdir()
                    with warnings.catch_warnings(), zipfile.ZipFile(dest / "fixture.zip", "w") as archive:
                        warnings.simplefilter("ignore")
                        for entry in entries:
                            archive.writestr(entry, b"x")
                    result = self.execute(script, dest, ARTIFACT_ID="123", EXPECTED=output["digest"])
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("exactly the seven expected regular files", result.stderr)
                    self.assertFalse((dest / "engine-assets").exists())
                    self.assertFalse((root / "escape").exists())

            declared = self.script("Require the released files that the manifest declares")
            for case in ("valid", "swapped bytes", "other tag", "other url", "other size", "missing declaration",
                         "extra node asset", "empty binary", "oversized binary", "oversized bundle",
                         "oversized manifest"):
                with self.subTest(declared=case):
                    dest = root / f"declared {case}"
                    shutil.copytree(assets, dest / "released")
                    changed = json.loads(json.dumps(manifest))
                    if case == "swapped bytes":
                        first, second = (dest / "released" / f"agent-orchestration-{name}" for name in TARGETS[:2])
                        data = first.read_bytes()
                        first.write_bytes(second.read_bytes())
                        second.write_bytes(data)
                    elif case == "other tag":
                        changed["release_tag"] = "engine-src-other"
                    elif case == "other url":
                        changed["node"]["url"] += "x"
                    elif case == "other size":
                        changed["assets"][TARGETS[0]]["bytes"] += 1
                    elif case == "missing declaration":
                        del changed["assets"][TARGETS[0]]
                    elif case == "extra node asset":
                        changed["assets"]["node.mjs"] = changed["node"]
                    elif case in ("empty binary", "oversized binary", "oversized bundle"):
                        name = "node.mjs" if case == "oversized bundle" else "darwin-arm64"
                        size = 0 if case == "empty binary" else 256 * 1024 * 1024 + 1
                        path = dest / "released" / f"agent-orchestration-{name}"
                        with path.open("wb") as file:
                            file.truncate(size)
                        declaration = changed["node"] if name == "node.mjs" else changed["assets"][name]
                        with path.open("rb") as file:
                            digest = hashlib.sha256()
                            while chunk := file.read(1 << 20):
                                digest.update(chunk)
                        declaration.update(bytes=size, sha256=digest.hexdigest())
                    elif case == "oversized manifest":
                        changed["padding"] = "x" * 65536
                    (dest / "released/manifest.json").write_text(json.dumps(changed))
                    result = self.execute(declared, dest, FILES="released")
                    self.assertEqual(result.returncode == 0, case == "valid", result.stderr)

    def test_released_files_are_verified_before_the_shortcut(self):
        names = ["Download the released files", "Require the released files that the manifest declares",
                 "Compute the skill identity", "Check the existing identity attestations"]
        order = [self.verify.index(f"- name: {name}\n") for name in names]
        self.assertEqual(order, sorted(order))
        script = """
gh() { cp "$RUNNER_TEMP"/source/* "${@: -1}/"; }
""" + self.script("Download the released files")
        files = ["manifest.json", *(f"agent-orchestration-{name}" for name in [*TARGETS, "node.mjs"])]
        for case, served in (("valid", files), ("missing", files[:-1]), ("renamed", [*files[:-1], "other"]),
                             ("extra", [*files, "other"]), ("other manifest", files)):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                for directory in ("source", "release-manifest"):
                    (root / directory).mkdir()
                for name in served:
                    (root / "source" / name).write_text(name)
                (root / "release-manifest/manifest.json").write_text(
                    "other" if case == "other manifest" else "manifest.json")
                result = self.execute(script, root)
                self.assertEqual(result.returncode == 0, case == "valid", result.stderr)

    @unittest.skipUnless(shutil.which("jq"), "requires jq")
    def test_attestation_list_must_be_an_array(self):
        script = """
gh() {
  local filter="${@: -1}" page
  for page in "$FIRST" "$SECOND"; do
    [[ -z $page ]] || jq -r "$filter" <<< "$page" || return 1
  done
}
""" + self.script("Check the existing identity attestations")
        text = b"1.2.3\n"
        empty = '{"attestations":[]}'
        for first, second, valid in (
            (empty, "", True), ("{}", "", False), ('{"attestations":null}', "", False),
            ('{"attestations":{}}', "", False), ('{"attestations":""}', "", False), (empty, "{}", False),
        ):
            with self.subTest(first=first, second=second), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                result = self.execute(
                    script, root, FIRST=first, SECOND=second, SKILL_IDENTITY=hashlib.sha256(text).hexdigest(),
                    SKILL_IDENTITY_TEXT=base64.b64encode(text).decode(), PREDICATE_TYPE=PREDICATE,
                )
                self.assertEqual(result.returncode == 0, valid, result.stderr)
                self.assertEqual((root / "output").exists(), valid)


MAIN_SHA, CANDIDATE = "d" * 40, "c" * 40
BATCH = "refs/heads/land/batch-n1"
ATTEMPT_URL = "https://github.com/example/repo/actions/runs/7/attempts/2"


def record(batch=BATCH, artifact="", digest=""):
    return "ao-producer-v1 " + hashlib.sha256(f"{batch}\n{artifact}\n{digest}\n".encode()).hexdigest()


VERIFIED = {"context": "ao-land-verified", "state": "success",
            "creator": {"login": "github-actions[bot]", "id": 41898282, "type": "Bot"},
            "avatar_url": "https://avatars.githubusercontent.com/in/15368?v=4"}
CERTIFIED = {"context": "ao-land-certified", "state": "success", "avatar_url": "",
             "creator": {"login": "swarm-ax-land-queue[bot]", "id": 374851420, "type": "Bot"},
             "description": record(), "target_url": ATTEMPT_URL}
LAND_RUN = {"path": ".github/workflows/land-queue.yml", "head_branch": "main", "event": "workflow_dispatch",
            "run_attempt": 2}
JOBS = [{"name": name, "conclusion": "success"} for name in (
    "validate / validate", "typescript / typescript", "native-engine / native", "engine-build / engine-assemble")]


@unittest.skipUnless(shutil.which("jq"), "requires jq")
class PrebuiltGuards(EnginePublishCase):
    def resolve(self, **changes):
        case = {"ref": CANDIDATE, "compare": "ahead", "batch": BATCH, "run": LAND_RUN, "type": "commit",
                "jobs": JOBS, "statuses": [VERIFIED, CERTIFIED], **changes}
        script = """
gh() {
  case $* in
    *"/git/ref/heads/main "*) echo "$MAIN" ;;
    *"/compare/$MAIN...$REF?per_page=1 "*) echo "$COMPARE" ;;
    *"/git/matching-refs/heads/land/batch- "*) jq -r "${@: -1}" <<< "$REFS" ;;
    *"/actions/runs/7/attempts/2/jobs?"*) jq -c '.[]' <<< "$JOBS" ;;
    *"/actions/runs/7") echo "$RUN" ;;
    *"/commits/$REF/statuses?"*) jq -c '.[]' <<< "$STATUSES" ;;
    *) return 9 ;;
  esac
}
""" + self.script("Resolve the commit to verify")
        with tempfile.TemporaryDirectory() as tmp:
            env = {"GITHUB_EVENT_NAME": "workflow_dispatch", "LAND_RUN_ID": "7", "MAIN": MAIN_SHA,
                   "REF": case["ref"], "COMPARE": case["compare"],
                   "REFS": json.dumps([{"ref": case["batch"],
                                        "object": {"sha": case["ref"], "type": case["type"]}}] if case["batch"] else []),
                   "RUN": json.dumps(case["run"]), "JOBS": json.dumps(case["jobs"]),
                   "STATUSES": json.dumps(case["statuses"])}
            env.update(case.get("env", {}))
            result = self.execute(script, Path(tmp), **env)
            output = Path(tmp) / "output"
            return result, output.read_text() if output.exists() else ""

    def test_candidate_passes_every_guard(self):
        for jobs, run in ((JOBS, LAND_RUN), ([*JOBS, {"name": "typescript / skipped", "conclusion": "skipped"}],
                                             {**LAND_RUN, "event": "schedule"})):
            result, output = self.resolve(jobs=jobs, run=run)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(output, f"run_attempt=2\nmain_sha={MAIN_SHA}\nsha={CANDIDATE}\n")
        artifact = {"PREBUILT_ARTIFACT": "9", "PREBUILT_DIGEST": "a" * 64}
        certified = {**CERTIFIED, "context": "AO-Land-Certified",
                     "description": record(artifact="9", digest="a" * 64)}
        result, _ = self.resolve(statuses=[certified, VERIFIED], env={**artifact, "REQUEST_ID": "n1-2.a:b_c"})
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_every_guard_fails_closed(self):
        failed = [*JOBS, {"name": "native-engine / other", "conclusion": "failure"}]
        running = [*JOBS, {"name": "validate / other", "conclusion": None}]
        for case, changes in {
            "push event": {"env": {"GITHUB_EVENT_NAME": "push"}},
            "branch dispatch": {"env": {"GITHUB_REF": "refs/heads/x"}},
            "no run id": {"env": {"LAND_RUN_ID": "", "PREBUILT_DIGEST": "a" * 64}},
            "run id text": {"env": {"LAND_RUN_ID": "7;id"}},
            "branch name ref": {"ref": "main"},
            "identical": {"compare": "identical"}, "diverged": {"compare": "diverged"},
            "no batch branch": {"batch": ""},
            "other workflow": {"run": {**LAND_RUN, "path": ".github/workflows/validate.yml"}},
            "run of a branch": {"run": {**LAND_RUN, "head_branch": "x"}},
            "pull request run": {"run": {**LAND_RUN, "event": "pull_request"}},
            "failed job": {"jobs": failed}, "running job": {"jobs": running},
            "missing gate": {"jobs": [job for job in JOBS if not job["name"].startswith("typescript")]},
            "only skipped": {"jobs": [{**job, "conclusion": "skipped"} for job in JOBS]},
            "no verified": {"statuses": [CERTIFIED]},
            "no certified": {"statuses": [VERIFIED]},
            "newer failure": {"statuses": [{**VERIFIED, "state": "failure"}, VERIFIED, CERTIFIED]},
            "verified by another app": {"statuses": [{**VERIFIED, "avatar_url": CERTIFIED["avatar_url"]}, CERTIFIED]},
            "certified by a user": {"statuses": [VERIFIED, {**CERTIFIED, "creator": {"login": "someone", "id": 2}}]},
            "newer failure in another case": {"statuses": [
                {**VERIFIED, "context": "AO-Land-Verified", "state": "failure"}, VERIFIED, CERTIFIED]},
            "newer certificate failure in another case": {"statuses": [
                VERIFIED, {**CERTIFIED, "context": "ao-LAND-certified", "state": "failure"}, CERTIFIED]},
            **{f"{status['context']} creator {field} {value}": {"statuses": [
                    other, {**status, "creator": {**status["creator"], field: value}}]}
               for status, other in ((VERIFIED, CERTIFIED), (CERTIFIED, VERIFIED))
               for field, value in (("type", "User"), ("type", None), ("id", 1))},
            "other attempt recorded": {"statuses": [VERIFIED, {**CERTIFIED, "target_url": ATTEMPT_URL[:-1] + "1"}]},
            "later attempt": {"run": {**LAND_RUN, "run_attempt": 3}},
            "no attempt": {"run": {key: value for key, value in LAND_RUN.items() if key != "run_attempt"}},
            "no record": {"statuses": [VERIFIED, {**CERTIFIED, "description": None}]},
            "other batch recorded": {"batch": "refs/heads/land/batch-n2"},
            "other artifact": {"env": {"PREBUILT_ARTIFACT": "9", "PREBUILT_DIGEST": "a" * 64}},
            "malformed artifact": {"env": {"PREBUILT_ARTIFACT": "9\n", "PREBUILT_DIGEST": "a" * 64}},
            "ref of a tag object": {"type": "tag"},
            "other ref prefix": {"batch": "refs/heads/land/shadow-n1"},
            "request id with spaces": {"env": {"REQUEST_ID": "a b"}},
            "request id with a newline": {"env": {"REQUEST_ID": "a\nb"}},
            "request id too long": {"env": {"REQUEST_ID": "a" * 65}},
            "request id outside ASCII": {"env": {"REQUEST_ID": "café", "LC_ALL": "en_US.utf8"}},
        }.items():
            with self.subTest(case=case):
                result, output = self.resolve(**changes)
                self.assertNotEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("sha=" + CANDIDATE, output.replace("main_sha=", "main:"))

    def test_build_workflows_must_match_main(self):
        step = self.verify.split("- name: Require the build workflows of main\n")[1].split("\n      - ")[0]
        self.assertIn("if: inputs.land_run_id != ''\n", step)
        self.assertLess(self.verify.index("Require the build workflows of main"), self.verify.index("worktree-setup.sh"))
        script = 'git() { echo "$*" > "$RUNNER_TEMP/calls"; return "$STATUS"; }\n' + self.script(
            "Require the build workflows of main")
        for status in (0, 1):
            with tempfile.TemporaryDirectory() as tmp:
                result = self.execute(script, Path(tmp), MAIN_SHA=MAIN_SHA, STATUS=str(status))
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual((Path(tmp) / "calls").read_text().strip(), f"diff --quiet {MAIN_SHA} HEAD -- "
                                 ".github/workflows/engine-build.yml .github/workflows/engine-publish.yml")

    def test_artifact_belongs_to_the_land_run(self):
        script = """
gh() {
  if [[ $* == *"/actions/runs/42/attempts/2/jobs?"* ]]; then jq -c '.[]' <<< "$JOBS"; else echo "$META"; fi
}
""" + self.script("Require the artifact of the land run")
        meta = {"name": "engine-assets", "expired": False, "workflow_run": {"id": 42}}
        for case, changes in {
            "valid": {}, "no artifact": {"ARTIFACT_ID": ""}, "no digest": {"EXPECTED": ""},
            "assemble failed": {"JOBS": json.dumps([{**JOBS[3], "conclusion": "failure"}])},
            "no attempt": {"BUILD_RUN_ATTEMPT": ""},
            "assemble absent": {"JOBS": json.dumps(JOBS[:3])},
            "other run": {"META": json.dumps({**meta, "workflow_run": {"id": 43}})},
            "other name": {"META": json.dumps({**meta, "name": "engine-build-linux-x64"})},
            "expired": {"META": json.dumps({**meta, "expired": True})},
        }.items():
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                env = {"ARTIFACT_ID": "9", "EXPECTED": "a" * 64, "BUILD_RUN_ATTEMPT": "2", "JOBS": json.dumps(JOBS),
                       "META": json.dumps(meta), **changes}
                result = self.execute(script, Path(tmp), **env)
                self.assertEqual(result.returncode == 0, case == "valid", result.stderr)

    def test_prebuilt_executables_are_checked_before_attesting(self):
        check = json.dumps({"schema": 2, "source_hash": HASH})
        script = 'node() { echo "$NODE_CHECK"; }\n' + self.script("Check the identity of the prebuilt executables")
        for case, gnu, node in (("valid", check, check), ("other source", check.replace(HASH, "b" * 64), check),
                                ("bad bundle", check, "{}")):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                assets = Path(tmp) / "engine-assets"
                assets.mkdir()
                for target, text in ((TARGETS[0], gnu), (TARGETS[1], check)):
                    (assets / f"agent-orchestration-{target}").write_text(f"#!/bin/sh\necho '{text}'\n")
                (assets / "agent-orchestration-node.mjs").write_text("")
                script_env = script.replace('"$(command -v node)"', "node_check")
                script_env = 'node_check() { [[ $1 == *node.mjs ]]; echo "$NODE_CHECK"; }\n' + script_env
                script_env = script_env.replace('clean=$(env -i "$@" --self-check)',
                    'clean=$(if [[ $1 == node_check ]]; then node_check "$2"; else env -i "$@" --self-check; fi)')
                result = self.execute(script_env, Path(tmp), NODE_CHECK=node)
                self.assertEqual(result.returncode == 0, case == "valid", result.stderr)

    def test_request_id_names_the_run(self):
        self.assertIn("\nrun-name: ${{ inputs.request_id && format('engine-publish {0}', inputs.request_id) || '' }}\n",
                      self.workflow)

    def test_attested_commit_ends_in_verify(self):
        self.assertIn("already_attested: ${{ steps.existing.outputs.skip_attest }}\n", self.verify)
        step = self.verify.split("- name: Check the existing identity attestations\n")[1].split("\n\n  ")[0]
        self.assertIn("if: steps.release.outputs.already_published == 'true'\n", step)
        self.assertIn("run: &check-identity |\n", step)
        self.assertIn("run: *check-identity", self.attest)
        self.assertIn("needs.verify.outputs.already_attested != 'true'", self.attest)
