"""Run the steps and evaluate the conditions of engine-publish.yml and engine-build.yml without GitHub."""

import json
import os
from pathlib import Path
import re
import subprocess
import textwrap
import unittest
from tests._isolation import PROCESS_HANG_TIMEOUT

try:
    import yaml
except ModuleNotFoundError:
    yaml = None

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/engine-publish.yml"
BUILDER = ROOT / ".github/workflows/engine-build.yml"
HASH = "a" * 64
PREDICATE = "https://github.com/swarm-ax/agent-orchestration/engine-identity/v1"
LIVE = (
    "vars.ENGINE_PUBLISH_LIVE == 'true' && github.ref == 'refs/heads/main' && "
    "(github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.publish))"
)
GROUPS = {
    "publish-release": "engine-release-${{ needs.verify.outputs.source_hash }}",
    "attest-identity": "engine-identity-${{ needs.verify.outputs.skill_identity }}",
}
TARGETS = "linux-x64-gnu linux-x64-musl linux-arm64-gnu linux-arm64-musl darwin-arm64".split()


class EnginePublishCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflow = WORKFLOW.read_text()
        read_only, rest = cls.workflow.split("\n  publish-release:\n")
        cls.verify, middle = read_only.split("\n  build:\n")
        cls.call, cls.prebuilt = middle.split("\n  prebuilt:\n")
        cls.builder = BUILDER.read_text()
        cls.build, cls.assemble = cls.builder.split("\n  build:\n")[1].split("\n  engine-assemble:\n")
        cls.publish, cls.attest = rest.split("\n  attest-identity:\n")

    def script(self, name):
        source = self.builder + self.workflow
        step = re.split(r"\n      [-#] |\n\n  \S", source.split(f"- name: {name}\n")[1])[0]
        return textwrap.dedent(re.split(r"run: (?:&\S+ )?\|\n", step)[1])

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
            "TARGET_SHA": "b" * 40,
            "GITHUB_SERVER_URL": "https://github.com",
            "GITHUB_RUN_ID": "42",
            "BUILD_RUN_ID": "42",
            "GITHUB_REF": "refs/heads/main",
            "LAND_RUN_ID": "",
            "PREBUILT_ARTIFACT": "",
            "PREBUILT_DIGEST": "",
            **env,
        }
        return subprocess.run(
            ["bash", "-euo", "pipefail", "-c", script],
            env=merged,
            cwd=ROOT, capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT,
        )

    def evaluate(self, expression, context):
        """Evaluate the subset of GitHub expressions that this workflow uses."""
        def value(match):
            token = match[0]
            if token.startswith("'"):
                return repr(token[1:-1])
            if token in ("cancelled", "format"):
                return token
            found = context
            for key in token.split("."):
                found = found.get(key, "") if isinstance(found, dict) else ""
            return repr(found)

        code = re.sub(r"'[^']*'|[A-Za-z_][\w.-]*", value, expression)
        code = re.sub(r"!(?!=)", " not ", code.replace("&&", " and ").replace("||", " or "))
        return eval(code, {"__builtins__": {}, "format": str.format,
                                                         "cancelled": lambda: context.get("cancelled", False)})

    def expand(self, value, context):
        return re.sub(r"\$\{\{(.*?)\}\}", lambda match: str(self.evaluate(match[1].strip(), context)), str(value))

    def condition(self, value, context):
        return bool(self.evaluate(re.sub(r"^\$\{\{(.*)\}\}$", r"\1", value).strip(), context))

    def context(self, release=None, *, live="true", ref="refs/heads/main", event="push", publish="",
                cancelled=False, result="success", built="success", prebuilt="skipped", **outputs):
        verify = {"source_hash": HASH, "already_published": "false", "build": "true", "skill_identity": "1" * 64}
        return {
            "vars": {"ENGINE_PUBLISH_LIVE": live},
            "github": {"ref": ref, "event_name": event, "token": "token", "sha": "b" * 40, "run_id": "42"},
            "inputs": {"publish": publish},
            "needs": {"verify": {"result": result, "outputs": {**verify, **outputs}},
                      "build": {"result": built, "outputs": outputs},
                      "prebuilt": {"result": prebuilt}, "publish-release": {"result": release}},
            "cancelled": cancelled,
        }

    def run_job(self, name, context, root, prelude):
        """Run the steps of a publication job in order; record each `uses` step in the shared state."""
        job = yaml.safe_load(self.workflow)["jobs"][name]
        root.mkdir()
        context = {**context, "steps": {}, "runner": {"temp": str(root)}}
        for step in job["steps"]:
            if not self.condition(step.get("if", "'true'"), context):
                continue
            if "uses" in step:
                inputs = {key: self.expand(value, context) for key, value in step["with"].items()}
                with (Path(context["state"]) / "actions").open("a") as log:
                    log.write(json.dumps([step["uses"].split("@")[0], inputs]) + "\n")
                continue
            (root / "output").write_text("")
            env = {key: self.expand(value, context) for key, value in {**job["env"], **step.get("env", {})}.items()}
            result = self.execute(prelude + step["run"], root, STATE=context["state"], **env)
            self.assertEqual(result.returncode, 0, f"{name}: {step.get('name')}: {result.stderr}")
            outputs = dict(line.split("=", 1) for line in (root / "output").read_text().splitlines())
            context["steps"][step.get("id", "")] = {"outputs": outputs}
