"""Best-effort diagnostics for local slots, mirrored by engine/tooling/slot-wait-report.ts."""

import os
import re
import sys
from pathlib import Path
from threading import Thread

_reporter = None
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


def _holder_label(pid, uptime, ticks):
    try:
        stat = Path(f"/proc/{pid}/stat").read_text(errors="replace")
        end = stat.rindex(")")
        command = re.sub(r"[^ -~]", "?", stat[stat.index("(") + 1:end])
        start = int(stat[end + 2:].split()[19]) / ticks
        age = f", process age {int(uptime - start)}s" if start <= uptime else ""
        return f"pid {pid} ({command}{age})"
    except (OSError, ValueError, IndexError):
        return f"pid {pid}"


def _holders(directory, kind, count):
    if sys.platform != "linux":
        return ""
    keys = _lock_files(directory, kind, count)
    if not keys:
        return ""
    pids = set()
    with open("/proc/locks", encoding="ascii") as locks:
        for line in locks:
            # SQLite reserves byte 1073741825 for the writer's BEGIN IMMEDIATE lock.
            match = _WRITER.fullmatch(line.rstrip("\n"))
            if match and (int(match[2], 16), int(match[3], 16), int(match[4])) in keys:
                pids.add(int(match[1]))
    uptime = float(Path("/proc/uptime").read_text().split()[0])
    ticks = os.sysconf("SC_CLK_TCK")
    labels = [_holder_label(pid, uptime, ticks) for pid in sorted(pids)]
    return f"; holders: {', '.join(labels)}" if labels else ""


def _write_notice(directory, kind, count, line):
    try:
        details = _holders(directory, kind, count)
    except Exception:
        details = ""
    try:
        os.write(2, f"{line}{details}\n".encode())
    except Exception:
        pass


def queue_wait_notice(directory, kind, count, line):
    """Keep disk inspection and stderr writes off the admission path."""
    global _reporter
    if _reporter is None or not _reporter.is_alive():
        _reporter = Thread(target=_write_notice, args=(directory, kind, count, line), daemon=True)
        _reporter.start()
