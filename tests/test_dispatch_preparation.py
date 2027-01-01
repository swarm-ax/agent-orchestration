"""Exercise competing tracked dispatches against the same receipt and review budget."""

import io
import json
import os
import shlex
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_behaviour import SKILL
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class DispatchPreparation(ReceiptFixture, unittest.TestCase):
    cli_runner = staticmethod(run_orch_in_process)

    def setUp(self):
        super().setUp()
        self.review_limit(1)
        self.scope()
        self.common = ["--repo-dir", str(self.checkout), "--ref", self.ref]
        self.observed = self.root / "observed.json"

    def select(self, name="pick", final=False):
        self.cli("select", "--role", "reviewer", *self.common, "--run-id", name, "--implementer", "engine-a",
                 "--complexity", "hard", "--risk", "high", "--available", "pool-b:engine-b",
                 *(["--final-review", *self.range] if final else []))

    def dispatch(self, name="pick", run="worker", final=False, effort="high", rc=0):
        self.observed.write_text(json.dumps(dict(run=run, provider="pool-b", model="engine-b",
                                                 effort=effort, service_tier="default")))
        return self.cli("dispatch-check", *self.common, "--selection", name, "--observed", "observed.json",
                        *(["--final-review", *self.range] if final else []), rc=rc)

    def rows(self, event):
        return [row for row in map(json.loads, self.ledger.read_text().splitlines()) if row["event"] == event]

    @contextmanager
    def barrier(self, write):
        original = orch._reviews_lock
        calls = []

        @contextmanager
        def acquire(path):
            calls.append(path)
            self.assertEqual(len(calls), 1)
            write()
            with original(path) as hold:
                yield hold

        with mock.patch.object(orch, "_reviews_lock", acquire):
            yield
        self.assertEqual(len(calls), 1)

    def winner(self, action):
        before = self.ledger.read_bytes()
        action()
        after = self.ledger.read_bytes()
        self.assertTrue(after.startswith(before))
        self.ledger.write_bytes(before)

        def append():
            with self.ledger.open("ab") as ledger:
                ledger.write(after[len(before):])

        return self.barrier(append)

    def test_final_claim_and_binding_go_to_one_worker(self):
        self.record("ordinary", self.head, result="findings")
        self.cli("review-round", "--cap", *self.common, *self.range)
        self.select("first", final=True)
        self.select("second", final=True)
        with self.winner(lambda: self.dispatch("first", "winner", final=True)):
            self.dispatch("second", "loser", final=True, rc=3)
        self.dispatch("first", "winner", final=True)
        for event in ("select", "review-cap"):
            self.assertEqual([r["worker_run"] for r in self.rows(event) if r.get("worker_run")], ["winner"])

    def test_last_review_slot_consumed_while_waiting(self):
        self.select()
        with self.winner(lambda: self.record("last", self.head, result="findings")):
            self.assertIn("review-round --cap", self.dispatch(rc=3))
        self.assertEqual([r["run_id"] for r in self.rows("review-round")], ["last"])
        self.assertFalse(self.rows("select"))
        self.assertFalse(self.rows("dispatch-check"))

    def test_concurrent_binding_supersedes_negative_lookup(self):
        self.select()
        with self.winner(lambda: self.dispatch(run="winner")):
            self.dispatch(run="loser", rc=1)
        self.assertEqual([r["worker_run"] for r in self.rows("select")], ["winner"])
        self.assertEqual([r["run_id"] for r in self.rows("dispatch-check")], ["winner"])

    def test_observation_and_mismatch_gate_once_after_rebuild(self):
        self.select()
        module = orch._sibling_module("orch_dispatch_check")
        cap = orch._sibling_module("orch_review_cap")
        before = len(self.rows("gate"))
        with mock.patch.object(module, "_check_dispatch", wraps=module._check_dispatch) as check, \
                mock.patch.object(cap, "prepare_history", wraps=cap.prepare_history) as prepare, \
                self.barrier(lambda: self.ledger.write_bytes(self.ledger.read_bytes())):
            self.dispatch(effort="low", rc=3)
        self.assertEqual(prepare.call_count, 2)
        check.assert_called_once()
        self.assertEqual(len(self.rows("gate")), before + 1)
        self.assertEqual(len(self.rows("dispatch-check")), 1)
        self.assertFalse(self.rows("select"))

    def test_observation_is_read_once_before_the_lock(self):
        self.select()
        with self.barrier(lambda: self.observed.write_text("{}")):
            self.dispatch()
        self.assertEqual([r["worker_run"] for r in self.rows("select")], ["worker"])

    def test_slow_standard_input_is_read_outside_the_lock(self):
        self.select()
        self.observed.write_text("{}")
        held = []
        observation = json.dumps(dict(run="worker", provider="pool-b", model="engine-b", effort="high",
                                      service_tier="default"))
        original = orch._reviews_lock

        @contextmanager
        def acquire(path):
            held.append("locked")
            with original(path) as hold:
                yield hold

        class Input(io.StringIO):
            def read(self, *args):
                held.append("read")
                return super().read(*args)

        with mock.patch.object(orch, "_reviews_lock", acquire), mock.patch("sys.stdin", Input(observation)):
            self.cli("dispatch-check", *self.common, "--selection", "pick", "--observed", "-")
        self.assertEqual(held, ["read", "locked"])
        self.assertEqual([r["worker_run"] for r in self.rows("select")], ["worker"])

    def contend(self, calls):
        """Start every worker at once in its own process, then return the exit codes."""
        def run(call):
            name, worker, final = call
            path = self.root / f"{worker}.json"
            path.write_text(json.dumps(dict(run=worker, provider="pool-b", model="engine-b", effort="high",
                                            service_tier="default")))
            return run_cli(SKILL / "scripts/orch.py", "dispatch-check", *self.common, "--selection", name, "--observed",
                           str(path), *(["--final-review", *self.range] if final else []),
                           "--catalog", str(self.catalog), cwd=self.root, env=self.env,
                           capture_output=True, text=True).returncode

        with ThreadPoolExecutor(len(calls)) as pool:
            return list(pool.map(run, calls))

    def test_processes_competing_for_one_final_claim_or_receipt(self):
        self.select("plain")
        codes = self.contend([("plain", f"plain-{n}", False) for n in range(3)])
        self.assertEqual(codes.count(0), 1, codes)
        self.assertEqual(len(self.rows("select")), 1)
        self.record("ordinary", self.head, result="findings")
        self.cli("review-round", "--cap", *self.common, *self.range)
        for n in range(3):
            self.select(f"final-{n}", final=True)
        codes = self.contend([(f"final-{n}", f"worker-{n}", True) for n in range(3)])
        self.assertEqual(codes.count(0), 1, codes)
        winner = f"worker-{codes.index(0)}"
        for event in ("select", "review-cap"):
            self.assertEqual([r["worker_run"] for r in self.rows(event)
                              if r.get("worker_run", "").startswith("worker-")], [winner])

    def test_prepared_rows_equal_a_full_read(self):
        module = orch._sibling_module("orch_retro_reservations")
        path = str(self.ledger)

        def row(number, event="dispatch", **fields):
            return json.dumps(dict(event=event, repo="example", ref=f"fix-{number}", **fields), ensure_ascii=False) + "\n"

        def append(text):
            with self.ledger.open("a", encoding="utf-8") as ledger:
                ledger.write(text)

        def rotate():
            os.rename(path, path + ".archive-0000000000000001")
            append(row(7))

        def rotate_twice():
            rotate()
            os.rename(path, path + ".archive-0000000000000002")
            append(row(8))

        changes = {
            "unchanged": (lambda: None, False),
            "appended": (lambda: append(row(2) + row(3, "usage") + "{bad\n" + row(4, "dispatch-hold")), False),
            "partial": (lambda: append(row(5) + '{"event":'), True),
            "rotated": (lambda: (append(row(5)), rotate()), False),
            "rotated twice": (rotate_twice, True),
            "active absent": (lambda: os.rename(path, path + ".archive-0000000000000001"), True),
            "active empty": (lambda: (os.rename(path, path + ".archive-0000000000000001"), append("")), True),
            "archive added": (lambda: (Path(path + ".archive-0000000000000000").write_text(row(5)), rotate()), True),
            "archive added without rotation": (
                lambda: (Path(path + ".archive-0000000000000000").write_text(row(5)), append(row(6))), True),
            "rewritten in place": (lambda: self.ledger.write_text(row(5) * 9), True),
            "replaced": (lambda: (self.ledger.unlink(), append(row(6))), True),
            "oversized": (lambda: append(row(8, note="x" * 300_000)), True),
            "ordered": (lambda: (append(row(9)), (self.root / "ledger.jsonl.usage.jsonl").write_text("")), None),
        }
        for name, (change, full) in changes.items():
            with self.subTest(name):
                for stale in self.root.glob("ledger.jsonl*"):
                    stale.unlink()
                self.ledger.write_text("{bad\n" + row(0, note="é") + row(1, "select-receipt", run_id="pick"), encoding="utf-8")
                prepared = module.PreparedRows()
                self.assertEqual([r["ref"] for r in prepared.read(orch, path, "pick")], ["fix-1"])
                change()
                store = orch._ledger.backend(path)
                want = [r for _, r in store.iter_entries(strict=True)
                        if r["event"] in ("dispatch", "dispatch-hold", "select-receipt")]
                entries = prepared.entries(orch, path)
                if full is not None:
                    self.assertEqual(not isinstance(entries, list), full)
                entries = list(entries)
                self.assertEqual([r for _, r in entries if r["event"] != "usage"], want)
                self.assertEqual([pos for pos, _ in entries], sorted({pos for pos, _ in entries}))

    def test_rows_appended_during_the_read_count_once(self):
        module = orch._sibling_module("orch_retro_reservations")
        line = json.dumps(dict(event="dispatch", repo="example", ref="fix-1")) + "\n"
        self.ledger.write_text(line, encoding="utf-8")
        store = type(orch._ledger.backend(str(self.ledger)))
        original, prepared = store.lines, module.PreparedRows()

        def lines(backend):
            with self.ledger.open("a", encoding="utf-8") as ledger:
                ledger.write(line.replace("fix-1", "fix-2"))
            return original(backend)

        with mock.patch.object(store, "lines", lines):
            prepared.read(orch, str(self.ledger), "pick")
        entries = prepared.entries(orch, str(self.ledger))
        self.assertIsInstance(entries, list)
        self.assertEqual([r["ref"] for _, r in entries], ["fix-1", "fix-2"])

    def test_reservation_confirmed_while_waiting_is_not_confirmed_again(self):
        common = ("--repo", "example", "--ref", "fix-1")
        now = ("--now", "2026-11-20T21:00:00Z")
        result = run_orch_in_process(SKILL / "scripts/orch.py", "retro-check", "--repo", "example", "--dispatch", "fix-1",
                                     *now, cwd=self.root, env=self.env)
        self.assertEqual(result.returncode, 0, result.stdout)
        for name in ("one", "two"):
            self.cli("select", *common, "--role", "implementer", "--run-id", name, "--complexity", "hard",
                     "--risk", "medium", "--available", "pool-b:engine-b", *now)

        def bind(name):
            self.observed.write_text(json.dumps(dict(run="run-" + name, provider="pool-b", model="engine-b",
                                                     effort="high", service_tier="default")))
            self.cli("dispatch-check", "--repo-dir", str(self.checkout), "--ref", "fix-1", "--selection", name,
                     "--observed", "observed.json", *now)

        with self.winner(lambda: bind("one")):
            bind("two")
        states = [r["reservation_state"] for r in self.rows("dispatch")]
        self.assertEqual(states.count("confirmed"), 1, states)
        self.assertEqual([r["worker_run"] for r in self.rows("select")], ["run-one", "run-two"])

    def test_changed_target_holds_with_the_same_command(self):
        self.record("ordinary", self.head, result="findings")
        self.cli("review-round", "--cap", *self.common, *self.range)
        self.select(final=True)
        before = self.ledger.read_bytes()
        with self.barrier(lambda: self.git("remote", "set-url", "origin", "https://github.com/example/other.git")):
            out = self.dispatch(final=True, rc=1)
        self.assertEqual(self.ledger.read_bytes(), before)
        argv = shlex.split(out.partition("; rerun orch.py ")[2].splitlines()[0])
        parsed = vars(orch._parse_command(argv))
        for name, value in (("selection", "pick"), ("observed", "observed.json"), ("ref", self.ref), ("final_review", True),
                            ("base", self.base), ("head", self.head), ("repo_dir", str(self.checkout))):
            self.assertEqual(parsed[name], value, name)

    def test_unrelated_rows_do_not_repeat_the_preparation(self):
        self.select()
        cap = orch._sibling_module("orch_review_cap")
        router = orch._sibling_module("orch_identity_shadow_router")
        for effort, rc in (("low", 3), ("high", 0)):
            rows = [dict(event="usage", run_key=effort),
                    dict(event="dispatch-check", repo="example", ref="PR-900", result="ok", run_id=effort)]

            def append(rows=rows):
                with self.ledger.open("a", encoding="utf-8") as ledger:
                    ledger.writelines(json.dumps(row) + "\n" for row in rows)

            with self.subTest(effort), mock.patch.object(cap, "prepare_history", wraps=cap.prepare_history) as prepare, \
                    mock.patch.object(router, "configure_context", wraps=router.configure_context) as configure, \
                    self.barrier(append):
                self.dispatch(effort=effort, rc=rc)
            prepare.assert_called_once()
            self.assertFalse([c for c in configure.call_args_list if c.kwargs.get("force_refresh")])
        self.assertEqual([r["worker_run"] for r in self.rows("select")], ["worker"])

    def test_changed_policy_holds_and_a_new_date_does_not(self):
        assets = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        text = assets.read_text(encoding="utf-8")
        self.select()
        with self.barrier(lambda: assets.write_text(text + "providers: []\n", encoding="utf-8")):
            self.assertIn("rerun", self.dispatch(rc=1))
        self.assertFalse(self.rows("select"))
        assets.write_text(text, encoding="utf-8")
        with self.barrier(lambda: assets.write_text("updated: 2026-11-20\n" + text, encoding="utf-8")):
            self.dispatch()
        self.assertEqual(len(self.rows("select")), 1)

    def test_unrelated_ref_changes_while_waiting_do_not_hold(self):
        self.select()
        with self.barrier(lambda: (self.git("branch", "other"), self.git("pack-refs", "--all"))):
            self.dispatch()
        self.assertEqual(len(self.rows("dispatch-check")), 1)

    main = "refs/remotes/origin/main"

    def advance(self):
        old = self.git("rev-parse", self.main)
        tip = self.git("commit-tree", old + "^{tree}", "-p", old, "-m", "another lane")
        self.git("update-ref", self.main, tip)

    @contextmanager
    def during_lock(self, *changes):
        original = orch._reviews_lock
        pending = iter(changes)

        @contextmanager
        def acquire(*args, **kwargs):
            with original(*args, **kwargs) as hold:
                if change := next(pending, None):
                    change()
                yield hold

        with mock.patch.object(orch, "_reviews_lock", acquire):
            yield
        self.assertIsNone(next(pending, None))

    def test_default_tip_before_lock(self):
        self.select()
        cap = orch._sibling_module("orch_review_cap")
        prepare = cap.prepare_history

        def read(*args, **kwargs):
            result = prepare(*args, **kwargs)
            if hook.call_count == 1:
                self.advance()
            return result

        with mock.patch.object(cap, "prepare_history", side_effect=read) as hook:
            self.dispatch()
        self.assertEqual(hook.call_count, 2)
        self.assertEqual(len(self.rows("select")), 1)

    def test_default_tip_at_lock(self):
        self.select()
        with self.during_lock(self.advance):
            self.dispatch()
        self.assertEqual(len(self.rows("select")), 1)
        self.assertEqual(len(self.rows("dispatch-check")), 1)

    def test_default_tip_twice(self):
        self.select()
        before = self.ledger.read_bytes()
        with self.during_lock(self.advance, self.advance):
            self.dispatch(rc=1)
        self.assertEqual(before, self.ledger.read_bytes())

    def test_default_tip_before_bind(self):
        self.select()
        receipts = orch._sibling_module("orch_selection_receipts")
        original = receipts.bind
        before = self.ledger.read_bytes()

        def bind(*args, **kwargs):
            self.advance()
            return original(*args, **kwargs)

        with mock.patch.object(receipts, "bind", side_effect=bind) as attempt:
            self.dispatch(rc=1)
        attempt.assert_called_once()
        self.assertEqual(before, self.ledger.read_bytes())

    def select_forge(self):
        self.record("local", self.git("rev-parse", "HEAD"), base=self.base)
        self.git("remote", "set-url", "origin", "https://forge.example/team/example.git")
        self.common[-1] = "forge.example/team/example#7"
        self.advance()
        self.select()
        self.git("update-ref", self.main, self.base)

    def test_default_tip_removes_plan_overlap(self):
        self.select_forge()
        with self.during_lock(self.advance):
            self.dispatch()
        self.assertEqual(len(self.rows("select")), 1)

    def test_default_tip_creates_plan_overlap(self):
        self.ledger.unlink()
        self.git("checkout", "--detach", self.base)
        self.git("commit", "--allow-empty", "-m", "new plan base")
        self.base = self.git("rev-parse", "HEAD")
        self.git("cherry-pick", self.head)
        self.git("update-ref", self.main, self.base)
        self.scope()
        self.select_forge()
        self.git("update-ref", self.main, self.base + "^")
        with self.during_lock(lambda: self.git("update-ref", self.main, self.base)):
            self.assertIn("plan", self.dispatch(rc=3))
        self.assertFalse(self.rows("select"))
