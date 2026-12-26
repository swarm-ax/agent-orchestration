"""A direct orch.py call goes through the sibling launcher when the launcher would not pick Python (#1879)."""

import os
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "skills/agent-orchestration/scripts"
MARKERS = ("_AO_LAUNCHER_PID", "_AO_HANDED_OFF")
ECHO = "printf '[%s]' \"$_AO_HANDED_OFF\" \"$@\"; echo\n"
# A launcher that answers through Python as orch-launcher.sh does: by exec, as the engine's child, or
# with a python3 that forks (a wrapper without exec) in between.
THROUGH_PYTHON = {
    "exec": 'export _AO_LAUNCHER_PID=$$\nexec python3 "${0%/*}/orch.py" "$@"\n',
    "child": 'export _AO_LAUNCHER_PID=$$\npython3 "${0%/*}/orch.py" "$@"\nexit $?\n',
    "forking wrapper": "export _AO_LAUNCHER_PID=$$\nsh -c 'python3 \"$0\" \"$@\"; exit $?' \"${0%/*}/orch.py\" \"$@\"\n"
                       "exit $?\n",
}
# Execs argv with the caller's environment plus an entry of empty name, which os.environ keeps and os.execve refuses.
RAW_EXECVE = ("import ctypes, os, sys\n"
              "args = [os.fsencode(a) for a in sys.argv[1:]]\n"
              "env = [b'=odd', *(k + b'=' + v for k, v in os.environb.items())]\n"
              "argv = (ctypes.c_char_p * (len(args) + 1))(*args, None)\n"
              "envp = (ctypes.c_char_p * (len(env) + 1))(*env, None)\n"
              "ctypes.CDLL(None, use_errno=True).execve(args[0], argv, envp)\n"
              "sys.exit(f'execve: errno {ctypes.get_errno()}')\n")


class DirectCall(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ao-handoff-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.scripts = self.root / "scripts"
        shutil.copytree(SCRIPTS, self.scripts, ignore=shutil.ignore_patterns("__pycache__"))
        self.launcher = self.scripts / "orch"
        self.log = self.root / "launches"
        self.env = {"HOME": str(self.root), "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LOG": str(self.log)}
        self.help = self.orch("--help", AO_ENGINE="python")
        self.assertEqual((self.help.returncode, self.help.stderr), (0, b""))
        self.assertIn(b"usage:", self.help.stdout)

    def fake(self, body):
        # Each launch is logged; the sixth exits 99, so a loop fails the test instead of the host.
        self.log.unlink(missing_ok=True)
        self.launcher.write_text(f'#!/bin/sh\necho "$*" >> "$LOG"\n[ "$(wc -l < "$LOG")" -le 5 ] || exit 99\n{body}')
        self.launcher.chmod(0o755)

    def orch(self, *args, python=(sys.executable,), stdin=subprocess.DEVNULL, **env):
        return subprocess.run([*python, self.scripts / "orch.py", *args], env=self.env | env, stdin=stdin,
                              capture_output=True, timeout=60)

    def launches(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def assert_python(self, result, launches=()):
        self.assertEqual((result.stdout, result.stderr, result.returncode), (self.help.stdout, b"", 0))
        self.assertEqual(self.launches(), list(launches))

    def test_an_engine_choice_hands_the_same_arguments_to_the_launcher(self):
        self.fake(ECHO + "exit 7\n")
        for engine, native in (("hybrid", None), ("ts", None), ("ts", "1"), ("hybrid", "require"), ("node", None),
                               ("typo", None)):
            for python in ((sys.executable,), (sys.executable, "-I")):
                with self.subTest(engine=engine, native=native, python=python):
                    self.log.unlink(missing_ok=True)
                    env = {"AO_ENGINE": engine} | ({"AO_NATIVE": native} if native else {})
                    result = self.orch("check", "a b", "--x=1", "", python=python, **env)
                    self.assertEqual((result.stdout, result.stderr, result.returncode),
                                     (b"[1][check][a b][--x=1][]\n", b"", 7))

    def test_a_python_choice_or_hook_never_runs_the_launcher(self):
        self.fake(ECHO)
        for env in ({}, {"AO_ENGINE": ""}, {"AO_ENGINE": "python"}, {"AO_ENGINE": "python", "AO_NATIVE": "1"},
                    {"AO_ENGINE": "hybrid", "AO_NATIVE": "0"}, {"AO_ENGINE": "ts", "AO_NATIVE": "0"}):
            with self.subTest(env=env):
                self.assert_python(self.orch("--help", **env))
        # The installed hook command names its own route; the hot path stays as it is.
        hook = subprocess.run([sys.executable, "-S", self.scripts / "orch.py", "hook", "probe"], input=b"{}",
                              env=self.env | {"AO_ENGINE": "hybrid"}, capture_output=True, timeout=60)
        self.assertEqual(hook.returncode, 0, hook.stderr)
        self.assertEqual(self.launches(), [])

    def test_capture_hands_off_only_what_it_records(self):
        self.fake(ECHO)
        capture = {"AO_CAPTURE_CALLS": "1"}
        self.assertEqual(self.orch("dispatch-check", **capture).stdout, b"[1][dispatch-check]\n")
        self.assertEqual(self.launches(), ["dispatch-check"])
        for args in ((), ("install",), ("discover",), ("operator-turn",)):
            with self.subTest(args=args):
                self.log.unlink(missing_ok=True)
                python, captured = (self.orch(*args, **env) for env in ({"AO_ENGINE": "python"}, capture))
                self.assertEqual((captured.stdout, captured.stderr, captured.returncode),
                                 (python.stdout, python.stderr, python.returncode))
                self.assertEqual(self.launches(), [])

    def test_the_capture_marker_is_read_only_below_an_absolute_folder(self):
        self.fake(ECHO)
        marker = self.root / ".local/state/agent-orchestration/capture-calls.enabled"
        marker.parent.mkdir(parents=True)
        marker.touch(0o600)
        self.assertEqual(self.orch("--help").stdout, b"[1][--help]\n")
        self.log.unlink()
        old = os.getcwd()
        self.addCleanup(os.chdir, old)
        os.chdir(self.root)
        for home in (".", ""):
            with self.subTest(home=home):
                self.assert_python(self.orch("--help", HOME=home))

    def test_a_missing_or_unusable_launcher_keeps_python_without_an_error(self):
        empty = self.root / "empty"
        empty.mkdir()
        for case in ("missing", "not executable", "a directory", "no interpreter", "no python3 on PATH"):
            with self.subTest(case):
                if self.launcher.is_dir():
                    self.launcher.rmdir()
                self.launcher.unlink(missing_ok=True)
                if case == "a directory":
                    self.launcher.mkdir()
                elif case != "missing":
                    self.fake(ECHO)
                if case == "not executable":
                    self.launcher.chmod(0o644)
                if case == "no interpreter":
                    self.launcher.write_text("#!/nonexistent/sh\n" + ECHO)
                # The launcher answers through python3 on PATH, so without one the direct call keeps its own.
                env = {"PATH": str(empty)} if case == "no python3 on PATH" else {}
                self.assert_python(self.orch("--help", AO_ENGINE="hybrid", **env))

    def test_what_the_engine_would_refuse_stays_in_python(self):
        # The engine refuses arguments and variables it cannot carry losslessly (lossy in engine/src/dispatcher.ts).
        self.fake(ECHO)
        for case, args, extra in (("non-UTF-8 argument", [b"x\xff"], {}), ("U+FFFD argument", ["x\ufffdy"], {}),
                                  ("U+FFFD variable", [], {"NOTE": "x\ufffdy"}),
                                  ("non-UTF-8 variable", [], {b"NOTE": b"x\xff"}), ("non-UTF-8 name", [], {b"N\xff": b"1"})):
            with self.subTest(case):
                run = [sys.executable, self.scripts / "orch.py", "--help", *args]
                python, hybrid = (subprocess.run(run, env=self.env | extra | {"AO_ENGINE": engine}, capture_output=True,
                                                 stdin=subprocess.DEVNULL, timeout=60) for engine in ("python", "hybrid"))
                self.assertEqual((hybrid.stdout, hybrid.stderr, hybrid.returncode),
                                 (python.stdout, python.stderr, python.returncode))
                self.assertEqual(self.launches(), [])

    def test_an_environment_that_execve_refuses_keeps_python(self):
        self.fake(ECHO)
        done = subprocess.run([sys.executable, "-c", RAW_EXECVE, sys.executable, self.scripts / "orch.py", "--help"],
                              env=self.env | {"AO_ENGINE": "hybrid"}, stdin=subprocess.DEVNULL, capture_output=True,
                              timeout=60)
        self.assert_python(done)

    def test_a_python_child_that_lost_the_markers_ends_in_one_pass(self):
        # The real launcher's engine forwards only AO_* variables: AO_PYTHON_CLI, set by the launcher, still stops it.
        engine = self.root / "engine"
        engine.write_text(f'#!/bin/sh\necho "$*" >> "{self.log}"\n[ "$(wc -l < "{self.log}")" -le 5 ] || exit 99\n'
                          'exec env -i AO_ENGINE="$AO_ENGINE" AO_BIN_PATH="$AO_BIN_PATH" AO_PYTHON_CLI="$AO_PYTHON_CLI" '
                          f'"{sys.executable}" "$AO_PYTHON_CLI" "$@"\n')
        engine.chmod(0o755)
        self.assert_python(self.orch("--help", AO_ENGINE="hybrid", AO_BIN_PATH=str(engine)), ["--help"])
        self.fake(ECHO)
        (self.root / "link").symlink_to(self.scripts)
        self.assert_python(self.orch("--help", AO_ENGINE="hybrid", AO_PYTHON_CLI=str(self.root / "link/orch.py")))
        # A variable that names another orch.py does not stop the hand-off.
        other = self.orch("--help", AO_ENGINE="hybrid", AO_PYTHON_CLI=str(self.root / "orch.py"))
        self.assertEqual(other.stdout, b"[1][--help]\n")

    def test_exec_keeps_the_process_so_exit_codes_and_signals_pass_through(self):
        self.fake("echo $$\nexit 3\n")
        child = subprocess.Popen([sys.executable, self.scripts / "orch.py", "check"], env=self.env | {"AO_ENGINE": "ts"},
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
        out, _ = child.communicate(timeout=60)
        self.assertEqual((out, child.returncode), (f"{child.pid}\n".encode(), 3))
        self.fake("kill -TERM $$\n")
        self.assertEqual(self.orch("check", AO_ENGINE="ts").returncode, -signal.SIGTERM)

    def test_stdin_reaches_the_launcher_unread_and_a_closed_one_stays_closed(self):
        self.fake('IFS= read -r line && echo "read:$line" || echo "nothing to read"\n')
        piped = subprocess.run([sys.executable, self.scripts / "orch.py", "check"], input=b"payload\n",
                               env=self.env | {"AO_ENGINE": "hybrid"}, capture_output=True, timeout=60)
        self.assertEqual(piped.stdout, b"read:payload\n")
        closed = subprocess.run(["/bin/sh", "-c", 'exec "$0" "$1" check <&-', sys.executable, self.scripts / "orch.py"],
                                env=self.env | {"AO_ENGINE": "hybrid"}, capture_output=True, timeout=60)
        self.assertEqual((closed.stdout, closed.returncode), (b"nothing to read\n", 0), closed.stderr)
        self.assertEqual(len(self.launches()), 2)

    def test_no_loop_when_the_launcher_answers_through_python(self):
        for shape, body in THROUGH_PYTHON.items():
            with self.subTest(shape):
                self.fake(body)
                self.assert_python(self.orch("--help", AO_ENGINE="hybrid"), ["--help"])
        with self.subTest("an engine started without the launcher's marker gets one hand-off, not a loop"):
            self.fake('python3 "${0%/*}/orch.py" "$@"\nexit $?\n')
            self.assert_python(self.orch("--help", AO_ENGINE="hybrid"), ["--help"])
            self.log.unlink()
            started = subprocess.run([self.launcher, "--help"], env=self.env | {"AO_ENGINE": "hybrid"},
                                     stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
            self.assert_python(started, ["--help"] * 2)

    def test_the_markers_do_not_reach_the_commands_python_runs(self):
        probe = ("import os, runpy, sys\n"
                 "os.environ.update(_AO_LAUNCHER_PID=str(os.getpid()), _AO_HANDED_OFF='1')\n"
                 "sys.argv = [sys.argv[1], '--help']\n"
                 "try:\n    runpy.run_path(sys.argv[0], run_name='__main__')\nexcept SystemExit:\n    pass\n"
                 f"print('left:', [name for name in {MARKERS!r} if name in os.environ], file=sys.stderr)\n")
        self.fake(ECHO)
        for engine in ("", "hybrid"):
            with self.subTest(engine=engine):
                done = subprocess.run([sys.executable, "-c", probe, self.scripts / "orch.py"],
                                      env=self.env | {"AO_ENGINE": engine}, capture_output=True, timeout=60)
                self.assertEqual((done.stdout, done.stderr), (self.help.stdout, b"left: []\n"))
        self.assertEqual(self.launches(), [])
        # A nested call inherits only a stale launcher marker, from an engine child that is not Python.
        nested = self.orch("--help", AO_ENGINE="hybrid", _AO_LAUNCHER_PID="stale")
        self.assertEqual(nested.stdout, b"[1][--help]\n")

    def test_empty_engine_hands_off_only_released_commands_and_fails_open(self):
        self.fake(ECHO + "exit 7\n")
        (self.scripts / "orch_core.py").write_text("import sys\ndef main():\n    print('py', *sys.argv[1:])\n    return 0\n")
        for command in ("check", "item", "log"):
            for env in ({}, {"AO_ENGINE": ""}):
                with self.subTest("released command hands off", command=command, env=env):
                    self.log.unlink(missing_ok=True)
                    result = self.orch(command, "--full", **env)
                    self.assertEqual(
                        (result.stdout, result.stderr, result.returncode),
                        (f"[1][{command}][--full]\n".encode(), b"", 7),
                    )
        for command, env in (("select", {}), ("history", {}), ("board", {}), ("dispatch-check", {}), ("select", {"AO_ENGINE": ""})):
            with self.subTest("unreleased command stays in Python", command=command, env=env):
                self.log.unlink(missing_ok=True)
                result = self.orch(command, "--help", **env)
                self.assertEqual((result.returncode, result.stdout), (0, f"py {command} --help\n".encode()), result.stderr)
                self.assertEqual(self.launches(), [])
        for env in ({}, {"AO_ENGINE": ""}):
            with self.subTest("empty argv stays in Python", env=env):
                self.log.unlink(missing_ok=True)
                result = self.orch(**env)
                self.assertEqual((result.returncode, result.stdout), (0, b"py\n"))
                self.assertEqual(self.launches(), [])
        with self.subTest("inherited _AO_RELEASED cannot hand off an unreleased command"):
            self.assert_python(self.orch("--help", _AO_RELEASED="1"))
        with self.subTest("AO_ENGINE=python and AO_NATIVE=0 keep released check in Python"):
            for env in ({"AO_ENGINE": "python"}, {"AO_NATIVE": "0"}):
                self.log.unlink(missing_ok=True)
                result = self.orch("check", "--help", **env)
                self.assertEqual((result.returncode, result.stdout), (0, b"py check --help\n"), result.stderr)
                self.assertEqual(self.launches(), [])
        launcher_sh = self.scripts / "orch-launcher.sh"
        original = launcher_sh.read_text(encoding="utf-8")
        with self.subTest("deleting words from RELEASED stops hand-off for removed commands and empty argv"):
            launcher_sh.write_text(original.replace("RELEASED='check item log'", "RELEASED=''"), encoding="utf-8")
            self.log.unlink(missing_ok=True)
            for command in ("check", "item", "log", "dispatch-check"):
                self.assertEqual(self.orch(command, "--help").stdout, f"py {command} --help\n".encode())
            self.assertEqual(self.orch().stdout, b"py\n")
            self.assertEqual(self.launches(), [])
        for case in ("non-UTF-8", "unreadable", "missing"):
            with self.subTest("unusable orch-launcher.sh stays in Python", case=case):
                self.log.unlink(missing_ok=True)
                if case == "non-UTF-8":
                    launcher_sh.write_bytes(b"\xff\xfeRELEASED='check'\n")
                elif case == "unreadable":
                    launcher_sh.write_text(original, encoding="utf-8")
                    launcher_sh.chmod(0)
                else:
                    launcher_sh.unlink(missing_ok=True)
                try:
                    self.assertEqual(self.orch("check", "--help").stdout, b"py check --help\n")
                    self.assertEqual(self.launches(), [])
                finally:
                    if launcher_sh.exists():
                        launcher_sh.chmod(0o644)

    def test_an_isolated_oracle_call_never_reaches_the_engine_binary(self):
        # A trap binary proves run_cli stays in Python even when AO_ENGINE is unset for a released command.
        trap = self.root / "trap-engine"
        trap.write_text("#!/bin/sh\nexit 97\n")
        trap.chmod(0o755)
        assets = self.root / "assets.yaml"
        assets.write_text("version: 1\n", encoding="utf-8")
        env = {"HOME": str(self.root), "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "AO_BIN_PATH": str(trap),
               "AO_OFFLINE": "1", "PYTHONPATH": str(ROOT)}
        # Without the oracle pin, a direct call to a released command reaches the trap binary (exit 97).
        direct = subprocess.run([sys.executable, SCRIPTS / "orch.py", "check", "--assets", assets],
                                env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
        self.assertEqual(direct.returncode, 97, direct.stderr)
        # Through tests._isolation.run_cli, the oracle pin keeps the call in Python.
        probe = (
            "from tests._isolation import isolate_module, run_cli\n"
            "import sys\n"
            "isolate_module()\n"
            "res = run_cli(sys.argv[1], 'check', '--assets', sys.argv[2], capture_output=True, text=True)\n"
            "sys.stdout.write(res.stdout); sys.stderr.write(res.stderr); sys.exit(res.returncode)\n"
        )
        oracle = subprocess.run([sys.executable, "-c", probe, str(SCRIPTS / "orch.py"), str(assets)],
                                env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
        self.assertEqual(oracle.returncode, 0, oracle.stdout + oracle.stderr)
        self.assertIn("ok: catalog and assets valid", oracle.stdout)


if __name__ == "__main__":
    unittest.main()
