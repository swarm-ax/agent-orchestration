"""The rows of a read plus its proven tail must equal a strict read of the final ledger, or the attempt must end."""

from contextlib import contextmanager
from functools import partial
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch

setUpModule = isolate_module
cuts = orch._sibling_module("orch_ledger_cut")


def line(name, order=None):
    row = {"event": "select", "ref": name}
    return json.dumps(row if order is None else {"_ledger_order": order, **row}, separators=(",", ":")).encode() + b"\n"


def refs(rows):
    return [row["ref"] for _, row in rows]


class LedgerFiles(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = Path(os.path.realpath(self.root / "ledger.jsonl"))
        self.usage = Path(f"{self.path}.usage.jsonl")
        self.order = Path(f"{self.path}.order")
        self.reset()

    def reset(self, split=False):
        for path in self.root.iterdir():
            path.unlink()
        self.store = orch._ledger.backend(str(self.path))
        self.orders = 0 if split else None
        self.append("archived")
        self.rotate()
        self.append("first", "second")
        if split:
            self.append("usage-archived", path=self.usage)
            self.rotate(self.usage)
            self.append("usage-first", "usage-second", path=self.usage)

    def append(self, *names, path=None):
        for name in names:
            if self.orders is not None:
                self.orders += 1
                self.raw(b"S", self.order)
            self.raw(line(name, self.orders), path)

    def raw(self, data, path=None):
        with (path or self.path).open("ab") as stream:
            stream.write(data)

    def archive(self, number, path=None):
        return Path(f"{path or self.path}.archive-{number:016d}")

    def rotate(self, path=None):
        path = path or self.path
        os.replace(path, self.archive(len(list(self.root.glob(f"{path.name}.archive-*"))) + 1, path))

    def rewrite(self, path=None, *, offset=0, keep_time=False):
        """Change one byte of a name in the same file."""
        path = path or self.path
        info = path.stat()
        at = path.read_bytes().index(b'"ref":"', offset) + 7
        with path.open("r+b") as stream:
            stream.seek(at)
            stream.write(b"X")
        while True:
            if keep_time:
                os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
            if path.stat().st_ctime_ns != info.st_ctime_ns:
                return
            time.sleep(0.001)  # The clock of the file system can be coarser than this test.
            os.utime(path)

    def put(self, path, data):
        staged = self.root / "staged"
        staged.write_bytes(data)
        staged.replace(path)

    def strict(self):
        return tuple(self.store.iter_entries(strict=True, validate=True))

    def read(self):
        """Return the rows and the cut of a reusable read."""
        found = cuts.read(self.store)
        self.assertIsNotNone(found.cut, found.reason)
        return found.rows, found.cut

    def ended(self, cut, reason=None):
        """The comparison refuses, and the whole attempt ends with it: no later comparison and no write."""
        with self.assertRaises(cuts.Invalidated) as caught:
            tail = cuts.compare(self.store, cut)
            self.fail(f"accepted {refs(tail.rows)}")
        if reason:
            self.assertEqual(caught.exception.reason, reason)
        self.assert_closed(cut)

    def assert_closed(self, cut):
        effect = mock.Mock()
        for use in (partial(cuts.compare, self.store, cut), partial(cuts.write, self.store, cut, lambda rows: True, effect)):
            with self.assertRaises(cuts.Invalidated) as caught:
                use()
            self.assertEqual(caught.exception.reason, "closed")
        effect.assert_not_called()

    def assert_tail(self, rows, cut, names):
        """The read and its tail equal a strict read, and the new cut equals the cut of a fresh read."""
        tail = cuts.compare(self.store, cut)
        self.assertEqual(refs(tail.rows), names)
        self.assertEqual(rows + tail.rows, self.strict())
        self.assertEqual(cuts.replace(tail.cut, rotated=False), self.read()[1])
        return rows + tail.rows, tail.cut

    def assert_strict_path(self, reason="order"):
        """The read is the one that the store makes, without a cut and without hashing."""
        expected = self.strict()
        plain_read = type(self.store).iter_entries
        with mock.patch.object(type(self.store), "iter_entries", autospec=True, side_effect=plain_read) as plain, \
                mock.patch.object(cuts, "_Hashed") as hashed:
            found = cuts.read(self.store)
        hashed.assert_not_called()
        plain.assert_called_once()
        self.assertEqual((found.rows, found.cut, found.reason), (expected, None, reason))


class Read(LedgerFiles):
    def test_the_rows_of_a_strict_read(self):
        self.raw(b"\n" + line("a\u2028b") + line("crlf")[:-1] + b"\r\n" + line("c\x85d"))
        rows, cut = self.read()
        self.assertEqual(rows, self.strict())
        self.append("third")
        self.assert_tail(rows, cut, ["third"])

    def test_errors_are_those_of_a_strict_read(self):
        for data in b"[]\n", b'{"event":\n', b"\xff\n":
            with self.subTest(data=data):
                self.reset()
                self.raw(data)
                with self.assertRaises(ValueError) as strict:
                    self.strict()
                with self.assertRaises(ValueError) as found:
                    cuts.read(self.store)
                self.assertEqual(str(found.exception), str(strict.exception))

    def test_no_cut_without_an_active_file(self):
        for archives in (True, False):
            with self.subTest(archives=archives):
                self.reset()
                self.rotate()
                if not archives:
                    for path in self.root.iterdir():
                        path.unlink()
                found = cuts.read(self.store)
                self.assertEqual((found.rows, found.cut, found.reason), (self.strict(), None, "no-active"))

    def test_any_sign_of_the_split_layout_takes_the_strict_path(self):
        self.reset(split=True)
        self.assert_strict_path()
        self.order.unlink()
        self.assert_strict_path()
        self.reset()
        self.order.write_bytes(b"")
        self.assert_strict_path()

    @contextmanager
    def during_the_read(self, change):
        """Run `change` after the first row was read."""
        decode, pending = self.store.ledger._decode_lines, [change]

        def racing(lines, *args):
            for item in decode(lines, *args):
                yield item
                if pending:
                    pending.pop()()

        with mock.patch.object(self.store.ledger, "_decode_lines", racing):
            yield

    def test_changes_during_the_read(self):
        """The proof covers the bytes that were read, not those found later."""
        def rotate_and_append():
            self.rotate()
            self.append("third")

        for name, change, valid in (("append", partial(self.append, "third"), True), ("rotation", rotate_and_append, True),
                                    ("archive", partial(self.rewrite, self.archive(1), keep_time=True), False)):
            with self.subTest(change=name):
                self.reset()
                with self.during_the_read(change):
                    rows, cut = self.read()
                if valid:
                    self.assertEqual(rows + cuts.compare(self.store, cut).rows, self.strict())
                else:
                    self.ended(cut, "replaced")

    def test_the_split_layout_appears_during_the_read(self):
        for path in self.order, self.usage:
            with self.subTest(path=path.name):
                self.reset()
                with self.during_the_read(path.touch):
                    found = cuts.read(self.store)
                self.assertEqual((found.rows, found.cut, found.reason), (self.strict(), None, "order"))

    def test_an_archive_that_a_rollup_removed(self):
        snapshot, stale = self.store.ledger._ledger_snapshot, [str(self.archive(7))]

        @contextmanager
        def listed(path, **options):
            with snapshot(path, **options) as (archives, active):
                yield [*archives, *(stale and [stale.pop()])], active

        with mock.patch.object(self.store.ledger, "_ledger_snapshot", listed):
            found = cuts.read(self.store)
        self.assertEqual((found.rows, found.cut, found.reason), (self.strict(), None, "gap"))


class Compare(LedgerFiles):
    def test_each_new_row_is_returned_once(self):
        rows, cut = self.assert_tail(*self.read(), [])
        self.append("third")
        rows, cut = self.assert_tail(rows, cut, ["third"])
        rows, cut = self.assert_tail(rows, cut, [])
        self.append("first")  # a real duplicate of a row that was read
        self.assert_tail(rows, cut, ["first"])

    def test_one_rotation(self):
        for before in ((), ("third",)):
            with self.subTest(before=before):
                self.reset()
                rows, cut = self.read()
                self.append(*before)
                self.rotate()
                self.append("fourth")
                rows, cut = self.assert_tail(rows, cut, [*before, "fourth"])
                self.append("fifth")
                rows, cut = self.assert_tail(rows, cut, ["fifth"])
                self.rotate()
                self.append("sixth")
                self.ended(cut, "second-rotation")

    def cases(self):
        """Yield each change that leaves no proof, with its reason."""
        def then(*steps):
            return lambda: [step() for step in steps]

        append, rotate = partial(self.append, "third"), self.rotate
        archive, rotated = self.archive(1), self.archive(2)
        yield "replaced", self.rewrite
        yield "replaced", partial(self.rewrite, keep_time=True)
        yield "replaced", then(self.rewrite, append)  # R8
        yield "replaced", then(self.rewrite, append, rotate, append)
        yield "replaced", then(rotate, append, partial(self.rewrite, rotated, keep_time=True))
        yield "replaced", partial(self.rewrite, archive)
        yield "replaced", partial(self.rewrite, archive, keep_time=True)
        yield "replaced", partial(self.raw, line("more"), archive)
        yield "replaced", lambda: self.put(self.path, self.path.read_bytes())
        yield "replaced", lambda: self.put(archive, archive.read_bytes())
        yield "truncated", lambda: os.truncate(self.path, len(line("first")))
        yield "truncated", lambda: os.truncate(archive, 3)
        yield "gap", archive.unlink
        yield "gap", rotate  # R6: the new active file does not exist yet
        yield "gap", then(rotate, append, rotate, append)
        yield "no-active", then(rotate, self.path.touch)
        yield "partial-row", partial(self.raw, b'{"event":')
        yield "undecodable", partial(self.raw, b"{}\r\n")
        yield "undecodable", partial(self.raw, b"\xff\n")
        yield "undecodable", partial(self.raw, b"[]\n")
        yield "too-long", partial(self.append, "x" * cuts.SUFFIX_BYTES)
        yield "too-long", then(partial(self.append, "x" * (cuts.SUFFIX_BYTES // 2)), rotate,
                               partial(self.append, "x" * (cuts.SUFFIX_BYTES // 2)))
        yield "order", self.order.touch
        yield "order", self.usage.touch

    def test_changes_without_proof_end_the_attempt(self):
        for number, (reason, change) in enumerate(self.cases()):
            with self.subTest(number=number, reason=reason):
                self.reset()
                cut = self.read()[1]
                change()
                self.ended(cut, reason)

    def test_a_read_error_ends_the_attempt(self):
        cut = self.read()[1]
        with mock.patch.object(cuts, "_prove", side_effect=PermissionError):
            self.ended(cut, "unreadable")

    def test_one_failure_ends_every_cut_of_the_read(self):
        first = self.read()[1]
        self.append("third")
        second = cuts.compare(self.store, first).cut
        self.rewrite()
        self.ended(second, "replaced")
        self.assert_closed(first)
        self.read()

    def test_equal_stamps_do_not_prove_equal_bytes(self):
        """A file system can report the same stamps after a rewrite. Simulate it for each kind of segment."""
        def rotate():
            self.rotate()
            self.append("third")

        for prepare, target in (lambda: None, self.path), (lambda: None, self.archive(1)), (rotate, self.archive(2)):
            with self.subTest(target=target.name):
                self.reset()
                cut = self.read()[1]
                prepare()
                before = self.store.stream_revision(self.store.path)
                stamps = {stamp[:2]: stamp for _, stamp in before}
                self.rewrite(target, keep_time=True)

                def stamp(stream, real=cuts._stamp, stamps=stamps):
                    return stamps[real(stream)[:2]]

                with mock.patch.object(cuts, "_manifest", return_value=before), mock.patch.object(cuts, "_stamp", stamp):
                    self.ended(cut, "replaced")

    def test_history_is_hashed_and_never_parsed_again(self):
        cut = self.read()[1]
        self.append("third")
        decode, seen = self.store.ledger._decode_lines, []

        def counted(lines, *args):
            seen.extend(lines)
            return decode(seen, *args)

        with mock.patch.object(self.store.ledger, "_decode_lines", counted):
            cuts.compare(self.store, cut)
        self.assertEqual(len(seen), 1)


class Write(LedgerFiles):
    def test_the_effect_runs_once_and_ends_the_attempt(self):
        cut = self.read()[1]
        self.append("third")
        seen = []

        def effect():
            self.assertFalse(cut.attempt.open)
            self.append("own")
            return "written"

        self.assertEqual(cuts.write(self.store, cut, lambda rows: seen.extend(refs(rows)) or True, effect), "written")
        self.assertEqual(seen, ["third"])
        self.assert_closed(cut)

    def test_only_an_explicit_yes_runs_the_effect(self):
        for answer in (False, None, 1, "yes"):
            with self.subTest(answer=answer):
                cut, effect = self.read()[1], mock.Mock()
                with self.assertRaises(cuts.Invalidated) as caught:
                    cuts.write(self.store, cut, lambda rows, answer=answer: answer, effect)
                self.assertEqual(caught.exception.reason, "relevant")
                effect.assert_not_called()
                self.assert_closed(cut)

    def test_an_error_ends_the_attempt(self):
        for accepts, effect in ((mock.Mock(side_effect=KeyError), mock.Mock()),
                                (lambda rows: True, mock.Mock(side_effect=KeyError))):
            cut = self.read()[1]
            with self.assertRaises(KeyError):
                cuts.write(self.store, cut, accepts, effect)
            self.assert_closed(cut)
