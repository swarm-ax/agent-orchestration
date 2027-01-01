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
