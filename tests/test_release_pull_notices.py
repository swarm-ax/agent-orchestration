import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "skills" / "agent-orchestration" / "scripts"))

import orch
from orch_board import _skill_version_notes
from tools import repo_release

PLAN_TEMPLATE = """## Current state
- Owner thread: {owner}
{extra}
| ID | Item | State | Needs owner |
|---|---|---|---|
| work | Rollout | {state} | no |
"""


class ReleasePullNoticesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="release-pull-notices-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.assets = self.tmp / "assets.yaml"
        self.plans = self.tmp / "plans"
        self.plans.mkdir()

    def _write_assets(self, notify="active-only"):
        self.assets.write_text(
            f"preferences:\n  release: {{notify: {notify}}}\nproviders: []\n",
            encoding="utf-8",
        )

    def _write_plan(self, slug, owner, state, extra=""):
        (self.plans / f"{slug}.md").write_text(
            PLAN_TEMPLATE.format(owner=owner, state=state, extra=extra),
            encoding="utf-8",
        )

    def test_non_breaking_release_emits_zero_push_notice_lines(self):
        self._write_assets("all")
        self._write_plan("active", "owner-active", "in progress")
        with patch.dict(os.environ, {"AGENT_ORCHESTRATION_ASSETS": str(self.assets)}):
            lines = repo_release.release_notice_lines(self.tmp, False)
        self.assertFalse(any(line.startswith("release notice:") for line in lines), lines)
        self.assertEqual(lines, ["note: pull-on-turn active; 0 push notices emitted for non-breaking release"])

    def test_is_breaking_release_detection(self):
        self.assertFalse(repo_release.is_breaking_release(self.tmp, None, {"version": "1.2.3"}))
        self.assertTrue(repo_release.is_breaking_release(self.tmp, None, {"version": "1.2.3", "breaking": True}))
        self.assertTrue(repo_release.is_breaking_release(
            self.tmp, None, {"previous_release": ("v1.9.0", "abc")}, "2.0.0"
        ))
        self.assertFalse(repo_release.is_breaking_release(
            self.tmp, None, {"previous_release": ("v1.9.0", "abc")}, "1.10.0"
        ))
        with patch(
            "tools.repo_release_notices.git_output",
            return_value="---\nbump: major\n---\n\n- Breaking change.\n",
        ):
            self.assertTrue(repo_release.is_breaking_release(
                self.tmp, lambda *a, **k: (0, ""), {"head": "deadbeef", "plan": ("2.0.0", {}, ["changes/break.md"])}
            ))
        with patch(
            "tools.repo_release_notices.git_output",
            return_value="---\nbump: patch\n---\n\n- Fix non-breaking wording.\n",
        ):
            self.assertFalse(repo_release.is_breaking_release(
                self.tmp, lambda *a, **k: (0, ""), {"head": "deadbeef", "plan": ("1.0.1", {}, ["changes/fix.md"])}
            ))

    def test_is_breaking_release_handles_malformed_shapes(self):
        self.assertFalse(repo_release.is_breaking_release(self.tmp, None, {"previous_release": 123}, "2.0.0"))
        self.assertFalse(repo_release.is_breaking_release(self.tmp, None, {"previous_release": []}, "2.0.0"))
        self.assertFalse(repo_release.is_breaking_release(
            self.tmp, lambda *a, **k: (0, ""), {"head": "deadbeef", "plan": ("2.0.0", {}, None)}, "2.0.0"
        ))
        self.assertFalse(repo_release.is_breaking_release(self.tmp, None, {"plan": ("2.0.0",)}, "2.0.0"))

    def test_resume_and_competing_release_paths_detect_major_from_commit(self):
        self._write_assets("active-only")
        self._write_plan("active", "owner-active", "in progress")
        resume_state = {"version": "2.0.0", "candidate_commit": "abc123", "plan": None, "steps": [], "problems": [], "notes": []}
        lines = []
        with patch.dict(os.environ, {"AGENT_ORCHESTRATION_ASSETS": str(self.assets)}), \
                patch.object(repo_release, "release_state", return_value=resume_state), \
                patch("tools.repo_release_notices.release_version_at", return_value="1.9.0"):
            rc = repo_release.cmd_release(self.tmp, publish=True, run=lambda *a, **k: (0, ""), out=lines.append)
        self.assertEqual(rc, 0)
        self.assertIn("release notice: owner-active", lines)

        competing_state = {"branch": "main", "resume": "python3 tools/repo.py release --publish", "previous_release": ("v2.0.0", "othercut")}
        competing_lines = []
        with patch.dict(os.environ, {"AGENT_ORCHESTRATION_ASSETS": str(self.assets)}), \
                patch.object(repo_release, "publish_landed_release", return_value=True), \
                patch.object(repo_release, "deferred_release_fragments", return_value=""), \
                patch.object(repo_release, "retire_queue_release"), \
                patch.object(repo_release, "clear_queue_release"), \
                patch("tools.repo_release_notices.release_version_at", return_value="1.9.0"):
            rc = repo_release.finish_queue_release(
                self.tmp, lambda *a, **k: (0, ""), competing_state, "2.0.0", "winsha", "base",
                competing_lines.append, False,
                active={"url": "https://example.invalid/pr/1"},
                obsolete_pr={"mergeQueueEntry": None},
            )
        self.assertEqual(rc, 0)
        self.assertIn("release notice: owner-active", competing_lines)

    def test_no_tags_clone_detects_major_jump_on_resume_and_competing_release(self):
        origin = self.tmp / "origin"
        clone = self.tmp / "clone"
        origin.mkdir()
        (origin / "tools").mkdir()
        def git(cwd, *args):
            proc = subprocess.run(["git", *args], cwd=cwd, text=True, capture_output=True, check=True)
            return proc.stdout
        git(origin, "init", "-b", "main")
        git(origin, "config", "user.name", "Test")
        git(origin, "config", "user.email", "test@example.invalid")
        versions_cfg = {"files": [{"file": "VERSION", "pattern": r"(\d+\.\d+\.\d+)"}]}
        (origin / "tools" / "versions.json").write_text(json.dumps(versions_cfg), encoding="utf-8")
        (origin / "VERSION").write_text("1.9.0\n", encoding="utf-8")
        git(origin, "add", ".")
        git(origin, "commit", "-m", "release v1.9.0")
        git(origin, "tag", "v1.9.0")
        (origin / "VERSION").write_text("2.0.0\n", encoding="utf-8")
        git(origin, "add", "VERSION")
        git(origin, "commit", "-m", "release v2.0.0")
        git(self.tmp, "clone", "--no-tags", str(origin), str(clone))
        self.assertEqual(git(clone, "tag", "--list").strip(), "")
        head = git(clone, "rev-parse", "HEAD").strip()

        def run(argv, cwd=None, timeout=None):
            proc = subprocess.run(argv, cwd=cwd, text=True, capture_output=True)
            return proc.returncode, proc.stdout + proc.stderr

        self._write_assets("active-only")
        self._write_plan("active", "owner-active", "in progress")
        resume_state = {"version": "2.0.0", "candidate_commit": head, "plan": None, "steps": [], "problems": [], "notes": []}
        resume_lines = []
        with patch.dict(os.environ, {"AGENT_ORCHESTRATION_ASSETS": str(self.assets)}), \
                patch.object(repo_release, "release_state", return_value=resume_state):
            rc = repo_release.cmd_release(clone, publish=True, run=run, out=resume_lines.append)
        self.assertEqual(rc, 0)
        self.assertIn("release notice: owner-active", resume_lines)

        competing_state = {"branch": "main", "resume": "python3 tools/repo.py release --publish", "previous_release": ("v2.0.0", "othercut")}
        competing_lines = []
        with patch.dict(os.environ, {"AGENT_ORCHESTRATION_ASSETS": str(self.assets)}), \
                patch.object(repo_release, "publish_landed_release", return_value=True), \
                patch.object(repo_release, "deferred_release_fragments", return_value=""), \
                patch.object(repo_release, "retire_queue_release"), \
                patch.object(repo_release, "clear_queue_release"):
            rc = repo_release.finish_queue_release(
                clone, run, competing_state, "2.0.0", head, head,
                competing_lines.append, False,
                active={"url": "https://example.invalid/pr/1"},
                obsolete_pr={"mergeQueueEntry": None},
            )
        self.assertEqual(rc, 0)
        self.assertIn("release notice: owner-active", competing_lines)

    def test_breaking_release_filters_to_strictly_active_plans_even_for_notify_all(self):
        self._write_plan("active", "owner-active", "in progress")
        self._write_plan("idle", "owner-idle", "pending")
        self._write_plan("done", "owner-done", "done")
        self._write_plan("closed", "owner-closed", "in progress", extra="<!-- orch:closed 2026-12-01 -->\n")
        snapshot_path = self.plans / "snapshot-only.threads.json"
        snapshot_path.write_text(
            json.dumps({
                "repo": "snapshot-only",
                "owner_thread": "owner-snap",
                "threads": [{
                    "id": "owner-snap",
                    "ref": "snap-1",
                    "role": "orchestrator",
                    "state": "running",
                }],
            }),
            encoding="utf-8",
        )
        self.assertEqual(
            orch._owning_thread({"span": None}, orch._read_snapshot(snapshot_path), 120),
            "owner-snap",
        )
        for mode, expected in (
            ("active-only", {"owner-active"}),
            ("all", {"owner-active"}),
            ("none", set()),
        ):
            with self.subTest(mode=mode):
                self._write_assets(mode)
                with patch.dict(os.environ, {"AGENT_ORCHESTRATION_ASSETS": str(self.assets)}):
                    threads = orch.release_notification_threads(self.tmp)
                    lines = repo_release.release_notice_lines(self.tmp, False, breaking=True)
                self.assertEqual(set(threads), expected)
                self.assertEqual({line.removeprefix("release notice: ") for line in lines}, expected)

    def test_skill_version_pull_path_intact_and_skips_quiet_notes(self):
        skill_root = self.tmp / "skill"
        refs = skill_root / "references"
        refs.mkdir(parents=True)
        (skill_root / "SKILL.md").write_text(
            '---\nmetadata:\n  version: "0.2.2"\n---\n',
            encoding="utf-8",
        )
        (refs / "changelog.md").write_text(
            "## 0.2.2\n- No orchestrator-facing changes.\n\n"
            "## 0.2.1\n- Added pull-on-turn release notes.\n\n"
            "## 0.2.0\n- Initial.\n",
            encoding="utf-8",
        )
        args = type("Args", (), {
            "mine": "owner-active",
            "ack_version": None,
            "plans_dir": str(self.plans),
            "assets": str(self.assets),
        })()
        (self.plans / ".skill-versions.json").write_text(
            json.dumps({"owner-active": "0.2.0"}) + "\n",
            encoding="utf-8",
        )
        with patch.object(orch, "HERE", str(skill_root / "scripts")):
            notes, cmd = _skill_version_notes(orch, args, str(self.plans), tracked=True)
        self.assertTrue(notes[0].startswith("skill updated v0.2.0→v0.2.2"), notes)
        self.assertIn("Added pull-on-turn release notes.", notes)
        self.assertNotIn("No orchestrator-facing changes.", notes)
        self.assertIn("--ack-version 0.2.2", cmd)

        (self.plans / ".skill-versions.json").write_text(
            json.dumps({"owner-active": "0.2.1"}) + "\n",
            encoding="utf-8",
        )
        with patch.object(orch, "HERE", str(skill_root / "scripts")):
            notes_quiet, cmd_quiet = _skill_version_notes(orch, args, str(self.plans), tracked=True)
        self.assertEqual(notes_quiet, [])
        self.assertIsNone(cmd_quiet)
        stored = json.loads((self.plans / ".skill-versions.json").read_text(encoding="utf-8"))
        self.assertEqual(stored["owner-active"], "0.2.2")


if __name__ == "__main__":
    unittest.main()
