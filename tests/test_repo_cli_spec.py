"""The `cli` rule reads orch's subcommands and flags from the frozen spec, not from the skill's parser."""

import importlib.util
import json
import os
import sys
import unittest
from unittest.mock import patch

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
from tests._isolation import isolate_module  # noqa: E402
from tests.test_repo import fixture_dir, read, write  # noqa: E402
from tools import repo, repo_markdown  # noqa: E402

setUpModule = isolate_module


def errors_of(root):
    return [e for e in repo.run_checks(root).errors if e.startswith("cli")]


@unittest.skipUnless(os.path.isfile(os.path.join(REPO_ROOT, repo.ORCH_ENTRY)), "orch.py is gone: the spec is the only source")
class TestMatchesTheParser(unittest.TestCase):
    def test_the_frozen_spec_equals_the_live_parser(self):
        path = os.path.join(REPO_ROOT, repo_markdown.CLI_SPEC)
        spec = importlib.util.spec_from_file_location("orch_cli_spec", os.path.join(REPO_ROOT, repo.ORCH_ENTRY))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        choices = next(a for a in module.build_parser()._actions if a.dest == "cmd").choices
        live = {"orch": {sub: sorted(set(p._option_string_actions) - {"-h", "--help"}) for sub, p in sorted(choices.items())}}
        if os.environ.get("CLI_SPEC_UPDATE") == "1":
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(live, indent=2) + "\n")
        with open(path, encoding="utf-8") as fh:
            self.assertEqual(json.load(fh), live, "regenerate with: CLI_SPEC_UPDATE=1 python3 -m unittest tests.test_repo_cli_spec; pnpm --dir engine run format")


class TestReadsTheSpec(unittest.TestCase):
    def test_the_rule_never_loads_the_scripts(self):
        root = fixture_dir(self)
        os.remove(os.path.join(root, "skills/agent-orchestration/scripts/orch.py"))
        report = repo.Report()
        docs = {"README.md": read(root, "README.md")}
        with patch.object(importlib.util, "spec_from_file_location", wraps=importlib.util.spec_from_file_location) as loader:
            repo_markdown.check_cli(root, report, docs, docs)
        self.assertEqual([call.args[1] for call in loader.call_args_list], [os.path.join(root, "tools/repo.py")])
        self.assertEqual(report.errors, [])
        report = repo.Report()
        parsers = repo.load_cli_parsers(root, report)
        self.assertEqual(report.errors, [])
        self.assertEqual(parsers["orch"], {"check": {"--full", "-h", "--help"}, "select": {"--full", "-h", "--help"}})

    def test_the_real_spec_knows_history_and_every_subcommand_is_in_the_readme(self):
        report = repo.Report()
        parsers = repo.load_cli_parsers(REPO_ROOT, report)
        self.assertEqual(report.errors, [])
        self.assertIn("--last", parsers["orch"]["history"])
        self.assertIn("--help", parsers["orch"]["history"])

    def test_a_missing_or_malformed_spec_is_an_error(self):
        root = fixture_dir(self)
        os.remove(os.path.join(root, repo_markdown.CLI_SPEC))
        self.assertTrue(any(e.startswith("cli: engine/contracts/cli-v1.json is missing") for e in errors_of(root)))
        for text in ("{", "[]", '{"orch": []}', '{"orch": {}}', '{"orch": {"check": "--full"}}', '{"orch": {"check": [1]}}', '{"repo": {}}', "null"):
            with self.subTest(text=text):
                write(root, repo_markdown.CLI_SPEC, text)
                errors = errors_of(root)
                self.assertEqual(len(errors), 1, errors)
                self.assertIn("engine/contracts/cli-v1.json", errors[0])

    def test_a_flag_missing_from_the_spec_is_reported_against_the_doc(self):
        root = fixture_dir(self)
        write(root, "AGENTS.md", "# A\n\nRun `orch.py check --full`.\n")
        self.assertEqual(errors_of(root), [])
        write(root, repo_markdown.CLI_SPEC, json.dumps({"orch": {"check": [], "select": ["--full"]}}))
        self.assertEqual(errors_of(root), ["cli: AGENTS.md:3: orch.py check has no flag --full"])

    def test_a_subcommand_missing_from_the_spec_is_reported_against_the_doc(self):
        root = fixture_dir(self)
        write(root, "AGENTS.md", "# A\n\nRun `orch.py nope`.\n")
        self.assertEqual(errors_of(root), ["cli: AGENTS.md:3: orch.py has no subcommand 'nope' (has: check, select)"])


if __name__ == "__main__":
    unittest.main()
