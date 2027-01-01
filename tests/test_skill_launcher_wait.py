"""Without a Python fallback, a launcher miss waits on one shared download."""

import os
import select
import shutil
import signal
import subprocess
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from tests import test_skill_launcher as base
from tests import test_skill_launcher_miss as miss
from tests._isolation import PROCESS_HANG_TIMEOUT

RUNTIME = "version: 1\npreferences:\n  runtime:\n"
INTEGER_ONLY_SLEEP = """#!/bin/sh
case "${1:-}" in *.*) exit 1 ;; esac
exec /bin/sleep "$@"
"""


class BoundedWait(unittest.TestCase):
    age = base.Launcher.age
    lock_dir = base.Launcher.lock_dir
    call = miss.MissPath.call
    calls = miss.MissPath.calls
    pids = miss.MissPath.pids
    running = miss.MissPath.running
    settle = miss.MissPath.settle
    stop_background = miss.MissPath.stop_background
    hit = miss.MissPath.hit
    host_without = miss.MissPath.host_without
    leftovers = miss.MissPath.leftovers
    health = miss.MissPath.health
    release = miss.MissPath.release

    def setUp(self):
        miss.MissPath.setUp(self)
        self.no_python = f"{self.bin}:{self.host_without('python3')}"
        self.env["PATH"] = self.no_python
        self.assets = self.root / ".config/agent-orchestration/assets.yaml"
        self.assets.parent.mkdir(parents=True)

    def reset_cache(self):
        self.settle()
        shutil.rmtree(self.cache, ignore_errors=True)
        self.mirror.requests = 0
        for name in ("bg.start", "bg.end"):
            (self.root / name).unlink(missing_ok=True)

    def test_forty_parallel_waiters_without_python_download_once_and_run_it(self):
        self.mirror.mode = "hold"
        with ThreadPoolExecutor(40) as pool:
            futures = [pool.submit(self.call, "x", timeout=PROCESS_HANG_TIMEOUT) for _ in range(40)]
            self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
            time.sleep(0.15)
            self.assertFalse(any(f.done() for f in futures))
            self.assertEqual((self.mirror.requests, self.marker.exists()), (1, False))
            self.mirror.release.set()
            results = [f.result(timeout=PROCESS_HANG_TIMEOUT) for f in futures]
        self.settle(self.marker.exists)
        self.assertEqual(results, [self.hit()] * 40)
        self.assertEqual(self.mirror.requests, 1)
        self.assertEqual(self.leftovers(), ["orch", "orch.verified"])
        self.assertEqual(len(list(self.entry.glob("skill.*"))), 1)
        self.assertEqual(self.health(), self.release(status="installed", engine="native", reason=None))

    def test_missing_orch_py_waits_and_runs_the_binary(self):
        (self.scripts / "orch.py").unlink()
        self.mirror.mode = "hold"
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(self.call, "x", PATH=f"{self.bin}:/usr/bin:/bin", timeout=PROCESS_HANG_TIMEOUT)
            self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
            time.sleep(0.15)
            self.assertFalse(future.done())
            self.mirror.release.set()
            outcome = future.result(timeout=PROCESS_HANG_TIMEOUT)
        self.settle(self.marker.exists)
        self.assertEqual(outcome, self.hit())
        self.assertEqual(self.mirror.requests, 1)

    def test_timeout_gives_one_action_line_and_exit_one(self):
        self.mirror.mode = "hold"
        started = time.monotonic()
        stdout, stderr, code = self.call(
            "x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="1", FAKE_NOW=str(int(time.time()))
        )
        elapsed = time.monotonic() - started
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertIn(b"timed out waiting 1s", stderr)
        self.assertIn(b"references/no-python.md", stderr)
        self.assertGreaterEqual(elapsed, 0.8)
        self.assertLess(elapsed, 10)
        self.assertEqual(self.mirror.requests, 1)

    def test_zero_wait_times_out_at_once(self):
        self.mirror.mode = "hold"
        started = time.monotonic()
        stdout, stderr, code = self.call("x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="0")
        elapsed = time.monotonic() - started
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertIn(b"timed out waiting 0s", stderr)
        self.assertLess(elapsed, 5)

    def test_failing_server_stops_wait_early_and_consumes_told(self):
        self.mirror.mode = "fail"
        started = time.monotonic()
        outcomes = self.calls(10, "x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="30")
        elapsed = time.monotonic() - started
        self.settle((self.entry / ".retry").exists)
        self.assertLess(elapsed, 10)
        self.assertEqual(self.mirror.requests, 1)
        self.assertFalse((self.entry / ".told").exists())
        self.assertEqual(self.health(), self.release(status="fallback", engine="python", reason="offline"))
        for stdout, stderr, code in outcomes:
            self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
            self.assertIn(b"offline", stderr)
            self.assertIn(b"references/no-python.md", stderr)
        started = time.monotonic()
        stdout, stderr, code = self.call("x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="30")
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertEqual(self.mirror.requests, 1)

    def test_stale_retry_does_not_abort_wait(self):
        self.lock_dir()
        (self.entry / ".retry").write_text(f"{int(time.time()) - 10} 1 offline\n")
        (self.cache / "native.health.json").write_text(
            '{"schema":1,"status":"fallback","engine":"python","reason":"offline",'
            f'"version":"1.2.3","target":"{base.TARGET}","sha256":"{self.sha}","updated_at":"2026-01-01T00:00:00Z"}}\n'
        )
        self.mirror.mode = "hold"
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(self.call, "x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="15")
            self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
            time.sleep(0.15)
            self.mirror.release.set()
            outcome = future.result(timeout=PROCESS_HANG_TIMEOUT)
        self.settle(self.marker.exists)
        self.assertEqual(outcome, self.hit())
        self.assertFalse((self.entry / ".retry").exists())

    def test_gates_fail_immediately_without_waiting_or_downloading(self):
        read_only = self.root / "ro-cache"
        read_only.mkdir(mode=0o500)
        self.addCleanup(read_only.chmod, 0o700)
        read_only_parent = self.root / "ro-parent"
        read_only_parent.mkdir(mode=0o500)
        self.addCleanup(read_only_parent.chmod, 0o700)
        no_tools = f"{self.bin}:{self.host_without('python3', 'curl', 'wget')}"
        cases = (
            ("engine_install off", RUNTIME + "    engine_install: off\n", {}),
            ("AO_ENGINE_INSTALL off", None, dict(AO_ENGINE_INSTALL="off")),
            ("engine python", RUNTIME + "    engine: python\n", {}),
            ("unreadable assets", RUNTIME + "    engine_install: auto\r\n", {}),
            ("unknown AO_ENGINE_INSTALL", None, dict(AO_ENGINE_INSTALL="always")),
            ("engine_install ask", RUNTIME + "    engine_install: ask\n", {}),
            ("AO_ENGINE_INSTALL ask", None, dict(AO_ENGINE_INSTALL="ask")),
            ("offline", None, dict(AO_OFFLINE="1")),
            ("no curl or wget", None, dict(PATH=no_tools)),
            ("read-only cache", None, dict(AO_BIN_CACHE_DIR=str(read_only))),
            ("read-only parent", None, dict(AO_BIN_CACHE_DIR=str(read_only_parent / "cache"))),
            ("relative cache", None, dict(AO_BIN_CACHE_DIR="relcache/bin")),
        )
        for label, text, env in cases:
            with self.subTest(label):
                if text is None:
                    self.assets.unlink(missing_ok=True)
                else:
                    self.assets.write_text(text, encoding="utf-8", newline="")
                started = time.monotonic()
                stdout, stderr, code = self.call("x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="30", **env)
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 5)
                self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
                self.assertIn(b"references/no-python.md", stderr)
                self.assertEqual((self.pids("bg.start"), self.mirror.requests), ([], 0))
                if label.endswith("ask"):
                    self.assertTrue((self.entry / ".asked").exists())
                    _, stderr2, code2 = self.call("x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="30", **env)
                    self.assertEqual((code2, stderr2.count(b"action:")), (1, 1), stderr2)
                self.reset_cache()

    def test_killed_waiter_leaves_nothing_and_shared_install_completes(self):
        self.mirror.mode = "hold"
        waiter_a = subprocess.Popen(
            [*self.shell, self.launcher, "x"],
            env=self.env | {"AO_ENGINE_WAIT_SECONDS": "20"},
            cwd=self.root,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        self.addCleanup(lambda: waiter_a.poll() is None and os.killpg(waiter_a.pid, signal.SIGKILL))
        self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
        waiter_b = subprocess.Popen(
            [*self.shell, self.launcher, "x"],
            env=self.env | {"AO_ENGINE_WAIT_SECONDS": "20"},
            cwd=self.root,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        self.addCleanup(lambda: waiter_b.poll() is None and os.killpg(waiter_b.pid, signal.SIGKILL))
        time.sleep(0.1)
        self.assertEqual(select.select([waiter_b.stdout], [], [], 0)[0], [])
        self.assertEqual(self.mirror.requests, 1)
        os.killpg(waiter_a.pid, signal.SIGKILL)
        waiter_a.wait(timeout=PROCESS_HANG_TIMEOUT)
        waiter_a.stdout.close()
        waiter_a.stderr.close()
        self.mirror.release.set()
        stdout, stderr = waiter_b.communicate(timeout=PROCESS_HANG_TIMEOUT)
        try:
            self.settle(self.marker.exists)
        finally:
            for pid in self.running():
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    with (self.root / "bg.end").open("a") as ended:
                        ended.write(f"{pid}\n")
        self.assertEqual((stdout, stderr, waiter_b.returncode), self.hit())
        self.assertEqual(self.mirror.requests, 1)
        self.assertEqual(self.leftovers(), ["orch", "orch.verified"])

    def test_stale_lock_is_taken_over_by_waiter(self):
        lock = self.lock_dir()
        lock.write_text("dead\n")
        self.age(lock, 15)
        self.assertEqual(self.call("x", timeout=PROCESS_HANG_TIMEOUT), self.hit())
        self.settle(self.marker.exists)
        self.assertEqual((self.mirror.requests, self.leftovers()), (1, ["orch", "orch.verified"]))

    def test_each_shell_and_integer_only_sleep_wait_and_run_binary(self):
        for name, shell in base.SHELLS.items():
            with self.subTest(shell=name):
                self.shell = shell
                self.mirror.mode = "hold"
                with ThreadPoolExecutor(1) as pool:
                    future = pool.submit(self.call, "x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="15")
                    self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
                    time.sleep(0.15)
                    self.mirror.release.set()
                    outcome = future.result(timeout=PROCESS_HANG_TIMEOUT)
                self.assertEqual(outcome, self.hit())
                self.assertEqual(self.mirror.requests, 1)
                self.mirror.started.clear()
                self.mirror.release.clear()
                self.reset_cache()
        self.shell = ["/bin/sh"]
        sleep = self.bin / "sleep"
        sleep.write_text(INTEGER_ONLY_SLEEP)
        sleep.chmod(0o755)
        self.mirror.mode = "hold"
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(self.call, "x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="15")
            self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
            time.sleep(0.15)
            self.mirror.release.set()
            outcome = future.result(timeout=PROCESS_HANG_TIMEOUT)
        self.assertEqual(outcome, self.hit())
        self.assertEqual(self.mirror.requests, 1)

    def test_invalid_marker_without_orch_py_fails_without_waiting(self):
        (self.scripts / "orch.py").unlink()
        self.lock_dir()
        self.final.write_text("bad\n")
        stdout, stderr, code = self.call("x", PATH=f"{self.bin}:/usr/bin:/bin", timeout=10)  # timeout-contract: a bad installed marker must fail before the installer wait
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertIn(b"invalid engine marker", stderr)
        self.assertEqual(self.mirror.requests, 0)

    def test_detached_child_closes_inherited_fds_and_stdout_stays_silent(self):
        self.mirror.mode = "hold"
        read, fd = miss.MissPath.open_pipe_in(range(4, 9))
        os.set_inheritable(fd, True)
        os.set_inheritable(read, False)
        stdin, feed = os.pipe()
        self.addCleanup(os.close, read)
        self.addCleanup(os.close, feed)
        lock = self.root / "job.lock"
        hold = 'exec 9>"$1"; flock -n 9 || exit 7; ' if shutil.which("flock") else ""
        try:
            waiter = subprocess.Popen(
                ["/bin/sh", "-c", hold + 'shift; exec "$@"', "sh", str(lock), *self.shell, self.launcher, "x"],
                env=self.env | {"AO_ENGINE_WAIT_SECONDS": "20"},
                cwd=self.root,
                stdin=stdin,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                close_fds=False,
                start_new_session=True,
            )
        finally:
            os.close(stdin)
            os.close(fd)
        self.addCleanup(lambda: waiter.poll() is None and os.killpg(waiter.pid, signal.SIGKILL))
        self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
        time.sleep(0.1)
        self.assertEqual(select.select([waiter.stdout], [], [], 0)[0], [])
        (pid,) = self.pids("bg.start")
        group = os.getpgid(pid)
        self.assertNotIn(group, (os.getpgrp(), waiter.pid))
        self.assertEqual(group, pid)
        if shutil.which("setsid"):
            session = os.getsid(pid)
            self.assertNotIn(session, (os.getsid(0), os.getsid(waiter.pid)))
            self.assertEqual(session, pid)
        if Path(f"/proc/{pid}/fd").is_dir():
            fds = {int(entry.name): os.readlink(entry) for entry in Path(f"/proc/{pid}/fd").iterdir()}
            self.assertEqual([fds.get(n) for n in (0, 1, 2)], [os.devnull] * 3)
            self.assertNotIn(str(self.scripts / "engine.txt"), fds.values())
            self.assertNotIn(str(lock), fds.values())
        os.killpg(waiter.pid, signal.SIGKILL)
        waiter.wait(timeout=PROCESS_HANG_TIMEOUT)
        waiter.stdout.close()
        waiter.stderr.close()
        poller = select.poll()
        poller.register(feed, select.POLLERR | select.POLLHUP)
        poller.poll(5000)
        with self.assertRaises(BrokenPipeError):
            os.write(feed, b"x")
        self.assertTrue(select.select([read], [], [], 2)[0], "inherited pipe stays open")
        self.assertEqual(os.read(read, 1), b"")
        if hold:
            self.assertEqual(subprocess.run(["flock", "-n", lock, "true"]).returncode, 0)
        self.assertEqual((len(self.running()), self.marker.exists()), (1, False))
        self.mirror.release.set()
        self.settle(self.marker.exists)
        self.assertEqual(self.leftovers(), ["orch", "orch.verified"])

    def test_leading_zero_wait_seconds_are_decimal(self):
        self.mirror.mode = "hold"
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(self.call, "x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="08")
            self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
            time.sleep(0.15)
            self.mirror.release.set()
            outcome = future.result(timeout=PROCESS_HANG_TIMEOUT)
        self.settle(self.marker.exists)
        self.assertEqual(outcome, self.hit())
        self.mirror.started.clear()
        self.mirror.release.clear()
        self.reset_cache()
        clock_file = self.root / "clock.ms"
        clock_file.write_text("1700000000000\n")
        date_shim = self.bin / "date"
        date_shim.write_text(
            '#!/bin/sh\n'
            'if [ "$*" = +%s ] && [ -f "$HOME/clock.ms" ]; then\n'
            '  ms=$(cat "$HOME/clock.ms"); echo $((ms / 1000)); exit 0\n'
            'fi\n'
            'exec /bin/date "$@"\n'
        )
        date_shim.chmod(0o755)
        sleep = self.bin / "sleep"
        sleep.write_text(
            '#!/bin/sh\n'
            'printf "%s\\n" "$1" >> "$HOME/sleep.log"\n'
            'ms=$(cat "$HOME/clock.ms")\n'
            'step=${CLOCK_STEP_MS:-500}\n'
            'echo $((ms + step)) > "$HOME/clock.ms"\n'
        )
        sleep.chmod(0o755)
        self.mirror.mode = "hold"
        stdout, stderr, code = self.call("x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="010")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertIn(b"timed out waiting 10s", stderr)
        self.assertEqual((self.root / "sleep.log").read_text().splitlines(), ["0.5"] * 20)
        self.assertEqual(int(clock_file.read_text().strip()), 1700000010000)
        self.mirror.release.set()
        self.reset_cache()
        self.mirror.started.clear()
        self.mirror.release.clear()
        (self.root / "sleep.log").unlink(missing_ok=True)
        clock_file.write_text("1700000000000\n")
        self.mirror.mode = "hold"
        stdout, stderr, code = self.call("x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="010", CLOCK_STEP_MS="5000")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertIn(b"timed out waiting 10s", stderr)
        self.assertEqual((self.root / "sleep.log").read_text().splitlines(), ["0.5", "0.5"])
        self.assertEqual(int(clock_file.read_text().strip()), 1700000010000)

    def test_invalid_wait_seconds_uses_default(self):
        self.mirror.mode = "hold"
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(self.call, "x", timeout=PROCESS_HANG_TIMEOUT, AO_ENGINE_WAIT_SECONDS="abc")
            self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
            time.sleep(0.15)
            self.mirror.release.set()
            outcome = future.result(timeout=PROCESS_HANG_TIMEOUT)
        self.assertEqual(outcome, self.hit())
