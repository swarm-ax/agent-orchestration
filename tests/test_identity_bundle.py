"""A candidate ledger row cannot choose the command's project after a refresh."""

import json
from argparse import Namespace
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module
router = orch._sibling_module("orch_identity_shadow_router")


class LockedRefresh(ReceiptFixture):
    cli_runner = staticmethod(run_orch_in_process)
    ref = "#42"

    def setUp(self):
        super().setUp()
        self.configure_target("- Repo-name: myrepo\n")
        self.ledger.write_text(json.dumps(dict(event="review-round", repo="other-repo",
                                               ref="#7", head="a" * 40, run_id="foreign")) + "\n")
        self.record("first", self.head, "--finding-class", "security", result="findings")

    def edit(self, text):
        (self.checkout / "index.txt").write_text(text + "\n")
        self.git("commit", "-qam", text)
        return self.git("rev-parse", "HEAD")

    @contextmanager
    def changing_refs(self):
        landing = orch._sibling_module("orch_landing_base")
        lock = landing.bounded_file_lock
        rounds = orch._sibling_module("orch_review_rounds")
        read = rounds._review_rows
        self.history = []

        def capture(*args, **kwargs):
            rows = read(*args, **kwargs)
            if kwargs.get("candidate"):
                self.history.extend(rows)
            return rows

        packed = self.checkout / ".git/packed-refs"

        @contextmanager
        def changed(*args, **kwargs):
            with lock(*args, **kwargs):
                if not packed.exists():  # one ref change seen after a wait, not one per attempt
                    packed.write_text("# pack-refs with: peeled\n")
                with patch.object(rounds, "_review_rows", capture):
                    yield

        with patch.object(landing, "bounded_file_lock", changed):
            yield
        self.assertTrue(packed.exists())

    def test_ordinary_round(self):
        head = self.edit("second")
        with self.changing_refs():
            out = self.record("second", head)
        self.assertIn("round: 2/3", out)
        self.assertEqual(self.history[0]["finding_classes"]["security"], 1)

    def test_cap_round(self):
        self.record("second", self.edit("second"), "--finding-class", "security", result="findings")
        head = self.edit("third")
        with self.changing_refs():
            out = self.record("third", head)
        self.assertIn("round: 3/3", out)
        self.assertEqual([row["finding_classes"]["security"] for row in self.history], [1, 1])

    def capped_range(self):
        for name in ("second", "third"):
            head = self.edit(name)
            self.record(name, head, "--finding-class", "security", result="findings")
        return ("--repo-dir", str(self.checkout), "--ref", self.ref, "--base", self.base, "--head", head)

    def test_cap_decision_retains_checkout_project(self):
        args = self.capped_range()
        with self.changing_refs():
            self.cli("review-round", "--cap", *args)
        caps = [row for row in map(json.loads, self.ledger.read_text().splitlines()) if row["event"] == "review-cap"]
        self.assertEqual([row["decision"] for row in caps], ["final-review"])

    def test_cached_success_rechecks_close_decision(self):
        args = orch._sibling_module("orch_cli").build_parser(orch).parse_args([
            "review-round", *self.capped_range(), "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"],
            "--ledger", str(self.ledger), "--catalog", str(self.catalog)])
        with self.ledger.open("a") as stream:
            print(json.dumps(dict(event="review-cap", repo="myrepo", ref=self.ref, cap_v1=True,
                                  decision="close-and-redesign", base=args.base, head=args.head)), file=stream)
        with orch._ledger.command_settings(orch, args), self.changing_refs():
            result = orch._sibling_module("orch_review_cap").revalidate_key(orch, args, self.fail, {"status": 0})
        self.assertEqual(result["status"], 3, result)
        self.assertIn("honor the close decision", result["stdout"])

    def test_delta(self):
        head = self.edit("second")
        with self.changing_refs():
            out = self.record("second", head, "--delta-from", self.head)
        self.assertIn("round: 2/3", out)

    def test_landing(self):
        with self.changing_refs():
            out = self.land(risk="low", rc=3)
        self.assertIn("review findings: first", out)
        self.assertNotIn("land now", out)


class CandidateReaders(ReceiptFixture):
    ref = "item-42"

    def setUp(self):
        super().setUp()
        self.args = Namespace(cmd="dispatch-check", ref=self.ref, repo_name="myrepo",
                              ledger=str(self.ledger), assets=self.env["AGENT_ORCHESTRATION_ASSETS"],
                              catalog=str(self.catalog), selection="pick", now=None,
                              base=None, head=None, run_id=None, reviewer=None, from_report=None)
        self.foreign = dict(event="select", repo="other-repo", ref="item-7", head="a" * 40,
                            run_id="pick", role="reviewer", worker_run="turn", rung="pool-b:engine-b@high")
        self.ledger.write_text(json.dumps(self.foreign) + "\n")
        self.receipts = orch._sibling_module("orch_selection_receipts")

    def start(self, cmd="dispatch-check"):
        self.args.cmd = cmd
        self.enterContext(orch._ledger.command_settings(orch, self.args))
        self.enterContext(orch._refs.change_input(orch, self.args))
        self.state = router._active_state(orch)
        self.assertIsNone(self.state.bundle)

    def assert_project(self, name="myrepo"):
        snapshot = self.state.bundle.snapshot
        self.assertEqual(snapshot.request.row.project, name)
        self.assertEqual(snapshot.resolved_project, name)

    def test_ref_rows(self):
        self.start("review-round")
        orch._repo_identity.ref_rows(orch, str(self.ledger), self.ref, set(), self.checkout, None)
        self.assert_project()

    def test_dispatch_bound_and_receipt(self):
        self.start()
        dispatch = orch._sibling_module("orch_dispatch_check")
        for bound in (self.foreign, None):
            with self.subTest(bound=bool(bound)):
                router.configure_context(orch, force_refresh=True)
                with self.assertRaises(ValueError):
                    dispatch._check_receipt_dispatch(
                        orch, a=self.args, ap=self.args.assets, assets={}, now=orch.get_now(None),
                        path=str(self.ledger), ref=self.ref, harness="t3", loaded=(self.foreign, bound))
                self.assert_project()

    def test_review_selection(self):
        self.start("review-round")
        with patch.object(self.receipts, "lookup", return_value=(self.foreign, self.foreign)), patch.object(orch, "_action"):
            self.assertEqual(orch._sibling_module("orch_review_rounds")._load_selection(orch, self.args), 1)
        self.assert_project()

    def test_receipt_replay(self):
        self.start()
        check = ("unknown", None, None, None, {"binding": dict(run="turn", worker=None, executed=None)})

        def lost_race(*args, **kwargs):
            self.assert_project()
            router.configure_context(orch, force_refresh=True)
            return False

        with patch.object(orch, "_append_ledger", lost_race), self.assertRaisesRegex(ValueError, "already bound"):
            self.receipts.bind(orch, str(self.ledger), self.foreign, self.ref, orch.get_now(None), check)
        self.assert_project()

    def test_receipt_lookup(self):
        self.start()
        self.ledger.write_text(json.dumps(dict(self.foreign, event="select-receipt")) + "\n")
        with self.assertRaisesRegex(ValueError, "invalid receipt"):
            self.receipts.lookup(orch, "pick", {}, str(self.ledger), orch.get_now(None))
        self.assert_project()

    def test_policy_overrides_context(self):
        self.start("land-check")
        router.configure_context(orch, repo_name="context")
        router.admission_hold(orch, repo="policy", path=str(self.ledger), reader="landing_repo_identity")
        self.assert_project("policy")

    def test_explicit_project_from_another_checkout(self):
        self.start()
        router.ensure_bundle(orch, repo_dir=str(self.checkout))
        self.assert_project()

    def test_alias(self):
        Path(self.args.assets).write_text("preferences: {ledger: {repo_aliases: {legacy: myrepo}}}\n")
        self.args.repo_name = "legacy"
        self.start()
        self.assertEqual(router.ensure_bundle(orch).snapshot.resolved_project, "myrepo")
