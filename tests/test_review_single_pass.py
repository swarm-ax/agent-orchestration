"""Tests for single-pass ledger snapshot and composable review-round --land."""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import orch, run_orch_in_process

setUpModule = isolate_module


class ReviewSinglePassAndLandTest(LandingAdapterFixture, unittest.TestCase):
    def _run_inproc(self, *argv):
        res = run_orch_in_process(
            str(Path(orch.__file__).with_name("orch.py")),
            *argv,
            cwd=self.root,
            env=self.env,
        )
        return res.returncode, res.stdout

    def test_review_round_scans_ledger_once(self):
        store_mod = orch._sibling_module("orch_store")
        orig_lines = store_mod.JsonlStore.lines
        reads = []

        def counted_lines(store_self):
            reads.append(store_self.path)
            return orig_lines(store_self)

        with mock.patch.object(store_mod.JsonlStore, "lines", counted_lines):
            rc, out = self._run_inproc(
                "review-round",
                "--repo-dir", str(self.checkout),
                "--ref", self.ref,
                "--run-id", "single-pass-r1",
                "--result", "clean",
                "--evidence", "unit:passed",
                "--base", self.base,
                "--head", self.head,
                "--reviewer", "pool-b:engine-b@high",
                "--implementer", "engine-a",
                "--ledger", str(self.ledger),
                "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"],
                "--catalog", str(self.catalog),
            )
        self.assertEqual(rc, 0, out)
        self.assertEqual(len(reads), 1, f"expected 1 ledger scan during review-round, got {len(reads)}")

    def test_land_check_scans_ledger_once(self):
        store_mod = orch._sibling_module("orch_store")
        orig_lines = store_mod.JsonlStore.lines
        reads = []

        def counted_lines(store_self):
            reads.append(store_self.path)
            return orig_lines(store_self)

        with mock.patch.object(store_mod.JsonlStore, "lines", counted_lines):
            rc, out = self._run_inproc(
                "land-check",
                "--repo", str(self.checkout),
                "--ref", self.ref,
                "--risk", "high",
                "--base", self.base,
                "--head", self.head,
                "--ledger", str(self.ledger),
                "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"],
                "--catalog", str(self.catalog),
            )
        self.assertEqual(rc, 0, out)
        self.assertEqual(len(reads), 1, f"expected 1 ledger scan during land-check, got {len(reads)}")

    def test_review_round_land_clean_enqueues_immediately(self):
        (self.root / "status-enabled").touch()
        self.set_forge(merge_queue=True)
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-clean",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
        )
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertEqual(self.operations().count("queue"), 1)

    def test_review_round_land_clean_with_nonblocking_followups_enqueues(self):
        (self.root / "status-enabled").touch()
        self.set_forge(merge_queue=True)
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-fu",
            "--result", "clean",
            "--finding-class", "follow-up=2",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
        )
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertEqual(self.operations().count("queue"), 1)

    def test_review_round_land_pending_checks_returns_waiting_checks(self):
        (self.root / "status-enabled").touch()
        self.set_forge(
            merge_queue=True,
            checks=[{"name": "Validate", "status": "pending", "required": True}],
        )
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-wait",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
            rc=3,
        )
        last = out.splitlines()[-1]
        self.assertTrue(last.startswith("waiting_checks:"), last)
        self.assertIn("; action: ", last)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_review_round_land_blocking_findings_returns_held_and_skips_enqueue(self):
        (self.root / "status-enabled").touch()
        self.set_forge(merge_queue=True)
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-findings",
            "--result", "findings",
            "--finding-class", "security=1",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
            rc=3,
        )
        last = out.splitlines()[-1]
        self.assertTrue(last.startswith("held:"), last)
        self.assertIn("; action: ", last)
        self.assertFalse(self.calls.exists())

    def test_review_round_without_land_behaves_identically(self):
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-no-land",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
        )
        self.assertEqual(out.splitlines()[-1], "action: review complete", out)
        self.assertFalse(self.calls.exists())

    def test_review_round_land_wait_checks_polls_and_enqueues(self):
        (self.root / "status-enabled").touch()
        poll_adapter = self.root / "rr-poll-adapter"
        poll_adapter.write_text(f"#!{sys.executable}\n" + """
import json, sys
from pathlib import Path
req = json.load(sys.stdin)
state = json.loads(Path("forge.json").read_text())
counter = Path("rr-poll-n.txt")
n = int(counter.read_text()) if counter.exists() else 0
if req["operation"] == "read":
    n += 1
    counter.write_text(str(n))
    st = "pending" if n < 3 else "passed"
    print(json.dumps({**state, "checks": [{"name": "CI", "status": st, "required": True}]}))
elif req["operation"] == "status":
    print(json.dumps({"status": "not admitted"}))
elif req["operation"] == "queue":
    Path("rr-enqueued.txt").write_text("ok")
""")
        poll_adapter.chmod(0o700)
        self.set_forge(merge_queue=True)
        prev_env = self.env
        self.env = {
            **prev_env,
            "AO_WAIT_CHECKS_BASE_SECONDS": "0.01",
            "AO_WAIT_CHECKS_MAX_SECONDS": "0.02",
            "AO_WAIT_CHECKS_BUDGET_SECONDS": "5",
        }
        try:
            out = self.cli(
                "review-round",
                "--repo-dir", str(self.checkout),
                "--ref", self.ref,
                "--run-id", "rr-land-wait-ok",
                "--result", "clean",
                "--evidence", "unit:passed",
                "--base", self.base,
                "--head", self.head,
                "--reviewer", "pool-b:engine-b@high",
                "--implementer", "engine-a",
                "--land",
                "--wait-checks",
                "--risk", "high",
                "--adapter", str(poll_adapter),
                "--target", self.ref,
            )
        finally:
            self.env = prev_env
        self.assertEqual(out.splitlines()[-1], "queued", out)
        self.assertTrue((self.root / "rr-enqueued.txt").exists())

    def test_review_round_land_high_risk_same_family_holds(self):
        (self.root / "status-enabled").touch()
        self.ledger.unlink(missing_ok=True)
        self.scope()
        self.set_forge(merge_queue=True)
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-same-fam",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-a:engine-a@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            "--adapter", str(self.adapter),
            "--target", self.ref,
            rc=3,
        )
        last = out.splitlines()[-1]
        self.assertTrue(last.startswith("held:"), last)
        self.assertIn("; action: ", last)
        self.assertEqual(self.operations().count("queue"), 0)

    def test_b8_review_round_land_without_adapter_holds_nonzero(self):
        before = self.ledger.read_bytes()
        out = self.cli(
            "review-round",
            "--repo-dir", str(self.checkout),
            "--ref", self.ref,
            "--run-id", "rr-land-no-adapter",
            "--result", "clean",
            "--evidence", "unit:passed",
            "--base", self.base,
            "--head", self.head,
            "--reviewer", "pool-b:engine-b@high",
            "--implementer", "engine-a",
            "--land",
            "--risk", "high",
            rc=3,
        )
        last = out.splitlines()[-1]
        self.assertTrue(last.startswith("held:"), last)
        self.assertIn("--adapter", last)
        self.assertIn("; action: ", last)
        self.assertEqual(self.ledger.read_bytes(), before)

    def test_land_check_adapter_receipt_matches_with_usage_and_blank_lines(self):
        base_lines = self.ledger.read_text(encoding="utf-8").splitlines()
        self.assertGreaterEqual(len(base_lines), 2)
        usage_a = json.dumps({"event": "usage", "run_key": "pool-a:u1", "role": "implementer"})
        usage_b = json.dumps({"event": "usage", "run_key": "pool-b:u2", "role": "reviewer"})
        usage_c = json.dumps({"event": "usage", "run_key": "pool-a:u3", "role": "orchestrator"})

        def run_land_receipt(name: str, lines: list[str]):
            ledger_path = self.root / f"{name}.jsonl"
            receipt_path = self.root / f"{name}-receipt.json"
            ledger_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
            rc, out = self._run_inproc(
                "land-check",
                "--repo", str(self.checkout),
                "--ref", self.ref,
                "--risk", "high",
                "--base", self.base,
                "--head", self.head,
                "--ledger", str(ledger_path),
                "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"],
                "--catalog", str(self.catalog),
                "--adapter", str(self.adapter),
                "--target", self.ref,
                "--write-receipt", str(receipt_path),
            )
            receipt = json.loads(receipt_path.read_text(encoding="utf-8")) if receipt_path.is_file() else None
            return rc, out, receipt

        control_rc, control_out, control_receipt = run_land_receipt("control", base_lines)
        self.assertEqual(control_rc, 0, control_out)
        self.assertIsNotNone(control_receipt)

        variants = {
            "usage-prepended": [usage_a, usage_b, *base_lines],
            "usage-interleaved": [usage_a, base_lines[0], usage_b, *base_lines[1:], usage_c],
            "usage-appended": [*base_lines, usage_a, usage_b],
            "blank-prepended": ["", "   ", *base_lines],
            "blank-and-usage-interleaved": ["", usage_a, base_lines[0], "", usage_b, *base_lines[1:], usage_c, ""],
        }
        for name, lines in variants.items():
            with self.subTest(variant=name):
                rc, out, receipt = run_land_receipt(name, lines)
                self.assertEqual(rc, 0, out)
                self.assertEqual(receipt, control_receipt)


class LedgerSnapshotSkipUsageTest(unittest.TestCase):
    def _write_lines(self, path: Path, lines: list[str]) -> None:
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    def test_snapshot_skips_usage_rows_preserves_positions_validation_and_decisions(self):
        snap_mod = orch._sibling_module("orch_ledger_snapshot")
        store_mod = orch._sibling_module("orch_store")
        u0 = {"event": "usage", "run_key": "codex:r0", "role": "implementer"}
        r1 = {"event": "review-round", "repo": "demo", "ref": "PR-1", "run_id": "rev-1", "result": "findings"}
        u2 = {"event": "usage", "run_key": "codex:r2", "role": "reviewer"}
        q3 = {"event": "quota-sample", "provider": "codex", "remaining": 80}
        r4 = {"event": "review-round", "repo": "demo", "ref": "PR-1", "run_id": "rev-2", "result": "clean"}
        u5 = {"event": "usage", "run_key": "codex:r5", "role": "orchestrator"}
        bad_line = "{not valid json"

        with tempfile.TemporaryDirectory() as tmp:
            after_path = Path(tmp) / "after.jsonl"
            self._write_lines(
                after_path,
                [json.dumps(u0), json.dumps(r1), json.dumps(u2), json.dumps(q3), json.dumps(r4), json.dumps(u5), bad_line],
            )
            store = orch._ledger.backend(str(after_path))
            expected_decisions = list(store.iter_decisions())
            with self.assertRaises(ValueError) as direct_err:
                list(store.iter_entries(strict=True, validate=True))

            with snap_mod.ledger_snapshot(str(after_path)) as snap:
                entries = list(store.iter_entries(strict=True, validate=False))
                self.assertEqual(entries, [(1, r1), (3, q3), (4, r4)])
                self.assertFalse(any(row.get("event") == "usage" for _, row in entries))
                self.assertFalse(any(row.get("event") == "usage" for _, row in snap._entries))

                with self.assertRaises(ValueError) as snap_err:
                    list(store.iter_entries(strict=True, validate=True))
                self.assertEqual(str(snap_err.exception), str(direct_err.exception))
                self.assertIn("after.jsonl line 7", str(snap_err.exception))

                self.assertEqual(list(store.iter_decisions()), expected_decisions)
                self.assertEqual(expected_decisions, [(1, r1), (4, r4)])
                self.assertIn("usage", store_mod.TELEMETRY)

            before_path = Path(tmp) / "before.jsonl"
            self._write_lines(before_path, [json.dumps(r1), bad_line, json.dumps(u0), json.dumps(r4)])
            before_store = orch._ledger.backend(str(before_path))
            with self.assertRaises(ValueError) as direct_before_err:
                list(before_store.iter_entries(strict=True, validate=True))
            with snap_mod.ledger_snapshot(str(before_path)):
                with self.assertRaises(ValueError) as snap_before_err:
                    list(before_store.iter_entries(strict=True, validate=True))
                self.assertEqual(str(snap_before_err.exception), str(direct_before_err.exception))
                self.assertIn("before.jsonl line 2", str(snap_before_err.exception))

            bad_usage_path = Path(tmp) / "bad-usage.jsonl"
            self._write_lines(
                bad_usage_path,
                [json.dumps(r1), '{"event":"usage","run_key":"broken"', json.dumps(r4)],
            )
            bad_usage_store = orch._ledger.backend(str(bad_usage_path))
            with self.assertRaises(ValueError) as direct_bad_usage_err:
                list(bad_usage_store.iter_entries(strict=True, validate=True))
            with snap_mod.ledger_snapshot(str(bad_usage_path)):
                entries = list(bad_usage_store.iter_entries(strict=True, validate=False))
                self.assertEqual(entries, [(0, r1), (2, r4)])
                with self.assertRaises(ValueError) as snap_bad_usage_err:
                    list(bad_usage_store.iter_entries(strict=True, validate=True))
                self.assertEqual(str(snap_bad_usage_err.exception), str(direct_bad_usage_err.exception))
                self.assertIn("bad-usage.jsonl line 2", str(snap_bad_usage_err.exception))

    def test_project_ledger_scope_differential_with_usage_and_blank_lines(self):
        snap_mod = orch._sibling_module("orch_ledger_snapshot")
        scope_io = orch._sibling_module("orch_identity_scope_io")
        kind_mod = orch._sibling_module("orch_gate_identity_kind")
        preflight_mod = orch._sibling_module("orch_gate_identity_preflight")
        contract = orch._sibling_module("orch_gate_contract")
        sha_b, sha_h = "a" * 40, "b" * 40
        usage_row = {"event": "usage", "run_key": "pool-a:u1", "role": "implementer"}

        for repo, domain, force_unknown_kind in (
            ("gitlab.com/org/repo", kind_mod.NumberingDomain.SPLIT, False),
            ("forge.example/team/example", kind_mod.NumberingDomain.UNKNOWN, False),
            ("github.com/org/repo", kind_mod.NumberingDomain.SHARED, False),
            ("github.com/org/repo", kind_mod.NumberingDomain.SHARED, True),
        ):
            ref = f"{repo}#42"
            d1a = preflight_mod.validate_d1a_preflight(
                contract,
                target=ref,
                response={"repo": repo, "target": ref, "base_ref": "main", "base": sha_b, "head": sha_h},
                source="adapter",
            )
            self.assertTrue(d1a.valid)
            fact = scope_io._resolve_request_identity(orch, ref, "repo", (repo,), explicit_checkout=True)
            if force_unknown_kind:
                fact = {**fact, "kind": "unknown"}
            expected_bound_d1a = domain is not kind_mod.NumberingDomain.SHARED or force_unknown_kind
            impl_row = {
                "event": "implementation",
                "repo": "repo",
                "ref": ref,
                "base": sha_b,
                "head": sha_h,
                "ref_identity": fact,
            }
            review_row = {
                "event": "review-round",
                "repo": "repo",
                "ref": ref,
                "base": sha_b,
                "head": sha_h,
                "result": "clean",
                "run_id": "rev-1",
                "ref_identity": fact,
            }
            u_line = json.dumps(usage_row)
            i_line = json.dumps(impl_row)
            r_line = json.dumps(review_row)
            variants = {
                "control": [i_line, r_line],
                "usage-prepended": [u_line, u_line, i_line, r_line],
                "usage-interleaved": [u_line, i_line, u_line, r_line, u_line],
                "usage-appended": [i_line, r_line, u_line, u_line],
                "blank-prepended": ["", "   ", i_line, r_line],
                "blank-and-usage-interleaved": ["", u_line, i_line, "", u_line, r_line, ""],
            }
            with tempfile.TemporaryDirectory() as tmp:
                def summarize(bundle):
                    return (
                        [(it.outcome, it.bound_by_d1a, it.failed_component) for it in bundle.snapshot.items],
                        len(bundle.permission_view.eligible_same),
                        bundle.permission_view.identity_clear,
                    )

                for variant, lines in variants.items():
                    with self.subTest(repo=repo, domain=domain.value, unknown=force_unknown_kind, variant=variant):
                        ledger_path = Path(tmp) / f"{variant}.jsonl"
                        self._write_lines(ledger_path, lines)
                        kwargs = dict(
                            raw_ref=ref,
                            repo_name="repo",
                            fetch_remotes=(repo,),
                            ledger_path=str(ledger_path),
                            d1a=d1a,
                            proven_domain=domain,
                            load_corrections=False,
                        )
                        direct = summarize(scope_io.project_ledger_scope(orch, **kwargs))
                        with snap_mod.ledger_snapshot(str(ledger_path)):
                            via_snap = summarize(scope_io.project_ledger_scope(orch, **kwargs))
                        self.assertEqual(via_snap, direct)
                        items, eligible_same, identity_clear = via_snap
                        self.assertEqual(
                            items,
                            [
                                (orch._sibling_module("orch_gate_identity_scope").ScopeOutcome.SAME, expected_bound_d1a, None),
                                (orch._sibling_module("orch_gate_identity_scope").ScopeOutcome.SAME, expected_bound_d1a, None),
                            ],
                        )
                        self.assertEqual(eligible_same, 2)
                        self.assertTrue(identity_clear)


class TailInvalidatesAndLandingRecheckTest(LandingAdapterFixture, unittest.TestCase):
    def _run_inproc(self, *argv):
        res = run_orch_in_process(
            str(Path(orch.__file__).with_name("orch.py")),
            *argv,
            cwd=self.root,
            env=self.env,
        )
        return res.returncode, res.stdout

    def test_tail_invalidates_event_matrix_and_negative_checks(self):
        adm = orch._sibling_module("orch_identity_admission")
        inv = adm.tail_invalidates(
            orch,
            repos=("demo", "github.com/org/demo"),
            refs=("github.com/org/demo#42", "github.com/org/demo#108"),
            nums=("42", "108"),
            aliases={"demo-old": "demo"},
            assets={"preferences": {}},
            runs=("run-target-1", "run-target-2"),
        )
        # Branch A: always-irrelevant events derived from the single named constant _TAIL_IRRELEVANT (exact 3 events)
        branch_c = frozenset(("identity-correction", "ReviewFindingAdjudicated", "scope", "plan", "capacity", "capacity-success", "instance-hold"))
        self.assertEqual(adm._TAIL_IRRELEVANT, frozenset(("usage", "gate", "quota-sample")))
        self.assertEqual(adm._TAIL_REPO_REF_OPTIONAL, frozenset(("stalled-tick", "board-nudge", "runtime-evidence")))
        self.assertEqual(len(adm._TAIL_SCOPED), 25)
        self.assertTrue(adm._TAIL_REPO_REF_OPTIONAL <= adm._TAIL_SCOPED)
        self.assertTrue(adm._TAIL_IRRELEVANT.isdisjoint(adm._TAIL_SCOPED))
        self.assertTrue(adm._TAIL_IRRELEVANT.isdisjoint(branch_c))
        self.assertTrue(adm._TAIL_SCOPED.isdisjoint(branch_c))
        for ev in sorted(adm._TAIL_IRRELEVANT):
            with self.subTest(always_irrelevant=ev):
                self.assertFalse(inv({"event": ev, "repo": "demo", "ref": "github.com/org/demo#42", "run_id": "run-target-1"}))

        # Branch B: 25 scoped governance events derived from _TAIL_SCOPED, disjoint by repo/ref/num/run -> irrelevant
        for ev in sorted(adm._TAIL_SCOPED):
            with self.subTest(scoped_disjoint_other_repo=ev):
                self.assertFalse(inv({"event": ev, "repo": "other-repo", "ref": "github.com/org/other#999", "run_id": "other-run"}))
            if ev != "retro":
                with self.subTest(scoped_disjoint_same_repo=ev):
                    self.assertFalse(inv({"event": ev, "repo": "demo", "ref": "github.com/org/demo#999", "run_id": "other-run"}))

        # REPO_REF_OPTIONAL (stalled-tick, board-nudge, runtime-evidence):
        # without ref/ref_identity/linked_issues -> irrelevant even without repo; with any of them -> full scoped checks
        for ev in sorted(adm._TAIL_REPO_REF_OPTIONAL):
            with self.subTest(repo_ref_optional=ev):
                self.assertFalse(inv({"event": ev}))
                self.assertFalse(inv({"event": ev, "repo": "demo"}))
                self.assertTrue(inv({"event": ev, "run_id": "run-target-1"}))
                self.assertTrue(inv({"event": ev, "ref": "github.com/org/other#999"}))  # missing repo when ref present
                self.assertTrue(inv({"event": ev, "repo": "demo", "ref": "github.com/org/demo#42"}))
                self.assertTrue(inv({"event": ev, "repo": "other-repo", "ref": "github.com/org/other#42"}))
                self.assertTrue(inv({"event": ev, "ref_identity": {"version": 1, "item_id": "999"}}))  # missing repo when ref_identity present
                self.assertTrue(inv({"event": ev, "linked_issues": ["github.com/org/demo#108"]}))
                self.assertFalse(inv({"event": ev, "repo": "other-repo", "ref": "github.com/org/other#999"}))

        # select/select-receipt/retro without ref in OTHER repo and disjoint run_id -> irrelevant
        for ev in ("select", "select-receipt", "retro"):
            self.assertFalse(inv({"event": ev, "repo": "other-repo", "run_id": "other-run"}))

        # Branch B relevant cases
        relevant_rows = [
            ("same_pr_complete", {"event": "complete", "repo": "demo", "ref": "github.com/org/demo#42", "run_id": "other"}),
            ("same_pr_review_round", {"event": "review-round", "repo": "demo", "ref": "github.com/org/demo#42", "run_id": "other"}),
            ("same_pr_review_cap", {"event": "review-cap", "repo": "demo", "ref": "github.com/org/demo#42"}),
            ("same_pr_self_review", {"event": "self-review", "repo": "demo", "ref": "github.com/org/demo#42"}),
            ("same_pr_select_floor", {"event": "select-floor", "repo": "demo", "ref": "github.com/org/demo#42"}),
            ("linked_issue", {"event": "review-round", "repo": "demo", "ref": "github.com/org/demo#108"}),
            ("linked_issue_field", {"event": "review-round", "repo": "other", "ref": "other#999", "linked_issues": ["github.com/org/demo#108"]}),
            ("ref_shadow_other_repo_same_num", {"event": "review-round", "repo": "other-repo", "ref": "github.com/other/repo#42"}),
            ("ref_identity_num", {"event": "review-round", "repo": "other-repo", "ref": "other#999", "ref_identity": {"version": 1, "item_id": "42"}}),
            ("moved_review_run_id", {"event": "review-round", "repo": "other-repo", "ref": "other#999", "run_id": "run-target-1"}),
            ("moved_review_worker_run", {"event": "select", "repo": "other-repo", "ref": "other#999", "worker_run": "run-target-2"}),
            ("moved_review_selection", {"event": "dispatch-check", "repo": "other-repo", "ref": "other#999", "selection": "run-target-1"}),
            ("moved_review_selection_run_id", {"event": "dispatch-check", "repo": "other-repo", "ref": "other#999", "selection_run_id": "run-target-2"}),
            ("moved_review_resolves", {"event": "review-round", "repo": "other-repo", "ref": "other#999", "resolves": ["run-target-1"]}),
            ("retro_same_repo", {"event": "retro", "repo": "demo", "ref": "github.com/org/demo#999"}),
            ("retro_same_repo_alias", {"event": "retro", "repo": "demo-old", "ref": "other#999"}),
            ("select_missing_ref_same_repo", {"event": "select", "repo": "demo", "run_id": "other"}),
            ("missing_repo", {"event": "review-round", "ref": "other#999"}),
            ("missing_ref", {"event": "review-round", "repo": "other-repo"}),
            ("non_str_ref", {"event": "review-round", "repo": "other-repo", "ref": 999}),
            ("non_str_ref_optional", {"event": "stalled-tick", "ref": 999}),
            ("non_str_ref_select", {"event": "select", "repo": "other-repo", "ref": 999}),
            ("bad_ref_identity", {"event": "review-round", "repo": "other-repo", "ref": "other#999", "ref_identity": "bad"}),
            ("bad_linked_issues", {"event": "review-round", "repo": "other-repo", "ref": "other#999", "linked_issues": "bad"}),
            ("same_repo_local_kind", {"event": "review-round", "repo": "demo", "ref": "github.com/org/demo#999", "ref_identity": {"version": 1, "kind": "local", "namespace": "demo", "local_id": "PR-999"}}),
            ("same_repo_item_7", {"event": "review-round", "repo": "demo", "ref": "item-7"}),
            ("ref_identity_same_namespace", {"event": "review-round", "repo": "other-repo", "ref": "feat/x", "ref_identity": {"version": 1, "kind": "local", "namespace": "demo-old", "local_id": "feat/x"}}),
        ]
        for label, row in relevant_rows:
            with self.subTest(relevant=label):
                self.assertTrue(inv(row))

        # Same-repo fail-closed rules: missing ref, empty-string ref, and ambiguous/non-numeric local refs (both directions)
        for ev in ("select", "select-receipt", "retro", "review-round", "complete"):
            with self.subTest(same_repo_no_ref=ev):
                self.assertTrue(inv({"event": ev, "repo": "demo", "run_id": "other"}))
                self.assertTrue(inv({"event": ev, "repo": "demo-old", "run_id": "other"}))
            with self.subTest(same_repo_empty_ref=ev):
                self.assertTrue(inv({"event": ev, "repo": "demo", "ref": "", "run_id": "other"}))
                self.assertTrue(inv({"event": ev, "repo": "demo-old", "ref": "   ", "run_id": "other"}))
        for ev in ("review-round", "complete", "dispatch-check", "review-cap", "implementation"):
            with self.subTest(other_repo_missing_ref=ev):
                self.assertTrue(inv({"event": ev, "repo": "other-repo", "run_id": "other"}))
                self.assertTrue(inv({"event": ev, "repo": "other-repo", "ref": "", "run_id": "other"}))

        # Ambiguous local refs in same repo (prefix-overlap feat/x vs feat/x2 both ways, and non-numeric local refs)
        inv_fx2 = adm.tail_invalidates(
            orch, repos=("demo",), refs=("feat/x2",), nums=("2",), aliases={"demo-old": "demo"}, assets={}, runs=(),
        )
        inv_fx = adm.tail_invalidates(
            orch, repos=("demo",), refs=("feat/x",), nums=(), aliases={"demo-old": "demo"}, assets={}, runs=(),
        )
        self.assertTrue(inv_fx2({"event": "review-round", "repo": "demo", "ref": "feat/x"}))
        self.assertTrue(inv_fx2({"event": "review-round", "repo": "demo-old", "ref": "feat/x"}))
        self.assertTrue(inv_fx({"event": "review-round", "repo": "demo", "ref": "feat/x2"}))
        self.assertTrue(inv_fx({"event": "review-round", "repo": "demo-old", "ref": "feat/x2"}))
        self.assertTrue(inv_fx({"event": "review-round", "repo": "demo-old", "ref": "feature-y"}))
        self.assertTrue(inv_fx({"event": "review-round", "repo": "demo", "ref": "github.com/org/demo#999"}))
        self.assertTrue(inv({"event": "review-round", "repo": "demo", "ref": "feat/x"}))
        self.assertTrue(inv({"event": "review-round", "repo": "demo-old", "ref": "feat/x2"}))
        self.assertFalse(inv_fx({"event": "review-round", "repo": "other-repo", "ref": "feature-y"}))
        inv_ref_only = adm.tail_invalidates(
            orch, repos=("demo",), refs=("github.com/org/demo#42", "github.com/org/demo#55"), nums=("42",), aliases={"demo-old": "demo"}, assets={}, runs=(),
        )
        self.assertTrue(inv_ref_only({"event": "review-round", "repo": "demo-old", "ref": "github.com/org/demo#55"}))

        # Unambiguous numeric items vs ambiguous/local items in same repo (#2 vs #20, #2 vs #2 variants, item-7 vs #2 both ways)
        inv_num2 = adm.tail_invalidates(
            orch, repos=("demo",), refs=("#2",), nums=("2",), aliases={"demo-old": "demo"}, assets={}, runs=(),
        )
        inv_item7 = adm.tail_invalidates(
            orch, repos=("demo",), refs=("item-7",), nums=("7",), aliases={"demo-old": "demo"}, assets={}, runs=(),
        )
        self.assertFalse(inv_num2({"event": "review-round", "repo": "demo", "ref": "#20"}))
        self.assertFalse(inv_num2({"event": "review-round", "repo": "demo-old", "ref": "github.com/org/demo#20"}))
        for same_two in ("#2", "2", "002", "PR-2", "github.com/org/demo#2", "https://github.com/org/demo/pull/2"):
            with self.subTest(same_two=same_two):
                self.assertTrue(inv_num2({"event": "review-round", "repo": "demo", "ref": same_two}))
        self.assertTrue(inv_num2({"event": "review-round", "repo": "demo", "ref": "item-7"}))
        self.assertTrue(inv_item7({"event": "review-round", "repo": "demo", "ref": "#2"}))
        self.assertTrue(inv_num2({"event": "review-round", "repo": "demo", "ref": "feat/x2"}))

        # Branch C: globals, capacity*, unknown/missing/unhashable event -> relevant
        for ev in (*sorted(branch_c), "future-event", None, 123, []):
            with self.subTest(branch_c=ev):
                self.assertTrue(inv({"event": ev, "repo": "other-repo", "ref": "other#999"}))

        # repo_transfers configured -> Branch B fails closed (Branch A still irrelevant)
        inv_transfers = adm.tail_invalidates(
            orch, repos=("demo",), refs=("github.com/org/demo#42",), nums=("42",), aliases={},
            assets={"preferences": {"review": {"repo_transfers": {"github.com/a/b": "github.com/c/d"}}}}, runs=(),
        )
        self.assertFalse(inv_transfers({"event": "usage"}))
        self.assertTrue(inv_transfers({"event": "review-round", "repo": "other", "ref": "other#999"}))

    def test_land_check_preloads_outside_lock_and_skips_revalidation_on_irrelevant_tail(self):
        landing_base = orch._sibling_module("orch_landing_base")
        snap_mod = orch._sibling_module("orch_ledger_snapshot")
        cap_mod = orch._sibling_module("orch_review_cap")
        store = orch._ledger.backend(str(self.ledger))

        # 1. Preload happens before reviews_lock; irrelevant append before lock does 0 rescans
        events = []
        orig_ensure = snap_mod.LedgerSnapshot.ensure_loaded
        orig_lock = landing_base.reviews_lock

        def tracked_ensure(snap_self, st):
            was_loaded = snap_self._loaded
            orig_ensure(snap_self, st)
            if not was_loaded:
                events.append("loaded")

        from contextlib import contextmanager

        @contextmanager
        def tracked_lock(*args, **kwargs):
            with self.ledger.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"event": "usage", "run_key": "pre-lock-u1"}) + "\n")
                fh.write(json.dumps({"event": "complete", "repo": "other-repo", "ref": "other#9999", "run_id": "other-r"}) + "\n")
            events.append("lock-enter")
            with orig_lock(*args, **kwargs):
                yield
            events.append("lock-exit")

        with mock.patch.object(snap_mod.LedgerSnapshot, "ensure_loaded", tracked_ensure), \
                mock.patch.object(landing_base, "reviews_lock", tracked_lock):
            rc, out = self._run_inproc(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                "--base", self.base, "--head", self.head, "--ledger", str(self.ledger),
                "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"], "--catalog", str(self.catalog),
            )
        self.assertEqual(rc, 0, out)
        self.assertEqual(events, ["loaded", "lock-enter", "lock-exit"])

        # 2. Differential check: interleaved irrelevant rows give identical verdict as quiet ledger
        quiet_ledger = self.root / "quiet.jsonl"
        noisy_ledger = self.root / "noisy.jsonl"
        base_bytes = self.ledger.read_bytes()
        quiet_ledger.write_bytes(base_bytes)
        noisy_ledger.write_bytes(
            base_bytes
            + (json.dumps({"event": "gate", "gate": "land-check"}) + "\n").encode()
            + (json.dumps({"event": "stalled-tick", "classification": "stalled"}) + "\n").encode()
            + (json.dumps({"event": "review-round", "repo": "other-repo", "ref": "github.com/other/repo#8888", "run_id": "oth-1", "result": "findings"}) + "\n").encode()
            + (json.dumps({"event": "select", "repo": "other-repo", "ref": "github.com/other/repo#8888", "run_id": "oth-2"}) + "\n").encode()
            + (json.dumps({"event": "complete", "repo": "other-repo", "ref": "github.com/other/repo#8888", "run_id": "oth-3"}) + "\n").encode()
        )
        rc_q, out_q = self._run_inproc(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--base", self.base, "--head", self.head, "--ledger", str(quiet_ledger),
            "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"], "--catalog", str(self.catalog),
        )
        rc_n, out_n = self._run_inproc(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--base", self.base, "--head", self.head, "--ledger", str(noisy_ledger),
            "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"], "--catalog", str(self.catalog),
        )
        self.assertEqual((rc_n, out_n), (rc_q, out_q))

        # 3. recheck_ledger_before_execution: irrelevant -> 0 revalidations, advances cursors; relevant -> releases lock before reload
        adm = orch._sibling_module("orch_identity_admission")
        inv = adm.tail_invalidates(
            orch, repos=("demo",), refs=(self.ref,), nums=("12",), aliases={}, assets={}, runs=("r-seen",),
        )
        with snap_mod.ledger_snapshot(str(self.ledger)) as snap:
            snap.ensure_loaded(store)
            rev0 = snap._revision
            revals, stables = [], []
            ns = __import__("argparse").Namespace(
                _landing_evidence_revision=rev0,
                _landing_invalidates=inv,
                _revalidate_ledger_decision=lambda: revals.append(1) or None,
            )
            with self.ledger.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"event": "usage", "run_key": "u-recheck"}) + "\n")
                fh.write(json.dumps({"event": "dispatch-check", "repo": "other-repo", "ref": "other#7777", "run_id": "d-1"}) + "\n")
            self.assertIsNone(landing_base.recheck_ledger_before_execution(
                orch, ns, str(self.ledger), on_stable=lambda: stables.append(ns._landing_evidence_revision),
            ))
            self.assertEqual(revals, [])
            self.assertEqual(len(stables), 1)
            self.assertEqual(snap._revision, landing_base.ledger_revision(store))
            self.assertEqual(ns._landing_evidence_revision, snap._revision)

            # Relevant write: lock MUST be released BEFORE ensure_loaded and _revalidate_ledger_decision run
            lock_held = [False]
            orig_bounded = landing_base.bounded_file_lock
            reload_lock_states = []

            @contextmanager
            def spy_bounded(*args, **kwargs):
                with orig_bounded(*args, **kwargs):
                    lock_held[0] = True
                    try:
                        yield
                    finally:
                        lock_held[0] = False

            def spy_ensure(snap_self, st):
                reload_lock_states.append(("ensure_loaded", lock_held[0]))
                return orig_ensure(snap_self, st)

            def spy_reval():
                reload_lock_states.append(("revalidate", lock_held[0]))
                return 3

            with self.ledger.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"event": "complete", "repo": "demo", "ref": self.ref, "run_id": "r-new"}) + "\n")
            ns._revalidate_ledger_decision = spy_reval
            with mock.patch.object(landing_base, "bounded_file_lock", spy_bounded), \
                    mock.patch.object(snap_mod.LedgerSnapshot, "ensure_loaded", spy_ensure):
                rc_rel = landing_base.recheck_ledger_before_execution(orch, ns, str(self.ledger), on_stable=lambda: stables.append("bad"))
            self.assertEqual(rc_rel, 3)
            self.assertEqual(reload_lock_states, [("ensure_loaded", False), ("revalidate", False)])
            self.assertEqual(len(stables), 1)  # on_stable did NOT run on relevant hold

        # 4. refresh_locked_scope advances state.effects["revision"] in-place on unaffected ledger append, invalidates on relevant or asset change
        router = orch._sibling_module("orch_identity_shadow_router")
        adm_mod = orch._sibling_module("orch_identity_admission")
        assets_p = self.env["AGENT_ORCHESTRATION_ASSETS"]
        with orch._refs.change_input(orch, __import__("argparse").Namespace(
            cmd="land-check", ref=self.ref, repo=str(self.checkout), repo_dir=None, ledger=str(self.ledger), assets=assets_p, catalog=str(self.catalog),
        )):
            router.configure_context(orch, repo_dir=str(self.checkout), assets_path=assets_p, ledger_path=str(self.ledger))
            bundle = router.ensure_bundle(orch, reader="landing_repo_identity", path=str(self.ledger), repo="demo", repo_dir=str(self.checkout), assets_path=assets_p)
            self.assertIsNotNone(bundle)
            state = router._active_state(orch)
            with self.ledger.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"event": "usage", "run_key": "rls-u1"}) + "\n")
            self.assertFalse(cap_mod.refresh_locked_scope(orch, inv))
            self.assertIs(state.bundle, bundle)
            self.assertEqual(state.effects["revision"][3], adm_mod.revision(orch, str(self.ledger), str(self.checkout), assets_p))
            # Relevant append invalidates bundle
            with self.ledger.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"event": "review-cap", "repo": "demo", "ref": self.ref, "decision": "ask"}) + "\n")
            self.assertTrue(cap_mod.refresh_locked_scope(orch, inv))
            self.assertIsNone(state.bundle)

        # 5. Differential verdict check on findings-held and cap-held ledgers (with vs without interleaved irrelevant rows)
        base_rows = [json.loads(line) for line in base_bytes.decode("utf-8").splitlines() if line.strip()]
        seed_rev = next(r for r in base_rows if r.get("event") == "review-round")
        findings_row = json.dumps({
            **seed_rev, "run_id": "rev-block-1", "result": "findings", "evidence": ["unit:failed"],
        }) + "\n"
        cap_row = json.dumps({
            "event": "review-cap", "repo": seed_rev["repo"], "ref": self.ref, "decision": "ask",
            **({"ref_identity": seed_rev["ref_identity"]} if "ref_identity" in seed_rev else {}),
        }) + "\n"
        for label, extra in (("findings", findings_row), ("cap", cap_row)):
            with self.subTest(differential=label):
                diff_ledger = self.root / f"diff-{label}.jsonl"
                diff_ledger.write_bytes(base_bytes + extra.encode())
                rc_fq, out_fq = self._run_inproc(
                    "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                    "--base", self.base, "--head", self.head, "--ledger", str(diff_ledger),
                    "--assets", assets_p, "--catalog", str(self.catalog),
                )
                diff_ledger.write_bytes(
                    base_bytes
                    + (json.dumps({"event": "board-nudge", "reason": "idle"}) + "\n").encode()
                    + extra.encode()
                    + (json.dumps({"event": "select-receipt", "repo": "other-repo", "ref": "other#7777", "run_id": "s-oth"}) + "\n").encode()
                )
                rc_fn, out_fn = self._run_inproc(
                    "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                    "--base", self.base, "--head", self.head, "--ledger", str(diff_ledger),
                    "--assets", assets_p, "--catalog", str(self.catalog),
                )
                self.assertEqual(rc_fq, 3)
                self.assertEqual((rc_fn, out_fn), (rc_fq, out_fq))

    def test_live_adapter_d1a_shorthand_ref_physical_positions_with_interleaved_irrelevant_rows(self):
        """Live adapter + D1a + HOST/PATH#N on separate-numbering forge: irrelevant appends during verification keep identical rc/receipt."""
        self.assertEqual(self.ref, "forge.example/team/example#7")
        assets_p = self.env["AGENT_ORCHESTRATION_ASSETS"]
        base_bytes = self.ledger.read_bytes()
        clean_ledger = self.root / "d1a-clean.jsonl"
        interleaved_ledger = self.root / "d1a-interleaved.jsonl"
        clean_receipt = self.root / "d1a-clean.receipt.json"
        interleaved_receipt = self.root / "d1a-interleaved.receipt.json"
        clean_ledger.write_bytes(base_bytes)
        interleaved_ledger.write_bytes(base_bytes)

        rc_clean, out_clean = self._run_inproc(
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--adapter", str(self.adapter), "--target", self.ref, "--write-receipt", str(clean_receipt),
            "--ledger", str(clean_ledger), "--assets", assets_p, "--catalog", str(self.catalog),
        )
        self.assertEqual(rc_clean, 0, out_clean)

        landing_base = orch._sibling_module("orch_landing_base")
        orig_lock = landing_base.reviews_lock
        orig_recheck = landing_base.recheck_ledger_before_execution
        appended = []
        from contextlib import contextmanager

        @contextmanager
        def append_before_lock(*args, **kwargs):
            if not appended:
                appended.append(1)
                with interleaved_ledger.open("ab") as fh:
                    fh.write(
                        (json.dumps({"event": "usage", "run_key": "d1a-u1"}) + "\n").encode()
                        + b"\n\n"
                        + (json.dumps({"event": "review-round", "repo": "other-repo", "ref": "forge.example/other/repo#99", "run_id": "oth-99", "result": "clean"}) + "\n").encode()
                    )
            with orig_lock(*args, **kwargs):
                yield

        def append_before_recheck(core, a, lpath, **kwargs):
            with interleaved_ledger.open("ab") as fh:
                fh.write(
                    (json.dumps({"event": "usage", "run_key": "d1a-u2"}) + "\n").encode()
                    + b"\n"
                    + (json.dumps({"event": "complete", "repo": "other-repo", "ref": "forge.example/other/repo#99", "run_id": "oth-99"}) + "\n").encode()
                )
            return orig_recheck(core, a, lpath, **kwargs)

        with mock.patch.object(landing_base, "reviews_lock", append_before_lock), \
                mock.patch.object(landing_base, "recheck_ledger_before_execution", append_before_recheck):
            rc_int, out_int = self._run_inproc(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                "--adapter", str(self.adapter), "--target", self.ref, "--write-receipt", str(interleaved_receipt),
                "--ledger", str(interleaved_ledger), "--assets", assets_p, "--catalog", str(self.catalog),
            )
            rc_exec, out_exec = self._run_inproc(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                "--adapter", str(self.adapter), "--target", self.ref, "--receipt", str(interleaved_receipt),
                "--operation", "merge", "--ledger", str(interleaved_ledger), "--assets", assets_p, "--catalog", str(self.catalog),
            )
        self.assertEqual(rc_int, rc_clean, out_int)
        self.assertEqual(rc_exec, 0, out_exec)
        r_clean = json.loads(clean_receipt.read_text(encoding="utf-8"))
        r_int = json.loads(interleaved_receipt.read_text(encoding="utf-8"))
        for k in ("decision", "target", "base", "head", "base_tip"):
            self.assertEqual(r_int.get(k), r_clean.get(k))


if __name__ == "__main__":
    unittest.main()
