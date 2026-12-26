"""The advisory smoke runs when a PR becomes ready and skips drafts."""

from pathlib import Path
import unittest


class NoPythonSmokeWorkflowTest(unittest.TestCase):
    def test_ready_pr_and_manual_dispatch(self):
        workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/node-bundle-no-python.yml").read_text()
        self.assertIn("types: [opened, reopened, synchronize, ready_for_review]", workflow)
        self.assertIn("workflow_dispatch:", workflow)
        self.assertIn("if: github.event_name != 'pull_request' || !github.event.pull_request.draft", workflow)
