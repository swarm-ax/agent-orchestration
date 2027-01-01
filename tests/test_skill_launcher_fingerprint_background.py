"""Background signed resolution and recovery from the launcher cache."""

import os
import subprocess
import time
import unittest

from tests import test_skill_launcher_fingerprint as fingerprint
from tests._isolation import PROCESS_HANG_TIMEOUT

recorded = fingerprint.recorded
row = fingerprint.row


class BackgroundSignedEngine(unittest.TestCase):
    setUp = fingerprint.SignedEngine.setUp
    write = fingerprint.SignedEngine.write
    run_orch = fingerprint.SignedEngine.run_orch
    lines = fingerprint.SignedEngine.lines

    def test_background_publishes_the_identity_after_verification_and_calls_stay_offline(self):
        script = self.signed.read_text().replace("echo '{", '[ ! -e "$RECORD" ] || exit 1\n' + "echo '{")
        self.signed.write_text(script)
        rows = row(self.signed.read_bytes())
        self.env.update(AO_ENGINE_FINGERPRINT="require", ROWS=rows, RECORD=str(self.record))
        result = self.run_orch("install", "--background")
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))
        self.assertEqual(self.record.read_text(), recorded(rows))
        for entry in (None, self.bundled):
            call = self.run_orch("probe", entry=entry, ANSWER="4")
            self.assertEqual((call.returncode, call.stdout, call.stderr), (0, "signed probe\n", ""))
        self.assertEqual((len(self.lines("asked")), len(self.lines("log"))), (1, 1))

    def test_background_failure_keeps_the_identity_and_backs_off(self):
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="require").returncode, 0)
        before = self.record.read_bytes()
        [marker] = self.cache.rglob("orch.verified")
        marker.rename(self.root / "saved-marker")
        self.env["AO_ENGINE_FINGERPRINT"] = "require"
        result = self.run_orch("install", "--background", ROWS=row("bad"))
        self.assertEqual((result.returncode, result.stdout, result.stderr), (1, "", ""))
        self.assertEqual(self.record.read_bytes(), before)
        [retry] = self.cache.rglob(".retry")
        next_attempt, *failure = retry.read_text().split()
        self.assertGreater(int(next_attempt), time.time())
        self.assertEqual(failure, ["1", "sha_mismatch"])
        for pattern in (".orch.*", "orch.tmp.*", ".install"):
            self.assertEqual(list(self.cache.rglob(pattern)), [])
        again = self.run_orch("install", "--background")
        self.assertEqual((again.returncode, again.stdout, again.stderr), (0, "", ""))
        self.assertEqual((len(self.lines("asked")), len(self.lines("log"))), (2, 2))
        self.assertEqual(self.record.read_bytes(), before)

    def test_wait_joins_an_in_flight_signed_install(self):
        (self.skill / "scripts/orch.py").unlink()
        (self.skill / "scripts/engine.txt").unlink()
        self.write(
            "curl",
            'echo fetch >> "$HOME/log"\n'
            'while [ ! -f "$HOME/release-download" ]; do /bin/sleep 0.05; done\n'
            'cat "$SIGNED"\n',
        )
        self.write("sleep", 'touch "$HOME/waiting"\nexec /bin/sleep "$@"\n')
        env = self.env | {"AO_ENGINE_FINGERPRINT": "require", "AO_ENGINE_WAIT_SECONDS": "10"}
        release = self.root / "release-download"

        def start(*args):
            return subprocess.Popen(
                [*self.shell, self.bundled, *args], env=env,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )

        def wait_for(ready):
            deadline = time.monotonic() + 5
            while not ready() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(ready())

        with start("install", "--background") as installer:
            try:
                wait_for(lambda: bool(self.lines("log")))
                with start("probe", "a b") as waiter:
                    try:
                        wait_for((self.root / "waiting").exists)
                        self.assertFalse(self.record.exists())
                    finally:
                        release.touch()
                    self.assertEqual(waiter.communicate(timeout=PROCESS_HANG_TIMEOUT), ("signed probe a b\n", ""))
                    self.assertEqual(waiter.returncode, 0)
            finally:
                release.touch()
            self.assertEqual(installer.communicate(timeout=PROCESS_HANG_TIMEOUT), ("", ""))
            self.assertEqual((len(self.lines("asked")), len(self.lines("log"))), (1, 1))

    def without_node(self):
        """The environments of a host with an old Node and of one with none, by the reason they give."""
        tools = self.root / "tools without node"
        tools.mkdir()
        for path in (path for folder in (self.bin, "/usr/bin", "/bin") for path in fingerprint.base.Path(folder).iterdir()):
            if path.name != "node" and not os.path.lexists(tools / path.name):
                (tools / path.name).symlink_to(path)
        return {"node_too_old": {"NODE_VERSION": "v16.20.2"}, "node_missing": {"PATH": str(tools)}}

    def test_require_never_runs_a_cached_engine_txt_engine(self):
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="0").returncode, 0)
        self.assertTrue(self.final.exists())
        self.assertFalse(self.record.exists())
        (self.skill / "scripts/orch.py").write_text("print('python answered')\n")
        for entry in (None, self.bundled):
            legacy = self.run_orch("probe", entry=entry, AO_OFFLINE="1")
            self.assertTrue(legacy.stdout.endswith("|probe\n"), legacy.stdout)
            call = self.run_orch("probe", entry=entry, AO_OFFLINE="1", AO_ENGINE_FINGERPRINT="require")
            self.assertEqual((call.returncode, call.stdout), (0, "python answered\n"), call.stderr)
        (self.skill / "scripts/orch.py").unlink()
        call = self.run_orch("probe", entry=self.bundled, AO_OFFLINE="1", AO_ENGINE_FINGERPRINT="require")
        self.assertEqual((call.returncode, call.stdout, call.stderr.count("action:")), (1, "", 1), call.stderr)

    def test_a_first_call_without_node_waits_for_one_clear_action(self):
        for name in ("orch.py", "engine.txt"):
            (self.skill / "scripts" / name).unlink()
        for reason, env in self.without_node().items():
            with self.subTest(reason):
                result = self.run_orch("probe", entry=self.bundled, **env)
                self.assertEqual((result.returncode, result.stdout), (1, ""))
                self.assertEqual(result.stderr.count("action:"), 1, result.stderr)
                self.assertIn(f"{reason}: Node 18+ is required", result.stderr)
                self.assertEqual((self.lines("log"), self.cache.exists()), ([], False))
        # No backoff: the next call after Node is installed gets the engine.
        call = self.run_orch("probe", entry=self.bundled)
        self.assertEqual((call.returncode, call.stdout), (0, "signed probe\n"), call.stderr)

    def test_an_engine_txt_without_a_usable_row_for_this_host_still_asks_for_node_first(self):
        (self.skill / "scripts/orch.py").unlink()
        pin = self.skill / "scripts/engine.txt"
        good = f"1.2.3 {fingerprint.base.TARGET} {'a' * 64}\n"
        cases = {
            "another host": f"1.2.3 other-host {'a' * 64}\n",
            "empty": "",
            "bad version": good.replace("1.2.3", "v1"),
            "short digest": good.replace("a" * 64, "a" * 63),
            "bad row first": good.replace("a" * 64, "z" * 64) + good,
        }
        environments = self.without_node()
        for name, text in cases.items():
            pin.write_text(text)
            for reason, env in environments.items():
                with self.subTest(name, reason=reason):
                    result = self.run_orch("probe", entry=self.bundled, **env)
                    self.assertEqual((result.returncode, result.stdout), (1, ""))
                    self.assertEqual(result.stderr.count("action:"), 1, result.stderr)
                    self.assertIn(f"{reason}: Node 18+ is required", result.stderr)
                    self.assertEqual((self.lines("log"), list(self.cache.rglob(".retry"))), ([], []))
        call = self.run_orch("probe", entry=self.bundled)
        self.assertEqual((call.returncode, call.stdout), (0, "signed probe\n"), call.stderr)

    def test_a_usable_engine_txt_row_after_other_hosts_needs_no_node(self):
        (self.skill / "scripts/orch.py").unlink()
        pin = self.skill / "scripts/engine.txt"
        pin.write_text(f"1.2.3 other-host {'a' * 64}\n" + pin.read_text())
        call = self.run_orch("probe", entry=self.bundled, NODE_VERSION="v16.20.2")
        self.assertEqual(call.returncode, 0, call.stderr)
        self.assertTrue(call.stdout.endswith("|probe\n"), call.stdout)

    def test_python_answers_while_no_engine_is_cached(self):
        (self.skill / "scripts/engine.txt").unlink()
        (self.skill / "scripts/orch.py").write_text("print('python answered')\n")
        for reason, env in self.without_node().items():
            for command, actions in (("probe", 0), ("check", 1)):
                with self.subTest(reason, command=command):
                    call = self.run_orch(command, entry=self.bundled, **env)
                    self.assertEqual((call.returncode, call.stdout), (0, "python answered\n"), call.stderr)
                    self.assertEqual(call.stderr.count(f"action: {reason}: Node 18+ is required"), actions, call.stderr)
        time.sleep(0.5)  # a detached installer would write its .retry by now
        self.assertFalse(self.cache.exists())

    def test_ask_is_recorded_under_the_identity(self):
        result = self.run_orch("probe", AO_ENGINE_FINGERPRINT="require", AO_ENGINE_INSTALL="ask")
        self.assertIn("ask", result.stderr)
        [asked] = self.cache.rglob(".asked")
        self.assertEqual(asked.parent.name, self.identity)
        self.assertEqual(self.lines("asked"), [])

    def test_wait_reports_the_cache_permission_fix(self):
        (self.skill / "scripts/orch.py").unlink()
        self.cache.mkdir(mode=0o770)
        self.cache.chmod(0o770)
        result = self.run_orch("probe", AO_ENGINE_FINGERPRINT="require")
        self.assertIn(f' chmod go-w "{self.cache}"', result.stderr)

    def test_stale_lock_sweeps_downloads_and_foreground_clears_retry(self):
        pending = self.cache / "signed" / self.identity
        pending.mkdir(mode=0o700, parents=True)
        pending.parent.chmod(0o700)
        self.cache.chmod(0o700)
        asset = self.cache / "1.2.3" / "old-target"
        asset.mkdir(mode=0o700, parents=True)
        asset.parent.chmod(0o700)
        expired = time.time() - 720
        for path in (pending / ".install", asset / ".orch.stale", asset / ".verified.stale"):
            path.touch()
            os.utime(path, (expired, expired))
        fresh = asset / ".orch.fresh"
        fresh.touch()
        self.env["AO_ENGINE_FINGERPRINT"] = "require"
        result = self.run_orch("install", "--background")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.record.is_file())
        self.assertEqual(list(asset.iterdir()), [fresh])
        for name in (".retry", ".told"):
            (pending / name).write_text(f"{int(time.time()) + 600} 1 offline\n")
        self.assertEqual(self.run_orch("install").returncode, 0)
        self.assertEqual(list(pending.iterdir()), [])


class BackgroundBundleRecovery(unittest.TestCase):
    setUp = fingerprint.SignedNodeBundle.setUp
    write = fingerprint.SignedNodeBundle.write
    run_orch = fingerprint.SignedNodeBundle.run_orch
    lines = fingerprint.SignedNodeBundle.lines
    answer = fingerprint.SignedNodeBundle.answer
    orch = fingerprint.SignedNodeBundle.orch

    def test_bundle_reports_retry_then_restores_native_in_background(self):
        self.assertEqual(self.orch("install").returncode, 0)
        [native] = self.cache.rglob("orch")
        native.unlink()
        pending = self.cache / "signed" / self.identity
        pending.mkdir(mode=0o700, parents=True)
        pending.parent.chmod(0o700)
        self.cache.chmod(0o700)
        retry = pending / ".retry"
        retry.write_text(f"{int(time.time()) + 600} 1 offline\n")
        (pending / ".told").touch()
        call = self.orch("probe")
        self.assertEqual(call.stdout, "bundle offline probe\n")
        self.assertIn("background engine download failed (offline)", call.stderr)
        self.assertFalse((pending / ".told").exists())
        retry.unlink()

        call = self.orch("probe")
        self.assertEqual(call.stdout, "bundle absent probe\n")
        deadline = time.monotonic() + 10
        while (not native.exists() or (pending / ".install").exists()) and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.orch("probe", AO_OFFLINE="1").stdout, "signed probe\n")
