"""`preferences.runtime.engine_install` and `AO_ENGINE_INSTALL` decide whether a launcher miss downloads."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from tests import test_skill_launcher as base
from tests import test_skill_launcher_miss as miss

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
}
ROW = (
    'Write engine_install and engine at most once each as plain lines such as "engine_install: auto" '
    "(no quotes, tabs, anchors, flow style or CR)"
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
        (path or self.assets).write_text(text, newline="")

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
        self.reset()

    def quiet(self, label, greps=5, **env):
        with self.subTest(label):
            self.assertEqual(self.calls(5, "--help", **env), [self.expected] * 5)
            self.settle()
            self.assertEqual((self.pids("bg.start"), self.mirror.requests, self.greps()), ([], 0, greps))
            self.assertFalse(self.cache.exists())  # no .retry, no lock, no folder
        self.reset()

    def checked(self, line=b"", requests=0, **env):
        """`check` on a miss: the fallback's answer after one action line, or after none."""
        stdout, stderr, code = self.call("check", **env)
        self.assertEqual((stdout, stderr, code), (b"fallback check\n", line + self.expected[1], 0))
        self.settle(lambda: not requests or self.marker.exists())
        self.assertEqual(self.mirror.requests, requests)
        self.reset()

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
        self.downloads("caller variables with the launcher's names", choice="off", seen=" install")

    def test_ask_off_and_a_python_pin_never_download(self):
        for value in ("ask", "off"):
            self.write(RUNTIME + f"    engine_install: {value}  # no download\n")
            self.quiet(f"engine_install: {value}")
        self.write(RUNTIME + "    engine: python\n    engine_install: auto\n")
        self.quiet("engine: python")
        self.write("\ufeff" + RUNTIME + "    engine_install: off\n")
        self.quiet("off in a file with a BOM")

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
        for value in ("off", "ask", "Auto"):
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
        self.checked(self.cannot_read("AO_ENGINE_INSTALL", "Set it to auto, ask or off, or unset it,"), AO_ENGINE_INSTALL="always")
        ask = (
            b"action: the pinned engine is not installed and engine_install is ask. "
            + f'Run sh "{self.scripts}/orch" install on a connected host or follow references/no-python.md\n'.encode()
        )
        self.checked(ask, AO_ENGINE_INSTALL="ask")
        self.write(RUNTIME + "    engine_install: ask\n")
        self.checked(ask)
        self.checked(AO_ENGINE_INSTALL="off")
        python_first = RUNTIME + "    engine: python\n    engine_install: ask\n"  # the pin wins over ask
        for text in (RUNTIME + "    engine_install: off\n", RUNTIME + "    engine: python\n", python_first):
            self.write(text)
            self.checked()
        self.write(UNREADABLE["CRLF"][0])
        self.checked(AO_OFFLINE="1")  # nothing would download anyway

    def test_each_shell_reads_the_same_forms(self):
        self.greps = lambda: None  # busybox runs its own grep applet
        for name, shell in base.SHELLS.items():
            self.shell = shell
            for label in ("CRLF", "double quotes", "duplicate key", "flow style", "a value after a comment"):
                self.write(UNREADABLE[label][0])
                self.quiet(f"{name}: {label}", greps=None)
            self.checked(self.cannot_read(f"line 4 of {self.assets}"))
            self.write(RUNTIME + "    engine_install: off  # c\n")
            self.quiet(f"{name}: off", greps=None)
            self.write(PLAIN.replace("auto", "auto  # c"))
            self.downloads(f"{name}: auto", greps=None)

    def test_a_hit_reads_no_setting(self):
        self.assertEqual(self.call("install")[2], 0)
        self.write(UNREADABLE["CRLF"][0])
        hit = f"{self.scripts}/orch.py|check\n".encode(), b"", 0
        for env in ({}, dict(AO_ENGINE_INSTALL="always")):
            self.assertEqual(self.call("check", **env), hit)
        self.assertEqual((self.greps(), self.pids("bg.start"), self.mirror.requests), (0, [], 1))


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
                    env={"HOME": temp.name, "PATH": "/usr/bin:/bin"},
                    capture_output=True,
                    text=True,
                )
                self.assertEqual((result.returncode, result.stderr), (0, ""), result.stdout)
                self.assertIn("ok: catalog and assets valid", result.stdout)
