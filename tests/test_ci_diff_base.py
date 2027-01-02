"""Pull request jobs diff against the first parent of the merge commit they check out (#1868)."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests.test_repo import git, git_fixture, repo, write
from tools import ci_diff_base, unit_shards

setUpModule = isolate_module
ROOT = Path(__file__).resolve().parents[1]
FULL = "github.event.merge_group.base_sha || github.event.pull_request.base.sha || github.event.before"
PR_OR_MG = "github.event.merge_group.base_sha || github.event.pull_request.base.sha"
PR_ONLY = "github.event.pull_request.base.sha"
PLACES = (
    ("validate", "validate", "selection", "AO_BASE", PR_OR_MG),
    ("validate", "validate", "Check required sections in skill PR bodies", "PR_BASE", PR_OR_MG),
    ("validate", "validate", "rules", "PR_BASE", PR_OR_MG),
    ("typescript", "ts-selection", "changes", "CANDIDATE_BASE", FULL),
    ("typescript", "ts-selection", "queue-process-selection", "CANDIDATE_BASE", FULL),
    ("typescript", "ts-unit-and-gates", "oxlint", "CANDIDATE_BASE", FULL),
    ("typescript", "ts-bridge", "Check native compiler coverage", "CANDIDATE_BASE", PR_ONLY),
    ("native-engine", "native-selection", "changes", "CANDIDATE_BASE", FULL),
    ("concurrency", "concurrency", "changes", "CANDIDATE_BASE", PR_ONLY),
)
PR_CHANGES = {"README.md", "changes/pr.md"}


def job(workflow, name):
    text = (ROOT / f".github/workflows/{workflow}.yml").read_text(encoding="utf-8")
    body = re.split(r"\n  [\w-]+:\n", text.split(f"\n  {name}:\n", 1)[1], maxsplit=1)[0]
    steps = {}
    for step in body.split("\n      - ")[1:]:
        for key in ("id", "name"):
            if found := re.search(rf"(?m)^(?:        )?{key}: (.+)$", step):
                steps[found[1]] = step
    outputs = body.split("\n    outputs:\n", 1)[1].split("\n    steps:", 1)[0] if "\n    outputs:\n" in body else ""
    return steps, dict(re.findall(r"(?m)^      (\w+): \$\{\{ (.+) \}\}$", outputs))


def step_env(step):
    return dict(re.findall(r"(?m)^          ([A-Z_]+): \$\{\{ (.+) \}\}$", step))


class Workflow:
    """Evaluate the expressions that give a step its diff base, running the base step in the checkout."""

    def __init__(self, test, root, name, payload, *, spawn=False):
        self.test, self.root, self.name, self.payload, self.spawn = test, root, name, payload, spawn

    def place(self, workflow, job_name, step, variable):
        steps, _ = job(workflow, job_name)
        return self.resolve(workflow, job_name, step_env(steps[step])[variable])

    def resolve(self, workflow, job_name, expression):
        for term in expression.split(" || "):
            if found := re.fullmatch(r"steps\.([\w-]+)\.outputs\.(\w+)", term):
                value = self.run_step(workflow, job_name, found[1])[found[2]]
            elif found := re.fullmatch(r"needs\.([\w-]+)\.outputs\.(\w+)", term):
                value = self.resolve(workflow, found[1], job(workflow, found[1])[1][found[2]])
            elif term == "inputs.base_sha":
                value = self.payload.get("inputs", {}).get("base_sha", "")
            else:
                self.test.assertTrue(term.startswith("github.event."), term)
                value = self.payload
                for key in term.removeprefix("github.event.").split("."):
                    value = value.get(key, {}) if isinstance(value, dict) else {}
                value = value if isinstance(value, str) else ""
            if value:
                return value
        return ""

    def run_step(self, workflow, job_name, step_id):
        step = job(workflow, job_name)[0][step_id]
        self.test.assertIn("\n        run: python3 -I tools/ci_diff_base.py", step)
        env = {key: self.resolve(workflow, job_name, value) for key, value in step_env(step).items()}
        with tempfile.TemporaryDirectory() as scratch:
            event, output = Path(scratch, "event.json"), Path(scratch, "output")
            event.write_text(json.dumps(self.payload), encoding="utf-8")
            env |= {"GITHUB_EVENT_NAME": self.name, "GITHUB_EVENT_PATH": str(event), "GITHUB_OUTPUT": str(output)}
            if self.spawn:
                checked = subprocess.run([sys.executable, "-I", str(ROOT / "tools/ci_diff_base.py")], cwd=self.root,
                                         capture_output=True, text=True, timeout=30, env=dict(os.environ, **env))
                self.test.assertEqual(checked.returncode, 0, checked.stderr)
            else:
                with patch("builtins.print"):
                    ci_diff_base.main(env, lambda *args: git(self.root, *args))
            return dict(line.split("=", 1) for line in output.read_text(encoding="utf-8").splitlines())


class MergeRefBase(unittest.TestCase):
    def merge_ref(self, fragments=("changes/pr.md",), *, landed=True,
                  change="skills/agent-orchestration/references/repo-policy.md"):
        """Build GitHub's refs/pull/N/merge after another pull request landed with its own fragment."""
        root = git_fixture(self)
        event_base, default = (git(root, *args).strip() for args in (("rev-parse", "HEAD"), ("branch", "--show-current")))
        git(root, "switch", "-qc", "pull-request")
        repo._append(root, change, "\nA pull request note.\n")
        for path in fragments:
            write(root, path, repo.FIX_FRAGMENT)
        git(root, "add", "-A")
        git(root, "commit", "-qm", "pull request")
        head = git(root, "rev-parse", "HEAD").strip()
        git(root, "switch", "-q", default)
        if landed:
            write(root, "changes/landed.md", repo.FIX_FRAGMENT)
            repo._append(root, "tools/repo.py", "\n# Another pull request.\n")
            git(root, "add", "-A")
            git(root, "commit", "-qm", "landed")
        main = git(root, "rev-parse", "HEAD").strip()
        git(root, "switch", "-q", "--detach", main)
        git(root, "merge", "-q", "--no-ff", "--no-edit", head)
        payload = {"pull_request": {"base": {"sha": event_base}, "head": {"sha": head}}}
        return root, Workflow(self, root, "pull_request", payload), main, event_base

    def test_pull_request_jobs_diff_against_the_merge_commits_first_parent(self):
        root, workflow, main, event_base = self.merge_ref()
        self.assertNotEqual(main, event_base)
        workflow.spawn = True
        for name, job_name, step, variable, _ in PLACES:
            with self.subTest(workflow=name, job=job_name, step=step):
                self.assertEqual(workflow.place(name, job_name, step, variable), main)

    def test_merge_queue_push_and_other_events_keep_the_event_base(self):
        root, *_ = self.merge_ref()
        for event, payload in (("merge_group", {"merge_group": {"base_sha": "a" * 40}}), ("push", {"before": "b" * 40}),
                               ("workflow_dispatch", {})):
            workflow, original = Workflow(self, root, event, payload), Workflow(self, root, event, payload)
            for name, job_name, step, variable, expression in PLACES:
                with self.subTest(event=event, workflow=name, job=job_name, step=step):
                    self.assertEqual(workflow.place(name, job_name, step, variable),
                                     original.resolve(name, job_name, expression))

    def test_batch_input_wins_over_the_callers_event_base(self):
        root, *_ = self.merge_ref()
        for event, payload in (("workflow_dispatch", {}), ("schedule", {}), ("push", {"before": "b" * 40}),
                               ("pull_request_target", {"pull_request": {"base": {"sha": "b" * 40}}})):
            workflow = Workflow(self, root, event, payload | {"inputs": {"base_sha": "c" * 40}})
            for name, job_name, step, variable, expression in PLACES:
                if expression != PR_ONLY:
                    with self.subTest(event=event, workflow=name, job=job_name, step=step):
                        self.assertEqual(workflow.place(name, job_name, step, variable), "c" * 40)

    def test_check_pr_uses_diff_base_computed_before_it(self):
        text = (ROOT / ".github/workflows/validate.yml").read_text(encoding="utf-8")
        body = re.split(r"\n  [\w-]+:\n", text.split("\n  validate:\n", 1)[1], maxsplit=1)[0]
        diff_pos = body.index("        id: diff-base\n")
        check_pr_pos = body.index("      - name: Check required sections in skill PR bodies\n")
        self.assertLess(diff_pos, check_pr_pos)
        steps, _ = job("validate", "validate")
        diff_step = steps["diff-base"]
        self.assertIn("if: github.event_name == 'pull_request' || github.event_name == 'merge_group' "
                      "|| inputs.base_sha != ''\n", diff_step)
        self.assertNotIn("METADATA_ONLY", diff_step)
        check_pr_step = steps["Check required sections in skill PR bodies"]
        self.assertEqual(step_env(check_pr_step).get("PR_BASE"), "steps.diff-base.outputs.sha")
        self.assertIn('python3 -I tools/repo.py check-pr --base "${PR_BASE:-origin/$BASE_REF}" --body-file "$body_file"',
                      check_pr_step)

    def test_fragment_rule_counts_only_the_pull_requests_fragments(self):
        for fragments, landed, error in (
            (("changes/pr.md",), True, None),
            (("changes/pr.md",), False, None),
            (("changes/pr.md", "changes/pr-second.md"), True, "found 2"),
            ((), True, "found 0"),
        ):
            with self.subTest(fragments=fragments, landed=landed):
                root, workflow, *_ = self.merge_ref(fragments, landed=landed)
                base = workflow.place("validate", "validate", "rules", "PR_BASE")
                errors = [error for error in repo.run_checks(root, base=base).errors if error.startswith("fragment:")]
                if error is None:
                    self.assertEqual(errors, [])
                else:
                    self.assertEqual(errors, [f"fragment: guarded changes require exactly one new fragment ({error})"])

    def test_unit_selection_selects_only_the_pull_requests_shards(self):
        root, workflow, *_ = self.merge_ref(change="README.md")
        base = workflow.place("validate", "validate", "selection", "AO_BASE")
        changed = unit_shards.changed_unit_paths(Path(root), base)
        with tempfile.TemporaryDirectory() as policy:
            write(policy, "tools/versions.json", json.dumps({"unit_shards": {"target_seconds": 4, "min_count": 4}}))
            estimates = {**dict.fromkeys(unit_shards.FRAGMENT_TESTS, 0.25), "test_alpha.Alpha.test_one": 2,
                         "test_beta.Beta.test_two": 1}
            self.assertEqual(unit_shards.select_shards(Path(policy), changed, estimates, 4), ["1/4"])
        self.assertEqual(changed, PR_CHANGES)


class DiffBase(unittest.TestCase):
    PAYLOAD = {"pull_request": {"head": {"sha": "c" * 40}}}

    def base(self, parents, environ=None, payload=PAYLOAD):
        with tempfile.TemporaryDirectory() as scratch:
            event, output = Path(scratch, "event.json"), Path(scratch, "output")
            event.write_text(json.dumps(payload), encoding="utf-8")
            environ = {"GITHUB_EVENT_NAME": "pull_request", "GITHUB_EVENT_PATH": str(event),
                       "GITHUB_OUTPUT": str(output), "EVENT_BASE": "e" * 40, **(environ or {})}
            calls = []

            def run(*args):
                calls.append(args)
                if isinstance(parents, Exception):
                    raise parents
                return " ".join(["d" * 40, *parents]) + "\n"

            with patch("builtins.print") as printed:
                self.assertEqual(ci_diff_base.main(environ, run), 0)
            lines = [" ".join(map(str, call.args)) for call in printed.call_args_list]
            return output.read_text(encoding="utf-8"), lines, calls

    def test_merge_commit_of_the_head_gives_its_first_parent(self):
        output, lines, calls = self.base(["a" * 40, "c" * 40])
        self.assertEqual(output, f"sha={'a' * 40}\n")
        self.assertEqual(calls, [("rev-list", "--parents", "-n", "1", "HEAD")])
        self.assertFalse(any("::warning::" in line for line in lines))

    def test_other_checkouts_keep_the_event_base_with_a_warning(self):
        for parents in ([], ["a" * 40], ["a" * 40, "f" * 40], ["a" * 40, "c" * 40, "f" * 40],
                        subprocess.CalledProcessError(128, "git")):
            with self.subTest(parents=parents):
                output, lines, _ = self.base(parents)
                self.assertEqual(output, f"sha={'e' * 40}\n")
                self.assertTrue(any(line.startswith("::warning::") and "fetch-depth: 0" in line for line in lines))
        output, lines, calls = self.base(["a" * 40, "c" * 40], payload={"pull_request": None})
        self.assertEqual((output, calls), (f"sha={'e' * 40}\n", []))

    def test_other_events_never_read_git_or_the_event(self):
        for event in ("merge_group", "push", "workflow_dispatch", "pull_request_target"):
            with self.subTest(event=event):
                output, lines, calls = self.base(["a" * 40, "c" * 40], {"GITHUB_EVENT_NAME": event,
                                                                         "GITHUB_EVENT_PATH": "/missing"})
                self.assertEqual((output, calls), (f"sha={'e' * 40}\n", []))
                self.assertFalse(any("::warning::" in line for line in lines))


if __name__ == "__main__":
    unittest.main()
