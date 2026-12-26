"""Memory state of this process's cgroup, by the rules of the engine's cgroup.ts."""

from pathlib import Path
import re

CGROUP_ROOT = Path("/sys/fs/cgroup")


def read_text(path):
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def _cgroup_levels():
    path = re.search(r"^0::/(.*)$", read_text(Path("/proc/self/cgroup")), re.MULTILINE)
    group = CGROUP_ROOT / (path[1] if path else "")
    if ".." in group.parts:
        group = CGROUP_ROOT
    return [level for level in (group, *group.parents) if level.is_relative_to(CGROUP_ROOT)]


def cgroup_memory(levels=None):
    """Return the worst (share, raw, full) of any level with a finite limit, as `cgroupMemory` defines them."""
    share = raw = full = 0
    for level in _cgroup_levels() if levels is None else levels:
        limit, current, text, pressure = (read_text(level / f"memory.{name}").strip()
                                          for name in ("max", "current", "stat", "pressure"))
        if not limit.isdecimal() or int(limit) == 0:
            continue
        reading = re.search(r"^full avg10=(\d+(?:\.\d+)?) ", pressure, re.MULTILINE)
        full = max(full, float(reading[1]) if reading else 0)
        if not current.isdecimal():
            continue
        limit, current = int(limit), int(current)
        if text:
            counts = {name: int(value) for name, value in re.findall(r"^(\w+) (\d+)$", text, re.MULTILINE)}
            cache = counts.get("inactive_file", 0) + counts.get("active_file", 0)
            clean = max(0, cache - counts.get("file_dirty", 0) - counts.get("file_writeback", 0))
            share = max(share, max(0, current - clean - counts.get("slab_reclaimable", 0)) / limit)
        else:
            raw = max(raw, current / limit)
    return share, raw, full
