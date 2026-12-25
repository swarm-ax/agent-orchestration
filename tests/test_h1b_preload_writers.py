"""Tests for H1b: pre-lock snapshot preload and fail-closed tail check in review-round and select."""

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


class H1bPreloadWritersTest(LandingAdapterFixture, unittest.TestCase):
    def _run_inproc(self, *argv):
        res = run_orch_in_process(ORCH, *argv, cwd=self.root, env=self.env)
        return res.returncode, res.stdout, res.stderr

    def _irrelevant_payload(self, tag):
        return (
            json.dumps({"event": "usage", "run_key": f"u-{tag}"}) + "\n"
            + json.dumps({"event": "gate", "gate": "select"}) + "\n"
            + json.dumps({"event": "quota-sample", "provider": "pool-a", "remaining": 90}) + "\n"
            + json.dumps({"event": "stalled-tick", "classification": "idle"}) + "\n"
            + json.dumps({"event": "board-nudge", "kind": "ping"}) + "\n"
            + json.dumps({"event": "runtime-evidence", "note": "ok"}) + "\n"
            + json.dumps({"event": "complete", "repo": "other-repo", "ref": "other#9999", "run_id": f"oth-{tag}"}) + "\n"
            + json.dumps({"event": "review-round", "repo": "other-repo", "ref": "other#9999", "run_id": f"oth-r-{tag}", "result": "clean"}) + "\n"
        ).encode("utf-8")

    def _run_with_lock_mutation(self, ledger_path: Path, mutate, argv):
        snap_mod = orch._sibling_module("orch_ledger_snapshot")
        store_mod = orch._sibling_module("orch_store")
        hist_mod = orch._sibling_module("orch_selection_history")
        router_mod = orch._sibling_module("orch_identity_shadow_router")
        orig_lock = orch._reviews_lock
        orig_ensure = snap_mod.LedgerSnapshot.ensure_loaded
        orig_lines = store_mod.JsonlStore.lines
        orig_ranking = hist_mod.ranking_rows
        orig_bundle = router_mod.ensure_bundle
        events = []
        in_lock = [False]
        counts = {"snap": 0, "lines": 0, "ranking": 0, "bundle_builds": 0}

        def spy_ensure(snap_self, store):
            was = snap_self._loaded
            orig_ensure(snap_self, store)
            if not was:
                events.append("loaded-in-lock" if in_lock[0] else "loaded-pre-lock")
                if in_lock[0]:
                    counts["snap"] += 1

        def spy_lines(store_self):
            if in_lock[0]:
                counts["lines"] += 1
            return orig_lines(store_self)

        def spy_ranking(*args, **kwargs):
            if in_lock[0]:
                counts["ranking"] += 1
            return orig_ranking(*args, **kwargs)

        def spy_bundle(*args, **kwargs):
            state = router_mod._active_state(orch)
            had = bool(state and state.bundle is not None)
            res = orig_bundle(*args, **kwargs)
            if not had and res is not None and in_lock[0]:
                counts["bundle_builds"] += 1
            return res

        @contextmanager
        def spy_lock(p):
            if mutate:
                mutate(ledger_path)
            events.append("lock-enter")
            in_lock[0] = True
            try:
                with orig_lock(p):
                    yield
            finally:
                in_lock[0] = False
                events.append("lock-exit")

        with mock.patch.object(orch, "_reviews_lock", spy_lock), \
                mock.patch.object(snap_mod.LedgerSnapshot, "ensure_loaded", spy_ensure), \
                mock.patch.object(store_mod.JsonlStore, "lines", spy_lines), \
                mock.patch.object(hist_mod, "ranking_rows", spy_ranking), \
                mock.patch.object(router_mod, "ensure_bundle", spy_bundle):
            rc, out, err = self._run_inproc(*argv)
        return rc, out, err, events, counts

    def _append_mutator(self, payload: bytes):
        if not payload:
            return None

        def _do(p: Path):
            with p.open("ab") as fh:
                fh.write(payload)

        return _do

    def _rotate_mutator(self):
        def _do(p: Path):
            archive = p.with_name(p.name + ".archive-0000000000000001")
            p.rename(archive)
            p.write_bytes(b'{"event":"usage","run_key":"rot-1"}\n')

        return _do

    def _decision_line(self, text: str):
        lines = [line for line in text.splitlines() if line.strip()]
        return lines[-1] if lines else ""

    def test_review_round_preloads_outside_lock_skips_irrelevant_and_reloads_on_relevant_or_physical(self):
        assets_p = self.env["AGENT_ORCHESTRATION_ASSETS"]
        base_bytes = self.ledger.read_bytes()

        def rr_argv(lpath, run_id="h1b-rr-1", ref=self.ref):
            return (
                "review-round", "--repo-dir", str(self.checkout), "--ref", ref,
                "--run-id", run_id, "--result", "clean", "--evidence", "unit:passed",
                "--base", self.base, "--head", self.head,
                "--reviewer", "pool-b:engine-b@high", "--implementer", "engine-a",
                "--ledger", str(lpath), "--assets", assets_p, "--catalog", str(self.catalog),
                "--now", NOW,
            )

        q_led, i_led = self.root / "rr-q.jsonl", self.root / "rr-i.jsonl"
        q_led.write_bytes(base_bytes)
        i_led.write_bytes(base_bytes)
        rc_q, out_q, err_q, ev_q, cnt_q = self._run_with_lock_mutation(q_led, None, rr_argv(q_led))
        rc_i, out_i, err_i, ev_i, cnt_i = self._run_with_lock_mutation(i_led, self._append_mutator(self._irrelevant_payload("rr")), rr_argv(i_led))
        self.assertEqual(rc_q, 0, out_q + err_q)
        self.assertEqual((rc_i, out_i, err_i), (rc_q, out_q, err_q))
        self.assertEqual((cnt_q["snap"], cnt_q["lines"]), (0, 0), f"quiet review-round scanned in lock: {cnt_q} {ev_q}")
        self.assertEqual((cnt_i["snap"], cnt_i["lines"]), (0, 0), f"irrelevant append scanned in lock: {cnt_i} {ev_i}")
        self.assertIn("loaded-pre-lock", ev_i)
        q_row = [json.loads(l) for l in q_led.read_text().splitlines() if l.strip()][-1]
        i_row = [json.loads(l) for l in i_led.read_text().splitlines() if l.strip()][-1]
        for k in ("event", "repo", "ref", "run_id", "result", "base", "head"):
            self.assertEqual(i_row.get(k), q_row.get(k))

        seed_rev = next(json.loads(l) for l in base_bytes.decode().splitlines() if l.strip() and json.loads(l).get("event") == "review-round")
        relevant_cases = [
            ("dup_run_conflict", self._append_mutator(json.dumps({**seed_rev, "run_id": "h1b-rr-rel", "result": "findings", "evidence": ["unit:fail"]}).encode() + b"\n"), 1),
            ("same_pr_cap", self._append_mutator(json.dumps({"event": "review-cap", "repo": seed_rev["repo"], "ref": self.ref, "decision": "ask", **({"ref_identity": seed_rev["ref_identity"]} if "ref_identity" in seed_rev else {})}).encode() + b"\n"), 1),
            ("stalled_tick_with_ref", self._append_mutator(json.dumps({"event": "stalled-tick", "repo": seed_rev["repo"], "ref": self.ref}).encode() + b"\n"), 0),
            ("ref_shadow_other_repo", self._append_mutator(json.dumps({"event": "review-round", "repo": "other-repo", "ref": "other#7", "run_id": "sh-1", "result": "clean"}).encode() + b"\n"), 0),
            ("parent_witness", self._append_mutator(json.dumps({"event": "review-round", "repo": "other-repo", "ref": "other#999", "parent_row_id": "p-1", "run_id": "par-rr", "result": "clean"}).encode() + b"\n"), 0),
            ("percent_escape", self._append_mutator(json.dumps({"event": "review-round", "repo": "other-repo", "ref": "other%237", "run_id": "pct-rr", "result": "clean"}).encode() + b"\n"), 0),
            ("identity_correction", self._append_mutator(json.dumps({"event": "identity-correction", "repo": "other-repo"}).encode() + b"\n"), 0),
            ("adjudication", self._append_mutator(json.dumps({"event": "ReviewFindingAdjudicated", "repo": "other-repo"}).encode() + b"\n"), 0),
            ("unknown_event", self._append_mutator(json.dumps({"event": "future-x", "repo": "other-repo", "ref": "other#999"}).encode() + b"\n"), 0),
            ("rotation", self._rotate_mutator(), 0),
            ("malformed_json", self._append_mutator(b"{bad json\n"), 1),
            ("non_object_json", self._append_mutator(b"[1,2]\n"), 1),
            ("cr_in_delta", self._append_mutator(b'{"event":"usage"}\r\n'), 0),
            ("missing_trailing_nl", self._append_mutator(b'{"event":"usage"}'), 0),
            ("over_256kib", self._append_mutator((b'{"event":"usage","pad":"' + b"x" * 1000 + b'"}\n') * 270), 0),
        ]
        for label, mut, expect_rc in relevant_cases:
            with self.subTest(rr_relevant=label):
                led = self.root / f"rr-rel-{label}.jsonl"
                led.write_bytes(base_bytes)
                rc_r, out_r, err_r, ev_r, cnt_r = self._run_with_lock_mutation(led, mut, rr_argv(led, run_id="h1b-rr-rel"))
                self.assertEqual(rc_r, expect_rc, f"{label}: {out_r}{err_r}")
                self.assertGreaterEqual(cnt_r["snap"], 1, f"{label}: expected locked reload, got {cnt_r} {ev_r}")
                if label in ("malformed_json", "non_object_json"):
                    self.assertIn("repair malformed review ledger row", out_r)

        loc_led = self.root / "rr-local-cross.jsonl"
        loc_led.write_bytes(b"")
        rc_s, out_s, err_s = self._run_inproc(
            "scope", "--repo", str(self.checkout), "--base", self.base, "--ref", "feat/x",
            "--author", "pool-a:engine-a@high", "--author-role", "orchestrator",
            "--ledger", str(loc_led), "--assets", assets_p, "--catalog", str(self.catalog),
        )
        self.assertEqual(rc_s, 0, out_s + err_s)
        loc_base = loc_led.read_bytes()
        cross_local = (json.dumps({"event": "review-round", "repo": "other-repo", "ref": "feat/x2", "run_id": "oth-loc", "result": "findings", "ts": NOW}) + "\n").encode("utf-8")
        loc_led.write_bytes(loc_base + cross_local)
        rc_f, out_f, err_f = self._run_inproc(*rr_argv(loc_led, run_id="h1b-rr-loc", ref="feat/x"))
        loc_led.write_bytes(loc_base)
        rc_r, out_r, err_r, ev_r, cnt_r = self._run_with_lock_mutation(loc_led, self._append_mutator(cross_local), rr_argv(loc_led, run_id="h1b-rr-loc", ref="feat/x"))
        self.assertEqual((rc_r, self._decision_line(out_r), err_r), (rc_f, self._decision_line(out_f), err_f))
        self.assertGreaterEqual(cnt_r["snap"], 1, f"cross-repo local ref substring did not reload: {cnt_r} {ev_r}")

    def test_select_preloads_outside_lock_skips_irrelevant_and_reloads_on_relevant_or_physical(self):
        assets_p = self.env["AGENT_ORCHESTRATION_ASSETS"]
        base_bytes = self.ledger.read_bytes()

        def sel_argv(lpath, run_id="h1b-sel-1", ref=self.ref):
            return (
                "select", "--repo-dir", str(self.checkout), "--ref", ref, "--run-id", run_id,
                "--complexity", "hard", "--risk", "medium",
                "--available", "pool-a:engine-a,pool-b:engine-b",
                "--ledger", str(lpath), "--assets", assets_p, "--catalog", str(self.catalog),
                "--now", NOW,
            )

        q_led, i_led = self.root / "sel-q.jsonl", self.root / "sel-i.jsonl"
        q_led.write_bytes(base_bytes)
        i_led.write_bytes(base_bytes)
        rc_q, out_q, err_q, ev_q, cnt_q = self._run_with_lock_mutation(q_led, None, sel_argv(q_led))
        rc_i, out_i, err_i, ev_i, cnt_i = self._run_with_lock_mutation(i_led, self._append_mutator(self._irrelevant_payload("sel")), sel_argv(i_led))
        self.assertEqual(rc_q, 0, out_q + err_q)
        self.assertEqual((rc_i, out_i, err_i), (rc_q, out_q, err_q))
        self.assertEqual((cnt_q["snap"], cnt_q["lines"], cnt_q["ranking"], cnt_q["bundle_builds"]), (0, 0, 0, 0), f"quiet select scanned in lock: {cnt_q} {ev_q}")
        self.assertEqual((cnt_i["snap"], cnt_i["lines"], cnt_i["ranking"], cnt_i["bundle_builds"]), (0, 0, 0, 0), f"irrelevant append scanned in lock: {cnt_i} {ev_i}")
        self.assertIn("loaded-pre-lock", ev_i)
        q_row = [json.loads(l) for l in q_led.read_text().splitlines() if l.strip() and json.loads(l).get("event") == "select-receipt"][-1]
        i_row = [json.loads(l) for l in i_led.read_text().splitlines() if l.strip() and json.loads(l).get("event") == "select-receipt"][-1]
        for k in ("event", "repo", "ref", "run_id", "role", "rung"):
            self.assertEqual(i_row.get(k), q_row.get(k))

        seed_rev = next(json.loads(l) for l in base_bytes.decode().splitlines() if l.strip() and json.loads(l).get("event") == "review-round")
        relevant_cases = [
            ("dup_run_id", self._append_mutator(json.dumps({"event": "select-receipt", "repo": "other-repo", "ref": "other#999", "run_id": "h1b-sel-rel"}).encode() + b"\n"), 1),
            ("same_pr_cap", self._append_mutator(json.dumps({"event": "review-cap", "repo": seed_rev["repo"], "ref": self.ref, "decision": "ask", **({"ref_identity": seed_rev["ref_identity"]} if "ref_identity" in seed_rev else {})}).encode() + b"\n"), 3),
            ("retro_same_repo", self._append_mutator(json.dumps({"event": "retro", "repo": seed_rev["repo"], "ref": "other#999"}).encode() + b"\n"), 0),
            ("stalled_tick_with_ref", self._append_mutator(json.dumps({"event": "stalled-tick", "repo": seed_rev["repo"], "ref": self.ref}).encode() + b"\n"), 0),
            ("ref_shadow_other_repo", self._append_mutator(json.dumps({"event": "review-round", "repo": "other-repo", "ref": "other#7", "run_id": "sh-sel", "result": "clean"}).encode() + b"\n"), 0),
            ("parent_witness", self._append_mutator(json.dumps({"event": "review-round", "repo": "other-repo", "ref": "other#999", "amendment_of": "d-1", "run_id": "par-sel", "result": "clean"}).encode() + b"\n"), 0),
            ("percent_escape", self._append_mutator(json.dumps({"event": "review-round", "repo": "other-repo", "ref": "other%237", "run_id": "pct-sel", "result": "clean"}).encode() + b"\n"), 0),
            ("identity_correction", self._append_mutator(json.dumps({"event": "identity-correction", "repo": "other-repo"}).encode() + b"\n"), 0),
            ("adjudication", self._append_mutator(json.dumps({"event": "ReviewFindingAdjudicated", "repo": "other-repo"}).encode() + b"\n"), 0),
            ("unknown_event", self._append_mutator(json.dumps({"event": "future-sel", "repo": "other-repo", "ref": "other#999"}).encode() + b"\n"), 0),
            ("rotation", self._rotate_mutator(), 0),
            ("malformed_json", self._append_mutator(b"{bad json\n"), 3),
            ("non_object_json", self._append_mutator(b"123\n"), 3),
            ("cr_in_delta", self._append_mutator(b'{"event":"usage"}\r\n'), 0),
            ("missing_trailing_nl", self._append_mutator(b'{"event":"usage"}'), 0),
            ("over_256kib", self._append_mutator((b'{"event":"usage","pad":"' + b"x" * 1000 + b'"}\n') * 270), 0),
        ]
        for label, mut, expect_rc in relevant_cases:
            with self.subTest(sel_relevant=label):
                led = self.root / f"sel-rel-{label}.jsonl"
                led.write_bytes(base_bytes)
                rc_r, out_r, err_r, ev_r, cnt_r = self._run_with_lock_mutation(led, mut, sel_argv(led, run_id="h1b-sel-rel"))
                self.assertEqual(rc_r, expect_rc, f"{label}: {out_r}{err_r}")
                self.assertGreaterEqual(cnt_r["snap"] + cnt_r["ranking"], 1, f"{label}: expected locked reload, got {cnt_r} {ev_r}")

        loc_led = self.root / "sel-local-cross.jsonl"
        cross_local = (json.dumps({"event": "review-cap", "repo": "other-repo", "ref": "feat/x2", "decision": "ask", "ts": NOW}) + "\n").encode("utf-8")
        loc_led.write_bytes(base_bytes + cross_local)
        rc_f, out_f, err_f = self._run_inproc(*sel_argv(loc_led, run_id="h1b-sel-loc", ref="feat/x"))
        loc_led.write_bytes(base_bytes)
        rc_r, out_r, err_r, ev_r, cnt_r = self._run_with_lock_mutation(loc_led, self._append_mutator(cross_local), sel_argv(loc_led, run_id="h1b-sel-loc", ref="feat/x"))
        self.assertEqual((rc_r, self._decision_line(out_r), err_r), (rc_f, self._decision_line(out_f), err_f))
        self.assertGreaterEqual(cnt_r["snap"] + cnt_r["ranking"], 1, f"select cross-repo local ref did not reload: {cnt_r} {ev_r}")

    def test_select_reloads_on_capacity_cooldown_complete_and_capability_evidence(self):
        assets_p = self.env["AGENT_ORCHESTRATION_ASSETS"]
        base_bytes = self.ledger.read_bytes()

        def sel_argv(lpath, run_id):
            return (
                "select", "--repo-dir", str(self.checkout), "--ref", self.ref, "--run-id", run_id,
                "--complexity", "hard", "--risk", "medium",
                "--available", "pool-a:engine-a,pool-b:engine-b",
                "--ledger", str(lpath), "--assets", assets_p, "--catalog", str(self.catalog),
                "--now", NOW,
            )

        foreign_ok = (json.dumps({
            "event": "complete", "ts": NOW, "repo": "other-repo", "ref": "other#9999",
            "run_id": "oth-cap-ok", "outcome": "ok", "provider": "pool-a", "model": "engine-a",
        }) + "\n").encode("utf-8")

        active_cap_row = (json.dumps({
            "event": "capacity", "ts": "2026-11-20T20:55:00Z", "until": "2026-11-20T21:15:00Z",
            "provider": "pool-a", "model": "engine-a", "step": 1, "run_id": "cap-cool-1",
        }) + "\n").encode("utf-8")
        expired_cap_row = (json.dumps({
            "event": "capacity", "ts": "2026-11-20T20:00:00Z", "until": "2026-11-20T20:30:00Z",
            "provider": "pool-a", "model": "engine-a", "step": 1, "run_id": "cap-exp-1",
        }) + "\n").encode("utf-8")

        active_led = self.root / "sel-cap-active.jsonl"
        active_led.write_bytes(base_bytes + active_cap_row + foreign_ok)
        rc_f, out_f, err_f = self._run_inproc(*sel_argv(active_led, "h1b-cap-1"))
        active_led.write_bytes(base_bytes + active_cap_row)
        rc_r, out_r, err_r, ev_r, cnt_r = self._run_with_lock_mutation(active_led, self._append_mutator(foreign_ok), sel_argv(active_led, "h1b-cap-1"))
        self.assertEqual((rc_r, self._decision_line(out_r), err_r), (rc_f, self._decision_line(out_f), err_f))
        self.assertGreaterEqual(cnt_r["snap"] + cnt_r["ranking"], 1, f"active capacity + foreign complete ok did not reload: {cnt_r} {ev_r}")

        exp_led = self.root / "sel-cap-expired.jsonl"
        exp_led.write_bytes(base_bytes + expired_cap_row)
        rc_e, out_e, err_e, ev_e, cnt_e = self._run_with_lock_mutation(exp_led, self._append_mutator(foreign_ok), sel_argv(exp_led, "h1b-cap-exp"))
        self.assertEqual(rc_e, 0, out_e + err_e)
        self.assertEqual((cnt_e["snap"], cnt_e["ranking"]), (0, 0), f"expired capacity should not reload on foreign complete ok: {cnt_e} {ev_e}")

        for label, row, expect_reload in (
            ("failure_capability_field", {"event": "failure", "ts": NOW, "repo": "other-repo", "ref": "other#9999", "field": "effort"}, True),
            ("friction_capability_field", {"event": "friction", "ts": NOW, "repo": "other-repo", "ref": "other#9999", "capability_field": "effort"}, True),
            ("failure_mismatches", {"event": "failure", "ts": NOW, "repo": "other-repo", "ref": "other#9999", "mismatches": ["effort"]}, True),
            ("dispatch_check_mismatches", {"event": "dispatch-check", "ts": NOW, "repo": "other-repo", "ref": "other#9999", "mismatches": ["effort"]}, True),
            ("dispatch_check_missing", {"event": "dispatch-check", "ts": NOW, "repo": "other-repo", "ref": "other#9999", "missing": ["model"]}, True),
            ("failure_plain", {"event": "failure", "ts": NOW, "repo": "other-repo", "ref": "other#9999", "note": "unrelated"}, False),
            ("friction_plain", {"event": "friction", "ts": NOW, "repo": "other-repo", "ref": "other#9999", "note": "unrelated"}, False),
            ("dispatch_check_clean", {"event": "dispatch-check", "ts": NOW, "repo": "other-repo", "ref": "other#9999", "mismatches": [], "missing": []}, False),
        ):
            with self.subTest(select_signal=label):
                payload = (json.dumps(row) + "\n").encode("utf-8")
                led = self.root / f"sel-sig-{label}.jsonl"
                led.write_bytes(base_bytes + payload)
                rc_f, out_f, err_f = self._run_inproc(*sel_argv(led, f"h1b-sig-{label}"))
                led.write_bytes(base_bytes)
                rc_r, out_r, err_r, ev_r, cnt_r = self._run_with_lock_mutation(led, self._append_mutator(payload), sel_argv(led, f"h1b-sig-{label}"))
                self.assertEqual((rc_r, self._decision_line(out_r), err_r), (rc_f, self._decision_line(out_f), err_f))
                if expect_reload:
                    self.assertGreaterEqual(cnt_r["snap"] + cnt_r["ranking"], 1, f"{label}: expected locked reload, got {cnt_r} {ev_r}")
                else:
                    self.assertEqual((cnt_r["snap"], cnt_r["ranking"]), (0, 0), f"{label}: expected 0 reloads, got {cnt_r} {ev_r}")


if __name__ == "__main__":
    unittest.main()
