"""Change a ledger at named boundaries of a command, then compare with a new command on the final inputs."""

from contextlib import contextmanager
from functools import partial
import json
import os
from pathlib import Path
from unittest import mock
from uuid import UUID

from tests._orch_test_support import orch, run_orch_in_process
from tests.test_land_receipts import ReceiptFixture as _ReceiptFixture


class LedgerRaceFixture(_ReceiptFixture):
    """A subclass defines `command(*args, rc=0)` and calls `set_relevant` with the rows that change its decision."""

    cli_runner = staticmethod(run_orch_in_process)
    main = "refs/remotes/origin/main"

    def setUp(self):
        super().setUp()
        self.env["XDG_STATE_HOME"] = str(self.root / "state")
        self.archive = Path(f"{self.ledger}.archive-0000000000000001")
        self.order = Path(f"{self.ledger}.order")
        self.usage = Path(f"{self.ledger}.usage.jsonl")
        # Each row gets a random key. Fix it only so that whole files from two commands can be compared.
        store = orch._sibling_module("orch_store")
        self.enterContext(mock.patch.object(store, "uuid", uuid4=lambda: UUID(int=7)))

    def set_relevant(self, rows):
        """The filler has the same length, so that the rows can replace it in place."""
        self.relevant = rows
        filler = b'{"event":"usage","probe":true,"note":""}\n'
        self.filler = filler.replace(b'""', b'"' + b"x" * (len(rows) - len(filler)) + b'"')
        self.assertEqual(len(self.filler), len(rows))

    def advance_tip(self):
        """Move the remote tip and keep the merge-base."""
        tip = self.git("commit-tree", self.base + "^{tree}", "-p", self.git("rev-parse", self.main), "-m", "other lane")
        self.git("update-ref", self.main, tip)

    def files(self):
        paths = [self.ledger, self.order, self.usage, *self.root.glob("ledger.jsonl.archive-*")]
        return {p: p.read_bytes() for p in paths if p.exists()}

    def restore(self, files):
        for path in self.files().keys() - files.keys():
            path.unlink()
        for path, data in files.items():
            path.write_bytes(data)

    def append(self, data):
        with self.ledger.open("ab") as stream:
            stream.write(data)

    def foreign(self, ref="PR-900"):
        self.append(json.dumps(dict(event="dispatch-check", repo="example", ref=ref, result="ok")).encode() + b"\n")

    def rotate(self, data=b'{"event":"gate"}\n'):
        number = len(list(self.root.glob("ledger.jsonl.archive-*"))) + 1
        self.ledger.rename(f"{self.ledger}.archive-{number:016d}")
        self.append(data)

    @contextmanager
    def race(self, **actions):
        """Run each action once at its boundary. The projection, lock, guard and append stay real.

        First preparation: before, read, after. Repeat outside the lock: repeat, again. Repeat under it: inside.
        """
        io = orch._sibling_module("orch_identity_scope_io")
        store = orch._sibling_module("orch_store").JsonlStore
        project, lock, write, loads = io.project_ledger_scope, orch._reviews_lock, store._write, json.loads
        locked = False
        self.scans, self.decodes = [], []
        self.inputs = self.files()

        def hit(phase):
            if phase == "wait" and phase in actions:
                self.assertFalse({"before", "read", "after", "repeat", "again"} & actions.keys(),
                                 "reviews lock requested before the planned preparation")
            if action := actions.pop(phase, None):
                action()
                self.inputs = self.files()

        def decode(*args, **kwargs):
            row = loads(*args, **kwargs)
            if isinstance(row, dict) and row.get("probe"):
                self.decodes.append(locked)
                hit("read")  # Old bytes have been consumed. The descriptor is still open.
            return row

        def scan(*args, **kwargs):
            self.scans.append(locked)
            first = len(self.scans) == 1
            if first or not locked:
                hit("before" if first else "repeat")
            result = project(*args, **kwargs)
            hit("after" if first else "inside" if locked else "again")
            return result

        @contextmanager
        def acquire(*args, **kwargs):
            nonlocal locked
            hit("wait")
            with lock(*args, **kwargs) as hold:
                locked = True
                try:
                    yield hold
                finally:
                    locked = False

        def append(backend, target, rows, *args, **kwargs):
            if any(row["event"] in ("implementation", "select", "review-cap") for row in rows):
                self.assertTrue(locked)
                hit("write")
            return write(backend, target, rows, *args, **kwargs)

        with mock.patch.object(io, "project_ledger_scope", scan), mock.patch.object(json, "loads", decode), \
                mock.patch.object(orch, "_reviews_lock", acquire), mock.patch.object(store, "_write", append):
            yield
        self.assertFalse(actions, "the command never reached these boundaries")

    def fresh(self, *args, rc=0, same_output=True, **actions):
        """The command must print and write what a new command on the final inputs does."""
        with self.race(**actions):
            out = self.command(*args, rc=rc)
        observed = self.files()
        self.restore(self.inputs)
        final = self.command(*args, rc=rc)
        if same_output:
            self.assertEqual(out, final)
        self.assertEqual(observed, self.files())
        return out

    def hold(self, **actions):
        """The command must name its rerun and write nothing."""
        with self.race(**actions):
            out = self.command(rc=1)
        self.assertRegex(out, r"rerun .*scope|repeat the original command")
        self.assertEqual(self.files(), self.inputs)

    def assert_scans(self, *locked):
        self.assertEqual(self.scans, list(locked), "one item per projection, True under the reviews lock")

    def rewrite(self, path, *, keep_time=False):
        original = path.stat()
        offset = path.read_bytes().index(self.filler)
        with path.open("r+b") as stream:
            stream.seek(offset)
            stream.write(self.relevant)
        if keep_time:
            os.utime(path, ns=(original.st_atime_ns, original.st_mtime_ns))

    def rewrites(self, history=b""):
        """Put the relevant rows over the filler, in the same file. The first three keep the size and the modification time."""
        gate, pad = b'{"event":"gate"}\n', b'{"event":"usage","pad":"' + b"x" * 8192 + b'"}\n'

        def grow():
            self.rewrite(self.ledger)
            self.foreign()

        def grow_and_rotate():
            grow()
            self.rotate()

        def rotate_and_rewrite():
            self.rotate()
            self.rewrite(self.archive, keep_time=True)

        yield "active", {self.ledger: history + self.filler}, partial(self.rewrite, self.ledger, keep_time=True)
        yield "archive", {self.archive: history + self.filler, self.ledger: gate}, partial(
            self.rewrite, self.archive, keep_time=True)
        yield "rotated", {self.ledger: history + self.filler}, rotate_and_rewrite
        yield "active, then growth", {self.ledger: history + self.filler}, grow
        yield "long prefix, then growth", {self.ledger: history + self.filler + pad}, grow
        yield "active, then growth and rotation", {self.ledger: history + self.filler}, grow_and_rotate

    @contextmanager
    def same_stamps(self, path):
        """Report the original metadata of one file for the whole block, as an editor could restore it."""
        original = path.stat()

        def wrap(stat):
            def checked(*args, **kwargs):
                value = stat(*args, **kwargs)
                return original if (value.st_dev, value.st_ino) == (original.st_dev, original.st_ino) else value
            return checked

        with mock.patch.object(os, "stat", wrap(os.stat)), mock.patch.object(os, "fstat", wrap(os.fstat)):
            yield
