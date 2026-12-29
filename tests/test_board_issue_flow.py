"""Issue flow through the board command and the forge adapter boundary."""

import json
import os
from pathlib import Path
import shutil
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

    def board(self, *flags, repo=REPO, now=NOW):
        rc, out = self.cli("board", "--forge-repo", repo, "--now", now, *flags)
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

    def test_board_counts_a_ready_rule_gap_issue(self):
        rule_gap = issue("19", body="<!-- flaky-fix:push -->", labels=("flaky-test", "rule-gap", "ready"))
        adapter = self.root / "forge"
        adapter.write_text(f"#!/usr/bin/env python3\nprint({json.dumps([rule_gap])!r})\n")
        adapter.chmod(0o755)
        out = self.board("--reconcile", "--forge-adapter", str(adapter))
        self.assertIn("1 opened | 0 closed | 1 open total | net +1", out)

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
        self.assertIn("gh api graphql --hostname github.com --paginate", out)
        self.assertIn("repo:team/project is:issue (is:open OR updated:>=2026-12-13)", out)
        self.assertNotIn("--slurp", out)

    def test_forge_failure_backs_off_then_retries(self):
        adapter = self.root / "forge"
        calls = self.root / "calls"
        adapter.write_text(f"#!/bin/sh\necho called >> '{calls}'\nexit 1\n")
        adapter.chmod(0o755)
        flags = ("--reconcile", "--forge-adapter", str(adapter))
        self.assertIn(f"issue flow {REPO}: unavailable", self.board(*flags))
        self.assertIn(f"issue flow {REPO}: unavailable", self.board(*flags, now="2026-12-20T12:00:30Z"))
        self.assertEqual(calls.read_text().splitlines(), ["called"])
        self.assertIn(f"issue flow {REPO}: unavailable", self.board(*flags, now="2026-12-20T12:01:01Z"))
        self.assertEqual(calls.read_text().splitlines(), ["called", "called"])

    def test_growth_preference_validation(self):
        for value in ("0", "-1", "true", "1.5", '"3"', "null"):
            with self.subTest(value=value):
                self.assets.write_text(f"preferences: {{board: {{issue_growth_days: {value}}}}}\n")
                rc, out = self.cli("check")
                self.assertNotEqual(rc, 0, out)
                self.assertIn("preferences.board.issue_growth_days: expected positive integer", out)
        self.assertEqual(orch._BOARD_OPTIONS["issue_growth_days"][0], 3)

    def test_github_transport_reads_bounded_pages_without_pull_requests(self):
        old = {"__typename": "Issue", "number": 1, "state": "OPEN", "createdAt": issue("08")["created_at"],
               "labels": {"nodes": [{"name": "priority/P3"}]}}
        recent = {"__typename": "Issue", "number": 2, "state": "CLOSED", "createdAt": issue("16")["created_at"],
                  "closedAt": issue("16", closed="19")["closed_at"]}
        pull = {"__typename": "PullRequest", "number": 3, "state": "OPEN", "createdAt": issue("17")["created_at"]}
        pages = [json.dumps({"data": {"repository": {"openIssues": {"totalCount": 1}},
                                     "search": {"issueCount": 3, "nodes": nodes,
                                                "pageInfo": {"hasNextPage": more}}}})
                 for nodes, more in (([old, pull], True), ([recent], False))]
        stub = self.root / "gh"
        calls = self.root / "gh-calls"
        stub.write_text(f"""#!/usr/bin/env python3
import sys
if sys.argv[1:3] != ["api", "graphql"]:
    sys.exit(1)
assert "--paginate" in sys.argv and "--slurp" not in sys.argv
assert "search=repo:team/project is:issue (is:open OR updated:>=2026-12-13)" in sys.argv
assert any("openIssues: issues(states: OPEN)" in arg for arg in sys.argv)
with open({str(calls)!r}, "a") as handle:
    handle.write("called\\n")
print({''.join(pages)!r})
""")
        stub.chmod(0o755)
        path_parts = [str(self.root), "/usr/bin"]
        node = shutil.which("node")
        if node:
            node_dir = os.path.dirname(node)
            if node_dir not in path_parts:
                path_parts.append(node_dir)
        with patch.dict("os.environ", {"PATH": os.pathsep.join(path_parts)}):
            flags = ("--reconcile",)
            out = self.board(*flags, repo="github.com/team/project")
            self.assertIn("1 opened | 1 closed | 1 open total | net 0", out)
            self.assertIn("P3 0 opened, 0 closed, 1 open", out)
            self.assertIn("net 0", self.board(*flags, repo="github.com/team/project"))
        self.assertEqual(calls.read_text().splitlines(), ["called"])
