"""#492 slice 3: preferences.plans.overlap, declared-repo scoping and abandoned reservations."""

import json
import unittest

from tests._isolation import isolate_module, run_cli
from tests._plan_items_fixture import ORCH, PlanItemsFixture

setUpModule = isolate_module

TABLE = ("| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |\n"
         "| --- | --- | --- | --- | --- | --- | --- | --- |\n")


class PlanOverlap(PlanItemsFixture, unittest.TestCase):
    def write_plan(self, name, rows, repo=None, extra="", closed=False):
        head = f"# {name}\n\n## Current state\n" + (f"Repo: {repo}\n" if repo else "")
        head += ("<!-- orch:closed 2026-11-19T00:00:00+00:00 -->\n" if closed else "") + extra
        body = "".join(f"| {i} | Work {i} | {state} | {ref} | no |  |  | 2026-11-20T20:00:00+00:00 |\n" for i, state, ref in rows)
        path = self.plans / f"{name}.md"
        path.write_text(head + "\n" + TABLE + body, encoding="utf-8")
        return path

    def dispatch(self, plan, item, *args, want=0, step="build"):
        return self.run_orch("item", plan, item, "--dispatch", step, *args, want=want)

    def prefs(self, overlap=None, extra=""):
        body = f"    overlap: {overlap}\n" if overlap else ""
        self.assets.write_text(f"preferences:\n  plans:\n    warn_blocked_without_friction: true\n{body}{extra}")

    def receipts(self, plan):
        path = self.plans / f"{plan}.md.dispatch.json"
        return json.loads(path.read_text()) if path.exists() else {}

    def test_modes_off_advisory_hold_and_invalid_value(self):
        self.write_plan("alpha", [("a1", "in progress", "#42")], repo="acme/x")
        beta = self.write_plan("beta", [("b1", "pending", "acme/x#42")], repo="acme/x")
        receipts = beta.with_name("beta.md.dispatch.json")
        for mode in ("off", "advisory", "hold", "bogus"):
            with self.subTest(mode=mode):
                receipts.unlink(missing_ok=True)
                self.prefs(mode)
                if mode == "hold":
                    proc = self.cli("item", "beta", "b1", "--dispatch", "build", "--assets", str(self.assets),
                                    "--now", "2026-11-20T21:00:00Z")
                    self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                    self.assertIn("overlap (hold): acme/x#42 is active in plan alpha item a1", proc.stdout)
                    self.assertIn("preferences.plans.overlap", proc.stdout)
                    self.assertFalse(receipts.exists())
                elif mode == "bogus":
                    self.assertIn("set preferences.plans.overlap to off, advisory or hold",
                                  self.dispatch("beta", "b1", want=1))
                    self.assertFalse(receipts.exists())
                else:
                    out = self.dispatch("beta", "b1")
                    self.assertEqual("overlap (advisory): acme/x#42 is also active in plan alpha item a1" in out,
                                     mode == "advisory")
                    self.assertIn("request: launch-", out)
        self.prefs("bogus")
        self.assertIn("preferences.plans.overlap: bad value bogus (expected off|advisory|hold)",
                      self.cli("check", "--assets", str(self.assets)).stdout)

    def cli(self, *args):
        return run_cli(str(ORCH), *args, cwd=self.root, capture_output=True, text=True)

    def test_same_plan_rows_overlap_but_never_the_dispatched_item_itself(self):
        self.prefs("hold")
        self.write_plan("alpha", [("a1", "in progress", "#7 and acme/x#7"), ("a2", "pending", "[#7](https://github.com/acme/x/issues/7)"),
                                  ("a3", "pending", "acme/x#8")], repo="acme/x")
        self.assertIn("overlap (hold): acme/x#7 is active in plan alpha item a1", self.dispatch("alpha", "a2", want=1))
        self.assertIn("request: launch-", self.dispatch("alpha", "a3"))

    def test_bare_refs_are_scoped_to_the_declared_repo_only(self):
        self.prefs("hold", "  board:\n    default_repo: acme/x\n")
        self.write_plan("alpha", [("a1", "in progress", "#42")], repo="other/y")
        self.write_plan("beta", [("b1", "pending", "#42")], repo="acme/x")
        self.assertIn("request: launch-", self.dispatch("beta", "b1"))
        self.write_plan("gamma", [("g1", "in progress", "#42")])
        self.write_plan("delta", [("d1", "pending", "#42")])
        self.assertIn("request: launch-", self.dispatch("delta", "d1"))
        self.write_plan("epsilon", [("e1", "pending", "#42")], repo="other/y")
        self.assertIn("is active in plan alpha item a1", self.dispatch("epsilon", "e1", want=1))
        self.write_plan("zeta", [("z1", "pending", "#43")], repo="acme/x")
        self.write_plan("eta", [("h1", "in progress", "acme/x#43")])
        self.assertIn("is active in plan eta item h1", self.dispatch("zeta", "z1", want=1))

    def test_closed_paused_and_unclaimed_rows_do_not_hold(self):
        self.prefs("hold", "  board:\n    state_prefixes:\n      done: [shipped]\n")
        self.write_plan("closedplan", [("c1", "in progress", "acme/x#9")], repo="acme/x", closed=True)
        self.write_plan("paused", [("p1", "in progress", "#9")], repo="acme/x", extra='<!-- orch:paused {"item p1": "wait"} -->\n')
        self.write_plan("states", [("s1", "done", "#9"), ("s2", "dropped", "#9"), ("s3", "shipped", "#9"),
                                   ("s4", "pending", "#9"), ("s5", "blocked", "#9"), ("s6", "needs owner", "#9")], repo="acme/x")
        self.write_plan("mine", [("m1", "pending", "acme/x#9")], repo="acme/x")
        self.assertIn("request: launch-", self.dispatch("mine", "m1"))

    def test_pending_reservations_claim_refs_and_abandon_is_scoped(self):
        self.prefs("hold")
        alpha = self.write_plan("alpha", [("a1", "pending", "#5"), ("a2", "pending", "#6")], repo="acme/x")
        self.write_plan("beta", [("b1", "pending", "acme/x#5")], repo="acme/x")
        self.dispatch("alpha", "a2", step="keep")
        self.dispatch("alpha", "a2", "--thread", "worker-a2", step="keep")
        self.dispatch("alpha", "a1", step="first")
        refused = self.dispatch("beta", "b1", want=1)
        self.assertIn("overlap (hold): acme/x#5 is active in plan alpha item a1; retire its unrecorded dispatch with", refused)
        self.assertIn("--dispatch first --abandon-dispatch", refused)
        before = self.receipts("alpha")
        self.assertEqual(len(before), 2)
        self.assertEqual(self.dispatch("alpha", "a1", "--abandon-dispatch", step="first").count("dispatch retired (no child found)"), 1)
        after = self.receipts("alpha")
        settled = next(key for key, record in before.items() if "thread" in record)
        self.assertEqual(after[settled], before[settled])
        self.assertEqual(sorted(record.get("retired") for record in after.values() if "thread" not in record), ["no child found"])
        self.assertIn("request: launch-", self.dispatch("beta", "b1"))
        self.assertIn("no dispatch missing is prepared for a1", self.dispatch("alpha", "a1", "--abandon-dispatch", step="missing", want=1))
        self.assertIn("child is already recorded", self.dispatch("alpha", "a2", "--abandon-dispatch", step="keep", want=1))
        for extra in (("--state", "done"), ("--thread", "w"), ("--ref", "#9")):
            self.assertIn("--dispatch STEP --abandon-dispatch", self.dispatch("alpha", "a1", "--abandon-dispatch", *extra, want=1))
        self.assertIn("--dispatch STEP --abandon-dispatch", self.run_orch("item", "alpha", "a1", "--abandon-dispatch", want=1))
        self.assertEqual(self.receipts("alpha")[settled], before[settled])
        self.assertTrue(alpha.exists())

    def test_malformed_siblings_never_crash_advisory_and_fail_closed_under_hold(self):
        cases = {
            "paused": lambda alpha: alpha.write_text(alpha.read_text().replace("## Current state\n", "## Current state\n<!-- orch:paused {broken -->\n", 1)),
            "receipt": lambda alpha: alpha.with_name("alpha.md.dispatch.json").write_text("{broken"),
            "heading": lambda alpha: alpha.write_text(alpha.read_text() + "\n## Current state\n\n" + TABLE
                                                       + "| a9 | Work a9 | in progress | #42 | no |  |  | 2026-11-20T20:00:00+00:00 |\n"),
            "table": lambda alpha: alpha.write_text(alpha.read_text() + "\n" + TABLE
                                                     + "| a9 | Work a9 | in progress | #42 | no |  |  | 2026-11-20T20:00:00+00:00 |\n"),
        }
        for name, damage in cases.items():
            with self.subTest(case=name):
                alpha = self.write_plan("alpha", [("a1", "in progress", "#42")], repo="acme/x")
                alpha.with_name("alpha.md.dispatch.json").unlink(missing_ok=True)
                damage(alpha)
                beta = self.write_plan("beta", [("b1", "pending", "#42"), ("b2", "pending", "#99")], repo="acme/x")
                receipts = beta.with_name("beta.md.dispatch.json")
                receipts.unlink(missing_ok=True)
                self.prefs("hold")
                refused = self.dispatch("beta", "b1", want=1)
                self.assertIn("overlap (hold): plan alpha.md", refused)
                self.assertIn("preferences.plans.overlap", refused)
                self.assertFalse(receipts.exists())
                self.assertIn("overlap (hold): plan alpha.md", self.dispatch("beta", "b2", want=1))
                self.prefs("advisory")
                out = self.dispatch("beta", "b2")
                self.assertIn("note: overlap check is incomplete because plan alpha.md", out)
                self.assertIn("request: launch-", out)
                receipts.unlink()
                self.prefs("off")
                self.assertNotIn("note:", self.dispatch("beta", "b2"))
        alpha = self.write_plan("alpha", [("a1", "in progress", "#42")], repo="acme/x")
        alpha.with_name("alpha.md.dispatch.json").write_text("{broken")
        beta = self.write_plan("beta", [("b1", "pending", "#42")], repo="acme/x")
        beta.with_name("beta.md.dispatch.json").unlink(missing_ok=True)
        self.prefs("advisory")
        out = self.dispatch("beta", "b1")
        self.assertIn("note: overlap check is incomplete because plan alpha.md has unreadable dispatch receipts", out)
        self.assertIn("overlap (advisory): acme/x#42 is also active in plan alpha item a1", out)

    def test_null_overlap_is_rejected_by_check(self):
        self.assets.write_text("preferences:\n  plans:\n    overlap:\n")
        self.assertIn("preferences.plans.overlap: bad value None (expected off|advisory|hold)",
                      self.cli("check", "--assets", str(self.assets)).stdout)

    def test_item_help_stays_within_the_output_budget(self):
        self.assertLessEqual(len(self.cli("item", "--help").stdout.splitlines()), 25)


if __name__ == "__main__":
    unittest.main()
