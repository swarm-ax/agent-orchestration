"""Released commands in `orch-launcher.sh` route to the engine by default without exporting `AO_ENGINE` (#618)."""

import hashlib
import re
import shutil
import subprocess
import sys
import unittest

from tests import test_skill_launcher as base


class ReleasedCommands(unittest.TestCase):
    def setUp(self):
        base.Launcher.setUp(self)
        shutil.copy(base.SKILL / "catalog.yaml", self.root / "catalog.yaml")
        (self.root / "assets").mkdir(exist_ok=True)
        shutil.copy(base.SKILL / "assets/assets.example.yaml", self.root / "assets/assets.example.yaml")
        self.payload.write_text(
            '#!/bin/sh\n[ "$1" != --self-check ] || exit 0\n'
            'printf "engine|released=%s|engine=%s|%s\\n" "${_AO_RELEASED:-}" "${AO_ENGINE:-}" "$*"\n'
        )
        sha = hashlib.sha256(self.payload.read_bytes()).hexdigest()
        self.final = self.cache / "1.2.3" / f"{base.TARGET}-{sha[:12]}" / "orch"
        (self.scripts / "engine.txt").write_text(f"1.2.3 {base.TARGET} {sha}\n")
        self.assertEqual(base.Launcher.call(self, "install").returncode, 0)
        self.clean_env = {k: v for k, v in self.env.items() if k != "AO_ENGINE"}

    def call(self, *args, **env):
        return subprocess.run(
            [*self.shell, self.launcher, *args],
            env=self.clean_env | env,
            cwd=self.root,
            capture_output=True,
            timeout=20,
        )

    def test_released_commands_set_signal_without_exporting_ao_engine(self):
        for name, shell in base.SHELLS.items():
            self.shell = shell
            for argv in (
                ["check", "--full"],
                ["item", "p", "i-1"],
                ["log", "--event", "select"],
                ["snapshot", "--from", "t3", "page.json", "--out", "snapshot.json"],
                ["select", "--help"],
                ["scope", "--base", "main"],
                ["review-round", "--self", "--ref", "item-7", "--run-id", "pass-1"],
            ):
                with self.subTest(shell=name, argv=argv):
                    result = self.call(*argv)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(
                        result.stdout, f"engine|released=1|engine=|{' '.join(argv)}\n".encode()
                    )

    def test_worktrees_is_engine_only_and_every_failure_deletes_nothing(self):
        (self.scripts / "orch.py").write_text("import sys\nsys.exit(97)\n")
        for name, shell in base.SHELLS.items():
            self.shell = shell
            for argv in (["worktrees"], ["worktrees", "--retire"], ["worktrees", "ownership"]):
                with self.subTest(shell=name, argv=argv):
                    result = self.call(*argv)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout, f"engine|released=|engine=|{' '.join(argv)}\n".encode())
            for env, cause, action in (
                ({"AO_ENGINE": "python"}, "disabled by python pin", "remove the python pin"),
                (
                    {"AO_NATIVE": "0"},
                    "no native engine or Node 26 bundle can run it here",
                    "unset AO_NATIVE and enable the native engine or install the Node 26 bundle",
                ),
            ):
                with self.subTest(shell=name, env=env):
                    result = self.call("worktrees", "--retire", **env)
                    self.assertEqual((result.returncode, result.stdout), (1, b""), result.stderr)
                    self.assertEqual(
                        result.stderr.decode(),
                        f"note: worktrees requires the TypeScript engine ({cause}); "
                        f"0 worktrees were deleted\naction: {action} and rerun\n",
                    )
        self.final.unlink()
        self.final.with_name("orch.verified").unlink()
        for name, shell in base.SHELLS.items():
            self.shell = shell
            for env, cause in (
                ({}, "not installed"),
                ({"AO_NATIVE": "require"}, "AO_NATIVE=require needs a verified engine"),
            ):
                with self.subTest(shell=name, cause=cause):
                    result = self.call("worktrees", "--retire", AO_ENGINE_INSTALL="off", **env)
                    self.assertEqual((result.returncode, result.stdout), (1, b""), result.stderr)
                    self.assertIn(f"({cause}); 0 worktrees were deleted\n".encode(), result.stderr)
                    self.assertIn(f'run sh "{self.scripts}/orch" install and rerun\n'.encode(), result.stderr)

    def test_worktrees_tells_a_corrupt_signed_cache_from_a_missing_one(self):
        (self.scripts / "orch.py").write_text("import sys\nsys.exit(97)\n")
        (self.scripts / "engine.txt").unlink()
        skill = self.scripts.parent
        (skill / "SKILL.md").write_text('---\nmetadata:\n  version: "1.2.3"\n---\n')
        identity = hashlib.sha256(b"1.2.3\n").hexdigest()
        sha = hashlib.sha256(self.payload.read_bytes()).hexdigest()
        (self.cache / f"identity-{identity}").write_text(f"1.2.3 {base.TARGET} {sha} {'a' * 64}\n")
        for name, shell in base.SHELLS.items():
            self.shell = shell
            with self.subTest(shell=name, cache="corrupt"):
                (self.final.parent / "orch.verified").write_text("not the marker\n")
                for env in ({}, {"AO_NATIVE": "require"}):
                    result = self.call("worktrees", "--retire", AO_ENGINE_INSTALL="off", **env)
                    self.assertEqual((result.returncode, result.stdout), (1, b""), result.stderr)
                    self.assertIn(b"(invalid engine marker); 0 worktrees were deleted\n", result.stderr)
        self.final.unlink()
        for name, shell in base.SHELLS.items():
            self.shell = shell
            with self.subTest(shell=name, cache="missing"):
                result = self.call("worktrees", "--retire", AO_ENGINE_INSTALL="off")
                self.assertIn(b"(not installed); 0 worktrees were deleted\n", result.stderr)

    def test_commands_off_list_and_inherited_signal_stay_in_python(self):
        probe_py = self.scripts / "orch.py"
        probe_py.write_text(
            'import os, sys\nprint(f"python|released={os.environ.get(\'_AO_RELEASED\', \'\')}|{sys.argv[1:]}")\n'
        )
        for name, shell in base.SHELLS.items():
            self.shell = shell
            for argv in (["history"], ["board"], ["tick"], ["dispatch-check"], []):
                for extra in ({}, {"_AO_RELEASED": "1"}):
                    with self.subTest(shell=name, argv=argv, extra=extra):
                        result = self.call(*argv, **extra)
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(result.stdout, f"python|released=|{argv}\n".encode())

    def test_ao_engine_python_and_native_zero_override_released_commands(self):
        probe_py = self.scripts / "orch.py"
        probe_py.write_text(
            'import os, sys\nprint(f"python|released={os.environ.get(\'_AO_RELEASED\', \'\')}|{sys.argv[1:]}")\n'
        )
        for command in ("check", "item", "log", "snapshot", "select", "scope", "review-round"):
            for extra in (
                {"AO_ENGINE": "python"},
                {"AO_ENGINE": "python", "_AO_RELEASED": "1"},
                {"AO_NATIVE": "0"},
                {"AO_NATIVE": "0", "_AO_RELEASED": "1"},
            ):
                with self.subTest(command=command, extra=extra):
                    result = self.call(command, **extra)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout, f"python|released=|['{command}']\n".encode())

    def test_no_binary_offline_answers_via_python_with_same_output(self):
        self.final.unlink()
        self.final.with_name("orch.verified").unlink()
        assets = self.root / "assets.yaml"
        assets.write_text("version: 1\n", encoding="utf-8")
        expected = subprocess.run(
            [sys.executable, self.scripts / "orch.py", "check", "--assets", assets],
            env=self.clean_env | {"AO_OFFLINE": "1", "_AO_HANDED_OFF": "1"},
            cwd=self.root,
            capture_output=True,
            timeout=20,
        )
        actual = self.call("check", "--assets", assets, AO_OFFLINE="1")
        self.assertEqual(
            (actual.returncode, actual.stdout, actual.stderr),
            (expected.returncode, expected.stdout, expected.stderr),
        )
        self.assertIn(b"ok: catalog and assets valid", actual.stdout)

    def test_deleting_commands_from_released_rolls_back_and_guards_empty_argv(self):
        probe_py = self.scripts / "orch.py"
        probe_py.write_text(
            'import os, sys\nprint(f"python|released={os.environ.get(\'_AO_RELEASED\', \'\')}|{sys.argv[1:]}")\n'
        )
        launcher_sh = self.scripts / "orch-launcher.sh"
        original = launcher_sh.read_text(encoding="utf-8")
        launcher_sh.write_text(
            re.sub(r"(?m)^RELEASED=.*$", "RELEASED='check'", original),
            encoding="utf-8",
        )
        for command in ("item", "log", "snapshot", "select", "scope", "review-round"):
            with self.subTest("single rollback", command=command):
                result = self.call(command)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, f"python|released=|['{command}']\n".encode())
        self.assertEqual(self.call("check").stdout, b"engine|released=1|engine=|check\n")
        launcher_sh.write_text(
            re.sub(r"(?m)^RELEASED=.*$", "RELEASED=''", original),
            encoding="utf-8",
        )
        for name, shell in base.SHELLS.items():
            self.shell = shell
            for argv in (
                ["check"],
                ["item"],
                ["log"],
                ["snapshot"],
                ["select"],
                ["scope"],
                ["review-round"],
                ["dispatch-check"],
                [],
            ):
                with self.subTest(shell=name, argv=argv):
                    result = self.call(*argv)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout, f"python|released=|{argv}\n".encode())

    def test_direct_orch_py_hands_off_released_commands_but_keeps_unreleased_in_python(self):
        (self.scripts / "orch_core.py").write_text("import sys\ndef main():\n    print('py', *sys.argv[1:])\n    return 0\n")
        for command in ("check", "item", "log", "snapshot", "select", "scope", "review-round"):
            with self.subTest("released direct", command=command):
                direct = subprocess.run(
                    [sys.executable, self.scripts / "orch.py", command, "--help"],
                    env=self.clean_env | {"AO_OFFLINE": "1"},
                    cwd=self.root,
                    capture_output=True,
                    timeout=20,
                )
                self.assertEqual(direct.returncode, 0, direct.stderr)
                self.assertEqual(
                    direct.stdout,
                    f"engine|released=1|engine=|{command} --help\n".encode(),
                )
        for command in ("tick", "history", "board"):
            with self.subTest("unreleased direct", command=command):
                direct_other = subprocess.run(
                    [sys.executable, self.scripts / "orch.py", command, "--help"],
                    env=self.clean_env | {"AO_OFFLINE": "1"},
                    cwd=self.root,
                    capture_output=True,
                    timeout=20,
                )
                self.assertEqual(direct_other.returncode, 0, direct_other.stderr)
                self.assertEqual(direct_other.stdout, f"py {command} --help\n".encode())

    def test_host_pin_to_python_downloads_nothing_and_prints_no_ao_engine_action(self):
        self.final.unlink()
        self.final.with_name("orch.verified").unlink()
        (self.root / "log").unlink(missing_ok=True)
        assets = self.root / ".config/agent-orchestration/assets.yaml"
        assets.parent.mkdir(parents=True, exist_ok=True)
        assets.write_text("version: 1\npreferences:\n  runtime:\n    engine: python\n", encoding="utf-8")
        result = self.call("check")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(b"ok: catalog and assets valid", result.stdout)
        self.assertNotIn(b"AO_ENGINE", result.stdout + result.stderr)
        self.assertNotIn(b"action:", result.stderr)
        self.assertFalse((self.root / "log").exists())

    def test_miss_on_unreadable_assets_or_ask_is_silent_without_ao_engine_but_unchanged_with_hybrid(self):
        (self.scripts / "orch_core.py").write_text("import sys\ndef main():\n    print('py', *sys.argv[1:])\n    return 0\n")
        self.final.unlink()
        self.final.with_name("orch.verified").unlink()
        assets = self.root / ".config/agent-orchestration/assets.yaml"
        assets.parent.mkdir(parents=True, exist_ok=True)
        cases = (
            ("quoted pin", 'version: 1\npreferences:\n  runtime:\n    engine: "python"\n', b"the launcher cannot read"),
            ("flow style", "version: 1\npreferences:\n  runtime: {engine: python}\n", b"the launcher cannot read"),
            ("model id with engine", "version: 1\nproviders:\n  - id: p\n    groups:\n      - name: g\n        models: [engine-a]\n", b"the launcher cannot read"),
            ("ask", "version: 1\npreferences:\n  runtime:\n    engine_install: ask\n", b"is ask; set it to auto"),
        )
        for label, text, expected in cases:
            with self.subTest(label=label):
                (self.root / "log").unlink(missing_ok=True)
                (self.final.parent / ".asked").unlink(missing_ok=True)
                assets.write_text(text, encoding="utf-8")
                via_launcher = self.call("check")
                self.assertEqual((via_launcher.returncode, via_launcher.stdout, via_launcher.stderr), (0, b"py check\n", b""))
                via_direct = subprocess.run(
                    [sys.executable, self.scripts / "orch.py", "check"],
                    env=self.clean_env,
                    cwd=self.root,
                    capture_output=True,
                    timeout=20,
                )
                self.assertEqual((via_direct.returncode, via_direct.stdout, via_direct.stderr), (0, b"py check\n", b""))
                self.assertFalse((self.root / "log").exists())
                self.assertFalse((self.final.parent / ".asked").exists())
                via_hybrid = self.call("check", AO_ENGINE="hybrid")
                self.assertEqual((via_hybrid.returncode, via_hybrid.stdout), (0, b"py check\n"))
                self.assertIn(b"action:", via_hybrid.stderr)
                self.assertIn(expected, via_hybrid.stderr)

    def test_unpublished_platform_is_silent_on_released_check_and_direct_handoff(self):
        (self.scripts / "orch_core.py").write_text("import sys\ndef main():\n    print('py', *sys.argv[1:])\n    return 0\n")
        uname = self.bin / "uname"
        for system, arch in (("Darwin", "x86_64"), ("Linux", "riscv64")):
            with self.subTest(system=system, arch=arch):
                uname.write_text(f"#!/bin/sh\necho {system} {arch}\n")
                uname.chmod(0o755)
                via_launcher = self.call("check")
                self.assertEqual((via_launcher.returncode, via_launcher.stdout, via_launcher.stderr), (0, b"py check\n", b""))
                via_direct = subprocess.run(
                    [sys.executable, self.scripts / "orch.py", "check"],
                    env=self.clean_env,
                    cwd=self.root,
                    capture_output=True,
                    timeout=20,
                )
                self.assertEqual((via_direct.returncode, via_direct.stdout, via_direct.stderr), (0, b"py check\n", b""))
                via_hybrid = self.call("check", AO_ENGINE="hybrid")
                self.assertEqual((via_hybrid.returncode, via_hybrid.stdout), (0, b"py check\n"))
                self.assertIn(b"no engine build", via_hybrid.stderr)


    def test_released_review_round_launcher_hands_land_forms_to_engine_for_python_fallback(self):
        probe_py = self.scripts / "orch.py"
        probe_py.write_text(
            'import os, sys\nprint(f"python|released={os.environ.get(\'_AO_RELEASED\', \'\')}|{sys.argv[1:]}")\n'
        )
        self.payload.write_text(
            '#!/bin/sh\n[ "$1" != --self-check ] || exit 0\n'
            'for arg in "$@"; do\n'
            '  case $arg in\n'
            '    --la|--lan|--land|--la=*|--lan=*|--land=*) exec python3 "${AO_PYTHON_CLI}" "$@" ;;\n'
            '  esac\n'
            'done\n'
            'printf "engine|released=%s|engine=%s|%s\\n" "${_AO_RELEASED:-}" "${AO_ENGINE:-}" "$*"\n'
        )
        sha = hashlib.sha256(self.payload.read_bytes()).hexdigest()
        (self.scripts / "engine.txt").write_text(f"1.2.3 {base.TARGET} {sha}\n")
        self.assertEqual(base.Launcher.call(self, "install").returncode, 0)
        for name, shell in base.SHELLS.items():
            self.shell = shell
            native = self.call("review-round", "--self", "--ref", "item-7", "--run-id", "pass-1")
            self.assertEqual(native.returncode, 0, native.stderr)
            self.assertEqual(
                native.stdout,
                b"engine|released=1|engine=|review-round --self --ref item-7 --run-id pass-1\n",
            )
            for flag in ("--la", "--lan", "--land", "--la=1", "--land=true"):
                argv = ["review-round", "--ref", "item-7", flag]
                with self.subTest(shell=name, flag=flag):
                    fb = self.call(*argv)
                    self.assertEqual(fb.returncode, 0, fb.stderr)
                    self.assertEqual(fb.stdout, f"python|released=1|{argv}\n".encode())


if __name__ == "__main__":
    unittest.main()
