"""Review admission and round charging for structurally pure conflict resolutions."""

import json
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests import test_cap_update
from tests.test_land_receipts import ReceiptFixture
from tools import behaviour
from tools.gate_diff_worker import fixture_union_rebase

setUpModule = isolate_module


class UnionConflict(ReceiptFixture, unittest.TestCase):
    cli_runner = staticmethod(run_orch_in_process)
    prepare_update = test_cap_update.CapUpdate.prepare_update
    bind_update = test_cap_update.CapUpdate.bind_update

    def seed(self, **options):
        self.versions = fixture_union_rebase(self.checkout, self.env, self.base, **options)
        self.base, self.head = self.versions["old_base"], self.versions["old_head"]
        self.range = ["--base", self.base, "--head", self.head]
        self.scope()

    def move(self):
        base, head = self.versions["new_base"], self.versions["new_head"]
        behaviour.fixture_target(self.checkout, self.env, base)
        self.git("checkout", "--quiet", "--detach", head)
        self.range = ["--base", base, "--head", head]
        return base, head

    def cap(self):
        self.record("one", self.versions["first"], "--finding-class", "security", result="findings")
        self.record("two", self.head)
        self.record("three", self.advance("additional feature"))
        # Replay the unrelated part of the feature on top of the resolved insertion.
        self.git("checkout", "--quiet", "--detach", self.versions["new_head"])
        self.git("cherry-pick", self.head)
        self.versions["new_head"] = self.git("rev-parse", "HEAD")
        self.versions["old_head"] = self.head
        self.git("checkout", "--quiet", "--detach", self.head)
        args = ["--repo-dir", str(self.checkout), "--ref", self.ref]
        self.cli("review-round", "--cap", *args, *self.range)
        self.cli("dispatch-check", "--final-review", *args, "--role", "reviewer",
                 "--expected", "pool-b:engine-b@high", "--worker-run", "final")
        self.record("final", self.head)

    def rows(self):
        return [row for row in map(json.loads, self.ledger.read_text().splitlines()) if row.get("event") == "review-round"]

    def test_pre_cap_union_does_not_charge_a_round(self):
        self.seed()
        self.record("one", self.versions["first"], "--finding-class", "security", result="findings")
        self.record("two", self.head, "--delta-from", self.versions["first"], "--resolves", "one")
        base, head = self.move()
        self.assertIn("hold landing", self.land(rc=3))
        self.scope_update(base, head, "pool-a:engine-a@high")
        old_range = f"{self.base}..{self.head}"
        self.assertIn("round: 2/3", self.record("union", head, "--rebase-from", old_range, base=base))
        prior, union = self.rows()[-2:]
        self.assertNotEqual(prior["patch_id"], union["patch_id"])
        self.assertEqual(union["preserved_from"], prior["patch_id"])
        self.assertEqual(union["charge_v1"], 0)
        self.base = base
        self.assertIn("round: 3/3", self.record("real-change", self.advance("changed"), "--delta-from", head))
        self.assertEqual(self.rows()[-1]["charge_v1"], 1)

    def test_modify_modify_resolution_charges_a_round(self):
        self.seed(modify=True)
        self.record("one", self.head)
        base, head = self.move()
        self.scope_update(base, head, "pool-a:engine-a@high")
        self.assertIn("round: 2/3", self.record("modified", head, base=base))
        self.assertEqual(self.rows()[-1]["charge_v1"], 1)

    def test_modify_modify_resolution_requires_redesign_after_cap(self):
        self.seed(modify=True)
        self.cap()
        self.move()
        self.assertIn("--close-and-redesign", self.land(rc=3))

    def scope_update(self, base, head, author):
        self.cli("scope", "--repo", str(self.checkout), "--ref", self.ref, "--base", base, "--head", head,
                 "--author", author, "--author-role", "implementer")

    def assert_update_required(self, base, head):
        final = self.rows()[-1]
        bridge = orch._sibling_module("orch_gate_version_io")
        obs = bridge.VersionObservation(orch, self.checkout, self.ref)
        self.assertIs(obs.preserves((self.base, self.head), (base, head)), False)
        self.assertIn("dispatch the selected reviewer", self.land(rc=3))
        hold = orch._sibling_module("orch_cap_update").patch_hold_detail
        self.assertIsNone(hold(orch, None, str(self.checkout), "example", self.ref, final, base, head))

    def test_post_cap_requires_fresh_full_review(self):
        self.seed(reverse=True)
        self.cap()
        base, head = self.move()
        self.assert_update_required(base, head)
        review, land = self.bind_update()
        self.assertIn("review complete", self.cli(*review))
        self.assertIn("land now", self.cli(*land))

    def test_post_cap_excludes_the_rebase_author(self):
        self.seed()
        self.cap()
        base, head = self.move()
        self.assert_update_required(base, head)
        self.scope_update(base, head, "pool-b:engine-b@high")
        self.assertIn("independent reviewer", self.cli(
            "select", "--final-review", "--role", "reviewer", "--repo-dir", str(self.checkout),
            "--ref", self.ref, *self.range, "--risk", "high", "--complexity", "hard", "--implementer", "engine-a",
            "--available", "pool-b:engine-b", "--run-id", "blocked-author", rc=3))

    def test_sensitive_order_goes_to_reviewer_and_blocking_findings_require_redesign(self):
        self.seed(reverse=True, sensitive=True)
        self.cap()
        base, head = self.move()
        self.assert_update_required(base, head)
        review, land = self.bind_update()
        report = self.root / review[review.index("--from-report") + 1]
        report.write_text("VERDICT: findings\nFINDINGS: regression-vs-base=1\n")
        self.assertIn("--close-and-redesign", self.cli(*review, rc=1))
        self.cli(*land, rc=3)

