"""Verify P6a slot, priority, and managed scratch wiring for repo.py and performance_workers.py."""

import ast
import contextlib
import io
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from tools import gate_diff, gate_fuzz, local_slot, performance_workers, repo, test_scratch, unit_shards

ROOT = Path(__file__).resolve().parents[1]


def _clean_env(slot_dir, scratch_dir):
    env = os.environ.copy()
    for name in ("CI", "AO_VERIFY_SLOT", "AO_VERIFY_SLOT_HELD", "AO_NATIVE_BUILD_SLOT_HELD",
                 "AO_REPLAY_SLOT_HELD", "AO_SCRATCH_MANAGED_DIR"):
        env.pop(name, None)
    env.update(
        AO_VERIFY_SLOT_DIR=str(slot_dir),
        AO_VERIFY_SLOTS="1",
        AO_TEST_TMPDIR=str(scratch_dir),
        TMPDIR=str(scratch_dir),
        PYTHONDONTWRITEBYTECODE="1",
    )
    return env


def _is_locked(slot_dir, name="slot-0"):
    db = test_scratch.try_lock(slot_dir / f"{name}.lock.sqlite")
    if db is None:
        return True
    db.close()
    return False


def _wait_gone(path, timeout=10.0):
    deadline = time.monotonic() + timeout
    while path.exists() and time.monotonic() < deadline:
        time.sleep(0.02)
    return not path.exists()


def _pid_alive(pid):
    try:
        reaped, _ = os.waitpid(pid, os.WNOHANG)
        if reaped == pid:
            return False
    except ChildProcessError:
        pass
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    if sys.platform == "linux":
        try:
            stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        except (FileNotFoundError, ProcessLookupError):
            return False
        except OSError:
            return True
        if stat.rsplit(")", 1)[-1].split()[0] in ("Z", "X"):
            return False
    return True


def _stop_pid(pid, timeout=5.0):
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        return True
    deadline = time.monotonic() + timeout
    while _pid_alive(pid) and time.monotonic() < deadline:
        time.sleep(0.02)
    return not _pid_alive(pid)


class RepoWiringTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.slot_dir = self.root / "slots"
        self.scratch_dir = self.root / "scratch"
        self.slot_dir.mkdir()
        self.scratch_dir.mkdir()
        self.user = f"ao-scratch-{os.getuid()}"
        self.enterContext(patch.dict(os.environ, _clean_env(self.slot_dir, self.scratch_dir), clear=True))
        self.enterContext(patch.object(test_scratch, "SHARED_ROOTS", ()))
        self.enterContext(patch.object(local_slot, "cgroup_memory", return_value=(0, 0)))

    def test_heavy_subcommands_require_slot_and_light_subcommands_do_not(self):
        parser = repo.build_parser()
        heavy = (
            "check", "check --base HEAD", "check --self-test", "behaviour", "gate-diff --base HEAD",
            "gate-fuzz --base HEAD", "perf --suite", "unit-shards --all --run", "conformance",
        )
        light = (
            "load", "golden-diff", "lint", "lint --base HEAD", "check-pr --body-file x",
            "perf", "perf --launcher", "unit-shards --all", "unit-shards --base HEAD", "release",
        )
        for cmd in heavy:
            with self.subTest(heavy=cmd):
                self.assertTrue(repo.needs_slot(parser.parse_args(cmd.split())))
        for cmd in light:
            with self.subTest(light=cmd):
                self.assertFalse(repo.needs_slot(parser.parse_args(cmd.split())))

    def test_repo_main_holds_slot_lowers_priority_and_respects_ci_and_opt_out(self):
        observed = []

        def fake_behaviour(*_args, **_kwargs):
            observed.append((os.environ.get("AO_VERIFY_SLOT_HELD"), _is_locked(self.slot_dir)))
            return 0

        with patch.object(repo, "cmd_behaviour", side_effect=fake_behaviour), \
                patch.object(repo, "lower_priority_locally") as lower:
            self.assertEqual(repo.main(["behaviour"]), 0)
        self.assertEqual(observed, [("1", True)])
        lower.assert_called_once_with()
        self.assertFalse(_is_locked(self.slot_dir))

        blocker = test_scratch.try_lock(self.slot_dir / "slot-0.lock.sqlite")
        self.assertIsNotNone(blocker)
        self.addCleanup(blocker.close)
        for flag, value in (("CI", "true"), ("AO_VERIFY_SLOT", "0"), ("AO_VERIFY_SLOT_HELD", "1")):
            observed.clear()
            with self.subTest(flag=flag, value=value), patch.dict(os.environ, {flag: value}), \
                    patch.object(repo, "cmd_behaviour", side_effect=fake_behaviour), \
                    patch.object(repo, "lower_priority_locally"):
                self.assertEqual(repo.main(["behaviour"]), 0)
            expected_held = "1" if flag == "AO_VERIFY_SLOT_HELD" else None
            self.assertEqual(observed, [(expected_held, True)])
        blocker.close()

    def test_heavy_and_light_commands_slot_and_scratch_interaction(self):
        events = []

        def record(name):
            def fn(*_args, **_kwargs):
                events.append((name, os.environ.get("AO_VERIFY_SLOT_HELD"),
                               os.environ.get("AO_SCRATCH_MANAGED_DIR")))
                return 0
            return fn

        with patch.object(repo, "cmd_check", side_effect=record("check")), \
                patch.object(repo, "cmd_lint", return_value=0), \
                patch.object(repo, "cmd_load", side_effect=record("load")), \
                patch.object(unit_shards, "run_selection", side_effect=record("unit-shards")), \
                patch.object(gate_diff, "run", side_effect=record("gate-diff")), \
                patch.object(gate_fuzz, "run", side_effect=record("gate-fuzz")), \
                patch.object(repo, "lower_priority_locally"), \
                contextlib.redirect_stdout(io.StringIO()):
            repo.main(["load"])
            repo.main(["check"])
            repo.main(["unit-shards", "--all"])
            repo.main(["unit-shards", "--all", "--run"])
            repo.main(["gate-diff", "--base", "HEAD"])
            repo.main(["gate-fuzz", "--base", "HEAD"])

        by_name = {item[0]: item[1:] for item in events}
        self.assertEqual(by_name["load"], (None, None))
        self.assertEqual(by_name["check"], ("1", None))
        self.assertEqual(events[2], ("unit-shards", None, None))
        self.assertEqual(events[3][1], "1")
        self.assertEqual(Path(events[3][2]).parent, self.scratch_dir / self.user)
        for name in ("gate-diff", "gate-fuzz"):
            self.assertEqual(by_name[name][0], "1")
            self.assertEqual(Path(by_name[name][1]).parent, self.scratch_dir / self.user)

    @unittest.skipUnless(os.name == "posix", "requires POSIX priority and signals")
    def test_repo_subprocess_nice_slot_and_sigkill_cleanup(self):
        driver = """
import os, sys, time
from unittest.mock import patch
from tools import local_slot, repo

def hold(_args, out=print):
    print(
        f"READY {os.nice(0)} {os.environ.get('AO_VERIFY_SLOT_HELD', '')} "
        f"{os.environ['TMPDIR']} {os.environ.get('TMP', '')} {os.environ.get('TEMP', '')} "
        f"{os.environ.get('AO_TEST_TMPDIR', '')} {os.environ.get('AO_SCRATCH_MANAGED_DIR', '')}",
        flush=True,
    )
    time.sleep(60)
    return 0

with patch.object(local_slot, "cgroup_memory", return_value=(0, 0)), \\
     patch.object(repo, "cmd_behaviour", side_effect=hold):
    sys.exit(repo.main(["behaviour"]))
"""
        env = _clean_env(self.slot_dir, self.scratch_dir)
        env.update(TMP=str(self.root / "ext-tmp"), TEMP=str(self.root / "ext-temp"))
        with subprocess.Popen([sys.executable, "-c", driver], cwd=ROOT, env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as child:
            try:
                ready, _, _ = select.select([child.stdout], [], [], 10)
                self.assertTrue(ready, "repo child never became ready")
                parts = child.stdout.readline().strip().split(" ")
                self.assertEqual(parts[0], "READY", parts)
                nice_val, held = int(parts[1]), parts[2]
                tmpdir, tmp, temp, ao_tmp, managed = map(Path, parts[3:8])
                self.assertGreaterEqual(nice_val, 10)
                self.assertEqual(held, "1")
                self.assertEqual((tmp, temp, ao_tmp, managed), (tmpdir, tmpdir, tmpdir, tmpdir))
                self.assertEqual(tmpdir.parent, self.scratch_dir / self.user)
                self.assertTrue((tmpdir / test_scratch.OWNER_LOCK).is_file())
                self.assertTrue(_is_locked(self.slot_dir))
                child.send_signal(signal.SIGKILL)
                child.wait(timeout=10)
                self.assertTrue(_wait_gone(tmpdir), f"{tmpdir} survived SIGKILL")
                self.assertFalse(_is_locked(self.slot_dir))
            finally:
                if child.poll() is None:
                    child.kill()

    @unittest.skipUnless(os.name == "posix", "requires POSIX priority")
    def test_repo_subprocess_ci_does_not_lower_priority_or_take_slot(self):
        driver = """
import os, sys
from unittest.mock import patch
from tools import repo
with patch.object(repo, "cmd_behaviour", side_effect=lambda *_a, **_k: print(os.nice(0), os.environ.get("AO_VERIFY_SLOT_HELD", "none")) or 0):
    sys.exit(repo.main(["behaviour"]))
"""
        blocker = test_scratch.try_lock(self.slot_dir / "slot-0.lock.sqlite")
        self.assertIsNotNone(blocker)
        self.addCleanup(blocker.close)
        env = _clean_env(self.slot_dir, self.scratch_dir)
        env["CI"] = "true"
        baseline = int(subprocess.check_output([sys.executable, "-c", "import os; print(os.nice(0))"],
                                               env=env, text=True).strip())
        out = subprocess.check_output([sys.executable, "-c", driver], cwd=ROOT, env=env, text=True).strip()
        self.assertEqual(out, f"{baseline} none")

    @unittest.skipUnless(os.name == "posix", "requires POSIX signals")
    def test_performance_workers_uses_managed_scratch_and_cleans_after_exit_and_sigkill(self):
        fake_entry = self.root / "fake_perf.py"
        fake_entry.write_text(
            "import json, os, sys, time\n"
            "if os.environ.get('HOLD_SUITE') == '1':\n"
            "    print(os.getpid(), os.environ['TMPDIR'], os.environ.get('AO_SCRATCH_MANAGED_DIR', ''), flush=True)\n"
            "    time.sleep(60)\n"
            "print(json.dumps({'tmpdir': os.environ['TMPDIR'], 'tmp': os.environ.get('TMP', ''), "
            "'temp': os.environ.get('TEMP', ''), 'ao_tmp': os.environ.get('AO_TEST_TMPDIR', ''), "
            "'managed': os.environ.get('AO_SCRATCH_MANAGED_DIR', ''), "
            "'worker_root': os.environ.get('AO_SUITE_WORKER_ROOT', '')}))\n",
            encoding="utf-8",
        )
        with patch.object(performance_workers, "ENTRY", fake_entry):
            result = performance_workers.run_suite(ROOT, 1, 1)
        tmpdir = Path(result["tmpdir"])
        managed = Path(result["managed"])
        self.assertEqual((result["tmp"], result["temp"], result["ao_tmp"]), (str(tmpdir), str(tmpdir), str(tmpdir)))
        self.assertEqual(managed.parent, self.scratch_dir / self.user)
        self.assertEqual(tmpdir.parent, managed)
        self.assertEqual(Path(result["worker_root"]), managed)
        self.assertFalse(managed.exists())

        driver = f"""
import os, sys
from pathlib import Path
from unittest.mock import patch
from tools import performance_workers, test_scratch

fake = Path({str(fake_entry)!r})
with patch.object(test_scratch, "SHARED_ROOTS", ()), \\
     patch.object(performance_workers, "ENTRY", fake):
    def streaming(argv, **kwargs):
        with performance_workers.subprocess.Popen(argv, cwd=kwargs['cwd'], env=kwargs['env'],
                                                  stdout=performance_workers.subprocess.PIPE, text=True) as p:
            print(p.stdout.readline().strip(), flush=True)
            p.wait()
    with patch.object(performance_workers.subprocess, "run", side_effect=streaming):
        performance_workers.run_suite(Path({str(ROOT)!r}), 1, 1)
"""
        env = _clean_env(self.slot_dir, self.scratch_dir)
        env["HOLD_SUITE"] = "1"
        with subprocess.Popen([sys.executable, "-c", driver], cwd=ROOT, env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as child:
            try:
                ready, _, _ = select.select([child.stdout], [], [], 10)
                self.assertTrue(ready, "suite worker never became ready")
                parts = child.stdout.readline().strip().split(" ")
                worker_pid, suite_tmp, suite_managed = int(parts[0]), Path(parts[1]), Path(parts[2])
                self.addCleanup(_stop_pid, worker_pid)
                self.assertEqual(suite_managed.parent, self.scratch_dir / self.user)
                self.assertTrue((suite_managed / test_scratch.OWNER_LOCK).is_file())
                self.assertEqual(suite_tmp.parent, suite_managed)
                child.send_signal(signal.SIGKILL)
                child.wait(timeout=10)
                self.assertTrue(_wait_gone(suite_managed), f"{suite_managed} survived SIGKILL")
                self.assertTrue(_stop_pid(worker_pid), f"worker pid {worker_pid} still alive")
            finally:
                if child.poll() is None:
                    child.kill()


    def test_run_profile_workers_uses_managed_scratch_and_reuses_parent_folder(self):
        seen = self.root / "workers.jsonl"
        fake_entry = self.root / "fake_worker.py"
        fake_entry.write_text(
            "import json, os, sys\n"
            "names = json.load(sys.stdin)\n"
            f"with open({str(seen)!r}, 'a', encoding='utf-8') as f:\n"
            "    f.write(json.dumps({'tmpdir': os.environ['TMPDIR'], 'tmp': os.environ['TMP'], "
            "'temp': os.environ['TEMP'], 'ao_tmp': os.environ.get('AO_TEST_TMPDIR', ''), "
            "'managed': os.environ.get('AO_SCRATCH_MANAGED_DIR', '')}) + '\\n')\n"
            "print(json.dumps({'count': len(names), 'timings': [], 'fixtures': []}))\n",
            encoding="utf-8",
        )
        with patch.object(performance_workers, "ENTRY", fake_entry):
            result = performance_workers.run_profile_workers([["t1"], ["t2"]])
        self.assertEqual(result["count"], 2)
        rows = [json.loads(line) for line in seen.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(rows), 2)
        for row in rows:
            tmpdir, managed = Path(row["tmpdir"]), Path(row["managed"])
            self.assertEqual(row["tmp"], row["tmpdir"])
            self.assertEqual(row["temp"], row["tmpdir"])
            self.assertEqual(row["ao_tmp"], row["tmpdir"])
            self.assertEqual(managed.parent, self.scratch_dir / self.user)
            self.assertEqual(tmpdir.parent, managed)
            self.assertFalse(managed.exists())

        seen.unlink()
        with test_scratch.test_scratch():
            outer = Path(os.environ["TMPDIR"])
            with patch.object(performance_workers, "ENTRY", fake_entry):
                performance_workers.run_profile_workers([["t3"]])
            row = json.loads(seen.read_text(encoding="utf-8").strip())
            self.assertEqual(Path(row["managed"]), outer)
            self.assertEqual(Path(row["tmpdir"]).parent, outer)
            self.assertFalse((outer / self.user).exists())

            nested = outer / "sub" / "tmp"
            nested.mkdir(parents=True)
            ext_tmp = self.root / "reuse-ext-tmp"
            ext_temp = self.root / "reuse-ext-temp"
            with patch.dict(os.environ, AO_TEST_TMPDIR=str(nested), TMP=str(ext_tmp), TEMP=str(ext_temp)), \
                    test_scratch.test_scratch():
                self.assertEqual(
                    (os.environ["TMPDIR"], os.environ["TMP"], os.environ["TEMP"], os.environ["AO_TEST_TMPDIR"]),
                    (str(nested), str(nested), str(nested), str(nested)),
                )
            seen.unlink()
            with patch.dict(os.environ, TMPDIR=str(nested)), \
                    patch.object(performance_workers, "ENTRY", fake_entry):
                performance_workers.run_profile_workers([["t4"]])
            row = json.loads(seen.read_text(encoding="utf-8").strip())
            self.assertEqual(Path(row["managed"]), outer)
            self.assertEqual(Path(row["tmpdir"]).parent, nested)

            fake_suite = self.root / "fake_nested_suite.py"
            fake_suite.write_text(
                "import json, os\n"
                "print(json.dumps({'tmpdir': os.environ['TMPDIR'], 'managed': os.environ.get('AO_SCRATCH_MANAGED_DIR', ''), "
                "'worker_root': os.environ.get('AO_SUITE_WORKER_ROOT', '')}))\n",
                encoding="utf-8",
            )
            with patch.dict(os.environ, TMPDIR=str(nested)), \
                    patch.object(performance_workers, "ENTRY", fake_suite):
                suite_res = performance_workers.run_suite(ROOT, 1, 1)
            self.assertEqual(Path(suite_res["managed"]), outer)
            self.assertEqual(Path(suite_res["tmpdir"]).parent, nested)
            self.assertEqual(Path(suite_res["worker_root"]), nested)

            sibling = outer.with_name(f"{outer.name}-evil")
            sibling.mkdir()
            seen.unlink()
            with patch.dict(os.environ, TMPDIR=str(sibling), AO_TEST_TMPDIR=str(self.scratch_dir)), \
                    patch.object(performance_workers, "ENTRY", fake_entry):
                performance_workers.run_profile_workers([["t5"]])
            row = json.loads(seen.read_text(encoding="utf-8").strip())
            self.assertNotEqual(Path(row["managed"]), outer)
            self.assertNotEqual(Path(row["tmpdir"]).parent, sibling)
            self.assertEqual(Path(row["managed"]).parent, self.scratch_dir / self.user)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux PR_SET_CHILD_SUBREAPER and /proc")
    def test_stop_pid_treats_zombie_under_subreaper_as_dead(self):
        script = (
            "import ctypes, os, signal, subprocess, sys, time\n"
            "libc = ctypes.CDLL(None, use_errno=True)\n"
            "assert libc.prctl(36, 1, 0, 0, 0) == 0\n"
            "grand_file = sys.argv[1]\n"
            "mid = subprocess.Popen([sys.executable, '-c', "
            "\"import pathlib, subprocess, sys, time; "
            "g = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
            "pathlib.Path(sys.argv[1]).write_text(str(g.pid), encoding='utf-8'); "
            "time.sleep(60)\", grand_file])\n"
            "while not os.path.exists(grand_file) or not open(grand_file).read().strip():\n"
            "    time.sleep(0.01)\n"
            "gpid = int(open(grand_file).read().strip())\n"
            "os.kill(mid.pid, signal.SIGKILL)\n"
            "mid.wait(timeout=5)\n"
            "os.kill(gpid, signal.SIGKILL)\n"
            "deadline = time.monotonic() + 5.0\n"
            "while time.monotonic() < deadline:\n"
            "    try:\n"
            "        stat = open(f'/proc/{gpid}/stat').read()\n"
            "        if stat.rsplit(')', 1)[1].split()[0] == 'Z':\n"
            "            break\n"
            "    except FileNotFoundError:\n"
            "        break\n"
            "    time.sleep(0.01)\n"
            "print(gpid, flush=True)\n"
            "sys.stdin.read()\n"
            "try:\n"
            "    os.waitpid(gpid, 0)\n"
            "except ChildProcessError:\n"
            "    pass\n"
        )
        grand_file = self.root / "grand.pid"
        proc = subprocess.Popen(
            [sys.executable, "-c", script, str(grand_file)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        self.addCleanup(lambda: (proc.kill(), proc.wait(timeout=5)) if proc.poll() is None else None)
        ready, _, _ = select.select([proc.stdout], [], [], 10)
        self.assertTrue(ready, "subreaper fixture never printed zombie pid")
        zombie_pid = int(proc.stdout.readline().strip())
        try:
            self.assertFalse(_pid_alive(zombie_pid), f"zombie pid {zombie_pid} reported alive")
            self.assertTrue(_stop_pid(zombie_pid, timeout=1.0), f"_stop_pid timed out on zombie {zombie_pid}")
        finally:
            if proc.stdin:
                proc.stdin.close()
            if proc.stdout:
                proc.stdout.close()
            proc.wait(timeout=5)

    def test_ao_test_tmpdir_wins_over_unwritable_tmpdir(self):
        unwritable = self.root / "locked-tmp"
        unwritable.mkdir()
        unwritable.chmod(0o500)
        self.addCleanup(unwritable.chmod, 0o700)
        valid_ao = self.root / "valid-ao"
        valid_ao.mkdir()
        valid_tmp = self.root / "valid-tmp"
        valid_tmp.mkdir()

        chosen = test_scratch.scratch_child_env(
            None,
            {"PATH": "/usr/bin", "TMPDIR": str(unwritable), "TMP": str(unwritable),
             "TEMP": str(unwritable), "AO_TEST_TMPDIR": str(valid_ao)},
        )
        self.assertEqual(
            (chosen["TMPDIR"], chosen["TMP"], chosen["TEMP"], chosen["AO_TEST_TMPDIR"]),
            (str(valid_ao), str(valid_ao), str(valid_ao), str(valid_ao)),
        )
        both_valid = test_scratch.scratch_child_env(
            None, {"TMPDIR": str(valid_tmp), "AO_TEST_TMPDIR": str(valid_ao)},
        )
        self.assertEqual(
            (both_valid["TMPDIR"], both_valid["TMP"], both_valid["TEMP"], both_valid["AO_TEST_TMPDIR"]),
            (str(valid_ao), str(valid_ao), str(valid_ao), str(valid_ao)),
        )
        unset_ao = test_scratch.scratch_child_env(
            None, {"TMPDIR": str(valid_tmp), "TMP": str(unwritable), "TEMP": str(unwritable)},
        )
        self.assertEqual(
            (unset_ao["TMPDIR"], unset_ao["TMP"], unset_ao["TEMP"], unset_ao["AO_TEST_TMPDIR"]),
            (str(valid_tmp), str(valid_tmp), str(valid_tmp), str(valid_tmp)),
        )
        with patch.dict(os.environ, TMPDIR=str(unwritable), TMP=str(unwritable),
                        TEMP=str(unwritable), AO_TEST_TMPDIR=str(valid_ao)), \
                test_scratch.test_scratch():
            active = Path(os.environ["TMPDIR"])
            self.assertEqual(active.parent, valid_ao / self.user)
            self.assertEqual(
                (os.environ["TMP"], os.environ["TEMP"], os.environ["AO_TEST_TMPDIR"]),
                (str(active), str(active), str(active)),
            )
            (active / "writable-probe").write_text("ok", encoding="utf-8")

    def test_tools_subprocess_env_uses_scratch_child_env(self):
        self.assertTrue(hasattr(test_scratch, "scratch_child_env"), "test_scratch.scratch_child_env missing")
        built = test_scratch.scratch_child_env(
            "/managed/child",
            {"PATH": "/usr/bin", "TMPDIR": "/a", "TMP": "/b", "TEMP": "/c", "AO_TEST_TMPDIR": "/d"},
            managed="/managed",
        )
        self.assertEqual(
            (built["TMPDIR"], built["TMP"], built["TEMP"], built["AO_TEST_TMPDIR"], built["AO_SCRATCH_MANAGED_DIR"]),
            ("/managed/child", "/managed/child", "/managed/child", "/managed/child", "/managed"),
        )
        allowlist = {
            ("tools/behaviour.py", "call_orch"): "Unverifiable **kwargs wrapper forwarding synthetic fixture env.",
            ("tools/behaviour.py", "fixture_git"): "Behaviour replay uses synthetic isolated fixture_env per case.",
            ("tools/behaviour.py", "fixture_merge"): "Behaviour replay uses synthetic isolated fixture_env per case.",
            ("tools/behaviour.py", "replay_rows"): "Behaviour replay uses synthetic isolated fixture_env per case.",
            ("tools/gate_combine.py", "exec"): "Gate replay git helper runs in dedicated workdir outside P6a.",
            ("tools/gate_combine.py", "protected_replay"): "Bubblewrap sandbox binds its own /tmp inside container.",
            ("tools/gate_diff_paths.py", "git"): "Read-only git diff helper outside P6a scratch management.",
            ("tools/gate_diff_worker.py", "replay_batch"): "Gate diff worker uses synthetic replay fixture env.",
            ("tools/gate_fuzz.py", "call_worker"): "Unverifiable **kwargs wrapper invoking fuzz worker in synthetic fixture.",
            ("tools/npm_bootstrap.py", "read"): "Release bootstrap command outside P6a verification runners.",
            ("tools/npm_bootstrap.py", "run_pty"): "Release bootstrap PTY helper outside P6a verification runners.",
            ("tools/npm_publish.py", "release_lock_path"): "Read-only git rev-parse in release script.",
            ("tools/performance.py", "landing_fixture"): "Benchmark git fixture runs inside perf worker scratch.",
            ("tools/performance.py", "measure_cli"): "Benchmark CLI timing runs inside perf worker scratch.",
            ("tools/performance.py", "engine_costs"): "Minimal clean env for CLI startup benchmark.",
            ("tools/performance.py", "_hook_budget"): "Minimal clean env for hook startup benchmark.",
            ("tools/replay_handbacks.py", "replay_handbacks"): "Offline handback replay tool outside P6a scope.",
            ("tools/repo_common.py", "sh"): "Generic git/gh helper inheriting already-managed test_scratch env.",
            ("tools/repo_suite_cpu.py", "measure_new_test_cpu"): "Inherits managed scratch env while scrubbing secrets.",
        }
        required_files = {"tools/performance_workers.py", "tools/repo.py", "tools/unit_shards.py"}
        for (rel, _fn), reason in allowlist.items():
            self.assertNotIn(rel, required_files)
            self.assertGreater(len(reason.strip()), 10)

        subprocess_fns = {"Popen", "run", "call", "check_call", "check_output"}
        asyncio_fns = {"create_subprocess_exec", "create_subprocess_shell"}

        def is_os_spawn_attr(attr):
            return attr.startswith(("exec", "spawn", "posix_spawn"))

        def is_os_env_attr(attr):
            return attr in {"execve", "execvpe", "execle", "execlpe", "spawnve", "spawnvpe",
                            "spawnle", "spawnlpe", "posix_spawn", "posix_spawnp"}

        def scan_python_source(rel_path, source_text):
            tree = ast.parse(source_text, filename=rel_path)
            findings = []

            class Scanner(ast.NodeVisitor):
                def __init__(self):
                    self.scopes = [("<module>", {}, {}, set(), set())]

                def _push(self, name):
                    _, mods, fns, helpers, env_vars = self.scopes[-1]
                    self.scopes.append((name, dict(mods), dict(fns), set(helpers), set(env_vars)))

                def _visit_fn(self, node):
                    self._push(node.name)
                    self.generic_visit(node)
                    self.scopes.pop()

                visit_FunctionDef = _visit_fn
                visit_AsyncFunctionDef = _visit_fn

                def visit_Import(self, node):
                    _, mods, _, _, _ = self.scopes[-1]
                    for alias in node.names:
                        if alias.name in ("subprocess", "os", "asyncio"):
                            mods[alias.asname or alias.name] = alias.name

                def visit_ImportFrom(self, node):
                    _, _, fns, helpers, _ = self.scopes[-1]
                    mod = node.module or ""
                    for alias in node.names:
                        local = alias.asname or alias.name
                        if mod == "subprocess" and alias.name in subprocess_fns:
                            fns[local] = ("subprocess", alias.name)
                        elif mod == "os" and is_os_spawn_attr(alias.name):
                            fns[local] = ("os", alias.name)
                        elif mod == "asyncio" and alias.name in asyncio_fns:
                            fns[local] = ("asyncio", alias.name)
                        elif mod.endswith("test_scratch") and alias.name == "scratch_child_env":
                            helpers.add(local)

                def _is_helper_call(self, expr):
                    if not isinstance(expr, ast.Call):
                        return False
                    _, _, _, helpers, _ = self.scopes[-1]
                    if isinstance(expr.func, ast.Name):
                        return expr.func.id in helpers or expr.func.id == "scratch_child_env"
                    return isinstance(expr.func, ast.Attribute) and expr.func.attr == "scratch_child_env"

                def _is_valid_env(self, expr):
                    _, _, _, _, env_vars = self.scopes[-1]
                    return self._is_helper_call(expr) or (isinstance(expr, ast.Name) and expr.id in env_vars)

                def visit_Assign(self, node):
                    _, mods, fns, _, env_vars = self.scopes[-1]
                    val = node.value
                    for target in node.targets:
                        if isinstance(target, ast.Name):
                            if self._is_helper_call(val):
                                env_vars.add(target.id)
                            else:
                                env_vars.discard(target.id)
                            if isinstance(val, ast.Attribute) and isinstance(val.value, ast.Name):
                                resolved_mod = mods.get(val.value.id)
                                if (resolved_mod == "subprocess" and val.attr in subprocess_fns) or \
                                   (resolved_mod == "os" and is_os_spawn_attr(val.attr)) or \
                                   (resolved_mod == "asyncio" and val.attr in asyncio_fns):
                                    fns[target.id] = (resolved_mod, val.attr)
                            elif isinstance(val, ast.Name) and val.id in fns:
                                fns[target.id] = fns[val.id]
                        elif isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name):
                            env_vars.discard(target.value.id)
                    self.generic_visit(node)

                def visit_Call(self, node):
                    fn_name, mods, fns, _, _ = self.scopes[-1]
                    target = None
                    if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
                        resolved_mod = mods.get(node.func.value.id)
                        if (resolved_mod == "subprocess" and node.func.attr in subprocess_fns) or \
                           (resolved_mod == "os" and is_os_spawn_attr(node.func.attr)) or \
                           (resolved_mod == "asyncio" and node.func.attr in asyncio_fns):
                            target = (resolved_mod, node.func.attr)
                    elif isinstance(node.func, ast.Name) and node.func.id in fns:
                        target = fns[node.func.id]
                    if target is not None:
                        mod_name, attr = target
                        has_kwargs = any(kw.arg is None for kw in node.keywords)
                        env_kw = next((kw for kw in node.keywords if kw.arg == "env"), None)
                        if has_kwargs:
                            findings.append((fn_name, node.lineno, f"{mod_name}.{attr}", "unverifiable"))
                        elif env_kw is not None:
                            if not self._is_valid_env(env_kw.value):
                                findings.append((fn_name, node.lineno, f"{mod_name}.{attr}", "env without scratch_child_env"))
                        elif mod_name == "os" and is_os_env_attr(attr):
                            if any(isinstance(a, ast.Starred) for a in node.args):
                                findings.append((fn_name, node.lineno, f"{mod_name}.{attr}", "unverifiable"))
                            else:
                                idx = 3 if attr in {"spawnve", "spawnvpe"} else (2 if attr in {"execve", "execvpe", "posix_spawn", "posix_spawnp"} else -1)
                                env_arg = node.args[idx] if (idx == -1 and node.args) or (0 <= idx < len(node.args)) else None
                                if env_arg is None or not self._is_valid_env(env_arg):
                                    findings.append((fn_name, node.lineno, f"{mod_name}.{attr}", "env without scratch_child_env"))
                    self.generic_visit(node)

            Scanner().visit(tree)
            return findings

        failing_fixtures = [
            ("subprocess alias", "import subprocess as sp\nsp.run(['echo'], env={})\n", "env without scratch_child_env"),
            ("from subprocess import Popen as P", "from subprocess import Popen as P\nP(['echo'], env={})\n", "env without scratch_child_env"),
            ("from subprocess import run", "from subprocess import run\nrun(['echo'], env={})\n", "env without scratch_child_env"),
            ("from subprocess import call as c", "from subprocess import call as c\nc(['echo'], env={})\n", "env without scratch_child_env"),
            ("from subprocess import check_call", "from subprocess import check_call\ncheck_call(['echo'], env={})\n", "env without scratch_child_env"),
            ("from subprocess import check_output as co", "from subprocess import check_output as co\nco(['echo'], env={})\n", "env without scratch_child_env"),
            ("os alias execve", "import os as _os\n_os.execve('/bin/x', ['x'], {})\n", "env without scratch_child_env"),
            ("from os import spawnve as sv", "from os import spawnve as sv\nsv(0, '/bin/x', ['x'], {})\n", "env without scratch_child_env"),
            ("from os import posix_spawn", "from os import posix_spawn\nposix_spawn('/bin/x', ['x'], {})\n", "env without scratch_child_env"),
            ("asyncio alias create_subprocess_exec", "import asyncio as aio\naio.create_subprocess_exec('x', env={})\n", "env without scratch_child_env"),
            ("from asyncio import create_subprocess_shell as css", "from asyncio import create_subprocess_shell as css\ncss('x', env={})\n", "env without scratch_child_env"),
            ("**kwargs unverifiable", "import subprocess\nsubprocess.run(['echo'], **opts)\n", "unverifiable"),
            ("mutate env after scratch_child_env", "import subprocess\nfrom tools.test_scratch import scratch_child_env\nenv = scratch_child_env('/d')\nenv['TMPDIR'] = '/evil'\nsubprocess.run(['echo'], env=env)\n", "env without scratch_child_env"),
        ]
        for label, snippet, expected_kind in failing_fixtures:
            found = scan_python_source("tools/sample.py", snippet)
            self.assertEqual(len(found), 1, f"{label}: expected 1 finding, got {found}")
            self.assertEqual(found[0][3], expected_kind, f"{label}: unexpected kind {found}")

        passing = scan_python_source(
            "tools/sample.py",
            "import subprocess as sp\nfrom tools.test_scratch import scratch_child_env as sce\n"
            "env = sce('/d')\nsp.run(['echo'], env=env)\n",
        )
        self.assertEqual(passing, [])

        violations, used = [], set()
        for path in sorted((ROOT / "tools").glob("*.py")):
            rel = path.relative_to(ROOT).as_posix()
            for fn_name, lineno, call_desc, reason in scan_python_source(rel, path.read_text(encoding="utf-8")):
                key = (rel, fn_name)
                if key in allowlist:
                    used.add(key)
                else:
                    violations.append(f"{rel}:{lineno} ({fn_name}): {call_desc}: {reason}")

        self.assertEqual(violations, [], "\n".join(violations))
        stale = sorted(set(allowlist) - used)
        self.assertEqual(stale, [], f"Remove stale allowlist entries: {stale}")


if __name__ == "__main__":
    unittest.main()
