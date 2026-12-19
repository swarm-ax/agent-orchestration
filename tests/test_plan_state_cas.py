import json
import os
import subprocess
import sys
import tempfile
import threading
import time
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


class TestPlanStateCas(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.plans_dir = self.root / "plans"
        self.plans_dir.mkdir()
        self.plan_path = self.plans_dir / "sample.md"
        self.plan_path.write_text(SAMPLE_PLAN, encoding="utf-8")
        self.assets_path = self.root / "assets.json"
        _write_assets(self.assets_path, "json")
        self.env = {
            **os.environ,
            "HOME": str(self.root),
            "AGENT_ORCHESTRATION_ASSETS": str(self.assets_path),
            "AGENT_ORCHESTRATION_LEDGER": str(self.root / "ledger.jsonl"),
        }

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

    def test_post_stage_external_edit_caught_before_replace(self):
        # Finding #1: external edit occurring after staging right before os.replace must be detected.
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
        # Finding r2 #1: any table digest mismatch vs last rendered JSON state refuses silent overwrite.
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
        # Neither the manual edit nor state.json is clobbered.
        self.assertIn("hand-edited", self.plan_path.read_text(encoding="utf-8"))
        st = ps.read_state(str(self.plan_path))
        self.assertEqual(next(i for i in st["items"] if i["id"] == "A-2")["note"], "")

        # item sync must also refuse to silently clobber manual/rollback edits.
        sync_res = _run_orch(self.env, "item", "sync", str(self.plan_path))
        self.assertNotEqual(sync_res.returncode, 0)
        self.assertIn("hand-edited", self.plan_path.read_text(encoding="utf-8"))

    def test_manual_edit_between_retries_warns_and_preserves_edit(self):
        # Finding r1 #6 / r2 #1: edit inside markers inserted between attempt 0 and retry attempt 1 warns and is NOT overwritten.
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
        # Finding #6: duplicate, reversed, or unclosed markers must fail explicitly.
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

    def test_cas_rev_conflict_rejected_sequential_and_concurrent_barrier(self):
        # Finding #2: two concurrent threads with expected_rev=1 must serialize; exactly one succeeds.
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        state, _, _ = ps.ensure_state(core, plan, now=_now())
        stale_rev = state["rev"]
        self.assertEqual(stale_rev, 1)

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
        # Finding #3: opaque custom columns like Evidence must survive migration and updates.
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
        # Finding #9: 4-col table must expand for ref/note, and clearing --thread must clear thread_harnesses.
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

    def test_rollback_markdown_then_reenable_json_detects_divergence(self):
        # Finding #4: edits made during markdown rollback must not be silently overwritten on json re-enable.
        res1 = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--note", "json-first")
        self.assertEqual(res1.returncode, 0, res1.stdout + res1.stderr)

        _write_assets(self.assets_path, "markdown")
        res2 = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--note", "rollback-change")
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertIn("rollback-change", self.plan_path.read_text(encoding="utf-8"))

        # In markdown rollback mode, plan-check must not emit false JSON-restore warnings.
        chk = _run_orch(self.env, "plan-check", str(self.plan_path))
        self.assertEqual(chk.returncode, 0, chk.stdout + chk.stderr)
        self.assertNotIn("state.json", chk.stdout)

        # Re-enabling json mode must refuse to clobber rollback-change silently via BOTH item and item sync.
        _write_assets(self.assets_path, "json")
        res3 = _run_orch(self.env, "item", str(self.plan_path), "A-2", "--note", "after-reenable")
        self.assertNotEqual(res3.returncode, 0)
        self.assertIn("rollback-change", self.plan_path.read_text(encoding="utf-8"))
        self.assertIn("reconcile", (res3.stdout + res3.stderr).lower())

        res4 = _run_orch(self.env, "item", "sync", str(self.plan_path))
        self.assertNotEqual(res4.returncode, 0)
        self.assertIn("rollback-change", self.plan_path.read_text(encoding="utf-8"))
        self.assertIn("reconcile", (res4.stdout + res4.stderr).lower())

    def test_decide_and_next_item_update_preserve_answer_in_json_mode(self):
        # Finding #5: decide must write through JSON backend so next item update keeps the decision.
        q = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--needs-owner", "Ship now?")
        self.assertEqual(q.returncode, 0, q.stdout + q.stderr)

        dec = _run_orch(self.env, "decide", str(self.plan_path), "A-1", "Yes, ship it")
        self.assertEqual(dec.returncode, 0, dec.stdout + dec.stderr)
        self.assertIn("Yes, ship it", self.plan_path.read_text(encoding="utf-8"))

        upd = _run_orch(self.env, "item", str(self.plan_path), "A-2", "--note", "follow-on")
        self.assertEqual(upd.returncode, 0, upd.stdout + upd.stderr)
        md = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("Yes, ship it", md)
        self.assertNotIn("yes: Ship now?", md)

    def test_deferred_render_reads_authoritative_state_and_sync_recovers(self):
        # Finding #7: reads must see JSON state when render is deferred; item sync recovers projection.
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        new_row = {
            "id": "A-NEW",
            "title": "Deferred item",
            "item": "A-NEW Deferred item",
            "state": "pending",
            "ref": "",
            "owner": "no",
            "note": "",
            "after": [],
            "updated": "",
            "threads": [],
            "thread_harnesses": {},
            "changes": {"state": "pending", "note": "only-in-json"},
        }
        rows.append(new_row)

        def keep_editing(attempt):
            self.plan_path.write_text(self.plan_path.read_text(encoding="utf-8") + f"\nedit {attempt}\n", encoding="utf-8")

        result = ps.write_state_and_render(
            core, plan, rows, _now(), options=_options("json"), _pre_render_hook=keep_editing
        )
        self.assertTrue(result["render_deferred"])
        self.assertNotIn("A-NEW", self.plan_path.read_text(encoding="utf-8"))

        hydrated = orch_plans._read_plan(core, str(self.plan_path), strict=True, options=_options("json"))
        self.assertTrue(any(r["id"] == "A-NEW" for r in orch_plans._item_rows(hydrated)))

        # Recovery via render_state_to_markdown (and item sync CLI).
        sync_res = _run_orch(self.env, "item", "sync", str(self.plan_path))
        self.assertEqual(sync_res.returncode, 0, sync_res.stdout + sync_res.stderr)
        self.assertIn("A-NEW", self.plan_path.read_text(encoding="utf-8"))

    def test_plan_close_and_reopen_sync_state_closed_flag(self):
        # Finding #8: plan close / plan reopen must keep state.json closed flag in sync.
        ps = self._state_mod()
        close_res = _run_orch(self.env, "plan", "close", str(self.plan_path), "--note", "done")
        self.assertEqual(close_res.returncode, 0, close_res.stdout + close_res.stderr)
        self.assertTrue(ps.read_state(str(self.plan_path))["closed"])

        reopen_res = _run_orch(self.env, "plan", "reopen", str(self.plan_path))
        self.assertEqual(reopen_res.returncode, 0, reopen_res.stdout + reopen_res.stderr)
        self.assertFalse(ps.read_state(str(self.plan_path))["closed"])

    def test_unblocked_marker_recorded_in_json_mode(self):
        # Finding #11: blocked -> pending must record orch:unblocked in both Markdown and JSON modes.
        ps = self._state_mod()
        b = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--state", "blocked")
        self.assertEqual(b.returncode, 0, b.stdout + b.stderr)
        u = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--state", "pending")
        self.assertEqual(u.returncode, 0, u.stdout + u.stderr)
        st = ps.read_state(str(self.plan_path))
        self.assertIn("A-1", st.get("unblocked") or {})
        self.assertIn("orch:unblocked", self.plan_path.read_text(encoding="utf-8"))

    def test_item_json_envelope_preserves_data_when_render_warns(self):
        # Finding r1 #12: render warnings must appear in envelope["warnings"] with updated item in envelope["data"].
        import argparse
        import io
        from contextlib import redirect_stdout
        item_mod = core._sibling_module("orch_item")
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        plan["render_warnings"] = ["note: Markdown re-render deferred; use orch.py item sync"]
        row = {"id": "A-1", "title": "Build API", "state": "in-progress", "threads": [], "changes": {"note": "changed"}}
        args = argparse.Namespace(
            json=True, fields=None, limit=None, cmd="item", repo=None,
            assets=str(self.assets_path), plans_dir=str(self.plans_dir), source=None,
            owner_thread=None,
        )
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = item_mod._print_item_update(
                core, args, str(self.plan_path), row=row, changes={"note": "changed"},
                options=_options("json"), plan=plan, ap=str(self.assets_path),
                report=None, decisions=[], retired=0, advisory=None,
            )
        self.assertEqual(rc, 0)
        envelope = json.loads(buf.getvalue())
        self.assertEqual(envelope.get("schema"), 1)
        self.assertEqual(envelope["data"].get("id"), "A-1")
        self.assertTrue(any("orch.py item sync" in w for w in envelope.get("warnings", [])))

    def test_markers_outside_current_state_rejected(self):
        # Finding r2 #2: well-ordered markers in ## History or not wrapping the table must fail explicitly.
        ps = self._state_mod()
        bad_md = SAMPLE_PLAN + f"\n## History\n{ps.ITEMS_START_MARKER}\nHistorical prose\n{ps.ITEMS_END_MARKER}\n"
        self.plan_path.write_text(bad_md, encoding="utf-8")

        res = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--note", "changed")
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Historical prose", self.plan_path.read_text(encoding="utf-8"))
        self.assertFalse(os.path.exists(ps.state_path(str(self.plan_path))))

        lines, action, rc = orch_plans._plan_check(core, str(self.plan_path), str(self.plans_dir), plans_state="json")
        self.assertNotEqual(rc, 0)
        self.assertTrue(any("marker" in line.lower() for line in lines))
        self.assertIn("marker", action.lower())

        # Markers inside Current state wrapping prose above the actual table must also be rejected.
        misplaced_in_state = SAMPLE_PLAN.replace(
            "Prose note before table.",
            f"{ps.ITEMS_START_MARKER}\nProse note before table.\n{ps.ITEMS_END_MARKER}",
        )
        self.plan_path.write_text(misplaced_in_state, encoding="utf-8")
        res2 = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--note", "changed")
        self.assertNotEqual(res2.returncode, 0)
        self.assertIn("Prose note before table.", self.plan_path.read_text(encoding="utf-8"))

    def test_duplicate_item_ids_rejected_without_overwriting_first_row(self):
        # Finding r2 #3: duplicate A-2 must be rejected before migrating/writing/rendering.
        ps = self._state_mod()
        dup_md = SAMPLE_PLAN.replace("| A-3 | Write docs |", "| A-2 | Write docs |")
        self.plan_path.write_text(dup_md, encoding="utf-8")

        res = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--note", "changed")
        self.assertNotEqual(res.returncode, 0)
        md_after = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("Build UI", md_after)
        self.assertIn("Write docs", md_after)
        self.assertFalse(os.path.exists(ps.state_path(str(self.plan_path))))

        lines, action, rc = orch_plans._plan_check(core, str(self.plan_path), str(self.plans_dir), plans_state="json")
        self.assertNotEqual(rc, 0)
        self.assertTrue(any("duplicate" in line.lower() for line in lines))
        self.assertIn("unique", action.lower())

    def test_deferred_plan_close_recovered_and_rollback_reopen_marks_diverged(self):
        # Finding r2 #4: deferred close must be recoverable via item sync and plan close;
        # rollback reopen in markdown mode must mark markdown_diverged=True.
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        for r in rows:
            r["changes"] = {"state": "done", "owner": "no"}

        def keep_editing(attempt):
            self.plan_path.write_text(self.plan_path.read_text(encoding="utf-8") + f"\nclose-edit {attempt}\n", encoding="utf-8")

        result = ps.write_state_and_render(
            core, plan, rows, _now(), options=_options("json"), close_note="shipped", _pre_render_hook=keep_editing
        )
        self.assertTrue(result["render_deferred"])
        self.assertTrue(ps.read_state(str(self.plan_path))["closed"])
        self.assertNotIn("orch:closed", self.plan_path.read_text(encoding="utf-8"))

        # item sync must recover the deferred close marker and closure note even though state is closed.
        sync_res = _run_orch(self.env, "item", "sync", str(self.plan_path))
        self.assertEqual(sync_res.returncode, 0, sync_res.stdout + sync_res.stderr)
        synced_md = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("<!-- orch:closed ", synced_md)
        self.assertIn("- Closure note: shipped", synced_md)

        # Rollback reopen in markdown mode must set markdown_diverged=True on sidecar.
        _write_assets(self.assets_path, "markdown")
        reopen_res = _run_orch(self.env, "plan", "reopen", str(self.plan_path))
        self.assertEqual(reopen_res.returncode, 0, reopen_res.stdout + reopen_res.stderr)
        self.assertNotIn("orch:closed", self.plan_path.read_text(encoding="utf-8"))
        self.assertTrue(ps.read_state(str(self.plan_path)).get("markdown_diverged"))

        # Re-enabling json must NOT silently re-close the plan.
        _write_assets(self.assets_path, "json")
        close_again = _run_orch(self.env, "plan", "close", str(self.plan_path), "--note", "again")
        self.assertNotEqual(close_again.returncode, 0)
        self.assertNotIn("orch:closed", self.plan_path.read_text(encoding="utf-8"))

    def test_decide_reject_sees_deferred_json_answer_in_other_plan(self):
        # Finding r2 #5: decide --reject must hydrate other plans from state.json and invalidate negative cache.
        ps = self._state_mod()
        asker_path = self.plans_dir / "asker.md"
        answerer_path = self.plans_dir / "answerer.md"
        asker_md = """# Asker

## Current state
Owner thread: thread-asker
Repo: acme/widget

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Q-1 | Ask question | blocked | #55 | yes: Use cache? | | | |
"""
        answerer_md = """# Answerer

## Current state
Owner thread: thread-answerer
Repo: acme/widget

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- |
| R-1 | Answered elsewhere | pending | #55 | no | | | |
"""
        asker_path.write_text(asker_md, encoding="utf-8")
        answerer_path.write_text(answerer_md, encoding="utf-8")

        # Warm the negative cache before the deferred JSON answer exists.
        decisions_mod = core._sibling_module("orch_decisions")
        decisions_mod._decision_rows(core, str(self.plans_dir), _options("json"))

        # Write a decision ONLY to answerer.state.json via a deferred render.
        ans_plan = orch_plans._read_plan(core, str(answerer_path), strict=True)
        ans_rows = orch_plans._item_rows(ans_plan)
        ans_rows[0]["changes"] = {
            "decisions": json.dumps([{"at": "2026-12-19T18:00:00+00:00", "text": "Yes, cache it", "source": "thread-answerer"}]),
        }

        def keep_editing(attempt):
            answerer_path.write_text(answerer_path.read_text(encoding="utf-8") + f"\ndiff {attempt}\n", encoding="utf-8")

        res = ps.write_state_and_render(core, ans_plan, ans_rows, _now(), options=_options("json"), _pre_render_hook=keep_editing)
        self.assertTrue(res["render_deferred"])
        self.assertNotIn("Yes, cache it", answerer_path.read_text(encoding="utf-8"))

        # decide --reject on asker must see answerer's deferred JSON decision and record rejected_decisions.
        rej = _run_orch(self.env, "decide", str(asker_path), "Q-1", "--reject")
        self.assertEqual(rej.returncode, 0, rej.stdout + rej.stderr)
        asker_state = ps.read_state(str(asker_path))
        self.assertTrue(asker_state["items"][0].get("rejected_decisions"))

    def test_item_ready_preserves_markdown_order_in_default_mode(self):
        # Finding r2 #6: default markdown mode must keep original Markdown table order (leaf, root).
        order_md = """# Order Plan

## Current state
Owner thread: thread-owner-1
Repo: acme/widget

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- |
| leaf | Leaf item | pending | | no | | | |
| root | Root item | pending | | no | | | |
| child | Child item | pending | | no | | root | |
"""
        self.plan_path.write_text(order_md, encoding="utf-8")
        _write_assets(self.assets_path, "markdown")
        md_res = _run_orch(self.env, "item", "ready", str(self.plan_path))
        self.assertEqual(md_res.returncode, 0, md_res.stdout + md_res.stderr)
        self.assertLess(md_res.stdout.index("ready: leaf"), md_res.stdout.index("ready: root"))

        _write_assets(self.assets_path, "json")
        json_res = _run_orch(self.env, "item", "ready", str(self.plan_path))
        self.assertEqual(json_res.returncode, 0, json_res.stdout + json_res.stderr)
        self.assertLess(json_res.stdout.index("ready: root"), json_res.stdout.index("ready: leaf"))

    def test_plan_check_reports_parity_mismatch(self):
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows[0]["changes"] = {"state": "in-progress"}
        ps.write_state_and_render(core, plan, rows, _now(), options=_options("json"))

        md = self.plan_path.read_text(encoding="utf-8").replace("| A-1 | Build API | in-progress |", "| A-1 | Build API | drifted |")
        self.plan_path.write_text(md, encoding="utf-8")

        lines, action, rc = orch_plans._plan_check(core, str(self.plan_path), str(self.plans_dir), plans_state="json")
        self.assertNotEqual(rc, 0)
        self.assertTrue(any("parity" in line.lower() for line in lines))
        self.assertIn("orch.py", action)

    def test_by_ref_lookup_stability_repo_kind_and_ambiguity(self):
        # Finding #14: preserve repo and issue/pull kind; never match unrelated/repo#43 to bare #43.
        ps = self._state_mod()
        rows = [
            {"id": "A-1", "title": "API fix", "ref": "acme/widget#42", "state": "pending"},
            {"id": "A-2", "title": "Other repo fix", "ref": "other/lib#42", "state": "pending"},
            {"id": "A-3", "title": "Docs PR", "ref": "https://github.com/acme/widget/pull/99", "state": "pending"},
            {"id": "A-4", "title": "Docs issue", "ref": "https://github.com/acme/widget/issues/99", "state": "pending"},
            {"id": "A-5", "title": "Bare ref", "ref": "#43", "state": "pending"},
        ]
        hit = ps.resolve_item_by_ref(core, rows, "#42", repo="acme/widget", default_repo="acme/widget")
        self.assertEqual(hit["status"], "ok")
        self.assertEqual(hit["item"]["id"], "A-1")

        # Exact PR URL must match PR only, not issue with same repo/number.
        hit_pr = ps.resolve_item_by_ref(core, rows, "https://github.com/acme/widget/pull/99")
        self.assertEqual(hit_pr["status"], "ok")
        self.assertEqual(hit_pr["item"]["id"], "A-3")

        hit_issue = ps.resolve_item_by_ref(core, rows, "https://github.com/acme/widget/issues/99")
        self.assertEqual(hit_issue["status"], "ok")
        self.assertEqual(hit_issue["item"]["id"], "A-4")

        # Unrelated repo query must NOT match bare #43 when no default repo binds it.
        miss_repo = ps.resolve_item_by_ref(core, rows, "unrelated/repo#43")
        self.assertEqual(miss_repo["status"], "not_found")

        # Unqualified #42 across two repos -> ambiguous, no write.
        amb = ps.resolve_item_by_ref(core, rows, "#42")
        self.assertEqual(amb["status"], "ambiguous")
        self.assertEqual([m["id"] for m in amb["matches"]], ["A-1", "A-2"])
        self.assertEqual(amb["action"], "rerun with the item id")

    def test_critical_path_ready_ordering_and_scale(self):
        # Finding #10: 600-node chain and 79-item 26-diamond plan must complete fast without RecursionError.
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
        self.assertEqual([r["id"] for r in ordered], ["root-long", "root-short", "leaf"])

        cyclic = [
            {"id": "c1", "title": "C1", "state": "pending", "after": ["c2"]},
            {"id": "c2", "title": "C2", "state": "pending", "after": ["c1"]},
        ]
        ordered_cyclic = ps.critical_path_order(cyclic, all_rows=cyclic, options=opts, state_kind_fn=orch_plans._state_kind)
        self.assertEqual(len(ordered_cyclic), 2)

        # 600-node linear chain (previously raised RecursionError).
        chain = [{"id": f"n{i}", "title": f"Node {i}", "state": "pending", "after": [f"n{i - 1}"] if i else []} for i in range(600)]
        t0 = time.monotonic()
        ordered_chain = ps.critical_path_order([chain[0]], all_rows=chain, options=opts, state_kind_fn=orch_plans._state_kind)
        self.assertLess(time.monotonic() - t0, 0.5)
        self.assertEqual(ordered_chain[0]["id"], "n0")

        # 79-item 26-diamond DAG (previously hung > 5s).
        diamonds = [{"id": "d0", "title": "Start", "state": "pending", "after": []}]
        prev = "d0"
        for k in range(26):
            a_id, b_id, j_id = f"a{k}", f"b{k}", f"j{k}"
            diamonds.append({"id": a_id, "title": a_id, "state": "pending", "after": [prev]})
            diamonds.append({"id": b_id, "title": b_id, "state": "pending", "after": [prev]})
            diamonds.append({"id": j_id, "title": j_id, "state": "pending", "after": [a_id, b_id]})
            prev = j_id
        self.assertEqual(len(diamonds), 79)
        t1 = time.monotonic()
        ordered_diam = ps.critical_path_order([diamonds[0]], all_rows=diamonds, options=opts, state_kind_fn=orch_plans._state_kind)
        self.assertLess(time.monotonic() - t1, 0.5)
        self.assertEqual(ordered_diam[0]["id"], "d0")

    def test_advisory_path_overlap_dotfiles_and_wildcards(self):
        # Finding #16: .github/x must NOT match github/x; *.py and a* MUST overlap.
        ps = self._state_mod()
        self.assertFalse(ps.patterns_overlap(".github/x", "github/x"))
        self.assertTrue(ps.patterns_overlap("./src\\x.py", "src/*.py"))
        self.assertTrue(ps.patterns_overlap("*.py", "a*"))
        self.assertFalse(ps.patterns_overlap("*.py", "*.md"))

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
        self.assertIn("other/B-1", ps.format_overlap_note(overlaps[0]))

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
