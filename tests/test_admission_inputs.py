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

    def test_unchanged_dangling_remote_head(self):
        self.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/pruned")
        self.record("dangling", self.head)

    def test_legacy_git_and_warning_on_absent_ref(self):
        git = orch._git

        def legacy(root, *args, **kwargs):
            if "--no-recurse" in args:
                return 129, "unknown option"
            if args[-1] == "refs/remotes/origin/HEAD^{commit}":
                return 1, "warning: ignoring dangling symref"
            return git(root, *args, **kwargs)

        with mock.patch.object(orch, "_git", legacy):
            self.record("legacy", self.head)

    def test_optional_review_state(self):
        state = self.root / "review-state.json"
        for i, content in enumerate((None, "{", "[]", "{}")):
            with self.subTest(content=content):
                if content is not None:
                    state.write_text(content)
                self.record(f"optional-{i}", self.head, "--forge-state", str(state))

    def test_unrelated_fork_fetch(self):
        self.git("remote", "add", "fork", "https://forge.example/contributor/example")
        self.git("update-ref", "refs/remotes/fork/main", self.base)
        self.receipt_after(lambda: self.git("update-ref", "refs/remotes/fork/main", self.head))

    def test_input_matrix_preserves_stable_states(self):
        self.check_matrix(changed=False)

    def test_input_matrix_rejects_drift(self):
        self.check_matrix(changed=True)

    def check_matrix(self, *, changed):
        """Exercise the shared gate with each caller's live or local input shape."""
        from argparse import Namespace
        from contextlib import nullcontext

        admission = orch._sibling_module("orch_identity_admission")
        cap = orch._sibling_module("orch_review_cap")
        router = orch._sibling_module("orch_identity_shadow_router")
        locality = orch._sibling_module("orch_identity_locality_io")
        default = "refs/remotes/origin/HEAD"
        main = "refs/remotes/origin/main"
        url = "https://forge.example/team/example"
        git = {
            "remote": (0, "origin"), "url": (0, url),
            "HEAD": (0, "refs/heads/work"), default: (0, main),
            "HEAD^{commit}": (0, self.head), default + "^{commit}": (0, self.base),
            main + "^{commit}": (0, self.base),
        }
        errors = ((1, ""), (128, "unreadable"), (1, "warning: ignoring dangling symref"))
        callers = (
            ("select", "refresh"), ("select", "write"), ("dispatch-check", "binding"),
            ("review-round", "write"), ("escalate", "write"), ("launch", "write"),
            ("land-check", "preflight"), ("land-check", "settled"),
            ("land-check", "receipt"), ("land-check", "once"), ("land-check", "queue"),
        )

        def read(root, *args, **kwargs):
            key = "url" if args[:2] == ("remote", "get-url") else args[-1]
            return inputs.get(key, (1, ""))

        def policy(root):
            if inputs.get("policy") == "error":
                raise orch._policy_module.PolicyReadError(root)
            return inputs.get("policy", {"Repo-name": "example"})

        with mock.patch.object(orch, "_git", read), mock.patch.object(orch, "_project_options", policy), \
                mock.patch.object(locality, "batch_check_present_commits", return_value=frozenset()):
            for cmd, route in callers:
                landing = cmd == "land-check"
                target = main if landing else default
                args = Namespace(cmd=cmd, ref=self.ref, repo_dir=str(self.checkout), ledger=str(self.ledger),
                                 assets=self.env["AGENT_ORCHESTRATION_ASSETS"], base=self.base, head=self.head)
                cases = [(key, value) for key in ("remote", "url", "HEAD", "HEAD^{commit}", target + "^{commit}")
                         for value in errors]
                cases += [("policy", {}), ("policy", "error"), ("HEAD", (0, "refs/heads/other")),
                          ("url", (0, "git@forge.example:team/example.git")), (target + "^{commit}", (0, self.head))]
                if not landing:
                    cases.append((default, (0, "refs/remotes/origin/stable")))
                for key, value in cases:
                    with self.subTest(cmd=cmd, route=route, key=key, value=value), orch._refs.change_input(orch, args):
                        inputs = dict(git)
                        inputs[key] = value
                        live = None
                        if landing:
                            live = self.target
                            router.configure_context(orch, base_ref="main", base_tip=self.base, target=self.ref,
                                                     linked_issue_live_links=())
                        bundle = router.ensure_bundle(orch, reader="scope", repo="example", path=args.ledger, raw_assets={})
                        self.assertIsNotNone(bundle)
                        if changed:
                            inputs = git
                        with self.assertRaisesRegex(ValueError, "identity evidence changed") if changed else nullcontext():
                            if route == "refresh":
                                self.assertFalse(cap.refresh_locked_scope(orch))
                            elif route in ("receipt", "once", "queue"):
                                admission.validate_effect(orch, live=live, verified_base=self.base)
                            else:
                                admission.validate_effect(orch, live=live)
