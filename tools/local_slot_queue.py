"""Best-effort arrival hints shared by the two local slot implementations."""

import os
from pathlib import Path
import re
import stat
import tempfile
import time

MAX_WAITERS = 64
MARKER = re.compile(r"[0-9]{13}-([0-9]{1,10})-\w{6,8}", re.ASCII)
OLDER_WAITER_GRACE = 0.35


def _remove_wait_dir(path):
    try:
        os.rmdir(path)
    except OSError:
        pass


def _is_live(pid):
    try:
        os.kill(pid, 0)
    except (ProcessLookupError, PermissionError):
        return False
    return True


def _wait_line_snapshot(directory):
    oldest, count = "", 0
    try:
        with os.scandir(directory) as entries:
            for scanned, entry in enumerate(entries, 1):
                match = MARKER.fullmatch(entry.name)
                if scanned > MAX_WAITERS or not entry.is_dir(follow_symlinks=False) or not match:
                    return None
                pid = int(match[1])
                if not 0 < pid <= 2**31 - 1:
                    return None
                if not _is_live(pid):
                    _remove_wait_dir(entry.path)
                    continue
                count += 1
                if not oldest or entry.name < oldest:
                    oldest = entry.name
    except OSError:
        return None
    return oldest, count


class SlotQueue:
    def __init__(self, directory, path):
        self.directory, self.path = directory, path
        self.yielded_to = None

    def yield_to_older(self):
        state = _wait_line_snapshot(self.directory)
        oldest = state[0] if state else ""
        if not oldest or oldest >= self.path.name or oldest == self.yielded_to:
            return False
        self.yielded_to = oldest
        return True

    def missed_slot(self):
        self.yielded_to = None

    def waiting(self):
        state = _wait_line_snapshot(self.directory)
        return state[1] if state else None

    def leave(self):
        _remove_wait_dir(self.path)
        _remove_wait_dir(self.directory)


def enter_slot_queue(pool, kind):
    directory = Path(pool) / f".queue-{kind}"
    try:
        directory.mkdir(mode=0o700, exist_ok=True)
        if not stat.S_ISDIR(directory.lstat().st_mode):
            return None
        prefix = f"{time.time_ns() // 1_000_000:013d}-{os.getpid()}-"
        return SlotQueue(directory, Path(tempfile.mkdtemp(prefix=prefix, dir=directory)))
    except OSError:
        return None
