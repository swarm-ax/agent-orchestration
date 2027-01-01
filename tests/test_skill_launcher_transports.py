"""Launcher routing for NODE_ONLY transports (daemon, mcp, pipe, --rpc, --rpc-worker)."""

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from tests import test_skill_launcher_node as node_base
from tests._isolation import PROCESS_HANG_TIMEOUT

REPO_ROOT = Path(__file__).resolve().parents[1]
COMMANDS = ("daemon", "mcp", "pipe", "--rpc", "--rpc-worker")


class NodeOnlyTransports(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="ao-transports-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.home = self.tmp / "home"
        self.cache = self.tmp / "cache"
        self.skill = self.tmp / "skill"
        self.scripts = self.skill / "scripts"
        self.bin = self.tmp / "bin"
        self.work = self.tmp / "work"
        for d in (self.home, self.cache, self.scripts, self.bin, self.work):
            d.mkdir(parents=True)
        src = REPO_ROOT / "skills/agent-orchestration/scripts"
        for name in ("orch", "orch-launcher.sh"):
            dst = self.scripts / name
            shutil.copy2(src / name, dst)
            dst.chmod(0o755)
        (self.skill / "SKILL.md").write_text('---\nmetadata:\n  version: "0.99.0"\n---\n')
        for tool in (
            "sh",
            "dirname",
            "readlink",
            "uname",
            "stat",
            "cat",
            "grep",
            "sed",
            "date",
            "id",
            "find",
            "wc",
            "busybox",
            "sha256sum",
            "shasum",
        ):
            found = shutil.which(tool)
            if found:
                (self.bin / tool).symlink_to(found)

    def _put_bundle(self):
        b = self.scripts / "engine.mjs"
        b.write_text(node_base.FAKE_BUNDLE)
        b.chmod(0o755)

    def _put_node(self, version="v26.15.0"):
        n = self.bin / "node"
        if n.exists() or n.is_symlink():
            n.unlink()
        n.write_text(node_base.FAKE_NODE.replace("${FAKE_NODE_VERSION:-v26.15.0}", version))
        n.chmod(0o755)

    def _put_python(self):
        py_script = self.scripts / "orch.py"
        py_script.write_text("# stub\n")
        py = self.bin / "python3"
        if py.exists() or py.is_symlink():
            py.unlink()
        py.write_text('#!/bin/sh\nprintf "python:%s\\n" "$*"\nexit 0\n')
        py.chmod(0o755)

    def _run(self, *args, extra_env=None):
        env = {
            "HOME": str(self.home),
            "PATH": str(self.bin),
            "AO_BIN_CACHE_DIR": str(self.cache),
            "AO_ENGINE_FINGERPRINT": "0",
            "AO_OFFLINE": "1",
        }
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            ["sh", str(self.scripts / "orch"), *args],
            cwd=self.work,
            env=env,
            capture_output=True,
            text=True,
            timeout=PROCESS_HANG_TIMEOUT,
        )

    def test_node26_bundle_serves_all_transports_without_python(self):
        self._put_bundle()
        self._put_node("v26.15.0")
        for cmd in COMMANDS:
            res = self._run(cmd, "--flag")
            self.assertEqual(res.returncode, 0, f"{cmd}: {res.stderr}")
            self.assertIn(f"bundle:{cmd} --flag|reason=node_only|", res.stdout)
            self.assertEqual(res.stderr, "")
        self.assertEqual(list(self.home.iterdir()), [])
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_python_rollback_routes_to_python_when_allowed(self):
        self._put_bundle()
        self._put_node("v26.15.0")
        self._put_python()
        for cmd in COMMANDS:
            res = self._run(cmd, "--x", extra_env={"AO_ENGINE": "python"})
            self.assertEqual(res.returncode, 0, f"{cmd}: {res.stderr}")
            self.assertEqual(res.stdout.strip(), f"python:{self.scripts / 'orch.py'} {cmd} --x")

    def test_python_pin_refused_with_allow_python_zero_or_no_python(self):
        self._put_bundle()
        self._put_node("v26.15.0")
        self._put_python()
        for cmd in COMMANDS:
            res = self._run(cmd, extra_env={"AO_ENGINE": "python", "AO_ALLOW_PYTHON": "0"})
            self.assertEqual(res.returncode, 1, cmd)
            self.assertIn("error:", res.stderr)
            self.assertIn("action:", res.stderr)
            self.assertEqual(res.stdout, "")
        (self.bin / "python3").unlink()
        for cmd in COMMANDS:
            res = self._run(cmd, extra_env={"AO_ENGINE": "python"})
            self.assertEqual(res.returncode, 1, cmd)
            self.assertIn("error:", res.stderr)
            self.assertIn("action:", res.stderr)
            self.assertEqual(res.stdout, "")
        self.assertEqual(list(self.home.iterdir()), [])

    def test_no_node26_names_what_is_missing_instead_of_asking_python(self):
        self._put_bundle()
        self._put_node("v22.14.0")
        self._put_python()
        for engine in ("", "ts", "hybrid"):
            extra = {"AO_ENGINE": engine} if engine else {}
            for cmd in COMMANDS:
                res = self._run(cmd, extra_env=extra)
                if cmd == "--rpc":
                    self.assertNotIn("requires Node 26+ and", res.stderr)
                    continue
                self.assertEqual(res.returncode, 1, f"{engine}/{cmd}: {res.stdout}")
                self.assertIn("requires Node 26+", res.stderr)
                self.assertIn("AO_NODE", res.stderr)
                self.assertEqual(res.stdout, "")
        (self.scripts / "engine.mjs").unlink()
        res = self._run("mcp")
        self.assertIn("Node bundle (not found)", res.stderr)
        self.assertIn('orch" install', res.stderr)

    def test_rpc_without_node26_still_reaches_the_native_engine(self):
        self._put_bundle()
        self._put_node("v22.14.0")
        self._put_python()
        native = self.tmp / "native" / "orch"
        native.parent.mkdir()
        native.write_text('#!/bin/sh\nprintf "native:%s\\n" "$*"\n')
        native.chmod(0o755)
        for engine in ("ts", "hybrid"):
            res = self._run("--rpc", extra_env={"AO_ENGINE": engine, "AO_BIN_PATH": str(native)})
            self.assertEqual(res.returncode, 0, f"{engine}: {res.stderr}")
            self.assertEqual(res.stdout.strip(), "native:--rpc")
            res = self._run(
                "--rpc",
                extra_env={"AO_ENGINE": engine, "AO_BIN_PATH": str(native), "AO_ALLOW_PYTHON": "0"},
            )
            self.assertEqual(res.stdout.strip(), "native:--rpc", f"{engine}: {res.stderr}")

    def test_no_node26_refuses_with_allow_python_zero_or_without_python(self):
        self._put_bundle()
        self._put_node("v22.14.0")
        self._put_python()
        for cmd in COMMANDS:
            res = self._run(cmd, extra_env={"AO_ALLOW_PYTHON": "0"})
            self.assertEqual(res.returncode, 1, cmd)
            self.assertIn("Node 26+", res.stderr)
            self.assertIn("AO_NODE", res.stderr)
            self.assertEqual(res.stdout, "")
        (self.bin / "python3").unlink()
        for cmd in COMMANDS:
            res = self._run(cmd)
            self.assertEqual(res.returncode, 1, cmd)
            self.assertIn("Node 26+", res.stderr)
            self.assertIn("AO_NODE", res.stderr)
            self.assertEqual(res.stdout, "")
        self.assertEqual(list(self.home.iterdir()), [])

    def test_hybrid_with_node26_runs_bundle_and_is_never_refused(self):
        self._put_bundle()
        self._put_node("v26.15.0")
        for allow in ("", "0"):
            extra = {"AO_ENGINE": "hybrid"}
            if allow:
                extra["AO_ALLOW_PYTHON"] = allow
            for cmd in COMMANDS:
                res = self._run(cmd, extra_env=extra)
                self.assertEqual(res.returncode, 0, f"{allow}/{cmd}: {res.stderr}")
                self.assertIn(f"bundle:{cmd}|reason=node_only|", res.stdout)

    def test_unknown_engine_fails_closed_without_writes(self):
        self._put_bundle()
        self._put_node("v26.15.0")
        self._put_python()
        res = self._run("daemon", extra_env={"AO_ENGINE": "bogus"})
        self.assertEqual(res.returncode, 1)
        self.assertIn("unknown AO_ENGINE=bogus", res.stderr)
        self.assertIn("action:", res.stderr)
        self.assertEqual(res.stdout, "")
        self.assertEqual(list(self.home.iterdir()), [])

    def test_assets_python_pin_routes_or_refuses(self):
        self._put_bundle()
        self._put_node("v26.15.0")
        self._put_python()
        assets = self.tmp / "assets.yaml"
        assets.write_text("preferences:\n  runtime:\n    engine: python\n")
        res = self._run("mcp", extra_env={"AGENT_ORCHESTRATION_ASSETS": str(assets)})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), f"python:{self.scripts / 'orch.py'} mcp")
        refused = self._run(
            "mcp",
            extra_env={"AGENT_ORCHESTRATION_ASSETS": str(assets), "AO_ALLOW_PYTHON": "0"},
        )
        self.assertEqual(refused.returncode, 1)
        self.assertIn("AO_ALLOW_PYTHON=0", refused.stderr)
        self.assertIn("action:", refused.stderr)

    def test_checkout_cli_used_when_no_bundle(self):
        repo = self.tmp / "repo"
        skill = repo / "skills/agent-orchestration"
        scripts = skill / "scripts"
        engine_src = repo / "engine/src"
        scripts.mkdir(parents=True)
        engine_src.mkdir(parents=True)
        src = REPO_ROOT / "skills/agent-orchestration/scripts"
        for name in ("orch", "orch-launcher.sh"):
            dst = scripts / name
            shutil.copy2(src / name, dst)
            dst.chmod(0o755)
        (skill / "SKILL.md").write_text('---\nmetadata:\n  version: "0.99.0"\n---\n')
        cli = engine_src / "cli.ts"
        cli.write_text(node_base.FAKE_BUNDLE)
        cli.chmod(0o755)
        self._put_node("v26.15.0")
        res = subprocess.run(
            ["sh", str(scripts / "orch"), "pipe", "--dry-run"],
            cwd=self.work,
            env={
                "HOME": str(self.home),
                "PATH": str(self.bin),
                "AO_BIN_CACHE_DIR": str(self.cache),
                "AO_ENGINE_FINGERPRINT": "0",
                "AO_OFFLINE": "1",
            },
            capture_output=True,
            text=True,
            timeout=PROCESS_HANG_TIMEOUT,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("bundle:pipe --dry-run|reason=node_only|", res.stdout)


if __name__ == "__main__":
    unittest.main()
