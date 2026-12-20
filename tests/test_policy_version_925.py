"""Tests for the repository policy minimum-version grammar."""

import importlib.util
import subprocess

from tests._isolation import isolate_module
from tests._orch_test_support import _OrchCliFixture
from tools.repo_checks import check_skill_version_policy
from tools.repo_common import Report
from pathlib import Path
import unittest


PATH = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts/orch_policy_version.py"
SPEC = importlib.util.spec_from_file_location("orch_policy_version_925", PATH)
version = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(version)


class PolicyVersionTest(unittest.TestCase):
    def test_minimum_uses_numeric_components(self):
        self.assertGreater(version.minimum_version(">=1.10.0"), version.minimum_version(">=1.9.9"))
        self.assertEqual(version.minimum_version(">=0.0.0"), version.installed_version("0.0.0"))

    def test_malformed_minimum(self):
        for value in ("1.2.3", ">=1.2", ">=1.2.3-alpha", ">=01.2.3", ">= 1.2.3", "", None):
            with self.subTest(value=value):
                self.assertIsNone(version.minimum_version(value))

    def test_installed_version(self):
        self.assertLess(version.installed_version("1.2.3"), version.minimum_version(">=1.2.4"))
        self.assertIsNone(version.installed_version("unknown"))


setUpModule = isolate_module


class PolicyCompatibilityTest(_OrchCliFixture):
    def policy(self, text):
        (self.root / "AGENTS.md").write_text("## Orchestration\n- Repo-name: demo-app\n" + text, encoding="utf-8")

    def project_install(self):
        (self.root / "skills-lock.json").write_text('{"skills":{"agent-orchestration":{}}}', encoding="utf-8")

    def test_unknown_options_warn_and_known_options_are_still_checked(self):
        self.project_install()
        self.policy('- Review-options: {"looser_review":true,"max_rounds":2}\n'
                    '- Retro: {"future_retro":true}\n'
                    '- Board: {"state_prefixes":{"future-state":["new"]}}\n')
        out = self.cli("policy", "--check", flags=())
        for key in ("Review-options.looser_review", "Retro.future_retro", "Board.state_prefixes.future-state"):
            self.assertIn(f"unknown policy key {key!r} ignored", out)
        self.assertIn("npx skills update agent-orchestration -p", out)
        self.assertIn("ok: policy valid", out)
        self.policy('- Review-options: {"looser_review":true,"post_cap_fix_review":true}\n')
        out = self.cli("policy", "--check", want=1, flags=())
        self.assertIn("unknown policy key 'Review-options.looser_review'", out)
        self.assertIn('set Review-options.post_cap_fix_review to "never" or "once"', out)

    def test_future_minimum_holds_gates_and_warns_on_reads(self):
        git = ("git", "-C", str(self.root))
        subprocess.run((*git, "init", "-q"), check=True)
        subprocess.run((*git, "-c", "user.name=Fixture", "-c", "user.email=test@example.com",
                        "commit", "-qm", "base", "--allow-empty"), check=True)
        self.project_install()
        self.policy("- Skill-version: >=99.0.0\n")
        for args in (("land-check", "--ref", "#1", "--risk", "low"), ("review-round", "--ref", "#1"),
                     ("dispatch-check", "--ref", "#1", "--selection", "review"), ("policy", "--check"), ("scope", "--base", "HEAD")):
            with self.subTest(command=args[0]):
                gate = args[0] not in ("policy", "scope")
                out = self.cli(*args, want=3 if gate else 0, flags=())
                self.assertIn("requires Skill-version: >=99.0.0", out)
                self.assertIn("npx skills update agent-orchestration -p", out)
                self.assertIn("action: hold " if gate else "warning: ", out)

    def test_invalid_minimum_names_the_repair(self):
        self.policy("- Skill-version: ~1.2.3\n")
        out = self.cli("policy", "--check", want=1, flags=())
        self.assertIn("action: edit AGENTS.md: replace the Skill-version declaration", out)
        self.assertIn("- Skill-version: >=X.Y.Z", out)

    def test_matching_minimum_does_not_warn(self):
        self.policy("- Skill-version: >=0.0.0\n")
        self.assertNotIn("requires Skill-version", self.cli("policy", "--check", flags=()))



    def test_maintainer_hint_for_a_newer_key(self):
        option = '- Review-options: {"post_cap_fix_review":"once"}\n'
        for field, expected in (("", True), ("- Skill-version: >=0.123.0\n", True),
                                ("- Skill-version: >=0.124.0\n", False)):
            with self.subTest(field=field):
                self.policy(field + option)
                report = Report()
                check_skill_version_policy(self.root, report)
                self.assertEqual("Skill-version: >=0.124.0" in "\n".join(report.render()), expected)
