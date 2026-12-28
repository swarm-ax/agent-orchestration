"""Tests for H1b: pre-lock snapshot preload and fail-closed tail check in review-round."""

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

    def _run_with_lock_mutation(self, ledger_path: Path, mutate, argv, *, every=False, landing=False):
        base_mod = orch._sibling_module("orch_landing_base")
        owner, lock_name = (base_mod, "reviews_lock") if landing else (orch, "_reviews_lock")
        snap_mod = orch._sibling_module("orch_ledger_snapshot")
        store_mod = orch._sibling_module("orch_store")
        orig_lock = getattr(owner, lock_name)
        orig_append = orch._append_ledger
        orig_ensure = snap_mod.LedgerSnapshot.ensure_loaded
        orig_lines = store_mod.JsonlStore.lines
        events = []
        in_lock = [False]
        counts = {"snap": 0, "lines": 0}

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

        def spy_append(path, entry, *args, **kwargs):
            if entry.get("event") != "gate":  # the gate telemetry row is written after the decision
                events.append("append-in-lock" if in_lock[0] else "append-outside-lock")
            return orig_append(path, entry, *args, **kwargs)

        @contextmanager
        def spy_lock(*args):
            if mutate and (every or "lock-enter" not in events):
                mutate(ledger_path)
            events.append("lock-enter")
            in_lock[0] = True
            try:
                with orig_lock(*args):
                    yield
            finally:
                in_lock[0] = False
                events.append("lock-exit")

        with mock.patch.object(owner, lock_name, spy_lock), \
                mock.patch.object(orch, "_append_ledger", spy_append), \
                mock.patch.object(snap_mod.LedgerSnapshot, "ensure_loaded", spy_ensure), \
                mock.patch.object(store_mod.JsonlStore, "lines", spy_lines):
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
                self.assert_reloaded_outside_lock(ev_r, cnt_r, label)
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
        self.assert_reloaded_outside_lock(ev_r, cnt_r, "cross-repo local ref substring")

    def assert_reloaded_outside_lock(self, events, counts, label):
        self.assertEqual((counts["snap"], counts["lines"]), (0, 0), f"{label}: scanned in lock: {counts} {events}")
        self.assertEqual(events.count("lock-enter"), 2, f"{label}: {events}")
        first_exit = events.index("lock-exit")
        self.assertIn("loaded-pre-lock", events[first_exit:], f"{label}: no reload after releasing: {events}")
        self.assertNotIn("append-outside-lock", events, label)

    def _review_argv(self, ledger_path, run_id):
        return (
            "review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
            "--run-id", run_id, "--result", "clean", "--evidence", "unit:passed",
            "--base", self.base, "--head", self.head,
            "--reviewer", "pool-b:engine-b@high", "--implementer", "engine-a",
            "--ledger", str(ledger_path), "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"],
            "--catalog", str(self.catalog), "--now", NOW,
        )

    def _land_argv(self, ledger_path):
        return (
            "land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
            "--base", self.base, "--head", self.head, "--ledger", str(ledger_path),
            "--assets", self.env["AGENT_ORCHESTRATION_ASSETS"], "--catalog", str(self.catalog),
        )

    def _relevant_row(self):
        repo = next(row["repo"] for row in map(json.loads, self.ledger.read_text().splitlines())
                    if row.get("event") == "review-round")
        return (json.dumps({"event": "stalled-tick", "repo": repo, "ref": self.ref}) + "\n").encode()

    def test_land_check_reloads_outside_the_lock_after_a_relevant_append(self):
        row = self._relevant_row()
        rc, out, err, events, counts = self._run_with_lock_mutation(
            self.ledger, self._append_mutator(row), self._land_argv(self.ledger), landing=True)
        self.assertEqual(rc, 0, out + err)
        self.assert_reloaded_outside_lock(events, counts, "land-check")

    def test_eight_changed_attempts_hold_with_no_write(self):
        row = self._relevant_row()
        for command, argv, landing, expect_rc in (
                ("review-round", self._review_argv(self.ledger, "h1b-exhaust"), False, 1),
                ("land-check", self._land_argv(self.ledger), True, 3)):
            with self.subTest(command=command):
                before = self.ledger.read_bytes()
                rc, out, err, events, counts = self._run_with_lock_mutation(
                    self.ledger, self._append_mutator(row), argv, every=True, landing=landing)
                self.assertEqual(rc, expect_rc, out + err)
                self.assertIn("review ledger changed continuously", out)
                self.assertNotIn("Traceback", out + err)
                self.assertEqual(events.count("lock-enter"), 8, events)
                self.assertEqual((counts["snap"], counts["lines"]), (0, 0), f"scanned in lock: {counts}")
                self.assertFalse([event for event in events if event.startswith("append")], events)
                added = self.ledger.read_bytes()[len(before):]
                self.assertEqual(added.replace(row, b"").count(b'"review-round"'), 0)


if __name__ == "__main__":
    unittest.main()
