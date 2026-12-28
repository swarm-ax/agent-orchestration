"""Exercise the post-merge publication boundary without GitHub credentials."""

import base64
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import textwrap
import unittest
import zipfile

from tests._engine_publish import HASH, PREDICATE, ROOT, TARGETS, EnginePublishCase, yaml


class EnginePublish(EnginePublishCase):
    def test_clean_stamped_build(self):
        for forbidden in ("actions/cache", "native-engine.yml", "continue-on-error", "fail-fast"):
            self.assertNotIn(forbidden, self.workflow)
        for job in (self.verify, self.build, self.assemble):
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
        self.assertEqual(self.publish.count("if: steps.recheck.outputs.already_published == 'false'"), 3)
        self.assertIn("actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8", self.publish)
        self.assertIn("subject-path: ${{ runner.temp }}/engine-assets/*", self.publish)
        self.assertLess(self.publish.index("Verified assets changed"), self.publish.index("Verified manifest metadata mismatch"))
        self.assertLess(self.publish.index("Verified manifest metadata mismatch"), self.publish.index("attest-build"))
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
                ("Require the exact seven verified files", missing),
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
        step = self.attest.split(pin)[1].split("\n      - ")[0]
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
