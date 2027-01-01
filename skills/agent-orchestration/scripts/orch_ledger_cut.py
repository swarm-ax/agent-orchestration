"""Read a ledger once, and prove later that those bytes are unchanged and which rows follow them.

This covers the layout with one stream. With an order file or a usage stream, every read takes the strict path of the
store and has no cut. An editor that ignores the ledger locks can still change a file after the last comparison.
"""

from dataclasses import dataclass, field, replace
import hashlib
import io
import os

SUFFIX_BYTES = 256 * 1024
_BLOCK = 1024 * 1024


class Invalidated(ValueError):
    """The attempt is over. No cut of it can be compared again, and nothing may be written from it."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class _Attempt:
    """Shared by every cut that comes from one read, so that one failure ends them all."""

    open = True


@dataclass(frozen=True)
class Segment:
    """The bytes [0, size) of one file, hashed while they fed the read."""

    path: str
    device: int
    inode: int
    size: int
    digest: bytes


@dataclass(frozen=True)
class Cut:
    segments: tuple  # the archives in order, then the active file
    successor: str  # the only name that the next rotation can give to the active file
    lines: int  # the position that a strict read gives to the next row
    rotated: bool = False
    attempt: _Attempt = field(default_factory=_Attempt, compare=False, repr=False)


@dataclass(frozen=True)
class Read:
    rows: tuple  # ((position, row), ...) of a strict read
    cut: Cut | None  # None when the rows cannot be reused
    reason: str = ""  # why there is no cut


@dataclass(frozen=True)
class Tail:
    rows: tuple  # every row after the cut, with the positions of a strict read
    cut: Cut  # the cut once the caller holds these rows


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


def read(store):
    """Read every row as `iter_entries(strict=True, validate=True)` does. Return the rows with the cut that they prove."""
    if store.ordered():
        return _strict(store, "order")
    segments, problems, lines = [], [], 0

    def source():
        with store.ledger._ledger_snapshot(store.path, binary=True) as (archives, active):
            for path in archives:
                with open(path, "rb") as stream:
                    yield from hashed(path, stream)
            if active is None:
                problems.append("no-active")
            else:
                yield from hashed(store.path, active)

    def hashed(path, stream):
        nonlocal lines
        reader = _Hashed(stream)
        for number, line in enumerate(io.TextIOWrapper(io.BufferedReader(reader, _BLOCK), encoding="utf-8"), 1):
            lines += 1
            yield path, number, line
        info = os.fstat(stream.fileno())
        segments.append(Segment(path, info.st_dev, info.st_ino, reader.size, reader.digest.digest()))
        if reader.size and reader.last != b"\n":
            problems.append("partial-row")

    try:
        rows = tuple(store.ledger._decode_lines(source(), True, True))
        successor = _successor(store, [segment.path for segment in segments])
    except FileNotFoundError:
        # A rollup replaced an archive between the listing and its read.
        return _strict(store, "gap")
    if store.ordered():
        return _strict(store, "order")
    if problems:
        return Read(rows, None, problems[0])
    return Read(rows, Cut(tuple(segments), successor, lines))


def _strict(store, reason):
    return Read(tuple(store.iter_entries(strict=True, validate=True)), None, reason)


def _successor(store, names):
    """Number the next archive as `_rotate_locked` does."""
    known = [name for name in names if name != store.path] + store.ledger._numbered_rollups(store.path)
    return f"{store.path}.archive-{max((int(name[-16:]) for name in known), default=0) + 1:016d}"


def compare(store, cut):
    """Prove the bytes of `cut` again and return every row after it, across at most one rotation.

    Any doubt raises `Invalidated` and ends the attempt. Call it under the reviews lock before accepting the prepared
    result. `write` calls it again before the effect.
    """
    attempt = cut.attempt
    if not attempt.open:
        raise Invalidated("closed")
    attempt.open = False
    try:
        tail = _compare(store, cut)
    except FileNotFoundError:
        raise Invalidated("gap") from None
    except OSError:
        raise Invalidated("unreadable") from None
    attempt.open = True
    return tail


def write(store, cut, accepts, effect):
    """Run `effect` once, only if the cut still holds and `accepts` returns True for the rows after it.

    Call it under the protection of the ledger writer. The attempt ends before the effect starts, whatever follows.
    """
    tail = compare(store, cut)
    cut.attempt.open = False
    if accepts(tail.rows) is not True:
        raise Invalidated("relevant")
    return effect()


def _compare(store, cut):
    if store.ordered():
        raise Invalidated("order")
    *archives, active = cut.segments
    names = [segment.path for segment in archives]
    listed = store.ledger._ledger_archives(store.path)
    rotated = listed[len(names):]
    if listed[:len(names)] != names or rotated not in ([], [cut.successor]):
        raise Invalidated("gap")
    if rotated and cut.rotated:
        raise Invalidated("second-rotation")
    # Hash the active file last. Rows that arrive while the archives are hashed are then part of the proof.
    parts = [_prove(segment, segment.path, 0) for segment in archives]
    room = SUFFIX_BYTES
    if rotated:
        parts.append(_prove(active, cut.successor, room))
        room -= len(parts[-1][2])
        active = None
    parts.append(_prove(active, store.path, room))
    if rotated and not parts[-1][0].size:
        raise Invalidated("no-active")
    if _manifest(store) != tuple((segment.path, stamp) for segment, stamp, _ in parts) or store.ordered():
        raise Invalidated("changed")
    segments = tuple(segment for segment, _, _ in parts)
    rows, count = _rows(store, cut.lines, b"".join(data for _, _, data in parts))
    successor = _successor(store, [segment.path for segment in segments]) if rotated else cut.successor
    return Tail(rows, replace(cut, segments=segments, successor=successor, lines=cut.lines + count,
                              rotated=cut.rotated or bool(rotated)))


def _stamp(stream):
    info = os.fstat(stream.fileno())
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _manifest(store):
    return store.stream_revision(store.path)


def _prove(segment, path, room):
    """Hash the prefix again and read up to `room` bytes after it. Return the longer segment, its stamp and those bytes.

    Without a segment, the whole file is new. Metadata can rule a file out, but equal metadata never proves its bytes.
    """
    with open(path, "rb") as stream:
        stamp = _stamp(stream)
        size = segment.size if segment else 0
        if segment and stamp[:2] != (segment.device, segment.inode):
            raise Invalidated("replaced")
        if stamp[2] < size:
            raise Invalidated("truncated")
        if stamp[2] - size > room:
            raise Invalidated("too-long" if room else "replaced")
        digest, left = hashlib.sha256(), size
        while left and (block := stream.read(min(left, _BLOCK))):
            digest.update(block)
            left -= len(block)
        if segment and digest.digest() != segment.digest:
            raise Invalidated("replaced")
        data = stream.read(stamp[2] - size)
        if _stamp(stream) != stamp or len(data) != stamp[2] - size:
            raise Invalidated("changed")
    if data and not data.endswith(b"\n"):
        raise Invalidated("partial-row")
    # Extend the verified hash. Hashing the file again could certify other bytes.
    digest.update(data)
    return Segment(path, *stamp[:3], digest.digest()), stamp, data


def _rows(store, position, data):
    """Validate the new rows as a strict read does. Historical rows are not parsed again."""
    if b"\r" in data:
        raise Invalidated("undecodable")
    try:
        lines = [line + "\n" for line in data.decode("utf-8").split("\n")[:-1]]
        decoded = store.ledger._decode_lines(((store.path, n, line) for n, line in enumerate(lines, 1)), True, True)
        return tuple((position + offset, row) for offset, row in decoded), len(lines)
    except (ValueError, RecursionError):
        raise Invalidated("undecodable") from None
