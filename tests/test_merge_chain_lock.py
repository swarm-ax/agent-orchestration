"""The merge-review-chain append waits for the reviews lock the other landing commands hold."""

import json
import os
import select
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from tests._isolation import PROCESS_HANG_TIMEOUT, isolate_module
from tests._landing_lock_holder import SCRIPTS, _HOLD
from unittest import mock
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._orch_test_support import orch, run_orch_in_process

setUpModule = isolate_module
_CHAIN = """import contextlib, sys
sys.path.insert(0, sys.argv[1])
from types import SimpleNamespace
import orch
real = orch._sqlite_lock

@contextlib.contextmanager
def spy(path, *, blocking=True):
    with real(path, blocking=blocking) as got:
        if got is False:
            print("waiting", flush=True)
        yield got

orch._sqlite_lock = spy
base = orch._sibling_module("orch_landing_base")
policy = SimpleNamespace(ledger_path=sys.argv[2], ref="r", repo="demo", now=orch.get_now(None))
evidence = SimpleNamespace(chain={"merges": ["abc"]}, head="h")
decision = SimpleNamespace(attempt=None)
a = SimpleNamespace(_landing_evidence_revision=None)
gate = SimpleNamespace(defer_reminder=lambda *args: None)
base.append_merge_chain_checked(orch, a, policy, gate, decision, evidence)
print("done", flush=True)
"""


class Holder:
    def __init__(self, lock):
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-B", "-c", _HOLD, str(SCRIPTS), lock],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.process.stdout.readline()

    def release(self):
        self.process.stdin.close()
        self.process.wait()


class MergeChainLock(unittest.TestCase):
    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, self.root)
        self.ledger = os.path.join(self.root, "ledger.jsonl")
        self.holders = []
        self.addCleanup(lambda: [holder.release() for holder in self.holders if holder.process.poll() is None])

    def hold(self, lock):
        holder = Holder(lock)
        self.holders.append(holder)
        return holder

    def test_the_merge_chain_append_waits_for_the_reviews_lock_holder_and_then_appends_one_row(self):
        lock = orch._sibling_module("orch_landing_base").reviews_lock_path(self.ledger)
        Path(self.ledger).write_text("", encoding="utf-8")
        holder = self.hold(lock)
        child = subprocess.Popen([sys.executable, "-I", "-B", "-c", _CHAIN, str(SCRIPTS), self.ledger],
                                 stdout=subprocess.PIPE, text=True)
        self.addCleanup(child.kill)
        ready, _, _ = select.select([child.stdout], [], [], PROCESS_HANG_TIMEOUT)
        self.assertTrue(ready and child.stdout.readline() == "waiting\n", "the append never found the reviews lock busy")
        self.assertEqual(Path(self.ledger).read_text(encoding="utf-8"), "", "the append wrote while the lock was held")
        holder.release()
        rest = child.communicate(timeout=PROCESS_HANG_TIMEOUT)[0].splitlines()  # the child reports "waiting" on every busy attempt
        self.assertEqual(rest[-1:], ["done"])
        self.assertEqual(set(rest[:-1]) - {"waiting"}, set())
        rows = [json.loads(line) for line in Path(self.ledger).read_text(encoding="utf-8").splitlines()]
        self.assertEqual([row["event"] for row in rows], ["merge-review-chain"])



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
        leading = (
            (json.dumps({"event": "usage", "run_key": "d1a-lead-1"}) + "\n").encode()
            + b"\n\n"
            + (json.dumps({"event": "usage", "run_key": "d1a-lead-2"}) + "\n").encode()
        )
        interleaved_ledger.write_bytes(leading + base_bytes)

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
