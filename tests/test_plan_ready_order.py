"""Tests for #492 slice 2a: critical-path `item ready` order and its JSON contract."""

import json
import unittest

from tests._isolation import isolate_module
from tests._plan_items_fixture import PlanItemsFixture, HEADER

setUpModule = isolate_module

TABLE = "| ID | Item | State | Needs owner | After |\n|---|---|---|---|---|\n"
RECEIPT = "launch-" + "0" * 32


def row(item, state="pending", after=""):
    return f"| {item} | {item} | {state} | no | {after} |\n"


class PlanReadyOrder(PlanItemsFixture, unittest.TestCase):
    def write(self, *rows, before=""):
        self.plan.write_text(HEADER + before + TABLE + "".join(rows), encoding="utf-8")

    def ready(self, **kwargs):
        out = json.loads(self.run_orch("item", "ready", "sample", "--json", **kwargs))
        return out["data"]

    def ids(self, **kwargs):
        return [item["id"] for item in self.ready(**kwargs)["ready"]]

    def write_receipts(self, receipts):
        self.plan.with_name("sample.md.dispatch.json").write_text(
            receipts if isinstance(receipts, str) else json.dumps(receipts), encoding="utf-8")

    def test_deep_chain_orders_longest_downstream_chain_first(self):
        depth = 1500
        chain = [row(f"c{i}", "done" if i == 0 else "pending", f"c{i - 1}" if i else "") for i in range(depth)]
        self.write(row("z"), row("y"), *chain)
        data = self.ready()
        self.assertEqual([(r["id"], r["height"]) for r in data["ready"]], [("c1", depth - 2), ("z", 0), ("y", 0)])
        lines = [line for line in self.run_orch("item", "ready", "sample").splitlines() if line.startswith("ready:")]
        self.assertEqual([line.split()[1] for line in lines], ["c1", "z", "y"])

    def test_cycle_does_not_hang_or_reorder_other_items(self):
        self.write(row("u"), row("a", after="u,b"), row("b", after="a"), row("m", after="k"), row("k"))
        data = self.ready()
        self.assertEqual([(r["id"], r["height"]) for r in data["ready"]], [("k", 1), ("u", 0)])

    def test_state_prefixes_json_is_canonical(self):
        self.write(row("a"))
        default = self.ready()
        self.assertEqual(default["state_prefixes"]["done"][:2], ["done", "closed"])
        self.assertNotIn("hecho", default["state_prefixes"]["done"])
        self.assertEqual(default["state_prefixes_folded"], default["state_prefixes"])
        self.assets.write_text(
            "preferences:\n  plans:\n    warn_blocked_without_friction: FALSE\n  board:\n    state_prefixes:\n"
            "      done:\n        - archived\n        - \"Released  Final\"\n"
            "      blocked: [Straße, ẞtop, ſlow, Οδος]\n", encoding="utf-8")
        custom = self.ready()
        self.assertEqual(custom["state_prefixes"]["done"], ["archived", "Released  Final"])
        self.assertEqual(custom["state_prefixes_folded"]["done"], ["archived", "released final"])
        self.assertEqual(custom["state_prefixes_folded"]["blocked"], ["strasse", "sstop", "slow", "οδοσ"])
        self.assertEqual(custom["state_prefixes"]["pending"], default["state_prefixes"]["pending"])
        self.write(row("a", "released  final"), row("b", after="a"))
        self.assertEqual(self.ids(), ["b"])
        self.assets.write_text("preferences:\n  board:\n    state_prefixes:\n      done: [archived, released: final]\n",
                               encoding="utf-8")
        self.assertEqual(self.ready()["state_prefixes"], default["state_prefixes"])

    def test_paused_marker_scope_ignores_fences_and_requires_column_zero(self):
        rows = (row("a"), row("b"))
        fenced = '```\n<!-- orch:paused {"item a": "hold"} -->\n```\n'
        indented = '    <!-- orch:paused {"item a": "hold"} -->\n'
        self.write(*rows, before=fenced + indented + "\n")
        self.assertEqual(self.ids(), ["a", "b"])
        self.write(*rows, before='<!-- orch:paused {"item a": "hold"} -->\n\n')
        self.assertEqual(self.ids(), ["b"])
        self.write(*rows, before='<!-- orch:paused {"plan": "hold"} -->\n\n')
        self.assertEqual(self.ids(), [])

    def test_dispatch_receipts_fail_closed_and_filter_pending(self):
        self.write(row("a", "running"), row("b", "blocked"), row("c", "done"), row("d"))
        record = {"item": "a", "step": "implement", "state": "running"}
        self.write_receipts({
            RECEIPT: record,
            "launch-" + "1" * 32: {**record, "item": "b"},
            "launch-" + "2" * 32: {**record, "item": "c"},
            "launch-" + "3" * 32: {**record, "item": "d", "thread": "child"},
        })
        data = self.ready()
        self.assertEqual([(p["item"], p["step"]) for p in data["pending"]], [("a", "implement"), ("b", "implement")])
        self.assertEqual([r["id"] for r in data["ready"]], ["d"])
        for bad in ("{", "[]", json.dumps({"bad-key": record}), json.dumps({RECEIPT: {**record, "step": 3}})):
            with self.subTest(bad=bad):
                self.write_receipts(bad)
                out = json.loads(self.run_orch("item", "ready", "sample", "--json", want=1))
                self.assertFalse(out["ok"])
                self.assertEqual(out["data"], {})
                self.assertTrue(out["decision"]["summary"])


if __name__ == "__main__":
    unittest.main()
