"""Mirror of the engine's local-slot-queue.ts on-disk protocol."""

from contextlib import contextmanager
import json
import math
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import sys
import time

from .cgroup_memory import read_text
from .test_scratch import is_own, try_lock


@contextmanager
def _gate(directory):
    while (lock := try_lock(directory / "gate.sqlite")) is None:
        time.sleep(0.01)
    try:
        yield
    finally:
        lock.close()


def _tickets(directory):
    return sorted(int(name) for name in os.listdir(directory) if re.fullmatch(r"[1-9][0-9]*", name))


def _inspect(directory, own, report):
    position, holders, reserved, first_build, stale = 1, [], 0, 0, []
    now = time.time_ns() // 1_000_000
    for number in _tickets(directory):
        if number == own:
            continue
        if not report and number > own:
            break
        entry = directory / str(number)
        path = entry / "owner.sqlite"
        lock = try_lock(path, create=False) if path.exists() else False
        if lock is not None:
            if lock:
                lock.close()
            shutil.rmtree(entry)
            continue
        holder = read_text(entry / "holder.json")
        if holder:
            holders.append(json.loads(holder))
        elif number < own and (record := read_text(entry / "waiter.json")):
            waiter = json.loads(record)
            if abs(now - waiter["heartbeat"]) >= 2_000:
                stale.append(waiter)
            elif waiter["blocked"] != "memory":
                position += 1
                if waiter["blocked"] == "concurrent":
                    first_build = max(first_build, waiter["limit"])
                else:
                    reserved = max(reserved, waiter["limit"])
    return position, holders, reserved, first_build, stale


def _command_name():
    executable = os.path.basename(sys.executable)
    script = sys.argv[0]
    return f"{executable} {os.path.basename(script)}" if script and not script.startswith("-") else executable


class SlotQueue:
    def __init__(self, pool, kind, limit):
        self.directory = Path(pool) / f".queue-{kind}"
        self.directory.mkdir(mode=0o700, exist_ok=True)
        if not is_own(self.directory, stat.S_ISDIR):
            raise PermissionError(f"{self.directory} is not a directory of this user")
        self.waiter = dict(pid=os.getpid(), command=_command_name(), limit=limit, heartbeat=0, blocked="")
        with _gate(self.directory):
            self.number = max(_tickets(self.directory), default=0) + 1
            self.entry = self.directory / str(self.number)
            self.entry.mkdir(mode=0o700)
            path = self.entry / "owner.sqlite"
            self.owner = try_lock(path)
            if self.owner is None:
                raise PermissionError(f"{path} is not a lock of this user")
            try:
                self.update("")
            except BaseException:
                self.owner.close()
                raise
        self.started = None

    @contextmanager
    def attempt(self, report):
        with _gate(self.directory):
            yield _inspect(self.directory, self.number, report)

    def update(self, blocked):
        now = time.time_ns() // 1_000_000
        if blocked == self.waiter["blocked"] and abs(now - self.waiter["heartbeat"]) < 500:
            return
        self.waiter.update(heartbeat=now, blocked=blocked)
        (self.entry / "waiter.json").write_text(json.dumps(self.waiter), encoding="utf-8")

    def admit(self, slot):
        holder = dict(slot=slot, pid=os.getpid(), command=_command_name(), started=time.time_ns() // 1_000_000)
        (self.entry / "holder.json").write_text(json.dumps(holder), encoding="utf-8")
        self.started = time.monotonic()

    def sample(self):
        value = re.fullmatch(r"\[([0-9]{1,15})\]", read_text(self.directory / "duration").strip())
        return int(value[1]) if value else 0

    def leave(self, release=None):
        try:
            with _gate(self.directory):
                if release is not None:
                    release()
                self.owner.close()
                shutil.rmtree(self.entry)
                if self.started is not None and release is not None:
                    duration = round((time.monotonic() - self.started) * 1_000)
                    (self.directory / "duration").write_text(f"[{duration}]\n", encoding="utf-8")
        except (OSError, sqlite3.Error) as error:
            print(f"[verify-slot] queue cleanup: {error}", file=sys.stderr, flush=True)
        finally:
            self.owner.close()


def describe_slot_wait(pool, names, eligible, status, sample):
    position, known, _, _, stale = status
    now = time.time_ns() // 1_000_000
    remaining, holders = [], []
    busy = 0
    capacity = sum(eligible(name) for name in names)
    for name in names:
        db = try_lock(os.path.join(pool, name), create=False)
        if db is not None:
            db.close()
            continue
        holder = next((candidate for candidate in known if candidate["slot"] == name), None)
        busy += eligible(name)
        if holder is None:
            holders.append(f"{name}: holder unknown")
            continue
        elapsed = max(0, now - holder["started"])
        command = json.dumps(holder["command"], ensure_ascii=False)
        holders.append(f"pid {holder['pid']} ({command}, {elapsed // 1_000}s)")
        if eligible(name) and elapsed < sample:
            remaining.append(sample - elapsed)
    eta = ""
    if capacity and len(remaining) == capacity:
        waves, index = divmod(position - 1, capacity)
        seconds = math.ceil((sorted(remaining)[index] + waves * sample) / 1_000)
        eta = f"; estimated wait ~{seconds}s (based on the last completed hold)"
    detail = ", ".join(holders) or "none"
    skipped = ", ".join(f"pid {waiter['pid']} ({json.dumps(waiter['command'], ensure_ascii=False)})"
                        for waiter in stale)
    skipped = f"; no recent heartbeat: {skipped}" if skipped else ""
    return f"queue position {position}; {busy} eligible slots busy; holders: {detail}{skipped}{eta}"
