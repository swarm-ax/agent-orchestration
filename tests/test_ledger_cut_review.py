"""Findings F1 to F7 of the first review of #3585, each with its neighbours.

A reused read is sound when it is refused, or when its rows and its tail start a strict read of the files as they are.
"""

from contextlib import ExitStack, contextmanager
from functools import partial
from itertools import product
import os
from unittest import mock

from tests import test_ledger_cut as base

setUpModule = base.setUpModule
cuts, line = base.cuts, base.line


class ReviewCase(base.LedgerFiles):
    def two_streams(self):
        """Give both streams an archive and an active file, in the split layout."""
        self.reset(split=True)
        self.append("usage-archived", path=self.usage)
        self.rotate(self.usage)
        self.append("usage-first", "usage-second", path=self.usage)

    def refused(self, result):
        if isinstance(result, cuts.Pending):
            self.fail(f"accepted with {len(result.rows)} new rows")
        if not isinstance(result, cuts.Refusal):
            self.fail(f"accepted: {type(result).__name__}")

    def sound(self, rows, result):
        if isinstance(result, cuts.Refusal):
            return
        held = [row["ref"] for _, row in [*rows, *result.rows]]
        try:
            strict = [row["ref"] for _, row in self.strict()]
        except ValueError:
            self.fail("accepted a ledger that a strict read rejects")
        self.assertEqual(held, strict[:len(held)], "accepted rows that differ from a strict read")


class F1ChangeInsideTheCheck(ReviewCase):
    """A byte changes after its file was hashed and before the check ends."""

    @contextmanager
    def barrier(self, number, change):
        """Run `change` at one point: after each hash, before the rows are merged, or before the last look at the files."""
        reached = []

        def reach():
            reached.append(None)
            if len(reached) == number + 1:
                change()

        def wrap(name, when):
            function = getattr(cuts._Check, name)

            def call(*args, **kwargs):
                if when == "before":
                    reach()
                result = function(*args, **kwargs)
                if when == "after":
                    reach()
                return result

            return mock.patch.object(cuts._Check, name, call)

        with ExitStack() as stack:
            for name, when in ("_prove", "after"), ("_rows", "before"), ("settle", "before"):
                stack.enter_context(wrap(name, when))
            yield reached

    def every_barrier(self, prepare, tail, change, judge):
        number = 0
        while True:
            prepare()
            rows, cut = self.read()
            tail()
            with self.barrier(number, change) as reached:
                result = cuts.pending(self.store, cut)
            if len(reached) <= number:
                self.assertGreater(number, 2)
                return
            with self.subTest(barrier=number):
                judge(rows, result)
            number += 1

    def files(self, split):
        yield "archive", self.archive(1)
        yield "active", self.path
        if split:
            yield "usage archive", self.archive(1, self.usage)
            yield "usage active", self.usage

    def test_a_changed_row(self):
        def then_append(path):
            self.rewrite(path)
            self.append("late", path=path)

        kinds = {"same size, time restored": partial(self.rewrite, keep_time=True), "same size": self.rewrite,
                 "longer": then_append, "shorter": lambda path: os.truncate(path, 3)}
        for split in (False, True):
            for (name, path), (kind, change) in product(self.files(split), kinds.items()):
                with self.subTest(file=name, split=split, change=kind):
                    self.every_barrier(self.two_streams if split else self.reset, lambda: None, partial(change, path),
                                       lambda rows, result: self.refused(result))

    def test_both_streams_change_together(self):
        def change():
            for path in self.path, self.usage:
                self.rewrite(path, keep_time=True)

        self.every_barrier(self.two_streams, lambda: None, change, lambda rows, result: self.refused(result))

    def test_a_changed_new_row(self):
        """A row after the cut changes, in the active file or in the one just rotated. Before its read, the change is just data."""
        def rotate():
            self.append("third")
            self.rotate()
            self.append("fourth")

        offset = len(line("first") + line("second"))
        for name, tail, target in (("active", partial(self.append, "third"), self.path),
                                   ("rotated", rotate, self.archive(2)), ("new active", rotate, self.path)):
            with self.subTest(file=name):
                change = partial(self.rewrite, target, keep_time=True, offset=0 if name == "new active" else offset)
                self.every_barrier(self.reset, tail, change, self.sound)

    def test_the_order_file(self):
        kinds = {"shorter": lambda: os.truncate(self.order, 1), "empty": lambda: os.truncate(self.order, 0),
                 "other layout": lambda: self.order.write_bytes(b"M" * self.order.stat().st_size),
                 "grown in the other layout": partial(self.raw, b"M", self.order), "removed": self.order.unlink,
                 "replaced": lambda: self.put(self.order, self.order.read_bytes())}
        for kind, change in kinds.items():
            with self.subTest(change=kind):
                self.every_barrier(self.two_streams, lambda: None, change, lambda rows, result: self.refused(result))

    def test_the_order_file_appears(self):
        self.every_barrier(self.reset, lambda: None, lambda: self.order.write_bytes(b"S"),
                           lambda rows, result: self.refused(result))

    def test_an_append_or_a_rotation_stays_sound(self):
        def rotate(path):
            self.rotate(path)
            self.append("late", path=path)

        for split in (False, True):
            for path in (self.path, self.usage) if split else (self.path,):
                for kind, change in ("append", partial(self.append, "late", path=path)), ("rotation", partial(rotate, path)):
                    with self.subTest(stream=path.name, split=split, change=kind):
                        self.every_barrier(self.two_streams if split else self.reset, lambda: None, change, self.sound)


class F2ForeignRowsAroundAnOwnWrite(ReviewCase):
    """The writer locks one stream, so another writer can change the other one until the own write is registered."""

    def test_foreign_rows(self):
        paths = {"main": self.path, "usage": self.usage}
        for (own_name, own), (foreign_name, foreign) in product(paths.items(), repeat=2):
            if own == foreign:
                continue
            for when, own_rotates, foreign_rotates in product(("before", "after"), (False, True), (False, True)):
                with self.subTest(own=own_name, foreign=foreign_name, when=when, own_rotates=own_rotates,
                                  foreign_rotates=foreign_rotates):
                    self.two_streams()
                    views = cuts.Views(self.store)
                    views.add(self.read()[1], lambda row: row["ref"] == "foreign")

                    def write(name, path, rotates):
                        if rotates:
                            self.rotate(path)
                        self.append(name, path=path)

                    steps = [partial(write, "foreign", foreign, foreign_rotates), partial(write, "own", own, own_rotates)]
                    wrote = views.own_write()
                    for step in steps if when == "before" else reversed(steps):
                        step()
                    wrote()
                    self.refused(views.advance())

    def test_own_rows_in_both_streams(self):
        self.two_streams()
        seen = []
        views = cuts.Views(self.store)
        views.add(self.read()[1], lambda row: row["ref"] == "foreign", lambda rest: seen.extend(rest.rows))
        wrote = views.own_write()
        self.append("own-main")
        self.append("foreign", path=self.usage)
        self.append("own-usage", path=self.usage)
        wrote()
        self.refused(views.advance())


class F3FailedCheckBeforeAnOwnWrite(ReviewCase):
    """The check before the write fails only for a view that the write drops."""

    def test_reasons(self):
        big = "x" * (cuts.SUFFIX_BYTES // 2)

        def rotated():
            self.rotate()
            self.append("third")

        # Steps between the two readings, and steps after them. The kept view reads later, so only the dropped one fails.
        cases = {
            "relevant": ((), (partial(self.append, "foreign"),)),
            "relevant, already read by the kept view": ((partial(self.append, "foreign"),), ()),
            "replaced": ((self.rewrite,), ()),
            "truncated": ((lambda: os.truncate(self.path, len(line("first"))),), ()),
            "second-rotation": ((rotated, rotated), ()),
            "too-long": ((partial(self.append, big),), (partial(self.append, big),)),
        }
        for (reason, (between, after)), keep in product(cases.items(), (True, False)):
            with self.subTest(reason=reason, kept_view=keep):
                self.reset()
                views = cuts.Views(self.store)
                views.add(self.read()[1], lambda row: row["ref"] == "foreign", outlives_write=False)
                for step in between:
                    step()
                if keep:
                    views.add(self.read()[1], lambda row: False)
                for step in after:
                    step()
                wrote = views.own_write()
                self.append("own")
                wrote()
                self.refused(views.advance())

    def test_a_second_own_write_does_not_clear_the_failure(self):
        views = cuts.Views(self.store)
        views.add(self.read()[1], lambda row: False)
        views.add(self.read()[1], lambda row: row["ref"] == "foreign", outlives_write=False)
        self.append("foreign")
        for name in ("own-1", "own-2"):
            wrote = views.own_write()
            self.append(name)
            wrote()
        self.refused(views.advance())


class F4OrderNumbers(ReviewCase):
    """A strict read merges by the numbers as they are, even if a stream holds them out of sequence."""

    def outcome(self, main, usage, path, number):
        for file in self.root.iterdir():
            file.unlink()
        self.order.write_bytes(b"S" * 9)
        names = iter("abcdefgh")
        self.raw(b"".join(line(next(names), order) for order in main))
        self.raw(b"".join(line(next(names), order) for order in usage), self.usage)
        rows, cut = self.read()
        self.assertEqual(rows, self.strict())
        self.raw(line("new", number), path)
        rest = cut if isinstance(cut, cuts.Refusal) else cuts.pending(self.store, cut)
        return isinstance(rest, cuts.Refusal) or rows + list(rest.rows) == self.strict()

    def test_every_short_history(self):
        histories = [(), *((a,) for a in (1, 3)), *product((1, 3, None), repeat=2)]

        def falls(history):
            return any(a is not None and b is not None and b < a for a, b in zip(history, history[1:]))

        def kind(main, usage):
            if None in (*main, *usage):
                return "a row without a number"
            return {(False, False): "increasing", (True, False): "main decreases", (False, True): "usage decreases",
                    (True, True): "both decrease"}[falls(main), falls(usage)]

        wrong, total = {}, {}
        for main, usage in product(histories, repeat=2):
            for path, number in product((self.path, self.usage), (None, 0, 1, 2, 3, 4)):
                name = kind(main, usage)
                total[name] = total.get(name, 0) + 1
                if not self.outcome(main, usage, path, number):
                    wrong.setdefault(name, []).append((main, usage, path.name, number))
        for name, count in total.items():
            with self.subTest(history=name):
                self.assertFalse(wrong.get(name), f"{len(wrong.get(name, ()))} of {count} histories have other positions")


class F5OneReadingReadTwice(ReviewCase):
    """A cut must belong to the rows that its consumer holds."""

    def judge(self, reading, *consumers):
        cut = reading.cut()
        result = cut if isinstance(cut, cuts.Refusal) else cuts.pending(self.store, cut)
        for rows in consumers:
            self.sound(rows, result)

    def second(self, reading, method):
        """Read again. A reading may refuse a second use with an error."""
        try:
            return [row for _, row in reading.rows()] if method == "rows" else list(reading.lines())
        except (RuntimeError, ValueError):
            return None

    def test_one_after_the_other(self):
        for method in ("rows", "lines"):
            for name, change in ("rewritten", self.rewrite), ("unchanged", lambda: None), ("appended", partial(self.append, "x")):
                with self.subTest(second=method, between=name):
                    self.reset()
                    reading = cuts.Reading(self.store)
                    first = list(reading.rows())
                    change()
                    self.second(reading, method)
                    self.judge(reading, first)

    def test_a_cut_taken_before_the_second_read(self):
        reading = cuts.Reading(self.store)
        list(reading.rows())
        cut = reading.cut()
        self.rewrite()
        self.second(reading, "rows")
        self.refused(cuts.pending(self.store, cut))

    def test_interleaved(self):
        """Two iterators share one reading. The file changes after the first has passed its rows."""
        for last in ("first", "second"):
            with self.subTest(finishes_last=last):
                self.reset()
                reading = cuts.Reading(self.store)
                one = reading.rows()
                held = [next(one), next(one)]
                self.rewrite()
                try:
                    two = reading.rows()
                    other = [next(two)]
                    if last == "first":
                        other.extend(two)
                        held.extend(one)
                    else:
                        held.extend(one)
                        other.extend(two)
                except (RuntimeError, ValueError):
                    continue
                self.judge(reading, held, other)

    def test_a_second_read_that_stops_early(self):
        reading = cuts.Reading(self.store)
        rows = list(reading.rows())
        try:
            next(reading.rows())
        except (RuntimeError, ValueError):
            pass
        self.judge(reading, rows)

    def test_views_that_share_one_cut(self):
        reading = cuts.Reading(self.store)
        list(reading.rows())
        views, seen = cuts.Views(self.store), ([], [])
        for rows in seen:
            views.add(reading.cut(), lambda row: False, lambda rest, rows=rows: rows.extend(rest.lines))
        self.append("third")
        self.assertIsNone(views.advance())
        self.assertEqual(seen, ([line("third")], [line("third")]))


class F6ArchiveNumbers(ReviewCase):
    """A rotation names its archive one above the highest known number, and 1 when there is none."""

    def test_numbers(self):
        cases = {
            "first ever": ((), 1, True), "first ever, 0": ((), 0, False), "first ever, 2": ((), 2, False),
            "first ever, 9": ((), 9, False),
            "next": ((1,), 2, True), "skipped": ((1,), 3, False), "repeated": ((1,), 1, False), "decreasing": ((1,), 0, False),
            "after a gap in the history": ((1, 4), 5, True), "inside that gap": ((1, 4), 2, False),
            "last width": ((9,), 10, True),
        }
        for split in (False, True):
            for path in (self.path, self.usage) if split else (self.path,):
                for name, (known, number, valid) in cases.items():
                    with self.subTest(case=name, stream=path.name, split=split):
                        self.two_streams() if split else self.reset()
                        self.archive(1, path).unlink()
                        for old in known:
                            self.put(self.archive(old, path), line(f"old-{old}", 0 if split else None))
                        rows, cut = self.read()
                        os.replace(path, self.archive(number, path))
                        self.append("new", path=path)
                        rest = cuts.pending(self.store, cut)
                        if valid:
                            self.assertIsInstance(rest, cuts.Pending)
                            self.assertEqual(rows + list(rest.rows), self.strict())
                        else:
                            self.refused(rest)


class F7UnfinishedFiles(ReviewCase):
    """A file that ends inside a row was not read to a row boundary, whatever its place."""

    def test_files_that_end_inside_a_row(self):
        whole, broken = line("unfinished", 0)[:-1], b'{"event":'
        for split in (False, True):
            for stream in (self.path, self.usage) if split else (self.path,):
                for place, (ending, data) in product(("archive", "active"), (("whole row", whole), ("half row", broken))):
                    with self.subTest(split=split, stream=stream.name, place=place, ending=ending):
                        self.two_streams() if split else self.reset()
                        self.raw(data, self.archive(1, stream) if place == "archive" else stream)
                        reading = cuts.Reading(self.store)
                        for _ in reading.rows(validate=False):
                            pass
                        self.refused(reading.cut())

    def test_an_earlier_archive(self):
        self.rotate()
        self.append("third")
        self.raw(line("unfinished")[:-1], self.archive(1))
        self.refused(self.read()[1])

    def test_a_row_left_unfinished_by_the_rotation(self):
        cut = self.read()[1]
        self.raw(line("unfinished")[:-1])
        self.rotate()
        self.append("third")
        self.refused(cuts.pending(self.store, cut))

    def test_empty_files(self):
        """Nothing was cut short in an empty file, so an exact result is as good as a refusal."""
        def empty_then_rotate():
            os.truncate(self.path, 0)

        for name, change in ("archive", lambda: os.truncate(self.archive(1), 0)), ("active", empty_then_rotate):
            for rotate in (False, True):
                with self.subTest(file=name, rotate=rotate):
                    self.reset()
                    change()
                    rows, cut = self.read()
                    if rotate:
                        self.rotate()
                    self.append("third")
                    self.sound(rows, cut if isinstance(cut, cuts.Refusal) else cuts.pending(self.store, cut))
