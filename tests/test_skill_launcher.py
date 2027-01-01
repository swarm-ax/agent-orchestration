"""Exercise the shipped launcher without a checkout or a network."""

import hashlib
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor, wait
from pathlib import Path
from tests._isolation import PROCESS_HANG_TIMEOUT

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / "skills/agent-orchestration"
ARCH = "arm64" if platform.machine() in ("arm64", "aarch64") else "x64"
TARGET = "darwin-arm64" if sys.platform == "darwin" else f"linux-{ARCH}-musl"
SHELLS = {
    name: argv
    for name, argv in (
        ("dash", [shutil.which("dash")]),
        ("bash", [shutil.which("bash")]),
        ("busybox", [shutil.which("busybox"), "sh"]),
    )
    if argv[0]
}


class Launcher(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="skill only ")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.scripts = self.root / "scripts"
        shutil.copytree(
            SKILL / "scripts",
            self.scripts,
            ignore=shutil.ignore_patterns("__pycache__", "engine.mjs"),
        )
        self.launcher = self.scripts / "orch"
        self.cache = self.root / "cache"
        self.bin = self.root / "bin"
        self.bin.mkdir()
        (self.bin / "busybox").write_text('#!/bin/sh\nexec "$@"\n')
        (self.bin / "busybox").chmod(0o755)
        self.payload = self.root / "payload"
        self.payload.write_text(
            '#!/bin/sh\n[ "$1" = --self-check ] || echo "$AO_PYTHON_CLI|$*"\n'
        )
        sha = hashlib.sha256(self.payload.read_bytes()).hexdigest()
        self.final = self.cache / "1.2.3" / f"{TARGET}-{sha[:12]}" / "orch"
        (self.scripts / "engine.txt").write_text(f"1.2.3 {TARGET} {sha}\n")
        self.env = dict(
            HOME=str(self.root),
            PATH=f"{self.bin}:/usr/bin:/bin",
            AO_BIN_CACHE_DIR=str(self.cache),
            AO_RELEASE_BASE_URL="https://mirror.invalid",
            AO_ENGINE="ts",
            PAYLOAD=str(self.payload),
        )
        self.shell = ["/bin/sh"]
        self.curl = self.bin / "curl"
        self.curl.write_text(f"""#!/bin/sh
case "$*" in *https://mirror.invalid/engine-v1.2.3/agent-orchestration-{TARGET}*) ;; *) exit 9;; esac
echo fetch >> "$HOME/log"
cat "$PAYLOAD"
exit "${{FAIL:-0}}"
""")
        self.curl.chmod(0o755)

    def call(self, *args, trace=False, **env):
        return subprocess.run(
            [*self.shell, *(["-x"] if trace else []), self.launcher, *args],
            env=self.env | env,
            cwd=self.root,
            capture_output=True,
            timeout=PROCESS_HANG_TIMEOUT,
        )

    def refused(self, **env):
        result = self.call("install", **env)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stderr.count(b"action:"), 1, result.stderr)
        self.assertFalse(self.final.exists())

    def test_fallback(self):
        cli = self.scripts / "orch.py"
        expected = subprocess.run(
            ["python3", cli, "--help"], env=self.env | {"AO_ENGINE": "python"}, capture_output=True
        )
        self.assertEqual(expected.returncode, 0)
        self.root.chmod(0o555)
        self.addCleanup(self.root.chmod, 0o700)
        for engine in ("", "python", "ts"):
            result = self.call("--help", AO_ENGINE=engine)
            self.assertEqual(
                (result.stdout, result.stderr, result.returncode),
                (expected.stdout, expected.stderr, 0),
            )
        self.assertFalse(self.cache.exists())
        self.assertFalse((self.root / "log").exists())

    def test_a_direct_orch_py_call_answers_as_the_launcher_does(self):
        # An engine that leaves `py` to Python runs it as a child, as the native binary does (#1879).
        self.payload.write_text(
            '#!/bin/sh\n[ "$1" != --self-check ] || exit 0\necho run >> "$HOME/engine-runs"\n'
            'if [ "$1" = py ]; then python3 -I "$AO_PYTHON_CLI" --help; exit $?; fi\necho "$AO_PYTHON_CLI|$*"\n'
        )
        sha = hashlib.sha256(self.payload.read_bytes()).hexdigest()
        (self.scripts / "engine.txt").write_text(f"1.2.3 {TARGET} {sha}\n")
        self.assertEqual(self.call("install").returncode, 0)
        runs = self.root / "engine-runs"
        base = {key: value for key, value in self.env.items() if key != "AO_ENGINE"}
        # The edges of the launcher's Python rule: `${AO_ENGINE:-python}` is python, or AO_NATIVE is 0.
        for engine, native in ((None, None), ("", "require"), ("python", None), ("hybrid", None), ("hybrid", "0"),
                               ("ts", "require"), ("node", None)):
            env = base | {key: value for key, value in (("AO_ENGINE", engine), ("AO_NATIVE", native)) if value is not None}
            seen = []
            for command in (["python3", self.scripts / "orch.py"], [*self.shell, self.launcher]):
                runs.unlink(missing_ok=True)
                done = subprocess.run([*command, "py"], env=env, cwd=self.root, capture_output=True, timeout=PROCESS_HANG_TIMEOUT)
                seen.append((done.stdout, done.stderr, done.returncode,
                             len(runs.read_text().splitlines()) if runs.exists() else 0))
            with self.subTest(engine=engine, native=native):
                self.assertEqual(seen[0], seen[1])
                self.assertEqual(seen[0][3], int(engine not in (None, "", "python") and native != "0"))

    def group_writable_cache(self, parent="agent-orchestration"):
        # the cache as our own tools leave it under umask 002
        cache = self.root / parent / "bin"
        entry = cache / "1.2.3" / self.final.parent.name
        entry.mkdir(parents=True)
        for folder in (cache.parent, cache, cache.parent / "bin" / "1.2.3", entry):
            folder.chmod(0o775)
        self.env["AO_BIN_CACHE_DIR"] = str(cache)
        return cache, entry

    def test_install_takes_group_write_back_from_its_own_agent_orchestration_folders(self):
        cache, entry = self.group_writable_cache()
        planted = entry / "orch"  # what was already inside is not trusted
        planted.write_text("#!/bin/sh\necho planted\n")
        planted.chmod(0o700)
        (entry / "orch.verified").write_text("0" * 64 + " 1 700 1 1 1 1\n")
        result = self.call("install")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(planted.read_bytes(), self.payload.read_bytes())
        for folder in (cache.parent, cache, cache / "1.2.3", entry):
            self.assertEqual(folder.stat().st_mode & 0o022, 0, folder)
        self.assertEqual(self.call("classify", AO_NATIVE="require").returncode, 0)

    def test_install_still_refuses_a_group_writable_folder_it_does_not_own_the_name_of(self):
        cache, entry = self.group_writable_cache("elsewhere")
        result = self.call("install")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"chmod go-w", result.stderr)
        self.assertEqual(cache.parent.stat().st_mode & 0o777, 0o775)
        link = self.root / "agent-orchestration"
        link.symlink_to(cache.parent)
        self.env["AO_BIN_CACHE_DIR"] = str(link / "bin")
        self.assertNotEqual(self.call("install").returncode, 0)
        self.assertEqual(cache.parent.stat().st_mode & 0o777, 0o775)

    def test_abandoned_lock_allows_independent_download(self):
        lock = self.final.parent / ".install"
        for directory in (
            self.cache,
            self.final.parent.parent,
            self.final.parent,
            lock,
        ):
            directory.mkdir(mode=0o700)
        sleeper = self.bin / "sleep"
        sleeper.write_text('#!/bin/sh\necho wait >> "$HOME/log"\n')
        sleeper.chmod(0o755)
        result = self.call("install")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            (self.root / "log").read_text().splitlines(), ["wait"] * 4 + ["fetch"]
        )
        self.assertTrue(lock.is_dir())

    def lock_dir(self):
        for directory in (self.cache, self.final.parent.parent, self.final.parent):
            directory.mkdir(mode=0o700, exist_ok=True)
        return self.final.parent / ".install"

    def age(self, path, minutes):
        old = time.time() - minutes * 60
        os.utime(path, (old, old))

    def sleepless(self):
        sleeper = self.bin / "sleep"
        sleeper.write_text('#!/bin/sh\necho wait >> "$HOME/log"\n')
        sleeper.chmod(0o755)

    def test_the_lock_does_not_rely_on_mkdir_being_atomic(self):
        # uutils mkdir has returned success to both of two racing callers.
        real = shutil.which("mkdir")
        shim = self.bin / "mkdir"
        shim.write_text(f'#!/bin/sh\ncase "$1" in */.install) exit 0 ;; esac\nexec {real} "$@"\n')
        shim.chmod(0o755)
        self.install_waiter()
        self.env["MARKER"] = str(self.final.with_name("orch.verified"))
        sleeper = self.bin / "sleep"
        sleeper.write_text('#!/bin/sh\n: > "$HOME/waiting"\nwait-for "$MARKER"\n')
        sleeper.chmod(0o755)
        self.curl.write_text(
            self.curl.read_text().replace('cat "$PAYLOAD"', 'wait-for "$HOME/waiting" || exit 1\ncat "$PAYLOAD"')
        )
        for name, shell in SHELLS.items():
            if name == "busybox":
                continue  # its applets ignore the mock mkdir and sleep, so the shim cannot stage the race
            with self.subTest(shell=name):
                self.shell = shell
                shutil.rmtree(self.cache, ignore_errors=True)
                for leftover in ("log", "waiting"):
                    (self.root / leftover).unlink(missing_ok=True)
                with ThreadPoolExecutor(2) as pool:
                    jobs = [pool.submit(self.call, "install") for _ in range(2)]
                self.assertEqual([job.result().returncode for job in jobs], [0, 0])
                self.assertEqual((self.root / "log").read_text().count("fetch"), 1)
                self.assertFalse((self.final.parent / ".install").exists())

    def test_a_lock_is_taken_over_only_when_old_and_released_only_by_its_holder(self):
        self.sleepless()
        self.curl.write_text(
            self.curl.read_text().replace(
                'cat "$PAYLOAD"', f'cat "{self.final.parent / ".install"}" > "$HOME/lock-at-fetch" 2>/dev/null\ncat "$PAYLOAD"'
            )
        )
        for name, shell in SHELLS.items():
            self.shell = shell
            lock = self.lock_dir()
            for state in ("fresh file", "fresh folder", "old file", "old folder"):
                with self.subTest(shell=name, lock=state):
                    shutil.rmtree(self.final.parent, ignore_errors=True)
                    lock = self.lock_dir()
                    self.final.parent.mkdir(exist_ok=True, mode=0o700)
                    (self.root / "log").unlink(missing_ok=True)
                    (self.root / "lock-at-fetch").unlink(missing_ok=True)
                    if state.endswith("file"):
                        lock.write_text("someone else\n")
                    else:
                        lock.mkdir(mode=0o700)
                    # finds round whole minutes differently, so test well on each side of ten
                    self.age(lock, 15 if state.startswith("old") else 9)
                    result = self.call("install")
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(self.final.read_bytes(), self.payload.read_bytes())
                    # busybox runs its own sleep, so only the other shells log the waits
                    waits = (self.root / "log").read_text().count("wait") if name != "busybox" else None
                    if state.startswith("old"):
                        self.assertEqual((waits in (None, 0), lock.exists()), (True, False))
                        held = (self.root / "lock-at-fetch").read_text()  # a taken-over lock is held again
                        self.assertTrue(held.strip() and held != "someone else\n", held)
                    else:  # a lock that is not ours stays, and is waited for four times
                        self.assertEqual((waits in (None, 4), lock.exists()), (True, True))
                        if state == "fresh file":
                            self.assertEqual(lock.read_text(), "someone else\n")

    def test_a_lock_taken_by_another_installer_is_not_released_by_the_first(self):
        # The lock changes hands while the first installer downloads.
        lock = self.lock_dir()
        self.curl.write_text(
            self.curl.read_text().replace(
                'cat "$PAYLOAD"', f'rm -f "{lock}"; echo thief > "{lock}"\ncat "$PAYLOAD"'
            )
        )
        for name, shell in SHELLS.items():
            with self.subTest(shell=name):
                self.shell = shell
                shutil.rmtree(self.final.parent, ignore_errors=True)
                lock = self.lock_dir()
                result = self.call("install")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(lock.read_text(), "thief\n")

    def test_the_lock_survives_sh_e_a_vanished_lock_and_a_mktemp_without_u(self):
        # busybox runs its own mktemp, so the missing -u is exercised under dash and bash only
        lock = self.lock_dir()
        real = shutil.which("mktemp")
        shim = self.bin / "mktemp"
        shim.write_text(f'#!/bin/sh\n[ "$1" = -u ] && exit 1\nexec {real} "$@"\n')
        shim.chmod(0o755)
        self.curl.write_text(
            self.curl.read_text().replace(
                'cat "$PAYLOAD"', f'cp "{lock}" "$HOME/lock-at-fetch"\nrm -f "{lock}"\ncat "$PAYLOAD"'
            )
        )
        for name, shell in SHELLS.items():
            with self.subTest(shell=name):
                self.shell = [*shell, "-e"]
                shutil.rmtree(self.final.parent, ignore_errors=True)
                lock = self.lock_dir()
                (self.root / "lock-at-fetch").unlink(missing_ok=True)
                result = self.call("install")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.final.read_bytes(), self.payload.read_bytes())
                # the owner token is the pid plus a suffix, or the pid and 0 without mktemp -u
                self.assertRegex((self.root / "lock-at-fetch").read_text(), r"^\d+\.\w+\n$")

    def install_waiter(self):
        wait = self.bin / "wait-for"
        wait.write_text(
            '#!/bin/sh\nn=0\nuntil test -f "$1"; do\n'
            '  test -d "$HOME" || exit 1\n'
            '  test ! -f "$PEER_DONE" || exit 1\n'
            "  n=$((n + 1))\n"
            "  [ $n -lt 1500 ] || exit 1\n"
            "  /bin/sleep 0.01\n"
            "done\n"
        )
        wait.chmod(0o755)

    def test_contended_publish_rechecks_the_last_marker(self):
        self.install_waiter()
        lock = self.final.parent / ".install"
        for directory in (self.cache, self.final.parent.parent, self.final.parent, lock):
            directory.mkdir(mode=0o700)
        sleeper = self.bin / "sleep"
        sleeper.write_text("#!/bin/sh\nexit 0\n")
        sleeper.chmod(0o755)
        # All installers decide to publish before any rename. Delay the first
        # marker until its binary has been replaced by the other three.
        move = self.bin / "mv"
        move.write_text("""#!/bin/sh
set -e
case $3 in
  */orch)
    : > "$HOME/started-$WORKER"
    if [ "$WORKER" = 0 ]; then
      for n in 1 2 3; do wait-for "$HOME/started-$n"; done
    else
      wait-for "$HOME/first"
    fi ;;
  */orch.verified)
    if [ "$WORKER" = 0 ]; then
      : > "$HOME/first"
      wait-for "$HOME/release"
    fi ;;
esac
exec /bin/mv "$@"
""")
        move.chmod(0o755)
        with ThreadPoolExecutor(4) as pool:
            jobs = [pool.submit(self.call, "install", WORKER=str(n)) for n in range(4)]
            try:
                for job in jobs[1:]:
                    result = job.result()
                    self.assertEqual(result.returncode, 0, result.stderr)
            finally:
                (self.root / "release").touch()
            first = jobs[0].result()
            self.assertEqual(first.returncode, 0, first.stderr)
        self.assertTrue(lock.is_dir())
        self.assertEqual(len(list(lock.parent.glob("skill.*"))), 4)
        self.assertEqual(list(lock.parent.glob(".orch.*")), [])
        self.assertEqual(list(lock.parent.glob(".verified.*")), [])
        result = self.call("classify", AO_NATIVE="require")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(b"orch.py|classify", result.stdout)

    def test_publish_without_links_and_reuse_matching_binary(self):
        link = self.bin / "ln"
        link.write_text('#!/bin/sh\n: > "$HOME/link-attempt"\nexit 1\n')
        link.chmod(0o755)
        result = self.call("install")
        self.assertEqual(result.returncode, 0, result.stderr)
        installed = self.final.stat()
        self.final.with_name("orch.verified").unlink()
        result = self.call("install")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / "link-attempt").exists())
        self.assertEqual(self.final.stat().st_ino, installed.st_ino)
        self.assertEqual(self.call("classify", AO_NATIVE="require").returncode, 0)

    def test_repair_corrupt_regular_file_but_refuse_symlinks(self):
        self.assertEqual(self.call("install").returncode, 0)
        self.final.write_text("corrupt")
        self.assertEqual(self.call("install").returncode, 0)
        self.assertEqual(self.final.read_bytes(), self.payload.read_bytes())
        self.final.unlink()
        self.final.symlink_to(self.payload)
        self.assertNotEqual(self.call("install").returncode, 0)
        self.assertTrue(self.final.is_symlink())

    def test_recovery_when_corrupt_binary_and_abandoned_lock_coexist(self):
        self.assertEqual(self.call("install").returncode, 0)
        self.final.write_text("corrupt")
        lock = self.final.parent / ".install"
        lock.mkdir()
        sleeper = self.bin / "sleep"
        sleeper.write_text("#!/bin/sh\nexit 0\n")
        sleeper.chmod(0o755)
        result = self.call("install")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(lock.is_dir())
        self.assertEqual(self.final.read_bytes(), self.payload.read_bytes())
        self.assertEqual(self.call("classify", AO_NATIVE="require").returncode, 0)

    def test_download_timeouts(self):
        for name in ("dirname", "uname", "stat", "id", "mkdir", "mktemp", "rm", "rmdir"):
            (self.bin / name).symlink_to(shutil.which(name))
        for name, expected in (("curl", "--connect-timeout 10"), ("wget", "-T 30 -t 1")):
            with self.subTest(name=name):
                tool = self.bin / name
                tool.write_text('#!/bin/sh\necho "$*" >> "$HOME/args"\nexit 1\n')
                tool.chmod(0o755)
                self.refused(PATH=str(self.bin))
                args = self.root / "args"
                calls = args.read_text().splitlines()
                self.assertEqual(len(calls), 1)
                args.unlink()
                tool.unlink()
                self.assertIn(expected, calls[0])
                self.assertNotIn("--max-time", calls[0])

    def traced_install(self, index, peer):
        # POSIX sh combines xtrace and diagnostics on stderr.
        try:
            result = self.call("install", trace=True, PEER_DONE=str(self.root / f"trace.{peer}"))
            rc, stdout, stderr = result.returncode, result.stdout, result.stderr
        except subprocess.TimeoutExpired as exc:
            rc, stdout, stderr = "timeout", exc.stdout, exc.stderr
        (self.root / f"trace.{index}").write_bytes(stderr or b"")
        return rc, stdout

    def parallel_install(self):
        with ThreadPoolExecutor(2) as pool:
            # Some mkdir implementations can report two winners in a race.
            # Start the waiter only after the owner has entered curl.
            owner = pool.submit(self.traced_install, 1, 2)
            while not owner.done() and not (self.root / "downloading").exists():
                wait([owner], timeout=0.01)  # timeout-contract: sample installers without waiting for them to finish
            contender = pool.submit(self.traced_install, 2, 1)
            results = [owner.result(), contender.result()]
        reports = [f"HOME/waiting exists={(self.root / 'waiting').exists()}"]
        for index, (rc, stdout) in enumerate(results, 1):
            trace = self.root / f"trace.{index}"
            reports.append(
                f"installer {index}: rc={rc} stdout={stdout!r} stderr ({trace.name}):\n"
                + trace.read_text(errors="replace")
            )
        listing = subprocess.run(
            ["ls", "-la", self.final.parent], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        reports.append(f"ls -la {self.final.parent}\n" + listing.stdout.decode(errors="replace"))
        details = "\n".join(reports)
        self.assertEqual([rc for rc, _ in results], [0, 0], details)
        return details

    def test_parallel_failure_reports_both_traces_and_pin_directory(self):
        self.final.parent.mkdir(parents=True)
        (self.final.parent / ".install").mkdir()
        self.launcher.write_text("#!/bin/sh\necho output\necho failure >&2\nexit 7\n")
        with self.assertRaises(AssertionError) as failure:
            self.parallel_install()
        report = str(failure.exception)
        for index in (1, 2):
            self.assertIn(f"installer {index}: rc=7", report)
            self.assertIn(f"trace.{index}", report)
            trace = (self.root / f"trace.{index}").read_text()
            self.assertIn("+ echo output", trace)
            self.assertIn(trace, report)
        self.assertIn("HOME/waiting exists=False", report)
        self.assertIn("stdout=b'output", report)
        self.assertIn("failure", report)
        self.assertRegex(report, r"(?m)^d[rwx-]{9}.* \.install$")

    def test_parallel_and_pin(self):
        # Hold the download until the other installer contends, then let the
        # waiter retry only after publication, regardless of scheduler delays.
        self.install_waiter()
        self.env["MARKER"] = str(self.final.with_name("orch.verified"))
        sleeper = self.bin / "sleep"
        sleeper.write_text('#!/bin/sh\n: > "$HOME/waiting"\nwait-for "$MARKER"\n')
        sleeper.chmod(0o755)
        self.curl.write_text(
            self.curl.read_text().replace(
                'cat "$PAYLOAD"',
                ': > "$HOME/downloading"\nwait-for "$HOME/waiting" || exit 1\ncat "$PAYLOAD"',
            )
        )
        details = self.parallel_install()
        self.assertTrue((self.root / "waiting").exists(), details)
        self.assertTrue(self.final.is_file(), details)
        self.assertEqual(self.final.read_bytes(), self.payload.read_bytes(), details)
        self.assertFalse((self.cache / "current").exists(), details)
        self.assertEqual(
            self.call("a b").stdout.strip(), f"{self.scripts}/orch.py|a b".encode(), details
        )
        self.assertIn(
            b"usage:",
            self.call("--help", AO_ENGINE="python", AO_BIN_PATH=str(self.final)).stdout,
            details,
        )
        self.assertIn(b"usage:", self.call("--help", AO_ENGINE="").stdout, details)
        self.final.rename(self.root / "other")
        (self.cache / "current").symlink_to(self.root)
        (self.root / "orch").symlink_to(self.root / "other")
        # a miss would start a background install; MissPath covers that
        self.assertIn(b"usage:", self.call("--help", AO_OFFLINE="1").stdout, details)
        self.final.symlink_to(self.root / "other")
        self.assertIn(b"usage:", self.call("--help").stdout, details)
        self.final.unlink()
        self.final.write_text("#!/bin/sh\necho corrupt\n")
        self.final.chmod(0o755)
        self.assertIn(b"usage:", self.call("--help").stdout, details)
        self.assertEqual((self.root / "log").read_text().count("fetch"), 1, details)

    def test_bad_download_and_retry(self):
        data = self.payload.read_bytes()
        for bad in (data[:10], data + b"extra"):
            self.payload.write_bytes(bad)
            self.refused()
        self.payload.write_bytes(data)
        self.refused(FAIL="18")
        self.assertEqual(self.call("install").returncode, 0)
        self.payload.write_bytes(b"bad")
        self.assertEqual(self.call("install").returncode, 0)
        self.assertEqual(self.final.read_bytes(), data)

    def test_hostile(self):
        self.cache.symlink_to(self.root)
        self.refused()
        self.cache.unlink()
        self.cache.mkdir()
        self.cache.chmod(0o777)
        self.refused()
        self.cache.chmod(0o700)
        (self.cache / "1.2.3").symlink_to(self.root)
        self.refused()
        stat = self.bin / "stat"
        stat.write_text('#!/bin/sh\necho "999999 700"\n')
        stat.chmod(0o755)
        self.refused()
        self.assertFalse((self.root / "log").exists())

    def test_offline_and_minimal_path(self):
        self.refused(AO_OFFLINE="1")
        self.assertFalse((self.root / "log").exists())
        self.curl.unlink()
        for tool in (
            "dirname",
            "uname",
            "stat",
            "id",
            "awk",
            "cut",
            "sha256sum",
            "shasum",
            "mkdir",
            "mktemp",
            "rm",
        ):
            if path := shutil.which(tool):
                (self.bin / tool).symlink_to(path)
        result = self.call("install", PATH=str(self.bin))
        self.assertIn(b"curl", result.stderr)
        self.assertIn(b"wget", result.stderr)
        self.assertIn(b"action:", self.call("classify", PATH=str(self.bin)).stderr)
        (self.bin / "python3").symlink_to(sys.executable)
        self.assertIn(b"usage:", self.call("--help", PATH=str(self.bin)).stdout)
        self.assertEqual(
            subprocess.run(
                [sys.executable, self.scripts / "orch.py", "--help"],
                env={"PATH": str(self.bin)},
                capture_output=True,
            ).returncode,
            0,
        )

    def test_checkout_engine_dir_with_either_source_marker(self):
        native = self.bin / "native"
        native.write_text('#!/bin/sh\nprintf "%s\\n" "${AO_ENGINE_DIR-unset}"\n')
        native.chmod(0o755)
        checkout = self.bin / "orch"
        shutil.copyfile(ROOT / "bin/orch", checkout)
        node = self.bin / "node"
        node.write_text(f'#!/bin/sh\nif [ "$1" = --version ]; then echo v26.15.0; else exec "{native}"; fi\n')
        node.chmod(0o755)
        (self.scripts / "engine.mjs").write_text("// Node fixture\n")
        engine = self.root / "engine"
        cli = engine / "src" / "cli.ts"
        cli.parent.mkdir(parents=True)
        bridge = engine / "bridge.py"
        for marker in (None, bridge, cli):
            if marker is not None:
                marker.touch()
            expected = b"unset\n" if marker is None else f"{engine.resolve()}\n".encode()
            for entry, env in (
                (checkout, {"AO_BIN_PATH": str(native)}),
                (self.launcher, {"AO_NATIVE": "0"}),
            ):
                with self.subTest(marker=marker, entry=entry):
                    result = subprocess.run(
                        [*self.shell, entry.resolve(), "check"],
                        env=self.env | {"AO_ENGINE_DIR": "/stale"} | env,
                        cwd=self.root,
                        capture_output=True,
                        timeout=PROCESS_HANG_TIMEOUT,
                    )
                    self.assertEqual((result.returncode, result.stdout, result.stderr), (0, expected, b""))
            if marker is not None:
                marker.unlink()

    def test_launcher_sync(self):
        from tools.repo_checks import check_launcher
        from tools.repo_common import Report

        (self.root / "bin").mkdir(exist_ok=True)
        (self.root / "bin/orch").write_text("drift")
        launcher = self.root / "skills/agent-orchestration/scripts/orch"
        launcher.parent.mkdir(parents=True)
        launcher.write_text("source")
        report = Report()
        check_launcher(self.root, report)
        self.assertIn(
            "cp skills/agent-orchestration/scripts/orch bin/orch", report.errors[0]
        )

    def test_unpublished_host_keeps_python(self):
        uname = self.bin / "uname"
        for system, arch in (
            ("Darwin", "x86_64"),
            ("Linux", "riscv64"),
            ("FreeBSD", "amd64"),
        ):
            uname.write_text(f"#!/bin/sh\necho {system} {arch}\n")
            uname.chmod(0o755)
            for engine in ("", "ts"):
                result = self.call("--help", AO_ENGINE=engine)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(b"usage:", result.stdout)
                if engine:
                    self.assertIn(b"no engine build", result.stderr)
                    self.assertEqual(len(result.stderr.splitlines()), 1)
                else:
                    self.assertEqual(result.stderr, b"")
            install = self.call("install", AO_ENGINE="")
            self.assertEqual(install.returncode, 0)
            self.assertIn(b"no engine build", install.stderr)
            self.assertFalse(self.cache.exists())

    def test_native_overrides_and_unsafe_parent(self):
        parent = self.root / "shared"
        parent.mkdir()
        parent.chmod(0o775)
        refused = self.call("install", AO_BIN_CACHE_DIR=str(parent / "cache"))
        self.assertIn(str(parent).encode(), refused.stderr)
        self.assertIn(b"chmod", refused.stderr)
        self.assertNotEqual(self.call("--help", AO_NATIVE="require").returncode, 0)
        self.assertEqual(self.call("install").returncode, 0)
        self.assertIn(b"usage:", self.call("--help", AO_NATIVE="0").stdout)
        self.assertIn(
            b"usage:",
            self.call("--help", AO_ENGINE="python", AO_NATIVE="require").stdout,
        )
        self.assertIn(b"orch.py|", self.call("--help", AO_NATIVE="require").stdout)

    def test_verified_identity_and_record(self):
        self.assertEqual(self.call("install").returncode, 0)
        marker = self.final.with_name("orch.verified")
        self.assertTrue(marker.is_file())
        records = list(self.final.parent.glob("skill.*"))
        self.assertEqual(
            [item.read_text().strip() for item in records], [str(self.root)]
        )

        def fallback():
            result = self.call("--help")
            self.assertIn(b"usage:", result.stdout)
            self.assertEqual(result.stderr.count(b"action:"), 1)

        saved = marker.read_bytes()
        marker.unlink()
        fallback()
        marker.write_bytes(saved)
        marker.chmod(0o666)
        fallback()
        marker.chmod(0o600)
        stat = self.bin / "stat"
        stat.write_text('#!/bin/sh\n/usr/bin/stat "$@" | sed "1s/^[0-9]*/999999/"\n')
        stat.chmod(0o755)
        fallback()
        stat.unlink()
        self.final.write_bytes(self.payload.read_bytes().replace(b"echo", b"exit"))
        fallback()
        self.final.unlink()
        self.final.symlink_to(self.payload)
        fallback()

    def test_perf_launcher(self):
        result = subprocess.run(
            [
                sys.executable,
                ROOT / "tools/repo.py",
                "perf",
                "--launcher",
                "--runs",
                "3",
                "--launcher-ms",
                "1000",
            ],
            capture_output=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(b"launcher", result.stdout)

    def test_exports_skill_dir_including_symlink(self):
        self.payload.write_text(
            '#!/bin/sh\n[ "$1" = --self-check ] || echo "$AO_SKILL_DIR|$AO_PYTHON_CLI|$*"\n'
        )
        sha = hashlib.sha256(self.payload.read_bytes()).hexdigest()
        (self.scripts / "engine.txt").write_text(f"1.2.3 {TARGET} {sha}\n")
        self.assertEqual(self.call("install").returncode, 0)
        direct = self.call("--help")
        self.assertEqual(direct.returncode, 0, direct.stderr)
        self.assertEqual(
            direct.stdout.decode().strip(),
            f"{self.root}|{self.scripts / 'orch.py'}|--help",
        )
        link = self.bin / "orch-link"
        link.symlink_to(self.launcher)
        via_link = subprocess.run(
            [*self.shell, link, "--help"],
            env=self.env,
            cwd=self.root,
            capture_output=True,
            timeout=PROCESS_HANG_TIMEOUT,
        )
        self.assertEqual(via_link.returncode, 0, via_link.stderr)
        self.assertEqual(via_link.stdout.decode().strip(), direct.stdout.decode().strip())

    def test_board_tick_backlog_ignore_exported_skill_dir(self):
        # Use a private executable that boots the real TS engine without AO_BIN_PATH in its env.
        node = shutil.which("node")
        cli = ROOT / "engine/src/cli.ts"
        if not node or not cli.exists():
            self.skipTest("node or engine/src/cli.ts missing")
        shutil.copy2(SKILL / "SKILL.md", self.root / "SKILL.md")
        shutil.copy2(SKILL / "catalog.yaml", self.root / "catalog.yaml")
        sentinel = self.bin / "python3"
        sentinel.write_text("#!/bin/sh\nexit 77\n")
        sentinel.chmod(0o755)
        wrapper = self.bin / "ao-engine"
        wrapper.write_text(
            f'#!/bin/sh\n[ "$1" = --self-check ] && exit 0\nunset AO_BIN_PATH\nexec "{node}" "{cli}" "$@"\n'
        )
        wrapper.chmod(0o755)
        assets = self.root / "assets.yaml"
        assets.write_text("{}\n")
        plans = self.root / "plans"
        plans.mkdir()
        snapshot = self.root / "snapshot.json"
        snapshot.write_text('{"threads":[]}\n')
        env = {
            "HOME": str(self.root),
            "PATH": self.env["PATH"],
            "AO_BIN_PATH": str(wrapper),
            "AO_ENGINE": "ts",
            "AGENT_ORCHESTRATION_ASSETS": str(assets),
        }
        cases = (
            ("board", "--plans-dir", str(plans)),
            ("tick", "--plans-dir", str(plans), "--snapshot", str(snapshot), "--now", "2026-03-04T05:06:07Z"),
            ("backlog", "--repo", "r", "--now", "2026-03-04T05:06:07Z"),
        )
        for args in cases:
            result = subprocess.run(
                [*self.shell, self.launcher, *args],
                env=env,
                cwd=self.root,
                capture_output=True,
                timeout=PROCESS_HANG_TIMEOUT,
            )
            self.assertEqual(result.returncode, 0, (args, result.stdout, result.stderr))

