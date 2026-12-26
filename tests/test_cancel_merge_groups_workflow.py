"""Contract tests for the consolidated cancel-obsolete-merge-groups workflow."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parent.parent
WORKFLOWS = ROOT / ".github/workflows"
TARGET_WORKFLOWS = ("native-engine.yml", "typescript.yml", "validate.yml")
CONSOLIDATED = WORKFLOWS / "cancel-obsolete-merge-groups.yml"


def read_workflow(name: str) -> str:
    return (WORKFLOWS / name).read_text(encoding="utf-8")


class CancelObsoleteMergeGroupsWorkflowTests(unittest.TestCase):
    def test_old_per_workflow_cancel_jobs_are_removed(self) -> None:
        for name in TARGET_WORKFLOWS:
            with self.subTest(workflow=name):
                text = read_workflow(name)
                self.assertNotIn("\n  cancel-obsolete-merge-groups:\n", text)
                self.assertNotIn("cancel-obsolete-merge-groups.ts", text)

    def test_new_workflow_has_triggers_concurrency_and_minimal_permissions(self) -> None:
        self.assertTrue(CONSOLIDATED.is_file(), f"missing {CONSOLIDATED}")
        text = CONSOLIDATED.read_text(encoding="utf-8")

        # Triggers: merge_group, push to main, workflow_run (completed) of the 3 workflows
        self.assertRegex(text, r"(?m)^  merge_group:\s*$")
        self.assertRegex(text, r"(?m)^  push:\s*\n    branches: \[main\]\s*$")
        self.assertIn("workflow_run:", text)
        self.assertIn("types: [completed]", text)
        self.assertIn("branches: ['gh-readonly-queue/**']", text)
        for workflow_name in ("Native engine", "TypeScript", "validate"):
            self.assertIn(workflow_name, text)

        # Concurrency block without cancelling in-progress runs of itself
        match = re.search(r"(?m)^concurrency:\n((?:  .+\n)+)", text)
        self.assertIsNotNone(match, "missing top-level concurrency block")
        concurrency = match.group(1)
        self.assertIn("group:", concurrency)
        self.assertIn("cancel-in-progress: false", concurrency)

        # Minimal permissions: actions: write, contents: read, pull-requests: read (GraphQL mergeQueue)
        self.assertIn("actions: write", text)
        self.assertIn("contents: read", text)
        self.assertIn("pull-requests: read", text)
        self.assertNotIn("pull-requests: write", text)
        self.assertNotIn("issues: write", text)

        # Actions pinned by 40-char SHA
        uses = re.findall(r"(?m)^\s*-?\s*uses:\s*(\S+)", text)
        self.assertTrue(uses, "expected at least one uses: step")
        for ref in uses:
            self.assertRegex(ref, r"^[^@]+@[0-9a-f]{40}$", f"action not pinned by SHA: {ref}")

        # Must not swallow failures (fail-closed must exit non-zero)
        self.assertNotIn("continue-on-error: true", text)

        # Fetches and runs trusted default-branch script without PR checkout or expression interpolation in run
        self.assertNotIn("actions/checkout", text)
        self.assertIn("cancel-obsolete-merge-groups.ts", text)
        self.assertIn("native-engine.yml,typescript.yml,validate.yml", text)
        run_block = text.split("        run: |\n", 1)[1]
        self.assertNotIn("${{", run_block)

        # Runs on merge_group, push, and merge_group workflow_run completions
        self.assertIn("github.event_name != 'workflow_run' || github.event.workflow_run.event == 'merge_group'", text)


if __name__ == "__main__":
    unittest.main()
