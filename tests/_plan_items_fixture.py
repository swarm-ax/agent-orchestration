"""Shared CLI fixture for plan tests."""

import json
import os
import sys
import threading
from pathlib import Path
import tempfile

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
from tests._isolation import run_cli  # noqa: E402
from tests._orch_test_support import run_module_smoke  # noqa: E402

ORCH = REPO_ROOT / "skills/agent-orchestration/scripts/orch.py"
NOW = "2026-11-20T21:00:00Z"
HEADER = "# Sample plan\n\n## Current state\n\n"

class PlanItemsFixture:
    cli_runner = run_module_smoke

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.assets = self.root / "assets.yaml"
        self.plans = self.root / "plans"
        self.plans.mkdir()
        self.plan = self.plans / "sample.md"
        self.plan.write_text(HEADER, encoding="utf-8")

    def run_orch(self, command, *args, now=NOW, want=0, env=None, input=None, cwd=None):
        runner = run_cli if input is not None or threading.current_thread() is not threading.main_thread() else self.cli_runner
        p = runner(str(ORCH), command, *map(str, args), "--assets", str(self.assets), "--now", now,
                    cwd=cwd or self.root, env=env, capture_output=True, text=True, input=input)
        self.assertEqual(p.returncode, want, p.stdout + p.stderr)
        self.assertEqual(p.stderr, "")
        return p.stdout

    def board(self, *args, **kwargs):
        return json.loads(self.run_orch("board", "--json", *args, **kwargs))["data"]["plans"][0]

    def fake_forge(self, response):
        fake_bin = self.root / "bin"
        fake_bin.mkdir()
        fake_gh = fake_bin / "gh"
        fake_gh.write_text(f"#!{sys.executable}\n"
                           "import json, os, re, sys\n"
                           "from pathlib import Path\n"
                           "args = dict(sys.argv[i+1].split('=', 1) for i, arg in enumerate(sys.argv) if arg == '-f')\n"
                           "repo = args['owner'] + '/' + args['name']\n"
                           "query = args['query']\n"
                           "if 'search(type: ISSUE_ADVANCED' in query:\n"
                           "    repository = {'openIssues': {'totalCount': 0}}\n"
                           "    search = {'issueCount': 0, 'nodes': [], 'pageInfo': {'hasNextPage': False}}\n"
                           "    sys.stdout.write(json.dumps({'data': {'repository': repository, 'search': search}}) + '\\n')\n"
                           "    sys.exit(0)\n"
                           "numbers = re.findall(r'issueOrPullRequest\\(number:([0-9]+)\\)', query)\n"
                           "if not numbers:\n"
                           "    sys.exit(1)\n"
                           "with open(os.environ['AO_TEST_FORGE_CALLS'], 'a') as fh:\n"
                           "    fh.write(json.dumps([repo, list(map(int, numbers))]) + '\\n')\n"
                           "fixture = json.loads(Path(os.environ['AO_TEST_FORGE_RESPONSE']).read_text())\n"
                           "nodes = fixture.get(repo)\n"
                           "print(json.dumps({'data': {'repository': {f'r{n}': nodes.get(n) for n in numbers} if nodes else None}}))\n"
                           "sys.exit(0 if nodes else 1)\n", encoding="utf-8")
        fake_gh.chmod(0o755)
        fixture = self.root / "forge-response.json"
        fixture.write_text(json.dumps(response), encoding="utf-8")
        calls = self.root / "forge-calls.jsonl"
        return {**os.environ, "PATH": str(fake_bin) + os.pathsep + os.environ["PATH"],
                "AO_TEST_FORGE_RESPONSE": str(fixture), "AO_TEST_FORGE_CALLS": str(calls)}, calls
