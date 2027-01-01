"""Merge-group batches: every merged PR meets the fragment, release and engine marker rules on its own."""

import os
from pathlib import Path
import shutil
import subprocess
import textwrap
import unittest
from unittest.mock import patch

from tests._isolation import PROCESS_HANG_TIMEOUT, isolate_module
from tests.test_repo import git, git_fixture, repo, write
from tools.repo_common import SKILL_PATH
from tools.repo_versions import release_plan

setUpModule = isolate_module
ROOT = Path(__file__).resolve().parents[1]
HELPER = "tools/batch_merges.py"
MARKER_DIR = SKILL_PATH + "engine-changes"
COUNT_ERROR = "guarded changes require exactly one new fragment (found %d)"


class Batch(unittest.TestCase):
    def setUp(self):
        self.root = git_fixture(self)
        self.base = self.rev()

    def rev(self, ref="HEAD"):
        return git(self.root, "rev-parse", ref).strip()

    def commit(self, message="change"):
        git(self.root, "add", "-A")
        git(self.root, "commit", "-qm", message)
        return self.rev()

    def branch(self, name, fragments=1, *, start=None, guarded=True):
        git(self.root, "checkout", "-q", "-b", name, start or self.base)
        write(self.root, (SKILL_PATH if guarded else "docs/") + f"references/{name}.md", f"# {name}\n")
        for index in range(fragments):
            write(self.root, f"changes/{name}-{index}.md", repo.FIX_FRAGMENT)
        self.commit(name)
        return name

    def land(self, *names, start=None):
        git(self.root, "checkout", "-q", "--detach", start or self.base)
        for name in names:
            git(self.root, "merge", "-q", "--no-ff", "--no-edit", name)

    def seal(self, outside=None, *, digit="f"):
        """Append the land queue's commit: the markers of the batch replaced by one empty file."""
        shutil.rmtree(Path(self.root, MARKER_DIR), ignore_errors=True)
        write(self.root, f"{MARKER_DIR}/{digit * 64}", "")
        if outside:
            write(self.root, outside, "x")
        return self.commit("seal")

    def errors(self, base=None, *, merge_group=True):
        return repo.run_checks(self.root, base or self.base, merge_group=merge_group).errors

    def assert_refused(self, message, ref="HEAD", **options):
        """Exactly one error, and it names the merge that broke the rule."""
        self.assertEqual(self.errors(**options), [f"fragment: merge {self.rev(ref)[:12]}: {message}"])

    def release(self, cut, *, trailer=True):
        git(self.root, "checkout", "-q", "-b", "release", cut)
        version, replacements, fragments = release_plan(self.root, cut)
        for path, text in replacements.items():
            write(self.root, path, text)
        for path in fragments:
            os.remove(os.path.join(self.root, path))
        self.commit(f"Release v{version}" + (f" (cut {cut})" if trailer else ""))

    def test_each_guarded_pr_needs_exactly_one_fragment(self):
        self.branch("one")
        for name, count in (("two", 1), ("none", 0), ("many", 2)):
            self.branch(name, count)
        self.branch("docs", 0, guarded=False)
        for names in (("one", "two"), ("one", "docs"), ("docs", "one", "two")):
            with self.subTest(names=names):
                self.land(*names)
                self.assertEqual(self.errors(), [])
        for name, count in (("none", 0), ("many", 2)):
            with self.subTest(second=name):
                self.land("one", name)
                self.assert_refused(COUNT_ERROR % count)
            with self.subTest(first=name):
                self.land(name, "one")
                self.assert_refused(COUNT_ERROR % count, "HEAD^1")

    def test_sealed_batch_is_audited_pr_by_pr(self):
        write(self.root, f"{MARKER_DIR}/{'a' * 16}", "")
        self.base = self.commit("legacy marker")
        self.branch("one")
        self.branch("two")
        self.branch("bare", 0)
        for names in (("one", "two"), ("one",)):
            with self.subTest(names=names):
                self.land(*names)
                self.seal()
                self.assertEqual(self.errors(), [])
        for names in (("bare", "one"), ("bare",)):
            with self.subTest(names=names):
                self.land(*names)
                merge = self.rev(f"HEAD~{len(names) - 1}")
                self.seal()
                self.assertEqual(self.errors(), [f"fragment: merge {merge[:12]}: {COUNT_ERROR % 0}"])
        with self.subTest("one byte outside the markers: the whole range is checked"):
            self.land("one", "two")
            self.seal("docs/smuggled.md")
            self.assertEqual(self.errors(), ["fragment: " + COUNT_ERROR % 2])

    def test_two_trailing_seals_are_a_malformed_tail(self):
        self.branch("one")
        self.branch("bare", 0)
        for names in (("bare", "one"), ("bare",)):
            for case, second in (("two seals", {"digit": "e"}), ("seal then commit", {"outside": "docs/late.md"})):
                with self.subTest(names=names, case=case):
                    self.land(*names)
                    self.seal()
                    self.seal(**second)
                    self.assertEqual(self.errors(), [
                        "merge-group: malformed batch tail: 2 one-parent commits follow the merges and they change "
                        "markers, where only one seal may: rebuild the batch"])
                    result = subprocess.run(["python3", "-I", str(ROOT / HELPER), self.base], cwd=self.root,
                                            capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn("cannot inspect the batch", result.stderr)

    def test_stacked_prs_are_checked_separately(self):
        self.branch("lower")
        self.branch("upper", start="lower")
        self.branch("bare", 0, start="lower")
        self.land("lower", "upper")
        self.assertEqual(self.errors(), [])
        self.land("lower", "bare")
        self.assert_refused(COUNT_ERROR % 0)

    def test_pr_that_merged_a_newer_main_is_checked_on_its_net_change(self):
        self.branch("updated")
        self.branch("other")
        self.land(self.branch("landed"))
        newer = self.rev()
        git(self.root, "checkout", "-q", "updated")
        git(self.root, "merge", "-q", "--no-ff", "--no-edit", newer)
        for names in (("other", "updated"), ("updated", "other")):
            with self.subTest(names=names):
                self.land(*names, start=newer)
                self.assertEqual(self.errors(newer), [])

    def test_release_in_a_batch(self):
        write(self.root, repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT)
        self.base = self.commit("pending fragment")
        self.branch("feature")
        self.branch("bare", 0)
        self.release(self.base)
        for names in (("release", "feature"), ("feature", "release")):
            with self.subTest(names=names):
                self.land(*names)
                self.assertEqual(self.errors(), [])
        with self.subTest("a release does not hide an earlier PR without a fragment"):
            self.land("bare", "release")
            self.assert_refused(COUNT_ERROR % 0, "HEAD^1")
        with self.subTest("a release does not hide a later PR without a fragment"):
            self.land("release", "bare")
            self.assert_refused(COUNT_ERROR % 0)

    def test_release_that_does_not_apply_to_its_first_parent_is_refused(self):
        write(self.root, repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT)
        self.base = self.commit("pending fragment")
        self.branch("feature")
        self.release(self.base, trailer=False)
        self.land("release", "feature")
        self.assertEqual(self.errors(), [])
        with self.subTest("no recorded cut and the base moved"):
            self.land("feature", "release")
            errors = self.errors()
            self.assertTrue(errors)
            self.assertTrue(all(error.startswith(f"fragment: merge {self.rev()[:12]}: ") for error in errors), errors)
        with self.subTest("the target branch moved past the batch"):
            git(self.root, "checkout", "-q", "-b", "moved", self.base)
            write(self.root, "docs/moved.md", "# Moved\n")
            moved = self.commit("moved")
            self.land("release", "feature")
            self.assert_refused("the base advanced; regenerate the release from the current default branch",
                                "HEAD^1", base=moved)

    def test_other_shapes_keep_the_single_range_rule(self):
        single = ["fragment: " + COUNT_ERROR % 2]
        self.branch("one")
        self.branch("two")
        self.land("one", "two")
        with self.subTest("pull request"):
            self.assertEqual(self.errors(merge_group=False), single)
        with self.subTest("uncommitted change"):
            write(self.root, "dirty.txt", "# Dirty\n")
            self.assertEqual(self.errors(), ["merge-group: 1 uncommitted path(s), first dirty.txt: "
                                             "only a clean checkout can be checked merge by merge", *single])
            os.remove(os.path.join(self.root, "dirty.txt"))
        with self.subTest("a linear commit after the merges"):
            write(self.root, "docs/linear.md", "# Linear\n")
            self.commit()
            self.assertEqual(self.errors(), single)
        with self.subTest("octopus merge"):
            self.branch("docs", 0, guarded=False)
            self.branch("more", 0, guarded=False)
            self.land("one", "two")
            git(self.root, "merge", "-q", "--no-ff", "--no-edit", "docs", "more")
            self.assertEqual(len(git(self.root, "show", "-s", "--format=%P").split()), 3)
            self.assertEqual(self.errors(), single)
        with self.subTest("squash commits"):
            git(self.root, "checkout", "-q", "--detach", self.base)
            git(self.root, "cherry-pick", "one", "two")
            self.assertEqual(self.errors(), single)
        with self.subTest("one merge"):
            self.land(self.branch("pair", 2))
            self.assertEqual(self.errors(), single)
        with self.subTest("unknown base"):
            self.assertTrue(self.errors("missing-ref")[0].startswith("version-git: "))

    def test_marker_check_runs_once_for_the_batch_and_fails_closed(self):
        write(self.root, ".gitignore", "__pycache__/\nnode_modules\nmarker-args\n")
        self.base = self.commit("ignore dependencies")
        self.branch("one")
        self.branch("docs", 0, guarded=False)
        for name, path in (("engine", ".nvmrc"), ("other-engine", ".github/workflows/native-engine.yml")):
            git(self.root, "checkout", "-q", "-b", name, self.base)
            write(self.root, path, "{}\n")
            self.commit(name)
        args = Path(self.root, "marker-args")

        def marker_cli(code, message):
            write(self.root, "engine/node_modules/knip/package.json", "{}")
            node = "engine/node_modules/.bin/node"
            write(self.root, node, f"#!/bin/sh\nprintf '%s\\n' \"$@\" > marker-args\n{message}\nexit {code}\n")
            os.chmod(os.path.join(self.root, node), 0o755)

        self.land("engine", "other-engine")
        report = repo.run_checks(self.root, self.base, merge_group=True)
        self.assertEqual(report.errors, [])
        self.assertTrue(any("engine dependencies are not installed" in note for note in report.compact_notes))
        for code, message, expected in (
            (0, "", []),
            (1, "echo 'merge a: missing'; echo 'merge b: missing'",
             ["engine-marker: merge a: missing", "engine-marker: merge b: missing"]),
            (2, "", ["engine-marker: the marker check exited 2"]),
        ):
            with self.subTest(code=code):
                marker_cli(code, message)
                self.assertEqual(self.errors(), expected)
                self.assertEqual(args.read_text().splitlines(), [
                    "engine/tooling/engine-marker.ts", "--check", "--merge-group", "--base", self.base])
        args.unlink()
        for names in (("one", "docs"), ("engine",)):
            with self.subTest(names=names):
                self.land(*names)
                self.assertEqual(self.errors(), [])
                self.assertFalse(args.exists())

    def select_suite(self, event, base=None):
        """Run the real TypeScript selection step in the fixture and return its outputs."""
        workflow = (ROOT / ".github/workflows/typescript.yml").read_text(encoding="utf-8")
        step = workflow.split("- name: Check whether the candidate changes suite paths\n", 1)[1]
        script = textwrap.dedent(step.split("        run: |\n", 1)[1].split("\n\n  ", 1)[0])
        output = Path(self.root, ".git/selection")
        output.unlink(missing_ok=True)
        env = {**os.environ, "GITHUB_EVENT_NAME": event, "GITHUB_OUTPUT": str(output), "PRIOR": "",
               "CANDIDATE_BASE": base or self.base}
        result = subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", script], cwd=self.root,
                                env=env, capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT)
        self.assertEqual(result.returncode, 0, result.stderr)
        return output.read_text().split()

    @unittest.skipUnless(shutil.which("bash"), "requires bash from the workflow runner")
    def test_typescript_suite_runs_when_a_batch_cancels_its_engine_changes(self):
        full, skipped = (["run_suite=" + suite, "run_references=false"] for suite in ("true", "false"))
        os.makedirs(os.path.join(self.root, "tools"), exist_ok=True)
        shutil.copy(ROOT / HELPER, os.path.join(self.root, HELPER))
        self.base = self.commit("helper")
        landing = ("merge_group", "workflow_dispatch", "schedule")
        for name, path in (("engine", "engine/"), ("pin", "")):
            path += ".nvmrc"
            git(self.root, "checkout", "-q", "-b", name, self.base)
            write(self.root, path, "1\n")
            write(self.root, f"{SKILL_PATH}engine-changes/0123456789abcdef", "")
            self.commit(name)
            git(self.root, "checkout", "-q", "-b", f"{name}-undo")
            os.remove(os.path.join(self.root, path))
            self.commit(f"{name} undo")
            self.land(name, f"{name}-undo")
            for event in landing:
                with self.subTest(undone=path, event=event):
                    self.assertEqual(self.select_suite(event), full)
            with self.subTest(undone=path, event="pull_request"):
                self.assertEqual(self.select_suite("pull_request"), skipped)
            self.land(name, f"{name}-undo")
            self.seal()
            with self.subTest(undone=path, shape="sealed"):
                self.assertEqual(self.select_suite("workflow_dispatch"), full)
            self.land(name, f"{name}-undo")
            self.seal("docs/smuggled.md")
            with self.subTest(undone=path, shape="not a seal"):
                self.assertEqual(self.select_suite("workflow_dispatch"), full)
            self.land(f"{name}-undo")
            with self.subTest(undone=path, shape="one merge"):
                self.assertEqual(self.select_suite("merge_group"), skipped)
        for name in ("docs", "more-docs"):
            self.branch(name, 0, guarded=False)
        self.land("docs", "more-docs")
        for event in (*landing, "pull_request"):
            with self.subTest(batch="docs", event=event):
                self.assertEqual(self.select_suite(event), skipped)
        self.land("docs", "more-docs")
        self.seal()
        with self.subTest(batch="docs", shape="sealed"):
            self.assertEqual(self.select_suite("workflow_dispatch"), skipped)
        self.seal(digit="e")
        with self.subTest(batch="docs", shape="two seals"):
            self.assertEqual(self.select_suite("workflow_dispatch"), full)
        with self.subTest("unknown base"):
            self.assertEqual(self.select_suite("merge_group", "f" * 40), full)
        for broken in ("import sys; sys.exit(2)\n", "raise RuntimeError\n"):
            with self.subTest(broken=broken):
                write(self.root, HELPER, broken)
                self.assertEqual(self.select_suite("merge_group"), full)
        for args in (["missing-ref"], []):
            with self.subTest(args=args):
                result = subprocess.run(["python3", "-I", str(ROOT / HELPER), *args], cwd=self.root,
                                        capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT)
                self.assertEqual(result.returncode, 2)
                self.assertIn("cannot inspect the batch", result.stderr)

    def test_cli_applies_the_batch_rule(self):
        self.branch("one")
        self.branch("none", 0)
        self.land("one", "none")
        lines = []
        with patch.dict(os.environ, CI="true"):
            rc = repo.cmd_check(self.root, self.base, out=lines.append, merge_group=True)
        self.assertEqual(rc, 1, lines)
        self.assertIn(COUNT_ERROR % 0, "\n".join(lines))


if __name__ == "__main__":
    unittest.main()
