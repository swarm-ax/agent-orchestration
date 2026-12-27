"""Check the publication boundary without GitHub credentials or a release."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest

try:
    import yaml
except ModuleNotFoundError:
    yaml = None

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"


class EnginePublish(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflow = (WORKFLOWS / "engine-publish.yml").read_text()
        cls.verify, cls.publish = cls.workflow.split("\n  publish:\n")

        cls.queue = textwrap.dedent(
            cls.verify.split("id: queue", 1)[1]
            .split("run: |\n", 1)[1]
            .split("      - &verify-assets", 1)[0]
        )

    def test_permissions_and_gate(self):
        self.assertIn("permissions: { contents: read, actions: read }", self.verify)
        self.assertNotIn(": write", self.verify)
        self.assertIn("attestations: read", self.verify)
        self.assertIn("workflow_dispatch: {}", self.verify)
        self.assertIn("    needs: verify\n", self.publish)
        gate = (
            "needs.verify.outputs.already_published != 'true' && "
            "needs.verify.outputs.verified == 'true' && vars.ENGINE_PUBLISH_LIVE == 'true' && "
            "github.event_name == 'push' && github.ref == 'refs/heads/main'"
        )
        self.assertIn(f"    if: {gate}\n", self.publish)
        self.assertIn("contents: write", self.publish)
        self.assertNotIn("secrets", self.workflow)
        pins = (WORKFLOWS / "engine-release.yml").read_text()
        for action in re.findall(r"uses: (\S+)", self.workflow):
            self.assertRegex(action, r"@[0-9a-f]{40}$")
            self.assertIn(action, pins)
        if yaml is not None:
            for job in yaml.safe_load(self.workflow)["jobs"].values():
                for step in job["steps"]:
                    if "run" in step:
                        self.assertNotIn("${{", step["run"])
        else:
            for script in re.findall(
                r"(?m)^        run: (.*(?:\n(?:          .*|$))*)", self.workflow
            ):
                self.assertNotIn("${{", script)

    def test_queue_and_provenance(self):
        self.assertEqual(self.verify.count("native-engine.yml/runs"), 1)
        for check in (
            "event=merge_group",
            "head_sha=$GITHUB_SHA",
            "status=success",
            '.event == "merge_group"',
            '.conclusion == "success"',
            ".head_sha == $sha",
            ".repository.full_name == $repo",
            ".head_repository.full_name == $repo",
        ):
            self.assertIn(check, self.verify)
        self.assertIn("&verify-assets", self.verify)
        self.assertIn("*verify-assets", self.publish)
        self.assertIn("needs.verify.outputs.merge_group_run_id", self.publish)
        self.assertIn(
            'gh attestation verify "$file" --repo "$GITHUB_REPOSITORY"', self.verify
        )
        self.assertIn(
            '--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/native-engine.yml"',
            self.verify,
        )

    @unittest.skipUnless(shutil.which("jq"), "requires jq")
    def test_only_unchanged_push_skips_queue(self):
        stubs = """
gh() { echo '{"workflow_runs":[]}'; }
node() { echo "$PREVIOUS"; return "$GIT_STATUS"; }
"""
        before = "c" * 40
        current = "a" * 64
        for event, sha, previous, status, skip in (
            ("push", before, current, 0, True),
            ("push", before, "d" * 64, 0, False),
            ("workflow_dispatch", before, current, 0, False),
            ("push", "0" * 40, current, 0, False),
            ("push", "", current, 0, False),
            ("push", before, current, 1, False),
        ):
            with (
                self.subTest(event=event, sha=sha, previous=previous, status=status),
                tempfile.TemporaryDirectory() as tmp,
            ):
                output = Path(tmp) / "out"
                summary = Path(tmp) / "summary"
                result = subprocess.run(
                    ["bash", "-euo", "pipefail", "-c", stubs + self.queue],
                    env=dict(
                        os.environ,
                        GITHUB_EVENT_NAME=event,
                        BEFORE_SHA=sha,
                        PREVIOUS=previous,
                        GIT_STATUS=str(status),
                        SOURCE_HASH=current,
                        GITHUB_REPOSITORY="example/repo",
                        GITHUB_SHA="b" * 40,
                        GITHUB_STEP_SUMMARY=str(summary),
                        GITHUB_OUTPUT=str(output),
                    ),
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                if skip:
                    self.assertEqual(
                        result.returncode, 0, result.stdout + result.stderr
                    )
                    self.assertEqual(output.read_text(), "verified=false\n")
                    self.assertIn("unchanged", summary.read_text())
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(output.exists())
                    if not status:
                        self.assertIn("Missing successful", result.stdout)
        self.assertIn(
            "steps.assets.outputs.verified || steps.queue.outputs.verified", self.verify
        )
        self.assertIn("&& env.RUN_ID != ''", self.verify)

    @unittest.skipUnless(shutil.which("jq"), "requires jq")
    def test_queue_rejects_other_runs(self):
        repo = {"full_name": "example/repo"}
        valid = dict(
            id=42,
            repository=repo,
            head_repository=repo,
            event="merge_group",
            conclusion="success",
            head_sha="b" * 40,
        )
        invalid = [
            valid | patch
            for patch in (
                {"event": "pull_request"},
                {"head_repository": {"full_name": "fork/repo"}},
                {"repository": {"full_name": "other/repo"}},
                {"head_sha": "c" * 40},
                {"conclusion": "failure"},
            )
        ]
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "output"
            for runs in (invalid, [valid]):
                result = subprocess.run(
                    [
                        "bash",
                        "-euo",
                        "pipefail",
                        "-c",
                        'gh() { echo "$RUNS"; }\n' + self.queue,
                    ],
                    env=dict(
                        os.environ,
                        GITHUB_EVENT_NAME="workflow_dispatch",
                        RUNS=json.dumps({"workflow_runs": runs}),
                        GITHUB_REPOSITORY=repo["full_name"],
                        GITHUB_SHA=valid["head_sha"],
                        GITHUB_OUTPUT=str(output),
                        GITHUB_ENV=str(Path(tmp) / "env"),
                    ),
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                if runs == invalid:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(
                        "Missing successful native-engine.yml merge_group run",
                        result.stdout,
                    )
                    self.assertFalse(output.exists())
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(output.read_text(), "run_id=42\n")

    def test_missing_queue_artifact_fails(self):
        script = self.verify.split("&verify-assets", 1)[1].split("run: |\n", 1)[1]
        with tempfile.TemporaryDirectory() as tmp:
            result = subprocess.run(
                [
                    "bash",
                    "-euo",
                    "pipefail",
                    "-c",
                    "gh() { return 1; }\n" + textwrap.dedent(script),
                ],
                env=dict(
                    os.environ,
                    RUNNER_TEMP=tmp,
                    GITHUB_REPOSITORY="example/repo",
                    GITHUB_SHA="b" * 40,
                    RUN_ID="42",
                ),
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(
                "Missing or unreadable artifact engine-linux-x64-gnu-", result.stdout
            )

    def test_immutable(self):
        self.assertIn('gh release view "$tag"', self.verify)
        self.assertIn("*check-release", self.publish)
        self.assertNotIn("gh release create", self.verify)
        self.assertIn('gh release create "$tag"', self.publish)
        self.assertIn('--target "$GITHUB_SHA" --latest=false', self.publish)
        self.assertNotIn("--clobber", self.workflow)
        self.assertNotIn("gh release delete", self.workflow)

    @unittest.skipUnless(
        shutil.which("node") and shutil.which("jq"), "requires Node and jq"
    )
    def test_read_only_summary(self):
        if subprocess.run(
            [
                "node",
                "-e",
                "process.exit(+process.versions.node.split('.')[0] < 24 ? 1 : 0)",
            ],
            timeout=5,
        ).returncode:
            self.skipTest(
                "requires Node 24+ for native TypeScript and import.meta.main"
            )
        script = self.verify.split("&verify-assets", 1)[1].split("run: |\n", 1)[1]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            gh = root / "gh"
            gh.write_text("""#!/bin/bash
set -eu
if [[ $1 == attestation && $2 == verify ]]; then
  basename "$3" >> "$RUNNER_TEMP/verified"
  exit 0
fi
[[ $1 == run && $2 == download && $3 == 42 ]] || exit 1
case "$*" in
  *engine-linux-x64-gnu-*) names=linux-x64-gnu ;;
  *engine-cross-and-node-*) names="linux-x64-musl linux-arm64-gnu linux-arm64-musl darwin-arm64 node.mjs" ;;
  *) exit 1 ;;
esac
for name in $names; do
  path="${!#}/agent-orchestration-$name"
  if [[ $name == node.mjs ]]; then
    echo "console.log('$CHECK')" > "$path"
  else
    printf "#!/bin/sh\\necho '%s'\\n" "$CHECK" > "$path"
  fi
done
""")
            gh.chmod(0o755)
            env = dict(
                os.environ,
                PATH=tmp + ":" + os.environ["PATH"],
                RUNNER_TEMP=tmp,
                GITHUB_REPOSITORY="example/repo",
                GITHUB_SHA="b" * 40,
                GITHUB_SERVER_URL="https://github.com",
                GITHUB_OUTPUT=str(root / "output"),
                GITHUB_STEP_SUMMARY=str(root / "summary"),
                RUN_ID="42",
                SOURCE_HASH="a" * 64,
                CHECK=json.dumps({"schema": 2, "source_hash": "a" * 64}),
            )
            result = subprocess.run(
                ["bash", "-euo", "pipefail", "-c", textwrap.dedent(script)],
                env=env,
                cwd=ROOT,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            manifest = json.loads((root / "engine-assets/manifest.json").read_text())
            entries = [*manifest["assets"].values(), manifest["node"]]
            self.assertCountEqual(
                (root / "verified").read_text().splitlines(),
                [entry["url"].split("/")[-1] for entry in entries],
            )
            self.assertIn(
                json.dumps(manifest, indent=2), (root / "summary").read_text()
            )
            self.assertIn("verified=true", (root / "output").read_text())
