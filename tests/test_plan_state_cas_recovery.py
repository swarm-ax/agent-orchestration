import argparse
import io
import json
import os
import sys
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from test_plan_state_cas import (
    SAMPLE_PLAN,
    _now,
    _options,
    _run_orch,
    _setup_workspace,
    _write_assets,
    core,
    orch_plans,
)


class TestPlanStateCasRecovery(unittest.TestCase):
    def setUp(self):
        _setup_workspace(self)

    def tearDown(self):
        self.tmp.cleanup()

    def _state_mod(self):
        return core._sibling_module("orch_plan_state")

    def test_rollback_markdown_then_reenable_json_detects_divergence(self):
        res1 = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--note", "json-first")
        self.assertEqual(res1.returncode, 0, res1.stdout + res1.stderr)

        _write_assets(self.assets_path, "markdown")
        res2 = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--note", "rollback-change")
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertIn("rollback-change", self.plan_path.read_text(encoding="utf-8"))

        chk = _run_orch(self.env, "plan-check", str(self.plan_path))
        self.assertEqual(chk.returncode, 0, chk.stdout + chk.stderr)
        self.assertNotIn("state.json", chk.stdout)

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
        ps = self._state_mod()
        plan = orch_plans._read_plan(core, str(self.plan_path), strict=True)
        rows = orch_plans._item_rows(plan)
        rows.append(
            {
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
        )

        def keep_editing(attempt):
            self.plan_path.write_text(self.plan_path.read_text(encoding="utf-8") + f"\nedit {attempt}\n", encoding="utf-8")

        result = ps.write_state_and_render(
            core, plan, rows, _now(), options=_options("json"), _pre_render_hook=keep_editing
        )
        self.assertTrue(result["render_deferred"])
        self.assertNotIn("A-NEW", self.plan_path.read_text(encoding="utf-8"))

        hydrated = orch_plans._read_plan(core, str(self.plan_path), strict=True, options=_options("json"))
        self.assertTrue(any(r["id"] == "A-NEW" for r in orch_plans._item_rows(hydrated)))

        sync_res = _run_orch(self.env, "item", "sync", str(self.plan_path))
        self.assertEqual(sync_res.returncode, 0, sync_res.stdout + sync_res.stderr)
        self.assertIn("A-NEW", self.plan_path.read_text(encoding="utf-8"))

    def test_plan_close_and_reopen_sync_state_closed_flag(self):
        ps = self._state_mod()
        close_res = _run_orch(self.env, "plan", "close", str(self.plan_path), "--note", "done")
        self.assertEqual(close_res.returncode, 0, close_res.stdout + close_res.stderr)
        self.assertTrue(ps.read_state(str(self.plan_path))["closed"])

        reopen_res = _run_orch(self.env, "plan", "reopen", str(self.plan_path))
        self.assertEqual(reopen_res.returncode, 0, reopen_res.stdout + reopen_res.stderr)
        self.assertFalse(ps.read_state(str(self.plan_path))["closed"])

    def test_repeated_deferred_plan_close_reports_deferred_action(self):
        # Finding r3 #3: repeating plan close when render defers again must NOT claim "none; plan closed".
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

        real_replace = ps._atomic_replace_checked
        args = argparse.Namespace(
            cmd="plan", operation="close", plan=str(self.plan_path), note="shipped", outcome=None,
            assets=str(self.assets_path), repo=None, plans_dir=str(self.plans_dir),
            now="2026-12-19T18:00:00+00:00", full=False, json=False, ledger=None,
        )
        buf = io.StringIO()
        with mock.patch.object(ps, "_atomic_replace_checked", return_value=False):
            with redirect_stdout(buf):
                rc = orch_plans.plan_cmd(core, args)
        self.assertIs(ps._atomic_replace_checked, real_replace)
        self.assertEqual(rc, 0)
        out = buf.getvalue()
        self.assertNotIn("action: none; plan closed", out)
        self.assertIn("deferred", out.lower())
        self.assertIn("item sync", out)
        self.assertNotIn("orch:closed", self.plan_path.read_text(encoding="utf-8"))

    def test_unblocked_marker_recorded_in_json_mode(self):
        ps = self._state_mod()
        b = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--state", "blocked")
        self.assertEqual(b.returncode, 0, b.stdout + b.stderr)
        u = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--state", "pending")
        self.assertEqual(u.returncode, 0, u.stdout + u.stderr)
        st = ps.read_state(str(self.plan_path))
        self.assertIn("A-1", st.get("unblocked") or {})
        self.assertIn("orch:unblocked", self.plan_path.read_text(encoding="utf-8"))

    def test_item_json_envelope_preserves_data_when_render_warns(self):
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

        misplaced_in_state = SAMPLE_PLAN.replace(
            "Prose note before table.",
            f"{ps.ITEMS_START_MARKER}\nProse note before table.\n{ps.ITEMS_END_MARKER}",
        )
        self.plan_path.write_text(misplaced_in_state, encoding="utf-8")
        res2 = _run_orch(self.env, "item", str(self.plan_path), "A-1", "--note", "changed")
        self.assertNotEqual(res2.returncode, 0)
        self.assertIn("Prose note before table.", self.plan_path.read_text(encoding="utf-8"))

    def test_duplicate_item_ids_rejected_without_overwriting_first_row(self):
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

        sync_res = _run_orch(self.env, "item", "sync", str(self.plan_path))
        self.assertEqual(sync_res.returncode, 0, sync_res.stdout + sync_res.stderr)
        synced_md = self.plan_path.read_text(encoding="utf-8")
        self.assertIn("<!-- orch:closed ", synced_md)
        self.assertIn("- Closure note: shipped", synced_md)

        _write_assets(self.assets_path, "markdown")
        reopen_res = _run_orch(self.env, "plan", "reopen", str(self.plan_path))
        self.assertEqual(reopen_res.returncode, 0, reopen_res.stdout + reopen_res.stderr)
        self.assertNotIn("orch:closed", self.plan_path.read_text(encoding="utf-8"))
        self.assertTrue(ps.read_state(str(self.plan_path)).get("markdown_diverged"))

        _write_assets(self.assets_path, "json")
        close_again = _run_orch(self.env, "plan", "close", str(self.plan_path), "--note", "again")
        self.assertNotEqual(close_again.returncode, 0)
        self.assertNotIn("orch:closed", self.plan_path.read_text(encoding="utf-8"))

    def test_decide_reject_sees_deferred_json_answer_in_other_plan(self):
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

        decisions_mod = core._sibling_module("orch_decisions")
        decisions_mod._decision_rows(core, str(self.plans_dir), _options("json"))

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

        rej = _run_orch(self.env, "decide", str(asker_path), "Q-1", "--reject")
        self.assertEqual(rej.returncode, 0, rej.stdout + rej.stderr)
        asker_state = ps.read_state(str(asker_path))
        self.assertTrue(asker_state["items"][0].get("rejected_decisions"))

    def test_item_ready_preserves_markdown_order_in_default_mode(self):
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

        hit_pr = ps.resolve_item_by_ref(core, rows, "https://github.com/acme/widget/pull/99")
        self.assertEqual(hit_pr["status"], "ok")
        self.assertEqual(hit_pr["item"]["id"], "A-3")

        hit_issue = ps.resolve_item_by_ref(core, rows, "https://github.com/acme/widget/issues/99")
        self.assertEqual(hit_issue["status"], "ok")
        self.assertEqual(hit_issue["item"]["id"], "A-4")

        miss_repo = ps.resolve_item_by_ref(core, rows, "unrelated/repo#43")
        self.assertEqual(miss_repo["status"], "not_found")

        amb = ps.resolve_item_by_ref(core, rows, "#42")
        self.assertEqual(amb["status"], "ambiguous")
        self.assertEqual([m["id"] for m in amb["matches"]], ["A-1", "A-2"])
        self.assertEqual(amb["action"], "rerun with the item id")

    def test_critical_path_ready_ordering_and_scale(self):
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

        chain = [{"id": f"n{i}", "title": f"Node {i}", "state": "pending", "after": [f"n{i - 1}"] if i else []} for i in range(600)]
        t0 = time.monotonic()
        ordered_chain = ps.critical_path_order([chain[0]], all_rows=chain, options=opts, state_kind_fn=orch_plans._state_kind)
        self.assertLess(time.monotonic() - t0, 0.5)
        self.assertEqual(ordered_chain[0]["id"], "n0")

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
