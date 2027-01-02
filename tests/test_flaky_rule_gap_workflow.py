"""Contract tests for .github/workflows/flaky-rule-gap.yml."""

from pathlib import Path
import re
import unittest

from tests._isolation import isolate_module

setUpModule = isolate_module
WORKFLOWS = Path(__file__).resolve().parents[1] / ".github/workflows"


def read(name):
    return (WORKFLOWS / f"{name}.yml").read_text(encoding="utf-8")


def jobs(text):
    return dict(re.findall(r"^  ([\w-]+):\n((?:    .*\n|\n)*)", text.split("\njobs:\n", 1)[1], re.MULTILINE))


def scripts(text):
    """The body of every run: step, whether it is folded, literal or on one line."""
    return [match[2] for match in re.finditer(r"(?m)^( +)run:((?:.*\n)(?:\1 +.*\n)*)", text)]


class FlakyRuleGapWorkflow(unittest.TestCase):
    def setUp(self):
        self.text = read("flaky-rule-gap")
        self.jobs = jobs(self.text)

    def test_triggers_keep_unfiltered_main_push_and_preserve_dispatch(self):
        triggers = self.text.split("\non:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(re.findall(r"(?m)^  (\w+):", triggers), ["push", "workflow_dispatch"])
        push = triggers.split("  push:\n", 1)[1].split("  workflow_dispatch:\n", 1)[0]
        self.assertIn("    branches: [main]\n", push)
        self.assertNotIn("paths:", push)
        self.assertNotIn("paths-ignore:", push)
        dispatch = triggers.split("  workflow_dispatch:\n", 1)[1]
        self.assertIn("green_pair:", dispatch)

    def test_rule_gap_defers_pnpm_and_restores_warm_cache_only_when_lint_is_needed(self):
        rule_gap = self.jobs["rule-gap"]
        steps = rule_gap.split("\n      - ")[1:]
        defer_idx = next(i for i, step in enumerate(steps) if "flaky-rule-gap.ts --defer-lint" in step)
        self.assertIn("id: check\n", steps[defer_idx])
        before_defer = steps[:defer_idx]
        after_defer = steps[defer_idx + 1:]
        for step in before_defer:
            self.assertNotIn("pnpm", step)
            self.assertNotIn("actions/cache", step)
        self.assertEqual(len(after_defer), 5)
        for step in after_defer:
            self.assertIn("if: steps.check.outputs.needs_lint == 'true'\n", step)

        pnpm_setup, pnpm_paths, cache_restore, install, lint_pass = after_defer
        self.assertIn("uses: pnpm/action-setup@", pnpm_setup)
        self.assertIn("package_json_file: engine/package.json", pnpm_setup)
        self.assertIn("id: pnpm-paths\n", pnpm_paths)
        self.assertIn("pnpm store path", pnpm_paths)
        self.assertIn("pnpm config get cache-dir", pnpm_paths)
        self.assertIn("uses: actions/cache/restore@", cache_restore)
        self.assertNotIn("actions/cache/save@", self.text)

        ts_text = read("typescript")
        ts_cache_action = re.search(r"uses: (actions/cache/restore@[0-9a-f]{40})", ts_text)[1]
        ts_cache_key = re.search(r"(?m)^          key: (.+)$", ts_text.split("with: &pnpm-cache", 1)[1])[1]
        self.assertIn(f"uses: {ts_cache_action}", cache_restore)
        self.assertIn(f"key: {ts_cache_key}", cache_restore)

        self.assertIn("pnpm -C engine install --frozen-lockfile --ignore-scripts --prefer-offline", install)
        self.assertIn("flaky-rule-gap.ts", lint_pass)
        self.assertNotIn("--defer-lint", lint_pass)

    def test_record_green_bisection_stays_lightweight_without_pnpm(self):
        bisection = self.jobs["record-green-bisection"]
        self.assertIn("- *checkout\n", bisection)
        self.assertIn("- *node\n", bisection)
        self.assertNotIn("pnpm", bisection)
        self.assertNotIn("actions/cache", bisection)
        self.assertNotIn("--defer-lint", bisection)

    def test_security_and_checkout_invariants(self):
        self.assertIn("\npermissions: {}\n", self.text)
        self.assertIn("    permissions: { contents: read, issues: write, pull-requests: read }\n", self.jobs["rule-gap"])
        self.assertIn(
            "    permissions: { actions: read, checks: read, contents: read, issues: write }\n",
            self.jobs["record-green-bisection"],
        )
        self.assertIn("fetch-depth: 0", self.text)
        self.assertIn("persist-credentials: false", self.text)
        self.assertIn("package-manager-cache: false", self.text)
        self.assertNotIn("continue-on-error", self.text)
        actions = re.findall(r"(?m)^\s*(?:- )?uses: (\S+)", self.text)
        self.assertEqual(len(actions), 4)
        for action in actions:
            self.assertRegex(action, r"^[^@]+@[0-9a-f]{40}$")
        self.assertTrue(scripts(self.text))
        for script in scripts(self.text):
            self.assertNotIn("${{", script)


if __name__ == "__main__":
    unittest.main()
