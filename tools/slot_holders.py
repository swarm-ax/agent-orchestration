"""Best-effort holder details from the Linux process filesystem."""

import os
import re
import sys
from pathlib import Path

_LOCK_NAME = re.compile(r"(slot-[0-9]+|native-build(?:-[1-9][0-9]*)?|replay)\.lock\.sqlite")
_WRITER = re.compile(r"\d+:\s+POSIX\s+ADVISORY\s+WRITE\s+(\d+)\s+([\da-f]+):([\da-f]+):(\d+)"
                     r"\s+1073741825\s+1073741825")


def _lock_files(directory, kind, count):
    keys = set()
    with os.scandir(directory) as entries:
        for entry in entries:
            match = _LOCK_NAME.fullmatch(entry.name)
            if match is None:
                continue
            name = match[1]
            if kind == "verify":
                if not name.startswith("slot-") or int(name[5:]) >= count:
                    continue
            elif name != kind and not name.startswith(f"{kind}-"):
                continue
            try:
                stat = entry.stat(follow_symlinks=False)
                keys.add((os.major(stat.st_dev), os.minor(stat.st_dev), stat.st_ino))
            except OSError:
                # The directory can change while it is inspected.
                pass
    return keys


def _holder_label(pid, uptime, ticks, proc):
    try:
        stat = (proc / str(pid) / "stat").read_text(errors="replace")
        end = stat.rindex(")")
        command = re.sub(r"[^ -~]", "?", stat[stat.index("(") + 1:end])
        start = int(stat[end + 2:].split()[19]) / ticks
        age = f", process age {int(uptime - start)}s" if start <= uptime else ""
        return f"pid {pid} ({command}{age})"
    except (OSError, ValueError, IndexError):
        return ""


def _holders(directory, kind, count, proc):
    keys = _lock_files(directory, kind, count)
    if not keys:
        return ""
    pids = set()
    with (proc / "locks").open(encoding="ascii") as locks:
        for line in locks:
            # SQLite reserves byte 1073741825 for the writer's BEGIN IMMEDIATE lock.
            match = _WRITER.fullmatch(line.rstrip("\n"))
            if match and (int(match[2], 16), int(match[3], 16), int(match[4])) in keys:
                pids.add(int(match[1]))
    if not pids:
        return ""
    uptime = float((proc / "uptime").read_text().split()[0])
    ticks = os.sysconf("SC_CLK_TCK")
    labels = list(filter(None, (_holder_label(pid, uptime, ticks, proc) for pid in sorted(pids))))
    return f"; holders: {', '.join(labels)}" if labels else ""


def slot_holder_suffix(directory, kind, count, *, platform=sys.platform, proc=Path("/proc")):
    """Describe visible slot holders when Linux supplies their lock and process records."""
    try:
        return _holders(directory, kind, count, proc) if platform == "linux" else ""
    except Exception:
        return ""
