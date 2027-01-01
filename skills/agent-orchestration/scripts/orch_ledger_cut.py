"""Read a ledger once, then prove that the bytes of that read are unchanged and which rows follow them."""

from dataclasses import dataclass, replace
import hashlib
from heapq import merge
import io
from itertools import islice
import os
import re
from typing import Callable

SUFFIX_BYTES = 256 * 1024
_BLOCK = 1024 * 1024
_ORDER = re.compile(r'^\{"_ledger_order":(\d{1,20}),')
_NUMBER = re.compile(r"[0-9]{16}\Z")


@dataclass(frozen=True)
class Refusal:
    """The read must not be reused. It is never an empty suffix."""

    reason: str


@dataclass(frozen=True)
class Segment:
    """The bytes [0, size) of one file, hashed while they fed the read."""

    path: str
    device: int
    inode: int
    size: int
    digest: bytes


@dataclass(frozen=True)
class Stream:
    path: str
    archives: tuple
    active: Segment | None  # None only when the stream had no file at all
    order: int = 0  # order of its last row in the split layout


@dataclass(frozen=True)
class Cut:
    """Where one read ended. Nothing here is taken from metadata read after the rows."""

    mode: bytes | None  # None in the single layout
    order: Segment | None
    streams: tuple
    lines: int  # the position that a strict read gives to the next row
    last: tuple = (0, 0)  # order and stream of the last row
    rotated: bool = False


@dataclass(frozen=True)
class Pending:
    """The complete rows after a cut, as a strict read of the whole ledger returns them."""

    lines: tuple  # bytes, without the order prefix
    rows: tuple  # ((position, row), ...)
    cut: Cut  # the cut once the reader holds these rows


class _Refused(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.refusal = Refusal(reason)


class _Hashed(io.RawIOBase):
    """Hash the bytes that a reader takes from `stream`."""

    def __init__(self, stream):
        self.stream, self.size, self.digest, self.last = stream, 0, hashlib.sha256(), b""

    def readable(self):
        return True

    def readinto(self, buffer):
        count = self.stream.readinto(buffer)
        if count:
            view = memoryview(buffer)[:count]
            self.digest.update(view)
            self.size, self.last = self.size + count, bytes(view[-1:])
        return count

    def segment(self, path):
        info = os.fstat(self.stream.fileno())
        return Segment(path, info.st_dev, info.st_ino, self.size, self.digest.digest())


def _order_file(store):
    """Read the order file. Its last byte names the layout."""
    try:
        with open(store.order, "rb") as stream:
            source = _Hashed(stream)
            last = b""
            while chunk := source.read(_BLOCK):
                last = chunk[-1:]
            return source.segment(store.order), last or None
    except FileNotFoundError:
        return None, None


class Reading:
    """One strict read of a ledger, as `JsonlStore.lines` does it, that can prove later what it consumed.

    Derive every view that must agree from the same reading. Read it to the end before asking for its cut.
    """

    def __init__(self, store):
        self.store, self._refusal, self._cut = store, Refusal("incomplete-read"), None

    def rows(self, *, validate=True):
        return self.store.ledger._decode_lines(self.lines(), True, validate)

    def lines(self):
        store, self._refusal, self._cut = self.store, Refusal("incomplete-read"), None
        problems, streams, count, last = [], {}, 0, (0, 0)
        order, mode = _order_file(store)
        if not store.ordered():
            for item in self._stream(store.path, streams, problems):
                count += 1
                yield item
        else:
            paths = (store.path, store.usage)
            tagged = (self._tagged(index, path, streams, problems) for index, path in enumerate(paths))
            for number, index, item in merge(*tagged, key=lambda entry: entry[0]):
                count, last = count + 1, (number, index)
                yield item
            if order is None:
                problems.append("order")
        for path in (store.path, store.usage):
            streams.setdefault(path, Stream(path, (), None))
        self._cut = Cut(mode, order, (streams[store.path], streams[store.usage]), count, last)
        self._refusal = Refusal(problems[0]) if problems else None

    def cut(self):
        return self._refusal or self._cut

    def _tagged(self, index, path, streams, problems):
        number = 0
        for name, line_number, line in self._stream(path, streams, problems):
            if match := _ORDER.match(line):
                number = int(match[1])
                line = "{" + line[match.end():]
            yield number, index, (name, line_number, line)
        streams[path] = replace(streams[path], order=number)

    def _stream(self, path, streams, problems):
        """Yield what `_ledger_lines` yields, from one snapshot, and hash every byte on the way."""
        ledger, emitted, archived = self.store.ledger, 0, []
        with ledger._ledger_snapshot(path, binary=True) as (archives, active):
            for archive in archives:
                try:
                    stream = open(archive, "rb")
                except FileNotFoundError:
                    # A rollup replaced the archives. The plain reader knows how to go on, but these bytes are gone.
                    problems.append("gap")
                    break
                with stream:
                    source = _Hashed(stream)
                    for number, line in enumerate(_text(source), 1):
                        emitted += 1
                        yield archive, number, line
                    archived.append(source.segment(archive))
            else:
                segment = None
                if active is not None:
                    source = _Hashed(active)
                    for number, line in enumerate(_text(source), 1):
                        yield path, number, line
                    segment = source.segment(path)
                    if source.size and source.last != b"\n":
                        problems.append("partial-row")
                elif archives:
                    problems.append("no-active")
                streams[path] = Stream(path, tuple(archived), segment)
                return
        streams[path] = Stream(path, (), None)
        yield from islice(ledger._ledger_lines(path), emitted, None)


def _text(source):
    return io.TextIOWrapper(io.BufferedReader(source, _BLOCK), encoding="utf-8")


def _identity(stamp):
    return stamp and tuple(stamp[:2])


class _Check:
    """Compare cuts with the files as they are now. Hash each segment once, however many cuts share it."""

    def __init__(self, store, *, trusted=()):
        self.store, self.hashed = store, {}
        self.trusted = frozenset(trusted)
        self.manifest = self._manifest()

    def _manifest(self):
        store = self.store
        try:
            info = os.stat(store.order)
            order = info.st_dev, info.st_ino, info.st_size
        except FileNotFoundError:
            order = None
        return order, store.stream_revision(store.path), store.stream_revision(store.usage)

    def settle(self):
        """Refuse if a file was replaced, rotated, cut or rewritten while it was compared. Later appends may stay."""
        before, after = self.manifest, self._manifest()
        for old, new in zip(before[1:], after[1:]):
            if [(name, _identity(stamp)) for name, stamp in old] != [(name, _identity(stamp)) for name, stamp in new]:
                raise _Refused("changed")
            if any(was and (now[2] < was[2] or now[2] == was[2] and now[3] != was[3])
                   for (_, was), (_, now) in zip(old, new)):
                raise _Refused("changed")
        if _identity(before[0]) != _identity(after[0]):
            raise _Refused("changed")

    def pending(self, cut, limit):
        size, found, rotations = 0, [], int(cut.rotated)
        for stream, manifest in zip(cut.streams, self.manifest[1:]):
            parts, rotated = self._parts(stream, manifest)
            rotations += rotated
            if rotations > 1:
                raise _Refused("second-rotation")
            data, active = self._read(stream, parts, None if limit is None else limit - size)
            size += len(data)
            known = (*stream.archives, active[0]) if rotated else stream.archives
            found.append((data, replace(stream, archives=known, active=active[-1])))
        mode, order = self._order(cut)
        return self._rows(cut, found, mode, order, bool(rotations))

    def _parts(self, stream, manifest):
        """Return the (path, stamp) pairs that follow the archives of the cut, oldest first, and the rotations."""
        *archives, (path, active) = manifest
        known = len(stream.archives)
        if [name for name, _ in archives[:known]] != [segment.path for segment in stream.archives]:
            raise _Refused("gap")
        for segment, (name, stamp) in zip(stream.archives, archives):
            if not stamp or stamp[2] != segment.size:
                raise _Refused("truncated" if stamp and stamp[2] < segment.size else "replaced")
            if segment not in self.trusted:
                self._prove(segment, name, stamp)
        added = archives[known:]
        if stream.active is None:
            if added:
                raise _Refused("gap")
            return ([(path, active)] if active else []), 0
        if len(added) > 1:
            raise _Refused("second-rotation")
        if not active or (added and not active[2]):
            raise _Refused("no-active")
        if not added:
            return [(path, active)], 0
        name = added[0][0]
        if not name.startswith(path + ".archive-") or (known and not _follows(archives[known - 1][0], name)):
            raise _Refused("gap")
        return [added[0], (path, active)], 1

    def _prove(self, segment, name, stamp, suffix=0):
        """Hash the prefix of `segment` again and return its hash and `suffix` bytes after it.

        Metadata can only rule a file out. Equal size and times do not prove equal bytes.
        """
        if _identity(stamp) != (segment.device, segment.inode):
            raise _Refused("replaced")
        if stamp[2] < segment.size:
            raise _Refused("truncated")
        key = segment, name
        if not suffix and key in self.hashed:
            return self.hashed[key].copy(), b""
        with open(name, "rb") as stream:
            _same_file(stream, stamp)
            digest = hashlib.sha256()
            left = segment.size
            while left and (chunk := stream.read(min(left, _BLOCK))):
                digest.update(chunk)
                left -= len(chunk)
            if left:
                raise _Refused("truncated")
            if digest.digest() != segment.digest:
                raise _Refused("replaced")
            data = stream.read(suffix) if suffix else b""
            _same_file(stream, stamp)
        self.hashed[key] = digest.copy()
        return digest, data

    def _read(self, stream, parts, room):
        """Return the bytes after the cut and the new segments. The new hash never comes from a second read."""
        data, segments, prior = b"", [], stream.active
        for path, stamp in parts:
            start = prior or Segment(path, stamp[0], stamp[1], 0, hashlib.sha256().digest())
            size = stamp[2] - start.size
            if size < 0:
                raise _Refused("replaced" if _identity(stamp) != (start.device, start.inode) else "truncated")
            if room is not None and len(data) + size > room:
                raise _Refused("too-long")
            digest, part = self._prove(start, path, stamp, size)
            if len(part) != size:
                raise _Refused("truncated")
            if part and not part.endswith(b"\n"):
                raise _Refused("partial-row")
            digest.update(part)
            segments.append(Segment(path, stamp[0], stamp[1], stamp[2], digest.digest()))
            data, prior = data + part, None
        return data, segments or [None]

    def _order(self, cut):
        """The order file may only grow, and only in the same layout."""
        stamp = self.manifest[0]
        if cut.order is None:
            if stamp or self.store.ordered():
                raise _Refused("order")
            return None, None
        if not stamp or _identity(stamp) != (cut.order.device, cut.order.inode) or stamp[2] < cut.order.size:
            raise _Refused("order")
        try:
            digest, data = self._prove(cut.order, cut.order.path, stamp, stamp[2] - cut.order.size)
        except _Refused:
            raise _Refused("order") from None
        if data and (cut.mode not in (b"S", b"M") or data.strip(cut.mode)):
            raise _Refused("order")
        digest.update(data)
        return cut.mode, replace(cut.order, size=stamp[2], digest=digest.digest())

    def _rows(self, cut, found, mode, order, rotated):
        streams, tagged, last = [], [], cut.last
        for index, (data, stream) in enumerate(found):
            if b"\r" in data:
                raise _Refused("undecodable")
            try:
                lines = [line + "\n" for line in data.decode("utf-8").split("\n")[:-1]]
            except UnicodeError:
                raise _Refused("undecodable") from None
            if cut.order is None:
                if index and lines:
                    raise _Refused("order")
                tagged.append([(0, index, line) for line in lines])
            else:
                number, entries = stream.order, []
                for line in lines:
                    if match := _ORDER.match(line):
                        number, line = int(match[1]), "{" + line[match.end():]
                    entries.append((number, index, line))
                stream = replace(stream, order=number)
                tagged.append(entries)
            streams.append(stream)
        entries = list(merge(*tagged, key=lambda entry: entry[0]))
        if cut.order is not None:
            for number, index, _ in entries:
                # A strict read would put this row before one that the cut already holds.
                if (number, index) < last:
                    raise _Refused("order")
                last = number, index
        lines = tuple(line.encode("utf-8") for _, _, line in entries)
        try:
            texts = ((self.store.path, number, line) for number, (_, _, line) in enumerate(entries, 1))
            rows = tuple((cut.lines + position, row) for position, row in self.store.ledger._decode_lines(texts, True, True))
        except (ValueError, RecursionError):
            raise _Refused("undecodable") from None
        return Pending(lines, rows, Cut(mode, order, tuple(streams), cut.lines + len(lines), last, rotated))


def _follows(previous, name):
    before, after = _NUMBER.search(previous), _NUMBER.search(name)
    return bool(before and after) and int(after[0]) == int(before[0]) + 1


def _same_file(stream, stamp):
    info = os.fstat(stream.fileno())
    if (info.st_dev, info.st_ino) != tuple(stamp[:2]):
        raise _Refused("replaced")
    if info.st_size < stamp[2]:
        raise _Refused("truncated")


def _compare(store, cuts, limit, trusted=()):
    """Return one `Pending` for each cut, all at the same point of the ledger, or one refusal."""
    try:
        check = _Check(store, trusted=trusted)
        found = [check.pending(cut, limit) for cut in cuts]
        check.settle()
        return found
    except _Refused as error:
        return error.refusal
    except FileNotFoundError:
        return Refusal("gap")
    except OSError:
        return Refusal("unreadable")


def pending(store, cut, *, limit=SUFFIX_BYTES):
    """Prove that the bytes of `cut` are unchanged and return the rows after it, across at most one rotation.

    Call it under the reviews lock before accepting the prepared result, and again in the guard of each write.
    """
    found = _compare(store, [cut], limit)
    return found if isinstance(found, Refusal) else found[0]


@dataclass
class View:
    """One prepared result. `extend` cannot refuse, so every reason to refuse a row belongs in `invalidates`."""

    cut: Cut
    invalidates: Callable  # (row) -> bool
    extend: Callable | None  # (Pending) -> None
    outlives_write: bool  # False when a write of this command makes the view stale


class Views:
    """The views of one preparation. They move together or not at all."""

    def __init__(self, store):
        self.store, self.held, self.refusal = store, [], None

    def add(self, cut, invalidates, extend=None, *, outlives_write=True):
        """Register a view. A refused cut leaves the whole preparation without a reusable view."""
        if isinstance(cut, Refusal):
            self.refusal = self.refusal or cut
        else:
            self.held.append(View(cut, invalidates, extend, outlives_write))

    def advance(self):
        """Check every view at one point of the ledger, then give each the rows it lacks. Return a refusal or None."""
        if self.refusal:
            return self.refusal
        found = _compare(self.store, [view.cut for view in self.held], SUFFIX_BYTES)
        if isinstance(found, Refusal):
            return found
        for view, rest in zip(self.held, found):
            if any(view.invalidates(row) for _, row in rest.rows):
                return Refusal("relevant")
        self._extend(found)
        return None

    def own_write(self):
        """Call under the writer lock just before a write of this command, and call the result just after it.

        The own rows join the views that outlive the write, without a relevance check. If a foreign change did not
        clear before the write, the next `advance` still refuses it.
        """
        clean = self.advance() is None

        def wrote():
            self.held = [view for view in self.held if view.outlives_write]
            if not clean or not self.held:
                return
            # The archives were hashed just before the write. Their digests stay in the cut for the next check.
            trusted = [segment for view in self.held for stream in view.cut.streams for segment in stream.archives]
            # A rotation made by this write does not use up the one that the preparation may cross.
            cuts = [replace(view.cut, rotated=False) for view in self.held]
            found = _compare(self.store, cuts, None, trusted)
            if isinstance(found, Refusal):
                self.refusal = found
                return
            self._extend([replace(rest, cut=replace(rest.cut, rotated=view.cut.rotated))
                          for view, rest in zip(self.held, found)])

        return wrote

    def _extend(self, found):
        for view, rest in zip(self.held, found):
            if rest.lines and view.extend:
                view.extend(rest)
            view.cut = rest.cut
