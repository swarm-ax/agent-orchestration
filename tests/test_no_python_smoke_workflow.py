"""The advisory smoke runs when a PR becomes ready and skips drafts."""

from pathlib import Path
import unittest


class NoPythonSmokeWorkflowTest(unittest.TestCase):
    def test_ready_pr_and_manual_dispatch(self):
        workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/node-bundle-no-python.yml").read_text()
        self.assertIn("types: [opened, reopened, synchronize, ready_for_review]", workflow)
        self.assertIn("workflow_dispatch:", workflow)
        self.assertIn("if: github.event_name != 'pull_request' || !github.event.pull_request.draft", workflow)

    def test_bundle_installs_release_zig_before_build_only(self):
        workflows = Path(__file__).resolve().parents[1] / ".github/workflows"
        release = (workflows / "engine-build.yml").read_text()
        workflow = (workflows / "node-bundle-no-python.yml").read_text()
        builder, smoke = workflow.split("\n  no-python-smoke:")
        setup, _ = builder.split("node tooling/build-node-bundle.ts")
        for path in ("engine/**", "scripts/worktree-setup.sh", ".github/workflows/engine-build.yml",
                     ".github/workflows/node-bundle-no-python.yml"):
            self.assertIn(f"      - {path}\n", setup)
        pin = next(line.strip() for line in release.splitlines() if "pip install ziglang==" in line)
        self.assertIn(pin, setup)
        self.assertLess(setup.index(pin), setup.index('>> "$GITHUB_PATH"'))
        self.assertIn("needs: bundle", smoke)
        self.assertIn("node engine/tooling/no-python-bundle-smoke.ts --bundle", smoke)
        self.assertNotRegex(smoke, r"setup-python|ziglang|pip install")
