"""A launcher miss answers with the fallback and installs the pinned engine in the background."""

import hashlib
import json
import os
import select
import shutil
import signal
import subprocess
import sys
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from tests import test_skill_launcher as base
from tests._isolation import PROCESS_HANG_TIMEOUT


class Mirror(ThreadingHTTPServer):
    """A loopback release mirror that counts downloads and can fail or hold them."""

    daemon_threads = True

    def __init__(self, payload, asset):
        super().__init__(("127.0.0.1", 0), MirrorRequest)
        self.payload, self.asset = payload, asset
        self.mode = "ok"
        self.requests = 0
        self.counting = threading.Lock()
        self.started = threading.Event()
        self.release = threading.Event()
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_address[1]}"

    def close(self):
        self.release.set()
        self.shutdown()
        self.server_close()


class MirrorRequest(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        mirror, mode = self.server, self.server.mode
        if self.path != mirror.asset:
            self.send_error(404)
            return
        with mirror.counting:
            mirror.requests += 1
        if mode == "fail":
            self.send_error(503)
            return
        body = mirror.payload
        half = len(body) // 2 if mode == "hold" else len(body)
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body[:half])
            self.wfile.flush()
            if mode == "hold":
                mirror.started.set()
                mirror.release.wait(60)
            self.wfile.write(body[half:])
        except OSError:
            pass  # the test killed the download


# Logs each detached install the launcher starts: `sh` from PATH runs it.
BACKGROUND = """#!/bin/sh
echo $$ >> "$HOME/bg.start"
/bin/sh "$@"
status=$?
echo $$ >> "$HOME/bg.end"
exit $status
"""
CLOCK = """#!/bin/sh
if [ -n "${FAKE_NOW:-}" ] && [ "$*" = +%s ]; then echo "$FAKE_NOW"; exit 0; fi
exec /bin/date "$@"
"""


def _has_live_detached(tag):
    proc = Path("/proc")
    if not tag or not proc.is_dir():
        return None
    own = os.getpid()
    for entry in proc.iterdir():
        name = entry.name
        if not name.isdecimal() or int(name) == own:
            continue
        try:
            if tag in (entry / "environ").read_bytes().split(b"\0"):
                return True
        except OSError:
            continue
    return False


class MissPath(unittest.TestCase):
    """A miss answers with the fallback at once and installs in the background."""

    age = base.Launcher.age
    lock_dir = base.Launcher.lock_dir

    def setUp(self):
        base.Launcher.setUp(self)
        if not shutil.which("curl"):
            self.skipTest("the loopback mirror needs curl")
        self.curl.unlink()  # the real curl downloads from a loopback mirror
        self.sha = hashlib.sha256(self.payload.read_bytes()).hexdigest()
        self.mirror = Mirror(self.payload.read_bytes(), f"/engine-v1.2.3/agent-orchestration-{base.TARGET}")
        self.addCleanup(self.mirror.close)
        self.env["AO_RELEASE_BASE_URL"] = self.mirror.url
        self._test_tag = f"_AO_TEST_ROOT={self.root}".encode()
        self.env["_AO_TEST_ROOT"] = str(self.root)
        for name, text in (("sh", BACKGROUND), ("date", CLOCK)):
            (self.bin / name).write_text(text)
            (self.bin / name).chmod(0o755)
        cli = self.scripts / "orch.py"
        cli.write_text('import sys\nprint("fallback", *sys.argv[1:])\nprint("fallback note", file=sys.stderr)\n')
        fallback = subprocess.run([sys.executable, cli, "--help"], capture_output=True)
        self.expected = (fallback.stdout, fallback.stderr, 0)
        self.entry = self.final.parent
        self.marker = self.final.with_name("orch.verified")
        self.addCleanup(self.stop_background)

    def call(self, *args, wrapper=(), timeout=PROCESS_HANG_TIMEOUT, pass_fds=(), stdin=None, **env):
        # its own session, as a harness that kills the call's group would start it
        child = subprocess.Popen(
            [*wrapper, *self.shell, self.launcher, *args],
            env=self.env | env,
            cwd=self.root,
            stdin=stdin,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
            pass_fds=pass_fds,
        )
        try:
            stdout, stderr = child.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
            raise
        self.caller = child.pid
        return stdout, stderr, child.returncode

    def calls(self, count, *args, **env):
        with ThreadPoolExecutor(count) as pool:
            return list(pool.map(lambda _: self.call(*args, **env), range(count)))

    def pids(self, name):
        path = self.root / name
        return [int(pid) for pid in path.read_text().split()] if path.exists() else []

    def running(self):
        ended = self.pids("bg.end")
        return [pid for pid in self.pids("bg.start") if pid not in ended]

    def settle(self, done=lambda: True, timeout=30):
        """Wait until `done` holds and no detached install for this test is alive."""
        tag = getattr(self, "_test_tag", None)
        if _has_live_detached(tag) is not None:
            deadline = time.monotonic() + timeout
            quiet = 0
            while True:
                self.assertLess(time.monotonic(), deadline, f"still running: {self.running()}")
                if done() and not self.running() and not _has_live_detached(tag):
                    quiet += 1
                    if quiet >= 2:
                        return
                else:
                    quiet = 0
                time.sleep(0.01)
        deadline = time.monotonic() + timeout
        quiet = 0
        while quiet < 5:
            self.assertLess(time.monotonic(), deadline, f"still running: {self.running()}")
            quiet = quiet + 1 if done() and not self.running() else 0
            time.sleep(0.1)

    def stop_background(self):
        self.mirror.release.set()
        try:
            self.settle(timeout=10)
        except AssertionError:
            for pid in self.running():  # only the installs this test started
                group = os.getpgid(pid)
                if group != os.getpgrp():
                    os.killpg(group, signal.SIGKILL)
            time.sleep(0.2)

    def hit(self):
        return f"{self.scripts}/orch.py|x\n".encode(), b"", 0

    def host_without(self, *names):
        # the host's own commands but these: the cache probe needs id, stat and find
        tools = self.root / f"without-{'-'.join(names)}"
        tools.mkdir()
        for folder in ("/usr/bin", "/bin"):
            for path in Path(folder).iterdir():
                if path.name not in names and not os.path.lexists(tools / path.name):
                    (tools / path.name).symlink_to(path)
        return tools

    def leftovers(self):
        return sorted(p.name for p in self.entry.iterdir() if not p.name.startswith("skill."))

    def health(self):
        path = self.cache / "native.health.json"
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        record = json.loads(path.read_text())
        datetime.strptime(record.pop("updated_at"), "%Y-%m-%dT%H:%M:%SZ")
        return record

    def release(self, **outcome):
        return dict(schema=1, **outcome, version="1.2.3", target=base.TARGET, sha256=self.sha)

    def test_forty_parallel_misses_answer_at_once_and_download_once(self):
        self.mirror.mode = "hold"
        self.assertEqual(self.calls(40, "--help"), [self.expected] * 40)
        self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
        # every call returned, and every other background install left, while the download was held
        deadline = time.monotonic() + 15
        while len(self.running()) > 1 or not self.pids("bg.start"):
            self.assertLess(time.monotonic(), deadline, (len(self.pids("bg.start")), self.running()))
            time.sleep(0.01)
        time.sleep(0.15)
        self.assertEqual((len(self.running()), self.mirror.requests, self.marker.exists()), (1, 1, False))
        self.mirror.release.set()
        self.settle(self.marker.exists)
        self.assertEqual(self.mirror.requests, 1)
        self.assertEqual(self.leftovers(), ["orch", "orch.verified"])
        self.assertEqual(len(list(self.entry.glob("skill.*"))), 1)
        self.assertEqual(self.health(), self.release(status="installed", engine="native", reason=None))
        self.assertEqual(self.call("x"), self.hit())

    def test_a_download_killed_with_its_group_leaves_nothing_broken(self):
        self.mirror.mode = "hold"
        self.assertEqual(self.call("--help"), self.expected)
        self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
        (pid,) = self.pids("bg.start")
        group = os.getpgid(pid)
        self.assertNotIn(group, (os.getpgrp(), self.caller))  # detached from the caller's group
        self.assertEqual(group, pid)
        if Path(f"/proc/{pid}/fd").is_dir():
            fds = {int(fd.name): os.readlink(fd) for fd in Path(f"/proc/{pid}/fd").iterdir()}
            self.assertEqual([fds.get(fd) for fd in (0, 1, 2)], [os.devnull] * 3)
            self.assertNotIn(str(self.scripts / "engine.txt"), fds.values())
        os.killpg(group, signal.SIGKILL)
        with (self.root / "bg.end").open("a") as ended:
            ended.write(f"{pid}\n")
        self.mirror.release.set()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                os.killpg(group, 0)
            except ProcessLookupError:
                break
            time.sleep(0.01)
        self.assertFalse(self.final.exists())
        self.assertFalse(self.marker.exists())
        self.assertTrue(list(self.entry.glob(".orch.*")))  # killed during the download
        self.assertTrue((self.entry / ".install").is_file())
        self.mirror.mode = "ok"
        # the dead holder's lock stands for ten minutes; calls still answer
        self.assertEqual(self.call("--help"), self.expected)
        self.settle()
        self.assertEqual(self.mirror.requests, 1)
        for path in self.entry.iterdir():
            self.age(path, 11)
        self.assertEqual(self.call("--help"), self.expected)
        self.settle(self.marker.exists)
        self.assertEqual(self.mirror.requests, 2)
        self.assertEqual(self.leftovers(), ["orch", "orch.verified"])
        self.assertEqual(self.call("x"), self.hit())

    def test_the_detached_install_keeps_none_of_the_callers_descriptors(self):
        # a harness pipe on any descriptor and a wrapper's flock are free once the call returns
        self.mirror.mode = "hold"
        pipes = [self.open_pipe_in(candidates) for candidates in (range(4, 9), range(200, 260))]
        lock = self.root / "job.lock"
        hold = 'exec 9>"$1"; flock -n 9 || exit 7; ' if shutil.which("flock") else ""
        wrapper = ("/bin/sh", "-c", hold + 'shift; exec "$@"', "sh", str(lock))
        stdin, feed = os.pipe()
        self.addCleanup(os.close, feed)
        try:
            outcome = self.call("--help", wrapper=wrapper, pass_fds=[fd for _, fd in pipes], stdin=stdin)
        finally:
            for fd in (stdin, *(fd for _, fd in pipes)):
                os.close(fd)
        self.assertEqual(outcome, self.expected)
        self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
        with self.assertRaises(BrokenPipeError):  # nobody reads the caller's input any more
            os.write(feed, b"x")
        for read, fd in pipes:
            with self.subTest(fd=fd):
                self.assertTrue(select.select([read], [], [], 2)[0], "the pipe stays open")
                self.assertEqual(os.read(read, 1), b"")
            os.close(read)
        if hold:
            self.assertEqual(subprocess.run(["flock", "-n", lock, "true"]).returncode, 0)
        self.assertEqual((len(self.running()), self.marker.exists()), (1, False))  # still downloading
        self.mirror.release.set()
        self.settle(self.marker.exists)

    @classmethod
    def open_pipe_in(cls, candidates):
        read, write = os.pipe()
        try:
            if write in candidates:
                return read, write
            if read in candidates:
                moved = os.dup(read)
                os.close(read)
                read = moved
            fd = next(n for n in candidates if not cls.is_open(n))
            os.dup2(write, fd)
            os.close(write)
            return read, fd
        except Exception:
            for desc in (read, write):
                try:
                    os.close(desc)
                except OSError:
                    pass
            raise

    @staticmethod
    def is_open(fd):
        try:
            os.fstat(fd)
        except OSError:
            return False
        return True

    def test_a_relative_cache_answers_without_trying(self):
        relative = {k: v for k, v in self.env.items() if k != "AO_BIN_CACHE_DIR"}
        shells = {"dash": ["/bin/sh"], **{k: v for k, v in base.SHELLS.items() if k == "busybox"}}
        for name, shell in shells.items():
            self.shell = shell
            for env in (dict(AO_BIN_CACHE_DIR="relcache/bin"), dict(relative, XDG_CACHE_HOME="xdg")):
                with self.subTest(shell=name, cache=env.get("AO_BIN_CACHE_DIR", "xdg")):
                    self.env, saved = env if "PATH" in env else self.env | env, self.env
                    try:
                        self.assertEqual(self.call("--help", timeout=PROCESS_HANG_TIMEOUT), self.expected)
                    finally:
                        self.env = saved
        self.settle()
        self.assertEqual((self.pids("bg.start"), self.mirror.requests), ([], 0))

    def test_a_cache_the_install_refuses_starts_nothing(self):
        other = self.root / "elsewhere" / "bin"  # group-writable under umask 002, not ours to fix
        other.mkdir(parents=True)
        for folder in (other.parent, other):
            folder.chmod(0o775)
        stranger = self.bin / "stat"  # every folder looks owned by someone else
        cases = (
            ("trailing slash", dict(AO_BIN_CACHE_DIR=f"{self.cache}/"), None),
            ("group-writable", dict(AO_BIN_CACHE_DIR=str(other)), None),
            ("another owner", {}, '#!/bin/sh\necho "999999 700"\n'),
        )
        for label, env, shim in cases:
            with self.subTest(label):
                if shim:
                    self.lock_dir()
                    stranger.write_text(shim)
                    stranger.chmod(0o755)
                self.assertEqual(self.calls(5, "--help", **env), [self.expected] * 5)
                self.settle()
                self.assertEqual((self.pids("bg.start"), self.mirror.requests), ([], 0))
        self.assertEqual(sorted(p.name for p in other.iterdir()), [])

    def test_a_cache_the_install_can_repair_is_accepted(self):
        # folders named agent-orchestration that our tools left group-writable under umask 002
        self.cache, self.entry = base.Launcher.group_writable_cache(self)
        self.marker = self.entry / "orch.verified"
        self.assertEqual(self.call("--help"), self.expected)
        self.settle(self.marker.exists)
        self.assertEqual(self.mirror.requests, 1)
        for folder in (self.cache.parent, self.cache, self.entry.parent, self.entry):
            self.assertEqual(folder.stat().st_mode & 0o022, 0, folder)

    def test_a_background_install_takes_over_only_an_abandoned_lock(self):
        for minutes, requests in ((9, 0), (15, 1)):
            with self.subTest(minutes=minutes):
                lock = self.lock_dir()
                lock.write_text("someone else\n")
                self.age(lock, minutes)
                self.assertEqual(self.call("--help"), self.expected)
                self.settle(lambda expected=requests: not expected or self.marker.exists())
                self.assertEqual((self.mirror.requests, len(self.pids("bg.start"))), (requests, requests))
                if requests:
                    self.assertEqual(self.leftovers(), ["orch", "orch.verified"])
                    continue
                # a fresh lock is respected: no call starts an install, and one started anyway leaves at once
                started = time.monotonic()
                self.assertEqual(self.call("install", "--background"), (b"", b"", 0))
                self.assertLess(time.monotonic() - started, 3)
                self.assertEqual((self.mirror.requests, self.leftovers()), (0, [".install"]))
                self.assertEqual(lock.read_text(), "someone else\n")

    def test_a_failing_mirror_is_tried_once_per_window_and_reported_once(self):
        self.mirror.mode = "fail"
        now = int(time.time())
        told = []
        retry = self.entry / ".retry"

        def window(at, attempts):
            tried, spawned = self.mirror.requests, len(self.pids("bg.start"))
            outcomes = self.calls(10, "--help", FAKE_NOW=str(at))
            self.settle(retry.exists)
            if attempts == tried:  # before the next allowed time nothing starts
                self.assertEqual(len(self.pids("bg.start")), spawned)
            for stdout, stderr, code in outcomes:
                self.assertEqual((stdout, code), (self.expected[0], 0))
                self.assertTrue(stderr.endswith(self.expected[1]), stderr)
                if extra := stderr[: len(stderr) - len(self.expected[1])]:
                    told.append(extra)
            self.assertEqual(self.mirror.requests, attempts)

        window(now, 1)
        self.assertEqual(retry.read_text(), f"{now + 600} 1 offline\n")
        window(now + 300, 1)
        window(now + 599, 1)
        window(now + 600, 2)  # ten minutes, then an hour
        self.assertEqual(retry.read_text(), f"{now + 4200} 2 offline\n")
        window(now + 4199, 2)
        window(now + 4200, 3)
        self.assertEqual(
            told,
            [
                b"action: the background engine download failed (offline). "
                + f'Run sh "{self.scripts}/orch" install on a connected host or follow references/no-python.md\n'.encode()
            ],
        )
        self.assertFalse((self.entry / ".told").exists())
        self.assertEqual(self.health(), self.release(status="fallback", engine="python", reason="offline"))
        # an explicit install ignores .retry and reports its own failure
        stdout, stderr, code = self.call("install", FAKE_NOW=str(now + 4201))
        self.assertEqual((code, self.mirror.requests, stderr.count(b"action:")), (1, 4, 1), stderr)
        self.assertIn(b"download failed", stderr)
        self.assertEqual(retry.read_text(), f"{now + 7800} 3 offline\n")
        self.mirror.mode = "ok"
        self.assertEqual(self.call("install")[2], 0)
        self.assertEqual(self.leftovers(), ["orch", "orch.verified"])
        self.assertEqual(self.health(), self.release(status="installed", engine="native", reason=None))

    def test_a_failed_background_install_records_its_reason(self):
        broken = b"#!/bin/sh\nexit 3\n"
        cases = (
            ("error", self.payload.read_bytes(), dict(AO_RELEASE_BASE_URL="http://mirror.invalid")),
            ("sha_mismatch", b"other bytes", {}),
            ("skew", broken, {}),  # the pinned binary fails its self-check
        )
        for reason, body, env in cases:
            with self.subTest(reason=reason):
                for name in (".retry", ".told"):
                    (self.entry / name).unlink(missing_ok=True)
                self.mirror.payload = body
                if reason == "skew":
                    self.sha = hashlib.sha256(broken).hexdigest()
                    (self.scripts / "engine.txt").write_text(f"1.2.3 {base.TARGET} {self.sha}\n")
                    self.entry = self.entry.with_name(f"{base.TARGET}-{self.sha[:12]}")
                stdout, stderr, code = self.call("install", "--background", **env)
                self.assertEqual((stdout, code, stderr), (b"", 1, b""))  # its own output is /dev/null
                self.assertTrue((self.entry / ".retry").read_text().endswith(f" 1 {reason}\n"))
                self.assertEqual(self.health(), self.release(status="fallback", engine="python", reason=reason))
                self.assertEqual(self.leftovers(), [".retry", ".told"])

    def test_offline_read_only_or_toolless_hosts_never_try_or_print(self):
        def quiet(**env):
            self.assertEqual(self.calls(10, "--help", **env), [self.expected] * 10)
            self.settle()
            self.assertEqual((self.pids("bg.start"), self.mirror.requests), ([], 0))

        with self.subTest("offline"):
            quiet(AO_OFFLINE="1")
            self.assertFalse(self.cache.exists())
        with self.subTest("offline with a failure to report"):
            self.lock_dir()
            (self.entry / ".told").touch()
            quiet(AO_OFFLINE="1")
            self.assertEqual(self.leftovers(), [".told"])
        with self.subTest("read-only cache"):
            folders = (self.cache, self.entry.parent, self.entry)
            for folder in folders:
                folder.chmod(0o500)
            try:
                quiet()
            finally:
                for folder in folders:
                    folder.chmod(0o700)
            self.assertEqual(self.leftovers(), [".told"])
        with self.subTest("read-only parent"):
            parent = self.root / "read-only"
            parent.mkdir(mode=0o500)
            quiet(AO_BIN_CACHE_DIR=str(parent / "cache"))
            self.assertEqual(list(parent.iterdir()), [])
        with self.subTest("no curl or wget"):
            quiet(PATH=f"{self.bin}:{self.host_without('curl', 'wget')}")
            self.assertEqual(self.leftovers(), [".told"])

    def test_the_lock_holder_rechecks_the_pin_and_retry(self):
        retry, now = self.entry / ".retry", int(time.time())
        self.lock_dir()
        (self.entry / ".told").touch()
        retry.write_text(f"{now + 600} 1 \x1b]0;title\x07\n")  # only a known word is printed
        stdout, stderr, code = self.call("--help")
        self.assertEqual((stdout, code), (self.expected[0], 0))
        self.assertTrue(stderr.startswith(b"action: the background engine download failed (error). "), stderr)
        self.assertEqual(self.call("install", "--background"), (b"", b"", 0))
        self.assertEqual((self.pids("bg.start"), self.mirror.requests, self.leftovers()), ([], 0, [".retry"]))
        retry.write_text(f"{now + 86400} 1 offline\n")  # the clock went back: try now
        self.assertEqual(self.call("install", "--background"), (b"", b"", 0))
        self.assertEqual(self.call("install", "--background"), (b"", b"", 0))
        self.assertEqual((self.mirror.requests, self.leftovers()), (1, ["orch", "orch.verified"]))
        self.assertEqual(len(list(self.entry.glob("skill.*"))), 1)

    def test_require_native_starts_nothing(self):
        self.lock_dir()
        (self.entry / ".told").touch()  # a later call with the fallback reports it
        stdout, stderr, code = self.call("--help", AO_NATIVE="require")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.settle()
        self.assertEqual((self.pids("bg.start"), self.mirror.requests, self.leftovers()), ([], 0, [".told"]))

    def test_a_hit_runs_the_binary_and_reads_no_miss_record(self):
        self.assertEqual(self.call("install")[2], 0)
        (self.entry / ".told").touch()
        (self.entry / ".retry").write_text(f"{int(time.time()) + 600} 1 offline\n")
        self.assertEqual(self.call("x"), self.hit())
        self.assertEqual(self.leftovers(), [".retry", ".told", "orch", "orch.verified"])
        self.assertEqual((self.pids("bg.start"), self.mirror.requests), ([], 1))
