"""Runtime preferences are recognized before any command changes ownership."""

import os
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

from tests._isolation import PROCESS_HANG_TIMEOUT, isolate_module, run_orch
from tests._orch_test_support import ORCH, orch

setUpModule = isolate_module

_STATIC_IMPORT = re.compile(r"""^(?:import|export)\s+(?!type\b)[^;"']*?(?:\bfrom\s+)?["'](\.[^"']+\.ts)["']""", re.M)


def _static_imports(source: Path, entry: str) -> set[str]:
    """Files under source that Node loads before entry runs."""
    seen, queue = {entry}, [entry]
    while queue:
        parent = (source / queue.pop()).resolve()
        for spec in _STATIC_IMPORT.findall(parent.read_text(encoding="utf-8")):
            name = (parent.parent / spec).resolve().relative_to(source.resolve()).as_posix()
            if name not in seen:
                seen.add(name)
                queue.append(name)
    return seen


class EngineSettings(TestCase):
    def check(self, settings="", **overrides):
        home = Path.home()
        argv = ["check"]
        if settings:
            assets = home / "runtime.yaml"
            assets.write_text("preferences:\n  runtime:\n    " + settings + "\n", encoding="utf-8")
            argv.extend(["--assets", str(assets)])
        return self.run_check(argv, overrides)

    def run_check(self, argv, overrides):
        env = {k: v for k, v in os.environ.items() if k not in ("AO_ENGINE", "AO_NATIVE", "AO_PYTHON_CLI")}
        return run_orch(orch, ORCH, argv, Path.home(), {**env, **overrides})

    def test_a_harness_engine_choice_does_not_reach_the_tests(self):
        probe = "import os, tests; print(sorted({'AO_ENGINE', 'AO_NATIVE'} & set(os.environ)))"
        done = subprocess.run([sys.executable, "-c", probe], cwd=Path(__file__).resolve().parent.parent,
                              env={**os.environ, "AO_ENGINE": "hybrid", "AO_NATIVE": "1"},
                              capture_output=True, text=True)
        self.assertEqual(done.stdout, "[]\n", done.stderr)

    def test_python_pin_without_conflict(self):
        for override in ("", "python"):
            status, output = self.check("engine: python\n    native: true", AO_ENGINE=override)
            self.assertEqual(status, 0, output)
            self.assertNotIn("action:", output)

    def test_explicit_python_wins_disagreements(self):
        for pin, override, winner in (("python", "hybrid", "python"), ("python", "ts", "python"),
                                      ("hybrid", "python", "python"), ("ts", "python", "python"),
                                      ("hybrid", "ts", "ts"), ("ts", "hybrid", "hybrid")):
            with self.subTest(pin=pin, override=override), patch.object(
                orch._check_module, "source_available", return_value=True
            ) as probe:
                status, output = self.check(f"engine: {pin}", AO_ENGINE=override)
                self.assertEqual(status, 0, output)
                self.assertTrue(output.startswith("ok:"), output)
                self.assertEqual(output.count("action:"), 1, output)
                action = output.splitlines()[-1]
                for part in (f"AO_ENGINE={override}", f"preferences.runtime.engine={pin}",
                             f"using {winner}", "unset AO_ENGINE"):
                    self.assertIn(part, action)
                probe.assert_not_called()
                self.assertNotIn("hook", action)

    def test_follow_runtime_actions_keeps_host_pin(self):
        for pin, available in (("ts", True), ("hybrid", False)):
            with self.subTest(pin=pin), patch.object(orch._check_module, "source_available", return_value=available):
                settings = f"engine: {pin}"
                env = {"AO_ENGINE": "python"}
                status, text = self.check(settings, **env)
                self.assertEqual(status, 0)
                self.assertEqual(text.count("action:"), 1)
                self.assertNotIn("Set preferences.runtime.engine", text)
                self.assertIn("unset AO_ENGINE", text)
                env.pop(text.split("unset ")[1].split()[0])
                assets = Path.home() / "runtime.yaml"
                original = assets.read_bytes()

                argv = ["check", "--assets", str(assets)]
                status, text = self.run_check(argv, env)
                self.assertEqual(status, 0)
                self.assertNotIn("action:", text)
                self.assertEqual(text.count("note:"), 1)
                self.assertNotIn("Set AO_ENGINE=python", text)
                if available:
                    self.assertIn("AO_ENGINE=python", text)
                    self.assertIn("only on the hook command", text)
                    hook = {**env, "AO_ENGINE": "python"}
                    self.assertIn("using python", self.run_check(argv, hook)[1])
                    self.assertEqual(self.run_check(argv, env), (0, text))
                else:
                    self.assertIn("scripts/worktree-setup.sh", text)
                    with patch.object(orch._check_module, "source_available", return_value=True):
                        self.assertNotIn("action:", self.run_check(argv, env)[1])
                self.assertEqual(assets.read_bytes(), original)

    def test_native_rollback_both_directions(self):
        for pin, override in (("false", "1"), ("true", "0")):
            with self.subTest(pin=pin):
                status, text = self.check(f"native: {pin}", AO_NATIVE=override)
                self.assertEqual(status, 0)
                self.assertEqual(text.count("action:"), 1)
                for part in (f"AO_NATIVE={override}", f"preferences.runtime.native={pin}",
                             "using native=false", "unset AO_NATIVE"):
                    self.assertIn(part, text)
        for pin, override in (("true", "1"), ("false", "0"), ("true", ""), ("false", "")):
            self.assertNotIn("action:", self.check(f"native: {pin}", AO_NATIVE=override)[1])
        self.assertNotIn("action:", self.check(AO_NATIVE="0")[1])

    def test_combined_conflict_only_repairs_environment(self):
        status, text = self.check("engine: hybrid\n    native: false", AO_ENGINE="ts", AO_NATIVE="1")
        self.assertEqual(status, 0)
        self.assertEqual(text.count("action:"), 1)
        self.assertIn("unset AO_ENGINE", text)
        self.assertIn("unset AO_NATIVE", text)
        self.assertNotIn("AO_ENGINE=python", text)

    def test_bad_values_have_specific_repairs_even_under_override(self):
        for setting, repair in (("engine: auto", "preferences.runtime.engine to python"),
                                ("native: 1", "preferences.runtime.native to true"),
                                ("engine: null", "preferences.runtime.engine to python")):
            status, output = self.check(setting, AO_ENGINE="python")
            self.assertEqual(status, 1)
            self.assertIn(repair, output)
        for key in ("AO_ENGINE", "AO_NATIVE"):
            status, output = self.check(**{key: "typo"})
            self.assertEqual(status, 1)
            self.assertIn(f"action: unset {key}", output)

    def test_daemon_preferences_name_the_repair(self):
        assets = Path.home() / "daemon.yaml"
        for key, values, repair in (
            ("mode", ("true", "banana", "null"), "off, auto or on"),
            ("group_commit_ms", ("-1", "abc", "true", "26", "null"), "an integer from 0 to 25"),
            ("durability", ("true", "yes", "null", "1"), "off or on"),
            ("event_capacity", ("0", "abc", "true", "65537", "null"), "an integer from 1 to 65536"),
            ("http_port", ("-1", "abc", "true", "65536"), "null or an integer from 0 to 65535"),
            ("idle_exit_seconds", ("-5", "abc", "true", "2147484"), "an integer from 1 to 2147483"),
        ):
            for value in values:
                settings = {"runtime": {"engine": "hybrid"}, "daemon": {key: value}}
                with patch.dict(os.environ, AO_ENGINE="", AO_NATIVE=""):
                    selected = orch._check_module.runtime_settings(orch, {"preferences": settings})
                    self.assertEqual(selected[:3], ("hybrid", True, None))
                assets.write_text(f"preferences:\n  runtime:\n    engine: hybrid\n  daemon:\n    {key}: {value}\n",
                                  encoding="utf-8")
                status, output = self.run_check(["check", "--assets", str(assets)], {})
                self.assertEqual(status, 1, output)
                self.assertIn(f"set preferences.daemon.{key} to {repair}", output)

    def test_tick_sources_match_the_engine_parser(self):
        assets = Path.home() / "tick.yaml"
        for value, ok in (("llm", True), ("local", True), ("auto", True), ("null", True), ("[local, llm]", True),
                          ("fast", False), ("[]", False), ("[llm, hooks]", False), ("true", False)):
            assets.write_text(f"preferences:\n  tick:\n    sources: {value}\n", encoding="utf-8")
            status, output = self.run_check(["check", "--assets", str(assets)], {})
            repair = "set preferences.tick.sources to llm, local, auto, or a list of llm and local"
            self.assertEqual((status, repair in output), (0, False) if ok else (1, True), f"{value}: {output}")

    def test_timer_minutes_match_the_engine_bounds(self):
        assets = Path.home() / "timer.yaml"
        for value, ok in (("2", True), ("60", True), ("null", True), ("1", False), ("61", False), ("2.5", False),
                          ('"5"', False), ("true", False)):
            assets.write_text(f"preferences:\n  tick:\n    timer_minutes: {value}\n", encoding="utf-8")
            status, output = self.run_check(["check", "--assets", str(assets)], {})
            repair = "set preferences.tick.timer_minutes to an integer from 2 to 60"
            self.assertEqual((status, repair in output), (0, False) if ok else (1, True), f"{value}: {output}")

    def test_outbox_max_bytes_is_a_known_integer_of_at_least_4096(self):
        assets = Path.home() / "outbox.yaml"
        for value, ok in (("1048576", True), ("4096", True), ("null", True), ("4095", False), ("100", False),
                          ("0", False), ("-1", False), ('"4096"', False), ("true", False)):
            assets.write_text(f"preferences:\n  tick:\n    outbox_max_bytes: {value}\n", encoding="utf-8")
            status, output = self.run_check(["check", "--assets", str(assets)], {})
            self.assertEqual((status, "tick.outbox_max_bytes" in output), (0, False) if ok else (1, True), f"{value}: {output}")

    def test_fleet_supervisor_keys_are_known_and_bounded(self):
        assets = Path.home() / "fleet.yaml"
        cases = (
            ("supervisor", "off", True), ("supervisor", "on", True), ("supervisor", "null", True),
            ("supervisor", "maybe", False), ("supervisor", "true", False),
            ("supervisor_plans_dirs", "[~/plans, /srv/plans]", True), ("supervisor_plans_dirs", "null", True),
            ("supervisor_plans_dirs", "[]", False), ("supervisor_plans_dirs", "[relative]", False),
            ("supervisor_plans_dirs", "/srv/plans", False), ("supervisor_plans_dirs", "[3]", False),
            ("supervisor_plans_dirs", "[" + ", ".join(f"/srv/p{i}" for i in range(64)) + "]", True),
            ("supervisor_plans_dirs", "[" + ", ".join(f"/srv/p{i}" for i in range(65)) + "]", False),
            ("exception_digest_top_k", "1", True), ("exception_digest_top_k", "50", True),
            ("exception_digest_top_k", "0", False), ("exception_digest_top_k", "51", False),
            ("exception_digest_top_k", '"20"', False), ("exception_digest_top_k", "true", False),
            ("exception_digest_max_tokens", "500", True), ("exception_digest_max_tokens", "4000", True),
            ("exception_digest_max_tokens", "499", False), ("exception_digest_max_tokens", "4001", False),
        )
        for key, value, ok in cases:
            assets.write_text(f"preferences:\n  fleet:\n    {key}: {value}\n", encoding="utf-8")
            status, output = self.run_check(["check", "--assets", str(assets)], {})
            self.assertEqual((status, f"fleet.{key}" in output), (0, False) if ok else (1, True), f"{key}={value}: {output}")

    def test_launcher_run_prints_no_runtime_note(self):
        with patch.object(orch._check_module, "source_available", return_value=False):
            for override in ("hybrid", "ts"):
                status, output = self.check(AO_ENGINE=override, AO_PYTHON_CLI="/skill/scripts/orch.py")
                self.assertEqual(status, 0, output)
                self.assertNotIn("note:", output)

    def test_missing_runtime_warns_once_and_keeps_python(self):
        for settings, env in (("engine: hybrid", {}), ("", {"AO_ENGINE": "ts"})):
            with patch.object(orch._check_module, "source_available", return_value=False):
                status, output = self.check(settings, **env)
            self.assertEqual(status, 0, output)
            self.assertNotIn("action:", output)
            self.assertIn("scripts/worktree-setup.sh", output)
            self.assertTrue(output.startswith("ok:"), output)
            self.assertTrue(output.splitlines()[-1].startswith("note:"), output)

    def test_empty_environment_inherits_and_absent_pin_allows_override(self):
        with patch.object(orch._check_module, "source_available", return_value=False):
            for settings, override in (("engine: hybrid", ""), ("", "hybrid")):
                status, output = self.check(settings, AO_ENGINE=override, AO_NATIVE="")
                self.assertEqual(status, 0, output)
                self.assertIn("scripts/worktree-setup.sh", output)
                self.assertNotIn("unset AO_ENGINE", output)

    def test_source_only_ts_warns_about_hooks(self):
        with patch.object(orch._check_module, "source_available", return_value=True):
            status, output = self.check("engine: ts", AO_NATIVE="0")
        self.assertEqual(status, 0, output)
        self.assertNotIn("action:", output)
        self.assertIn("note: Node source hooks", output)
        self.assertIn("hook", output)
        self.assertIn("AO_ENGINE=python", output)

    def test_development_runtime_requires_source_and_node_26(self):
        root = Path.home()
        scripts = root / "skills/agent-orchestration/scripts"
        scripts.mkdir(parents=True, exist_ok=True)
        with patch.object(orch._check_module, "__file__", str(scripts / "orch_check.py")):
            self.assertFalse(orch._check_module.source_available())
            source = root / "engine/src"
            names = dict.fromkeys((*orch._check_module.ENGINE_CLI_SOURCES, "rpc-wire.ts"))
            sources = [source / name for name in names]
            (root / ".nvmrc").write_text("26.15.0")
            for dependency in sources:
                dependency.parent.mkdir(parents=True, exist_ok=True)
                dependency.touch()
            self.assertFalse(orch._check_module.source_available())
            node = root / "engine/node_modules/.bin/node"
            node.parent.mkdir(parents=True)
            package = node.parent.parent / "node"
            binary = package / "bin/node"
            binary.parent.mkdir(parents=True)
            binary.touch(mode=0o755)
            node.symlink_to(binary)
            self.assertFalse(orch._check_module.source_available())
            for version, expected in (("24.17.0", False), ("26.14.0", False), ("unknown", False), ("26.15.0", True)):
                metadata = {"name": "node", "version": version}
                (package / "package.json").write_text(json.dumps(metadata), encoding="utf-8")
                self.assertEqual(orch._check_module.source_available(), expected)
            for dependency in sources:
                with self.subTest(missing=dependency.relative_to(source)):
                    dependency.unlink()
                    self.assertFalse(orch._check_module.source_available())
                    dependency.touch()
            binary.chmod(0o644)
            self.assertFalse(orch._check_module.source_available())

    def test_cli_starts_with_only_the_declared_sources(self):
        engine = Path(ORCH).resolve().parents[3] / "engine"
        node = engine / "node_modules/.bin/node"
        if not node.is_file():
            self.skipTest("pinned engine Node is unavailable")
        checkout = Path.home() / "source-probe"
        checkout.mkdir()
        shutil.copyfile(engine / "package.json", checkout / "package.json")
        closure = _static_imports(engine / "src", "cli.ts")
        self.assertLessEqual(set(orch._check_module.ENGINE_CLI_SOURCES), closure)
        for name in closure:
            target = checkout / "src" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(engine / "src" / name, target)
        result = subprocess.run(
            [str(node), str(checkout / "src/cli.ts"), "hook", "--help"],
            capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_only_private_typescript_routes(self):
        dispatcher = orch._sibling_module("orch_command_dispatcher")
        self.assertEqual(dispatcher.TS_QUERIES, {"_review_summary"})
        self.assertLessEqual(dispatcher.TS_QUERIES, dispatcher._READ_ONLY)
