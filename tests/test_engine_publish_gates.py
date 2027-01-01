"""Check which commit engine-publish.yml takes and when each of its jobs publishes."""

import base64
import hashlib
import json
from pathlib import Path
import re
import shutil
import tempfile
import unittest
import zipfile

from tests._engine_publish import GROUPS, HASH, LIVE, TARGETS, EnginePublishCase, yaml


class EnginePublishGates(EnginePublishCase):
    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_zig_cache_only_saves_the_pushed_main_commit(self):
        workflow = yaml.safe_load(self.builder)
        self.assertIs(workflow[True]["workflow_call"]["inputs"]["restore_cache"]["default"], True)
        jobs = workflow["jobs"]
        restore, save = [step for job in jobs.values() for step in job["steps"]
                         if step.get("uses", "").startswith("actions/cache")]
        self.assertIn('export ZIG_GLOBAL_CACHE_DIR="$RUNNER_TEMP/zig-global"', self.build)
        self.assertTrue(save["uses"].startswith("actions/cache/save@"))
        self.assertEqual(restore["if"], "inputs.restore_cache")
        zig = "engine-build-zig-ubuntu-22.04-${{ runner.arch }}-${{ matrix.build }}-ziglang-0.16.0-"
        prefix = zig + "${{ hashFiles('engine/**/pnpm-lock.yaml', 'engine/package.json', 'engine/tooling/native-build.ts', 'engine/tooling/native-build-exchange.ts', 'engine/tooling/cross/exchange.zig', '.nvmrc') }}-"
        path = "${{ runner.temp }}/zig-global"
        self.assertEqual(restore["with"], {"path": path, "key": prefix + "${{ inputs.source_hash }}",
                                           "restore-keys": f"{prefix}\n{zig}\n"})
        self.assertEqual(save["with"], {"path": path, "key": "${{ steps.zig-cache.outputs.cache-primary-key }}"})
        for event, ref, sha, hit, expected in (
            ("push", "refs/heads/main", "b", "false", True),
            ("push", "refs/heads/main", "b", "true", False),
            ("push", "refs/heads/main", "c", "false", False),
            ("push", "refs/tags/v1", "b", "false", False),
            ("workflow_dispatch", "refs/heads/main", "b", "false", False),
            ("schedule", "refs/heads/main", "b", "false", False),
        ):
            with self.subTest(event=event, ref=ref, sha=sha, hit=hit):
                context = self.context(event=event, ref=ref)
                context["inputs"]["sha"] = sha * 40
                context["steps"] = {restore["id"]: {"outputs": {"cache-primary-key": "key", "cache-hit": hit}}}
                self.assertEqual(self.condition(save["if"], context), expected)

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

    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_only_an_explicit_verification_replaces_the_hash_of_the_caller(self):
        workflow = yaml.safe_load(self.builder)
        inputs = workflow[True]["workflow_call"]["inputs"]
        self.assertIs(inputs["source_hash"]["required"], True)
        self.assertIs(inputs["verify_only"]["default"], False)
        self.assertNotIn("verify_only", self.workflow)
        build, assemble = workflow["jobs"]["build"], workflow["jobs"]["engine-assemble"]
        self.assertEqual(assemble["if"], "inputs.manifest")
        transfer, = [step for step in build["steps"] if step.get("uses", "").startswith("actions/upload-artifact@")]
        own = "c" * 64
        script = """
node() {
  if [[ $1 == tooling/build-identity.ts ]]; then echo "$OWN"; return "$STATUS"; fi
  echo "$AO_BUILD_SOURCE_HASH" >> "$RUNNER_TEMP/hashes"
}
""" + self.script("Build the targets of this leg")
        for verify, manifest, upload, caller, printed, status, expected in (
            (True, False, False, HASH, own, 0, own),
            (True, False, False, "", own, 0, own),
            (True, False, False, HASH, "", 0, None),
            (True, False, False, HASH, own, 1, None),
            (False, False, False, HASH, own, 0, HASH),
            (False, False, False, "", own, 0, None),
            (False, True, True, "", own, 0, None),
            (True, True, False, HASH, own, 0, HASH),
            (True, False, True, "", own, 0, None),
        ):
            with self.subTest(verify=verify, manifest=manifest, upload=upload, caller=caller, printed=printed), \
                    tempfile.TemporaryDirectory() as tmp:
                context = {"inputs": {"verify_only": verify, "manifest": manifest, "upload": upload}}
                only = self.expand(build["env"]["VERIFY_ONLY"], context).lower()
                keeps = self.condition(transfer["if"], {"env": {"VERIFY_ONLY": only}})
                self.assertEqual(keeps, not verify or manifest or upload)
                root = Path(tmp)
                result = self.execute(script, root, BUILD="darwin-arm64", VERIFY_ONLY=only, SOURCE_HASH=caller,
                                      OWN=printed, STATUS=str(status))
                self.assertEqual(result.returncode == 0, expected is not None, result.stderr)
                if expected is None:
                    self.assertFalse((root / "hashes").exists())
                    continue
                self.assertEqual((root / "hashes").read_text(), expected + "\n")
                env = root / "env"
                self.assertEqual(env.read_text() if env.exists() else "",
                                 f"SOURCE_HASH={own}\n" if expected == own else "")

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

    def test_permissions_and_gate(self):
        self.assertIn("push: { branches: [main] }", self.verify)
        for job in (self.verify, self.builder, self.call, self.prebuilt):
            self.assertNotIn(": write", job)
            self.assertNotIn("gh release create", job)
            self.assertNotIn("actions/attest", job)
        self.assertNotIn("gh release create", self.attest)
        self.assertNotIn("actions/attest@", self.publish)
        self.assertIn("    needs: [verify, build, prebuilt]\n", self.publish)
        self.assertIn("    needs: [verify, publish-release]\n", self.attest)
        self.assertEqual(self.workflow.count(LIVE), 3)
        self.assertNotIn("secrets", self.workflow + self.builder)
        for action in re.findall(r"(?m)^ *(?:- )?uses: (\S+)", self.workflow + self.builder):
            if action.startswith("./"):
                self.assertEqual(action, "./.github/workflows/engine-build.yml")
                continue
            self.assertRegex(action, r"@[0-9a-f]{40}$")

    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_yaml_concurrency_and_no_expression_injection_in_run_steps(self):
        parsed = yaml.safe_load(self.workflow)
        self.assertIs(parsed["concurrency"]["cancel-in-progress"], False)
        self.assertNotIn("queue", parsed["concurrency"])
        self.assertEqual(
            {name: job["concurrency"] for name, job in parsed["jobs"].items() if "concurrency" in job},
            {name: {"group": group, "cancel-in-progress": False, "queue": "max"} for name, group in GROUPS.items()},
        )
        read = {"contents": "read", "actions": "read"}
        sign = {"id-token": "write", "attestations": "write", "actions": "read"}
        self.assertEqual(parsed["permissions"], {"contents": "read"})
        self.assertEqual({name: job["permissions"] for name, job in parsed["jobs"].items()}, {
            "verify": {**read, "attestations": "read", "statuses": "read"},
            "build": read,
            "prebuilt": read,
            "publish-release": {"contents": "write", **sign},
            "attest-identity": {"contents": "read", **sign},
            "complete": {},
        })
        builder = yaml.safe_load(self.builder)
        self.assertEqual(builder["permissions"], {"contents": "read"})
        self.assertEqual({name: job["permissions"] for name, job in builder["jobs"].items()},
                         {"build": {"contents": "read"}, "engine-assemble": read})
        run_steps = []
        for job_name, job in [*parsed["jobs"].items(), *builder["jobs"].items()]:
            for idx, step in enumerate(job.get("steps", [])):
                if "run" in step:
                    run_steps.append((job_name, idx, step["run"]))
                    self.assertNotIn("${{", step["run"], f"{job_name}.steps[{idx}]")
        self.assertGreaterEqual(len(run_steps), 9)
        self.assertTrue(any("worktree-setup.sh" in run for _, _, run in run_steps))

    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_publication_job_gates(self):
        jobs = yaml.safe_load(self.workflow)["jobs"]
        upload = jobs["build"]["with"]["upload"]
        assemble = yaml.safe_load(self.builder)["jobs"]["engine-assemble"]
        self.assertEqual(next(step for step in assemble["steps"] if step.get("id") == "upload")["if"], "inputs.upload")
        for case, live, expected in (
            ("push to main", {}, True),
            ("live dispatch", {"event": "workflow_dispatch", "publish": True}, True),
            ("default dispatch", {"event": "workflow_dispatch", "publish": False}, False),
            ("dispatch from a branch", {"event": "workflow_dispatch", "publish": True, "ref": "refs/heads/x"}, False),
            ("live publishing off", {"live": ""}, False),
            ("dispatch, live publishing off", {"event": "workflow_dispatch", "publish": True, "live": ""}, False),
            ("another event", {"event": "schedule", "publish": True}, False),
        ):
            with self.subTest(case=case):
                context = self.context(**live)
                self.assertEqual(self.condition(upload, context), expected)
                self.assertEqual(self.condition(jobs["publish-release"]["if"], context), expected)
                self.assertEqual(self.condition(jobs["attest-identity"]["if"], self.context("success", **live)), expected)
        release = jobs["publish-release"]["if"]
        self.assertFalse(self.condition(release, self.context(already_published="true", build="")))
        for job, needs in (("build", "verify"), ("prebuilt", "verify"), ("publish-release", ["verify", "build", "prebuilt"])):
            self.assertEqual(jobs[job]["needs"], needs)
            self.assertNotRegex(jobs[job].get("if", ""), r"always|failure")
        for built, prebuilt, expected in (
            ("success", "skipped", True), ("skipped", "success", True), ("skipped", "skipped", False),
            ("failure", "skipped", False), ("skipped", "failure", False), ("cancelled", "skipped", False),
        ):
            with self.subTest(built=built, prebuilt=prebuilt):
                self.assertEqual(self.condition(release, self.context(built=built, prebuilt=prebuilt)), expected)
        self.assertFalse(self.condition(release, self.context(result="failure")))
        self.assertFalse(self.condition(release, self.context(cancelled=True)))
        self.assertEqual(jobs["prebuilt"]["if"], "needs.verify.outputs.prebuilt == 'true'")
        for outputs, builds in (({}, True), ({"already_published": "true", "build": ""}, False), ({"build": ""}, False)):
            self.assertEqual(self.condition(jobs["build"]["if"], self.context(**outputs)), builds)
        self.assertIn("!cancelled() && ", jobs["attest-identity"]["if"])
        for case, result, options, expected in (
            ("released now", "success", {}, True),
            ("released before", "skipped", {"already_published": "true", "build": ""}, True),
            ("release failed", "failure", {}, False),
            ("release failed, published before", "failure", {"already_published": "true"}, False),
            ("release cancelled", "cancelled", {}, False),
            ("release skipped without a release", "skipped", {}, False),
            ("engine unchanged in a dry run", "skipped", {"source_hash": ""}, False),
            ("verify failed", "skipped", {"already_published": "true", "result": "failure"}, False),
            ("run cancelled", "success", {"cancelled": True}, False),
            ("already attested", "skipped", {"already_published": "true", "already_attested": "true", "build": ""}, False),
            ("published, not attested", "skipped", {"already_published": "true", "already_attested": "false", "build": ""}, True),
        ):
            with self.subTest(case=case):
                self.assertEqual(self.condition(jobs["attest-identity"]["if"], self.context(result, **options)), expected)

    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_a_publication_before_landing_succeeds_only_when_complete(self):
        job = yaml.safe_load(self.workflow)["jobs"]["complete"]
        self.assertEqual(job["needs"], ["verify", "publish-release", "attest-identity"])
        step, = job["steps"]

        def concludes(live, published="false", attested="false"):
            """Whether a dispatch before landing can succeed, given what the write jobs' gates let run."""
            context = self.context(live=live, event="workflow_dispatch", publish=True, built="skipped",
                                   prebuilt="success", already_published=published, already_attested=attested)
            context["inputs"]["land_run_id"] = "7"
            jobs = yaml.safe_load(self.workflow)["jobs"]
            context["needs"]["publish-release"]["result"] = (
                "success" if self.condition(jobs["publish-release"]["if"], context) else "skipped")
            attest = "success" if self.condition(jobs["attest-identity"]["if"], context) else "skipped"
            context["needs"]["attest-identity"] = {"result": attest}
            self.assertTrue(self.condition(job["if"], context))
            env = {name: self.expand(value, context) for name, value in step["env"].items()}
            with tempfile.TemporaryDirectory() as tmp:
                return self.execute(step["run"], Path(tmp), **env).returncode == 0

        for live, published, attested, expected in (
            ("true", "false", "false", True), ("true", "true", "false", True), ("true", "true", "true", True),
            ("", "false", "false", False), ("", "true", "false", False), ("", "true", "true", True),
        ):
            with self.subTest(live=live, published=published, attested=attested):
                self.assertEqual(concludes(live, published, attested), expected)
        context = self.context(event="push")
        context["inputs"]["land_run_id"] = ""
        self.assertFalse(self.condition(job["if"], context))

    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_run_groups(self):
        def group(ref=None, publish=None, sha="b" * 40):
            event = "push" if publish is None else "workflow_dispatch"
            context = self.context(event=event, publish=publish)
            context["github"]["sha"], context["inputs"]["ref"] = sha, ref
            return self.expand(yaml.safe_load(self.workflow)["concurrency"]["group"], context)

        self.assertEqual([group(), group(sha="c" * 40)],
                         ["engine-publish-push-" + "b" * 40, "engine-publish-push-" + "c" * 40])
        self.assertEqual(group("d" * 40, True), "deploy-live-" + "d" * 40)
        self.assertEqual(group("main", False), "deploy-dry-run-main")
        self.assertEqual(group("", False), "deploy-dry-run-" + "b" * 40)

    @unittest.skipUnless(yaml is not None, "requires PyYAML")
    def test_dispatch_inputs_and_resolved_commit(self):
        parsed = yaml.safe_load(self.workflow)
        inputs = parsed[True]["workflow_dispatch"]["inputs"]
        self.assertEqual({name: (spec["type"], spec["default"]) for name, spec in inputs.items()},
                         {"ref": ("string", "main"), "publish": ("boolean", False), "land_run_id": ("string", ""),
                          "prebuilt_artifact": ("string", ""), "prebuilt_digest": ("string", ""),
                          "request_id": ("string", "")})
        verify = parsed["jobs"]["verify"]
        target = "${{ steps.target.outputs.sha }}"
        self.assertEqual(verify["steps"][0]["id"], "target")
        self.assertEqual(verify["steps"][1]["with"]["ref"], target)
        self.assertEqual(verify["outputs"]["sha"], target)
        self.assertEqual(self.verify.split("\njobs:\n")[1].count("inputs.ref"), 1)
        self.assertEqual(verify["steps"][0]["env"]["REF"], "${{ inputs.ref }}")
        content = next(step for step in verify["steps"] if step.get("id") == "release")
        self.assertEqual(content["env"]["TARGET_SHA"], target)
        needed = "${{ needs.verify.outputs.sha }}"
        builder = yaml.safe_load(self.builder)["jobs"]
        self.assertEqual(parsed["jobs"]["build"]["with"]["sha"], needed)
        for job, ref in ((builder["build"], "${{ inputs.sha }}"), (builder["engine-assemble"], "${{ inputs.sha }}"),
                         (parsed["jobs"]["prebuilt"], needed)):
            checkout, = (step for step in job["steps"] if "checkout" in step.get("uses", ""))
            self.assertEqual(checkout["with"]["ref"], ref)
        assets = next(step for step in builder["engine-assemble"]["steps"] if step.get("id") == "assets")
        self.assertEqual(assets["env"]["TARGET_SHA"], "${{ inputs.sha }}")
        self.assertEqual(parsed["jobs"]["publish-release"]["env"]["TARGET_SHA"], "${{ needs.verify.outputs.sha }}")
        self.assertNotIn("GITHUB_SHA", self.builder + self.prebuilt + self.publish + self.attest)
        self.assertIn('"$SOURCE_HASH" "$TARGET_SHA" "$GITHUB_RUN_ID"', self.assemble)

    def test_resolves_the_dispatch_ref_once(self):
        script = """
gh() {
  printf '%s\\n' "$*" >> "$RUNNER_TEMP/calls"
  case $* in
    *"/commits -f sha="*) echo "$RESOLVED"; return "$STATUS" ;;
    *"/git/ref/heads/main "*) printf 'd%.0s' {1..40} ;;
    *"/compare/$RESOLVED...dddddddddddddddddddddddddddddddddddddddd?per_page=1 "*) echo "$COMPARE" ;;
    *) return 9 ;;
  esac
}
""" + self.script("Resolve the commit to verify")
        sha = "c" * 40
        hostile = "main; echo $(id) `id` ' \""
        for event, ref, resolved, status, compare, expected in (
            ("push", "", sha, 0, "ahead", "b" * 40),
            ("workflow_dispatch", "main", sha, 0, "identical", sha),
            ("workflow_dispatch", "", sha, 0, "identical", sha),
            ("workflow_dispatch", sha, sha, 0, "ahead", sha),
            ("workflow_dispatch", hostile, "", 1, "", None),
            ("workflow_dispatch", "gone", "null", 0, "", None),
            ("workflow_dispatch", "short", "c" * 39, 0, "ahead", None),
            ("workflow_dispatch", "branch", sha, 0, "diverged", None),
            ("workflow_dispatch", "newer", sha, 0, "behind", None),
            ("workflow_dispatch", sha, sha, 0, "", None),
        ):
            with self.subTest(event=event, ref=ref, compare=compare), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                result = self.execute(script, root, GITHUB_EVENT_NAME=event, REF=ref, RESOLVED=resolved,
                                      STATUS=str(status), COMPARE=compare)
                self.assertEqual(result.returncode == 0, expected is not None, result.stderr)
                if event == "push":
                    self.assertFalse((root / "calls").exists())
                else:
                    self.assertIn(f" -f sha={ref or 'main'} ", (root / "calls").read_text().splitlines()[0])
                if expected:
                    self.assertEqual((root / "output").read_text(), f"sha={expected}\n")
                else:
                    self.assertFalse((root / "output").exists())

    def test_dispatch_rejects_other_build_commands(self):
        script = """
node() { if [[ $1 == --input-type=module ]]; then echo "$BUILT"; return "$STATUS"; else echo "$SOURCE_HASH"; fi; }
git() { return 1; }
gh() { echo "release not found"; return 1; }
""" + self.script("Check content identity")
        for target, built, status, builds in (
            ("c" * 40, HASH, 0, True), ("c" * 40, "d" * 64, 0, False), ("c" * 40, HASH, 1, False),
            ("b" * 40, "d" * 64, 0, True),
        ):
            with self.subTest(target=target, built=built, status=status), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                result = self.execute(script, root, GITHUB_EVENT_NAME="workflow_dispatch", TARGET_SHA=target,
                                      BUILT=built, STATUS=str(status))
                self.assertEqual(result.returncode == 0, builds, result.stderr)
                self.assertEqual("build=true" in (root / "output").read_text(), builds)

    def test_oversized_archive_entries_are_refused_before_extraction(self):
        script = 'gh() { cat fixture.zip; }\n' + self.script("Require the exact seven verified files")
        binaries = [f"agent-orchestration-{name}" for name in [*TARGETS, "node.mjs"]]
        for case, sizes in {
            "binary": {binaries[0]: 256 * 1024 * 1024 + 1},
            "manifest": {"manifest.json": 64 * 1024 + 1},
            "total": dict.fromkeys(binaries, 220 * 1024 * 1024),
        }.items():
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                with zipfile.ZipFile(root / "fixture.zip", "w") as archive:
                    for name in ["manifest.json", *binaries]:
                        archive.writestr(name, b"x")
                data = bytearray((root / "fixture.zip").read_bytes())
                for name, size in sizes.items():
                    at = data.index(name.encode(), data.index(b"PK\x01\x02")) - 46
                    data[at + 24:at + 28] = size.to_bytes(4, "little")
                (root / "fixture.zip").write_bytes(data)
                result = self.execute(script, root, ARTIFACT_ID="123", EXPECTED="a" * 64)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("exceeds its size limit", result.stderr)
                self.assertFalse((root / "engine-assets").exists())

    @unittest.skipUnless(yaml is not None and shutil.which("jq") and shutil.which("unzip"),
                         "requires PyYAML, jq, and unzip")
    def test_push_and_dispatch_of_one_engine_publish_it_once(self):
        """A push and a dispatch both build first; then the jobs of each group run in turn, as on GitHub."""
        prelude = """
gh() {
  local actions="$STATE/actions" subject
  case "$1 $2" in
    "release view") [[ -d $STATE/release ]] || { echo "release not found"; return 1; }; echo "false 7" ;;
    "release create")
      mkdir "$STATE/release" || return 1
      cp manifest.json agent-orchestration-* "$STATE/release/"
      echo "$*" >> "$STATE/releases" ;;
    "release download")
      if [[ $* == *" --pattern manifest.json "* ]]; then cp "$STATE/release/manifest.json" "${@: -1}/"
      else cp "$STATE"/release/* "${@: -1}/"; fi ;;
    "attestation verify")
      [[ $3 != *skill-identity.txt ]] || {
        subject=$(sha256sum < "$3")
        jq -s --arg digest "sha256:${subject%% *}" --slurpfile manifest "$STATE/release/manifest.json" \
          '[.[] | select(.[0] == "actions/attest" and .[1]["subject-digest"] == $digest)
            | {verificationResult: {statement: {predicate: $manifest[0]}}}]' "$actions"
      } ;;
    *)
      case $* in
        */git/ref/tags/*) echo "gh: Not Found (HTTP 404)" >&2; return 1 ;;
        */actions/artifacts/*) cat "$STATE/$ARTIFACT_ID.zip" ;;
        */attestations/sha256:*)
          jq -s --arg digest "sha256:$SKILL_IDENTITY" \
            '[.[] | select(.[0] == "actions/attest" and .[1]["subject-digest"] == $digest)] | length' "$actions" ;;
        *) return 9 ;;
      esac ;;
  esac
}
"""
        jobs = yaml.safe_load(self.workflow)["jobs"]
        for versions, identities in ((("1.0.0", "1.0.0"), 1), (("1.0.0", "1.0.1"), 2)):
            with self.subTest(versions=versions), tempfile.TemporaryDirectory() as tmp:
                state = Path(tmp) / "state"
                state.mkdir()
                contexts = []
                for number, version in enumerate(versions, 1):
                    sha = str(number) * 40
                    manifest = {"schema": 2, "source_hash": HASH, "head_sha": sha, "merge_group_run_id": "42",
                                "release_tag": f"engine-src-{HASH}"}
                    binaries = {f"agent-orchestration-{name}": name.encode() for name in sorted([*TARGETS, "node.mjs"])}
                    base = f"https://github.com/example/repo/releases/download/engine-src-{HASH}"
                    declared = {name: {"url": f"{base}/agent-orchestration-{name}", "bytes": len(name),
                                       "sha256": hashlib.sha256(name.encode()).hexdigest()}
                                for name in [*TARGETS, "node.mjs"]}
                    manifest["node"] = declared.pop("node.mjs")
                    manifest["assets"] = declared
                    files = {"manifest.json": json.dumps(manifest).encode(), **binaries}
                    with zipfile.ZipFile(state / f"{number}.zip", "w") as archive:
                        for name, data in files.items():
                            archive.writestr(name, data)
                    sums = "".join(f"{hashlib.sha256(data).hexdigest()}  {name}\n" for name, data in files.items())
                    text = f"{version}\n".encode()
                    contexts.append({"state": str(state), **self.context(
                        "success", event=("push", "workflow_dispatch")[number - 1], publish=True, sha=sha, artifact=str(number), digest=hashlib.sha256(sums.encode()).hexdigest(),
                        skill_identity=hashlib.sha256(text).hexdigest(),
                        skill_identity_text=base64.b64encode(text).decode(),
                    )})
                for name, groups in (("publish-release", 1), ("attest-identity", identities)):
                    self.assertEqual(
                        len({self.expand(jobs[name]["concurrency"]["group"], context) for context in contexts}), groups)
                    for number, context in enumerate(contexts, 1):
                        self.assertTrue(self.condition(jobs[name]["if"], context))
                        self.run_job(name, context, Path(tmp) / f"{name}-{number}", prelude)
                releases = (state / "releases").read_text().splitlines()
                self.assertEqual(len(releases), 1)
                self.assertIn(f"--target {'1' * 40} --latest=false", releases[0])
                (state / "release/agent-orchestration-darwin-arm64").write_text("tampered")
                with self.assertRaisesRegex(AssertionError, "manifest.json does not declare these files"):
                    self.run_job("publish-release", contexts[1], Path(tmp) / "tampered", prelude)
                actions = [json.loads(line) for line in (state / "actions").read_text().splitlines()]
                self.assertEqual([name for name, _ in actions],
                                 ["actions/attest-build-provenance"] + ["actions/attest"] * identities)
                self.assertEqual({entry["subject-digest"] for name, entry in actions if name == "actions/attest"},
                                 {"sha256:" + c["needs"]["verify"]["outputs"]["skill_identity"] for c in contexts})
