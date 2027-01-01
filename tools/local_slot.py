"""Mirror of the slot pool in the engine's local-priority.ts; keep names, variables and messages equal."""

from contextlib import contextmanager
import os
from pathlib import Path
import random
import re
import sqlite3
import stat
import sys
import time

from .cgroup_memory import _cgroup_levels, cgroup_headroom, cgroup_memory, read_text
from .local_slot_queue import SlotQueue, describe_slot_wait
from .test_scratch import is_own, try_lock

HELD_ENV = {"verify": "AO_VERIFY_SLOT_HELD", "native-build": "AO_NATIVE_BUILD_SLOT_HELD",
            "replay": "AO_REPLAY_SLOT_HELD"}
POOL = "agent-verify-slots-v1"
# No fixed number of native builds: memory decides, and this only ends the file search.
NATIVE_SLOT_LIMIT = 10_000
_held = {}
_warned = None


def lower_priority_locally():
    """Lower this process priority outside CI when the host permits it."""
    if os.environ.get("CI"):
        return
    try:
        os.setpriority(os.PRIO_PROCESS, 0, max(10, os.getpriority(os.PRIO_PROCESS, 0)))
    except (AttributeError, OSError):
        pass


def _listed_cpus(text, fallback):
    """Count the CPUs in a kernel list such as "0-3,8"; `fallback` when it is absent or malformed."""
    if re.fullmatch(r"\d+(-\d+)?(,\d+(-\d+)?)*", text) is None:
        return fallback
    return sum(int(part.rpartition("-")[2]) - int(part.partition("-")[0]) + 1 for part in text.split(","))


def shared_cpus(online=None, levels=None, init=None):
    """Return the CPUs that size a shared pool, by the rules of `sharedCpus`."""
    online = online or os.cpu_count() or 1
    levels = _cgroup_levels() if levels is None else levels
    init = read_text(Path("/proc/1/status")) if init is None else init
    lists = [text for level in levels if (text := read_text(level / "cpuset.cpus.effective").strip())]
    if not lists:  # Without a cpuset file, the first process carries a container's CPU set.
        allowed = re.search(r"^Cpus_allowed_list:\s*(\S+)$", init, re.MULTILINE)
        lists = [allowed[1] if allowed else ""]
    cpus = min(online, *(_listed_cpus(text, online) for text in lists))
    for level in levels:
        quota = read_text(level / "cpu.max").split()
        if len(quota) == 2 and all(value.isdecimal() and int(value) > 0 for value in quota):
            cpus = min(cpus, max(1, int(quota[0]) // int(quota[1])))
    return cpus


def slot_count(cpus=None):
    cpus = shared_cpus() if cpus is None else cpus
    return _slot_count("AO_VERIFY_SLOTS", max(1, min(8, cpus * 2 // 5)))


def _slot_count(name, fallback):
    setting = os.environ.get(name, "")
    if not setting:
        return fallback
    if re.fullmatch(r"0*[1-9][0-9]{0,3}", setting) is None:
        raise ValueError(f"{name} must be a positive integer below 10000")
    return int(setting)


def _threshold(name, fallback):
    setting = os.environ.get(name, "")
    if not setting:
        return fallback
    if re.fullmatch(r"[0-9]+(\.[0-9]+)?", setting) is None or float(setting) == 0:
        raise ValueError(f"{name} must be a positive number")
    return float(setting)


def _memory_is_short(share, full):
    """Tell whether new heavy work could push the processes of this cgroup into an OOM kill."""
    return (share >= _threshold("AO_VERIFY_MEM_MAX_RATIO", 0.8)
            or full >= _threshold("AO_VERIFY_MEM_PSI_FULL", 15))


def _directory():
    override, runtime = (os.environ.get(name, "") for name in ("AO_VERIFY_SLOT_DIR", "XDG_RUNTIME_DIR"))
    failure = None
    for path in (override, runtime and os.path.join(runtime, POOL),
                 os.path.join(os.path.expanduser("~"), ".local/state", POOL)):
        if not path:
            continue
        directory = os.path.abspath(path)  # Without a final "/", lstat does not follow a link.
        try:
            if not os.path.lexists(directory):
                Path(directory).mkdir(mode=0o700, parents=True, exist_ok=True)
            if is_own(directory, stat.S_ISDIR):
                os.chmod(directory, 0o700)
                return directory
        except OSError as error:
            failure = error
            continue
        raise PermissionError(f"{directory} is not a directory of this user")
    raise failure


def _native_host_capacity():
    memory = (re.search(r"^MemAvailable:[ \t]+([0-9]+)[ \t]+kB$", read_text(Path("/proc/meminfo")), re.MULTILINE)
              if sys.platform == "linux" else None)
    if memory is None:
        return "host MemAvailable unavailable"
    available = int(memory[1])
    if available < 24 * 2**20:
        return "host MemAvailable below 24 GiB"
    return available


def _native_lock(index):
    return f"native-build-{index}.lock.sqlite" if index else "native-build.lock.sqlite"


def _try_native_slot(directory, count, first_slot, first_build, room):
    """Give one native build a slot at once and each further one only with memory to spare."""
    # Slot 0 first and outside the try: without it the caller runs without a slot and says why.
    index = first_slot
    if index >= count:
        return None, None
    candidate = try_lock(os.path.join(directory, _native_lock(index)))
    try:
        while candidate is None and index + 1 < count:
            index += 1
            candidate = try_lock(os.path.join(directory, _native_lock(index)))
        if candidate is None:
            return None, None
        # Hold the candidate before listing siblings so simultaneous starts see each other.
        others = 0
        for name in os.listdir(directory):
            if name == _native_lock(index) or re.fullmatch(r"native-build(-[1-9][0-9]*)?\.lock\.sqlite", name) is None:
                continue
            other = try_lock(os.path.join(directory, name), create=False)
            if other is None:
                others += 1
            else:
                other.close()
        if not others and first_build:
            return None, None
        if others:
            available = _native_host_capacity()
            if isinstance(available, str):
                return None, available
            needed = 24 + 12 * (others - 1)
            if available < needed * 2**20:
                return None, f"host MemAvailable below {needed} GiB for concurrent native builds"
            # A build that has just started has not used its share of the cgroup limit yet.
            reserved = 12 * (others + 1)
            if room < reserved * 2**30:
                return None, f"less than {reserved} GiB left in the cgroup for concurrent native builds"
        db, candidate = candidate, None
        return db, None
    except (OSError, sqlite3.Error) as error:
        return None, str(error)
    finally:
        if candidate is not None:
            candidate.close()


def _wait_reason(kind, share, full, short, block):
    if short:
        return f"memory (cgroup at {int(share * 100)}% of its limit, full avg10={full:g})"
    wanted = "a verification slot" if kind == "verify" else f"a {kind} slot"
    return wanted if block is None else f"{wanted} (other native builds are running: {block})"


def _try_slot(kind, directory, names, count, reserved, first_build, headroom):
    if kind == "native-build":
        return _try_native_slot(directory, count, reserved, first_build, headroom())
    for name in names[reserved:]:
        db = try_lock(os.path.join(directory, name))
        if db is not None:
            return db, None
    return None, None


def _wait_notice(kind, directory, eligible, queue, status, share, full, short, block):
    existing = sorted(name for name in os.listdir(directory) if name in eligible or (
        kind == "native-build" and re.fullmatch(r"native-build(-[1-9][0-9]*)?\.lock\.sqlite", name)))
    sample = queue.sample() if not short and block is None and eligible.issubset(existing) else 0
    detail = describe_slot_wait(directory, existing, eligible.__contains__, status, sample)
    reason = _wait_reason(kind, share, full, short, block)
    return f"[verify-slot] waiting for {reason}; {detail}; set AO_VERIFY_SLOT=0 to override"


def _wait_for_lock(kind, now, sleep, memory, headroom):
    count = (slot_count() if kind == "verify" else
             _slot_count("AO_NATIVE_BUILD_SLOTS", NATIVE_SLOT_LIMIT) if kind == "native-build" else 1)
    directory = _directory()
    names = [f"slot-{i}.lock.sqlite" if kind == "verify" else _native_lock(i) if kind == "native-build"
             else "replay.lock.sqlite" for i in range(count)]
    eligible = set(names)
    queue = SlotQueue(directory, kind, count)
    next_notice = float("-inf")
    try:
        while True:
            report = now() >= next_notice
            notice = None
            with queue.attempt(report) as status:
                share, full = memory()
                short = _memory_is_short(share, full)
                _, _, reserved, first_build, _ = status
                db, block = (_try_slot(kind, directory, names, count, reserved, first_build, headroom)
                             if not short else (None, None))
                if db is not None:
                    try:
                        path = db.execute("PRAGMA database_list").fetchone()[2]
                        queue.admit(os.path.basename(path))
                    except BaseException:
                        db.close()
                        raise
                    return queue, db
                concurrent = block is not None and block.startswith(("host MemAvailable", "less than "))
                queue.update("memory" if short else "concurrent" if concurrent else "")
                if report:
                    notice = _wait_notice(kind, directory, eligible, queue, status, share, full, short, block)
            if notice is not None:
                print(notice, file=sys.stderr, flush=True)
                next_notice = now() + 15
            sleep(random.uniform(0.15, 0.35))
    except BaseException:
        queue.leave()
        raise


@contextmanager
def verify_slot(kind="verify", *, now=time.monotonic, sleep=time.sleep, memory=cgroup_memory, headroom=cgroup_headroom):
    """Hold a slot by the rules of `acquireVerifySlot` and yield the seconds spent waiting for it."""
    global _warned
    variable, started, slot = HELD_ENV[kind], now(), _held.get(kind)
    covering = HELD_ENV.values() if kind == "verify" else [variable]
    covered = slot is None and any(os.environ.get(name) == "1" for name in covering)
    if os.environ.get("CI") or os.environ.get("AO_VERIFY_SLOT") == "0" or covered:
        yield 0
        return
    if slot is None:
        if kind == "replay" and os.environ.get(HELD_ENV["native-build"]) == "1":
            raise RuntimeError("take the replay slot before the native-build slot, not while holding it")
        acquired = None
        try:
            acquired = _wait_for_lock(kind, now, sleep, memory, headroom)
        except (OSError, sqlite3.Error) as error:
            if _warned != str(error):
                print(f"[verify-slot] running without a slot: {error}", file=sys.stderr, flush=True)
            _warned = str(error)
        slot = _held[kind] = {"count": 0, "acquired": acquired}
        os.environ[variable] = "1"
    slot["count"] += 1
    try:
        yield now() - started
    finally:
        slot["count"] -= 1
        if not slot["count"]:
            del _held[kind]
            os.environ.pop(variable, None)
            if slot["acquired"] is not None:
                queue, db = slot["acquired"]
                try:
                    queue.leave(db.close)
                finally:
                    db.close()
