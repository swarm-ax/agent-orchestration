"""Engine-only commands in `orch-launcher.sh` route to the engine and never reach Python (#618)."""

import hashlib
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from tests import test_skill_launcher as base
from tests import test_skill_launcher_miss as miss
from tests import test_skill_launcher_node as node

ROW_PIN = (
    b"note: discover requires the TypeScript engine (disabled by python pin)\n"
    b"action: pass --available @<discovery.json> (or full provider:model pairs) "
    b"to select while pinned to Python, or remove the python pin\n"
)
ROW_DISABLED = (
    b"note: discover requires the native engine or Node 26 bundle (disabled by AO_NATIVE=0)\n"
    b"action: pass --available @<discovery.json> (or full provider:model pairs) "
    b"to select, or unset AO_NATIVE\n"
)
RUNTIME = "version: 1\npreferences:\n  runtime:\n"
LOCAL_BUNDLE = """#!/bin/sh
pid_match=0
[ "$$" = "${_AO_LAUNCHER_PID:-}" ] && pid_match=1
printf 'bundle:%s|reason=%s|released=%s|cli=%s|pid_match=%s|dir=%s|tag=%s\\n' \
  "$*" "${_AO_NODE_REASON:-}" "${_AO_RELEASED-}" "${AO_PYTHON_CLI:-}" "$pid_match" "${AO_ENGINE_DIR:-}" "${NODE_TAG:-path}"
"""


def row_miss(scripts: Path, started: bool = True) -> bytes:
    note = b"installing in background" if started else b"not installed"
    return (
        b"note: discover requires the TypeScript engine ("
        + note
        + b")\n"
        + f'action: pass --available @<discovery.json> (or full provider:model pairs) to select until installed, or run sh "{scripts}/orch" install\n'.encode()
    )


class EngineOnlyDiscover(unittest.TestCase):
    age = base.Launcher.age
    lock_dir = base.Launcher.lock_dir
    pids = miss.MissPath.pids
    running = miss.MissPath.running
    settle = miss.MissPath.settle
    stop_background = miss.MissPath.stop_background
    host_without = miss.MissPath.host_without
    leftovers = miss.MissPath.leftovers

    def setUp(self):
        miss.MissPath.setUp(self)
        self.payload.write_text(
            '#!/bin/sh\n[ "$1" != --self-check ] || exit 0\n'
            'printf "engine|released=%s|engine=%s|%s\\n" "${_AO_RELEASED:-}" "${AO_ENGINE:-}" "$*"\n'
        )
        sha = hashlib.sha256(self.payload.read_bytes()).hexdigest()
        self.entry = self.cache / "1.2.3" / f"{base.TARGET}-{sha[:12]}"
        self.final = self.entry / "orch"
        self.marker = self.final.with_name("orch.verified")
        (self.scripts / "engine.txt").write_text(f"1.2.3 {base.TARGET} {sha}\n")
        self.mirror.payload = self.payload.read_bytes()
        self.py_log = self.root / "py.log"
        (self.scripts / "orch.py").write_text(
            "import os, sys\n"
            "with open(os.environ['PY_LOG'], 'a', encoding='utf-8') as fh:\n"
            "    fh.write(repr(sys.argv[1:]) + '\\n')\n"
            "sys.exit(97)\n"
        )
        self.no_python = f"{self.bin}:{self.host_without('python3', 'node')}"
        self.with_python = f"{self.bin}:{self.host_without('node')}"
        self.env = {k: v for k, v in self.env.items() if k != "AO_ENGINE"}
        self.env["PATH"] = self.with_python
        self.env["PY_LOG"] = str(self.py_log)
        self.node_shim = self.bin / "node"
        self.node_shim.write_text(node.FAKE_NODE)
        self.node_shim.chmod(0o755)
        self.bundle = self.scripts / "engine.mjs"
        self.assets = self.root / ".config/agent-orchestration/assets.yaml"
        self.assets.parent.mkdir(parents=True)

    def run_sh(self, *args, timeout=20, **env):
        self._dirty = True
        return subprocess.run(
            [*self.shell, self.launcher, *args],
            env=self.env | env,
            cwd=self.root,
            capture_output=True,
            timeout=timeout,
        )

    def install_binary(self):
        res = self.run_sh("install", AO_ENGINE="ts")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.mirror.requests = 0

    def enable_bundle(self):
        self.bundle.write_text(LOCAL_BUNDLE)

    def expected_bundle(self, args="discover", reason="disabled"):
        return f"bundle:{args}|reason={reason}|released=|cli={self.scripts}/orch.py|pid_match=1|dir=|tag=path\n".encode()

    def assert_never_called_python(self):
        self.assertFalse(self.py_log.exists(), f"orch.py was called: {self.py_log.read_text() if self.py_log.exists() else ''}")

    def test_review_pack_never_calls_python(self):
        self.install_binary()
        for args in (("--help",), ("--diff", "a file", "--sieve-only", "--json")):
            res = self.run_sh("review-pack", *args)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout, f"engine|released=|engine=|review-pack {' '.join(args)}\n".encode())
            self.enable_bundle()
            res = self.run_sh("review-pack", *args, AO_NATIVE="0")
            self.assertEqual(res.stdout, self.expected_bundle("review-pack " + " ".join(args)))
        pinned = self.run_sh("review-pack", "--help", AO_ENGINE="python")
        self.assertEqual(pinned.returncode, 1)
        self.assertIn(b"review-pack requires", pinned.stderr)
        self.assert_never_called_python()

    def test_queue_watch_never_calls_python(self):
        self.install_binary()
        res = self.run_sh("queue-watch", "status")
        self.assertEqual((res.returncode, res.stdout), (0, b"engine|released=|engine=|queue-watch status\n"))
        pinned = self.run_sh("queue-watch", "status", AO_ENGINE="python")
        self.assertEqual(pinned.returncode, 1)
        self.assertIn(b"note: queue-watch requires the TypeScript engine\naction: remove the python pin and rerun", pinned.stderr)
        self.assert_never_called_python()

    def test_queue_watch_starts_without_inherited_tokens(self):
        names = ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN")
        tokens = dict.fromkeys(names, "inert-marker")
        probe = "#!/bin/sh\n/usr/bin/env | /bin/grep -c inert-marker || :\n"
        self.bundle.write_text(probe)
        for command, kept in (("queue-watch", b"0\n"), ("review-pack", b"4\n")):
            res = self.run_sh(command, "status", AO_NATIVE="0", **tokens)
            self.assertEqual((res.returncode, res.stdout), (0, kept), res.stderr)

    def test_review_pack_pin_uses_only_the_relevant_action(self):
        for source in ("environment", "assets"):
            with self.subTest(source=source):
                if source == "assets":
                    self.assets.write_text(RUNTIME + "    engine: python\n")
                env = {"AO_ENGINE": "python"} if source == "environment" else {}
                res = self.run_sh("review-pack", "--help", edit="INJECTED", **env)
                self.assertEqual(res.returncode, 1)
                self.assertIn(b"action: remove the python pin and rerun", res.stderr)
                self.assertNotIn(b"INJECTED", res.stderr)
        self.assert_never_called_python()

    def test_python_pin_env_and_assets_refuse_without_starting_anything(self):
        self.install_binary()
        self.enable_bundle()
        for label, extra, assets_text in (
            ("env pin", {"AO_ENGINE": "python"}, None),
            ("env pin with native 0", {"AO_ENGINE": "python", "AO_NATIVE": "0"}, None),
            ("env pin with require", {"AO_ENGINE": "python", "AO_NATIVE": "require"}, None),
            ("assets pin empty AO_ENGINE", {}, RUNTIME + "    engine: python\n"),
            ("assets pin overrides ts", {"AO_ENGINE": "ts"}, RUNTIME + "    engine: python\n"),
            ("assets pin overrides hybrid", {"AO_ENGINE": "hybrid"}, RUNTIME + "    engine: python\n"),
            ("assets pin with native 0", {"AO_NATIVE": "0"}, RUNTIME + "    engine: python\n"),
            ("assets pin with require", {"AO_NATIVE": "require"}, RUNTIME + "    engine: python\n"),
        ):
            with self.subTest(label=label):
                if assets_text is None:
                    self.assets.unlink(missing_ok=True)
                else:
                    self.assets.write_text(assets_text, encoding="utf-8")
                res = self.run_sh("discover", "--from", "-", **extra)
                self.assertEqual((res.returncode, res.stdout, res.stderr), (1, b"", ROW_PIN))
                self.assert_never_called_python()
        self.assets.write_text(RUNTIME + "    engine: python\n", encoding="utf-8")
        self.final.unlink()
        self.marker.unlink()
        self.mirror.requests = 0
        res = self.run_sh("discover")
        self.assertEqual((res.returncode, res.stdout, res.stderr), (1, b"", ROW_PIN))
        self.assertEqual(self.mirror.requests, 0)
        self.assert_never_called_python()

    def test_ao_native_zero_with_and_without_bundle(self):
        self.install_binary()
        for engine in ("", "ts", "hybrid"):
            with self.subTest("no bundle", AO_ENGINE=engine):
                self.bundle.unlink(missing_ok=True)
                res = self.run_sh("discover", AO_ENGINE=engine, AO_NATIVE="0")
                self.assertEqual((res.returncode, res.stdout, res.stderr), (1, b"", ROW_DISABLED))
                self.assert_never_called_python()
            with self.subTest("node 25", AO_ENGINE=engine):
                self.enable_bundle()
                res = self.run_sh("discover", AO_ENGINE=engine, AO_NATIVE="0", FAKE_NODE_VERSION="v25.9.0")
                self.assertEqual((res.returncode, res.stdout, res.stderr), (1, b"", ROW_DISABLED))
                self.assert_never_called_python()
            with self.subTest("node 26 bundle", AO_ENGINE=engine):
                self.enable_bundle()
                res = self.run_sh("discover", "--from", "a.json", AO_ENGINE=engine, AO_NATIVE="0", _AO_RELEASED="1")
                self.assertEqual(
                    (res.returncode, res.stdout, res.stderr),
                    (0, self.expected_bundle("discover --from a.json", reason="disabled"), b""),
                )
                self.assert_never_called_python()

    def test_unsupported_platform_with_and_without_bundle_and_require(self):
        uname = self.bin / "uname"
        for system, arch in (("Darwin", "x86_64"), ("Linux", "riscv64")):
            uname.write_text(f"#!/bin/sh\necho {system} {arch}\n")
            uname.chmod(0o755)
            with self.subTest("no bundle", system=system, arch=arch):
                self.bundle.unlink(missing_ok=True)
                res = self.run_sh("discover")
                self.assertEqual((res.returncode, res.stdout, res.stderr), (1, b"", ROW_DISABLED))
                self.assert_never_called_python()
            with self.subTest("bundle", system=system, arch=arch):
                self.enable_bundle()
                res = self.run_sh("discover", _AO_RELEASED="1")
                self.assertEqual((res.returncode, res.stdout, res.stderr), (0, self.expected_bundle(reason="unsupported"), b""))
                self.assert_never_called_python()
            with self.subTest("bundle native 0", system=system, arch=arch):
                self.enable_bundle()
                res = self.run_sh("discover", AO_NATIVE="0", _AO_RELEASED="1")
                self.assertEqual((res.returncode, res.stdout, res.stderr), (0, self.expected_bundle(reason="disabled"), b""))
                self.assert_never_called_python()
            with self.subTest("require", system=system, arch=arch):
                self.enable_bundle()
                res = self.run_sh("discover", AO_NATIVE="require")
                self.assertEqual(res.returncode, 1)
                self.assertEqual(res.stdout, b"")
                self.assertIn(b"AO_NATIVE=require needs a verified engine", res.stderr)
                self.assert_never_called_python()
            with self.subTest("python pin", system=system, arch=arch):
                self.enable_bundle()
                res = self.run_sh("discover", AO_ENGINE="python")
                self.assertEqual((res.returncode, res.stdout, res.stderr), (1, b"", ROW_PIN))
                self.assert_never_called_python()

    def test_first_miss_spawns_background_install_without_waiting_and_without_second_download(self):
        for label, path in (("with python", self.with_python), ("without python", self.no_python)):
            with self.subTest(label=label):
                shutil.rmtree(self.cache, ignore_errors=True)
                (self.root / "bg.start").unlink(missing_ok=True)
                self.mirror.requests = 0
                self.mirror.started.clear()
                self.mirror.release.clear()
                self.mirror.mode = "hold"
                start = time.monotonic()
                res = self.run_sh("discover", PATH=path)
                elapsed = time.monotonic() - start
                self.assertLess(elapsed, 5)
                self.assertEqual((res.returncode, res.stdout, res.stderr), (1, b"", row_miss(self.scripts, started=True)))
                self.assert_never_called_python()
                self.assertTrue(self.mirror.started.wait(15))
                self.assertEqual((self.mirror.requests, self.marker.exists()), (1, False))
                second = self.run_sh("discover", PATH=path)
                self.assertEqual((second.returncode, second.stdout, second.stderr), (1, b"", row_miss(self.scripts, started=True)))
                self.assertEqual(self.mirror.requests, 1)
                self.mirror.release.set()
                self.settle(self.marker.exists)
                self.assertEqual(self.mirror.requests, 1)
                self.assertEqual(len((self.root / "bg.start").read_text().splitlines()), 1)
                hit = self.run_sh("discover", PATH=path, _AO_RELEASED="1")
                self.assertEqual((hit.returncode, hit.stdout, hit.stderr), (0, b"engine|released=|engine=|discover\n", b""))
                self.assert_never_called_python()

    def test_first_miss_with_bundle_and_offline_behave_without_python(self):
        self.bundle.unlink(missing_ok=True)
        res = self.run_sh("discover", AO_OFFLINE="1")
        self.assertEqual((res.returncode, res.stdout, res.stderr), (1, b"", row_miss(self.scripts, started=False)))
        self.assertEqual(self.mirror.requests, 0)
        self.assert_never_called_python()
        self.enable_bundle()
        res = self.run_sh("discover", AO_OFFLINE="1", _AO_RELEASED="1")
        self.assertEqual((res.returncode, res.stdout, res.stderr), (0, self.expected_bundle(reason="offline"), b""))
        self.assertEqual(self.mirror.requests, 0)
        self.assert_never_called_python()
        self.mirror.mode = "hold"
        self.mirror.started.clear()
        self.mirror.release.clear()
        start = time.monotonic()
        res = self.run_sh("discover", PATH=self.with_python, _AO_RELEASED="1")
        self.assertLess(time.monotonic() - start, 5)
        self.assertEqual((res.returncode, res.stdout, res.stderr), (0, self.expected_bundle(reason="absent"), b""))
        self.assertTrue(self.mirror.started.wait(15))
        self.mirror.release.set()
        self.settle(self.marker.exists)
        self.assert_never_called_python()

    def test_after_loop_missing_or_unmatched_engine_txt(self):
        engine_txt = self.scripts / "engine.txt"
        cases = (
            ("no matching row", f"1.2.3 other-target {'a' * 64}\n"),
            ("absent", None),
            ("invalid sha row", f"1.2.3 {base.TARGET} not-hex\n"),
        )
        for label, content in cases:
            if content is None:
                engine_txt.unlink(missing_ok=True)
            else:
                engine_txt.write_text(content, encoding="utf-8")
            with self.subTest("no bundle", case=label):
                self.bundle.unlink(missing_ok=True)
                res = self.run_sh("discover", bg_started="true")
                self.assertEqual((res.returncode, res.stdout, res.stderr), (1, b"", row_miss(self.scripts, started=False)))
                self.assertEqual(self.mirror.requests, 0)
                self.assert_never_called_python()
            with self.subTest("bundle", case=label):
                self.enable_bundle()
                res = self.run_sh("discover", _AO_RELEASED="1")
                self.assertEqual((res.returncode, res.stdout, res.stderr), (0, self.expected_bundle(reason="absent"), b""))
                self.assertEqual(self.mirror.requests, 0)
                self.assert_never_called_python()

    def test_ask_and_unreadable_assets_messages(self):
        self.assets.write_text(RUNTIME + "    engine_install: ask\n", encoding="utf-8")
        res = self.run_sh("discover", AO_ENGINE="ts")
        self.assertEqual(res.returncode, 1)
        self.assertEqual(res.stdout, b"")
        self.assertIn(b"is ask; set it to auto", res.stderr)
        self.assertIn(b"note: discover requires the TypeScript engine (not installed)\n", res.stderr)
        self.assertNotIn(b"installing in background", res.stderr)
        self.assertEqual(self.mirror.requests, 0)
        self.assert_never_called_python()
        with self.subTest("quoted engine pin"):
            self.assets.write_text(RUNTIME + '    engine: "python"\n', encoding="utf-8")
            res = self.run_sh("discover")
            self.assertEqual(res.returncode, 1)
            self.assertEqual(res.stdout, b"")
            self.assertIn(b"note: discover requires the TypeScript engine (cannot read line 4 of ", res.stderr)
            self.assertIn(b"action: Write engine_install and engine", res.stderr)
            self.assertNotIn(b"remove the python pin", res.stderr)
            self.assert_never_called_python()
        with self.subTest("directory assets"):
            self.assets.unlink()
            self.assets.mkdir()
            try:
                res = self.run_sh("discover")
                self.assertEqual(res.returncode, 1)
                self.assertEqual(res.stdout, b"")
                self.assertIn(b"note: discover requires the TypeScript engine (cannot read ", res.stderr)
                self.assertIn(b"action: Make it a readable file and rerun", res.stderr)
                self.assert_never_called_python()
            finally:
                self.assets.rmdir()

    def test_binary_present_and_ao_native_require_and_invalid_marker(self):
        self.install_binary()
        self.enable_bundle()
        for engine in ("", "ts", "hybrid"):
            with self.subTest("verified binary", AO_ENGINE=engine):
                res = self.run_sh("discover", "--from", "cap file.json", AO_ENGINE=engine, _AO_RELEASED="1")
                self.assertEqual(
                    (res.returncode, res.stdout, res.stderr),
                    (0, f"engine|released=|engine={engine}|discover --from cap file.json\n".encode(), b""),
                )
                self.assert_never_called_python()
        with self.subTest("require with verified binary"):
            res = self.run_sh("discover", AO_NATIVE="require", _AO_RELEASED="1")
            self.assertEqual((res.returncode, res.stdout, res.stderr), (0, b"engine|released=|engine=|discover\n", b""))
            self.assert_never_called_python()
        self.marker.unlink()
        with self.subTest("invalid marker with bundle"):
            res = self.run_sh("discover", _AO_RELEASED="1")
            self.assertEqual((res.returncode, res.stdout, res.stderr), (0, self.expected_bundle(reason="blocked"), b""))
            self.assert_never_called_python()
        self.bundle.unlink()
        with self.subTest("invalid marker without bundle"):
            res = self.run_sh("discover")
            self.assertEqual(res.returncode, 1)
            self.assertIn(b"invalid engine marker", res.stderr)
            self.assert_never_called_python()
        self.final.unlink()
        self.enable_bundle()
        with self.subTest("require without binary ignores bundle"):
            res = self.run_sh("discover", AO_NATIVE="require")
            self.assertEqual(res.returncode, 1)
            self.assertEqual(res.stdout, b"")
            self.assertIn(b"AO_NATIVE=require needs a verified engine", res.stderr)
            self.assert_never_called_python()

    def test_real_orch_py_handoff_and_non_discover_across_shells(self):
        self.install_binary()
        with tempfile.TemporaryDirectory(prefix="real-handoff-") as tmp:
            real_scripts = Path(tmp) / "scripts"
            shutil.copytree(base.SKILL / "scripts", real_scripts, ignore=shutil.ignore_patterns("__pycache__"))
            shutil.copy2(self.scripts / "engine.txt", real_scripts / "engine.txt")
            for engine in ("ts", "hybrid"):
                with self.subTest("real orch.py hands off", AO_ENGINE=engine):
                    res = subprocess.run(
                        [sys.executable, real_scripts / "orch.py", "discover"],
                        env=self.env | {"AO_ENGINE": engine},
                        cwd=self.root,
                        capture_output=True,
                        timeout=20,
                    )
                    self.assertEqual((res.returncode, res.stdout, res.stderr), (0, f"engine|released=|engine={engine}|discover\n".encode(), b""))
            with self.subTest("real orch.py empty AO_ENGINE stays in Python"):
                res = subprocess.run(
                    [sys.executable, real_scripts / "orch.py", "discover"],
                    env=self.env | {"AO_OFFLINE": "1"},
                    cwd=self.root,
                    capture_output=True,
                    timeout=20,
                )
                self.assertEqual(res.returncode, 2)
                self.assertIn(b"invalid choice: 'discover'", res.stderr)
        for name, shell in base.SHELLS.items():
            self.shell = [*shell, "-e"]
            with self.subTest(shell=name):
                chk = self.run_sh("check")
                self.assertEqual((chk.returncode, chk.stdout), (0, b"engine|released=1|engine=|check\n"))
                disc = self.run_sh("discover", _AO_RELEASED="1")
                self.assertEqual((disc.returncode, disc.stdout), (0, b"engine|released=|engine=|discover\n"))
                pin = self.run_sh("discover", AO_ENGINE="python")
                self.assertEqual((pin.returncode, pin.stdout, pin.stderr), (1, b"", ROW_PIN))
                for word in ("disc", "discoverfoo", "foo discover", "discover ", " discover"):
                    self.py_log.unlink(missing_ok=True)
                    other = self.run_sh(word)
                    self.assertEqual(other.returncode, 97, f"{word!r} should stay in Python")
                    self.assertEqual(self.py_log.read_text(), f"[{word!r}]\n")


if __name__ == "__main__":
    unittest.main()
