"""An engine-change marker is inert only as an empty regular 100644 file, or the deletion of one (#842).

Each case is checked in the four places that skip work for a marker, which must agree: the fragment guard
(working tree and committed head), the unit-shard selection, the gate replay and the check-pr body rule.
"""

import os
import tempfile
import unittest

from tests._isolation import isolate_module
from tests.test_repo import git, git_fixture, repo, write
from tools import gate_diff, unit_shards
from tools.repo_common import Report, SKILL_PATH, sh
from tools.repo_versions import check_base

setUpModule = isolate_module
MARKER = SKILL_PATH + "engine-changes/0123456789ab"


def fragment_errors(root, base, head=None):
    report = Report()
    check_base(root, report, base, sh, head)
    return [error for error in report.errors if error.startswith("fragment")]


class EngineMarkers(unittest.TestCase):
    def fixture(self, before=None):
        root = git_fixture(self)
        if before:
            before(root)
            git(root, "add", "-A")
            git(root, "commit", "-qm", "before")
        return root

    def outcomes(self, root, base="HEAD"):
        """(fragment guard, unit shards, gate replay) for the current change: True means the marker was skipped."""
        return (not fragment_errors(root, base),
                unit_shards.select_shards(root, unit_shards.changed_unit_paths(root, base), {}, 2) == [],
                not gate_diff.replay_needed(root, base))

    def committed(self, root):
        git(root, "add", "-A")
        git(root, "commit", "-qm", "change")
        body = tempfile.NamedTemporaryFile("w", suffix=".md", delete=False)  # outside the repo: not a change
        body.close()
        self.addCleanup(os.remove, body.name)
        lines = []
        rc = repo.cmd_check_pr(root, "HEAD~1", body.name, out=lines.append)
        return (not fragment_errors(root, "HEAD~1", "HEAD"), rc == 0, lines)

    def assert_case(self, change, inert, *, before=None, committed=True, worktree=True):
        root = self.fixture(before)
        change(root)
        if worktree:
            self.assertEqual(self.outcomes(root), (inert, inert, inert))
        if committed:
            guard, check_pr, lines = self.committed(root)
            self.assertEqual((guard, check_pr), (inert, inert), lines)
            self.assertEqual(self.outcomes(root, "HEAD~1"), (inert, inert, inert))

    def test_empty_marker_is_inert(self):
        self.assert_case(lambda r: write(r, MARKER, ""), True)

    def test_deleting_an_empty_marker_is_inert(self):
        self.assert_case(lambda r: os.remove(os.path.join(r, MARKER)), True, before=lambda r: write(r, MARKER, ""))

    def test_nested_path_is_not_a_marker(self):
        self.assert_case(lambda r: write(r, MARKER + "/a", ""), False)

    def test_marker_with_content_is_not_inert(self):
        for data in (b"text\n", b"\xff\xfe"):
            with self.subTest(data=data):
                def change(root, data=data):
                    os.makedirs(os.path.dirname(os.path.join(root, MARKER)), exist_ok=True)
                    with open(os.path.join(root, MARKER), "wb") as fh:
                        fh.write(data)
                self.assert_case(change, False)

    def test_symlinks_are_not_inert(self):
        def to_empty(root):
            write(root, "empty.txt", "")
            os.makedirs(os.path.dirname(os.path.join(root, MARKER)), exist_ok=True)
            os.symlink(os.path.join(root, "empty.txt"), os.path.join(root, MARKER))

        def dangling(root):
            os.makedirs(os.path.dirname(os.path.join(root, MARKER)), exist_ok=True)
            os.symlink(os.path.join(root, "missing"), os.path.join(root, MARKER))
        for change in (to_empty, dangling):
            with self.subTest(change=change.__name__):
                self.assert_case(change, False)

    def test_executable_marker_is_not_inert(self):
        def change(root):
            write(root, MARKER, "")
            os.chmod(os.path.join(root, MARKER), 0o755)
        self.assert_case(change, False)

    @unittest.skipIf(os.geteuid() == 0, "root reads a mode-000 file")
    def test_unreadable_marker_is_not_inert(self):
        def change(root):
            write(root, MARKER, "")
            os.chmod(os.path.join(root, MARKER), 0)
            self.addCleanup(os.chmod, os.path.join(root, MARKER), 0o644)
        self.assert_case(change, False, committed=False)

    def test_gitlink_is_not_inert(self):
        def change(root):  # git add records a nested repository as a gitlink (mode 160000)
            nested = os.path.join(root, MARKER)
            os.makedirs(nested)
            git(nested, "init", "-q")
            git(nested, "commit", "-q", "--allow-empty", "-m", "nested")
        self.assert_case(change, False)

    def test_emptying_or_deleting_a_non_empty_file_is_not_inert(self):
        def before(root):
            write(root, MARKER, "text\n")
        for change in (lambda r: write(r, MARKER, ""), lambda r: os.remove(os.path.join(r, MARKER))):
            with self.subTest(change=change):
                self.assert_case(change, False, before=before)

    def test_marker_with_a_guarded_edit_still_needs_the_skill_body(self):
        root = self.fixture()
        write(root, MARKER, "")
        write(root, repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT)
        with open(os.path.join(root, SKILL_PATH + "SKILL.md"), "a", encoding="utf-8") as fh:
            fh.write("More text.\n")
        guard, check_pr, lines = self.committed(root)
        self.assertEqual((guard, check_pr), (True, False), lines)
        self.assertIn("error: check-pr: expected one ## Generality section", lines)


if __name__ == "__main__":
    unittest.main()
