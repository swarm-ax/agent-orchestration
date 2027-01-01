"""Launcher route to the Node 26 bundle (scripts/engine.mjs)."""

import os
import shutil
import subprocess
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

from tests import test_skill_launcher as base
from tests import test_skill_launcher_miss as miss
from tests._isolation import PROCESS_HANG_TIMEOUT

RUNTIME = "version: 1\npreferences:\n  runtime:\n"

FAKE_NODE = """#!/bin/sh
if [ "${1:-}" = --version ]; then
  if [ -n "${FAKE_NODE_VER_RAW+x}" ]; then
    printf '%s' "$FAKE_NODE_VER_RAW"
  else
    printf '%s\\n' "${FAKE_NODE_VERSION:-v26.15.0}"
  fi
  exit "${FAKE_NODE_VER_RC:-0}"
fi
script=$1
shift
exec /bin/sh "$script" "$@"
"""

FAKE_BUNDLE = """#!/bin/sh
[ -z "${NODE_LOG:-}" ] || printf 'ran:%s\\n' "$*" >> "$NODE_LOG"
pid_match=0
[ "$$" = "${_AO_LAUNCHER_PID:-}" ] && pid_match=1
if [ "${NODE_READ_STDIN:-}" = 1 ]; then
  stdin_data=$(cat)
  printf 'stdin=%s\\n' "$stdin_data"
fi
if [ "${NODE_CHECK_FD3:-}" = 1 ]; then
  if ( : <&3 ) 2>/dev/null; then
    printf 'fd3=open\\n'
  else
    printf 'fd3=closed\\n'
  fi
fi
printf 'bundle:%s|reason=%s|cli=%s|pid_match=%s|dir=%s|tag=%s|native=%s|engine=%s|home=%s\\n' \
  "$*" "${_AO_NODE_REASON:-}" "${AO_PYTHON_CLI:-}" "$pid_match" "${AO_ENGINE_DIR:-}" "${NODE_TAG:-path}" "${AO_NATIVE-unset}" "${AO_ENGINE-unset}" "${HOME:+set}"
[ -z "${NODE_STDERR:-}" ] || printf '%s\\n' "$NODE_STDERR" >&2
exit "${NODE_EXIT:-0}"
"""


class NodeBundleRoute(unittest.TestCase):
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

    def setUp(self):
        miss.MissPath.setUp(self)
        self.no_python = f"{self.bin}:{self.host_without('python3', 'node')}"
        self.with_python = f"{self.bin}:{self.host_without('node')}"
        self.env["PATH"] = self.no_python
        self.node_shim = self.bin / "node"
        self.node_shim.write_text(FAKE_NODE)
        self.node_shim.chmod(0o755)
        self.bundle = self.scripts / "engine.mjs"
        self.bundle.write_text(FAKE_BUNDLE)
        self.assets = self.root / ".config/agent-orchestration/assets.yaml"
        self.assets.parent.mkdir(parents=True)

    def reset_cache(self):
        self.settle()
        shutil.rmtree(self.cache, ignore_errors=True)
        self.mirror.requests = 0
        for name in ("bg.start", "bg.end", "node.log"):
            (self.root / name).unlink(missing_ok=True)

    def expected_bundle(self, args="x", reason="absent", tag="path", native="unset", engine="ts", home="set"):
        return f"bundle:{args}|reason={reason}|cli={self.scripts}/orch.py|pid_match=1|dir=|tag={tag}|native={native}|engine={engine}|home={home}\n".encode()

    def test_no_binary_no_python_node26_runs_bundle_and_starts_background_install(self):
        self.mirror.mode = "hold"
        started = time.monotonic()
        stdout, stderr, code = self.call(
            "a b", "c", NODE_EXIT="7", NODE_STDERR="bundle err", NODE_CHECK_FD3="1",
            NODE_READ_STDIN="1", stdin=subprocess.DEVNULL,
        )
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 5)
        self.assertEqual(code, 7)
        self.assertEqual(stderr, b"bundle err\n")
        self.assertIn(b"fd3=closed\n", stdout)
        self.assertIn(self.expected_bundle("a b c", reason="absent"), stdout)
        self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
        self.assertEqual((self.mirror.requests, self.marker.exists()), (1, False))
        results = self.calls(8, "p")
        self.assertEqual(results, [(self.expected_bundle("p", reason="absent"), b"", 0)] * 8)
        self.assertEqual(self.mirror.requests, 1)
        self.mirror.release.set()
        self.settle(self.marker.exists)
        self.assertEqual(self.mirror.requests, 1)
        self.assertEqual(self.call("x"), self.hit())

    def test_stdin_passthrough_to_node_bundle(self):
        self.node_shim.write_text(
            FAKE_NODE.replace('if [ "${1:-}" = --version ]; then\n', 'if [ "${1:-}" = --version ]; then\n  cat >/dev/null\n')
        )
        self.node_shim.chmod(0o755)
        read_fd, write_fd = os.pipe()
        os.write(write_fd, b"hello-from-stdin")
        os.close(write_fd)
        try:
            stdout, stderr, code = self.call("x", AO_OFFLINE="1", NODE_READ_STDIN="1", stdin=read_fd)
        finally:
            os.close(read_fd)
        self.assertEqual((code, stderr), (0, b""))
        self.assertIn(b"stdin=hello-from-stdin\n", stdout)
        self.assertIn(self.expected_bundle("x", reason="offline"), stdout)

    def test_ao_native_zero_with_ao_engine_ts_runs_node_even_with_python_and_binary(self):
        stdout, stderr, code = self.call("x", AO_OFFLINE="1", AO_ENGINE="ts", AO_NATIVE="1")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="offline", native="1"), b"", 0))
        self.assertEqual(self.call("install")[2], 0)
        stdout, stderr, code = self.call("x", PATH=self.with_python, AO_ENGINE="ts", AO_NATIVE="0")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="disabled"), b"", 0))
        (self.scripts / "orch.py").write_text('import os, sys\nprint("fallback", os.environ.get("AO_NATIVE", "unset"), *sys.argv[1:])\n')
        stdout, stderr, code = self.call("x", PATH=self.with_python, AO_ENGINE="ts", AO_NATIVE="0", FAKE_NODE_VERSION="v25.0.0")
        self.assertEqual((stdout, stderr, code), (b"fallback 0 x\n", b"", 0))
        for engine in ("", "python", "hybrid"):
            with self.subTest(AO_ENGINE=engine):
                stdout, stderr, code = self.call("--help", PATH=self.with_python, AO_ENGINE=engine, AO_NATIVE="0")
                self.assertEqual((stdout, stderr, code), (b"fallback 0 --help\n", b"", 0))
        self.assertEqual(self.call("x", PATH=self.with_python, AO_ENGINE="ts"), self.hit())
        uname = self.bin / "uname"
        uname.write_text("#!/bin/sh\necho Darwin x86_64\n")
        uname.chmod(0o755)
        stdout, stderr, code = self.call("x", PATH=self.with_python, AO_ENGINE="ts", AO_NATIVE="0")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="disabled"), b"", 0))

    def test_node25_and_garbage_version_fall_through_and_name_required_version(self):
        node_log = self.root / "node.log"
        cases = (
            ("node 25", {"FAKE_NODE_VERSION": "v25.9.0"}, b"v25.9.0"),
            ("node 24", {"FAKE_NODE_VERSION": "v24.17.0"}, b"v24.17.0"),
            ("node 9", {"FAKE_NODE_VERSION": "v9.0.0"}, b"v9.0.0"),
            ("garbage", {"FAKE_NODE_VERSION": "not-a-version"}, b"not-a-version"),
            ("missing minor", {"FAKE_NODE_VERSION": "v26"}, b"v26"),
            ("leading zero", {"FAKE_NODE_VERSION": "v026.0.0"}, b"v026.0.0"),
            ("trailing junk", {"FAKE_NODE_VERSION": "v26.0.0garbage"}, b"v26.0.0garbage"),
            ("multiline", {"FAKE_NODE_VER_RAW": "v26.0.0\nextra\n"}, b"invalid"),
            ("empty output", {"FAKE_NODE_VER_RAW": ""}, b"unknown"),
            ("nonzero exit", {"FAKE_NODE_VERSION": "v26.0.0", "FAKE_NODE_VER_RC": "1"}, b"unknown"),
        )
        for label, extra, found in cases:
            with self.subTest(label):
                node_log.unlink(missing_ok=True)
                stdout, stderr, code = self.call("x", AO_OFFLINE="1", NODE_LOG=str(node_log), **extra)
                self.assertFalse(node_log.exists(), f"{label} should never execute engine.mjs")
                self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
                self.assertIn(b"Node 26+", stderr)
                self.assertIn(found, stderr)
                self.assertIn(b"references/no-python.md", stderr)
        self.mirror.mode = "hold"
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(self.call, "x", FAKE_NODE_VERSION="v25.9.0", NODE_LOG=str(node_log), timeout=PROCESS_HANG_TIMEOUT)
            self.assertTrue(self.mirror.started.wait(PROCESS_HANG_TIMEOUT))
            time.sleep(0.15)
            self.assertFalse(future.done())
            self.mirror.release.set()
            outcome = future.result(timeout=PROCESS_HANG_TIMEOUT)
        self.settle(self.marker.exists)
        self.assertEqual(outcome, self.hit())
        self.assertFalse(node_log.exists())

    def test_ao_node_valid_absolute_used_and_invalid_ignored(self):
        alt = self.root / "alt-node"
        alt.write_text(FAKE_NODE.replace("exec /bin/sh", 'NODE_TAG=alt exec /bin/sh'))
        alt.chmod(0o755)
        stdout, stderr, code = self.call("x", AO_OFFLINE="1", FAKE_NODE_VERSION="v26.0.0", AO_NODE=str(alt))
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="offline", tag="alt"), b"", 0))
        old_alt = self.root / "old-node"
        old_alt.write_text("#!/bin/sh\necho v25.0.0\n")
        old_alt.chmod(0o755)
        stdout, stderr, code = self.call("x", AO_OFFLINE="1", AO_NODE=str(old_alt))
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertIn(b"Node 26+", stderr)
        non_exec = self.root / "noexec-node"
        non_exec.write_text("#!/bin/sh\necho bad\n")
        non_exec.chmod(0o644)
        rel_dir = self.root / "relbin"
        rel_dir.mkdir()
        rel_node = rel_dir / "node"
        rel_node.write_text("#!/bin/sh\necho BAD_REL_NODE\nexit 99\n")
        rel_node.chmod(0o755)
        for bad in ("relbin/node", "./relbin/node", str(non_exec), str(self.root / "missing-node"), str(rel_dir)):
            with self.subTest(AO_NODE=bad):
                stdout, stderr, code = self.call("x", AO_OFFLINE="1", AO_NODE=bad)
                self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="offline", tag="path"), b"", 0))

    def test_require_native_and_ao_bin_path_and_verified_binary_win_over_bundle(self):
        stdout, stderr, code = self.call("x", AO_NATIVE="require")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertNotIn(b"Node 26+", stderr)
        custom = self.root / "custom-bin"
        custom.write_text('#!/bin/sh\necho "custom|$*"\n')
        custom.chmod(0o755)
        stdout, stderr, code = self.call("x", AO_BIN_PATH=str(custom))
        self.assertEqual((stdout, stderr, code), (b"custom|x\n", b"", 0))
        self.assertEqual(self.call("install")[2], 0)
        self.assertEqual(self.call("x"), self.hit())

    def test_python_pin_never_gets_node_except_in_explicit_test_mode(self):
        self.assets.write_text(RUNTIME + "    engine: python\n", encoding="utf-8")
        for extra in ({}, {"AO_OFFLINE": "1"}, {"AO_ENGINE_INSTALL": "off"}):
            with self.subTest(extra=extra):
                stdout, stderr, code = self.call("x", **extra)
                self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
                self.assertNotIn(b"bundle:", stdout)
                self.assertNotIn(b"Node 26+", stderr)
        self.assets.write_text(RUNTIME + '    engine: "python"\n', encoding="utf-8")
        stdout, stderr, code = self.call("x", AO_OFFLINE="1")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertNotIn(b"bundle:", stdout)
        bad_before_pin = (
            ("quoted engine_install before pin", RUNTIME + '    engine_install: "auto"\n    engine: python\n'),
            ("repeated engine_install before pin", RUNTIME + "    engine_install: auto\n    engine_install: auto\n    engine: python\n"),
            ("quoted value with engine comment before pin", RUNTIME + '    foo: "x" # engine\n    engine: python\n'),
            ("binary assets file", RUNTIME + "    engine_install: auto  # \0\n    engine: python\n"),
            ("line over 512 bytes", RUNTIME + "    engine_install: auto  # " + "x" * 500 + "\n"),
            ("non-ASCII line", RUNTIME + "    engine_install: auto\r\n"),
        )
        for label, text in bad_before_pin:
            with self.subTest(label):
                self.assets.write_text(text, encoding="utf-8", newline="")
                stdout, stderr, code = self.call("x", AO_OFFLINE="1")
                self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
                self.assertNotIn(b"bundle:", stdout)
                self.assertNotIn(b"Node 26+", stderr)
        with self.subTest("non-regular assets path"):
            self.assets.unlink()
            self.assets.mkdir()
            try:
                stdout, stderr, code = self.call("x", AO_OFFLINE="1")
                self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
                self.assertNotIn(b"bundle:", stdout)
                self.assertNotIn(b"Node 26+", stderr)
            finally:
                self.assets.rmdir()
        self.assets.write_text(RUNTIME + "    engine: python\n", encoding="utf-8")
        self.assets.chmod(0)
        self.addCleanup(self.assets.chmod, 0o600)
        if not os.access(self.assets, os.R_OK):
            stdout, stderr, code = self.call("x", AO_OFFLINE="1")
            self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
            self.assertNotIn(b"bundle:", stdout)
            self.assertNotIn(b"Node 26+", stderr)
        self.assets.chmod(0o600)
        self.assets.write_text(RUNTIME + "    engine: python\n", encoding="utf-8")
        stdout, stderr, code = self.call("x", AO_ENGINE="ts", AO_NATIVE="0")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="disabled"), b"", 0))

    def test_reason_mapping_across_offline_sandbox_blocked_and_unsupported(self):
        stdout, stderr, code = self.call("x", AO_OFFLINE="1")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="offline"), b"", 0))
        no_fetch = f"{self.bin}:{self.host_without('python3', 'node', 'curl', 'wget')}"
        stdout, stderr, code = self.call("x", PATH=no_fetch)
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="offline"), b"", 0))
        ro = self.root / "ro-cache"
        ro.mkdir(mode=0o500)
        self.addCleanup(ro.chmod, 0o700)
        stdout, stderr, code = self.call("x", AO_BIN_CACHE_DIR=str(ro))
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="sandbox"), b"", 0))
        stdout, stderr, code = self.call("x", AO_BIN_CACHE_DIR="relcache/bin")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="sandbox"), b"", 0))
        self.assets.write_text(RUNTIME + "    engine_install: off\n", encoding="utf-8")
        stdout, stderr, code = self.call("x")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="blocked"), b"", 0))
        self.assets.unlink()
        stdout, stderr, code = self.call("x", AO_ENGINE_INSTALL="off")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="blocked"), b"", 0))
        self.assets.write_text(RUNTIME + '    engine_install: "auto"\n', encoding="utf-8")
        stdout, stderr, code = self.call("x")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="blocked"), b"", 0))
        self.assets.unlink()
        self.lock_dir()
        self.final.write_text("bad\n")
        stdout, stderr, code = self.call("x")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="blocked"), b"", 0))
        self.reset_cache()
        uname = self.bin / "uname"
        uname.write_text("#!/bin/sh\necho Darwin x86_64\n")
        uname.chmod(0o755)
        stdout, stderr, code = self.call("x")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="unsupported"), b"", 0))
        stdout, stderr, code = self.call("--help", PATH=self.with_python)
        self.assertEqual((stdout, code), (self.expected[0], 0))
        self.assertIn(b"no engine build", stderr)
        self.assertEqual(self.mirror.requests, 0)

    def test_bundle_absent_empty_or_unreadable_is_inert(self):
        self.bundle.unlink()
        stdout, stderr, code = self.call("x", AO_OFFLINE="1")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertNotIn(b"Node 26+", stderr)
        self.bundle.write_text("")
        stdout, stderr, code = self.call("x", AO_OFFLINE="1")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
        self.assertNotIn(b"Node 26+", stderr)
        self.bundle.write_text(FAKE_BUNDLE)
        self.bundle.chmod(0)
        self.addCleanup(self.bundle.chmod, 0o600)
        if not os.access(self.bundle, os.R_OK):
            stdout, stderr, code = self.call("x", AO_OFFLINE="1")
            self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
            self.assertNotIn(b"Node 26+", stderr)

    def test_python_wins_over_bundle_when_pin_missing_or_marker_invalid(self):
        self.lock_dir()
        self.final.write_text("bad\n")
        stdout, stderr, code = self.call("--help", PATH=self.with_python, AO_ENGINE="ts")
        self.assertEqual((stdout, code), (self.expected[0], 0))
        self.assertIn(b"repair the engine cache", stderr)
        self.assertNotIn(b"bundle:", stdout)
        self.reset_cache()
        (self.scripts / "engine.txt").unlink()
        stdout, stderr, code = self.call("--help", PATH=self.with_python, AO_ENGINE="ts")
        self.assertEqual((stdout, stderr, code), self.expected)

    def test_inherited_node_reason_cleared_on_python_and_native_routes(self):
        cli = self.scripts / "orch.py"
        cli.write_text('import os\nprint("py-reason=" + os.environ.get("_AO_NODE_REASON", ""))\n')
        stdout, stderr, code = self.call(
            "x", PATH=self.with_python, AO_ENGINE="python", _AO_NODE_REASON="forged",
        )
        self.assertEqual((stdout, stderr, code), (b"py-reason=\n", b"", 0))
        custom = self.root / "env-bin"
        custom.write_text('#!/bin/sh\necho "native-reason=${_AO_NODE_REASON:-}"\n')
        custom.chmod(0o755)
        stdout, stderr, code = self.call(
            "x", AO_BIN_PATH=str(custom), _AO_NODE_REASON="forged",
        )
        self.assertEqual((stdout, stderr, code), (b"native-reason=\n", b"", 0))

    def test_retry_backoff_missing_pin_and_prerelease_version(self):
        self.lock_dir()
        future = int(time.time()) + 600
        for stored, mapped in (("offline", "offline"), ("sandbox", "sandbox"), ("sha_mismatch", "blocked")):
            with self.subTest(stored=stored):
                (self.entry / ".retry").write_text(f"{future} 1 {stored}\n")
                (self.entry / ".told").touch()
                stdout, stderr, code = self.call("x")
                self.assertEqual((stdout, code), (self.expected_bundle("x", reason=mapped), 0))
                self.assertEqual(stderr.count(b"action:"), 1, stderr)
                self.assertFalse((self.entry / ".told").exists())
                self.assertEqual(self.call("x"), (self.expected_bundle("x", reason=mapped), b"", 0))
        self.assertEqual(self.mirror.requests, 0)
        self.reset_cache()
        self.assets.write_text(RUNTIME + "    engine_install: ask\n", encoding="utf-8")
        stdout, stderr, code = self.call("x")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (self.expected_bundle("x", reason="blocked"), 0, 1))
        self.assertTrue((self.entry / ".asked").exists())
        self.assertEqual(self.call("x"), (self.expected_bundle("x", reason="blocked"), b"", 0))
        self.assets.unlink()
        (self.scripts / "engine.txt").unlink()
        for ver in ("v26.0.0-rc.1", "v27.0.0", "v100.0.0"):
            with self.subTest(version=ver):
                self.assertEqual(
                    self.call("x", FAKE_NODE_VERSION=ver),
                    (self.expected_bundle("x", reason="absent"), b"", 0),
                )

    def test_released_check_without_ao_engine_suppresses_ask_and_cannot_read_notices(self):
        self.assets.write_text(RUNTIME + "    engine_install: ask\n", encoding="utf-8")
        stdout, stderr, code = self.call("check", AO_ENGINE="")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("check", reason="blocked", engine=""), b"", 0))
        self.assertFalse((self.entry / ".asked").exists())
        stdout, stderr, code = self.call("check", AO_ENGINE="ts")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (self.expected_bundle("check", reason="blocked"), 0, 1))
        self.assertIn(b"is ask", stderr)
        self.reset_cache()
        self.assets.write_text(RUNTIME + '    engine_install: "auto"\n', encoding="utf-8")
        stdout, stderr, code = self.call("check", AO_ENGINE="")
        self.assertEqual((stdout, stderr, code), (self.expected_bundle("check", reason="blocked", engine=""), b"", 0))
        stdout, stderr, code = self.call("check", AO_ENGINE="ts")
        self.assertEqual((stdout, code, stderr.count(b"action:")), (self.expected_bundle("check", reason="blocked"), 0, 1))
        self.assertIn(b"cannot read", stderr)

    def test_each_posix_shell_runs_node_route(self):
        for name, shell in base.SHELLS.items():
            with self.subTest(shell=name):
                self.shell = [*shell, "-e"]
                stdout, stderr, code = self.call("x", AO_OFFLINE="1")
                self.assertEqual((stdout, stderr, code), (self.expected_bundle("x", reason="offline"), b"", 0))
                stdout, stderr, code = self.call("x", AO_OFFLINE="1", FAKE_NODE_VERSION="v25.0.0")
                self.assertEqual((stdout, code, stderr.count(b"action:")), (b"", 1, 1), stderr)
                self.assertIn(b"Node 26+", stderr)
