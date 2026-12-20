"""Issue flow through the board command and the forge adapter boundary."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import ORCH, orch

setUpModule = isolate_module


NOW = "2026-12-20T12:00:00Z"
REPO = "forge.example/team/project"


def issue(day, *, closed=None, body="", labels=()):
    return {"created_at": f"2026-12-{day}T14:00:00Z",
            "closed_at": f"2026-12-{closed}T14:00:00Z" if closed else None,
            "state": "closed" if closed else "open", "body": body, "labels": list(labels)}


class TestBoardIssueFlow(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.assets = self.root / "assets.yaml"

    def cli(self, command, *flags):
        result = run_cli(ORCH, command, "--assets", str(self.assets), *flags, cwd=self.root,
                         capture_output=True, text=True)
        return result.returncode, result.stdout + result.stderr

    def board(self, *flags, repo=REPO):
        rc, out = self.cli("board", "--forge-repo", repo, "--now", NOW, *flags)
        self.assertEqual(rc, 0, out)
        return out

    def test_flow_priority_threshold_and_cache(self):
        adapter = self.root / "forge"
        calls = self.root / "calls"
        adapter.write_text(f"""#!/usr/bin/env python3
import json, sys
request = json.load(sys.stdin)
assert request["repo"] == {REPO!r}
with open({str(calls)!r}, "a") as f:
    f.write("called\\n")
print(json.dumps({[issue("17", body="Priority: P1", labels=("P3",)),
                   issue("18", labels=("priority: p2",)), issue("19", labels=("P2",)),
                   issue("05"), issue("12", closed="14"), issue("13"), issue("20")]!r}))
""")
        adapter.chmod(0o755)
        flags = ("--reconcile", "--forge-adapter", str(adapter))
        self.assets.write_text("preferences: {board: {issue_growth_days: 4}}\n")
        out = self.board(*flags)
        self.assertIn("4 opened | 1 closed | 5 open total | net +3", out)
        self.assertIn("P1 1 opened, 0 closed, 1 open", out)
        self.assertIn("P2 2 opened, 0 closed, 2 open", out)
        self.assertNotIn("close stale P3 issues", out)
        self.assets.write_text("preferences: {board: {issue_growth_days: 3}}\n")
        out = self.board(*flags)
        self.assertIn("net issue inflow positive for 3 consecutive UTC days", out)
        self.assertIn("bundle minor follow-ups into a cleanup issue, close stale P3 issues, or raise fix parallelism", out)
        self.assertIn("net +3", self.board())
        self.assertEqual(calls.read_text().splitlines(), ["called"])

    def test_missing_and_failing_adapter_show_manual_query(self):
        for flags in ((), ("--forge-adapter", str(self.root / "missing"))):
            out = self.board("--reconcile", *flags)
            self.assertIn(f"issue flow {REPO}: unavailable", out)
            self.assertIn("query the forge for open issues and issues created or closed since", out)
        stub = self.root / "gh"
        stub.write_text("#!/bin/sh\nexit 1\n")
        stub.chmod(0o755)
        with patch.dict("os.environ", {"PATH": str(self.root)}):
            out = self.board("--reconcile", repo="team/project")
        self.assertIn("gh api --hostname github.com --paginate", out)
        self.assertIn("repos/team/project/issues", out)

    def test_growth_preference_validation(self):
        for value in ("0", "-1", "true", "1.5", '"3"', "null"):
            with self.subTest(value=value):
                self.assets.write_text(f"preferences: {{board: {{issue_growth_days: {value}}}}}\n")
                rc, out = self.cli("check")
                self.assertNotEqual(rc, 0, out)
                self.assertIn("preferences.board.issue_growth_days: expected positive integer", out)
        self.assertEqual(orch._BOARD_OPTIONS["issue_growth_days"][0], 3)

    def test_github_transport_excludes_pull_requests_and_reads_all_pages(self):
        old = dict(issue("08"), number=1, labels=[{"name": "priority/P3"}])
        recent = dict(issue("16", closed="19"), number=2)
        pull = dict(issue("17"), number=3, pull_request={})
        stub = self.root / "gh"
        calls = self.root / "gh-calls"
        stub.write_text(f"""#!/usr/bin/env python3
import sys
if sys.argv[1:3] != ["api", "--hostname"]:
    sys.exit(1)
assert "--paginate" in sys.argv and "--slurp" in sys.argv
with open({str(calls)!r}, "a") as handle:
    handle.write("called\\n")
print({json.dumps([[old, pull], [recent]])!r})
""")
        stub.chmod(0o755)
        with patch.dict("os.environ", {"PATH": str(self.root) + ":/usr/bin"}):
            flags = ("--reconcile",)
            out = self.board(*flags, repo="github.com/team/project")
            self.assertIn("1 opened | 1 closed | 1 open total | net 0", out)
            self.assertIn("P3 0 opened, 0 closed, 1 open", out)
            self.assertIn("net 0", self.board(*flags, repo="github.com/team/project"))
        self.assertEqual(calls.read_text().splitlines(), ["called"])
