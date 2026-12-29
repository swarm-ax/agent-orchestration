"""Regression tests for post-cap rebase security gates C1 and C2 (#2969)."""

import json
from pathlib import Path
import shlex
import unittest

from tests._isolation import isolate_module
from tests._orch_test_support import run_orch_in_process
from tests import test_cap_update
from tests.test_land_receipts import ReceiptFixture
from tools import behaviour
from tools.behaviour_git import fixture_union_rebase

setUpModule = isolate_module


class PostCapRebaseC1C2(ReceiptFixture, unittest.TestCase):
    cli_runner = staticmethod(run_orch_in_process)
    prepare_update = test_cap_update.CapUpdate.prepare_update
    bind_update = test_cap_update.CapUpdate.bind_update

    def setUp(self):
        super().setUp()
        self.assets_path = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        self.assets_path.write_text(
            "version: 1\n"
            "preferences:\n"
            "  review:\n"
            "    max_rounds: 1\n"
            "    cross_family_high_risk: true\n"
            "    post_cap_fix_review: never\n"
            "    chain_automatic_merges: false\n"
            "providers:\n"
            "  - id: pool-a\n    harness: codex\n    status: ok\n"
            "  - id: pool-b\n    harness: claude\n    status: ok\n"
            "  - id: pool-c\n    harness: gemini\n    status: ok\n"
        )
        self.assets_path.with_name("catalog.local.yaml").write_text(
            "models:\n"
            "  - id: engine-c\n"
            "    name: Engine C\n"
            "    family: family-c\n"
            "    rating: rated\n"
            "    source: example\n"
            "    cost: normal\n"
            "    scores: {high: 65}\n"
            "    strengths: [code-review]\n"
            "  - id: engine-b-alt\n"
            "    name: Engine B Alt\n"
            "    family: family-b\n"
            "    rating: rated\n"
            "    source: example\n"
            "    cost: normal\n"
            "    scores: {high: 64}\n"
            "    strengths: [code-review]\n"
        )
        self.offers = "pool-a:engine-a,pool-b:engine-b,pool-c:engine-c"

    def _cap_land(self, *, reviewer="pool-c:engine-c@high"):
        self.scope()
        self.record("initial", self.head, result="findings", reviewer="pool-c:engine-c@high")
        args = ["--repo-dir", str(self.checkout), "--ref", self.ref]
        self.cli("review-round", "--cap", *args, *self.range)
        self.cli(
            "dispatch-check", "--final-review", *args, "--role", "reviewer",
            "--expected", reviewer, "--worker-run", "final",
        )
        self.record("final", self.head, reviewer=reviewer)
        self.assertIn("action: land now", self.land("--available", self.offers))

    def _clean_rebase(self, old_base, old_head, name):
        self.git("checkout", "--quiet", "--detach", old_base)
        (self.checkout / f"{name}.txt").write_text(f"{name}\n")
        self.git("add", f"{name}.txt")
        self.git("commit", "-qm", f"Upstream {name}")
        new_base = self.git("rev-parse", "HEAD")
        behaviour.fixture_target(self.checkout, self.env, new_base)
        self.git("rebase", "--quiet", "--onto", new_base, old_base, old_head)
        new_head = self.git("rev-parse", "HEAD")
        self.range = ["--base", new_base, "--head", new_head]
        return new_base, new_head

    def _prepare_three_family(self, run, *, expected_model=None, offers=None):
        action = self.land("--available", offers or self.offers, rc=3).splitlines()[-1]
        commands = [
            shlex.split(part.removeprefix("run orch.py "))
            for part in action.split("; ")
            if part.startswith("run orch.py ")
        ]
        self.assertEqual([cmd[0] for cmd in commands], ["select", "dispatch-check", "review-round", "land-check"], action)
        select, dispatch, review, land = commands
        sel_out = self.cli(*select)
        self.assertIn("dispatch reviewer", sel_out)
        picked = sel_out.split("dispatch reviewer ", 1)[1].split(" ", 1)[0]
        provider, model = picked.split("/", 1)
        if expected_model is not None:
            self.assertEqual(model, expected_model, sel_out)
        observation = dict(run=run, provider=provider, model=model, effort="high", service_tier="default")
        (self.root / dispatch[dispatch.index("--observed") + 1]).write_text(json.dumps(observation))
        self.cli(*dispatch)
        return select, dispatch, review, land

    def _round_rows(self):
        return [
            json.loads(line)
            for line in self.ledger.read_text().splitlines()
            if line and json.loads(line).get("event") == "review-round"
        ]

    def test_c1_blocking_finding_persists_and_blocks_all_three_bypasses(self):
        b1, h1 = self.base, self.head
        self._cap_land()
        b2, h2 = self._clean_rebase(b1, h1, "up-b2")
        _, _, review, land_b2 = self._prepare_three_family("rev-b2")
        report = self.root / review[review.index("--from-report") + 1]
        report.write_text("VERDICT: findings\nFINDINGS: security=1\n")

        out = self.cli(*review, rc=1)
        self.assertIn("--close-and-redesign", out)
        persisted = [r for r in self._round_rows() if r.get("run_id") == "rev-b2"]
        self.assertEqual(len(persisted), 1, "bound post-cap rebase rejection must be persisted")
        self.assertIs(persisted[0].get("full_rebase"), True)
        self.assertEqual(persisted[0].get("cap_decision"), "close-and-redesign")

        behaviour.fixture_target(self.checkout, self.env, b1)
        self.git("checkout", "--quiet", "--detach", h1)
        self.range = ["--base", b1, "--head", h1]
        out_a = self.land("--available", self.offers, rc=3)
        self.assertIn("--close-and-redesign", out_a)
        self.assertNotIn("land now", out_a)

        b3, h3 = self._clean_rebase(b2, h2, "up-b3")
        out_b_land = self.land("--available", self.offers, rc=3)
        self.assertIn("--close-and-redesign", out_b_land)
        self.assertNotIn("dispatch the selected reviewer", out_b_land)
        out_b_sel = self.cli(
            "select", "--final-review", "--role", "reviewer", "--repo-dir", str(self.checkout),
            "--ref", self.ref, "--base", b3, "--head", h3, "--implementer", "engine-a",
            "--complexity", "hard", "--risk", "high", "--available", self.offers,
            "--run-id", "bypass-b-sel", rc=3,
        )
        self.assertIn("--cap", out_b_sel)
        self.assertNotIn("dispatch reviewer", out_b_sel)

        behaviour.fixture_target(self.checkout, self.env, b2)
        self.git("checkout", "--quiet", "--detach", h2)
        self.git("commit", "--amend", "--no-edit", "--date", "2026-12-29T12:34:56Z")
        h2_prime = self.git("rev-parse", "HEAD")
        self.assertNotEqual(h2_prime, h2)
        self.range = ["--base", b2, "--head", h2_prime]
        out_c_land = self.land("--available", self.offers, rc=3)
        self.assertIn("--close-and-redesign", out_c_land)
        self.assertNotIn("dispatch the selected reviewer", out_c_land)
        out_c_sel = self.cli(
            "select", "--final-review", "--role", "reviewer", "--repo-dir", str(self.checkout),
            "--ref", self.ref, "--base", b2, "--head", h2_prime, "--implementer", "engine-a",
            "--complexity", "hard", "--risk", "high", "--available", self.offers,
            "--run-id", "bypass-c-sel", rc=3,
        )
        self.assertIn("--cap", out_c_sel)
        self.assertNotIn("dispatch reviewer", out_c_sel)

        self.assertIn("--close-and-redesign", self.cli(*land_b2, rc=3))

    def test_verified_ref_uses_post_cap_rebase_review_without_false_advisory(self):
        self.ref = "github.com/o/r#1"
        self.git("remote", "set-url", "origin", "https://github.com/o/r.git")
        self._cap_land()
        self._clean_rebase(self.base, self.head, "up-verified")
        _, _, review, land = self._prepare_three_family("rev-verified")
        (self.root / review[review.index("--from-report") + 1]).write_text("VERDICT: clean\n")
        self.assertIn("review complete", self.cli(*review))
        out = self.cli(*land)
        self.assertIn("action: land now", out)
        self.assertNotIn("(cap-update) current=distinct shadow=same", out)

    def test_c1_regression_and_unexecuted_persist_close_and_redesign(self):
        cases = [
            ("regression", "VERDICT: regression\n"),
            ("unexecuted", "VERDICT: clean\nUNEXECUTED: integration-tests\n"),
        ]
        for idx, (label, report_text) in enumerate(cases, start=1):
            with self.subTest(case=label):
                self.setUp()
                self.ref = f"EX-C1-{idx}"
                b1, h1 = self.base, self.head
                self._cap_land()
                self._clean_rebase(b1, h1, f"up-{label}")
                _, _, review, _ = self._prepare_three_family(f"rev-{label}")
                report = self.root / review[review.index("--from-report") + 1]
                report.write_text(report_text)

                out = self.cli(*review, rc=1)
                self.assertIn("--close-and-redesign", out)
                persisted = [r for r in self._round_rows() if r.get("run_id") == f"rev-{label}"]
                self.assertEqual(len(persisted), 1)
                self.assertIs(persisted[0].get("full_rebase"), True)
                self.assertEqual(persisted[0].get("cap_decision"), "close-and-redesign")

                behaviour.fixture_target(self.checkout, self.env, b1)
                self.git("checkout", "--quiet", "--detach", h1)
                self.range = ["--base", b1, "--head", h1]
                self.assertIn("--close-and-redesign", self.land("--available", self.offers, rc=3))

    def test_c1_unbound_rejection_does_not_persist_close_and_redesign(self):
        b1, h1 = self.base, self.head
        self._cap_land()
        b2, h2 = self._clean_rebase(b1, h1, "up-unbound")
        before = self.ledger.read_text()

        self.cli(
            "review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
            "--base", b2, "--head", h2, "--run-id", "unbound-dos",
            "--reviewer", "pool-c:engine-c@high", "--implementer", "engine-a",
            "--result", "regression", "--evidence", "tests:failed", rc=1,
        )
        self.assertEqual(self.ledger.read_text(), before)

        behaviour.fixture_target(self.checkout, self.env, b1)
        self.git("checkout", "--quiet", "--detach", h1)
        self.range = ["--base", b1, "--head", h1]
        self.assertIn("action: land now", self.land("--available", self.offers))

    def test_c2_intermediate_full_rebase_author_excluded_at_h3_high_risk(self):
        versions = fixture_union_rebase(self.checkout, self.env, self.base)
        self.base, self.head = versions["old_base"], versions["old_head"]
        self.range = ["--base", self.base, "--head", self.head]
        self._cap_land(reviewer="pool-c:engine-c@high")

        b2, h2 = versions["new_base"], versions["new_head"]
        behaviour.fixture_target(self.checkout, self.env, b2)
        self.git("checkout", "--quiet", "--detach", h2)
        self.range = ["--base", b2, "--head", h2]
        self.cli(
            "scope", "--repo", str(self.checkout), "--ref", self.ref,
            "--base", b2, "--head", h2,
            "--author", "pool-b:engine-b@high", "--author-role", "implementer",
        )

        _, _, review_b2, land_b2 = self._prepare_three_family("rev-h2", expected_model="engine-c")
        (self.root / review_b2[review_b2.index("--from-report") + 1]).write_text("VERDICT: clean\n")
        self.assertIn("review complete", self.cli(*review_b2))
        self.assertIn("action: land now", self.cli(*land_b2))

        b3, h3 = self._clean_rebase(b2, h2, "up-b3")
        self.cli(
            "scope", "--repo", str(self.checkout), "--ref", self.ref,
            "--base", b3, "--head", h3,
            "--author", "pool-a:engine-a@high", "--author-role", "implementer",
        )

        for only_b in ("pool-b:engine-b", "pool-b:engine-b-alt"):
            with self.subTest(offers=only_b):
                sel_b = self.cli(
                    "select", "--final-review", "--role", "reviewer", "--repo-dir", str(self.checkout),
                    "--ref", self.ref, "--base", b3, "--head", h3, "--implementer", "engine-a",
                    "--complexity", "hard", "--risk", "high", "--available", only_b,
                    "--run-id", f"sel-only-{only_b.split(':')[1]}", rc=3,
                )
                self.assertIn("independent reviewer", sel_b)

        _, _, review_b3, land_b3 = self._prepare_three_family("rev-h3", expected_model="engine-c")
        (self.root / review_b3[review_b3.index("--from-report") + 1]).write_text("VERDICT: clean\n")
        self.assertIn("review complete", self.cli(*review_b3))
        self.assertIn("action: land now", self.cli(*land_b3))

    def test_c2_intermediate_self_review_at_h2_excluded_at_h3(self):
        b1, h1 = self.base, self.head
        self._cap_land(reviewer="pool-c:engine-c@high")
        b2, h2 = self._clean_rebase(b1, h1, "up-b2-self")
        with self.ledger.open("a") as stream:
            print(json.dumps({
                "event": "self-review",
                "repo": "example",
                "ref": self.ref,
                "role": "implementer",
                "run_id": "self-h2",
                "head": h2,
                "model": "engine-b",
            }), file=stream)
        _, _, review_b2, land_b2 = self._prepare_three_family("rev-h2-self", expected_model="engine-c")
        (self.root / review_b2[review_b2.index("--from-report") + 1]).write_text("VERDICT: clean\n")
        self.assertIn("review complete", self.cli(*review_b2))
        self.assertIn("action: land now", self.cli(*land_b2))

        b3, h3 = self._clean_rebase(b2, h2, "up-b3-self")
        sel_b = self.cli(
            "select", "--final-review", "--role", "reviewer", "--repo-dir", str(self.checkout),
            "--ref", self.ref, "--base", b3, "--head", h3, "--implementer", "engine-a",
            "--complexity", "hard", "--risk", "high", "--available", "pool-b:engine-b",
            "--run-id", "sel-b-after-self", rc=3,
        )
        self.assertIn("independent reviewer", sel_b)


    def _cap_land_once(self, *, selection="final-sel", reviewer_run="final-once", expected_model="engine-b"):
        self.assets_path.write_text(
            self.assets_path.read_text().replace("post_cap_fix_review: never", "post_cap_fix_review: once")
        )
        self.scope()
        self.record("initial", self.head, result="findings", reviewer="pool-c:engine-c@high")
        args = ["--repo-dir", str(self.checkout), "--ref", self.ref]
        self.cli("review-round", "--cap", *args, *self.range)
        sel_out = self.cli(
            "select", "--role", "reviewer", "--final-review", *args, *self.range,
            "--run-id", selection, "--implementer", "engine-a", "--complexity", "hard",
            "--risk", "high", "--available", self.offers,
        )
        picked = sel_out.split("dispatch reviewer ", 1)[1].split(" ", 1)[0]
        provider, model = picked.split("/", 1)
        self.assertEqual(model, expected_model, sel_out)
        obs = self.root / f"{selection}.json"
        obs.write_text(json.dumps(dict(run=reviewer_run, provider=provider, model=model, effort="high", service_tier="default")))
        self.cli("dispatch-check", "--final-review", *args, *self.range, "--selection", selection, "--observed", str(obs))
        report = self.root / f"{selection}.md"
        report.write_text("VERDICT: clean\n")
        self.cli(
            "review-round", *args, *self.range, "--selection", selection,
            "--implementer", "engine-a", "--from-report", str(report), "--evidence", selection,
        )
        self.assertIn("action: land now", self.land("--available", self.offers))

    def test_f1_once_final_reviewer_resolving_later_conflict_still_lands_and_is_excluded_at_h3(self):
        versions = fixture_union_rebase(self.checkout, self.env, self.base)
        self.base, self.head = versions["old_base"], versions["old_head"]
        self.range = ["--base", self.base, "--head", self.head]
        self._cap_land_once(expected_model="engine-b")

        b2, h2 = versions["new_base"], versions["new_head"]
        behaviour.fixture_target(self.checkout, self.env, b2)
        self.git("checkout", "--quiet", "--detach", h2)
        self.range = ["--base", b2, "--head", h2]
        self.cli(
            "scope", "--repo", str(self.checkout), "--ref", self.ref,
            "--base", b2, "--head", h2,
            "--author", "pool-b:engine-b@high", "--author-role", "implementer",
        )
        _, _, review_b2, land_b2 = self._prepare_three_family("rev-h2-once", expected_model="engine-c")
        (self.root / review_b2[review_b2.index("--from-report") + 1]).write_text("VERDICT: clean\n")
        self.assertIn("review complete", self.cli(*review_b2))
        self.assertIn("action: land now", self.cli(*land_b2))

        b3, h3 = self._clean_rebase(b2, h2, "up-b3-once")
        self.cli(
            "scope", "--repo", str(self.checkout), "--ref", self.ref,
            "--base", b3, "--head", h3,
            "--author", "pool-a:engine-a@high", "--author-role", "implementer",
        )
        sel_b = self.cli(
            "select", "--final-review", "--role", "reviewer", "--repo-dir", str(self.checkout),
            "--ref", self.ref, "--base", b3, "--head", h3, "--implementer", "engine-a",
            "--complexity", "hard", "--risk", "high", "--available", "pool-b:engine-b",
            "--run-id", "sel-b-h3-once", rc=3,
        )
        self.assertIn("independent reviewer", sel_b)

    def test_f4_c1_blocking_finding_under_once_blocks_all_three_bypasses(self):
        b1, h1 = self.base, self.head
        self._cap_land_once(expected_model="engine-b")
        b2, h2 = self._clean_rebase(b1, h1, "up-b2-f4")
        _, _, review, land_b2 = self._prepare_three_family("rev-b2-f4")
        report = self.root / review[review.index("--from-report") + 1]
        report.write_text("VERDICT: findings\nFINDINGS: security=1\n")
        self.assertIn("--close-and-redesign", self.cli(*review, rc=1))
        self.assertIn("--close-and-redesign", self.cli(*land_b2, rc=3))

        behaviour.fixture_target(self.checkout, self.env, b1)
        self.git("checkout", "--quiet", "--detach", h1)
        self.range = ["--base", b1, "--head", h1]
        self.assertIn("--close-and-redesign", self.land("--available", self.offers, rc=3))

        b3, h3 = self._clean_rebase(b2, h2, "up-b3-f4")
        self.assertIn("--close-and-redesign", self.land("--available", self.offers, rc=3))
        out_b_sel = self.cli(
            "select", "--final-review", "--role", "reviewer", "--repo-dir", str(self.checkout),
            "--ref", self.ref, "--base", b3, "--head", h3, "--implementer", "engine-a",
            "--complexity", "hard", "--risk", "high", "--available", self.offers,
            "--run-id", "bypass-b-f4", rc=3,
        )
        self.assertNotIn("dispatch reviewer", out_b_sel)

        behaviour.fixture_target(self.checkout, self.env, b2)
        self.git("checkout", "--quiet", "--detach", h2)
        self.git("commit", "--amend", "--no-edit", "--date", "2026-12-29T12:34:56Z")
        h2_prime = self.git("rev-parse", "HEAD")
        self.range = ["--base", b2, "--head", h2_prime]
        self.assertIn("--close-and-redesign", self.land("--available", self.offers, rc=3))


if __name__ == "__main__":
    unittest.main()
