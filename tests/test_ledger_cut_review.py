"""Findings F1 to F7 of the first review of #3585, each with its neighbours.

An accepted comparison must equal a fresh strict read of the files as they are. The split layout has no cut, so its
cases prove that the read takes the strict path.
"""

from contextlib import contextmanager
from functools import partial
from itertools import product
import os
from unittest import mock

from tests import test_ledger_cut as base

setUpModule = base.setUpModule
cuts, line, refs = base.cuts, base.line, base.refs


class F1ChangeInsideTheComparison(base.LedgerFiles):
    """Something changes at each point between two looks at the files, up to the last one."""

    @contextmanager
    def barrier(self, number, change):
        """Run `change` just before look number `number`: each stamp of an open file, then the final list of files."""
        reached = []

        def before(function):
            def call(*args):
                reached.append(None)
                if len(reached) == number + 1:
                    change()
                return function(*args)
            return call

        with mock.patch.object(cuts, "_stamp", before(cuts._stamp)), mock.patch.object(cuts, "_manifest", before(cuts._manifest)):
            yield reached

    def every_barrier(self, change, *, tail=lambda: None, accepts=()):
        """Only the barriers in `accepts` may accept. There, the result equals a strict read."""
        number = 0
        while True:
            self.reset()
            rows, cut = self.read()
            tail()
            with self.barrier(number, change) as reached:
                try:
                    found = cuts.compare(self.store, cut)
                except cuts.Invalidated:
                    found = None
            if len(reached) <= number and found:
                # Every look has passed. Two for each file, and the list.
                self.assertEqual(number, 2 * len(self.store.stream_revision(self.store.path)) + 1)
                return
            with self.subTest(barrier=number):
                if number in accepts:
                    self.assertIsNotNone(found, "refused")
                    self.assertEqual(rows + found.rows, self.strict())
                else:
                    self.assertIsNone(found, "accepted")
                    self.assert_closed(cut)
            number += 1

    def kinds(self):
        def then_append(path):
            self.rewrite(path)
            self.append("late", path=path)

        return {"same size, time restored": partial(self.rewrite, keep_time=True), "same size": self.rewrite,
                "longer": then_append, "shorter": lambda path: os.truncate(path, 3)}

    def test_a_changed_row(self):
        for (name, path), (kind, change) in product((("archive", self.archive(1)), ("active", self.path)), self.kinds().items()):
            with self.subTest(file=name, change=kind):
                self.every_barrier(partial(change, path))

    def test_both_files_change_together(self):
        self.every_barrier(lambda: [self.rewrite(path, keep_time=True) for path in (self.archive(1), self.path)])

    def rotated(self):
        self.append("third")
        self.rotate()
        self.append("fourth")

    def test_a_changed_new_row(self):
        """Before the file is opened, the change is just data. After that, nothing accepts it."""
        offset = len(line("first") + line("second"))
        for name, tail, target, at, accepts in (
            ("active", partial(self.append, "third"), self.path, offset, range(3)),
            ("rotated", self.rotated, self.archive(2), offset, range(3)),
            ("new active", self.rotated, self.path, 0, range(5)),
        ):
            with self.subTest(file=name):
                self.every_barrier(partial(self.rewrite, target, keep_time=True, offset=at), tail=tail, accepts=accepts)

    def test_an_append_is_accepted_until_the_active_file_is_opened(self):
        self.every_barrier(partial(self.append, "late"), accepts=range(3))
        self.every_barrier(partial(self.append, "late"), tail=self.rotated, accepts=range(5))

    def test_a_rotation_during_the_comparison(self):
        self.every_barrier(self.rotated)

    def test_the_split_layout_appears(self):
        for path in self.order, self.usage:
            for data in b"", b"S", b"M":
                with self.subTest(path=path.name, data=data):
                    self.every_barrier(partial(path.write_bytes, data))

    def test_split_layout(self):
        """These changes were accepted inside a comparison. Now no read of this layout has a cut to compare."""
        files = {"archive": self.archive(1), "active": self.path, "usage archive": self.archive(1, self.usage),
                 "usage active": self.usage}
        for (name, path), (kind, change) in product(files.items(), self.kinds().items()):
            if kind == "shorter":
                continue  # A strict read rejects half a row.
            with self.subTest(file=name, change=kind):
                self.reset(split=True)
                change(path)
                self.assert_strict_path()
        for kind, change in {"shorter": lambda: os.truncate(self.order, 1), "empty": lambda: os.truncate(self.order, 0),
                             "other layout": lambda: self.order.write_bytes(b"M" * 6), "removed": self.order.unlink,
                             "grown in the other layout": partial(self.raw, b"M", self.order)}.items():
            with self.subTest(order_file=kind):
                self.reset(split=True)
                change()
                self.assert_strict_path()


class F2ForeignRowsAroundAnOwnWrite(base.LedgerFiles):
    def test_foreign_rows(self):
        """A foreign row reaches `accepts` before the write. After it, no cut is left that could take the row for an own one."""
        for when, own_rotates, foreign_rotates in product(("before", "after"), (False, True), (False, True)):
            with self.subTest(when=when, own_rotates=own_rotates, foreign_rotates=foreign_rotates):
                self.reset()
                cut = self.read()[1]

                def put(name, rotates):
                    if rotates:
                        self.rotate()
                    self.append(name)

                foreign = partial(put, "foreign", foreign_rotates)
                effect = mock.Mock(side_effect=partial(put, "own", own_rotates))
                if when == "before":
                    foreign()
                    with self.assertRaises(cuts.Invalidated):
                        cuts.write(self.store, cut, lambda rows: "foreign" not in refs(rows), effect)
                    effect.assert_not_called()
                else:
                    cuts.write(self.store, cut, lambda rows: "foreign" not in refs(rows), effect)
                    foreign()
                    effect.assert_called_once()
                self.assert_closed(cut)

    def test_split_layout(self):
        paths = {"main": self.path, "usage": self.usage}
        for own, when, own_rotates, foreign_rotates in product(paths, ("before", "after"), (False, True), (False, True)):
            with self.subTest(own=own, when=when, own_rotates=own_rotates, foreign_rotates=foreign_rotates):
                self.reset(split=True)
                foreign = "usage" if own == "main" else "main"
                steps = [(paths[foreign], "foreign", foreign_rotates), (paths[own], "own", own_rotates)]
                for path, name, rotates in steps if when == "before" else reversed(steps):
                    self.assert_strict_path()
                    if rotates:
                        self.rotate(path)
                    self.append(name, path=path)
                self.assert_strict_path()


class F3FailedGuard(base.LedgerFiles):
    """A guard that fails once leaves no way to write, whatever its reason and however often it is tried."""

    def test_reasons(self):
        big = "x" * (cuts.SUFFIX_BYTES // 2)

        def rotated():
            self.rotate()
            self.append("third")

        cases = {
            "relevant": (partial(self.append, "foreign"),), "replaced": (self.rewrite,),
            "truncated": (lambda: os.truncate(self.path, len(line("first"))),), "gap": (rotated, rotated),
            "too-long": (partial(self.append, big),) * 2, "order": (self.order.touch,),
        }
        for (reason, steps), advanced in product(cases.items(), (False, True)):
            with self.subTest(reason=reason, advanced=advanced):
                self.reset()
                cut = self.read()[1]
                later = cuts.compare(self.store, cut).cut if advanced else cut
                for step in steps:
                    step()
                effect = mock.Mock()
                with self.assertRaises(cuts.Invalidated) as caught:
                    cuts.write(self.store, later, lambda rows: "foreign" not in refs(rows), effect)
                self.assertEqual(caught.exception.reason, reason)
                effect.assert_not_called()
                self.assert_closed(later)
                self.assert_closed(cut)

    def test_a_second_write_needs_a_new_read(self):
        cut = self.read()[1]
        cuts.write(self.store, cut, lambda rows: True, partial(self.append, "own-1"))
        self.assert_closed(cut)
        rows, cut = self.read()
        self.assertEqual(refs(rows)[-1], "own-1")
        cuts.write(self.store, cut, lambda rows: not rows, partial(self.append, "own-2"))


class F4OrderNumbers(base.LedgerFiles):
    def test_every_short_history(self):
        """Order numbers only exist with an order file, and then every read is the strict one."""
        histories = [(), *((a,) for a in (1, 3)), *product((1, 3, None), repeat=2)]
        for main, usage in product(histories, repeat=2):
            for path in self.root.iterdir():
                path.unlink()
            self.order.write_bytes(b"S" * 9)
            names = iter("abcdefgh")
            self.raw(b"".join(line(next(names), order) for order in main))
            self.raw(b"".join(line(next(names), order) for order in usage), self.usage)
            self.assert_strict_path()
            for path, number in product((self.path, self.usage), (None, 0, 1, 2, 3, 4)):
                before = path.read_bytes()
                self.raw(line("new", number), path)
                self.assert_strict_path()
                path.write_bytes(before)


class F5RowsAndCutComeTogether(base.LedgerFiles):
    """A cut proves the rows that were returned with it. There is no reading to start again or to share half read."""

    def test_two_reads(self):
        for name, change in ("rewritten", partial(self.rewrite, keep_time=True)), ("unchanged", lambda: None), \
                ("appended", partial(self.append, "third")):
            with self.subTest(between=name):
                self.reset()
                first, old = self.read()
                change()
                second, new = self.read()
                self.assertEqual(second + cuts.compare(self.store, new).rows, self.strict())
                if name == "rewritten":
                    self.assertNotEqual(first, second)
                    self.ended(old, "replaced")
                    self.assertEqual(cuts.compare(self.store, new).rows, ())
                else:
                    self.assertEqual(first + cuts.compare(self.store, old).rows, self.strict())

    def test_a_read_inside_another(self):
        """The file changes after the outer read passed its rows, and a complete read runs before the outer one ends."""
        decode, inner = self.store.ledger._decode_lines, []

        def racing(lines, *args):
            for number, item in enumerate(decode(lines, *args)):
                yield item
                if number == 1 and not inner:
                    inner.append(None)
                    self.rewrite(self.archive(1), keep_time=True)
                    inner[0] = self.read()

        with mock.patch.object(self.store.ledger, "_decode_lines", racing):
            outer, cut = self.read()
        rows, later = inner[0]
        self.assertEqual(rows + cuts.compare(self.store, later).rows, self.strict())
        self.assertNotEqual(outer, self.strict())
        self.ended(cut, "replaced")

    def test_a_read_that_fails_returns_no_cut(self):
        self.raw(b"[]\n")
        with self.assertRaises(ValueError):
            cuts.read(self.store)


class F6ArchiveNumbers(base.LedgerFiles):
    """A rotation names its archive one above the highest archive or rollup, and 1 when there is none."""

    def test_numbers(self):
        cases = {
            "first ever": ((), 1, True), "first ever, 0": ((), 0, False), "first ever, 2": ((), 2, False),
            "first ever, 9": ((), 9, False), "next": ((1,), 2, True), "skipped": ((1,), 3, False),
            "repeated": ((1,), 1, False), "decreasing": ((1,), 0, False), "after a gap in the history": ((1, 4), 5, True),
            "inside that gap": ((1, 4), 2, False), "last width": ((9,), 10, True),
        }
        for name, (known, number, valid) in cases.items():
            with self.subTest(case=name):
                self.reset()
                self.archive(1).unlink()
                for old in known:
                    self.put(self.archive(old), line(f"old-{old}"))
                rows, cut = self.read()
                os.replace(self.path, self.archive(number))
                self.append("new")
                if valid:
                    self.assertEqual(rows + cuts.compare(self.store, cut).rows, self.strict())
                else:
                    self.ended(cut)

    def rollup(self, number):
        self.put(self.root / f"{self.path.name}.rollup-{number:016d}", line("rolled-up"))

    def publish(self, number):
        self.put(self.root / f"{self.path.name}.rollup", b'{"version":1,"through":"%016d","sources":{}}' % number)

    def test_rollups(self):
        for archives, number, valid in ((False, 5, True), (False, 1, False), (False, 6, False), (True, 6, True), (True, 5, False)):
            with self.subTest(archives=archives, number=number):
                self.reset()
                self.archive(1).unlink()
                self.rollup(4)
                self.publish(4)
                if archives:
                    self.put(self.archive(5), line("fifth"))
                rows, cut = self.read()
                os.replace(self.path, self.archive(number))
                self.append("new")
                if valid:
                    self.assertEqual(rows + cuts.compare(self.store, cut).rows, self.strict())
                else:
                    self.ended(cut)

    def test_a_rollup_file_that_is_not_published_still_counts(self):
        """The writer also counts files left by a rollup that did not finish."""
        self.rollup(7)
        rows, cut = self.read()
        self.store.ledger._rotate_locked(str(self.path), 1)
        self.assertTrue(self.archive(8).exists())
        self.append("new")
        self.assertEqual(rows + cuts.compare(self.store, cut).rows, self.strict())

    def test_a_rollup_after_the_read(self):
        cut = self.read()[1]
        self.rollup(1)
        self.publish(1)
        self.archive(1).unlink()
        self.ended(cut, "gap")

    def test_split_layout(self):
        for path, number in product((self.path, self.usage), (0, 2, 9)):
            with self.subTest(stream=path.name, number=number):
                self.reset(split=True)
                self.archive(1, path).unlink()
                os.replace(path, self.archive(number, path))
                self.append("new", path=path)
                self.assert_strict_path()


class F7UnfinishedFiles(base.LedgerFiles):
    """A file that ends inside a row was not read to a row boundary, whatever its place."""

    def test_files_that_end_inside_a_row(self):
        self.reset()
        for place in "last archive", "earlier archive", "active":
            with self.subTest(place=place):
                self.reset()
                if place == "earlier archive":
                    self.rotate()
                    self.append("third")
                self.raw(line("unfinished")[:-1], self.path if place == "active" else self.archive(1))
                found = cuts.read(self.store)
                self.assertEqual((found.rows, found.cut, found.reason), (self.strict(), None, "partial-row"))

    def test_half_a_row_is_the_error_of_a_strict_read(self):
        for path in self.archive(1), self.path:
            with self.subTest(path=path.name):
                self.reset()
                self.raw(b'{"event":', path)
                with self.assertRaisesRegex(ValueError, "repair malformed review ledger row"):
                    cuts.read(self.store)

    def test_rows_left_unfinished_after_the_read(self):
        def rotate():
            self.rotate()
            self.append("third")

        for name, after in ("active", lambda: None), ("rotated", rotate):
            with self.subTest(file=name):
                self.reset()
                cut = self.read()[1]
                self.raw(line("unfinished")[:-1])
                after()
                self.ended(cut, "partial-row")

    def test_empty_files(self):
        for name, rotate in product(("archive", "active"), (False, True)):
            with self.subTest(file=name, rotate=rotate):
                self.reset()
                os.truncate(self.archive(1) if name == "archive" else self.path, 0)
                rows, cut = self.read()
                if rotate:
                    self.rotate()
                self.append("third")
                self.assertEqual(rows + cuts.compare(self.store, cut).rows, self.strict())

    def test_split_layout(self):
        for stream, place in product((self.path, self.usage), ("archive", "active")):
            with self.subTest(stream=stream.name, place=place):
                self.reset(split=True)
                self.raw(line("unfinished", 0)[:-1], self.archive(1, stream) if place == "archive" else stream)
                self.assert_strict_path()
