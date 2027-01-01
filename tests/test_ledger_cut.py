"""A reading plus its proven tail must equal a strict read of the final ledger, or be refused."""

from contextlib import contextmanager
from functools import partial
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch

setUpModule = isolate_module
cuts = orch._sibling_module("orch_ledger_cut")


def line(name, order=None):
    row = {"event": "select", "ref": name}
    return json.dumps(row if order is None else {"_ledger_order": order, **row}, separators=(",", ":")).encode() + b"\n"


class LedgerFiles(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = Path(os.path.realpath(self.root / "ledger.jsonl"))
        self.usage = Path(f"{self.path}.usage.jsonl")
        self.reset()

    def reset(self, split=False):
        for path in self.root.iterdir():
            path.unlink()
        self.store = orch._ledger.backend(str(self.path))
        self.order = Path(self.store.order)
        self.orders = 0 if split else None
        self.append("archived")
        self.rotate()
        self.append("first", "second")

    def append(self, *names, path=None, mode=b"S"):
        for name in names:
            if self.orders is not None:
                self.orders += 1
                self.raw(mode, self.order)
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
        with path.open("r+b") as stream:
            at = path.read_bytes().index(b'"ref":"', offset) + 7
            stream.seek(at)
            stream.write(b"X")
        if keep_time:
            os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))

    def put(self, path, data):
        staged = self.root / "staged"
        staged.write_bytes(data)
        staged.replace(path)

    def strict(self):
        return list(self.store.iter_entries(strict=True, validate=True))

    def read(self):
        reading = cuts.Reading(self.store)
        rows = list(reading.rows())
        return rows, reading.cut()

    def reason(self, result):
        self.assertIsInstance(result, cuts.Refusal, result)
        return result.reason

    def assert_tail(self, rows, cut, names):
        """The reading and its tail equal a strict read, and the new cut equals the cut of a fresh reading."""
        rest = cuts.pending(self.store, cut)
        self.assertIsInstance(rest, cuts.Pending, rest)
        self.assertEqual([row["ref"] for _, row in rest.rows], names)
        self.assertEqual(rows + list(rest.rows), self.strict())
        self.assertEqual(list(map(json.loads, rest.lines)), [row for _, row in rest.rows])
        self.assertEqual(cuts.replace(rest.cut, rotated=False), self.read()[1])
        return rest


class Reading(LedgerFiles):
    def test_a_reading_equals_the_strict_lines(self):
        for split in (False, True):
            with self.subTest(split=split):
                self.reset(split)
                self.append("usage", path=self.usage if split else None)
                self.append("a\u2028b", "c\x85d")
                reading = cuts.Reading(self.store)
                self.assertEqual(list(reading.lines()), list(self.store.lines()))
                self.assert_tail(self.strict(), reading.cut(), [])

    def test_line_endings_and_blank_lines_match_the_strict_read(self):
        self.raw(b"\n" + line("third")[:-1] + b"\r\n" + line("fourth"))
        rows, cut = self.read()
        self.assertEqual(rows, self.strict())
        self.append("fifth")
        self.assert_tail(rows, cut, ["fifth"])

    def test_a_reading_without_an_end_has_no_cut(self):
        reading = cuts.Reading(self.store)
        self.assertEqual(self.reason(reading.cut()), "incomplete-read")
        lines = reading.lines()
        next(lines)
        self.assertEqual(self.reason(reading.cut()), "incomplete-read")
        lines.close()
        self.raw(b"[]\n")
        with self.assertRaisesRegex(ValueError, "malformed"):
            list(reading.rows())
        self.assertEqual(self.reason(reading.cut()), "incomplete-read")

    def test_an_unfinished_row_or_a_rotation_in_progress_has_no_cut(self):
        self.raw(b'{"event":"select"}')
        rows, cut = self.read()
        self.assertEqual(rows, self.strict())
        self.assertEqual(self.reason(cut), "partial-row")
        self.reset()
        self.rotate()
        rows, cut = self.read()
        self.assertEqual(rows, self.strict())
        self.assertEqual(self.reason(cut), "no-active")

    def test_a_ledger_that_does_not_exist_yet(self):
        for path in self.root.iterdir():
            path.unlink()
        rows, cut = self.read()
        self.assert_tail(rows, cut, [])
        self.append("first")
        self.assert_tail(rows, cut, ["first"])
        self.rotate()
        self.append("second")
        self.assertEqual(self.reason(cuts.pending(self.store, cut)), "gap")

    def test_changes_during_the_read(self):
        """The barrier runs between two rows. The proof covers the bytes that were read, not those found later."""
        def rotate_and_append():
            self.rotate()
            self.append("third")

        for split in (False, True):
            for change, expected in ((partial(self.append, "third"), None), (rotate_and_append, None),
                                     (self.rewrite, "replaced"), (partial(self.rewrite, self.archive(1)), "replaced"),
                                     (partial(self.rewrite, keep_time=True), "replaced")):
                with self.subTest(split=split, change=change):
                    self.reset(split)
                    reading = cuts.Reading(self.store)
                    rows = []
                    for number, item in enumerate(reading.rows()):
                        rows.append(item)
                        if number == 1:
                            change()
                    if expected:
                        self.assertEqual(self.reason(cuts.pending(self.store, reading.cut())), expected)
                        continue
                    rest = cuts.pending(self.store, reading.cut())
                    self.assertEqual(rows + list(rest.rows), self.strict())

    def test_a_rollup_during_the_read_leaves_no_cut(self):
        self.append("x" * 10)
        snapshot = self.store.ledger._ledger_snapshot
        missing = self.archive(7)

        @contextmanager
        def stale(path, **options):
            with snapshot(path, **options) as (archives, active):
                yield [*archives, str(missing)], active

        with mock.patch.object(self.store.ledger, "_ledger_snapshot", stale):
            reading = cuts.Reading(self.store)
            lines = reading.lines()
            read = [next(lines)]
        read.extend(lines)
        self.assertEqual(read, list(self.store.lines()))
        self.assertEqual(self.reason(reading.cut()), "gap")


class Tail(LedgerFiles):
    def test_appended_rows_are_returned_once(self):
        rows, cut = self.read()
        self.assert_tail(rows, cut, [])
        self.append("third")
        rest = self.assert_tail(rows, cut, ["third"])
        self.append("first")  # a real duplicate of a row that was read
        self.assert_tail(rows + list(rest.rows), rest.cut, ["first"])

    def test_one_rotation(self):
        for before, after in ((), ("fourth",)), (("third",), ("fourth",)):
            with self.subTest(before=before):
                self.reset()
                rows, cut = self.read()
                self.append(*before)
                self.rotate()
                self.append(*after)
                rest = self.assert_tail(rows, cut, [*before, *after])
                self.append("fifth")
                self.assert_tail(rows + list(rest.rows), rest.cut, ["fifth"])
                self.rotate()
                self.append("sixth")
                self.assertEqual(self.reason(cuts.pending(self.store, rest.cut)), "second-rotation")

    def test_split_layout(self):
        self.reset(split=True)
        self.append("usage-1", path=self.usage)
        rows, cut = self.read()
        self.append("third")
        self.append("usage-2", path=self.usage)
        self.append("fourth")
        rest = self.assert_tail(rows, cut, ["third", "usage-2", "fourth"])
        self.rotate(self.usage)
        self.append("usage-3", path=self.usage)
        rest = self.assert_tail(rows + list(rest.rows), rest.cut, ["usage-3"])
        self.rotate()
        self.append("fifth")
        self.assertEqual(self.reason(cuts.pending(self.store, rest.cut)), "second-rotation")

    def test_split_layout_changes_are_refused(self):
        def late():
            """A writer reserved its order before the read and wrote its row after it."""
            self.raw(line("late", 1), self.usage)

        for change in (late, partial(self.append, "single", mode=b"M"), self.order_rewritten, self.order_removed):
            with self.subTest(change=change):
                self.reset(split=True)
                cut = self.read()[1]
                change()
                self.assertEqual(self.reason(cuts.pending(self.store, cut)), "order")
        self.reset()
        cut = self.read()[1]
        self.order.write_bytes(b"S")
        self.assertEqual(self.reason(cuts.pending(self.store, cut)), "order")
        self.reset(split=True)
        self.append("usage", path=self.usage)
        self.order.unlink()
        self.assertEqual(self.reason(self.read()[1]), "order")

    def test_the_size_limit_covers_both_streams(self):
        self.reset(split=True)
        self.append("usage", path=self.usage)
        cut = self.read()[1]
        half = "x" * (cuts.SUFFIX_BYTES // 2)
        self.append(half)
        self.append(half, path=self.usage)
        self.assertEqual(self.reason(cuts.pending(self.store, cut)), "too-long")
        self.assertEqual(len(cuts.pending(self.store, cut, limit=None).rows), 2)

    def order_rewritten(self):
        self.order.write_bytes(b"M" * self.order.stat().st_size)

    def order_removed(self):
        self.order.unlink()

    def cases(self):
        """Yield each change that leaves no proof, with its reason."""
        def then(*steps):
            return lambda: [step() for step in steps]

        append, rotate = partial(self.append, "third"), self.rotate
        late = partial(self.append, "fourth")
        archive = self.archive(1)
        rotated = self.archive(2)
        yield "replaced", self.rewrite
        yield "replaced", partial(self.rewrite, keep_time=True)
        yield "replaced", then(self.rewrite, append)
        yield "replaced", then(self.rewrite, rotate, append)
        yield "replaced", then(self.rewrite, append, rotate, late)
        yield "replaced", then(rotate, append, partial(self.rewrite, rotated, keep_time=True))
        yield "replaced", partial(self.rewrite, archive)
        yield "replaced", partial(self.rewrite, archive, keep_time=True)
        yield "replaced", lambda: self.put(self.path, self.path.read_bytes())
        yield "replaced", lambda: self.put(archive, archive.read_bytes())
        yield "replaced", partial(self.raw, line("more"), archive)
        yield "truncated", lambda: os.truncate(self.path, len(line("first")))
        yield "truncated", lambda: os.truncate(archive, 3)
        yield "gap", archive.unlink
        yield "gap", lambda: self.put(self.archive(0), line("older"))
        yield "gap", then(lambda: os.replace(self.path, self.archive(9)), append)
        yield "second-rotation", then(rotate, append, rotate, late)
        yield "no-active", rotate
        yield "no-active", then(rotate, self.path.touch)
        yield "partial-row", partial(self.raw, b'{"event":')
        yield "undecodable", partial(self.raw, b"{}\r\n")
        yield "undecodable", partial(self.raw, b"\xff\n")
        yield "undecodable", partial(self.raw, b"[]\n")
        yield "too-long", partial(self.append, "x" * cuts.SUFFIX_BYTES)

    def test_changes_without_proof_are_refused(self):
        for number, (reason, change) in enumerate(self.cases()):
            with self.subTest(number=number, reason=reason):
                self.reset()
                cut = self.read()[1]
                change()
                self.assertEqual(self.reason(cuts.pending(self.store, cut)), reason)

    def test_equal_stamps_do_not_prove_equal_bytes(self):
        """A file system can report the same stamp after a rewrite. Simulate it for each kind of segment."""
        def rotate():
            self.rotate()
            self.append("third")

        for split in (False, True):
            for prepare, target in (lambda: None, self.path), (lambda: None, self.archive(1)), (rotate, self.archive(2)):
                with self.subTest(split=split, target=target.name):
                    self.reset(split)
                    cut = self.read()[1]
                    prepare()
                    revisions = {path: self.store.stream_revision(path) for path in (self.store.path, self.store.usage)}
                    self.rewrite(target, keep_time=True)
                    with mock.patch.object(type(self.store), "stream_revision", lambda _, path, seen=revisions: seen[path]):
                        self.assertEqual(self.reason(cuts.pending(self.store, cut)), "replaced")

    def test_changes_while_the_check_runs(self):
        """A later append waits for the next check. Any other change refuses this one."""
        def rotate_and_append():
            self.rotate()
            self.append("fourth")

        prove = cuts._Check._prove
        for change, expected in ((partial(self.append, "fourth"), None), (self.rotate, "gap"), (rotate_and_append, "replaced"),
                                 (partial(self.rewrite, self.archive(1)), "changed"),
                                 (lambda: os.truncate(self.path, 3), "truncated")):
            with self.subTest(change=change):
                self.reset()
                rows, cut = self.read()
                self.append("third")
                calls = []

                def racing(check, segment, name, *args, calls=calls, change=change):
                    result = prove(check, segment, name, *args)
                    if not calls:
                        calls.append(change())
                    return result

                with mock.patch.object(cuts._Check, "_prove", racing):
                    rest = cuts.pending(self.store, cut)
                if expected:
                    self.assertEqual(self.reason(rest), expected)
                else:
                    self.assertEqual([row["ref"] for _, row in rest.rows], ["third"])
                    self.assert_tail(rows + list(rest.rows), rest.cut, ["fourth"])

    def test_a_rewrite_after_the_check_is_found_by_the_next_one(self):
        """The guard before a write repeats the proof that the lock made."""
        for keep_time in (False, True):
            for rotate in (False, True):
                with self.subTest(keep_time=keep_time, rotate=rotate):
                    self.reset()
                    cut = self.read()[1]
                    self.append("third")
                    rest = cuts.pending(self.store, cut)
                    self.rewrite(keep_time=keep_time, offset=len(line("first") + line("second")))
                    if rotate:
                        self.rotate()
                        self.append("fourth")
                    self.assertEqual(self.reason(cuts.pending(self.store, rest.cut)), "replaced")

    def test_history_is_hashed_and_never_parsed_again(self):
        rows, cut = self.read()
        self.append("third")
        decode, seen = self.store.ledger._decode_lines, []

        def counted(lines, *args):
            lines = list(lines)
            seen.extend(lines)
            return decode(lines, *args)

        with mock.patch.object(self.store.ledger, "_decode_lines", counted):
            cuts.pending(self.store, cut)
        self.assertEqual(len(seen), 1)


class Views(LedgerFiles):
    def views(self, *relevant):
        views, seen = cuts.Views(self.store), [[] for _ in relevant]
        for names, rows in zip(relevant, seen):
            views.add(self.read()[1], lambda row, names=names: row["ref"] in names, partial(self.keep, rows))
        return views, seen

    @staticmethod
    def keep(rows, rest):
        rows.extend(row["ref"] for _, row in rest.rows)

    def test_each_cleared_row_is_added_once(self):
        views, seen = self.views((), ())
        for name in ("third", "fourth"):
            self.append(name)
            self.assertIsNone(views.advance())
            self.assertIsNone(views.advance())
        self.assertEqual(seen, [["third", "fourth"]] * 2)

    def test_views_cut_on_both_sides_of_a_rotation(self):
        views, rows = cuts.Views(self.store), ([], [])
        views.add(self.read()[1], lambda row: False, partial(self.keep, rows[0]))
        self.append("third")
        self.rotate()
        self.append("fourth")
        views.add(self.read()[1], lambda row: False, partial(self.keep, rows[1]))
        self.append("fifth")
        self.assertIsNone(views.advance())
        self.assertEqual(rows, (["third", "fourth", "fifth"], ["fifth"]))

    def test_one_refusal_changes_no_view(self):
        views, seen = self.views((), ("third",))
        before = [view.cut for view in views.held]
        self.append("third")
        self.assertEqual(views.advance(), cuts.Refusal("relevant"))
        self.assertEqual((seen, [view.cut for view in views.held]), ([[], []], before))

    def test_a_refused_cut_leaves_nothing_to_reuse(self):
        views, _ = self.views(())
        views.add(cuts.Refusal("no-active"), lambda row: False)
        self.assertEqual(views.advance(), cuts.Refusal("no-active"))

    def test_an_own_write_joins_the_views_that_outlive_it(self):
        for rotate in (False, True):
            with self.subTest(rotate=rotate):
                self.reset()
                views, seen = self.views(("own",))
                dropped = []
                views.add(self.read()[1], lambda row: False, partial(self.keep, dropped), outlives_write=False)
                self.append("third")
                wrote = views.own_write()
                if rotate:
                    self.rotate()
                self.append("own")
                wrote()
                self.assertIsNone(views.advance())
                self.assertEqual((seen, dropped), ([["third", "own"]], ["third"]))
                self.rotate()
                self.append("fourth")
                self.assertIsNone(views.advance())
                self.rewrite(self.archive(1), keep_time=True)
                self.assertEqual(self.reason(views.advance()), "replaced")

    def test_an_own_write_may_rotate_after_the_one_allowed_rotation(self):
        views, seen = self.views(())
        self.rotate()
        self.append("third")
        wrote = views.own_write()
        self.rotate()
        self.append("own")
        wrote()
        self.assertIsNone(views.advance())
        self.assertEqual(seen, [["third", "own"]])
        self.rotate()
        self.append("fourth")
        self.assertEqual(self.reason(views.advance()), "second-rotation")

    def test_an_own_write_does_not_hide_a_foreign_change(self):
        for change, reason in (partial(self.append, "foreign"), "relevant"), (self.rewrite, "replaced"):
            with self.subTest(reason=reason):
                self.reset()
                views, seen = self.views(("foreign",))
                change()
                wrote = views.own_write()
                self.append("own")
                wrote()
                self.assertEqual(self.reason(views.advance()), reason)
                self.assertEqual(seen, [[]])
