import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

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


def _options(state_mode="json", overlap_advisory="on", warn_blocked=False):
    return {
        "state_prefixes": {
            "pending": ["pending", "todo"],
            "in-progress": ["in progress", "in-progress", "active"],
            "blocked": ["blocked"],
            "needs-owner": ["needs-owner", "needs owner"],
            "done": ["done", "closed", "merged"],
        },
        "warn_blocked_without_friction": warn_blocked,
        "default_repo": "acme/widget",
        "forge_batch_size": 25,
        "plans_state": state_mode,
        "overlap_advisory": overlap_advisory,
        "owner_stale_hours": 24,
        "thread_id_max_chars": 120,
    }


def _now():
    return datetime(2026, 12, 19, 18, 0, 0, tzinfo=timezone.utc)


def _write_assets(assets_path, state_mode="json"):
    assets_path.write_text(
        json.dumps(
            {
                "version": 1,
                "preferences": {
                    "plans": {
                        "state": state_mode,
                        "warn_blocked_without_friction": True,
                    }
                },
            }
        ),
        encoding="utf-8",
    )


def _run_orch(env, *args):
    return subprocess.run(
        [sys.executable, str(SCRIPTS / "orch.py"), *args],
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )


def _setup_workspace(case):
    case.tmp = tempfile.TemporaryDirectory()
    case.root = Path(case.tmp.name)
    case.plans_dir = case.root / "plans"
    case.plans_dir.mkdir()
    case.plan_path = case.plans_dir / "sample.md"
    case.plan_path.write_text(SAMPLE_PLAN, encoding="utf-8")
    case.assets_path = case.root / "assets.json"
    _write_assets(case.assets_path, "json")
    case.env = {
        **os.environ,
        "HOME": str(case.root),
        "AGENT_ORCHESTRATION_ASSETS": str(case.assets_path),
        "AGENT_ORCHESTRATION_LEDGER": str(case.root / "ledger.jsonl"),
    }


class TestPlanStateCas(unittest.TestCase):
    def setUp(self):
        _setup_workspace(self)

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

    def test_crlf_retry_records_actual_written_table_digest(self):
        # Finding r3 #1: retry after first prose newline switches LF->CRLF must record CRLF table digest.
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"note": "crlf-retry"}

        def switch_first_eol_to_crlf(attempt):
            if attempt == 0:
                raw = self.plan_path.read_bytes()
                self.plan_path.write_bytes(raw.replace(b"\n", b"\r\n", 1))

        result = ps.write_state_and_render(
            core,
            plan,
            rows,
            _now(),
            options=_options("json"),
            _pre_render_hook=switch_first_eol_to_crlf,
        )
        self.assertFalse(result["render_deferred"])
        sync_res = _run_orch(self.env, "item", "sync", str(self.plan_path))
        self.assertEqual(sync_res.returncode, 0, sync_res.stdout + sync_res.stderr)

    def test_post_replace_record_digest_oserror_recovers_without_false_conflict(self):
        # Finding r3 #1: OSError in _record_rendered_digest after os.replace must allow exact-pending recovery.
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"note": "first-ok"}
        ps.write_state_and_render(core, plan, rows, _now(), options=_options("json"))

        plan2 = orch_plans._read_plan(core, str(self.plan_path), strict=True, options=_options("json"))
        rows2 = orch_plans._item_rows(plan2)
        rows2[0]["changes"] = {"note": "second-interrupted"}
        real_record = ps._record_rendered_digest
        with mock.patch.object(ps, "_record_rendered_digest", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                ps.write_state_and_render(core, plan2, rows2, _now(), options=_options("json"))
        self.assertIs(ps._record_rendered_digest, real_record)
        self.assertIn("second-interrupted", self.plan_path.read_text(encoding="utf-8"))

        sync_res = _run_orch(self.env, "item", "sync", str(self.plan_path))
        self.assertEqual(sync_res.returncode, 0, sync_res.stdout + sync_res.stderr)
        st = ps.read_state(str(self.plan_path))
        self.assertEqual(st["rendered_rev"], st["rev"])

    def test_post_stage_external_edit_caught_before_replace(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress", "note": "safe"}

        def late_edit(attempt):
            if attempt == 0:
                text = self.plan_path.read_text(encoding="utf-8")
                self.plan_path.write_text(text + "\nLate external prose\n", encoding="utf-8")

        result = ps.write_state_and_render(
            core,
            plan,
            rows,
            _now(),
            options=_options("json"),
            _before_replace_hook=late_edit,
        )
        self.assertFalse(result["render_deferred"])
        md = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("Late external prose", md)
        self.assertIn("| A-1 | Build API | in-progress | #10 | no | safe |", md)

    def test_persistently_changing_prose_defers_render_without_losing_state(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress", "note": "durable-in-state"}

        def keep_editing_prose(attempt):
            text = self.plan_path.read_text(encoding="utf-8")
            self.plan_path.write_text(text + f"\nConcurrent edit {attempt}\n", encoding="utf-8")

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
        md = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("Concurrent edit 0", md)
        self.assertIn("Concurrent edit 1", md)
        state = ps.read_state(str(self.plan_path))
        a1 = next(item for item in state["items"] if item["id"] == "A-1")
        self.assertEqual(a1["state"], "in-progress")
        self.assertEqual(a1["note"], "durable-in-state")

    def test_manual_edit_inside_markers_refuses_silent_overwrite(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress"}
        ps.write_state_and_render(core, plan, rows, _now(), options=_options("json"))

        md = self.plan_path.read_text(encoding="utf-8")
        md = md.replace("| A-1 | Build API | in-progress |", "| A-1 | Build API | hand-edited |")
        self.plan_path.write_text(md, encoding="utf-8")

        plan2 = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows2 = orch_plans._item_rows(plan2)
        rows2[1]["changes"] = {"note": "second update"}
        with self.assertRaises(ValueError) as ctx:
            ps.write_state_and_render(core, plan2, rows2, _now(), options=_options("json"))
        self.assertIn("reconcile", str(ctx.exception).lower())
        self.assertIn("orch.py item", str(ctx.exception))
        self.assertIn("hand-edited", self.plan_path.read_text(encoding="utf-8"))
        st = ps.read_state(str(self.plan_path))
        self.assertEqual(next(i for i in st["items"] if i["id"] == "A-2")["note"], "")

        sync_res = _run_orch(self.env, "item", "sync", str(self.plan_path))
        self.assertNotEqual(sync_res.returncode, 0)
        self.assertIn("hand-edited", self.plan_path.read_text(encoding="utf-8"))

    def test_manual_edit_between_retries_warns_and_preserves_edit(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress"}
        ps.write_state_and_render(core, plan, rows, _now(), options=_options("json"))

        plan2 = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows2 = orch_plans._item_rows(plan2)
        rows2[1]["changes"] = {"note": "retry-test"}

        def tamper_inside_on_attempt_0(attempt):
            if attempt == 0:
                text = self.plan_path.read_text(encoding="utf-8")
                text = text.replace("| A-1 | Build API | in-progress |", "| A-1 | Build API | sneaky-edit |")
                self.plan_path.write_text(text, encoding="utf-8")

        result = ps.write_state_and_render(
            core,
            plan2,
            rows2,
            _now(),
            options=_options("json"),
            _pre_render_hook=tamper_inside_on_attempt_0,
        )
        self.assertTrue(result["render_deferred"])
        self.assertTrue(any("orch.py item" in w for w in result["warnings"]))
        self.assertIn("sneaky-edit", self.plan_path.read_text(encoding="utf-8"))

    def test_invalid_markers_rejected_by_render_and_plan_check(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress"}
        ps.write_state_and_render(core, plan, rows, _now(), options=_options("json"))

        good_md = self.plan_path.read_text(encoding="utf-8")
        bad_cases = {
            "missing_end": good_md.replace(ps.ITEMS_END_MARKER, ""),
            "duplicate_start": good_md.replace(ps.ITEMS_START_MARKER, ps.ITEMS_START_MARKER + "\n" + ps.ITEMS_START_MARKER),
            "reversed": good_md.replace(ps.ITEMS_START_MARKER, "TEMP").replace(ps.ITEMS_END_MARKER, ps.ITEMS_START_MARKER).replace("TEMP", ps.ITEMS_END_MARKER),
        }
        for name, content in bad_cases.items():
            with self.subTest(case=name):
                self.plan_path.write_text(content, encoding="utf-8")
                bad_plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
                with self.assertRaises(ValueError):
                    ps.write_state_and_render(core, bad_plan, bad_plan["layout"]["rows"] if bad_plan["layout"] else [], _now(), options=_options("json"))
                lines, action, rc = orch_plans._plan_check(core, str(self.plan_path), str(self.plans_dir), plans_state="json")
                self.assertNotEqual(rc, 0)
                self.assertTrue(any("marker" in line.lower() for line in lines))
                self.assertIn("marker", action.lower())

    def test_markers_wrapping_prose_or_blank_line_rejected_before_migration(self):
        # Finding r3 #2: markers must wrap ONLY the Items table (no prose or blank lines inside).
        ps = self._state_mod()
        for label, prefix in (("prose", "Extra prose line\n"), ("blank", "\n")):
            with self.subTest(case=label):
                plan_file = self.plans_dir / f"wrap_{label}.md"
                wrapped = SAMPLE_PLAN.replace(
                    "| ID |",
                    f"{ps.ITEMS_START_MARKER}\n{prefix}| ID |",
                ).replace(
                    "\n\nProse note after table.",
                    f"\n{ps.ITEMS_END_MARKER}\n\nProse note after table.",
                )
                plan_file.write_text(wrapped, encoding="utf-8")

                lines, action, rc = orch_plans._plan_check(core, str(plan_file), str(self.plans_dir), plans_state="json")
                self.assertNotEqual(rc, 0)
                self.assertTrue(any("marker" in line.lower() for line in lines))
                self.assertIn("marker", action.lower())

                res = _run_orch(self.env, "item", str(plan_file), "A-1", "--note", "updated")
                self.assertNotEqual(res.returncode, 0)
                self.assertFalse(os.path.exists(ps.state_path(str(plan_file))))
                self.assertFalse(os.path.exists(ps.backup_path(str(plan_file))))

    def test_cas_rev_conflict_rejected_sequential_and_concurrent_barrier(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        state, _, _ = ps.ensure_state(core, plan, now=_now())
        self.assertEqual(state["rev"], 1)

        barrier = threading.Barrier(2)
        outcomes = []
        outcomes_lock = threading.Lock()

        def writer(tag):
            barrier.wait()
            new_state = dict(state, rev=2, owner_host=tag)
            try:
                ps.save_state(core, str(self.plan_path), new_state, expected_rev=1)
                with outcomes_lock:
                    outcomes.append(("ok", tag))
            except ValueError:
                with outcomes_lock:
                    outcomes.append(("conflict", tag))

        t1 = threading.Thread(target=writer, args=("writer-1",))
        t2 = threading.Thread(target=writer, args=("writer-2",))
        t1.start()
        t2.start()
        t1.join()
        t2.join()

        ok_results = [o for o in outcomes if o[0] == "ok"]
        conflict_results = [o for o in outcomes if o[0] == "conflict"]
        self.assertEqual(len(ok_results), 1, f"expected exactly 1 winner, got {outcomes}")
        self.assertEqual(len(conflict_results), 1, f"expected exactly 1 conflict, got {outcomes}")
        final_state = ps.read_state(str(self.plan_path))
        self.assertEqual(final_state["rev"], 2)
        self.assertEqual(final_state["owner_host"], ok_results[0][1])

    def test_custom_evidence_column_preserved_across_migration_and_render(self):
        custom_md = """# Custom Column Plan

## Current state
Owner thread: thread-owner-1
Repo: acme/widget

| ID | Item | State | PR / issue | Needs owner | Evidence | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E-1 | Verify build | pending | #1 | no | run-12345 | init | | |
"""
        self.plan_path.write_text(custom_md, encoding="utf-8")
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"note": "updated"}
        ps.write_state_and_render(core, plan, rows, _now(), options=_options("json"))

        updated_md = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("Evidence", updated_md)
        self.assertIn("run-12345", updated_md)
        self.assertIn("updated", updated_md)

    def test_four_column_table_expands_standard_columns_and_clears_stale_harnesses(self):
        four_col = """# Four Column Plan

## Current state
Owner thread: thread-owner-1
Repo: acme/widget

| ID | Item | State | Needs owner |
| --- | --- | --- | --- |
| F-1 | Minimal item | pending | no |
"""
        self.plan_path.write_text(four_col, encoding="utf-8")
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {
            "ref": "#77",
            "note": "added ref",
            "threads": "thr-1",
            "thread_harnesses": json.dumps({"thr-1": "codex"}),
        }
        ps.write_state_and_render(core, plan, rows, _now(), options=_options("json"))
        md1 = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("PR / issue", md1)
        self.assertIn("#77", md1)
        self.assertIn("added ref", md1)

        plan2 = orch_plans._read_plan(core, str(self.plan_path), strict=True, options=_options("json"))
        rows2 = orch_plans._item_rows(plan2)
        rows2[0]["changes"] = {"threads": ""}
        ps.write_state_and_render(core, plan2, rows2, _now(), options=_options("json"))
        st = ps.read_state(str(self.plan_path))
        self.assertEqual(st["items"][0]["threads"], [])
        self.assertEqual(st["items"][0]["thread_harnesses"], {})


if __name__ == "__main__":
    unittest.main()
