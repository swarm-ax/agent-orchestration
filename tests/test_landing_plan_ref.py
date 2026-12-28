"""Transfer a reviewed local plan to its forge change through land-check --plan-ref."""

import json
import shlex
import unittest

from tests._isolation import isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import _Args, orch
from tests.test_landing_adapter_github import GitHubDoubleMixin

setUpModule = isolate_module
PLAN = "plan-x"
STATUS = {"closed": False, "closingIssuesReferences": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}}}


class PlanRefLanding(GitHubDoubleMixin, LandingAdapterFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.ref = "github.com/team/example#7"
        self.git("remote", "set-url", "origin", "https://github.com/team/example.git")
        self.target.update(repo="github.com/team/example", target=self.ref)
        self.install_github_double(host="github.com")
        self.ledger.unlink()

    def on(self, ref, action, *args, **kwargs):
        change, self.ref = self.ref, ref
        try:
            return action(*args, **kwargs)
        finally:
            self.ref = change

    def reviewed_plan(self, ref=PLAN):
        self.on(ref, self.scope)
        self.on(ref, self.review, "review-" + ref.replace("'", ""), "pool-b", "engine-b")

    def transfer(self, *options, plan=PLAN, rc=0):
        flag = () if plan is None else ("--plan-ref", plan)
        return self.prepare("--adapter", "github", *flag, *options, rc=rc)

    def held(self, *options, plan=PLAN):
        self.receipt.unlink(missing_ok=True)
        out = self.transfer(*options, plan=plan, rc=3)
        self.assertRegex(out.splitlines()[-1], r"^action: ")
        self.assertNotIn("land now", out)
        self.assertFalse(self.receipt.exists())
        return out

    def append(self, **row):
        with self.ledger.open("a", encoding="utf-8") as ledger:
            ledger.write(json.dumps({"repo": "example", "ts": "2026-11-20T21:00:00+00:00", **row}) + "\n")

    def test_verified_local_plan_lands_as_its_change(self):
        self.reviewed_plan()
        before = self.ledger.read_text()
        self.assertIn(f"run review-{PLAN}", self.transfer())
        self.assertEqual(json.loads(self.receipt.read_text())["head"], self.head)
        rows = [json.loads(line) for line in self.ledger.read_text().removeprefix(before).splitlines()]
        self.assertFalse([row for row in rows if row["event"] in ("implementation", "review-round", "review-cap")])
        consume = ("--adapter", "github", "--receipt", str(self.receipt), "--operation", "merge")
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=STATUS)
        self.held(plan=None)
        self.transfer()
        self.gate(*consume, rc=3)
        self.assertIn("queued", self.gate(*consume, "--plan-ref", PLAN))

    def test_one_call_landing_uses_the_plan_ref(self):
        self.reviewed_plan()
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=STATUS)
        retry = self.gate("--adapter", "github", "--operation", "merge", rc=3).rsplit("; action: ", 1)[1]
        self.assertIn("--plan-ref " + PLAN, retry)
        out = self.cli(*shlex.split(retry)[1:])
        self.assertEqual(out.splitlines()[-1], "queued")

    def test_updated_plan_scope_transfers_its_last_head(self):
        self.reviewed_plan()
        self.on(PLAN, self.advance, "second step")
        self.on(PLAN, self.record, "second", self.head)
        self.set_forge(pr_base=self.base, head=self.head)
        self.assertIn("run second", self.transfer())

    def test_hold_names_the_runnable_plan_ref_retry(self):
        for plan in (PLAN, "step's-1"):
            with self.subTest(plan=plan):
                self.ledger.unlink(missing_ok=True)
                self.reviewed_plan(plan)
                action = self.held(plan=None).splitlines()[-1]
                self.assertIn("overlaps", action)
                self.assertIn("--plan-ref " + shlex.quote(plan), action)
                self.assertNotIn("--cap", action)
                retry = shlex.split(action.rsplit("; run ", 1)[1])
                self.assertEqual(retry[1], "land-check")
                self.cli(*retry[1:])

    def test_projection_binds_only_a_live_verified_exact_plan(self):
        self.reviewed_plan()
        scope_io = orch._sibling_module("orch_identity_scope_io")
        self.append(event="review-cap", ref=PLAN, decision="ask")
        exact = {"plan_ref": PLAN, "plan_binding_verified": True, "base": self.base, "head": self.head}
        for change, bound in (({}, True), ({"plan_binding_verified": None}, False), ({"plan_binding_verified": False}, False),
                              ({"plan_binding_verified": "true"}, False), ({"plan_ref": "plan-y"}, False),
                              ({"plan_ref": None}, False), ({"repo_name": "other"}, False), ({"head": self.base}, False)):
            with self.subTest(change=change):
                bundle = scope_io.project_ledger_scope(orch, **{
                    "raw_ref": self.ref, "target": self.ref, "repo_name": "example", "repo_dir": str(self.checkout),
                    "ledger_path": str(self.ledger), "fetch_remotes": ("github.com/team/example",), "operation": "land",
                    **exact, **change})
                self.assertIs(bool(bundle.snapshot.plan_refsw.binding_verified), bound)
                outcome = next(it.outcome.value for it in bundle.snapshot.items if it.entry.event == "review-cap")
                if change.keys() <= {"plan_ref", "plan_binding_verified"}:
                    self.assertEqual(outcome, "same" if bound else "unresolved_label_conflict")

    def test_retry_commands_keep_the_plan_ref_with_its_adapter(self):
        self.reviewed_plan()
        self.assertIn("--plan-ref " + PLAN, self.held("--head", self.base))
        args = _Args(ref=self.ref, risk="high", adapter="github", target=self.ref, plan_ref=PLAN)
        self.assertIn("--plan-ref " + PLAN, orch._land_check_command(args))
        self.assertNotIn("--plan-ref", orch._land_check_command(args, "--plan", omit=("adapter", "target")))

    def test_manual_landing_hold_does_not_offer_the_flag(self):
        self.reviewed_plan()
        self.assertNotIn("--plan-ref", self.land(rc=3))

    def test_plan_ref_needs_a_live_adapter_and_canonical_target(self):
        self.reviewed_plan()
        common = ("--repo", str(self.checkout), "--ref", self.ref, "--risk", "high", *self.range)
        for name, options in {
            "forge state": ("--forge-state", str(self.forge), "--target", self.ref, "--write-receipt", str(self.receipt)),
            "no adapter": ("--target", self.ref, "--write-receipt", str(self.receipt)),
            "no forge": (),
            "no target": ("--adapter", "github", "--write-receipt", str(self.receipt)),
            "short target": ("--adapter", "github", "--target", "#7", "--write-receipt", str(self.receipt)),
            "url target": ("--adapter", "github", "--target", "https://github.com/team/example/pull/7",
                           "--write-receipt", str(self.receipt)),
        }.items():
            for extra in ((), ("--plan",)):
                with self.subTest(name=name, extra=extra):
                    out = self.cli("land-check", *common, *options, "--plan-ref", PLAN, *extra, rc=1 if extra else 3)
                    self.assertIn("--plan-ref", out.splitlines()[-1])
                    self.assertFalse(self.receipt.exists())

    def test_malformed_and_forge_shaped_plan_refs_hold_before_the_forge_is_read(self):
        self.reviewed_plan()
        for plan in ("", " ", "\t", f" {PLAN}", f"{PLAN}\n", "#7", "7", "PR-7", "pr 7", "example#7", "team/example#7",
                     self.ref, "https://github.com/team/example/pull/7", "https://example.invalid/x"):
            with self.subTest(plan=plan):
                self.assertIn("--plan-ref", self.held(plan=plan).splitlines()[-1])
                self.assertFalse(self.github_calls.exists())

    def test_wrong_or_ambiguous_plan_ref_holds(self):
        self.reviewed_plan()
        for plan in ("plan-y", "plan-x2", "PLAN-X"):
            with self.subTest(plan=plan):
                self.held(plan=plan)
        self.reviewed_plan("other-plan")
        self.assertIn("--plan-ref", self.held().splitlines()[-1])

    def test_wrong_plan_ref_holds_when_the_change_has_its_own_review(self):
        self.scope()
        self.review("own", "pool-b", "engine-b")
        self.transfer(plan=None)
        self.assertIn("--plan-ref plan-x", self.held().splitlines()[-1])

    def test_plan_ref_discovery_command_is_read_only(self):
        self.scope()
        self.review("own", "pool-b", "engine-b")
        self.set_forge(pr_base=self.base, queue={"id": "Q"}, status=STATUS)
        self.transfer(plan=None)
        receipt = ("--receipt", str(self.receipt), "--operation", "merge")
        fresh = ("--write-receipt", str(self.receipt.with_name("fresh.json")))
        for options in (("--operation", "merge"), ("--operation", "merge", "--merge-method", "rebase"), fresh, receipt):
            with self.subTest(options=options):
                out = self.gate("--adapter", "github", *options, "--plan-ref", "wrong-plan", rc=3)
                command = shlex.split(out.split("find it with ", 1)[1].split("; action: ", 1)[0])
                for flag in ("--operation", "--write-receipt", "--receipt", "--adapter", "--plan-ref"):
                    self.assertNotIn(flag, command)
                self.github_calls.unlink(missing_ok=True)
                before = self.ledger.read_text(), self.receipt.read_text()
                self.assertIn("run own", self.cli(*command[1:]))
                self.assertFalse(self.github_calls.exists())
                self.assertEqual((self.ledger.read_text(), self.receipt.read_text()), before)
                self.assertFalse(self.receipt.with_name("fresh.json").exists())

    def test_commit_after_the_plan_review_holds(self):
        self.reviewed_plan()
        self.on(PLAN, self.advance, "unreviewed step")
        self.set_forge(pr_base=self.base, head=self.head)
        self.assertRegex(self.held(), r"run orch.py review-round --cap .*; then run orch.py land-check --plan-ref plan-x")

    def test_plan_in_another_project_holds(self):
        self.reviewed_plan()
        self.ledger.write_text(self.ledger.read_text().replace('"repo": "example"', '"repo": "other"')
                               .replace('"repo":"example"', '"repo":"other"')
                               .replace('"namespace":"example"', '"namespace":"other"')
                               .replace('"namespace": "example"', '"namespace": "other"'))
        self.assertNotIn("; then run", self.held())

    def test_plan_cap_decision_without_a_base_blocks(self):
        for decision in ("close-and-redesign", "ask"):
            with self.subTest(decision=decision):
                self.ledger.unlink(missing_ok=True)
                self.reviewed_plan()
                self.transfer()
                self.append(event="review-cap", ref=PLAN, decision=decision)
                self.held()

    def test_blocking_history_on_the_change_blocks(self):
        self.reviewed_plan()
        self.transfer()
        clean = self.ledger.read_text()
        review = next(row for row in map(json.loads, clean.splitlines()) if row["event"] == "review-round")
        review.pop("ref_identity", None)
        self.append(**{**review, "ref": self.ref, "run_id": "late", "result": "findings",
                       "finding_classes": {"security": 1}})
        self.held()
        self.ledger.write_text(clean)
        self.append(event="review-cap", ref=self.ref, decision="close-and-redesign")
        self.held()

    def test_plan_findings_on_an_earlier_base_still_block_after_a_rebase(self):
        self.on(PLAN, self.scope)
        self.on(PLAN, self.record, "first", self.head, "--finding-class", "security", result="findings")
        self.on(PLAN, self.rebase)
        self.set_forge(pr_base=self.base, head=self.head)
        self.on(PLAN, self.record, "second", self.head, "--finding-class", "security", result="findings")
        for out in (self.on(PLAN, self.land, rc=3), self.held()):
            self.assertIn("--resolves first", out)
            self.assertIn("--resolves second", out)

    def test_blocking_finding_on_the_plan_blocks(self):
        self.reviewed_plan()
        self.on(PLAN, self.record, "late", self.head, "--finding-class", "security", result="findings")
        self.held()


if __name__ == "__main__":
    unittest.main()
