"""Race barriers for command-local author evidence."""

from contextlib import contextmanager
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import ReceiptFixture

setUpModule = isolate_module


class ScopePreparation(ReceiptFixture):
    cli_runner = staticmethod(run_orch_in_process)

    def setUp(self):
        super().setUp()
        self.archive = Path(str(self.ledger) + ".archive-0000000000000001")
        self.order = Path(str(self.ledger) + ".order")
        self.usage = Path(str(self.ledger) + ".usage.jsonl")
        self.io = orch._sibling_module("orch_identity_scope_io")
        self.store = orch._sibling_module("orch_store").JsonlStore
        self.locked = False

    def author(self, model="engine-a", rc=0):
        return self.cli("scope", "--repo", str(self.checkout), *self.range, "--ref", self.ref,
                        "--author", f"pool-a:{model}@high", "--author-role", "orchestrator", rc=rc)

    def implementations(self):
        return [r for _, r in orch._ledger.backend(str(self.ledger)).iter_entries(strict=True)
                if r.get("event") == "implementation"]

    @contextmanager
    def barrier(self, mutate, *, phase="wait", repeat=False):
        project, lock, write = self.io.project_ledger_scope, orch._reviews_lock, self.store._write
        calls = []

        def hit(where):
            if where == phase and (repeat or not calls):
                calls.append(where)
                mutate()

        def scan(*args, **kwargs):
            self.assertFalse(self.locked)
            result = project(*args, **kwargs)
            hit("prepare")
            return result

        @contextmanager
        def acquire(*args, **kwargs):
            hit("wait")
            with lock(*args, **kwargs) as hold:
                self.locked = True
                try:
                    yield hold
                finally:
                    self.locked = False

        def append(*args, **kwargs):
            self.assertTrue(self.locked)
            hit("write")
            return write(*args, **kwargs)

        with mock.patch.object(orch, "_reviews_lock", acquire), mock.patch.object(
                self.io, "project_ledger_scope", side_effect=scan) as scans, mock.patch.object(
                self.store, "_write", append):
            yield scans
        self.assertTrue(calls)

    def test_absence_becomes_a_receipt_during_prepare_or_wait(self):
        self.author()
        winner = self.ledger.read_bytes()
        for phase in ("prepare", "wait"):
            for model in ("engine-a", "engine-z"):
                with self.subTest(phase=phase, model=model):
                    self.ledger.unlink()
                    with self.barrier(lambda: self.ledger.write_bytes(winner), phase=phase) as scans:
                        out = self.author(model, int(model != "engine-a"))
                    self.assertEqual(scans.call_count, 2)
                    self.assertEqual(self.ledger.read_bytes(), winner)
                    if model != "engine-a":
                        self.assertIn("original effective author", out)

    def test_missing_active_parity(self):
        # https://github.com/swarm-ax/agent-orchestration/issues/3561
        # Frozen projection ignores archives only while the active file is missing.
        self.author()
        self.ledger.rename(self.archive)
        self.author()
        self.assertEqual(len(self.implementations()), 2)
        self.ledger.write_bytes(b"")
        self.assertIn("original effective author", self.author("engine-z", 1))
        self.assertEqual(len(self.implementations()), 1)

    def test_active_appearing_invalidates_missing_active(self):
        self.author()
        self.ledger.rename(self.archive)
        with self.barrier(self.ledger.touch) as scans:
            self.author("engine-z", 1)
        self.assertEqual(scans.call_count, 2)
        self.assertEqual(len(self.implementations()), 1)

    def test_replacement_truncation_rotation_and_archive_changes(self):
        self.author()
        winner = self.ledger.read_bytes()
        other = winner.replace(b"engine-a", b"engine-z")
        self.assertNotEqual(other, winner)
        for kind in ("replace", "truncate", "rotate", "add", "remove"):
            with self.subTest(kind=kind):
                self.archive.unlink(missing_ok=True)
                self.ledger.write_bytes(winner if kind != "add" else b"")
                if kind == "remove":
                    self.archive.write_bytes(other)

                def mutate(kind=kind):
                    if kind == "replace":
                        self.archive.write_bytes(other)
                        self.archive.replace(self.ledger)
                    elif kind == "truncate":
                        self.ledger.write_bytes(b"")
                    elif kind == "rotate":
                        self.ledger.rename(self.archive)
                        self.ledger.touch()
                    elif kind == "add":
                        self.archive.write_bytes(other)
                    else:
                        self.archive.unlink()

                with self.barrier(mutate) as scans:
                    self.author(rc=int(kind in ("replace", "add")))
                self.assertEqual(scans.call_count, 2)
                self.assertEqual(len(self.implementations()), 1)

    def test_tails(self):
        for line, expected, rc in (
            (b'{"event":"usage"}\n', 1, 0),
            (b'{"event":"usage","repo":"another"}\n', 2, 0),
            (b'{"event":"review-cap"}\n', 2, 0),
            (b'{"event":"usage","x":"' + b"x" * 2000000 + b'"}\n', 2, 0),
            (b'{"event":', 2, 3),
            (b'[]\n', 2, 3),
        ):
            with self.subTest(size=len(line), rc=rc):
                self.ledger.write_bytes(b'{"event":"usage"}\n')

                def append(line=line):
                    with self.ledger.open("ab") as stream:
                        stream.write(line)

                with self.barrier(append) as scans:
                    out = self.author(rc=rc)
                self.assertEqual(scans.call_count, expected)
                self.assertIn(line, self.ledger.read_bytes())
                if rc:
                    self.assertIn("repair malformed review ledger row", out)
                    self.assertNotIn(b"implementation", self.ledger.read_bytes())

    def test_split_usage_drift_and_layout_switch(self):
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text("preferences: {ledger: {layout: split}}\n")
        self.ledger.write_bytes(b'{"event":"usage"}\n')
        self.author()
        self.assertTrue(self.order.read_bytes().endswith(b"S"))
        with self.barrier(lambda: self.usage.write_bytes(b'{"event":"usage"}\n')) as scans:
            self.author()
        self.assertEqual(scans.call_count, 2)
        with self.barrier(lambda: self.order.write_bytes(b"M")) as scans:
            self.author()
        self.assertEqual(scans.call_count, 2)
        self.assertEqual(len(self.implementations()), 1)

    def test_guarded_write_rejects_active_change_and_configuration_drift(self):
        for kind in ("appear", "disappear", "assets", "policy", "remote", "head", "ref"):
            with self.subTest(kind=kind):
                self.ledger.unlink(missing_ok=True)
                if kind == "disappear":
                    self.ledger.touch()

                def mutate(kind=kind):
                    if kind == "appear":
                        self.ledger.touch()
                    elif kind == "disappear":
                        self.ledger.unlink()
                    elif kind == "assets":
                        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text("{}\n")
                    elif kind == "policy":
                        self.policy.touch()
                    elif kind == "remote":
                        self.git("remote", "add", "extra", "https://forge.example/test/app")
                    elif kind == "head":
                        self.git("commit", "--allow-empty", "-qm", "advance")
                    else:
                        self.git("update-ref", "refs/heads/extra", self.base)

                with self.barrier(mutate, phase="write"):
                    self.assertIn("rerun orch.py scope", self.author(rc=1))
                self.assertFalse(self.ledger.exists() and self.ledger.stat().st_size)

    def test_churn_stops_without_writing(self):
        def append():
            with self.ledger.open("ab") as stream:
                stream.write(b'{"event":"review-round"}\n')

        with self.barrier(append, repeat=True) as scans:
            self.assertIn("rerun orch.py scope", self.author(rc=1))
        self.assertEqual(scans.call_count, 8)
        self.assertEqual(len(self.ledger.read_bytes().splitlines()), 8)
        self.assertFalse(self.implementations())

    def test_reload_hold_is_not_a_lock(self):
        @contextmanager
        def hold(path):
            yield 3

        with mock.patch.object(orch, "_reviews_lock", hold):
            self.assertIn("rerun orch.py scope", self.author(rc=1))
        self.assertFalse(self.ledger.exists())

    def test_failure_after_append_is_not_retried(self):
        write = self.store._write_rows

        def fail(*args, **kwargs):
            write(*args, **kwargs)
            raise OSError("after append")

        with mock.patch.object(self.store, "_write_rows", fail):
            self.assertIn("restore access", self.author(rc=1))
        self.assertEqual(len(self.implementations()), 1)
