"""End-to-end §6.1 differential matrix for #2026: F1 (cross-repo rules), F2 (wiring mutants MA-MF), F3 (torn preload _malformed), and §2.2 fail-closed rules."""

from contextlib import contextmanager
import json
import unittest
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import orch, run_orch_in_process

setUpModule = isolate_module

ORCH = str(Path(orch.__file__).with_name("orch.py"))
NOW = "2026-11-20T21:00:00Z"


class LandCheckTailReviewFindingsTest(LandingAdapterFixture, unittest.TestCase):
    def _run_inproc(self, *argv):
        res = run_orch_in_process(ORCH, *argv, cwd=self.root, env=self.env)
        return res.returncode, res.stdout, res.stderr

    def _decision_line(self, text: str):
        lines = [line for line in text.splitlines() if line.strip()]
        return lines[-1] if lines else ""

    def _run_raced_before_lock(self, ledger_path: Path, mutate, argv):
        snap_mod = orch._sibling_module("orch_ledger_snapshot")
        landing_base = orch._sibling_module("orch_landing_base")
        orig_lock = landing_base.bounded_file_lock
        orig_ensure = snap_mod.LedgerSnapshot.ensure_loaded
        in_lock = [False]
        locked_loads, reloads, entered = [0], [0], [False]
        injected = [False]

        def spy_ensure(snap_self, store):
            was = snap_self._loaded
            orig_ensure(snap_self, store)
            if not was and in_lock[0]:
                locked_loads[0] += 1
            elif not was and entered[0]:
                reloads[0] += 1

        @contextmanager
        def spy_lock(core, path, *args, **kwargs):
            if not path.endswith(".reviews.lock.sqlite"):
                with orig_lock(core, path, *args, **kwargs):
                    yield
                return
            entered[0] = True
            if mutate and not injected[0]:
                injected[0] = True
                mutate(ledger_path)
            in_lock[0] = True
            try:
                with orig_lock(core, path, *args, **kwargs):
                    yield
            finally:
                in_lock[0] = False

        with mock.patch.object(landing_base, "bounded_file_lock", spy_lock), \
                mock.patch.object(snap_mod.LedgerSnapshot, "ensure_loaded", spy_ensure):
            rc, out, err = self._run_inproc(*argv)
        self.assertEqual(locked_loads[0], 0, "the ledger was rescanned while holding the reviews lock")
        return rc, out, err, reloads[0]

    def _run_raced_before_recheck(self, ledger_path: Path, mutate, argv):
        landing_base = orch._sibling_module("orch_landing_base")
        orig_recheck = landing_base.recheck_ledger_before_execution
        revals = [0]
        injected = [False]

        def spy_recheck(core, a, lpath, **kwargs):
            if mutate and not injected[0]:
                injected[0] = True
                mutate(ledger_path)
            orig_reval = vars(a).get("_revalidate_ledger_decision")
            if orig_reval is not None:
                def counted_reval(_rv=orig_reval):
                    revals[0] += 1
                    return _rv()
                a._revalidate_ledger_decision = counted_reval
            return orig_recheck(core, a, lpath, **kwargs)

        with mock.patch.object(landing_base, "recheck_ledger_before_execution", spy_recheck):
            rc, out, err = self._run_inproc(*argv)
        return rc, out, err, revals[0]

    def _append_fn(self, payload: bytes):
        def _do(p: Path):
            with p.open("ab") as fh:
                fh.write(payload)
        return _do

    def _seed_local_ref(self, local_ref: str, name: str):
        assets_p = self.env["AGENT_ORCHESTRATION_ASSETS"]
        seed = self.root / f"seed-{name}.jsonl"
        rc_sc, out_sc, err_sc = self._run_inproc(
            "scope", "--repo", str(self.checkout), "--base", self.base, "--ref", local_ref,
            "--author", "pool-a:engine-a@high", "--author-role", "orchestrator",
            "--ledger", str(seed), "--assets", assets_p, "--catalog", str(self.catalog),
        )
        self.assertEqual(rc_sc, 0, out_sc + err_sc)
        rc_rr, out_rr, err_rr = self._run_inproc(
            "review-round", "--repo-dir", str(self.checkout), "--ref", local_ref,
            "--run-id", f"rev-{name}", "--result", "clean", "--evidence", "unit:passed",
            "--base", self.base, "--head", self.head,
            "--reviewer", "pool-b:engine-b@high", "--implementer", "engine-a",
            "--ledger", str(seed), "--assets", assets_p, "--catalog", str(self.catalog),
            "--now", NOW,
        )
        self.assertEqual(rc_rr, 0, out_rr + err_rr)
        return seed.read_bytes()

    def test_f1_local_and_substring_and_prefix_cross_repo_matrix(self):
        assets_p = self.env["AGENT_ORCHESTRATION_ASSETS"]
        local_ref = "feat/x"
        base_bytes = self._seed_local_ref(local_ref, "feat-x")

        def land_argv(lpath, ref=local_ref):
            return (
                "land-check", "--repo", str(self.checkout), "--ref", ref, "--risk", "low",
                "--base", self.base, "--head", self.head,
                "--ledger", str(lpath), "--assets", assets_p, "--catalog", str(self.catalog),
            )

        quiet_led = self.root / "f1-quiet.jsonl"
        quiet_led.write_bytes(base_bytes)
        rc_q, out_q, err_q, loads_q = self._run_raced_before_lock(
            quiet_led,
            self._append_fn((json.dumps({"event": "review-round", "repo": "other-repo", "ref": "other#9999", "run_id": "oth-9999", "result": "clean"}) + "\n").encode()),
            land_argv(quiet_led),
        )
        self.assertEqual(rc_q, 0, out_q + err_q)
        self.assertEqual(loads_q, 0)

        rows = [
            ("implementation", {"event": "implementation", "repo": "other-repo", "ref": local_ref, "base": self.base, "head": self.head, "role": "implementer", "provider": "pool-a", "model": "engine-a", "effort": "high", "ts": NOW}),
            ("review_round_findings", {"event": "review-round", "repo": "other-repo", "ref": local_ref, "run_id": "oth-find-1", "result": "findings", "evidence": ["unit:fail"], "base": self.base, "head": self.head, "reviewer": "pool-b:engine-b@high", "implementer": "engine-a", "ts": NOW}),
            ("self_review", {"event": "self-review", "repo": "other-repo", "ref": local_ref, "run_id": "oth-self-1", "role": "implementer", "ts": NOW}),
            ("select", {"event": "select", "repo": "other-repo", "ref": local_ref, "run_id": "oth-sel-1", "role": "reviewer", "ts": NOW}),
            ("complete", {"event": "complete", "repo": "other-repo", "ref": local_ref, "run_id": "oth-comp-1", "outcome": "ok", "ts": NOW}),
            ("review_cap", {"event": "review-cap", "repo": "other-repo", "ref": local_ref, "decision": "ask", "ts": NOW}),
            ("escalate", {"event": "escalate", "repo": "other-repo", "ref": local_ref, "run_id": "oth-esc-1", "ts": NOW}),
            ("claim_only", {"event": "review-round", "repo": "other-repo", "ref": "other-alias", "ref_identity": {"claim": local_ref, "kind": "local"}, "run_id": "oth-claim-1", "result": "findings", "ts": NOW}),
            ("ref_identity_ref", {"event": "review-round", "repo": "other-repo", "ref": "other-alias", "ref_identity": {"ref": local_ref}, "run_id": "oth-riref-1", "result": "findings", "ts": NOW}),
            ("substring_super", {"event": "review-round", "repo": "other-repo", "ref": "feat/x2", "run_id": "oth-sub-1", "result": "findings", "ts": NOW}),
            ("percent_escape", {"event": "review-round", "repo": "other-repo", "ref": "feat%2Fx", "run_id": "oth-pct-1", "result": "findings", "ts": NOW}),
        ]
        landing_base = orch._sibling_module("orch_landing_base")
        landing_check = orch._sibling_module("orch_landing_check")
        orig_checked = landing_check._checked_reviews

        for label, row in rows:
            with self.subTest(f1_event=label):
                payload = (json.dumps(row) + "\n").encode("utf-8")
                led = self.root / f"f1-{label}.jsonl"
                led.write_bytes(base_bytes + payload)
                rc_f, out_f, err_f = self._run_inproc(*land_argv(led))

                led.write_bytes(base_bytes)
                rc_r, out_r, err_r, loads_r = self._run_raced_before_lock(led, self._append_fn(payload), land_argv(led))
                self.assertEqual((rc_r, self._decision_line(out_r), err_r), (rc_f, self._decision_line(out_f), err_f), f"{label} raced-vs-fresh mismatch")
                self.assertGreaterEqual(loads_r, 1, f"{label}: expected a reload")

                led.write_bytes(base_bytes)
                revals = [0]

                def wrapped_checked(core, a, preflight, policy, *, _led=led, _payload=payload, _revals=revals):
                    rc_c = orig_checked(core, a, preflight, policy)
                    with _led.open("ab") as fh:
                        fh.write(_payload)
                    orig_rv = a._revalidate_ledger_decision
                    def counted_rv(_rv=orig_rv, _revals=_revals):
                        _revals[0] += 1
                        return _rv()
                    a._revalidate_ledger_decision = counted_rv
                    rc_recheck = landing_base.recheck_ledger_before_execution(core, a, str(_led))
                    return rc_c if rc_recheck is None else rc_recheck

                with mock.patch.object(landing_check, "_checked_reviews", wrapped_checked):
                    rc_rc, out_rc, err_rc = self._run_inproc(*land_argv(led))
                self.assertGreaterEqual(revals[0], 1, f"{label}: expected recheck revalidation")
                self.assertEqual(rc_rc, rc_f, f"{label}: recheck rc mismatch: {out_rc}{err_rc}")

        digit_local = "feat/x2"
        digit_bytes = self._seed_local_ref(digit_local, "feat-x2")
        for label, row, expect_reload in (
            ("disjoint_other", {"event": "review-round", "repo": "other-repo", "ref": "other#9999", "run_id": "d-oth", "result": "clean", "ts": NOW}, False),
            ("substring_sub", {"event": "review-round", "repo": "other-repo", "ref": "feat/x", "run_id": "d-sub", "result": "findings", "ts": NOW}, True),
            ("digit_match", {"event": "review-round", "repo": "other-repo", "ref": "other#2", "run_id": "d-num", "result": "findings", "ts": NOW}, True),
        ):
            with self.subTest(local_digit=label):
                payload = (json.dumps(row) + "\n").encode("utf-8")
                led = self.root / f"f1-d-{label}.jsonl"
                led.write_bytes(digit_bytes + payload)
                rc_f, out_f, err_f = self._run_inproc(*land_argv(led, ref=digit_local))
                led.write_bytes(digit_bytes)
                rc_r, out_r, err_r, loads_r = self._run_raced_before_lock(led, self._append_fn(payload), land_argv(led, ref=digit_local))
                self.assertEqual((rc_r, self._decision_line(out_r), err_r), (rc_f, self._decision_line(out_f), err_f))
                if expect_reload:
                    self.assertGreaterEqual(loads_r, 1, f"{label}: expected reload")
                else:
                    self.assertEqual(loads_r, 0, f"{label}: expected 0 reloads")

        p64_target = "a" * 64 + "1"
        p64_other = "a" * 64 + "2"
        p64_bytes = self._seed_local_ref(p64_target, "p64")
        p64_payload = (json.dumps({"event": "review-round", "repo": "other-repo", "ref": p64_other, "run_id": "p64-oth", "result": "findings", "ts": NOW}) + "\n").encode("utf-8")
        led64 = self.root / "f1-p64.jsonl"
        led64.write_bytes(p64_bytes + p64_payload)
        rc_f, out_f, err_f = self._run_inproc(*land_argv(led64, ref=p64_target))
        led64.write_bytes(p64_bytes)
        rc_r, out_r, err_r, loads_r = self._run_raced_before_lock(led64, self._append_fn(p64_payload), land_argv(led64, ref=p64_target))
        self.assertEqual((rc_r, self._decision_line(out_r), err_r), (rc_f, self._decision_line(out_f), err_f))
        self.assertGreaterEqual(loads_r, 1, "64-char prefix collision must reload")

    def test_f2_e2e_differential_matrix_kills_ma_through_mf_and_new_rules(self):
        assets_p = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        if not assets_p.exists():
            assets_p.write_text("preferences: {}\n", encoding="utf-8")
        orig_assets = assets_p.read_text(encoding="utf-8")
        base_bytes = self.ledger.read_bytes()
        (self.root / "status-enabled").write_text("1", encoding="utf-8")

        def adapter_argv(lpath, ref=self.ref, assets_file=assets_p):
            return (
                "land-check", "--repo", str(self.checkout), "--ref", ref, "--risk", "high",
                "--adapter", str(self.adapter), "--target", self.ref, "--operation", "merge",
                "--ledger", str(lpath), "--assets", str(assets_file), "--catalog", str(self.catalog),
            )

        def reset_markers(led: Path):
            (self.root / "applied").unlink(missing_ok=True)
            for p in (*led.parent.glob(f"{led.name}.*"), *led.parent.glob("land-attempt.*.json")):
                if p.name != led.name and not p.name.endswith(".lock.sqlite"):
                    p.unlink(missing_ok=True)

        def assert_e2e(label, seed_bytes, mutate, *, expect_reload=True, assets_file=assets_p, pre_fresh=None):
            led = self.root / f"f2-{label}.jsonl"
            argv = adapter_argv(led, assets_file=assets_file)
            led.write_bytes(seed_bytes)
            if pre_fresh:
                pre_fresh(led)
            else:
                mutate(led)
            reset_markers(led)
            rc_f, out_f, err_f = self._run_inproc(*argv)
            applied_f = (self.root / "applied").exists()

            led.write_bytes(seed_bytes)
            reset_markers(led)
            rc_l, out_l, err_l, loads_l = self._run_raced_before_lock(led, mutate, argv)
            applied_l = (self.root / "applied").exists()
            self.assertEqual((rc_l, self._decision_line(out_l), err_l, applied_l), (rc_f, self._decision_line(out_f), err_f, applied_f), f"{label} before-lock mismatch")
            if expect_reload:
                self.assertGreaterEqual(loads_l, 1, f"{label}: expected a reload")
            else:
                self.assertEqual(loads_l, 0, f"{label}: expected 0 reloads")

            led.write_bytes(seed_bytes)
            reset_markers(led)
            rc_r, out_r, err_r, revals_r = self._run_raced_before_recheck(led, mutate, argv)
            applied_r = (self.root / "applied").exists()
            self.assertEqual((rc_r, self._decision_line(out_r), err_r, applied_r), (rc_f, self._decision_line(out_f), err_f, applied_f), f"{label} before-recheck mismatch")
            if expect_reload:
                self.assertGreaterEqual(revals_r, 1, f"{label}: expected recheck revalidation")
            else:
                self.assertEqual(revals_r, 0, f"{label}: expected 0 recheck revalidations")

        disjoint_payload = (
            json.dumps({"event": "usage", "run_key": "u-e2e"}) + "\n"
            + json.dumps({"event": "gate", "gate": "land-check"}) + "\n"
            + json.dumps({"event": "quota-sample", "provider": "pool-a", "remaining": 90}) + "\n"
            + json.dumps({"event": "stalled-tick", "classification": "idle"}) + "\n"
            + json.dumps({"event": "board-nudge", "kind": "ping"}) + "\n"
            + json.dumps({"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "run_id": "oth-e2e", "result": "clean", "ts": NOW}) + "\n"
        ).encode("utf-8")
        assert_e2e("disjoint_liveness", base_bytes, self._append_fn(disjoint_payload), expect_reload=False)

        for label, row in (
            ("ma_ref_shadow_numeric", {"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#7", "run_id": "sh-ma-7", "result": "findings", "evidence": ["unit:fail"], "base": self.base, "head": self.head, "ts": NOW}),
            ("int_item_id", {"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "ref_identity": {"item_id": 7}, "run_id": "int-id-7", "result": "findings", "ts": NOW}),
            ("ref_identity_ref", {"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "ref_identity": {"ref": self.ref}, "run_id": "ri-ref-7", "result": "findings", "ts": NOW}),
            ("percent_escape", {"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo%237", "run_id": "pct-7", "result": "findings", "ts": NOW}),
            ("parent_row_id", {"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "parent_row_id": "p-1", "run_id": "par-1", "result": "clean", "ts": NOW}),
            ("amendment_of", {"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "amendment_of": "d-1", "run_id": "am-1", "result": "clean", "ts": NOW}),
            ("amends", {"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "amends": "d-2", "run_id": "am-2", "result": "clean", "ts": NOW}),
            ("parent_digest", {"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "parent_digest": "deadbeef", "run_id": "pd-1", "result": "clean", "ts": NOW}),
            ("parent_conflict", {"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "parent_conflict": True, "run_id": "pc-1", "result": "clean", "ts": NOW}),
            ("same_repo_no_ref", {"event": "select", "repo": "example", "run_id": "sr-noref", "ts": NOW}),
            ("same_repo_local_ref", {"event": "review-round", "repo": "example", "ref": "feat/x", "run_id": "sr-loc", "result": "clean", "ts": NOW}),
        ):
            with self.subTest(e2e_row=label):
                assert_e2e(label, base_bytes, self._append_fn((json.dumps(row) + "\n").encode("utf-8")))

        mb_seed = base_bytes + (json.dumps({
            "event": "select", "repo": "example", "ref": self.ref, "run_id": "sel-mb-1",
            "worker_run": "moved-worker-mb-77", "role": "reviewer", "ts": NOW,
        }) + "\n").encode("utf-8")
        assert_e2e(
            "mb_snapshot_worker_run",
            mb_seed,
            self._append_fn((json.dumps({"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "run_id": "moved-worker-mb-77", "result": "findings", "evidence": ["unit:fail"], "ts": NOW}) + "\n").encode("utf-8")),
        )

        self.set_forge(linked_issues=["forge.example/team/example#88"])
        try:
            assert_e2e(
                "mf_linked_issue",
                base_bytes,
                self._append_fn((json.dumps({"event": "review-cap", "repo": "other-repo", "ref": "forge.example/other/repo#88", "decision": "ask", "ts": NOW}) + "\n").encode("utf-8")),
            )
        finally:
            self.set_forge()

        alias_assets = self.root / "alias-assets.yaml"
        alias_assets.write_text('preferences:\n  ledger:\n    repo_aliases:\n      aliased-example: example\n', encoding="utf-8")
        assert_e2e(
            "repo_alias_retro",
            base_bytes,
            self._append_fn((json.dumps({"event": "retro", "repo": "aliased-example", "ref": "forge.example/other/repo#999", "ts": NOW}) + "\n").encode("utf-8")),
            assets_file=alias_assets,
        )

        legacy_assets = self.root / "legacy-assets.yaml"
        legacy_assets.write_text("preferences:\n  review: " + json.dumps({"legacy_item_refs": {self.ref: {"repo": "example", "ref": "PR-7"}}}) + "\n", encoding="utf-8")
        disjoint_scoped = (json.dumps({"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#999", "run_id": "leg-oth", "result": "clean", "ts": NOW}) + "\n").encode("utf-8")
        assert_e2e("legacy_item_refs_fail_closed", base_bytes, self._append_fn(disjoint_scoped), assets_file=legacy_assets)

        transfer_assets = self.root / "transfer-assets.yaml"
        transfer_assets.write_text("preferences:\n  review: " + json.dumps({"repo_transfers": {"forge.example/old-team/example": "forge.example/team/example"}}) + "\n", encoding="utf-8")
        assert_e2e("repo_transfers_fail_closed", base_bytes, self._append_fn(disjoint_scoped), assets_file=transfer_assets)

        mc_assets = self.root / "mc-assets.yaml"
        mc_assets.write_text(orig_assets, encoding="utf-8")

        def mutate_assets(_led):
            mc_assets.write_text(mc_assets.read_text(encoding="utf-8") + "\n", encoding="utf-8")

        led_mc = self.root / "f2-mc-assets.jsonl"
        led_mc.write_bytes(base_bytes)
        reset_markers(led_mc)
        rc_mc, out_mc, err_mc, loads_mc = self._run_raced_before_lock(led_mc, mutate_assets, adapter_argv(led_mc, assets_file=mc_assets))
        self.assertEqual(rc_mc, 0, out_mc + err_mc)
        self.assertGreaterEqual(loads_mc, 1, "MC: assets stamp change before lock must reload")

        policy_p = self.checkout / ".agents/orchestration.md"
        orig_pol = policy_p.read_text(encoding="utf-8")
        try:
            def mutate_policy(_led):
                policy_p.write_text(policy_p.read_text(encoding="utf-8") + "\n", encoding="utf-8")

            led_pol = self.root / "f2-mc-policy.jsonl"
            led_pol.write_bytes(base_bytes)
            reset_markers(led_pol)
            rc_p, out_p, err_p, loads_p = self._run_raced_before_lock(led_pol, mutate_policy, adapter_argv(led_pol))
            self.assertEqual(rc_p, 0, out_p + err_p)
            self.assertGreaterEqual(loads_p, 1, "MC: checkout policy stamp change before lock must reload")
        finally:
            policy_p.write_text(orig_pol, encoding="utf-8")

        shorthand_bytes = self._seed_local_ref("#7", "shorthand-7")
        for label, row, expect_reload in (
            ("shorthand_disjoint", {"event": "review-round", "repo": "other-repo", "ref": "other#999", "run_id": "sh-d", "result": "clean", "ts": NOW}, False),
            ("shorthand_same_num", {"event": "review-round", "repo": "other-repo", "ref": "#7", "run_id": "sh-7", "result": "findings", "ts": NOW}, True),
        ):
            with self.subTest(shorthand=label):
                payload = (json.dumps(row) + "\n").encode("utf-8")
                led_sh = self.root / f"f2-{label}.jsonl"
                sh_argv = (
                    "land-check", "--repo", str(self.checkout), "--ref", "#7", "--risk", "low",
                    "--base", self.base, "--head", self.head,
                    "--ledger", str(led_sh), "--assets", str(assets_p), "--catalog", str(self.catalog),
                )
                led_sh.write_bytes(shorthand_bytes + payload)
                rc_f, out_f, err_f = self._run_inproc(*sh_argv)
                led_sh.write_bytes(shorthand_bytes)
                rc_l, out_l, err_l, loads_l = self._run_raced_before_lock(led_sh, self._append_fn(payload), sh_argv)
                self.assertEqual((rc_l, self._decision_line(out_l), err_l), (rc_f, self._decision_line(out_f), err_f))
                if expect_reload:
                    self.assertGreaterEqual(loads_l, 1)
                else:
                    self.assertEqual(loads_l, 0)

        self.set_base_policy(self.base_policy().replace("Repo-name: example", "Repo-name: renamed-example"))
        self.ledger.write_text("", encoding="utf-8")
        self.adopt_policy_tip()
        assert_e2e(
            "md_inferred_project_name",
            self.ledger.read_bytes(),
            self._append_fn((json.dumps({"event": "retro", "repo": "example", "ref": "forge.example/other/repo#999", "ts": NOW}) + "\n").encode("utf-8")),
        )

    def test_f2_f3_unresolved_repo_read_error_and_malformed_torn_preload(self):
        snap_mod = orch._sibling_module("orch_ledger_snapshot")
        adm_mod = orch._sibling_module("orch_identity_admission")
        inv_empty_repo = adm_mod.tail_invalidates(orch, repos=(), refs=(self.ref,), nums=("7",), aliases={}, assets={})
        self.assertFalse(inv_empty_repo({"event": "usage"}))
        self.assertTrue(inv_empty_repo({"event": "review-round", "repo": "other-repo", "ref": "other#999"}))

        inv_empty_target = adm_mod.tail_invalidates(orch, repos=("example",), refs=(), nums=(), aliases={}, assets={})
        self.assertTrue(inv_empty_target({"event": "review-round", "repo": "other-repo", "ref": "other#999"}))

        inv_pct_target = adm_mod.tail_invalidates(orch, repos=("example",), refs=("forge.example/team/example%237",), nums=(), aliases={}, assets={})
        self.assertTrue(inv_pct_target({"event": "review-round", "repo": "other-repo", "ref": "other#999"}))

        inv_bool_item = adm_mod.tail_invalidates(orch, repos=("example",), refs=("forge.example/team/example#1",), nums=("1",), aliases={}, assets={})
        self.assertFalse(inv_bool_item({"event": "review-round", "repo": "other-repo", "ref": "other#999", "ref_identity": {"item_id": True}}))

        inv = adm_mod.tail_invalidates(orch, repos=("example",), refs=(self.ref,), nums=("7",), aliases={}, assets={})

        err_led = self.root / "me-read-error.jsonl"
        err_led.write_bytes(self.ledger.read_bytes())
        err_store = orch._ledger.backend(str(err_led))
        with snap_mod.ledger_snapshot(str(err_led)) as snap:
            def boom():
                raise OSError("transient read failure")
            with mock.patch.object(err_store, "lines", boom):
                snap.ensure_loaded(err_store)
            self.assertIsNotNone(snap._read_error)
            self.assertFalse(snap.advance_if_unaffected(err_store, inv))
            with err_led.open("ab") as fh:
                fh.write(b'{"event":"usage","run_key":"u-me"}\n')
            self.assertFalse(snap.advance_if_unaffected(err_store, inv))

        torn_nl_led = self.root / "f3-torn-nl.jsonl"
        torn_nl_led.write_bytes(self.ledger.read_bytes() + b'{"event":"usage"\n')
        torn_nl_store = orch._ledger.backend(str(torn_nl_led))
        with snap_mod.ledger_snapshot(str(torn_nl_led)) as snap:
            snap.ensure_loaded(torn_nl_store)
            self.assertIsNotNone(snap._malformed)
            self.assertFalse(snap.advance_if_unaffected(torn_nl_store, inv))
            with torn_nl_led.open("ab") as fh:
                fh.write(b'{"event":"usage","run_key":"u-after-torn"}\n')
            self.assertFalse(snap.advance_if_unaffected(torn_nl_store, inv))

        torn_led = self.root / "f3-torn-complete.jsonl"
        torn_led.write_bytes(self.ledger.read_bytes() + b'{"event":"usage","run_key":"torn"')
        torn_store = orch._ledger.backend(str(torn_led))
        with snap_mod.ledger_snapshot(str(torn_led)) as snap:
            snap.ensure_loaded(torn_store)
            self.assertIsNotNone(snap._malformed)
            with torn_led.open("ab") as fh:
                fh.write(b',"done":true}\n')
            self.assertFalse(snap.advance_if_unaffected(torn_store, inv))
            snap.invalidate()
            entries = list(snap.iter_entries(torn_store, strict=True, validate=True))
            self.assertIsNone(snap._malformed)
            self.assertTrue(entries)


if __name__ == "__main__":
    unittest.main()
