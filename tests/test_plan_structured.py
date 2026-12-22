"""Structured plan writes: engine resolution, authority transitions and Items lock checks (#606, #1296)."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import orch, run_orch_in_process
from tests._plan_items_fixture import HEADER, ORCH, PlanItemsFixture

setUpModule = isolate_module
STATE = orch._sibling_module("orch_plan_state")
ENGINE = Path(__file__).resolve().parents[1] / "engine"
NODE = [str(ENGINE / "node_modules/.bin/node"), str(ENGINE / "src/cli.ts")]
TABLE = HEADER + ("| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n"
                  "| a | Seed | pending |  | no |\n")
EDIT = "Edited outside orch.\n"
RACES = (("pause", "--plan", "{plan}", "--item", "a", "--reason", "Hold"), ("resume", "--plan", "{plan}", "--item", "a"),
         ("plan", "reopen", "{plan}"))


def _executable(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    path.chmod(0o755)
    return path


class EngineEntry(unittest.TestCase):
    def test_bare_orch_bin_resolves_on_path_before_realpath(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            real = _executable(root / "real" / "engine", "#!/bin/sh\n")
            (root / "bin").mkdir()
            (root / "bin" / "orch-engine").symlink_to(real)
            (root / "cwd").mkdir()
            (root / "cwd" / "orch-engine").write_text("not the engine\n", encoding="utf-8")
            previous = os.getcwd()
            os.chdir(root / "cwd")
            self.addCleanup(os.chdir, previous)
            with patch.dict(os.environ, {"ORCH_BIN": "orch-engine", "PATH": str(root / "bin")}):
                self.assertEqual(STATE.engine_entry(orch), [os.path.realpath(real)])
            with patch.dict(os.environ, {"ORCH_BIN": "missing-engine", "PATH": str(root / "bin")}):
                with self.assertRaisesRegex(ValueError, "set ORCH_BIN to an engine executable"):
                    STATE.engine_entry(orch)

    def test_structured_write_needs_the_items_lock_and_a_known_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            plan = Path(tmp) / "p.md"
            plan.write_text(TABLE, encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Items lock"):
                STATE.write(orch, str(plan), TABLE + "x\n", mode=None, state="structured")
            with orch._sqlite_lock(str(plan) + ".items.lock.sqlite"):
                with self.assertRaisesRegex(ValueError, "markdown or structured"):
                    STATE.write(orch, str(plan), TABLE + "x\n", mode=None, state="Structured")
            self.assertEqual(plan.read_text(encoding="utf-8"), TABLE)


class ConcurrentEdits(PlanItemsFixture, unittest.TestCase):
    def test_pause_resume_and_reopen_keep_an_edit_made_after_their_read(self):
        self.assets.write_text("preferences:\n  plans:\n    state: markdown\n", encoding="utf-8")
        self.plan.write_text(TABLE, encoding="utf-8")
        real = orch._atomic_text

        def edited(path, text, **kwargs):
            if os.path.realpath(path) == os.path.realpath(self.plan):
                with open(path, "a", encoding="utf-8") as fh:
                    fh.write(EDIT)
            return real(path, text, **kwargs)

        for race, setup in zip(RACES, (None, RACES[0], ("plan", "close", "{plan}", "--note", "bye"))):
            with self.subTest(command=race[0]):
                if setup:
                    self.run_orch(*(arg.format(plan=self.plan) for arg in setup))
                before = self.plan.read_text(encoding="utf-8")
                with patch.object(orch, "_atomic_text", edited):
                    result = run_orch_in_process(str(ORCH), *(arg.format(plan=self.plan) for arg in race),
                                                 "--assets", str(self.assets), cwd=self.root)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn("changed during", result.stdout)
                self.assertEqual(self.plan.read_text(encoding="utf-8"), before + EDIT)


@unittest.skipUnless(orch._check_module.source_available() and not os.environ.get("ORCH_BIN"),
                     "requires the prepared engine checkout")
class StructuredPlans(PlanItemsFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.structured()
        self.plan.write_text(TABLE, encoding="utf-8")

    def structured(self, state="structured"):
        self.assets.write_text(f"preferences:\n  plans:\n    state: {state}\n", encoding="utf-8")

    def sync(self, *flags):
        return subprocess.run([*NODE, "plan", "sync", "--file", str(self.plan), *flags],
                              capture_output=True, text=True, check=False).returncode

    def test_bare_orch_bin_on_path_commits_through_that_engine(self):
        log = self.root / "engine.log"
        wrapper = _executable(self.root / "engine-bin" / "orch-engine",
                              f'#!/bin/sh\necho used >> "{log}"\nexec "{NODE[0]}" "{NODE[1]}" "$@"\n')
        env = {**os.environ, "ORCH_BIN": wrapper.name, "PATH": f"{wrapper.parent}{os.pathsep}{os.environ['PATH']}"}
        self.run_orch("item", self.plan, "a", "--state", "done", env=env)
        self.assertEqual(log.read_text(encoding="utf-8"), "used\n")
        self.assertIn("| a | Seed | done |", self.plan.read_text(encoding="utf-8"))
        self.assertEqual(self.sync(), 0, "the catalog recorded the commit")

    def test_rollback_holds_every_writer_until_structured_mode_resumes(self):
        self.assertEqual((self.sync("--rollback"), self.sync("--resume-structured")), (2, 2))
        self.assertFalse((self.plans / "sample.catalog.sqlite").exists())
        self.run_orch("item", self.plan, "a", "--state", "running")
        self.assertEqual(self.sync(), 0)
        self.assertEqual(self.sync("--rollback"), 0)
        self.assertEqual(self.sync(), 2, "plan sync waits for --resume-structured")
        before = self.plan.read_bytes()
        for args in (("item", self.plan, "a", "--state", "done"), ("item", self.plan, "Other", "--new"),
                     ("pause", "--plan", self.plan, "--item", "a", "--reason", "Hold"),
                     ("plan", "close", self.plan, "--note", "bye")):
            with self.subTest(command=args[0]):
                out = self.run_orch(*args, want=1)
                self.assertIn("--resume-structured", out)
                self.assertEqual(self.plan.read_bytes(), before)
        self.assertEqual(self.sync("--rollback"), 0, "a repeated rollback stays active")
        self.plan.write_bytes(before.replace(b"<!-- orch:items:end -->", b"<!-- orch:items:oops -->"))
        self.assertEqual(self.sync("--rollback"), 2, "a repeated rollback still checks the markers")
        self.assertEqual(self.sync("--resume-structured"), 2)
        self.plan.write_bytes(before)
        self.assertEqual(self.sync("--resume-structured"), 0)
        self.run_orch("item", self.plan, "a", "--state", "done")
        self.assertEqual(self.sync(), 0)

    def test_writers_refuse_a_commit_that_another_editor_beat(self):
        wrapper = _executable(self.root / "engine-bin" / "orch-engine",
                              f'#!/bin/sh\nprintf "{EDIT[:-1]}\\n" >> "{self.plan}"\nexec "{NODE[0]}" "{NODE[1]}" "$@"\n')
        env = {**os.environ, "ORCH_BIN": str(wrapper)}
        for race, setup in zip(RACES, (None, RACES[0], ("plan", "close", "{plan}", "--note", "bye"))):
            with self.subTest(command=race[0]):
                if setup:
                    self.run_orch(*(arg.format(plan=self.plan) for arg in setup))
                before = self.plan.read_text(encoding="utf-8")
                out = self.run_orch(*(arg.format(plan=self.plan) for arg in race), want=1, env=env)
                self.assertIn("changed during", out)
                self.assertEqual(self.plan.read_text(encoding="utf-8"), before + EDIT)
                self.assertEqual(self.sync(), 0)

    def test_plain_sync_checks_the_plan_before_it_creates_catalog_files(self):
        bad = self.plans / "bad.md"
        bad.write_text(TABLE.replace("## Current state\n\n", "## Current state\n\n<!-- orch:items:start -->\n"),
                       encoding="utf-8")
        for plan in (bad, self.plans / "missing.md"):
            with self.subTest(plan=plan.name):
                result = subprocess.run([*NODE, "plan", "sync", "--file", str(plan)], capture_output=True, text=True,
                                        check=False)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertFalse(plan.with_suffix(".catalog.sqlite").exists())
                self.assertFalse(Path(f"{plan}.items.lock.sqlite").exists())

    def test_hand_edits_are_kept_and_markdown_mode_leaves_the_catalog(self):
        self.run_orch("item", self.plan, "a", "--note", "first")
        self.plan.write_text(self.plan.read_text(encoding="utf-8").replace("| Seed |", "| Hand edit |"),
                             encoding="utf-8")
        out = self.run_orch("item", self.plan, "a", "--note", "second")
        self.assertIn("warning: kept an Items table edit made outside orch in sample.md", out)
        self.assertRegex(self.plan.read_text(encoding="utf-8"), r"\| a \| Hand edit \| pending \|.*second")
        self.assertEqual(self.sync(), 0)
        database = self.plans / "sample.catalog.sqlite"
        stamp = database.stat().st_mtime_ns, database.read_bytes()
        self.structured("markdown")
        self.run_orch("item", self.plan, "a", "--note", "third")
        self.assertIn("third", self.plan.read_text(encoding="utf-8"))
        self.assertEqual((database.stat().st_mtime_ns, database.read_bytes()), stamp)
        self.structured("Structured")
        before = self.plan.read_bytes()
        self.assertIn("markdown or structured", self.run_orch("item", self.plan, "a", "--note", "x", want=1))
        self.assertEqual(self.plan.read_bytes(), before)

    def test_plan_writers_keep_the_catalog_in_step(self):
        item = json.loads(self.run_orch("item", self.plan, "Second", "--new", "--json"))["data"]["id"]
        self.run_orch("pause", "--plan", self.plan, "--item", item, "--reason", "Hold")
        self.run_orch("plan", "close", self.plan, "--note", "bye")
        self.run_orch("plan", "reopen", self.plan)
        text = self.plan.read_text(encoding="utf-8")
        self.assertIn("orch:paused", text)
        self.assertNotIn("orch:closed", text)
        self.assertEqual(self.sync(), 0)
        self.assertEqual(self.plan.read_text(encoding="utf-8").count("Second"), 1)


if __name__ == "__main__":
    unittest.main()
