"""Reversible JSONL layouts and ordered, byte-identical reader results."""

from contextlib import contextmanager
import json
import multiprocessing
from multiprocessing.connection import wait
import os
from pathlib import Path
import random
import shlex
import tempfile
from time import monotonic
import unittest
from unittest.mock import patch

from tests._concurrency_fixture import Fixture, LockMetrics, NOW, RECOVERY_TIMEOUT, isolate_concurrency, processes, receive, row
from tests._orch_test_support import orch

setUpModule = isolate_concurrency
ledger = orch._ledger


def usage(key):
    return dict(event="usage", run_key=key, role="implementer", observed_at=NOW, ts=NOW, repo="old")


def read(path):
    return b"".join(json.dumps([pos, {k: v for k, v in record.items() if k != "idempotency_key"}], separators=(",", ":")).encode() + b"\n"
                    for pos, record in orch._ledger.backend(path).iter_entries(strict=True))


def split_writer(path, barrier, index):
    with ledger.ledger_settings(layout="split", rotate_bytes=512, usage_rotate_bytes=384):
        barrier.wait(RECOVERY_TIMEOUT)
        for n in range(6):
            key = f"{index}-{n}"
            orch._append_ledger(path, row(key), ("event", "ref"))
            orch._append_usage(path, [(usage(key), False), (usage("shared"), False)], 100, NOW)


def conflicting_writer(path, barrier, index, rounds):
    layout = "split" if index % 2 else "single"
    with ledger.ledger_settings(layout=layout, rotate_bytes=4096, usage_rotate_bytes=2048):
        for n in range(rounds):
            barrier.wait(RECOVERY_TIMEOUT)
            key = f"{index}-{n}"
            orch._append_ledger(path, row(key), ("event", "ref"))
            orch._append_ledger(path, row(f"shared-{n}"), ("event", "ref"))
            orch._append_usage(path, [(usage(key), False), (usage(f"batch-{n}"), False)], 1000, NOW)
            orch._append_ledger(path, usage(f"dd-{n}"), ("run_key",), dedup_events={"usage"})


class TestStorage(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fixture = Fixture(Path(tmp.name) / "fixture")
        self.path = self.fixture.ledger
        self.telemetry = Path(str(self.path) + ".usage.jsonl")

    def layout(self, layout):
        self.fixture.assets.write_text(f"preferences:\n  ledger:\n    layout: {layout}\n", encoding="utf-8")

    def log(self, ref):
        self.fixture.cli("log", "--event", "friction", "--ref", ref, "--repo", "example", "--note", "test")

    def test_layout_uses_shared_preferences_across_harnesses(self):
        self.fixture.assets.write_text("preferences: {ledger: {layout: single}}\nharnesses:\n"
                                       "  codex:\n    preferences: {ledger: {layout: split}}\n", encoding="utf-8")
        for harness in ("codex", "t3", "codex"):
            with patch.dict(os.environ, AGENT_ORCHESTRATION_HARNESS=harness):
                self.log(harness)
        self.assertFalse(ledger.backend(self.path).ordered())
        self.assertFalse(ledger._ledger_archives(str(self.path)))

    def test_torn_order_tail_is_repaired_before_next_write(self):
        with ledger.ledger_settings(layout="split"):
            orch._append_ledger(self.path, row("first"))
            orch._append_usage(self.path, [(usage("second"), False)], 3, NOW)
            order = Path(ledger.backend(self.path).order)
            original = order.read_bytes()
            order.write_bytes(original + b"\0\0")
            metrics = LockMetrics()
            with metrics.measure():
                orch._append_ledger(self.path, row("third"))
            self.assertEqual({name for name, _, _ in metrics.samples}, {"ledger.jsonl.write.lock.sqlite", "ledger.jsonl.usage.jsonl.write.lock.sqlite"})
            self.assertEqual(order.read_bytes(), original + b"S")
        self.assertEqual([r.get("ref", r.get("run_key")) for _, r in orch._ledger.backend(self.path).iter_entries()],
                         ["first", "second", "third"])

    def test_lazy_switch_and_rollback(self):
        self.path.write_bytes(b'invalid\n{"event":"usage","run_key":"legacy"}\n')
        original = self.path.read_bytes()
        self.layout("split")
        self.fixture.cli("history")
        self.assertEqual(self.path.read_bytes(), original)
        self.log("first")
        self.assertEqual(Path(str(self.path) + ".archive-0000000000000001").read_bytes(), original)
        with ledger.ledger_settings(layout="split"):
            self.assertEqual(orch._append_usage(self.path, [(usage("new"), False)], 2, NOW)[0], 1)
        before = read(self.path)
        self.layout("single")
        self.log("last")
        self.assertTrue(read(self.path).startswith(before))
        self.assertEqual(orch._append_usage(self.path, [(usage("new"), False)], 3, NOW)[:2], (0, 1))
        self.assertEqual(orch._append_usage(self.path, [(usage("third"), False)], 3, NOW)[0], 1)
        self.assertIn(b'"third"', self.path.read_bytes())
        self.assertNotIn(b'"third"', self.telemetry.read_bytes())

    def test_no_legacy_reader(self):
        scripts = Path(ledger.__file__).parent
        self.assertEqual([p.name for p in scripts.glob("*.py")
                          if "_ledger_entries" in p.read_text(encoding="utf-8")], [])

    def test_random_interleavings_match_single_bytes(self):
        rng = random.Random(594)
        single = self.fixture.root / "control"
        for path in (single, self.path):
            path.write_bytes(b'\nnull\n{"event":"usage","run_key":"old"}\n')
        for i in range(125):
            record = rng.choice([row(str(i)), usage(str(i)), dict(event="quota-sample", ts=NOW, n=i)])
            for path, layout in ((single, "single"), (self.path, "single" if i % 17 < 4 else "split")):
                with ledger.ledger_settings(layout=layout, rotate_bytes=580, usage_rotate_bytes=350):
                    orch._append_ledger(path, record)
            if i % 10 == 4:
                self.assertEqual(read(single), read(self.path))
        self.assertTrue(list(self.fixture.root.glob("ledger.jsonl.usage.jsonl.archive-*")))
        self.assertEqual(read(single), read(self.path))
        history = orch._sibling_module("orch_selection_history")
        for backlog in (True, False):
            def ranked(path, backlog=backlog):
                observed = {} if not backlog else None
                rows = history.ranking_rows(orch, path, backlog=backlog, usage=observed,
                                            usage_until=orch.get_now(NOW))
                return ([(pos, {k: v for k, v in record.items() if k != "idempotency_key"})
                         for pos, record in rows], observed)
            self.assertEqual(ranked(single), ranked(self.path))

    def test_backend_shard_and_query_contract(self):
        from datetime import timedelta
        now = orch.get_now(NOW)
        with ledger.ledger_settings(layout="split"):
            store = ledger.backend(self.path)
            store.append_decision({**row("mine"), "idempotency_key": "once"})
            store.append_usage([(usage("u"), False)], 5, NOW)
            self.assertTrue(store.has_idempotency_key("once"))
            self.assertEqual(list(store.query_ref("mine")), list(store.iter_decisions()))
            self.assertEqual(len(list(store.query_window(now, now + timedelta(seconds=1)))), 2)
            self.assertFalse(list(store.query_window(now - timedelta(seconds=1), now)))
            with self.assertRaisesRegex(ValueError, "shard"):
                store.append_decision(row("bad"), shard="peer")
            with self.assertRaisesRegex(ValueError, "shard"):
                list(store.iter_entries(shard="peer"))

    def test_every_writer_repairs_tails_and_stamps_version(self):
        now = orch.get_now(NOW)
        capacity = orch._sibling_module("orch_capacity")
        for layout in ("single", "split"):
            path = self.fixture.root / layout
            with self.subTest(layout=layout), ledger.ledger_settings(layout=layout):
                orch._append_ledger(path, row("seed"))
                store = ledger.backend(path)
                target = Path(store.usage) if layout == "split" else path

                def tear(file):
                    with file.open("ab") as stream:
                        stream.write(b'{"event":"partial"')

                tear(path)
                orch._append_ledger(path, row("second"), companion={"event": "friction"})
                tear(path)
                self.assertIsNone(orch._append_quality_claims(path, [{"event": "stalled-tick"}]))
                tear(path)
                pending = {"one": dict(event="friction", failure_class="unapproved-fast-tier", thread_key="one")}
                self.assertEqual(orch._append_tier_friction(path, pending), {"one"})
                self.assertEqual(orch._append_tier_friction(path, pending), set())
                tear(path)
                capacity.record_capacity(orch, path, {}, {}, "provider", "model", now)
                tear(target)
                orch._append_usage(path, [(usage("key"), False)], 10, NOW)
                tear(target)
                sample = dict(provider="provider", window="day", used_percent=10)
                for _ in range(2):
                    ledger.append_quota_samples(orch, path, [sample], now, 15)
                rows = [entry for _, entry in store.iter_entries(strict=True)]
                self.assertEqual([r["event"] for r in rows], ["select", "select", "friction", "stalled-tick",
                                                             "friction", "capacity", "usage", "quota-sample"])
                self.assertEqual({r["skill_version"] for r in rows}, {ledger.installed_skill_version()})
                if layout == "split":
                    self.assertNotIn(b'"event":"usage"', path.read_bytes())
                    self.assertNotIn(b'"quota-sample"', path.read_bytes())
                    self.assertNotIn(b'"capacity"', target.read_bytes())

    def test_migrate_aliases_and_dedup_across_archives(self):
        with ledger.ledger_settings(layout="split", rotate_bytes=1, usage_rotate_bytes=1):
            for key in ("a", "b"):
                orch._append_ledger(self.path, row(key, "old"))
                orch._append_usage(self.path, [(usage(key), False)], 3, NOW)
            reports = orch._sibling_module("orch_ledger_reports")
            self.assertEqual(reports._migrate_ledger(orch, self.path, {"old": "new"}), 4)
            self.assertEqual({e["repo"] for _, e in orch._ledger.backend(self.path).iter_entries()}, {"new"})
            self.assertFalse(orch._append_ledger(self.path, row("a", "new"), ("event", "ref", "repo")))
            batch = [(usage(key), False) for key in ("a", "b", "c", "c", "d")]
            self.assertEqual(orch._append_usage(self.path, iter(batch), 3, NOW), (1, 2, 1, 0, 0, True))
            self.assertEqual(len(list(orch._ledger.backend(self.path).iter_entries())), 5)

    def test_revision_conflict_rechecks_one_shot_usage_input_outside_lock(self):
        with ledger.ledger_settings(layout="split"):
            orch._append_ledger(self.path, row("seed"))
            metrics = LockMetrics()
            lock = ledger._sqlite_lock
            interrupted = False

            @contextmanager
            def race(path):
                nonlocal interrupted
                if not interrupted:
                    interrupted = True
                    orch._append_usage(self.path, [(usage("late"), False)], 1, NOW)
                with lock(path):
                    yield

            with patch.object(ledger, "_sqlite_lock", race), metrics.measure():
                result = orch._append_usage(self.path, iter([(usage("late"), True)]), 1, NOW)
            self.assertEqual(result, (0, 1, 0, 0, 0, False))
            self.assertEqual(metrics.scanned, {})
            self.assertEqual({name for name, _, _ in metrics.samples}, {"ledger.jsonl.usage.jsonl.write.lock.sqlite"})
            self.assertEqual(len(list(orch._ledger.backend(self.path).iter_entries())), 2)

    def test_decision_writes_do_not_repeat_unkeyed_usage_preparation(self):
        store_module = orch._sibling_module("orch_store")
        with ledger.ledger_settings(layout="split", rotate_bytes=1, optimistic_attempts=3):
            orch._append_ledger(self.path, row("seed"))
            original = store_module._usage_batch
            calls = []

            def concurrent_decision(*args, **kwargs):
                calls.append(1)
                if len(calls) <= 2:
                    orch._append_ledger(self.path, row(f"decision-{len(calls)}"))
                return original(*args, **kwargs)

            with patch.object(store_module, "_usage_batch", concurrent_decision):
                orch._append_usage(self.path, iter([(usage("new"), False)]), 100, NOW)
            self.assertEqual(len(calls), 1)

    def test_usage_iterator_is_not_consumed_past_limit(self):
        def entries():
            yield usage("first"), False
            yield usage("second"), False
            raise AssertionError("read past the first over-limit entry")

        with ledger.ledger_settings(layout="split"):
            result = orch._append_usage(self.path, entries(), 1, NOW)
        self.assertEqual(result, (1, 0, 0, 0, 0, True))

    def test_unrelated_appends_do_not_repeat_full_scans(self):
        capacity = orch._sibling_module("orch_capacity")
        now = orch.get_now(NOW)
        pending = {"t": dict(event="friction", failure_class="unapproved-fast-tier", thread_key="t")}
        batch = [(usage(k), False) for k in ("a", "b", "c")]
        ledger.backend(self.path)._host_id()
        lock = ledger._sqlite_lock
        for writer, append in (
            ("dedup", lambda: orch._append_ledger(self.path, row("specific"), ("event", "ref"))),
            ("latest", lambda: orch._append_ledger(self.path, row("latest"), ("event", "ref"), latest_field="role")),
            ("batch", lambda: orch._append_usage(self.path, batch, 10, NOW)),
            ("capacity", lambda: capacity.record_capacity(orch, self.path, {}, {}, "p", "m", now)),
            ("friction", lambda: orch._append_tier_friction(self.path, pending)),
        ):
            attempts = []

            @contextmanager
            def race(path, attempts=attempts):
                attempts.append(path)
                if len(attempts) == 1:
                    with patch.object(ledger, "_sqlite_lock", lock):
                        orch._append_ledger(self.path, row("unrelated"))
                with lock(path):
                    yield

            with self.subTest(writer=writer), patch.object(ledger, "_sqlite_lock", race):
                append()
                self.assertEqual(len(attempts), 1)

    def test_escaped_keys_and_exact_limit_after_conservative_line_count(self):
        self.path.write_bytes(b'null\n{"event":"usage","run_key":"k\\u0031"}\n')
        ledger._rotate_ledger(self.path, 1)
        with ledger.ledger_settings(layout="split"):
            self.assertFalse(orch._append_ledger(self.path, usage("k1"), ("run_key",), dedup_events={"usage"}))
            self.assertEqual(orch._append_usage(self.path, [(usage("k1"), False)], 2, NOW)[:2], (0, 1))
            self.assertEqual(orch._append_usage(self.path, [(usage("k2"), False)], 2, NOW)[0], 1)
            self.assertTrue(orch._append_usage(self.path, [(usage("k3"), False)], 2, NOW)[-1])

    def test_multirow_rotation_and_disabled_limits(self):
        batch = [(usage(str(index)), False) for index in range(5)]
        for limit in (0, 1):
            path = self.fixture.root / f"batch-{limit}"
            with ledger.ledger_settings(layout="split", usage_rotate_bytes=limit):
                self.assertEqual(orch._append_usage(path, batch, 5, NOW)[0], 5)
                self.assertEqual(len(ledger._ledger_archives(ledger.backend(path).usage)), 4 if limit else 0)
                self.assertEqual([e["run_key"] for _, e in orch._ledger.backend(path).iter_entries()], list("01234"))

    @unittest.skipUnless(os.name == "posix", "requires POSIX process fixtures")
    def test_split_writers_rotate_and_preserve_order(self):
        writers = 8
        barrier = multiprocessing.get_context("fork").Barrier(writers)
        with processes(split_writer, [(self.path, barrier, i) for i in range(writers)]) as children:
            deadline = monotonic() + RECOVERY_TIMEOUT
            for _, channel in children:
                receive(channel, deadline)
        records = [r for _, r in orch._ledger.backend(self.path).iter_entries(strict=True, validate=True)]
        refs = [r["ref"] for r in records if r["event"] == "select"]
        self.assertCountEqual(refs, [f"{i}-{n}" for i in range(writers) for n in range(6)])
        self.assertCountEqual([r["run_key"] for r in records if r["event"] == "usage"], ["shared", *refs])
        seen = {"shared"}
        for record in records:
            if record["event"] == "select":
                seen.add(record["ref"])
            else:
                self.assertIn(record["run_key"], seen)

    @unittest.skipUnless(os.name == "posix", "requires POSIX process fixtures")
    def test_opposing_layout_writers_keep_each_row_once_in_order(self):
        writers, rounds = 12, 5
        barrier = multiprocessing.get_context("fork").Barrier(writers)
        arguments = [(self.path, barrier, i, rounds) for i in range(writers)]
        with processes(conflicting_writer, arguments) as children:
            deadline = monotonic() + RECOVERY_TIMEOUT
            # Report a failed writer before its peers time out at the next barrier.
            pending = {channel for _, channel in children}
            while pending:
                ready = wait(pending, max(0, deadline - monotonic()))
                self.assertTrue(ready, "layout writers timed out")
                for channel in ready:
                    receive(channel, deadline)
                    pending.remove(channel)
        rows = [r for _, r in orch._ledger.backend(self.path).iter_entries(strict=True, validate=True)]
        keys = [f"{i}-{n}" for i in range(writers) for n in range(rounds)]
        self.assertCountEqual([r["ref"] for r in rows if r["event"] == "select"],
                              keys + [f"shared-{n}" for n in range(rounds)])
        self.assertCountEqual([r["run_key"] for r in rows if r["event"] == "usage"],
                              keys + [f"{kind}-{n}" for n in range(rounds) for kind in ("batch", "dd")])
        for i in range(writers):
            self.assertEqual([(r.get("ref", r.get("run_key")), r["event"]) for r in rows
                              if r.get("ref", r.get("run_key")).startswith(f"{i}-")],
                             [(f"{i}-{n}", kind) for n in range(rounds) for kind in ("select", "usage")])

    def test_alias_migration_finishes_despite_repeated_appends(self):
        reports = orch._sibling_module("orch_ledger_reports")
        orch._append_ledger(self.path, row("before", "old"))
        stage = reports._migrate_ledger_segment
        metrics = LockMetrics()
        attempts = []

        @contextmanager
        def racing(*args):
            with stage(*args) as staged:
                attempts.append(len(metrics.acquired))
                self.assertLessEqual(len(attempts), 3)
                if not metrics.acquired:
                    orch._append_ledger(self.path, row(str(len(attempts)), "old"))
                yield staged

        with patch.object(reports, "_migrate_ledger_segment", racing), metrics.measure():
            self.assertEqual(reports._migrate_ledger(orch, self.path, {"old": "new"}), 3)
        self.assertEqual(attempts, [0, 0, 2])
        self.assertEqual([(r["ref"], r["repo"]) for _, r in orch._ledger.backend(self.path).iter_entries()],
                         [("before", "new"), ("1", "new"), ("2", "new")])
        self.assertFalse(list(self.fixture.root.glob(".orch-*")))

    def test_migration_reports_unlocked_edit_and_exact_retry(self):
        reports = orch._sibling_module("orch_ledger_reports")
        self.fixture.assets.write_text("preferences: {ledger: {repo_aliases: {old: new}}}\n", encoding="utf-8")
        orch._append_ledger(self.path, row("before", "old"))
        stage = reports._migrate_ledger_segment

        @contextmanager
        def external_edit(*args):
            with stage(*args) as staged:
                with self.path.open("a", encoding="utf-8") as stream:
                    stream.write("\n")
                yield staged

        with patch.object(reports, "_migrate_ledger_segment", external_edit), self.assertRaises(RuntimeError) as failed:
            self.fixture.cli("ledger-check", "--migrate")
        self.assertIn("ledger changed", str(failed.exception))
        decision = str(failed.exception).splitlines()[-1]
        self.assertTrue(decision.startswith("error: 1 problem(s); action: "), decision)
        self.assertIn(f"orch.py ledger-check --migrate --assets {shlex.quote(str(self.fixture.assets))}", decision)
        self.assertFalse(list(self.fixture.root.glob(".orch-*")))

    def test_migration_retries_rotated_segment_then_honors_configured_limit(self):
        reports = orch._sibling_module("orch_ledger_reports")
        self.fixture.assets.write_text("preferences: {ledger: {optimistic_attempts: 1, repo_aliases: {old: new}}}\n",
                                       encoding="utf-8")
        orch._append_ledger(self.path, usage("seed"))
        stage = reports._migrate_ledger_segment
        attempts = []
        metrics = LockMetrics()

        @contextmanager
        def rotated(*args):
            attempts.append(len(metrics.acquired))
            if not metrics.acquired:
                self.assertTrue(ledger._rotate_ledger(self.path, 1))
            with stage(*args) as staged:
                yield staged

        with patch.object(reports, "_migrate_ledger_segment", rotated), metrics.measure():
            self.assertIn("migrated: 1 row(s)", self.fixture.cli("ledger-check", "--migrate"))
        self.assertEqual(attempts, [0, 2, 2])
        self.assertEqual([r["repo"] for _, r in orch._ledger.backend(self.path).iter_entries()], ["new"])


class StrictUnaffectedAndSnapshotAdvanceTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, self.root)
        self.path = self.root / "ledger.jsonl"
        self.path.write_text(json.dumps({"event": "review-round", "repo": "demo", "ref": "PR-1", "run_id": "r1"}) + "\n", encoding="utf-8")
        self.store = orch._ledger.backend(str(self.path))

    def _rev(self):
        return self.store.revision((self.store.path,))

    def test_unaffected_validate_physical_fail_closed_and_256kib_bound(self):
        store_mod = orch._sibling_module("orch_store")
        self.assertEqual(store_mod._RECHECK_BYTES, 256 * 1024)
        never = lambda _row: False

        # Irrelevant append accepted under validate=True
        before = self._rev()
        with self.path.open("ab") as fh:
            fh.write((json.dumps({"event": "usage", "run_key": "k1"}) + "\n").encode("utf-8"))
        after = self._rev()
        self.assertTrue(self.store._unaffected(before, after, self.store.path, never, validate=True))
        # invalidates=None fails closed
        self.assertFalse(self.store._unaffected(before, after, self.store.path, None, validate=True))

        # Extra usage write AFTER after_size is ignored by bounded [offset, after_size) read
        with self.path.open("ab") as fh:
            fh.write(b"{not-even-json-after-after-size\n")
        self.assertTrue(self.store._unaffected(before, after, self.store.path, never, validate=True))
        # Reset clean file for physical failure cases
        self.path.write_text(json.dumps({"event": "review-round", "repo": "demo", "ref": "PR-1"}) + "\n", encoding="utf-8")

        cases = [
            ("malformed_json", b"{bad json\n"),
            ("non_object_list", b"[1, 2, 3]\n"),
            ("non_object_int", b"123\n"),
            ("utf8_error", b"\xff\xfe\n"),
            ("cr_in_delta", b'{"event":"usage"}\r\n'),
            ("missing_trailing_nl", b'{"event":"usage"}'),
            ("over_256kib", (b'{"event":"usage","pad":"' + b"x" * 1000 + b'"}\n') * 270),
        ]
        for label, payload in cases:
            with self.subTest(case=label):
                self.path.write_text(json.dumps({"event": "review-round", "repo": "demo", "ref": "PR-1"}) + "\n", encoding="utf-8")
                b = self._rev()
                with self.path.open("ab") as fh:
                    fh.write(payload)
                a = self._rev()
                self.assertFalse(self.store._unaffected(b, a, self.store.path, never, validate=True))

        # Byte before offset is not \n -> fail closed
        self.path.write_bytes(b'{"event":"usage"}')
        b = self._rev()
        with self.path.open("ab") as fh:
            fh.write(b'\n{"event":"usage"}\n')
        self.assertFalse(self.store._unaffected(b, self._rev(), self.store.path, never, validate=True))

        # Truncation -> fail closed
        self.path.write_text(json.dumps({"event": "usage"}) + "\n" + json.dumps({"event": "usage"}) + "\n", encoding="utf-8")
        b = self._rev()
        self.path.write_text(json.dumps({"event": "usage"}) + "\n", encoding="utf-8")
        self.assertFalse(self.store._unaffected(b, self._rev(), self.store.path, never, validate=True))

        # Inode replacement (same/larger size) -> fail closed
        self.path.write_text(json.dumps({"event": "usage"}) + "\n", encoding="utf-8")
        b = self._rev()
        tmp = self.root / "replacement.jsonl"
        tmp.write_text(json.dumps({"event": "usage"}) + "\n" + json.dumps({"event": "usage", "n": 2}) + "\n", encoding="utf-8")
        os.replace(tmp, self.path)
        self.assertFalse(self.store._unaffected(b, self._rev(), self.store.path, never, validate=True))

        # Rotation (new archive segment) -> fail closed
        self.path.write_text(json.dumps({"event": "usage"}) + "\n", encoding="utf-8")
        b = self._rev()
        arch = self.root / "ledger.jsonl.archive-0000000000000001"
        arch.write_text(json.dumps({"event": "usage"}) + "\n", encoding="utf-8")
        self.assertFalse(self.store._unaffected(b, self._rev(), self.store.path, never, validate=True))

        # Historical segment stamp changed -> fail closed
        b = self._rev()
        with arch.open("ab") as fh:
            fh.write((json.dumps({"event": "usage", "n": 9}) + "\n").encode("utf-8"))
        self.assertFalse(self.store._unaffected(b, self._rev(), self.store.path, never, validate=True))

        # Reordered segment list and renamed historical segment with identical stamp -> fail closed
        b = self._rev()
        self.assertFalse(self.store._unaffected(b, tuple(reversed(b)), self.store.path, never, validate=True))
        self.assertFalse(self.store._unaffected(b, ((str(arch) + ".renamed", b[0][1]), b[1]), self.store.path, never, validate=True))
        # Trailing extra segment -> fail closed
        self.assertFalse(self.store._unaffected(b, (*b, (str(arch) + ".extra", b[0][1])), self.store.path, never, validate=True))
        # Hardlinked historical segment growing (same dev/ino as target) -> fail closed
        arch.unlink()
        os.link(self.path, arch)
        b_hl = self._rev()
        with self.path.open("ab") as fh:
            fh.write((json.dumps({"event": "usage", "n": 10}) + "\n").encode("utf-8"))
        a_hl = self._rev()
        self.assertFalse(self.store._unaffected(b_hl, ((a_hl[0][0], a_hl[0][1]), b_hl[1]), self.store.path, never, validate=True))

        # Exact 256 KiB delta accepted; 256 KiB + 1 byte rejected; TOCTOU replace/truncate after stat -> fail closed
        arch.unlink()
        self.path.write_text(json.dumps({"event": "usage"}) + "\n", encoding="utf-8")
        b = self._rev()
        row_256k = b'{"event":"usage","pad":"' + b"a" * (256 * 1024 - 27) + b'"}\n'
        self.assertEqual(len(row_256k), 256 * 1024)
        with self.path.open("ab") as fh:
            fh.write(row_256k)
        a_256 = self._rev()
        self.assertTrue(self.store._unaffected(b, a_256, self.store.path, never, validate=True))
        # TOCTOU: replace inode AFTER after_rev stat -> fstat guard fails closed
        tmp_race = self.root / "race.jsonl"
        tmp_race.write_bytes(self.path.read_bytes())
        os.replace(tmp_race, self.path)
        self.assertFalse(self.store._unaffected(b, a_256, self.store.path, never, validate=True))
        # TOCTOU: truncate same inode AFTER after_rev stat (leaving 1 valid line so delta still ends with \n) -> fails closed
        self.path.write_text(json.dumps({"event": "usage"}) + "\n", encoding="utf-8")
        b_tr = self._rev()
        line1 = (json.dumps({"event": "usage", "n": 2}) + "\n").encode("utf-8")
        with self.path.open("ab") as fh:
            fh.write(line1 + (json.dumps({"event": "usage", "n": 3}) + "\n").encode("utf-8"))
        a_tr = self._rev()
        with self.path.open("r+b") as fh:
            fh.truncate(b_tr[0][1][2] + len(line1))
        self.assertFalse(self.store._unaffected(b_tr, a_tr, self.store.path, never, validate=True))
        # Zero-growth mtime bump fails closed without opening the file
        b_mt = self._rev()
        os.utime(self.path, ns=(b_mt[0][1][3] + 1000, b_mt[0][1][3] + 1000))
        a_mt = self._rev()
        with patch("builtins.open", side_effect=AssertionError("should not open on zero growth")):
            self.assertFalse(self.store._unaffected(b_mt, a_mt, self.store.path, never, validate=True))
        # 256 KiB + 1 byte rejected
        self.path.write_text(json.dumps({"event": "usage"}) + "\n", encoding="utf-8")
        b_over = self._rev()
        with self.path.open("ab") as fh:
            fh.write(row_256k + b"\n")
        self.assertFalse(self.store._unaffected(b_over, self._rev(), self.store.path, never, validate=True))

    def test_snapshot_advance_if_unaffected_preserves_cache_and_rejects_relevant(self):
        snap_mod = orch._sibling_module("orch_ledger_snapshot")
        with snap_mod.ledger_snapshot(str(self.path)) as snap:
            self.assertFalse(snap.advance_if_unaffected(self.store, lambda _r: False))
            snap.ensure_loaded(self.store)
            snap._scoped_cache[("k",)] = ((0, {"cached": True}),)
            orig_entries = snap._entries
            with self.path.open("ab") as fh:
                fh.write((json.dumps({"event": "usage", "run_key": "u1"}) + "\n").encode("utf-8"))
            self.assertTrue(snap.advance_if_unaffected(self.store, lambda r: r.get("event") != "usage"))
            self.assertEqual(snap._revision, self._rev())
            self.assertIs(snap._entries, orig_entries)
            self.assertIn(("k",), snap._scoped_cache)
            with self.path.open("ab") as fh:
                fh.write((json.dumps({"event": "review-round", "repo": "demo", "ref": "PR-1"}) + "\n").encode("utf-8"))
            self.assertFalse(snap.advance_if_unaffected(self.store, lambda r: r.get("event") != "usage"))

    def test_rotate_locked_creates_empty_active_file_matching_umask_and_syncs_dir(self):
        import stat
        self.path.write_text(json.dumps({"event": "usage", "run_key": "rot-1"}) + "\n", encoding="utf-8")
        real = os.path.realpath(str(self.path))
        mask = os.umask(0o022)
        os.umask(mask)
        with patch.object(ledger, "_sync_directory", wraps=ledger._sync_directory) as sync_spy:
            rotated = ledger._rotate_locked(real, 1)
        self.assertTrue(rotated)
        self.assertTrue(Path(f"{real}.archive-0000000000000001").is_file())
        self.assertTrue(self.path.exists(), "active ledger file must exist after _rotate_locked")
        self.assertFalse(self.path.is_symlink(), "active ledger file must be a regular file, not a symlink")
        st = os.lstat(real)
        self.assertTrue(stat.S_ISREG(st.st_mode))
        self.assertEqual(st.st_size, 0)
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o666 & ~mask)
        sync_spy.assert_any_call(os.path.dirname(real))
        self.assertEqual(sync_spy.call_count, 2)
