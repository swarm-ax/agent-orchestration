"""Checkout races at admission and the final landing receipt write."""

from unittest import mock

from tests._isolation import isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import orch, run_orch_in_process

setUpModule = isolate_module


class AdmissionInputs(LandingAdapterFixture):
    cli_runner = staticmethod(run_orch_in_process)

    def receipt_after(self, mutate, *, hold=False):
        admission = orch._sibling_module("orch_identity_admission")
        validate = admission.validate_effect

        def race(*args, **kwargs):
            mutate()
            validate(*args, **kwargs)

        with mock.patch.object(admission, "validate_effect", side_effect=race) as guard:
            out = self.prepare(rc=3 if hold else 0)
        guard.assert_called_once()
        self.assertEqual(self.receipt.exists(), not hold)
        if hold:
            self.assertIn("identity evidence changed", out)

    def test_other_worktree(self):
        self.receipt_after(lambda: self.git("worktree", "add", "--detach", str(self.root / "lane")))

    def test_current_worktree_switches_branch_at_same_commit(self):
        self.receipt_after(lambda: self.git("switch", "-c", "another"), hold=True)

    def test_repack(self):
        self.receipt_after(lambda: self.git("pack-refs", "--all"))

    def test_nondefault_target_moves(self):
        self.set_forge(base_ref="stable")
        self.receipt_after(lambda: self.git("update-ref", "refs/remotes/origin/stable", self.head), hold=True)

    def test_unrelated_config(self):
        self.receipt_after(lambda: self.git("config", "test.lane", "other"))

    def test_effective_url_changes_with_same_repository(self):
        self.receipt_after(lambda: self.git("remote", "set-url", "origin", "https://forge.example/team/example"), hold=True)

    def test_unreadable_checkout_policy(self):
        self.receipt_after(lambda: self.policy.chmod(0), hold=True)

    def test_rewritten_fetch_url(self):
        self.receipt_after(lambda: self.git("config", "url.https://forge.example/.insteadOf", "git@forge.example:"), hold=True)

    def test_live_coordinates_at_publication(self):
        admission = orch._sibling_module("orch_identity_admission")
        validate = admission.validate_effect
        for key, value in (("head", self.base), ("base", self.head), ("base_ref", "stable"),
                           ("linked_issues", ["forge.example/team/example#9"])):
            with self.subTest(key=key):
                def race(core, *, live, field=key, new=value):
                    validate(core, live={**live, field: new})

                with mock.patch.object(admission, "validate_effect", side_effect=race):
                    self.assertIn("identity evidence changed", self.prepare(rc=3))
                self.assertFalse(self.receipt.exists())

    def test_dispatch_refresh_and_write_keep_symbolic_target(self):
        from argparse import Namespace

        args = Namespace(cmd="dispatch-check", ref=self.ref, repo_dir=str(self.checkout), ledger=str(self.ledger),
                         assets=self.env["AGENT_ORCHESTRATION_ASSETS"], base=self.base, head=self.head)
        router = orch._sibling_module("orch_identity_shadow_router")
        cap = orch._sibling_module("orch_review_cap")
        self.git("update-ref", "refs/remotes/origin/stable", self.base)
        with orch._refs.change_input(orch, args):
            original = router.ensure_bundle(orch, repo="example", reader="dispatch")
            self.assertIsNotNone(original)
            self.git("pack-refs", "--all")
            self.git("config", "test.lane", "other")
            self.assertFalse(cap.refresh_locked_scope(orch))
            self.assertIs(original, router.ensure_bundle(orch))
            self.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stable")
            before = self.ledger.read_bytes()
            with self.assertRaisesRegex(ValueError, "identity evidence changed"):
                cap.refresh_locked_scope(orch)
            with self.assertRaisesRegex(ValueError, "identity evidence changed"):
                orch._append_ledger(args.ledger, {"event": "dispatch-check", "repo": "example", "ref": self.ref})
            self.assertEqual(before, self.ledger.read_bytes())
            router.configure_context(orch, force_refresh=True)
            self.assertIsNotNone(router.ensure_bundle(orch, repo="example", reader="dispatch"))
            with self.assertRaisesRegex(ValueError, "identity evidence changed"):
                orch._sibling_module("orch_identity_admission").validate_effect(orch)
