"""Done plan rows with open tracker refs are reported and never auto-reopened."""

import json
import unittest

from tests._isolation import isolate_module
from tests._plan_items_fixture import PlanItemsFixture, HEADER

setUpModule = isolate_module
LATER = "2026-12-01T00:00:00Z"


class OpenDoneRefs(PlanItemsFixture, unittest.TestCase):
    def forge(self, response):
        env, calls = self.fake_forge({"demo/app": response})
        self.plan.write_text("Repo: demo/app\n" + HEADER, encoding="utf-8")
        return env, calls

    def add(self, title, ref, state):
        self.run_orch("item", self.plan, title, "--new", "--ref", ref, "--state", state)
        return next(row["id"] for row in self.board()["items"] if row["item"] == title)

    def board_data(self, env, *args):
        out = json.loads(self.run_orch("board", "--json", "--reconcile", *args, env=env, now=LATER))
        return {**out["data"], "notes": out.get("warnings", [])}

    def test_done_row_with_open_ref_is_reported_not_rewritten(self):
        env, calls = self.forge({40: {"issueState": "OPEN"}})
        row = self.add("Early close", "#40", "done")
        before = self.plan.read_bytes()
        for flags in ((), ("--apply",)):
            out = self.run_orch("item", "sync", self.plan, *flags, env=env)
            lines = out.splitlines()
            self.assertEqual(len(lines), 2, out)
            self.assertTrue(lines[0].startswith(f"advisory: done item {row} has open demo/app#40"), out)
            self.assertNotIn("--state done", out)
            self.assertIn(f"orch.py item sample {row} --state pending", lines[0])
            self.assertEqual(lines[1], "action: close or reopen 1 done item(s) with open refs")
            self.assertEqual(self.plan.read_bytes(), before)
        self.assertEqual(json.loads(calls.read_text().splitlines()[0]), ["demo/app", [40]])

    def test_receipt_lists_open_done_without_changing_observations(self):
        env, _ = self.forge({40: {"issueState": "OPEN"}, 41: {"issueState": "OPEN"}})
        row = self.add("Early close", "#40", "done")
        self.add("Active", "#41", "pending")
        out = self.run_orch("item", "sync", self.plan, "--receipt", env=env)
        receipt = json.loads(next(x.removeprefix("plan receipt: ") for x in out.splitlines() if x.startswith("plan receipt: ")))
        self.assertEqual([o[:3] for o in receipt["observations"]], [["demo/app", 41, "open"]])
        self.assertEqual(receipt["open_done"], [[row, ["demo/app#40"]]])

    def test_omnibus_done_row_flags_only_the_open_ref_and_blocks_close(self):
        env, _ = self.forge({10: {"issueState": "CLOSED"}, 11: {"issueState": "OPEN"}})
        row = self.add("Batch", "#10, #11", "done")
        out = self.run_orch("item", "sync", self.plan, env=env)
        self.assertIn("has open demo/app#11;", out)
        self.assertNotIn("#10;", out)
        data = self.board_data(env)
        self.assertNotIn("close_due", data)
        note = next(n for n in data["notes"] if n.startswith("advisory: sample done item"))
        self.assertIn(f"{row} has open demo/app#11", note)
        self.assertIn("orch.py item", note)

    def test_done_row_with_closed_refs_is_quiet_and_close_due(self):
        env, _ = self.forge({10: {"issueState": "CLOSED"}, 11: {"pullState": "MERGED"}})
        self.add("Batch", "#10 #11", "done")
        self.assertEqual(self.run_orch("item", "sync", self.plan, env=env), "action: none\n")
        data = self.board_data(env)
        self.assertEqual(data["close_due"], ["sample"])
        self.assertFalse([n for n in data["notes"] if n.startswith("advisory:")])

    def test_dropped_row_with_open_ref_is_not_flagged(self):
        env, calls = self.forge({50: {"issueState": "OPEN"}})
        self.add("Abandoned", "#50", "dropped")
        self.assertEqual(self.run_orch("item", "sync", self.plan, env=env), "action: none\n")
        self.assertFalse(calls.exists())
        self.assertEqual(self.board_data(env)["close_due"], ["sample"])

    def test_close_due_is_unchanged_without_reconcile(self):
        env, calls = self.forge({40: {"issueState": "OPEN"}})
        self.add("Early close", "#40", "done")
        data = json.loads(self.run_orch("board", "--json", env=env, now=LATER))["data"]
        self.assertEqual(data["close_due"], ["sample"])
        self.assertFalse(calls.exists())
