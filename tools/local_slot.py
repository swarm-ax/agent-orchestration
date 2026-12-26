"""Cooperative per-user slots for heavy local verification.

The engine's local-priority.ts mirrors this pool; keep the file names, variables and messages equal.
"""

from contextlib import contextmanager
import os
from pathlib import Path
import random
import re
import sqlite3
import sys
import time

from .suite_weights import CGROUP_ROOT, cgroup_cpus

HELD_ENV = {"verify": "AO_VERIFY_SLOT_HELD", "native-build": "AO_NATIVE_BUILD_SLOT_HELD",
            "replay": "AO_REPLAY_SLOT_HELD"}
NOTICE_SECONDS = 5
MEMORY_SHARE = 0.8
MEMORY_RAW_SHARE = 0.85
MEMORY_FULL_PRESSURE = 15
POOL = "agent-verify-slots-v1"
_held = {}
_warned = False


def slot_count(cpus=None):
    setting = os.environ.get("AO_VERIFY_SLOTS", "")
    if not setting:
        return max(1, (cgroup_cpus() if cpus is None else cpus) // 5)
    if re.fullmatch(r"0*[1-9][0-9]{0,3}", setting) is None:
        raise ValueError("AO_VERIFY_SLOTS must be a positive integer below 10000")
    return int(setting)


def _cgroup_levels():
    try:
        lines = Path("/proc/self/cgroup").read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    group = CGROUP_ROOT / next((line[4:] for line in lines if line.startswith("0::/")), "")
    if ".." in group.parts:
        group = CGROUP_ROOT
    return [level for level in (group, *group.parents) if level.is_relative_to(CGROUP_ROOT)]


def _cgroup_file(path):
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def cgroup_memory(levels=None):
    """Return the worst (share, raw, full) of any cgroup level with a finite memory limit; zeros without one.

    `share` leaves out what the kernel can drop: clean file cache (never `file`, which includes tmpfs)
    and reclaimable slab. `raw` is the plain share of a level without a readable memory.stat. `full` is
    the percentage of the last 10 s in which every task waited for memory.
    """
    share = raw = full = 0
    for level in _cgroup_levels() if levels is None else levels:
        limit, current = (_cgroup_file(level / name).strip() for name in ("memory.max", "memory.current"))
        if not limit.isdecimal() or not current.isdecimal() or int(limit) == 0:
            continue
        limit, current = int(limit), int(current)
        text = _cgroup_file(level / "memory.stat")
        if text:
            stat = {name: int(value) for name, value in re.findall(r"^(\w+) (\d+)$", text, re.MULTILINE)}
            cache = stat.get("inactive_file", 0) + stat.get("active_file", 0)
            clean = max(0, cache - stat.get("file_dirty", 0) - stat.get("file_writeback", 0))
            share = max(share, max(0, current - clean - stat.get("slab_reclaimable", 0)) / limit)
        else:
            raw = max(raw, current / limit)
        pressure = re.search(r"^full avg10=([\d.]+)", _cgroup_file(level / "memory.pressure"), re.MULTILINE)
        full = max(full, float(pressure[1]) if pressure else 0)
    return share, raw, full


def _threshold(name, fallback):
    setting = os.environ.get(name, "")
    if not setting:
        return fallback
    if re.fullmatch(r"[0-9]+(\.[0-9]+)?", setting) is None or float(setting) == 0:
        raise ValueError(f"{name} must be a positive number")
    return float(setting)


def _memory_is_short(share, raw, full):
    """Tell whether new heavy work could push the processes of this cgroup into an OOM kill."""
    return (share >= _threshold("AO_VERIFY_MEM_MAX_RATIO", MEMORY_SHARE) or raw >= MEMORY_RAW_SHARE
            or full >= _threshold("AO_VERIFY_MEM_PSI_FULL", MEMORY_FULL_PRESSURE))


def _directory():
    override, runtime = (os.environ.get(name, "") for name in ("AO_VERIFY_SLOT_DIR", "XDG_RUNTIME_DIR"))
    failure = None
    for directory in (override, runtime and os.path.join(runtime, POOL),
                      os.path.join(os.path.expanduser("~"), ".local/state", POOL)):
        if not directory:
            continue
        try:
            Path(directory).mkdir(mode=0o700, parents=True, exist_ok=True)
            if os.access(directory, os.W_OK | os.X_OK):
                return directory
            failure = PermissionError(f"{directory} is not writable")
        except OSError as error:
            failure = error
    raise failure


def _try_lock(path):
    """Lock without writing a page, so the kernel frees the slot whenever the holder dies.

    Match the text of a busy error because `sqlite_errorcode` needs Python 3.11.
    """
    db = sqlite3.connect(path, timeout=0, isolation_level=None, check_same_thread=False)
    try:
        db.execute("PRAGMA busy_timeout=0").close()
        db.execute("BEGIN IMMEDIATE")
        return db
    except sqlite3.Error as error:
        db.close()
        if str(error) == "database is locked":
            return None
        raise


def _wait_for_lock(kind, count, now, sleep, memory):
    directory = _directory()
    names = [f"slot-{index}" for index in range(count)] if kind == "verify" else [kind]
    started, noticed = now(), False
    while True:
        share, raw, full = memory()
        short = _memory_is_short(share, raw, full)
        for name in () if short else random.sample(names, count):
            db = _try_lock(os.path.join(directory, f"{name}.lock.sqlite"))
            if db is not None:
                return db
        if not noticed and now() - started >= NOTICE_SECONDS:
            noticed = True
            wanted = "a free verification slot" if kind == "verify" else f"the {kind} slot"
            reason = (f"memory (cgroup at {int(max(share, raw) * 100)}% of its limit, full avg10={full:g})" if short
                      else f"{wanted} ({count} of {count} busy)")
            override = "AO_VERIFY_SLOTS=N or " if kind == "verify" and not short else ""
            print(f"[verify-slot] waiting for {reason}; set {override}AO_VERIFY_SLOT=0 to override", file=sys.stderr, flush=True)
        sleep(random.uniform(0.15, 0.35))


@contextmanager
def verify_slot(kind="verify", *, now=time.monotonic, sleep=time.sleep, memory=cgroup_memory):
    """Hold a slot for this process tree and yield the seconds spent waiting for it.

    It is a no-op in CI, with AO_VERIFY_SLOT=0, or under a holder. Every kind also counts as
    verification, so two kinds cannot deadlock.
    """
    global _warned
    if os.environ.get("CI") or os.environ.get("AO_VERIFY_SLOT") == "0":
        yield 0
        return
    variable, started = HELD_ENV[kind], now()
    slot = _held.get(kind)
    if slot is None:
        if any(os.environ.get(name) == "1" for name in (HELD_ENV.values() if kind == "verify" else [variable])):
            yield 0
            return
        count = slot_count() if kind == "verify" else 1
        db = None
        try:
            db = _wait_for_lock(kind, count, now, sleep, memory)
        except (OSError, sqlite3.Error) as error:
            if not _warned:
                print(f"[verify-slot] running without a slot: {error}", file=sys.stderr, flush=True)
            _warned = True
        slot = _held[kind] = {"count": 0, "db": db}
        os.environ[variable] = "1"
    slot["count"] += 1
    try:
        yield now() - started
    finally:
        slot["count"] -= 1
        if not slot["count"]:
            del _held[kind]
            os.environ.pop(variable, None)
            if slot["db"] is not None:
                slot["db"].execute("ROLLBACK")
                slot["db"].close()
