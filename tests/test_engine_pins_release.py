"""Release planning and pin publication against a local bare remote."""

import hashlib
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

from tests import test_repo
from tests._isolation import isolate_module
from tests._release_forge import lists_pulls
from tests.test_repo import git, repo, write

setUpModule = isolate_module
PIN = "skills/agent-orchestration/scripts/engine.txt"
NODE_PIN = "skills/agent-orchestration/scripts/engine-node.txt"
NODE_BUNDLE = "skills/agent-orchestration/scripts/engine.mjs"
NODE_ASSET = "agent-orchestration-node.mjs"
TARGETS = ("linux-x64-gnu", "linux-x64-musl", "linux-arm64-gnu", "linux-arm64-musl", "darwin-arm64")
TAG = "engine-v1.0.1"
NODE_BYTES = b"export const bundle = 'caf\xc3\xa9\x00\xff\xfe';\n"


def node_pin(version, data):
    return f"{version} node {hashlib.sha256(data).hexdigest()}\n"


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
        self.rules = [[{"type": "merge_queue", "parameters": {}}]]
        self.url = ""
        self.changed = False
        self.draft = False
        self.finish = True
        self.ready = True
        self.trusted = True
        self.node_trusted = True
        self.has_node_asset = True
        self.incomplete = {}  # by tag: the asset to change and its digest, or None to leave the asset out
        self.node_bytes = NODE_BYTES
        self.node_digest = "sha256:" + hashlib.sha256(self.node_bytes).hexdigest()
        self.content = pins("1.0.1")

    def commit(self, path, content):
        write(self.root, path, content)
        git(self.root, "add", path)
        git(self.root, "commit", "-qm", "fixture")
        git(self.root, "push", "-q", "origin", "trunk")
        return git(self.root, "rev-parse", "HEAD").strip()

    def has_remote_branch(self, branch):
        return subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"],
            cwd=self.remote, capture_output=True, check=False,
        ).returncode == 0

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
            assets = [
                {"name": "agent-orchestration-" + target, "digest": "sha256:" + str(index) * 64}
                for index, target in enumerate(TARGETS)
            ]
            assets.append({"name": "engine.txt", "digest": "sha256:" + "e" * 64})
            if self.has_node_asset:
                assets.append({"name": NODE_ASSET, "digest": self.node_digest})
            name, digest = self.incomplete.get(argv[3], (None, None))
            assets = [dict(asset, digest=digest) if asset["name"] == name else asset
                      for asset in assets if digest or asset["name"] != name]
            return 0, json.dumps({"isDraft": False, "assets": assets})
        if argv[1:3] == ["release", "download"]:
            pattern = argv[argv.index("--pattern") + 1]
            out = Path(argv[argv.index("--output") + 1])
            if pattern == "engine.txt":
                out.write_text(self.content)
            elif pattern == NODE_ASSET:
                out.write_bytes(self.node_bytes)
            else:
                self.fail(f"unexpected download pattern: {pattern}")
            return 0, ""
        if argv[1:3] == ["attestation", "verify"]:
            for flag, value in (("--source-digest", self.sha), ("--source-ref", "refs/tags/" + TAG),
                                ("--signer-workflow", "acme/widgets/.github/workflows/engine-release.yml")):
                self.assertEqual(argv[argv.index(flag) + 1], value)
            name = Path(argv[3]).name
            ok = self.trusted if name == "engine.txt" else self.node_trusted
            return (0, "") if ok else (1, "untrusted")
        if lists_pulls(argv):
            pull = {"state": "open", "html_url": self.url, "base": {"ref": "trunk"},
                    "head": {"ref": "pin/" + TAG, "repo": {"full_name": "acme/widgets"}}}
            return 0, json.dumps([[pull] if self.url else []])
        if argv[1:3] == ["pr", "create"]:
            self.url = "https://github.com/acme/widgets/pull/42"
            return 0, self.url
        if argv[1:3] == ["pr", "checks"]:
            return 0, '[{"bucket":"pass"}]'
        if argv[1:] == ["api", "repos/acme/widgets/rules/branches/trunk", "--paginate", "--slurp"]:
            return 0, json.dumps(self.rules)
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
        self.assertEqual(git(self.remote, "show", f"{head}:{NODE_PIN}"), node_pin("1.0.1", self.node_bytes))
        raw_bundle = subprocess.check_output(["git", "show", f"{head}:{NODE_BUNDLE}"], cwd=self.remote)
        self.assertEqual(raw_bundle, self.node_bytes)
        self.assertTrue(
            git(self.remote, "ls-tree", head, "--", NODE_BUNDLE).strip().startswith("100644 blob "),
            git(self.remote, "ls-tree", head, "--", NODE_BUNDLE),
        )
        self.assertEqual(git(self.root, "status", "--porcelain"), "")
        self.assertEqual(
            git(self.remote, "diff", "--name-only", self.sha, head).splitlines(),
            ["changes/engine-1.0.1.md", NODE_PIN, NODE_BUNDLE, PIN],
        )
        attested = [Path(c[3]).name for c in self.calls if c[:3] == ["gh", "attestation", "verify"]]
        self.assertEqual(attested, ["engine.txt", NODE_ASSET])
        self.publish()
        self.assertEqual(sum(c[:3] == ["gh", "pr", "create"] for c in self.calls), 1)
        self.assertEqual(sum(c[:2] == ["git", "push"] and c[-1].endswith("refs/tags/" + TAG) for c in self.calls), 1)

    def test_untrusted_or_incomplete_pins_never_open_pr(self):
        cases = (
            (False, True, True, self.node_bytes, self.node_digest, pins("1.0.1")),
            (True, False, True, self.node_bytes, self.node_digest, pins("1.0.1")),
            (True, True, False, self.node_bytes, self.node_digest, pins("1.0.1")),
            (True, True, True, self.node_bytes, None, pins("1.0.1")),
            (True, True, True, self.node_bytes, "sha256:" + "f" * 64, pins("1.0.1")),
            (True, True, True, b"", "sha256:" + hashlib.sha256(b"").hexdigest(), pins("1.0.1")),
            (True, True, True, self.node_bytes, self.node_digest, pins("1.0.0")),
            (True, True, True, self.node_bytes, self.node_digest, pins("1.0.1").rstrip()),
            (True, True, True, self.node_bytes, self.node_digest, pins("1.0.1").splitlines()[0]),
            (True, True, True, self.node_bytes, self.node_digest, pins("1.0.1").replace("0" * 64, "f" * 64)),
        )
        for self.trusted, self.node_trusted, self.has_node_asset, self.node_bytes, self.node_digest, self.content in cases:
            with self.assertRaises(ValueError) as ctx:
                self.publish()
            if not self.has_node_asset or self.node_digest is None:
                self.assertIn("action:", str(ctx.exception))
        self.assertFalse(self.has_remote_branch("pin/" + TAG))
        self.assertFalse(any(c[:2] == ["gh", "pr"] for c in self.calls))

    def test_pin_tree_rejects_mismatched_or_empty_node_pin(self):
        from tools import repo_engine_release as rel_mod
        with self.assertRaises(ValueError):
            rel_mod.pin_tree(self.root, self.run_command, self.sha, "1.0.1", pins("1.0.1"), b"", node_pin("1.0.1", b""))
        with self.assertRaises(ValueError):
            rel_mod.pin_tree(self.root, self.run_command, self.sha, "1.0.1", pins("1.0.1"), self.node_bytes, node_pin("1.0.0", self.node_bytes))
        with self.assertRaises(ValueError):
            rel_mod.pin_tree(self.root, self.run_command, self.sha, "1.0.1", pins("1.0.1"), self.node_bytes, node_pin("1.0.1", b"other"))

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
        with self.assertRaisesRegex(ValueError, "unexpected pin commit") as ctx:
            self.publish()
        msg = str(ctx.exception)
        self.assertIn("action:", msg)
        self.assertIn(NODE_BUNDLE, msg)
        self.assertIn(NODE_PIN, msg)
        self.assertIn(f"gh release download {TAG}", msg)
        self.assertIn("--clobber", msg)
        self.assertIn(f"origin/pin/{TAG}", msg)
        self.assertFalse(self.queued)

    def test_pin_tree_and_blob_matches_bypass_autocrlf_filters(self):
        from tools import repo_engine_release as rel_mod
        crlf_bytes = b"export const bundle = 'line1\r\nline2\r\n';\n"
        self.commit(".gitattributes", "* text=auto\n")
        git(self.root, "config", "core.autocrlf", "true")
        def autocrlf_run(argv, cwd):
            if argv[0] == "git":
                argv = ["git", "-c", "core.autocrlf=true", *argv[1:]]
            return self.run_command(argv, cwd)
        tree = rel_mod.pin_tree(
            self.root, autocrlf_run, self.sha, "1.0.1", pins("1.0.1"), crlf_bytes, node_pin("1.0.1", crlf_bytes)
        )
        raw_bundle = subprocess.check_output(["git", "show", f"{tree}:{NODE_BUNDLE}"], cwd=self.root)
        self.assertEqual(raw_bundle, crlf_bytes)
        self.assertTrue(rel_mod.blob_matches(self.root, autocrlf_run, tree, NODE_BUNDLE, crlf_bytes))

    def test_queue_pins_skips_only_when_all_three_files_match(self):
        from tools import repo_engine_release as rel_mod
        expected_pin = node_pin("1.0.1", self.node_bytes)
        self.commit(PIN, pins("1.0.1"))
        self.commit(NODE_PIN, expected_pin)
        Path(self.root, NODE_BUNDLE).write_bytes(self.node_bytes)
        git(self.root, "add", NODE_BUNDLE)
        git(self.root, "commit", "-qm", "bundle")
        git(self.root, "push", "-q", "origin", "trunk")
        self.sha = git(self.root, "rev-parse", "HEAD").strip()
        rel_mod.queue_pins(self.root, self.run_command, self.state, "1.0.1", self.sha,
                           pins("1.0.1"), self.node_bytes, expected_pin)
        self.assertFalse(self.has_remote_branch("pin/" + TAG))
        self.assertFalse(any(c[:2] in (["git", "push"], ["gh", "pr"]) for c in self.calls))

    def test_queue_pins_does_not_skip_when_node_bundle_differs(self):
        from tools import repo_engine_release as rel_mod
        expected_pin = node_pin("1.0.1", self.node_bytes)
        self.commit(PIN, pins("1.0.1"))
        self.commit(NODE_PIN, expected_pin)
        Path(self.root, NODE_BUNDLE).write_bytes(b"export const stale = true;\n")
        git(self.root, "add", NODE_BUNDLE)
        git(self.root, "commit", "-qm", "stale bundle")
        git(self.root, "push", "-q", "origin", "trunk")
        self.sha = git(self.root, "rev-parse", "HEAD").strip()
        rel_mod.queue_pins(self.root, self.run_command, self.state, "1.0.1", self.sha,
                           pins("1.0.1"), self.node_bytes, expected_pin)
        self.assertTrue(self.has_remote_branch("pin/" + TAG))
        self.assertTrue(self.queued)

    def test_queue_pins_does_not_skip_when_node_pin_differs(self):
        from tools import repo_engine_release as rel_mod
        expected_pin = node_pin("1.0.1", self.node_bytes)
        self.commit(PIN, pins("1.0.1"))
        self.commit(NODE_PIN, node_pin("1.0.0", self.node_bytes))
        Path(self.root, NODE_BUNDLE).write_bytes(self.node_bytes)
        git(self.root, "add", NODE_BUNDLE)
        git(self.root, "commit", "-qm", "bundle")
        git(self.root, "push", "-q", "origin", "trunk")
        self.sha = git(self.root, "rev-parse", "HEAD").strip()
        rel_mod.queue_pins(self.root, self.run_command, self.state, "1.0.1", self.sha,
                           pins("1.0.1"), self.node_bytes, expected_pin)
        self.assertTrue(self.has_remote_branch("pin/" + TAG))
        self.assertTrue(self.queued)

    def test_queue_pins_same_version_pin_on_base_gives_refresh_action(self):
        from tools import repo_engine_release as rel_mod
        self.commit(PIN, pins("1.0.1"))
        with (patch.object(rel_mod, "release_version_at", return_value="1.0.1"),
              self.assertRaises(ValueError) as ctx):
            rel_mod.queue_pins(self.root, self.run_command, self.state, "1.0.1", self.sha,
                               pins("1.0.1"), self.node_bytes, node_pin("1.0.1", self.node_bytes))
        msg = str(ctx.exception)
        self.assertIn("action:", msg)
        self.assertIn(NODE_BUNDLE, msg)
        self.assertIn(NODE_PIN, msg)
        self.assertIn(f"gh release download {TAG}", msg)
        self.assertIn("--clobber", msg)
        self.assertIn(f"origin/pin/{TAG}", msg)
        self.assertFalse(self.has_remote_branch("pin/" + TAG))
        self.assertFalse(self.queued)

    def test_dry_run_can_show_attested_hashes_after_tag(self):
        git(self.root, "push", "origin", f"HEAD:refs/tags/{TAG}")
        lines = []
        repo.repo_release.preview_engine(self.root, self.run_command,
                                         dict(self.state, candidate_commit=self.sha, plan=None, version="1.0.1"), lines.append)
        output = "\n".join(lines)
        self.assertIn("1.0.1 SHA-256 " + "3" * 64, output)
        self.assertIn(f"{NODE_ASSET}: 1.0.1 SHA-256 {hashlib.sha256(self.node_bytes).hexdigest()}", output)
        self.assertNotIn("pending", output)
        self.assertFalse(any(c[:2] in (["git", "push"], ["gh", "pr"]) for c in self.calls))

    def test_live_rules_select_native_when_no_queue_was_saved(self):
        self.state["queue"] = False
        self.publish()
        self.assertEqual(sum("enqueuePullRequest" in " ".join(c) for c in self.calls), 1)

    def test_no_live_queue_fails_closed_without_auto_merge(self):
        self.rules = [[]]
        with self.assertRaisesRegex(ValueError, "no merge_queue rule.*action:.*gh api repos/acme/widgets/rules"):
            self.publish()
        self.assertFalse(self.queued)
        self.assertFalse(any(c[:3] == ["gh", "pr", "merge"] for c in self.calls))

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

    def drop_pin(self):
        git(self.root, "rm", "-q", PIN)
        git(self.root, "commit", "-qm", "drop the pin")
        git(self.root, "push", "-q", "origin", "trunk")
        self.sha = git(self.root, "rev-parse", "HEAD").strip()

    def preview(self):
        lines = []
        repo.repo_release.preview_engine(self.root, self.run_command,
                                         dict(self.state, candidate_commit=self.sha, plan=None, version="1.0.1"), lines.append)
        return "\n".join(lines)

    def test_without_engine_txt_the_published_release_is_the_previous_engine(self):
        self.commit(".github/workflows/engine-release.yml", "name: Engine release\n")
        self.drop_pin()
        git(self.root, "push", "origin", "HEAD:refs/tags/engine-v1.0.2", "HEAD:refs/tags/engine-v1.0.1-rc")
        output = self.preview()
        self.assertIn(f"push {TAG} on the landed release", output)
        self.assertNotIn(PIN, output)
        self.assertIn("agent-orchestration-darwin-arm64: 1.0.0 SHA-256 " + "4" * 64 + " -> 1.0.1 SHA-256 pending", output)
        lines = []
        self.state["out"] = lines.append
        for _ in range(2):  # a rerun verifies again and pushes nothing
            self.publish()
        self.assertEqual(git(self.remote, "rev-parse", "refs/tags/" + TAG).strip(), self.sha)
        self.assertEqual(sum(c[:2] == ["git", "push"] for c in self.calls), 1)
        self.assertEqual(sum(c[:3] == ["gh", "attestation", "verify"] for c in self.calls), 4)
        self.assertIn("verified " + TAG, lines[-1])
        self.assertFalse(any(c[:2] == ["gh", "pr"] for c in self.calls))
        self.assertFalse(self.has_remote_branch("pin/" + TAG))

    def test_without_engine_txt_an_untrusted_build_still_stops_the_release(self):
        self.commit(".github/workflows/engine-release.yml", "name: Engine release\n")
        self.drop_pin()
        self.trusted = False
        with self.assertRaisesRegex(ValueError, "attestation"):
            self.publish()

    def test_without_engine_txt_an_unchanged_engine_gets_no_tag(self):
        self.commit(".github/workflows/engine-release.yml", "name: Engine release\n")
        self.commit("engine/a", "first")
        self.drop_pin()
        self.assertIn("unchanged engine tree: keep engine-v1.0.0", self.preview())
        self.publish()
        self.assertFalse(any(c[:2] == ["git", "push"] for c in self.calls))

    def test_without_engine_txt_a_release_without_every_asset_is_not_the_previous_engine(self):
        self.commit(".github/workflows/engine-release.yml", "name: Engine release\n")
        self.commit("engine/a", "first")
        self.drop_pin()
        git(self.root, "tag", "engine-v0.9.0", "engine-v1.0.0")
        git(self.root, "push", "origin", "refs/tags/engine-v0.9.0")
        self.assertIn("keep engine-v1.0.0", self.preview())
        for name, digest in (("engine.txt", None), (NODE_ASSET, None), (NODE_ASSET, "sha256:bad"),
                             ("agent-orchestration-darwin-arm64", None), ("agent-orchestration-darwin-arm64", "4" * 64)):
            with self.subTest(name, digest=digest):
                self.incomplete = {"engine-v1.0.0": (name, digest)}
                self.assertIn("unchanged engine tree: keep engine-v0.9.0", self.preview())

    def test_without_engine_txt_or_a_published_engine_the_first_one_is_built(self):
        self.commit(".github/workflows/engine-release.yml", "name: Engine release\n")
        self.drop_pin()
        self.ready = False
        self.assertIn("agent-orchestration-darwin-arm64: no published engine -> 1.0.1 SHA-256 pending", self.preview())
        with self.assertRaisesRegex(repo.repo_release.EnginePending, TAG):
            self.publish()

    def test_a_pin_dropped_from_the_branch_during_the_build_is_not_restored(self):
        cut = self.sha
        self.drop_pin()
        self.sha = cut
        self.publish()
        self.assertFalse(self.has_remote_branch("pin/" + TAG))
        self.assertFalse(any(c[:2] == ["gh", "pr"] for c in self.calls))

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
        self.assertEqual(sum(c[:3] == ["gh", "release", "download"] for c in self.calls), 2)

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
