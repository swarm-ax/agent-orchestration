"""End-to-end CLI integration tests for CRA #1329 Slice 3c-2 hot-path wiring."""

import json
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module

ADJUDICATE = orch._sibling_module("orch_review_adjudicate")
BRIDGE = orch._sibling_module("orch_brief_bridge")
CAP = orch._sibling_module("orch_review_cap")


class Slice3c2EndToEndCliTests(ReceiptFixture, unittest.TestCase):
    cli_runner = staticmethod(run_orch_in_process)

    def _rows(self, event=None):
        rows = [json.loads(line) for line in self.ledger.read_text(encoding="utf-8").splitlines() if line.strip()]
        return [r for r in rows if event is None or r.get("event") == event]

    def _commit_file(self, relpath, content, message):
        target = self.checkout / relpath
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        self.git("add", relpath)
        self.git("commit", "-qm", message)
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        return self.head

    def test_select_paths_join_into_recent_path_antibodies(self):
        self.scope()
        self.cli(
            "select", "--role", "implementer", "--repo", "example", "--repo-dir", str(self.checkout),
            "--ref", self.ref, "--run-id", "sel-ab-1", "--risk", "low", "--complexity", "standard",
            "--available", "pool-a:engine-a", "--paths", "src/critical.py", "src/helper.py",
        )
        sel_rows = [r for r in self._rows("select-receipt") if r.get("run_id") == "sel-ab-1"]
        self.assertNotIn("paths", sel_rows[-1])
        with self.ledger.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({
                "event": "select", "repo": "example", "ref": self.ref, "run_id": "launch-ab-1",
                "role": "reviewer", "paths": ["src/critical.py", "src/helper.py"],
            }) + "\n")

        self.record(
            "rev-ab-1", self.head, "--finding-class", "security=1",
            result="findings",
        )
        last_round = self._rows("review-round")[-1]
        self.assertNotIn("paths", last_round)

        antibodies = BRIDGE.recent_path_antibodies(orch, self.ledger, "example")
        self.assertEqual(len(antibodies), 2)
        self.assertEqual({a["path"] for a in antibodies}, {"src/critical.py", "src/helper.py"})
        self.assertTrue(all("security" in a["invariant"] for a in antibodies))

    def test_successor_round_sets_lineage_depth_and_scope_ratchet(self):
        self.review_limit(4)
        self.scope()
        h1 = self.head
        self.record("r1", h1, "--finding-class", "security=1", result="findings")
        self.assertNotIn("lineage_depth", self._rows("review-round")[-1])

        h2 = self.advance("fix security and minor style")
        self.record(
            "r2", h2, "--delta-from", h1,
            "--finding-class", "other=2", "--finding-class", "security=1",
            result="findings",
        )
        r2 = self._rows("review-round")[-1]
        self.assertGreaterEqual(r2.get("lineage_depth", 0), 1)

        projected_default = ADJUDICATE.projected(r2, {})
        self.assertEqual(projected_default, {"follow-up": 2, "security": 1})

        projected_blocked = ADJUDICATE.projected(r2, {"block_other_in_delta": True})
        self.assertEqual(projected_blocked, {"other": 2, "security": 1})

    def test_hygiene_delta_costs_zero_rounds_while_high_risk_and_mixed_charge_one(self):
        self.configure_target(
            '- Repo-name: example\n'
            '- High risk: index.txt\n'
            '- Review-options: {"cross_family_high_risk": true, "hygiene_paths": ["changes/", "index.txt"]}\n'
            '- Surface: {"delegate_high_risk": true}\n'
        )
        self.review_limit(2)
        self.scope()

        h1 = self.head
        self.record("r1", h1, result="findings")
        r1 = self._rows("review-round")[-1]
        self.assertEqual(r1.get("charge_v1"), 1)
        self.assertNotIn("hygiene_delta", r1)

        # Hygiene-only delta commit: costs 0 rounds.
        h2 = self._commit_file("changes/note.md", "bump: patch\n- note\n", "add hygiene note")
        self.record("r2-hygiene", h2, "--delta-from", h1, result="clean")
        r2 = self._rows("review-round")[-1]
        self.assertTrue(r2.get("hygiene_delta"))
        self.assertEqual(r2.get("charge_v1"), 0)

        rounds_after_hygiene = self._rows("review-round")
        self.assertEqual(CAP.ordinary_rounds(rounds_after_hygiene, {"max_rounds": 2}), 1)

        # High-risk path even though listed in hygiene_paths: still charges 1.
        h3 = self.advance("touch high risk index")
        self.record("r3-highrisk", h3, "--delta-from", h2, result="findings")
        r3 = self._rows("review-round")[-1]
        self.assertNotIn("hygiene_delta", r3)
        self.assertEqual(r3.get("charge_v1"), 1)

        rounds_after_hr = self._rows("review-round")
        self.assertEqual(CAP.ordinary_rounds(rounds_after_hr, {"max_rounds": 2}), 2)

    def test_verified_clean_delta_at_cap_clears_land_check(self):
        self.review_limit(2)
        self.scope()
        h1 = self.head
        self.record("r1", h1, result="findings")
        h2 = self.advance("fix findings")
        self.record("r2", h2, "--delta-from", h1, "--resolves", "r1", result="clean")

        out = self.land()
        self.assertIn("land now", out)
        self.assertNotIn("cap-reached-final-review-needed", out)

    def test_unverified_clean_delta_at_cap_still_holds(self):
        self.review_limit(2)
        self.scope()
        h1 = self.head
        self.record("r1", h1, result="findings")
        self._commit_file("unreviewed.txt", "x\n", "intermediate commit")
        h_mid = self.head
        h3 = self.advance("final fix")
        self.record("r2-unverified", h3, "--delta-from", h1, "--resolves", "r1", result="clean")
        # Rewrite delta_from to an unreviewed intermediate commit so landing_recovery sees an unverified delta.
        rows = self._rows()
        for row in reversed(rows):
            if row.get("event") == "review-round" and row.get("run_id") == "r2-unverified":
                row["delta_from"] = h_mid
                break
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")

        out = self.land(rc=3)
        self.assertIn("hold landing", out)
        self.assertNotIn("land now", out)


if __name__ == "__main__":
    unittest.main()
