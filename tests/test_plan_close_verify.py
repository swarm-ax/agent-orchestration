"""`plan close` advisories: what the close settled, from local files only."""

import json
import os
import unittest

from tests._isolation import isolate_module
from tests._plan_items_fixture import PlanItemsFixture, HEADER

setUpModule = isolate_module

TABLE = "| ID | Item | State | Needs owner | PR / issue |\n|---|---|---|---|---|\n"
KEY = "launch-" + "a" * 32


class PlanCloseVerify(PlanItemsFixture, unittest.TestCase):
    def rows(self, *rows):
        self.plan.write_text(HEADER + TABLE + "".join(f"| {r} |\n" for r in rows), encoding="utf-8")

    def cache(self, number, state):
        (self.root / ".forge-states.json").write_text(
            json.dumps({"acme/app": {str(number): {"state": state, "ts": "2026-11-20T20:00:00Z"}}}), encoding="utf-8")

    def close(self, *args, want=0):
        return self.run_orch("plan", "close", "sample", "--note", "Done", *args, want=want)

    def advisories(self, out):
        return [line for line in out.splitlines() if line.startswith("advisory:")]

    def test_clean_close_has_no_advisory(self):
        self.rows("a | A | done | no | acme/app#1")
        self.cache(1, "closed")
        out = self.close()
        self.assertEqual(self.advisories(out), [])
        self.assertTrue(out.endswith("action: none; plan closed\n"))

    def test_pending_rows_marked_done_name_ids_and_the_undo_command(self):
        self.rows("a | A | pending | no | -", "b | B | done | no | -", "c | C | blocked: x | no | -")
        (line,) = self.advisories(self.close())
        self.assertIn("marked 2 non-done item(s) done: a, c", line)
        self.assertIn("orch.py plan reopen sample, then orch.py item sample a --state pending", line)
        self.assertIn("--outcome dropped", line)

    def test_dropped_outcome_does_not_report_marked_done(self):
        self.rows("a | A | pending | no | -")
        self.assertEqual(self.advisories(self.close("--outcome", "dropped")), [])
        self.assertIn("| dropped |", self.plan.read_text())

    def test_pending_dispatch_receipts_are_reported_and_retired(self):
        self.rows("a | A | pending | no | -")
        receipts = self.plan.with_name("sample.md.dispatch.json")
        receipts.write_text(json.dumps({KEY: {"item": "a", "step": "build", "state": "pending"}}), encoding="utf-8")
        out = self.close("--outcome", "dropped")
        (line,) = self.advisories(out)
        self.assertIn("retired 1 pending dispatch receipt(s): a", line)
        self.assertIn("orch.py item sample a --dispatch build --abandon-dispatch", line)
        self.assertEqual(json.loads(receipts.read_text())[KEY]["retired"], "item closed")

    def test_done_row_with_cached_open_ref_is_reported_without_the_forge(self):
        self.rows("a | A | done | no | acme/app#7", "b | B | dropped | no | acme/app#7", "c | C | done | no | acme/app#8")
        self.cache(7, "open")
        fake_bin = self.root / "bin"
        fake_bin.mkdir()
        gh = fake_bin / "gh"
        gh.write_text(f"#!/bin/sh\ntouch {self.root}/gh-called\nexit 1\n")
        gh.chmod(0o755)
        env = {**os.environ, "PATH": f"{fake_bin}:{os.environ['PATH']}"}
        (line,) = self.advisories(self.run_orch("plan", "close", "sample", "--note", "Done", env=env))
        self.assertIn("kept 1 done item(s) with cached open refs: a;", line)
        self.assertIn("orch.py item sample a --state pending", line)
        self.assertFalse((self.root / "gh-called").exists())

    def test_dropped_row_with_cached_open_ref_is_not_reported(self):
        self.rows("a | A | dropped | no | acme/app#7")
        self.cache(7, "open")
        self.assertEqual(self.advisories(self.close()), [])

    def test_corrupt_receipts_fail_loudly_instead_of_reporting_clean(self):
        self.rows("a | A | done | no | -")
        self.plan.with_name("sample.md.dispatch.json").write_text("{not json", encoding="utf-8")
        out = self.run_orch("plan", "close", "sample", "--note", "Done", want=1)
        self.assertEqual(self.advisories(out), [])
        self.assertNotIn("plan closed", out)


if __name__ == "__main__":
    unittest.main()
