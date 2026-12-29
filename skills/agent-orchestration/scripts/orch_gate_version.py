"""Immutable observations of an already admitted item. No identity inference."""

from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True, slots=True)
class Coordinates:
    base: str | None
    head: str | None


@dataclass(frozen=True, slots=True)
class VersionSource:
    kind: Literal["manual", "historical", "live", "snapshot"]
    identifier: str


@dataclass(frozen=True, slots=True)
class VersionTarget:
    ref: str
    tip: str
    remote: str | None


@dataclass(frozen=True, slots=True)
class VersionFacts:
    subject: str
    source: VersionSource
    supplied: str | None
    base: str
    head: str
    tree: str
    target: VersionTarget | None = None
    patch: str | None = None
    diff: Literal["empty", "nonempty", "unreadable", "absent"] = "absent"


@dataclass(frozen=True, slots=True)
class Unavailable:
    missing: str
    endpoints: tuple[str, ...]
    recovery: str


@dataclass(frozen=True, slots=True)
class VersionReplay:
    forward: bool
    tree: str | None = None
    conflict: bool = False
    union_conflict: bool = False


@dataclass(frozen=True, slots=True)
class VersionComparison:
    kind: Literal["unknown", "identical", "patch-changed", "base-update-preserving-patch", "base-rewrite-preserving-patch", "base-update-union-conflict"]
    exact: bool = False
    head_moved: bool = False
    target_moved: bool = False
    same_patch: bool | None = None
    replay: VersionReplay | None = None
    error: Unavailable | None = None


def classify_version(old: VersionFacts | Unavailable, new: VersionFacts | Unavailable,
                     replay: VersionReplay | Unavailable | None = None, *,
                     allow_rewrite: bool = False, allow_union_conflict: bool = False) -> VersionComparison:
    for value in (old, new):
        if isinstance(value, Unavailable):
            return VersionComparison("unknown", error=value)
    same_base = old.base == new.base
    same_head = old.head == new.head
    same_patch = old.patch == new.patch if old.patch and new.patch else None
    facts = (same_base and same_head, not same_head, old.target != new.target, same_patch)
    retargeted = bool(old.target and new.target and old.target.ref != new.target.ref)
    if old.subject != new.subject or (same_head and old.tree != new.tree):
        problem = "consistent version evidence"
    elif same_base:
        return VersionComparison("identical" if old.tree == new.tree else "patch-changed", *facts)
    elif retargeted and not allow_rewrite:
        return VersionComparison("patch-changed", *facts)
    elif isinstance(replay, Unavailable):
        return VersionComparison("unknown", *facts, error=replay)
    elif replay and (not replay.forward or replay.conflict != bool(replay.tree)):
        same_tree = replay.tree == new.tree and not replay.conflict
        kind = ("base-update-preserving-patch" if replay.forward and not retargeted
                else "base-rewrite-preserving-patch" if allow_rewrite
                else "patch-changed") if same_tree else "patch-changed"
        if replay.union_conflict:
            kind = ("base-update-union-conflict" if allow_union_conflict and same_tree and replay.forward
                    and not retargeted else "patch-changed")
        return VersionComparison(kind, *facts, replay)
    else:
        problem = "verified replay"
    return VersionComparison("unknown", *facts, error=Unavailable(
        problem, (old.base, old.head, new.base, new.head), "restore the reviewed objects and retry review-round"))
