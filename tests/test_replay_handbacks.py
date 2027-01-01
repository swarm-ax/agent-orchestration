import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from tests._isolation import PROCESS_HANG_TIMEOUT


ROOT = Path(__file__).resolve().parents[1]
FIRST_HEAD = "a" * 40
OTHER_HEAD = "b" * 40


class ReplayHandbacksTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pinned = ROOT / "engine/node_modules/.bin/node"
        node = str(pinned) if pinned.is_file() else shutil.which("node")
        if not node:
            raise unittest.SkipTest("needs Node with TypeScript stripping")
        env = os.environ.copy()
        env.pop("NODE_OPTIONS", None)
        result = subprocess.run(
            [node, "-p", "process.features.typescript"], env=env, capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT,
        )
        if result.stdout.strip() not in {"strip", "transform"}:
            raise unittest.SkipTest("needs Node with TypeScript stripping")

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="test-replay-handbacks-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "engine").symlink_to(ROOT / "engine", target_is_directory=True)
        (self.root / "tools").mkdir()
        self.cli = self.root / "tools/replay_handbacks.py"
        shutil.copyfile(ROOT / "tools/replay_handbacks.py", self.cli)
        self.reports = self.root / "reports"
        self.reports.mkdir()
        self.forge = self.root / "gh"
        opened = json.dumps({"headRefOid": FIRST_HEAD, "state": "OPEN"})
        closed = json.dumps({"headRefOid": FIRST_HEAD, "state": "MERGED"})
        self.forge.write_text(
            '#!/bin/sh\ncase "$3" in\n'
            f"  1|2|4|6|8) printf '%s\\n' '{opened}' ;;\n"
            f"  3|7) printf '%s\\n' '{closed}' ;;\n"
            "  *) exit 1 ;;\nesac\n",
            encoding="utf-8",
        )
        self.forge.chmod(0o700)

    def report(self, number, head=FIRST_HEAD, header="STATUS: DONE", *, tail=""):
        (self.reports / f"{number}-report.md").write_text(
            f"{header}\nPR https://github.com/o/r/pull/{number}, head {head}\n{tail}", encoding="utf-8",
        )

    def run_replay(self):
        result = subprocess.run(
            [sys.executable, self.cli, self.reports, "--repo", "o/r"],
            cwd=self.root, env={**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"]},
            capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT,
        )
        self.assertEqual(result.stderr, "")
        return result.returncode, json.loads(result.stdout)

    def test_replays_forge_decisions_without_skill_python(self):
        self.report(1, FIRST_HEAD[:8])
        self.report(2, OTHER_HEAD)
        self.report(3)
        self.report(7, header="STATUS: BLOCKED")

        code, result = self.run_replay()

        self.assertEqual(code, 0)
        self.assertEqual(result["outcomes"], {"forge": 2, "head-mismatch": 1, "closed-pr": 1})
        self.assertEqual(result["decided_without_thread_read"], 4)
        self.assertEqual(result["total"], 4)
        self.assertGreater(result["max_output_bytes"], 0)

    def test_reports_unavailable_unresolved_and_invalid_samples(self):
        self.report(4, OTHER_HEAD[:8])
        self.report(5)
        self.report(6, tail='\n```orch-receipt\n{}\n```\n')
        self.report(8, header="  STATUS: BLOCKED")

        code, result = self.run_replay()

        self.assertEqual(code, 1)
        self.assertEqual(result["outcomes"], {"forge-unavailable": 1, "unresolved-short-sha": 1, "unverified": 2})
        self.assertEqual(result["decided_without_thread_read"], 0)
        self.assertEqual(result["total"], 4)

    def test_replays_large_report(self):
        self.report(1, tail="Report detail.\n" * 20_000)

        code, result = self.run_replay()

        self.assertEqual(code, 0, result)
        self.assertEqual(result["outcomes"], {"forge": 1})
        self.assertEqual(result["decided_without_thread_read"], 1)
