"""`preferences.runtime.engine_install` and `AO_ENGINE_INSTALL` decide whether a launcher miss downloads."""

import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from tests import test_skill_launcher as base
from tests import test_skill_launcher_miss as miss
from tests._isolation import PROCESS_HANG_TIMEOUT

# Logs each grep the launcher runs, then runs the host's own.
GREP = """#!/bin/sh
echo grep >> "$HOME/grep.log"
exec /usr/bin/grep "$@"
"""
RUNTIME = "version: 1\npreferences:\n  runtime:\n"
PLAIN = RUNTIME + "    engine_install: auto\n"
# Each form the launcher cannot read, and the line `check` names.
UNREADABLE = {
    "double quotes": (RUNTIME + '    engine_install: "auto"\n', 4),
    "single quotes": (RUNTIME + "    engine_install: 'auto'\n", 4),
    "quoted key": (RUNTIME + '    "engine_install": auto\n', 4),
    "flow style": ("version: 1\npreferences:\n  runtime: {engine_install: auto}\n", 3),
    "flow style after another key": ("preferences:\n  runtime: {native: true, engine: hybrid}\n", 2),
    "anchor": ("x: &a auto\n" + RUNTIME + "    engine_install: *a\n", 5),
    "tab after the colon": (RUNTIME + "    engine_install:\tauto\n", 4),
    "tab indent": (RUNTIME + "\tengine_install: auto\n", 4),
    "a value after a comment": (RUNTIME + "    engine_install: # auto\n", 4),
    "a value on the next line": (RUNTIME + "    engine_install:\n      auto\n", 4),
    "two spaces": (RUNTIME + "    engine_install:  auto\n", 4),
    "space before the colon": (RUNTIME + "    engine_install : off\n", 4),
    "duplicate key": (PLAIN + "    engine_install: auto\n", 5),
    "duplicate engine": (RUNTIME + "    engine: hybrid\n    engine: ts\n", 5),
    "CRLF": (PLAIN.replace("\n", "\r\n"), 4),
    "another value": (RUNTIME + "    engine_install: always\n", 4),
    "quoted engine": (RUNTIME + '    engine: "hybrid"\n    engine_install: auto\n', 4),
    "the word in a value": (RUNTIME + "    note: the engine\n", 4),
}
# Python's str.splitlines() and the engine's port end a line at each of these; grep ends one only at \n.
SEPARATORS = {"CR": "\r", "VT": "\v", "FF": "\f", "FS": "\x1c", "GS": "\x1d", "RS": "\x1e", "NEL": "\x85", "LS": "\u2028", "PS": "\u2029"}
FLOW = "version: 1\npreferences:\n  runtime: "
# Each form in which the YAML readers find `engine_install: off`, and the line `check` names.
HIDDEN = {
    "CR line endings only": ("version: 1\rpreferences:\r  runtime:\r    engine_install: off\r", 1),
    "a question mark key": (FLOW + "{? engine_install: off}\n", 3),
    "an anchored key": (FLOW + "{&k engine_install: off}\n", 3),
    "a tagged key": (FLOW + "{!!str engine_install: off}\n", 3),
    "a no-break space in the indent": (RUNTIME + "    \u00a0engine_install: off\n", 4),
    "a quote before the comment": (FLOW + '{native: "b #", engine_install: off}\n', 3),
    "a line over 512 bytes": (RUNTIME + "    engine_install: off  # " + "x" * 486 + "\n", 4),
    **{f"{name} in a comment": (RUNTIME + f"    engine_install: auto  # c{sep}    engine_install: off\n", 4) for name, sep in SEPARATORS.items()},
    **{f"{name} in a comment line": (RUNTIME + f"    # c{sep}    engine_install: off\n", 4) for name, sep in SEPARATORS.items()},
}
LONG = RUNTIME + "    engine_install: off  # " + "x" * (1 << 20) + "\n"
ROW = (
    'Write engine_install and engine at most once each as a plain line such as "engine_install: auto", '
    "name them elsewhere only in comments with no quote before them, keep those lines printable ASCII within 512 bytes,"
)


class Setting(unittest.TestCase):
    """A miss downloads only for `auto`; every other setting, and any form it cannot read, keeps it quiet."""

    call, calls, pids, running = miss.MissPath.call, miss.MissPath.calls, miss.MissPath.pids, miss.MissPath.running
    settle, stop_background = miss.MissPath.settle, miss.MissPath.stop_background

    def setUp(self):
        miss.MissPath.setUp(self)
        (self.bin / "grep").write_text(GREP)
        (self.bin / "grep").chmod(0o755)
        self.assets = self.root / ".config/agent-orchestration/assets.yaml"
        self.assets.parent.mkdir(parents=True)

    def write(self, text, path=None):
        (path or self.assets).write_text(text, encoding="utf-8", newline="")

    def greps(self):
        log = self.root / "grep.log"
        return len(log.read_text().split()) if log.exists() else 0

    def reset(self):
        self.settle()
        shutil.rmtree(self.cache, ignore_errors=True)
        self.mirror.requests = 0
        for name in ("bg.start", "bg.end", "grep.log"):
            (self.root / name).unlink(missing_ok=True)

    def downloads(self, label, greps=5, **env):
        with self.subTest(label):
            self.assertEqual(self.calls(5, "--help", **env), [self.expected] * 5)
            self.settle(self.marker.exists)
            self.assertEqual((self.mirror.requests, self.greps()), (1, greps))
            self.assertFalse((self.entry / ".asked").exists())
        self.reset()

    def quiet(self, label, greps=5, **env):
        with self.subTest(label):
            self.assertEqual(self.calls(5, "--help", **env), [self.expected] * 5)
            self.settle()
            self.assertEqual((self.pids("bg.start"), self.mirror.requests, self.greps()), ([], 0, greps))
            self.assertFalse(self.cache.exists())  # no .retry, no lock, no folder
        self.reset()

    def checked(self, line=b"", requests=0, timeout=PROCESS_HANG_TIMEOUT, **env):
        """`check` on a miss: the fallback's answer after one action line, or after none."""
        try:
            stdout, stderr, code = self.call("check", timeout=timeout, **env)
        except subprocess.TimeoutExpired:
            self.fail(f"check took over {timeout} s")
        self.assertEqual((stdout, stderr, code), (b"fallback check\n", line + self.expected[1], 0))
        self.settle(lambda: not requests or self.marker.exists())
        self.assertEqual(self.mirror.requests, requests)
        self.reset()

    def asked(self, setting="preferences.runtime.engine_install"):
        return (
            f"action: the pinned engine is not installed and {setting} is ask; set it to auto to download it in the background. "
            f'Run sh "{self.scripts}/orch" install on a connected host or follow references/no-python.md\n'
        ).encode()

    @staticmethod
    def cannot_read(what, edit=ROW):
        return f"action: the launcher cannot read {what}, so it downloads no engine. {edit} and rerun scripts/orch check\n".encode()

    def test_no_setting_or_the_plain_auto_line_downloads_once(self):
        self.downloads("no assets file", greps=0)
        self.write(RUNTIME + "    native: true\n")
        self.downloads("no engine_install key")
        self.write(PLAIN)
        self.downloads("engine_install: auto")
        self.write(RUNTIME + "    engine: hybrid\n    engine_install: auto   # auto | ask | off\n  # engine_install: off\n")
        self.downloads("auto with a comment, beside engine: hybrid and a commented line")
        self.write("\ufeff" + PLAIN)
        self.downloads("a file with a BOM")
        path = self.root / "elsewhere.yaml"
        self.write(RUNTIME + "    engine_install: off\n")
        self.write(PLAIN, path)
        self.downloads("AGENT_ORCHESTRATION_ASSETS", AGENT_ORCHESTRATION_ASSETS=str(path))
        self.downloads("AO_ENGINE_INSTALL=auto reads no file", greps=0, AO_ENGINE_INSTALL="auto")
        self.write(PLAIN)
        self.downloads("caller variables with the launcher's names", choice="off", seen=" install", bad="4", glob="1")
        self.write(RUNTIME + "    native: true  # the engine runs natively\n" + "    engine_install: auto\n")
        self.downloads("the word only in another line's comment")
        self.write(RUNTIME + "    engine_port: 1\n    myengine: 2\n")
        self.downloads("the word inside a longer name")

    def test_ask_off_and_a_python_pin_never_download(self):
        self.write(RUNTIME + "    engine_install: off  # no download\n")
        self.quiet("engine_install: off")
        self.write(RUNTIME + "    engine: python\n    engine_install: auto\n")
        self.quiet("engine: python")
        self.write("\ufeff" + RUNTIME + "    engine_install: off\n")
        self.quiet("off in a file with a BOM")
        self.write("version: 1\nengine_install: off\n")
        self.quiet("off at the top level")

    def test_a_form_the_launcher_cannot_read_never_downloads(self):
        for label, (text, _) in UNREADABLE.items():
            self.write(text)
            self.quiet(label)
        self.write(PLAIN)
        self.assets.chmod(0)  # rmtree removes it all the same
        self.quiet("a file it cannot open")
        self.assets.unlink()
        self.assets.mkdir()
        self.quiet("a folder", greps=0)
        self.assets.rmdir()
        self.assets.symlink_to(self.root / "missing.yaml")
        self.quiet("a dangling link", greps=0)
        self.assets.unlink()
        self.env, saved = {k: v for k, v in self.env.items() if k != "HOME"}, self.env
        try:
            self.quiet("no HOME and no AGENT_ORCHESTRATION_ASSETS", greps=0)
        finally:
            self.env = saved
        self.quiet("an unknown AO_ENGINE_INSTALL", greps=0, AO_ENGINE_INSTALL="always")

    def test_the_environment_beats_the_file_in_both_directions(self):
        self.write(RUNTIME + "    engine_install: off\n")
        self.downloads("auto over off", greps=0, AO_ENGINE_INSTALL="auto")
        self.write(UNREADABLE["CRLF"][0])
        self.downloads("auto over an unreadable file", greps=0, AO_ENGINE_INSTALL="auto")
        self.write(PLAIN)
        for value in ("off", "Auto"):
            self.quiet(f"{value} over auto", greps=0, AO_ENGINE_INSTALL=value)
        self.downloads("an empty variable reads the file", AO_ENGINE_INSTALL="")

    def test_offline_beats_every_setting(self):
        self.write(PLAIN)
        for env in ({}, dict(AO_ENGINE_INSTALL="auto")):
            self.quiet(f"offline {env}", greps=0, AO_OFFLINE="1", **env)

    def test_the_shipped_example_stays_readable(self):
        example = (base.SKILL / "assets/assets.example.yaml").read_text()
        self.write(example)
        self.quiet("the example pins engine: python")
        self.checked()
        pin = next(line for line in example.splitlines(True) if line.startswith("    engine: python"))
        self.write(example.replace(pin, ""))
        self.downloads("without the pin it downloads")
        self.checked(requests=1)

    def test_check_on_a_miss_names_the_edit_for_each_form(self):
        for label, (text, line) in UNREADABLE.items():
            with self.subTest(label):
                self.write(text)
                self.checked(self.cannot_read(f"line {line} of {self.assets}"))
        self.assets.chmod(0)
        if not os.access(self.assets, os.R_OK):
            self.checked(self.cannot_read(self.assets, "Make it a readable file"))
        self.assets.chmod(0o600)
        self.write(RUNTIME + "    engine_install: auto  # \0\n    engine: python\n")
        self.checked(self.cannot_read(self.assets, "Make it a readable file"))  # grep prints no line of a binary file
        self.checked(self.cannot_read("AO_ENGINE_INSTALL", "Set it to auto, ask or off, or unset it,"), AO_ENGINE_INSTALL="always")
        self.checked(self.asked("AO_ENGINE_INSTALL"), AO_ENGINE_INSTALL="ask")
        self.write(RUNTIME + "    engine_install: ask\n")
        self.checked(self.asked())
        self.checked(AO_ENGINE_INSTALL="off")
        python_first = RUNTIME + "    engine: python\n    engine_install: ask\n"  # the pin wins over ask
        for text in (RUNTIME + "    engine_install: off\n", RUNTIME + "    engine: python\n", python_first):
            self.write(text)
            self.checked()
        self.write(UNREADABLE["CRLF"][0])
        self.checked(AO_OFFLINE="1")  # nothing would download anyway

    def test_a_key_only_the_yaml_readers_see_never_downloads(self):
        for label, (text, line) in HIDDEN.items():
            with self.subTest(label):
                self.write(text)
                self.checked(self.cannot_read(f"line {line} of {self.assets}"))
        for label in ("CR line endings only", "NEL in a comment"):
            self.write(HIDDEN[label][0])
            self.quiet(label)
        self.write(RUNTIME + "    engine_install: off  # " + "x" * 485 + "\n")
        self.checked()  # 512 bytes is still a plain line

    def test_a_line_of_one_mebibyte_reads_in_linear_time(self):
        self.write(LONG)
        self.checked(self.cannot_read(f"line 4 of {self.assets}"), timeout=10)  # timeout-contract: bound the long-line reader

    def test_the_reader_restores_globbing_and_ifs(self):
        cwd = self.root / "cwd"
        cwd.mkdir()
        (cwd / "4:    engine_install: auto").touch()  # what line 4 would glob to
        self.write(RUNTIME + "    engine_install: aut?\n")
        script = '. "$1"; wanted; echo "rc=$? $what"; case $- in *f*) echo noglob ;; esac; v="a b"; set -- $v; echo "$#"'
        launcher = self.scripts / "orch-launcher.sh"
        for name, shell in base.SHELLS.items():
            for before, after in (("", ""), ("set -f; ", "noglob\n")):  # it leaves a caller's -f on
                with self.subTest(name, before=before):
                    run = [*shell, "-c", before + script, "sh", launcher]
                    result = subprocess.run(run, cwd=cwd, env=self.env, capture_output=True, timeout=PROCESS_HANG_TIMEOUT)
                    self.assertEqual(result.stdout, f"rc=1 line 4 of {self.assets}\n{after}2\n".encode())

    def test_each_shell_reads_the_same_forms(self):
        self.greps = lambda: None  # busybox runs its own grep applet
        for name, shell in base.SHELLS.items():
            self.shell = shell
            for label in ("CRLF", "double quotes", "duplicate key", "flow style", "a value after a comment"):
                self.write(UNREADABLE[label][0])
                self.quiet(f"{name}: {label}", greps=None)
            self.checked(self.cannot_read(f"line 4 of {self.assets}"))
            for label in ("NEL in a comment", "LS in a comment line", "a no-break space in the indent", "CR line endings only"):
                with self.subTest(f"{name}: {label}"):
                    self.write(HIDDEN[label][0])
                    self.checked(self.cannot_read(f"line {HIDDEN[label][1]} of {self.assets}"))
            self.write(HIDDEN["NEL in a comment"][0])
            self.quiet(f"{name}: NEL in a UTF-8 locale", greps=None, LC_ALL="C.UTF-8")
            self.write(LONG)
            self.checked(self.cannot_read(f"line 4 of {self.assets}"), timeout=10)  # timeout-contract: bound the long-line reader
            self.write(RUNTIME + "    engine_install: ask\n")
            with self.subTest(f"{name}: ask once"):
                self.once(self.asked())
            self.reset()
            self.write(RUNTIME + "    engine_install: off  # c\n")
            self.quiet(f"{name}: off", greps=None)
            self.write(PLAIN.replace("auto", "auto  # c"))
            self.downloads(f"{name}: auto", greps=None)

    def test_ask_prints_one_line_per_version_and_host(self):
        for label, env, text, setting in (
            ("the file", {}, RUNTIME + "    engine_install: ask\n", "preferences.runtime.engine_install"),
            ("the environment over auto", {"AO_ENGINE_INSTALL": "ask"}, PLAIN, "AO_ENGINE_INSTALL"),
        ):
            with self.subTest(label):
                self.write(text)
                self.once(self.asked(setting), **env)
                self.assertEqual(self.call("--help", **env), self.expected)  # the next call prints nothing
                self.assertEqual(self.call("check", **env)[1], self.asked(setting) + self.expected[1])  # check always does
                self.settle()
                self.assertEqual((self.pids("bg.start"), self.mirror.requests), ([], 0))
            self.reset()
        self.write(RUNTIME + "    engine_install: ask\n")
        self.assertEqual(self.call("--help")[1], self.asked() + self.expected[1])
        pin = self.scripts / "engine.txt"
        pin.write_text(pin.read_text().replace("1.2.3 ", "1.2.4 "))
        self.assertEqual(self.call("--help")[1], self.asked() + self.expected[1])  # a new version asks again
        self.assertEqual(self.call("--help"), self.expected)
        self.reset()
        self.quiet("ask offline", greps=0, AO_OFFLINE="1")

    def once(self, line, **env):
        """40 parallel misses: the fallback's answer each time and one ask line in all."""
        results = self.calls(40, "--help", **env)
        self.assertEqual({(out, code) for out, _, code in results}, {(self.expected[0], 0)})
        self.assertEqual(sorted(err for _, err, _ in results), [line + self.expected[1]] + [self.expected[1]] * 39)

    def test_a_hit_reads_no_setting(self):
        self.assertEqual(self.call("install")[2], 0)
        self.write(UNREADABLE["CRLF"][0])
        hit = f"{self.scripts}/orch.py|check\n".encode(), b"", 0
        for env in ({}, dict(AO_ENGINE_INSTALL="always"), dict(AO_ENGINE_INSTALL="ask")):
            self.assertEqual(self.call("check", **env), hit)
        self.write(RUNTIME + "    engine_install: ask\n")
        self.assertEqual(self.call("check"), hit)
        self.assertEqual((self.greps(), self.pids("bg.start"), self.mirror.requests), (0, [], 1))
        self.assertFalse((self.entry / ".asked").exists())


class Readers(unittest.TestCase):
    def test_python_reads_off_in_each_hidden_form(self):
        spec = importlib.util.spec_from_file_location("orch_assets_yaml", base.SKILL / "scripts/orch_assets_yaml.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for label, (text, _) in {**HIDDEN, "a line of 1 MiB": (LONG, 4)}.items():
            with self.subTest(label):
                self.assertEqual(module.parse_assets_yaml(text)["preferences"]["runtime"]["engine_install"], "off")


class AllowList(unittest.TestCase):
    def test_python_check_accepts_each_value(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path = Path(temp.name) / "assets.yaml"
        for value in ("auto", "ask", "off"):
            with self.subTest(value):
                path.write_text(RUNTIME + f"    engine_install: {value}\n")
                result = subprocess.run(
                    [sys.executable, base.SKILL / "scripts/orch.py", "check", "--assets", path],
                    env={"HOME": temp.name, "PATH": "/usr/bin:/bin", "_AO_HANDED_OFF": "1"},
                    capture_output=True,
                    text=True,
                )
                self.assertEqual((result.returncode, result.stderr), (0, ""), result.stdout)
                self.assertIn("ok: catalog and assets valid", result.stdout)
