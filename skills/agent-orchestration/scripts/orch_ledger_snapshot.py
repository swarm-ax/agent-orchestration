"""Command-scoped single-pass in-memory ledger snapshot."""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
import os


_ACTIVE_SNAPSHOT: ContextVar[LedgerSnapshot | None] = ContextVar("ledger_snapshot", default=None)


class LedgerSnapshot:
    """Caches one full ledger decode in memory for the lifetime of a single CLI command.

    Preserves exact `strict` and `validate` error semantics of `_decode_lines`, invalidates
    on ledger writes or external revision changes, and caches filtered `(repo_aliases, ref_key)`
    views so callers do not rescan `ledger.jsonl` 5-8 times per command.
    """

    def __init__(self, path: str):
        self.path = os.path.realpath(path)
        self._loaded = False
        self._revision = None
        self._entries: tuple[tuple[int, dict], ...] = ()
        self._malformed: tuple[str, int] | None = None
        self._read_error: BaseException | None = None
        self._decisions_loaded = False
        self._decisions: tuple[tuple[int, dict], ...] = ()
        self._decisions_error: BaseException | None = None
        self._scoped_cache: dict[tuple, tuple[tuple[int, dict], ...]] = {}

    def invalidate(self):
        self._loaded = False
        self._revision = None
        self._entries = ()
        self._malformed = None
        self._read_error = None
        self._decisions_loaded = False
        self._decisions = ()
        self._decisions_error = None
        self._scoped_cache.clear()

    def _current_revision(self, store):
        paths = (store.path, store.usage) if store.ordered() else (store.path,)
        return store.revision(paths)

    def refresh_if_changed(self, store) -> bool:
        """Invalidate the cached snapshot if the ledger changed on disk."""
        if not self._loaded and not self._decisions_loaded:
            return False
        if self._current_revision(store) != self._revision:
            self.invalidate()
            return True
        return False

    def advance_if_unaffected(self, store, invalidates) -> bool:
        if (self._loaded or self._decisions_loaded) and self._malformed is None and not self._read_error and not self._decisions_error and store._unaffected(self._revision, cur := self._current_revision(store), store.path, invalidates, validate=True):
            self._revision = cur
            return True
        return False

    def ensure_loaded(self, store):
        if self._loaded:
            return
        self._revision = self._current_revision(store)
        entries = []
        malformed = None
        read_error = None
        try:
            import json

            for pos, (segment, number, line) in enumerate(store.lines()):
                try:
                    row = json.loads(line)
                except ValueError:
                    row = None
                if isinstance(row, dict):
                    if row.get("event") != "usage":
                        entries.append((pos, row))
                elif malformed is None and line.strip():
                    malformed = (segment, number)
        except (OSError, UnicodeError) as exc:
            read_error = exc
        self._entries = tuple(entries)
        self._malformed = malformed
        self._read_error = read_error
        self._loaded = True

    def iter_entries(self, store, *, strict=False, validate=False):
        self.ensure_loaded(store)
        if self._malformed is not None and validate:
            segment, number = self._malformed
            name = store.ledger._shown(os.path.basename(segment), 100)
            raise ValueError(f"repair malformed review ledger row in {name} line {number} and rerun land-check")
        for pos, row in self._entries:
            yield pos, dict(row)
        if self._read_error is not None and strict:
            raise self._read_error

    def iter_decisions(self, store, telemetry):
        if not self._decisions_loaded:
            if not store.ordered():
                self.ensure_loaded(store)
                if self._read_error is not None:
                    self._decisions_error = self._read_error
                    self._decisions = ()
                else:
                    decisions = []
                    for pos, row in self._entries:
                        if row.get("event") not in telemetry:
                            clean = dict(row)
                            clean.pop("_ledger_order", None)
                            decisions.append((pos, clean))
                    self._decisions = tuple(decisions)
                    self._decisions_error = None
            else:
                self._revision = self._current_revision(store)
                decisions = []
                err = None
                try:
                    for pos, row in store.ledger._decode_lines(store._source_lines(store.path), True, False):
                        if row.get("event") not in telemetry:
                            row.pop("_ledger_order", None)
                            decisions.append((pos, row))
                except (OSError, UnicodeError) as exc:
                    err = exc
                self._decisions = tuple(decisions)
                self._decisions_error = err
            self._decisions_loaded = True
        if self._decisions_error is not None:
            raise self._decisions_error
        for pos, row in self._decisions:
            yield pos, dict(row)


def active_for(path: str) -> LedgerSnapshot | None:
    snap = _ACTIVE_SNAPSHOT.get()
    if snap is not None and snap.path == os.path.realpath(path):
        return snap
    return None


def invalidate_active(path: str):
    snap = active_for(path)
    if snap is not None:
        snap.invalidate()


@contextmanager
def ledger_snapshot(path: str):
    """Activate a single-pass snapshot for `path` unless one already covers it."""
    real = os.path.realpath(path)
    existing = _ACTIVE_SNAPSHOT.get()
    if existing is not None and existing.path == real:
        yield existing
        return
    snap = LedgerSnapshot(real)
    token = _ACTIVE_SNAPSHOT.set(snap)
    try:
        yield snap
    finally:
        _ACTIVE_SNAPSHOT.reset(token)
