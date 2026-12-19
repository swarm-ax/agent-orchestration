import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "skills" / "agent-orchestration" / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import orch_core as core  # noqa: E402
import orch_plans  # noqa: E402


SAMPLE_PLAN = """# Sample Plan

## Current state
Owner thread: thread-owner-1
Repo: acme/widget

Prose note before table.

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A-1 | Build API | pending | #10 | no | initial | | |
| A-2 | Build UI | pending | #11 | no | | A-1 | |
| A-3 | Write docs | pending | #12 | no | | A-2 | |

Prose note after table.
"""


def _options(state_mode="json", overlap_advisory="on"):
    return {
        "state_prefixes": {
            "pending": ["pending", "todo"],
            "in-progress": ["in progress", "in-progress", "active"],
            "blocked": ["blocked"],
            "needs-owner": ["needs-owner", "needs owner"],
            "done": ["done", "closed", "merged"],
        },
        "warn_blocked_without_friction": False,
        "default_repo": "acme/widget",
        "plans_state": state_mode,
        "overlap_advisory": overlap_advisory,
        "owner_stale_hours": 24,
        "thread_id_max_chars": 120,
    }


def _now():
    return datetime(2026, 12, 19, 18, 0, 0, tzinfo=timezone.utc)


class TestPlanStateCas(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.plans_dir = Path(self.tmp.name) / "plans"
        self.plans_dir.mkdir()
        self.plan_path = self.plans_dir / "sample.md"
        self.plan_path.write_text(SAMPLE_PLAN, encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def _state_mod(self):
        return core._sibling_module("orch_plan_state")

    def test_lazy_idempotent_import_backup_and_parity(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        state, imported, warnings = ps.ensure_state(core, plan, now=_now(), owner_host="host-a")
        self.assertTrue(imported)
        self.assertEqual(warnings, [])
        self.assertEqual(state["rev"], 1)
        self.assertEqual(state["owner_host"], "host-a")
        self.assertEqual(len(state["items"]), 3)

        bak = ps.backup_path(str(self.plan_path))
        self.assertTrue(os.path.exists(bak))
        self.assertEqual(Path(bak).read_text(encoding="utf-8"), SAMPLE_PLAN)

        sp = ps.state_path(str(self.plan_path))
        self.assertTrue(os.path.exists(sp))
        parity = ps.check_render_parity(core, plan, state)
        self.assertEqual(parity, [])

        # Modify backup sentinel to verify second import is a no-op.
        Path(bak).write_text("original-backup-sentinel\n", encoding="utf-8")
        state2, imported2, warnings2 = ps.ensure_state(core, plan, now=_now(), owner_host="host-b")
        self.assertFalse(imported2)
        self.assertEqual(warnings2, [])
        self.assertEqual(state2["rev"], 1)
        self.assertEqual(state2["owner_host"], "host-a")
        self.assertEqual(Path(bak).read_text(encoding="utf-8"), "original-backup-sentinel\n")

    def test_concurrent_prose_edit_and_item_update_both_preserved(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress", "note": "started"}

        def simulate_concurrent_prose_edit(attempt):
            if attempt == 0:
                text = self.plan_path.read_text(encoding="utf-8")
                text = text.replace(
                    "Prose note before table.",
                    "Prose note before table. [CONCURRENT PROSE EDIT]",
                )
                self.plan_path.write_text(text, encoding="utf-8")

        result = ps.write_state_and_render(
            core,
            plan,
            rows,
            _now(),
            options=_options("json"),
            _pre_render_hook=simulate_concurrent_prose_edit,
        )
        self.assertFalse(result["render_deferred"])
        updated_md = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("[CONCURRENT PROSE EDIT]", updated_md)
        self.assertIn(ps.ITEMS_START_MARKER, updated_md)
        self.assertIn(ps.ITEMS_END_MARKER, updated_md)
        self.assertIn("| A-1 | Build API | in-progress | #10 | no | started |", updated_md)

        state = ps.read_state(str(self.plan_path))
        a1 = next(item for item in state["items"] if item["id"] == "A-1")
        self.assertEqual(a1["state"], "in-progress")
        self.assertEqual(a1["note"], "started")

    def test_persistently_changing_prose_defers_render_without_losing_state(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress", "note": "durable-in-state"}

        def keep_editing_prose(attempt):
            text = self.plan_path.read_text(encoding="utf-8")
            text = text + f"\nConcurrent edit {attempt}\n"
            self.plan_path.write_text(text, encoding="utf-8")

        result = ps.write_state_and_render(
            core,
            plan,
            rows,
            _now(),
            options=_options("json"),
            _pre_render_hook=keep_editing_prose,
        )
        self.assertTrue(result["render_deferred"])
        self.assertTrue(any("deferred" in w.lower() for w in result["warnings"]))
        # Concurrent prose edits are untouched.
        md = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("Concurrent edit 0", md)
        self.assertIn("Concurrent edit 1", md)
        # Item update is safely committed in state.json.
        state = ps.read_state(str(self.plan_path))
        a1 = next(item for item in state["items"] if item["id"] == "A-1")
        self.assertEqual(a1["state"], "in-progress")
        self.assertEqual(a1["note"], "durable-in-state")

    def test_manual_edit_inside_markers_warns_and_overwrites(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress"}
        ps.write_state_and_render(core, plan, rows, _now(), options=_options("json"))

        # Hand-edit inside markers.
        md = self.plan_path.read_text(encoding="utf-8")
        md = md.replace("| A-1 | Build API | in-progress |", "| A-1 | Build API | hand-edited |")
        self.plan_path.write_text(md, encoding="utf-8")

        plan2 = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows2 = orch_plans._item_rows(plan2)
        rows2[1]["changes"] = {"note": "second update"}
        result = ps.write_state_and_render(core, plan2, rows2, _now(), options=_options("json"))
        self.assertTrue(any("orch.py item" in w for w in result["warnings"]))

        repaired_md = self.plan_path.read_text(encoding="utf-8")
        self.assertNotIn("hand-edited", repaired_md)
        self.assertIn("| A-1 | Build API | in-progress |", repaired_md)
        self.assertIn("second update", repaired_md)

    def test_cas_rev_conflict_rejected(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        state, _, _ = ps.ensure_state(core, plan, now=_now())
        stale_rev = state["rev"]
        state["rev"] += 1
        ps.save_state(core, str(self.plan_path), state, expected_rev=stale_rev)

        with self.assertRaises(ValueError):
            ps.save_state(core, str(self.plan_path), dict(state, rev=stale_rev + 1), expected_rev=stale_rev)

    def test_plan_check_reports_parity_mismatch(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress"}
        ps.write_state_and_render(core, plan, rows, _now(), options=_options("json"))

        # Corrupt the Markdown row inside markers.
        md = self.plan_path.read_text(encoding="utf-8").replace("| A-1 | Build API | in-progress |", "| A-1 | Build API | drifted |")
        self.plan_path.write_text(md, encoding="utf-8")

        lines, action, rc = orch_plans._plan_check(core, str(self.plan_path), str(self.plans_dir))
        self.assertNotEqual(rc, 0)
        self.assertTrue(any("parity" in line.lower() for line in lines))
        self.assertIn("orch.py", action)

    def test_by_ref_lookup_stability_and_ambiguity(self):
        ps = self._state_mod()
        rows = [
            {"id": "A-1", "title": "API fix", "ref": "acme/widget#42", "state": "pending"},
            {"id": "A-2", "title": "Other repo fix", "ref": "other/lib#42", "state": "pending"},
            {"id": "A-3", "title": "Docs update", "ref": "https://github.com/acme/widget/pull/99", "state": "pending"},
        ]
        # Repo-qualified exact match.
        hit = ps.resolve_item_by_ref(core, rows, "#42", repo="acme/widget", default_repo="acme/widget")
        self.assertEqual(hit["status"], "ok")
        self.assertEqual(hit["item"]["id"], "A-1")

        # URL match.
        hit_url = ps.resolve_item_by_ref(core, rows, "acme/widget#99")
        self.assertEqual(hit_url["status"], "ok")
        self.assertEqual(hit_url["item"]["id"], "A-3")

        # Unqualified match across two repos with same number -> ambiguous, no write.
        amb = ps.resolve_item_by_ref(core, rows, "#42")
        self.assertEqual(amb["status"], "ambiguous")
        self.assertEqual([m["id"] for m in amb["matches"]], ["A-1", "A-2"])
        self.assertEqual(amb["action"], "rerun with the item id")

        # Not found -> suggests closest or --ref.
        miss = ps.resolve_item_by_ref(core, rows, "#43", repo="acme/widget")
        self.assertEqual(miss["status"], "not_found")
        self.assertIn("action", miss)
        self.assertIn("--ref", miss["action"])

    def test_critical_path_ready_ordering(self):
        ps = self._state_mod()
        opts = _options()
        all_rows = [
            {"id": "leaf", "title": "Leaf", "state": "pending", "after": []},
            {"id": "root-short", "title": "Root short", "state": "pending", "after": []},
            {"id": "child-short", "title": "Child short", "state": "pending", "after": ["root-short"]},
            {"id": "root-long", "title": "Root long", "state": "pending", "after": []},
            {"id": "mid-long", "title": "Mid long", "state": "pending", "after": ["root-long"]},
            {"id": "end-long", "title": "End long", "state": "pending", "after": ["mid-long"]},
        ]
        ready = [all_rows[0], all_rows[1], all_rows[3]]
        ordered = ps.critical_path_order(ready, all_rows=all_rows, options=opts, state_kind_fn=orch_plans._state_kind)
        # root-long unblocks 2 downstream, root-short unblocks 1, leaf unblocks 0.
        self.assertEqual([r["id"] for r in ordered], ["root-long", "root-short", "leaf"])

        # Cycle safety: never hangs.
        cyclic = [
            {"id": "c1", "title": "C1", "state": "pending", "after": ["c2"]},
            {"id": "c2", "title": "C2", "state": "pending", "after": ["c1"]},
        ]
        ordered_cyclic = ps.critical_path_order(cyclic, all_rows=cyclic, options=opts, state_kind_fn=orch_plans._state_kind)
        self.assertEqual(len(ordered_cyclic), 2)

    def test_advisory_path_overlap_and_override(self):
        ps = self._state_mod()
        other_state = {
            "schema": ps.STATE_SCHEMA,
            "rev": 1,
            "repo": "acme/widget",
            "closed": False,
            "items": [
                {"id": "B-1", "title": "Active edit", "state": "in-progress", "paths": ["skills/agent-orchestration/scripts/orch_*.py"]},
                {"id": "B-2", "title": "Done edit", "state": "done", "paths": ["docs/*.md"]},
            ],
        }
        (self.plans_dir / "other.state.json").write_text(json.dumps(other_state), encoding="utf-8")

        diff_repo_state = {
            "schema": ps.STATE_SCHEMA,
            "rev": 1,
            "repo": "other/repo",
            "closed": False,
            "items": [
                {"id": "C-1", "title": "Other repo", "state": "in-progress", "paths": ["skills/agent-orchestration/scripts/orch_*.py"]},
            ],
        }
        (self.plans_dir / "diffrepo.state.json").write_text(json.dumps(diff_repo_state), encoding="utf-8")

        overlaps = ps.detect_path_overlaps(
            core,
            str(self.plans_dir),
            repo="acme/widget",
            paths=["skills/agent-orchestration/scripts/orch_plans.py"],
            exclude_plan="sample",
            options=_options(overlap_advisory="on"),
            state_kind_fn=orch_plans._state_kind,
        )
        self.assertEqual(len(overlaps), 1)
        self.assertEqual(overlaps[0]["plan"], "other")
        self.assertEqual(overlaps[0]["item"], "B-1")
        line = ps.format_overlap_note(overlaps[0])
        self.assertIn("note: overlap:", line)
        self.assertIn("other/B-1", line)

        # Disabled via preference override -> empty list.
        disabled = ps.detect_path_overlaps(
            core,
            str(self.plans_dir),
            repo="acme/widget",
            paths=["skills/agent-orchestration/scripts/orch_plans.py"],
            exclude_plan="sample",
            options=_options(overlap_advisory="off"),
            state_kind_fn=orch_plans._state_kind,
            advisory=False,
        )
        self.assertEqual(disabled, [])

    def test_markdown_rollback_mode_default_and_override(self):
        ps = self._state_mod()
        # Default preference is markdown rollback (backwards compatible).
        self.assertEqual(ps.plans_state_mode(core, {}), "markdown")
        self.assertEqual(ps.plans_state_mode(core, {"preferences": {"plans": {"state": "json"}}}), "json")
        self.assertEqual(ps.plans_state_mode(core, {"preferences": {"plans": {"state": "markdown"}}}), "markdown")
        self.assertTrue(ps.overlap_advisory_enabled(core, {}))
        self.assertFalse(ps.overlap_advisory_enabled(core, {"preferences": {"plans": {"overlap_advisory": "off"}}}))
        self.assertFalse(ps.overlap_advisory_enabled(core, {"preferences": {"plans": {"overlap_advisory": False}}}))

        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress"}
        orch_plans._write_items(core, plan, rows, _now(), options=_options("markdown"))
        self.assertFalse(os.path.exists(ps.state_path(str(self.plan_path))))
        md = self.plan_path.read_text(encoding="utf-8")
        self.assertNotIn(ps.ITEMS_START_MARKER, md)
        self.assertIn("| A-1 | Build API | in-progress |", md)


if __name__ == "__main__":
    unittest.main()
