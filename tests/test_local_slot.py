"""Cover the Python mirror of the local verification slots; the engine suite covers Node and Python together."""

import contextlib
import io
import os
import re
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from tools import local_slot, local_slot_queue, slot_holders


def no_wait(_):
    raise AssertionError("the slot must be free")


class Clock:
    """Advance 1 s per sleep and free the holder once `wakes` sleeps have passed."""

    def __init__(self, holder, wakes):
        self.holder, self.wakes, self.sleeps = holder, wakes, []

    def now(self):
        return len(self.sleeps)

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        if len(self.sleeps) == self.wakes:
            self.holder.close()


class LocalSlot(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.dir = self.root / "slots"
        self.enterContext(patch.dict(os.environ))
        for name in ("CI", "AO_VERIFY_SLOT", "AO_VERIFY_SLOT_HELD", "AO_NATIVE_BUILD_SLOT_HELD",
                     "AO_REPLAY_SLOT_HELD", "AO_NATIVE_BUILD_MAX_LOAD", "AO_VERIFY_MEM_MAX_RATIO", "AO_VERIFY_MEM_PSI_FULL", "XDG_RUNTIME_DIR"):
            os.environ.pop(name, None)
        os.environ.update(HOME=str(self.root), AO_VERIFY_SLOT_DIR=str(self.dir), AO_VERIFY_SLOTS="1",
                          AO_NATIVE_BUILD_SLOTS="1")
        self.enterContext(patch.object(local_slot, "_warned", None))
        self.stderr = self.enterContext(contextlib.redirect_stderr(io.StringIO()))

    def lock(self, name):
        db = sqlite3.connect(self.dir / f"{name}.lock.sqlite", timeout=0, isolation_level=None)
        self.addCleanup(db.close)
        db.execute("BEGIN IMMEDIATE")
        return db

    def free(self, name):
        self.lock(name).close()

    def taken(self, name):
        with self.assertRaisesRegex(sqlite3.OperationalError, "database is locked"):
            self.lock(name)

    def test_a_shared_pool_follows_cpusets_and_quotas_not_affinity(self):
        level = Path(self.dir.parent) / "level"
        level.mkdir(parents=True, exist_ok=True)
        self.assertEqual(local_slot.shared_cpus(20, [], ""), 20)
        self.assertEqual(local_slot.shared_cpus(20, [], "Cpus_allowed_list:\t0-3,8\n"), 5)
        self.assertEqual(local_slot.shared_cpus(20, [level], "Cpus_allowed_list:\t0-19\n"), 20)
        (level / "cpuset.cpus.effective").write_text("4-5\n")
        self.assertEqual(local_slot.shared_cpus(20, [level], "Cpus_allowed_list:\t0\n"), 2)
        self.assertEqual(local_slot.shared_cpus(20, [level], ""), 2)
        (level / "cpuset.cpus.effective").write_text("0-9,16-25\n")
        (level / "cpu.max").write_text("800000 100000\n")
        self.assertEqual(local_slot.shared_cpus(32, [level], ""), 8)

    def test_slot_count_is_two_fifths_of_the_cpus_with_an_override(self):
        del os.environ["AO_VERIFY_SLOTS"]
        for cpus, slots in ((1, 1), (4, 1), (5, 2), (10, 4), (14, 5), (15, 6), (20, 8), (64, 8)):
            with self.subTest(cpus=cpus), patch.object(local_slot, "shared_cpus", return_value=cpus):
                self.assertEqual(local_slot.slot_count(), slots)
        os.environ["AO_VERIFY_SLOTS"] = "7"
        self.assertEqual(local_slot.slot_count(20), 7)
        for bad in ("0", "-1", "two", "1.5"):
            os.environ["AO_VERIFY_SLOTS"] = bad
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "AO_VERIFY_SLOTS must be a positive"):
                with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0.79, 14.9)):
                    pass

    def test_native_build_validates_its_own_override(self):
        for bad in ("0", "-1", "two", "1.5", "10000"):
            os.environ["AO_NATIVE_BUILD_SLOTS"] = bad
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "AO_NATIVE_BUILD_SLOTS must be a positive"):
                with local_slot.verify_slot("native-build", sleep=no_wait, memory=lambda: (0, 0)):
                    pass

    def test_native_build_has_no_default_limit(self):
        del os.environ["AO_NATIVE_BUILD_SLOTS"]
        self.dir.mkdir()
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(local_slot.sys, "platform", "linux"))
            stack.enter_context(patch.object(local_slot, "read_text", return_value=f"MemAvailable: {256 * 2**20} kB"))
            for name in ["native-build", *(f"native-build-{i}" for i in range(1, 6))]:
                stack.callback(self.lock(name).close)
            with local_slot.verify_slot("native-build", sleep=no_wait, memory=lambda: (0, 0),
                                        headroom=lambda: float("inf")):
                self.taken("native-build-6")

    def test_native_build_admits_extra_slots_by_memory_only(self):
        os.environ["AO_NATIVE_BUILD_SLOTS"] = "003"
        for available, room, busy_extra, reason in (
                (24 * 2**20, float("inf"), False, ""),
                (24 * 2**20 - 1, float("inf"), False, "host MemAvailable below 24 GiB"),
                (0, float("inf"), False, "host MemAvailable unavailable"),
                (36 * 2**20 - 1, float("inf"), True, "host MemAvailable below 36 GiB for concurrent native builds"),
                (36 * 2**20, float("inf"), True, ""),
                (64 * 2**20, 24 * 2**30, False, ""),
                (64 * 2**20, 24 * 2**30 - 1, False, "less than 24 GiB left in the cgroup"),
                (64 * 2**20, 36 * 2**30 - 1, True, "less than 36 GiB left in the cgroup")):
            reading = f"MemAvailable: {available} kB" if available else "MemFree: 123 kB"
            with self.subTest(available=available, room=room, busy_extra=busy_extra), contextlib.ExitStack() as stack:
                stack.enter_context(patch.object(local_slot.sys, "platform", "linux"))
                stack.enter_context(patch.object(local_slot, "read_text", return_value=reading))
                self.dir.mkdir(exist_ok=True)
                base = self.lock("native-build")
                stack.callback(base.close)
                if busy_extra:
                    stack.callback(self.lock("native-build-2").close)
                clock = Clock(base, 6)
                self.stderr.seek(0)
                self.stderr.truncate()
                with local_slot.verify_slot("native-build", now=clock.now,
                                            sleep=clock.sleep if reason else no_wait,
                                            memory=lambda: (0, 0), headroom=lambda room=room: room) as waited:
                    self.taken("native-build" if reason else "native-build-1")
                    self.assertEqual(waited, 6 if reason else 0)
                    if reason:
                        self.assertIn(reason, self.stderr.getvalue())
                    else:
                        self.assertEqual(self.stderr.getvalue(), "")

    def test_held_slot_excludes_others_stays_empty_and_is_private(self):
        with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0.79, 14.9)):
            self.assertEqual(os.environ["AO_VERIFY_SLOT_HELD"], "1")
            self.taken("slot-0")
            self.assertEqual(sorted(path.name for path in self.dir.iterdir()),
                             ["slot-0.lock.sqlite", "slot-0.lock.sqlite-journal"])
            self.assertEqual((self.dir / "slot-0.lock.sqlite").stat().st_size, 0)
            self.assertEqual(self.dir.stat().st_mode & 0o777, 0o700)
        self.assertNotIn("AO_VERIFY_SLOT_HELD", os.environ)
        self.assertEqual([path.name for path in self.dir.iterdir()], ["slot-0.lock.sqlite"])
        self.free("slot-0")

    def test_existing_pool_of_this_user_is_made_private_whatever_the_umask(self):
        self.addCleanup(os.umask, os.umask(0o022))
        self.dir.mkdir(mode=0o755)
        (self.dir / "slot-0.lock.sqlite").touch(mode=0o644)
        with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0, 0)), \
                local_slot.verify_slot("replay", sleep=no_wait, memory=lambda: (0, 0)):
            modes = {path.name: path.stat().st_mode & 0o777 for path in (self.dir, *self.dir.iterdir())}
        names = ("replay.lock.sqlite", "slot-0.lock.sqlite")
        self.assertEqual(modes, {"slots": 0o700, **{name + end: 0o600 for name in names for end in ("", "-journal")}})

    def test_pool_of_another_user_is_refused_not_used_or_replaced(self):
        self.dir.mkdir()
        with patch.object(os, "getuid", return_value=os.getuid() + 1), \
                local_slot.verify_slot(sleep=no_wait, memory=lambda: (0, 0)):
            pass
        self.assertEqual(list(self.root.rglob("*")), [self.dir])
        self.assertEqual(self.stderr.getvalue(),
                         f"[verify-slot] running without a slot: {self.dir} is not a directory of this user\n")

    def test_link_or_file_as_the_pool_is_refused_not_followed_or_replaced(self):
        target = self.root / "target"
        target.mkdir(mode=0o755)
        os.environ["XDG_RUNTIME_DIR"] = str(self.root / "run")
        # "/" at the end would make lstat follow the link.
        for link, suffix in ((target, ""), (target, "/"), (self.root / "missing", ""), (None, "")):
            self.dir.symlink_to(link) if link else self.dir.touch()
            os.environ["AO_VERIFY_SLOT_DIR"] = f"{self.dir}{suffix}"
            with self.subTest(link=link, suffix=suffix), patch.object(local_slot, "_warned", None), \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                for _ in range(2):
                    with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0, 0)):
                        pass
                self.assertEqual(sorted(self.root.rglob("*")), [self.dir, target])
                self.assertEqual(target.stat().st_mode & 0o777, 0o755)
                self.assertEqual(stderr.getvalue(), "[verify-slot] running without a slot: "
                                 f"{self.dir} is not a directory of this user\n")
            self.dir.unlink()

    def test_link_or_directory_as_a_slot_file_is_refused_not_followed(self):
        victim, path = self.root / "victim", self.dir / "slot-0.lock.sqlite"
        victim.touch()
        victim.chmod(0o644)
        for link in (victim, self.root / "missing", None):
            self.dir.mkdir()
            self.dir.chmod(0o777)
            path.symlink_to(link) if link else path.mkdir()
            with self.subTest(link=link), patch.object(local_slot, "_warned", None), \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0, 0)):
                    pass
                self.assertEqual(sorted(self.root.rglob("*")), [self.dir, path, victim])
                self.assertEqual(victim.stat().st_mode & 0o777, 0o644)
                self.assertEqual(stderr.getvalue(),
                                 f"[verify-slot] running without a slot: {path} is not a file of this user\n")
            path.unlink() if link else path.rmdir()
            self.dir.rmdir()

    def test_slot_file_without_write_access_still_excludes_others(self):
        self.dir.mkdir()
        path = self.dir / "slot-0.lock.sqlite"
        path.touch()
        for mode in (0o400, 0):
            path.chmod(mode)
            with self.subTest(mode=mode), local_slot.verify_slot(sleep=no_wait, memory=lambda: (0, 0)):
                self.taken("slot-0")
        self.assertEqual(self.stderr.getvalue(), "")

    def test_replay_is_refused_under_a_native_build(self):
        quiet = {"sleep": no_wait, "memory": lambda: (0, 0)}
        with local_slot.verify_slot("replay", **quiet), local_slot.verify_slot("native-build", **quiet), \
                local_slot.verify_slot("replay", **quiet):
            pass
        with local_slot.verify_slot("native-build", **quiet), \
                self.assertRaisesRegex(RuntimeError, "take the replay slot before the native-build slot"):
            with local_slot.verify_slot("replay", **quiet):
                pass

    def test_nested_holders_and_failed_work_release_once(self):
        with self.assertRaisesRegex(RuntimeError, "work failed"), local_slot.verify_slot(sleep=no_wait, memory=lambda: (0.79, 14.9)):
            with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0.79, 14.9)):
                self.taken("slot-0")
            self.taken("slot-0")
            raise RuntimeError("work failed")
        self.free("slot-0")

    def test_holders_that_overlap_keep_the_slot_until_the_last_release(self):
        first, last = (local_slot.verify_slot(sleep=no_wait, memory=lambda: (0, 0)) for _ in range(2))
        first.__enter__()
        last.__enter__()
        first.__exit__(None, None, None)
        self.taken("slot-0")
        last.__exit__(None, None, None)
        self.free("slot-0")

    def test_slot_file_with_other_content_is_refused_not_waited_for(self):
        self.dir.mkdir()
        (self.dir / "slot-0.lock.sqlite").write_text("not a database " * 100, encoding="utf-8")
        with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0, 0)):
            pass
        self.assertEqual(self.stderr.getvalue(), "[verify-slot] running without a slot: file is not a database\n")

    def test_child_of_a_holder_does_not_wait(self):
        with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0.79, 14.9)):
            pass
        self.lock("slot-0")
        self.lock("native-build")
        os.environ["AO_VERIFY_SLOT_HELD"] = "1"
        with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0.79, 14.9)):
            pass
        self.assertEqual(os.environ["AO_VERIFY_SLOT_HELD"], "1")
        with self.assertRaisesRegex(AssertionError, "must be free"):
            with local_slot.verify_slot("native-build", sleep=no_wait, memory=lambda: (0.79, 14.9)):
                pass
        del os.environ["AO_VERIFY_SLOT_HELD"]
        os.environ["AO_NATIVE_BUILD_SLOT_HELD"] = "1"
        for kind in ("native-build", "verify"):
            with local_slot.verify_slot(kind, sleep=no_wait, memory=lambda: (0.79, 14.9)):
                pass
        del os.environ["AO_NATIVE_BUILD_SLOT_HELD"]
        os.environ["AO_REPLAY_SLOT_HELD"] = "1"
        for kind in ("replay", "verify"):
            with local_slot.verify_slot(kind, sleep=no_wait, memory=lambda: (0.79, 14.9)):
                pass

    def test_ci_and_the_off_switch_change_nothing(self):
        os.environ["AO_VERIFY_SLOTS"] = "bad"
        for name, value in (("CI", "true"), ("CI", "false"), ("AO_VERIFY_SLOT", "0")):
            for kind in ("verify", "native-build"):
                with self.subTest(name=name, value=value, kind=kind), patch.dict(os.environ, {name: value}):
                    before = dict(os.environ)
                    with local_slot.verify_slot(kind, sleep=no_wait, memory=lambda: (0.79, 14.9)) as waited:
                        self.assertEqual(waited, 0)
                        self.assertEqual(dict(os.environ), before)
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual(self.stderr.getvalue(), "")

    def test_wait_is_reported_once_after_five_seconds_and_returned(self):
        for kind, name, message in (
                ("verify", "slot-0", "a free verification slot (1 of 1 busy); set AO_VERIFY_SLOTS=N or "),
                ("native-build", "native-build", "the native-build slot (1 of 1 busy); set "),
                ("replay", "replay", "the replay slot (1 of 1 busy); set ")):
            with self.subTest(kind=kind):
                with local_slot.verify_slot(kind, sleep=no_wait, memory=lambda: (0.79, 14.9)):
                    pass
                for wakes, expected in (
                        (5, ""), (6, f"[verify-slot] waiting for {message}AO_VERIFY_SLOT=0 to override; 1 waiting\n")):
                    self.stderr.seek(0)
                    self.stderr.truncate()
                    clock = Clock(self.lock(name), wakes)
                    with local_slot.verify_slot(kind, now=clock.now, sleep=clock.sleep, memory=lambda: (0, 0)) as waited:
                        self.assertEqual(waited, wakes)
                    self.assertEqual(re.sub(r"; holders: [^\n]+", "", self.stderr.getvalue()), expected)
                    self.assertTrue(all(0.15 <= seconds <= 0.35 for seconds in clock.sleeps))

    def test_old_waiter_pid_now_owned_by_another_user_is_discarded(self):
        self.dir.mkdir()
        queue = local_slot_queue.enter_slot_queue(self.dir, "verify")
        self.addCleanup(queue.leave)
        stale = self.dir / ".queue-verify" / "0000000000000-1-abcdef"
        stale.mkdir()

        def check_pid(pid, _):
            if pid != os.getpid():
                raise PermissionError()

        with patch.object(os, "kill", side_effect=check_pid):
            self.assertEqual(queue.waiting(), 1)
        self.assertFalse(stale.exists())

    @unittest.skipUnless(hasattr(os, "major"), "requires device numbers")
    def test_holder_details_fall_back_when_unavailable(self):
        self.dir.mkdir()
        proc = self.root / "proc"
        proc.mkdir()
        slot = self.dir / "slot-0.lock.sqlite"
        slot.touch()
        stat = slot.stat()
        pid = 123
        with self.subTest("non-Linux"), patch.object(slot_holders, "_holders") as discover:
            self.assertEqual(slot_holders.slot_holder_suffix(self.dir, "verify", 1, platform="darwin"), "")
            discover.assert_not_called()
        self.assertEqual(slot_holders.slot_holder_suffix(self.dir, "verify", 1, platform="linux", proc=proc), "")
        (proc / "locks").write_text(f"1: POSIX ADVISORY WRITE {pid} "
                                    f"{os.major(stat.st_dev):x}:{os.minor(stat.st_dev):x}:{stat.st_ino} "
                                    "1073741825 1073741825\n")
        (proc / "uptime").write_text("55.0 0.0\n")
        self.assertEqual(slot_holders.slot_holder_suffix(self.dir, "verify", 1, platform="linux", proc=proc), "")

    def test_short_memory_pauses_admission_until_it_drops(self):
        for short, enough, text in (((0.8, 0), (0.799, 0), "80% of its limit, full avg10=0"),
                                    ((0.1, 15), (0.1, 14.99), "10% of its limit, full avg10=15")):
            with self.subTest(text=text), contextlib.redirect_stderr(io.StringIO()) as stderr:
                sleeps = []

                def pause(seconds, sleeps=sleeps):
                    sleeps.append(seconds)
                    self.assertLess(len(sleeps), 20, "admission must resume")

                with local_slot.verify_slot(now=lambda sleeps=sleeps: len(sleeps), sleep=pause,
                                            memory=lambda sleeps=sleeps, short=short, enough=enough:
                                            short if len(sleeps) < 7 else enough) as waited:
                    self.assertEqual(waited, 7)
                self.assertEqual(stderr.getvalue(), f"[verify-slot] waiting for memory (cgroup at {text}); "
                                                    "set AO_VERIFY_SLOT=0 to override; 1 waiting\n")

    def test_memory_thresholds_have_overrides(self):
        os.environ.update(AO_VERIFY_MEM_MAX_RATIO="0.9", AO_VERIFY_MEM_PSI_FULL="30")

        def acquire(share, full):
            with local_slot.verify_slot(sleep=no_wait, memory=lambda: (share, full)):
                pass

        acquire(0.89, 29)
        for state in ((0.9, 0), (0, 30)):
            with self.subTest(state=state), self.assertRaisesRegex(AssertionError, "must be free"):
                acquire(*state)
        os.environ["AO_VERIFY_MEM_MAX_RATIO"] = "high"
        with self.assertRaisesRegex(ValueError, "AO_VERIFY_MEM_MAX_RATIO must be a positive number"):
            acquire(0, 0)

    def level(self, name, limit, current, stat=None, full="0.00"):
        level = self.root / name
        level.mkdir()
        (level / "memory.max").write_text(f"{limit}\n")
        (level / "memory.current").write_text(f"{round(current)}\n")
        if stat is not None:
            (level / "memory.stat").write_text("".join(f"{key} {round(value)}\n" for key, value in stat.items()))
            (level / "memory.pressure").write_text(f"some avg10=99.00 total=1\nfull avg10={full} total=1\n")
        return level

    def test_recorded_cgroup_states_leave_out_reclaimable_cache(self):
        gib = 2**30
        for percent, current, stat in (
                (60.2, 51537776640, {"file": 30184337408, "shmem": 16630411264, "inactive_file": 13088825344,
                                     "active_file": 465117184, "slab_reclaimable": 6949822856}),
                (66.3, 35.69 * gib, {"file": 15.12 * gib, "shmem": 11.25 * gib, "inactive_file": 3 * gib,
                                     "active_file": 0.87 * gib}),
                (85.6, 44.1 * gib, {"file": 34.5 * gib, "shmem": 31.5 * gib, "inactive_file": 3.5 * gib,
                                    "file_dirty": 0.4 * gib, "file_writeback": 0.1 * gib})):
            with self.subTest(percent=percent):
                memory = local_slot.cgroup_memory([self.level(str(percent), 48 * gib, current, stat)])
                self.assertEqual((round(memory[0] * 100, 1), memory[1]), (percent, 0))
                expected = contextlib.nullcontext() if percent < 80 else self.assertRaises(AssertionError)
                with expected, local_slot.verify_slot(sleep=no_wait, memory=lambda memory=memory: memory):
                    pass

    def test_without_a_readable_stat_nothing_counts_as_reclaimable(self):
        for used, expected in ((799, contextlib.nullcontext()), (800, self.assertRaisesRegex(AssertionError, "must be free"))):
            memory = local_slot.cgroup_memory([self.level(str(used), 1000, used)])
            with self.subTest(used=used), expected, local_slot.verify_slot(sleep=no_wait, memory=lambda memory=memory: memory):
                pass

    def test_worst_cgroup_level_sets_the_memory_state(self):
        stat = {"inactive_file": 10}
        unlimited = self.level("open", "max", 99, stat, "50.00")
        wide = self.level("wide", 100, 30, stat, "7.50")
        tight = self.level("tight", 20, 15, stat, "2.00")
        self.assertEqual(local_slot.cgroup_memory([]), (0, 0))
        self.assertEqual(local_slot.cgroup_memory([unlimited, self.root]), (0, 0))
        for levels in ([wide, tight, unlimited], [tight, wide]):
            self.assertEqual(local_slot.cgroup_memory(levels), (0.25, 7.5))
        self.assertEqual(local_slot.cgroup_memory([self.level("bare", 10, 9), wide]), (0.9, 7.5))
        dirty = self.level("dirty", 10, 9, {"inactive_file": 5, "file_dirty": 9})
        self.assertEqual(local_slot.cgroup_memory([dirty])[0], 0.9)

    def test_unusable_reading_hides_neither_its_level_nor_its_ancestors(self):
        stat = {"inactive_file": 0}
        parent = self.level("parent", 1000, 856, stat, "15.00")

        def at(name, **files):
            level = self.level(name, 1000, 100, stat, "16.00")
            for file, text in files.items():
                (level / f"memory.{file}").write_text(text)
            return local_slot.cgroup_memory([level, parent])

        self.assertEqual(at("no-current", current=""), (0.856, 16))
        self.assertEqual(at("bad-current", current="many\n"), (0.856, 16))
        self.assertEqual(at("bad-stat", stat="inactive_file invalid\n"), (0.856, 16))
        self.assertEqual(at("bad-limit", max="1e9\n"), (0.856, 15))
        for value in ("1..5", "x", "99.", "9e9"):
            with self.subTest(value=value):
                self.assertEqual(at(f"pressure {value}", pressure=f"full avg10={value} avg60=0.00\n"), (0.856, 15))

    def test_directory_falls_back_to_the_runtime_and_home_directories(self):
        runtime, blocked = self.root / "run", self.root / "file"
        blocked.touch()
        os.environ.update(AO_VERIFY_SLOT_DIR=str(blocked / "slots"), XDG_RUNTIME_DIR=str(runtime))
        for directory in (runtime, self.root / ".local/state"):
            with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0.79, 14.9)):
                self.assertTrue((directory / "agent-verify-slots-v1/slot-0.lock.sqlite").is_file())
            self.assertEqual((self.root / ".local").exists(), directory != runtime)
            os.environ.pop("XDG_RUNTIME_DIR", None)
        self.assertEqual(self.stderr.getvalue(), "")

    def test_without_a_writable_directory_work_runs_after_one_warning(self):
        blocked = self.root / "file"
        blocked.touch()
        os.environ.update(dict.fromkeys(("AO_VERIFY_SLOT_DIR", "XDG_RUNTIME_DIR", "HOME"), str(blocked)))
        ran = 0
        for _ in range(2):
            with local_slot.verify_slot(sleep=no_wait, memory=lambda: (0.79, 14.9)):
                ran += 1
        self.assertEqual(ran, 2)
        self.assertRegex(self.stderr.getvalue(), r"\A\[verify-slot\] running without a slot: .*\n\Z")

    def test_lower_priority_locally_respects_ci_and_existing_niceness(self):
        with patch.object(os, "setpriority") as set_prio, patch.object(os, "getpriority", return_value=0):
            with patch.dict(os.environ, CI="true"):
                local_slot.lower_priority_locally()
            set_prio.assert_not_called()
            local_slot.lower_priority_locally()
            set_prio.assert_called_once_with(os.PRIO_PROCESS, 0, 10)
        with patch.object(os, "setpriority") as set_prio, patch.object(os, "getpriority", return_value=15):
            local_slot.lower_priority_locally()
            set_prio.assert_called_once_with(os.PRIO_PROCESS, 0, 15)
        for error in (AttributeError("unsupported"), PermissionError("denied")):
            with self.subTest(error=error), patch.object(os, "setpriority", side_effect=error), \
                    patch.object(os, "getpriority", return_value=0):
                local_slot.lower_priority_locally()


if __name__ == "__main__":
    unittest.main()
