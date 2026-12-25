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

    def committed(self, root, base="HEAD~1"):
        git(root, "add", "-A")
        git(root, "commit", "-qm", "change")
        body = tempfile.NamedTemporaryFile("w", suffix=".md", delete=False)  # outside the repo: not a change
        body.close()
        self.addCleanup(os.remove, body.name)
        lines = []
        rc = repo.cmd_check_pr(root, base, body.name, out=lines.append)
        return (not fragment_errors(root, base, "HEAD"), rc == 0, lines)

    def diverged(self, marker_text):
        """A merge base with a marker, then a base branch `adv` that deletes it; the PR branch is checked out."""
        root = self.fixture(lambda r: write(r, MARKER, marker_text))
        git(root, "checkout", "-q", "-b", "adv")
        git(root, "rm", "-q", MARKER)
        git(root, "commit", "-qm", "base advances")
        git(root, "checkout", "-q", "-")
        return root

    def worktree_case(self, before, change, sites=3):
        root = self.fixture(before)
        change(root)
        self.assertEqual(self.outcomes(root)[:sites], (False,) * sites)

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

    def test_diverged_base_emptied_non_empty_marker_is_not_inert(self):
        root = self.diverged("text\n")
        write(root, MARKER, "")
        self.assertEqual(self.outcomes(root, "adv"), (False, False, False))
        write(root, repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT)
        guard, check_pr, lines = self.committed(root, "adv")
        self.assertEqual((guard, check_pr), (True, False), lines)
        self.assertIn("error: check-pr: expected one ## Generality section", lines)

    def test_diverged_base_deleting_an_empty_marker_is_inert(self):
        root = self.diverged("")
        os.remove(os.path.join(root, MARKER))
        self.assertEqual(self.outcomes(root, "adv"), (True, True, True))
        guard, check_pr, lines = self.committed(root, "adv")
        self.assertEqual((guard, check_pr), (True, True), lines)
        self.assertEqual(self.outcomes(root, "adv"), (True, True, True))

    def test_empty_marker_replaced_by_a_dangling_symlink_is_not_inert(self):
        def change(root):
            os.remove(os.path.join(root, MARKER))
            os.symlink(os.path.join(root, "missing"), os.path.join(root, MARKER))
        self.assert_case(change, False, before=lambda r: write(r, MARKER, ""))

    def test_marker_under_a_symlinked_folder_is_not_inert(self):
        target = tempfile.mkdtemp()
        self.addCleanup(lambda: (os.remove(os.path.join(target, os.path.basename(MARKER))), os.rmdir(target)))
        write(target, os.path.basename(MARKER), "")

        def change(root):  # the folder turns into an ignored symlink to an empty marker elsewhere
            folder = os.path.join(root, os.path.dirname(MARKER))
            os.remove(os.path.join(root, MARKER))
            os.rmdir(folder)
            os.symlink(target, folder)
            with open(os.path.join(root, ".git", "info", "exclude"), "a", encoding="utf-8") as fh:
                fh.write("/" + os.path.dirname(MARKER) + "\n")
        self.worktree_case(lambda r: write(r, MARKER, ""), change)

    @unittest.skipIf(os.geteuid() == 0, "root reads a mode-000 folder")
    def test_marker_in_an_unreadable_folder_is_not_inert(self):
        def change(root):
            folder = os.path.join(root, os.path.dirname(MARKER))
            write(root, MARKER, "text\n")
            os.chmod(folder, 0)
            self.addCleanup(os.chmod, folder, 0o755)
        # Guard and shards only: `git diff --` lists no path in an unreadable folder (exit 0), so the gate replay
        # never sees one, marker or not.
        self.worktree_case(lambda r: write(r, MARKER, ""), change, sites=2)

    def test_mode_only_change_of_an_empty_marker_is_not_inert(self):
        self.assert_case(lambda r: os.chmod(os.path.join(r, MARKER), 0o755), False, before=lambda r: write(r, MARKER, ""))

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
