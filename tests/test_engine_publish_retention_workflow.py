import re
import unittest
from pathlib import Path

try:
    import yaml
except ModuleNotFoundError:
    yaml = None

WORKFLOWS = Path(__file__).resolve().parents[1] / ".github/workflows"


@unittest.skipUnless(yaml is not None, "requires PyYAML")
class EnginePublishRetentionWorkflow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = (WORKFLOWS / "engine-publish-retention.yml").read_text()
        cls.workflow = yaml.safe_load(cls.source)

    def test_read_only_simulation(self):
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        self.assertEqual(set(self.workflow["jobs"]), {"plan"})
        self.assertNotRegex(self.source, r":\s*write\b")
        self.assertNotRegex(self.source, r"\bsecrets\b")
        self.assertNotRegex(self.source, r"\bgh\s+release\s+(?:delete|create|edit|upload)\b")
        self.assertNotRegex(self.source, r"\bgit\s+push\b")
        self.assertNotRegex(self.source, r"\b(?:DELETE|PATCH|PUT|POST)\b")
        calls = re.findall(r"\bgh api [^\n]+", self.source)
        self.assertEqual(len(calls), 2)
        for call in calls:
            self.assertIn("--method GET", call)
        for job in self.workflow["jobs"].values():
            self.assertEqual(job.get("permissions", {"contents": "read"}), {"contents": "read"})
            for step in job["steps"]:
                if "run" in step:
                    self.assertNotIn("${{", step["run"])

    def test_triggers_and_action_pins(self):
        triggers = self.workflow["on"]
        self.assertEqual(triggers, {"schedule": [{"cron": "17 4 * * *"}], "workflow_dispatch": {}})
        original = (WORKFLOWS / "engine-release.yml").read_text()
        expected = {
            action for action in re.findall(r"uses: (\S+)", original)
            if action.split("@")[0] in {"actions/checkout", "actions/setup-node", "pnpm/action-setup"}
        }
        actions = [step for step in self.workflow["jobs"]["plan"]["steps"] if "uses" in step]
        self.assertEqual({step["uses"] for step in actions}, expected)
        self.assertEqual(len(actions), 3)
        for step in actions:
            self.assertRegex(step["uses"], r"@[0-9a-f]{40}$")
        checkout = next(step for step in actions if step["uses"].startswith("actions/checkout@"))
        self.assertEqual(checkout["with"]["ref"], "${{ github.sha }}")
        self.assertEqual(checkout["with"]["fetch-depth"], 0)
        self.assertIs(checkout["with"]["persist-credentials"], False)
