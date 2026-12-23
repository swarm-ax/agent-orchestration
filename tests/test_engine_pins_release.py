"""Release planning and pin publication against a local bare remote."""

import json
from pathlib import Path
import unittest
from unittest.mock import patch

from tests import test_repo
from tests._isolation import isolate_module
from tests.test_repo import git, repo, write

setUpModule = isolate_module
PIN = "skills/agent-orchestration/scripts/engine.txt"
TARGETS = ("linux-x64-gnu", "linux-x64-musl", "linux-arm64-gnu", "linux-arm64-musl", "darwin-arm64")
TAG = "engine-v1.0.1"


def pins(version):
    return "".join(f"{version} {target} {str(index) * 64}\n" for index, target in enumerate(TARGETS))


class EnginePins(unittest.TestCase):
    prepare = test_repo.TestRelease.prepare
    run_release = test_repo.TestRelease.run_release

    def setUp(self):
        self.root, self.remote = self.prepare(fragments=((repo.FIX_FRAGMENT_PATH, repo.FIX_FRAGMENT),))
        self.commit("engine/a", "first")
        git(self.root, "tag", "engine-v1.0.0")
        git(self.root, "push", "origin", "refs/tags/engine-v1.0.0")
        self.commit(PIN, pins("1.0.0"))
        self.sha = self.commit("engine/a", "second")
        self.state = dict(repo="acme/widgets", branch="trunk", queue=True, out=lambda line: None, wait_seconds=0)
        self.calls = []
        self.queued = False
        self.url = ""
        self.changed = False
        self.draft = False
        self.finish = True
        self.ready = True
        self.trusted = True
        self.content = pins("1.0.1")

    def commit(self, path, content):
        write(self.root, path, content)
        git(self.root, "add", path)
        git(self.root, "commit", "-qm", "fixture")
        git(self.root, "push", "-q", "origin", "trunk")
        return git(self.root, "rev-parse", "HEAD").strip()

    def run_command(self, argv, cwd):
        self.calls.append(argv)
        if argv[0] != "gh":
            return repo.sh(argv, cwd)
        if argv[1:3] == ["release", "view"]:
            if not self.ready:
                return 1, "release not found"
            if self.draft:
                self.draft = False
                return 0, json.dumps({"isDraft": True, "assets": []})
            return 0, json.dumps({"isDraft": False, "assets": [
                {"name": "agent-orchestration-" + target, "digest": "sha256:" + str(index) * 64}
                for index, target in enumerate(TARGETS)
            ]})
        if argv[1:3] == ["release", "download"]:
            Path(argv[argv.index("--output") + 1]).write_text(self.content)
            return 0, ""
        if argv[1:3] == ["attestation", "verify"]:
            for flag, value in (("--source-digest", self.sha), ("--source-ref", "refs/tags/" + TAG),
                                ("--signer-workflow", "acme/widgets/.github/workflows/engine-release.yml")):
                self.assertEqual(argv[argv.index(flag) + 1], value)
            return (0, "") if self.trusted else (1, "untrusted")
        if argv[1:3] == ["pr", "list"]:
            return 0, self.url
        if argv[1:3] == ["pr", "create"]:
            self.url = "https://github.com/acme/widgets/pull/42"
            return 0, self.url
        if argv[1:3] == ["pr", "checks"]:
            return 0, '[{"bucket":"pass"}]'
        if argv[1:3] == ["api", "graphql"]:
            if "enqueuePullRequest" in argv[6]:
                self.queued = True
                entry = {"id": "entry", "enqueuedAt": "2026-01-01T00:00:00Z"}
                return 0, json.dumps({"data": {"enqueuePullRequest": {"mergeQueueEntry": entry}}})
            branch = "pin/" + TAG
            pr = dict(id="pin", state="MERGED" if self.queued and self.finish else "OPEN", headRefName=branch, baseRefName="trunk", isCrossRepository=False,
                      headRefOid=self.sha if self.changed else git(self.remote, "rev-parse", branch).strip(), mergeStateStatus="CLEAN",
                      mergeQueueEntry={"id": "entry"} if self.queued else None)
            return 0, json.dumps({"data": {"repository": {"pullRequest": pr}}})
        self.fail(argv)

    def publish(self):
        repo.repo_release.publish_engine(self.root, self.run_command, self.state, "1.0.1", self.sha)

    def test_dry_run_lists_build_and_current_hashes_without_writes(self):
        with patch.object(repo.repo_release, "release_performance_lines", return_value=[]):
            rc, lines, calls = self.run_release(self.root, False, stub=lambda argv, cwd: (1, "404") if argv[0] == "gh" else None)
        self.assertEqual(rc, 0, lines)
        output = "\n".join(lines)
        for token in (TAG, PIN, "pending", "SHA-256", *TARGETS, "3" * 64):
            self.assertIn(token, output)
        self.assertFalse(any(c[:2] == ("git", "push") or c[:3] == ("gh", "pr", "create") for c in calls))

    def test_publish_and_retry_match_verified_commit(self):
        self.ready = False
        with self.assertRaisesRegex(repo.repo_release.EnginePending, "engine-v1.0.1"):
            self.publish()
        self.assertEqual(git(self.remote, "rev-parse", "refs/tags/" + TAG).strip(), self.sha)
        self.ready = True
        self.publish()
        head = git(self.remote, "rev-parse", "pin/" + TAG).strip()
        merge = next(c for c in self.calls if "enqueuePullRequest" in " ".join(c))
        self.assertIn("head=" + head, merge)
        self.assertEqual(git(self.remote, "show", f"{head}:{PIN}"), self.content)
        self.assertEqual(git(self.root, "status", "--porcelain"), "")
        self.assertEqual(git(self.remote, "diff", "--name-only", self.sha, head).splitlines(),
                         ["changes/engine-1.0.1.md", PIN])
        self.publish()
        self.assertEqual(sum(c[:3] == ["gh", "pr", "create"] for c in self.calls), 1)
        self.assertEqual(sum(c[:2] == ["git", "push"] and c[-1].endswith("refs/tags/" + TAG) for c in self.calls), 1)

    def test_untrusted_or_incomplete_pins_never_open_pr(self):
        for self.trusted, self.content in ((False, pins("1.0.1")), (True, pins("1.0.0")),
                                           (True, pins("1.0.1").rstrip()),
                                           (True, pins("1.0.1").splitlines()[0]),
                                           (True, pins("1.0.1").replace("0" * 64, "f" * 64))):
            with self.assertRaises(ValueError):
                self.publish()
        self.assertFalse(any(c[:2] == ["gh", "pr"] for c in self.calls))

    def test_foreign_tag_is_never_replaced(self):
        git(self.root, "push", "origin", f"HEAD~1:refs/tags/{TAG}")
        with self.assertRaisesRegex(ValueError, TAG):
            self.publish()
        self.assertFalse(any(c[0] == "gh" for c in self.calls))

    def test_unchanged_engine_does_not_start_another_pin_release(self):
        self.sha = self.commit("engine/a", "first")
        self.publish()
        self.assertFalse(any(c[0] == "gh" or c[:2] == ["git", "push"] for c in self.calls))

    def test_refuse_foreign_pin_branch(self):
        git(self.root, "push", "origin", f"HEAD:refs/heads/pin/{TAG}")
        with self.assertRaisesRegex(ValueError, "unexpected pin commit"):
            self.publish()
        self.assertFalse(self.queued)

    def test_dry_run_can_show_attested_hashes_after_tag(self):
        git(self.root, "push", "origin", f"HEAD:refs/tags/{TAG}")
        lines = []
        repo.repo_release.preview_engine(self.root, self.run_command,
                                         dict(self.state, candidate_commit=self.sha, plan=None, version="1.0.1"), lines.append)
        self.assertIn("1.0.1 SHA-256 " + "3" * 64, "\n".join(lines))
        self.assertNotIn("pending", "\n".join(lines))
        self.assertFalse(any(c[:2] in (["git", "push"], ["gh", "pr"]) for c in self.calls))

    def test_reject_changed_pin_pr_head(self):
        self.changed = True
        with self.assertRaisesRegex(ValueError, "head or target changed"):
            self.publish()
        self.assertFalse(self.queued)

    def test_reject_another_version_on_default_branch(self):
        self.commit("unrelated", "different version on trunk")
        with self.assertRaisesRegex(ValueError, "release version changed"):
            self.publish()
        self.assertFalse(self.queued)

    def test_queued_release_publishes_engine_before_skill_tag(self):
        release = repo.repo_release
        with (patch.object(release, "pending_release_commit", return_value=(self.sha, "1.0.1")),
              patch.object(release, "release_tag_steps", return_value=[["git", "status"]])):
            release.publish_landed_release(self.root, self.run_command, self.state, "1.0.1", self.sha, self.sha)
        self.assertTrue(self.queued)
        self.assertEqual(self.calls[-1], ["git", "status"])

    def test_wait_for_draft_to_be_published(self):
        self.state["wait_seconds"] = 60
        self.draft = True
        with patch("time.sleep"):
            self.publish()
        self.assertTrue(self.queued)
        self.assertEqual(sum(c[:3] == ["gh", "release", "download"] for c in self.calls), 1)

    def test_removed_pin_can_resume_before_skill_publication(self):
        self.finish = False
        with self.assertRaisesRegex(repo.repo_release.EnginePending, "pull/42"):
            self.publish()
        self.assertTrue(self.queued)
        self.queued = False
        self.finish = True
        self.publish()
        self.assertTrue(self.queued)
        self.assertEqual(sum(c[:3] == ["gh", "pr", "create"] for c in self.calls), 1)

    def test_older_pins_landing_during_build_become_parent(self):
        git(self.root, "push", "origin", "HEAD:refs/tags/engine-v0.9.0")
        self.commit(PIN, pins("0.9.0"))
        self.sha = self.commit("engine/a", "third")
        parent = self.commit(PIN, pins("1.0.0"))
        with patch.dict(repo.repo_release.publish_engine.__globals__, release_version_at=lambda *args: "1.0.1"):
            self.publish()
        self.assertEqual(git(self.remote, "rev-parse", "pin/" + TAG + "^").strip(), parent)

    def test_pending_build_reports_success_and_resume(self):
        release = repo.repo_release
        state = dict(self.state, version="1.0.1", steps=[["git", "status"]], notes=[], problems=[],
                     head=self.sha, candidate_commit=self.sha, plan=None)
        self.ready = False
        for queue in (False, True):
            state["queue"] = queue
            lines = []
            with (patch.object(release, "release_state", return_value=state),
                  patch.object(release, "queued_release", side_effect=lambda *args: self.publish())):
                rc = release.cmd_release(self.root, True, self.run_command, out=lines.append, wait_seconds=0)
            self.assertEqual(rc, 0, lines)
            self.assertIn("action: rerun" if queue else "update to origin/trunk, then rerun", lines[-1])
            self.assertNotIn(["git", "status"], self.calls)

    def test_elapsed_queue_budget_does_not_restart_for_engine(self):
        self.state.update(wait_seconds=900, deadline=0)
        with patch("time.sleep", side_effect=AssertionError("budget already spent")):
            for self.ready in (False, True):
                self.finish = False
                with self.assertRaises(repo.repo_release.EnginePending):
                    self.publish()
