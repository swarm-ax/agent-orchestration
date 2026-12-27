"""The skill-version check reads the repository policy without the skill's scripts.

While scripts/ still exists, `tools.repo_policy` must answer exactly as `orch._load_repo_policy` does for the fields the check reads;
the recorded answers (tests/fixtures/oracle/repo_policy.json) keep that comparison after scripts/ is gone.
"""

import ast
import importlib.util
import os
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
from tests._isolation import isolate_module  # noqa: E402
from tests._oracle import ABSENT, Oracle  # noqa: E402
from tools import repo_checks, repo_policy  # noqa: E402
from tools.repo_common import Report  # noqa: E402
from tools.repo_terms import installed_version, minimum_version  # noqa: E402

setUpModule = isolate_module
SCRIPTS = Path(REPO_ROOT, "skills/agent-orchestration/scripts")


def seen(policy):
    """What the check reads, with every value's type kept."""
    parsed = policy["parsed"]
    return repr((policy["found"], policy.get("source_rel"), parsed.get("Review-options", "absent"),
                 parsed.get("Skill-version", "absent"), "Skill-version" in policy["invalid_fields"]))


def old_check(root, report, policy):
    """check_skill_version_policy as it was before it stopped loading the skill's scripts."""
    options = policy["parsed"].get("Review-options", {})
    if not options or "Skill-version" in policy["invalid_fields"]:
        return
    minimum = minimum_version(policy["parsed"].get("Skill-version"))
    candidates = [("post_cap_fix_review", "0.124.0")]
    if minimum is not None:
        candidates.append(("followup_target", "0.94.0"))
    for key, introduced in candidates:
        if key in options and (minimum is None or minimum < installed_version(introduced)):
            report.note(f"skill-version: Review-options.{key} requires {introduced}; action: set "
                        f"- Skill-version: >={introduced} in {policy['source_rel']}", compact=True)
            break


SKILL = ["- Skill-version: >=0.1.0", "- Skill-version: >=0.94.0", "- Skill-version: >=0.123.9", "- Skill-version: >=0.124.0",
         "- Skill-version: >=1.0.0", "- Skill-version: 0.124.0", "- Skill-version: >=01.0.0", "- Skill-version: ~1.2.3",
         "- Skill-version:", "- **Skill-version**: >=0.124.0", "- `Skill-version`: >=0.124.0", "* skill-version: >=0.94.0",
         "- SKILL-VERSION: >=0.94.0", "- Skill-version: >=0.94.0 extra", "- Skill-version: >= 0.94.0", "- Skill-version: >=0.9.4\u0661"]
OPTIONS = ['"max_rounds": 3', '"max_rounds": 0', '"max_rounds": true', '"max_rounds": 2147483648', '"max_rounds": 1.0',
           '"stop_on_regression": true', '"stop_on_regression": 1', '"post_cap_fix_review": "once"', '"post_cap_fix_review": "never"',
           '"post_cap_fix_review": "always"', '"post_cap_fix_review": true', '"post_cap_fix_review": ["once"]',
           '"followup_target": "#861"', '"followup_target": " "', '"followup_target": "a\\nb"', '"followup_target": 5',
           '"round_counting": "patch"', '"round_counting": "x"', '"round_counting": [1]', '"on_cap": "ask"', '"on_cap": "stop"',
           '"on_cap": {}', '"block_followups_before_cap": false', '"reviewer_runs_ci_suites": "yes"',
           '"chain_automatic_merges": true', '"changelog_fragment_dir": "changes"', '"changelog_fragment_dir": "a/b/"',
           '"changelog_fragment_dir": "../x"', '"changelog_fragment_dir": "a//b"', '"changelog_fragment_dir": ""',
           '"auto_activating_exclude": ["docs/**"]', '"auto_activating_exclude": []', '"auto_activating_exclude": ["./docs"]',
           '"auto_activating_exclude": ["!docs"]', '"auto_activating_exclude": ["a b"]', '"auto_activating_exclude": ["a;b"]',
           '"auto_activating_exclude": ["a,b"]', '"auto_activating_exclude": ["{a,b}"]', '"auto_activating_exclude": ["a/../b"]',
           '"auto_activating_exclude": ["***"]', '"auto_activating_exclude": ["a:b"]', '"auto_activating_exclude": ["[a"]',
           '"auto_activating_exclude": ["[]"]', '"auto_activating_exclude": ["[z-a]"]', '"auto_activating_exclude": ["[!a]"]',
           '"auto_activating_exclude": ["[^a]"]', '"auto_activating_exclude": ["[a-c]*"]', '"auto_activating_exclude": ["src/"]',
           '"auto_activating_exclude": ["/abs"]', '"auto_activating_exclude": ["~x"]', '"auto_activating_exclude": ["a//b"]',
           '"auto_activating_exclude": ["a/./b"]', '"auto_activating_exclude": ["a\\\\b"]', '"auto_activating_exclude": ["a\\tb"]',
           '"auto_activating_exclude": ["`a;b`"]', '"auto_activating_exclude": ["(a;b)"]', '"auto_activating_exclude": ["[a;b]"]',
           '"auto_activating_exclude": ["[link](x)"]', '"auto_activating_exclude": ["source:x"]', '"auto_activating_exclude": ["class:x"]',
           '"auto_activating_exclude": [5]', '"auto_activating_exclude": "docs"', '"auto_activating_exclude": ["a**b", "**/x", "x/**"]',
           '"auto_activating_exclude": ["\u00e9*"]', '"auto_activating_exclude": ["a\\u0000b"]', '"auto_activating_exclude": ["a\\u200bb"]',
           '"hygiene_paths": ["docs/**", "x"]', '"hygiene_paths": ["x y"]', '"hygiene_paths": ["!x"]',
           '"text_only_paths": ["docs/"]', '"text_only_paths": ["a/b", "c"]', '"text_only_paths": ["a b"]', '"text_only_paths": "x"',
           '"after_cap_blocking": ["security"]', '"after_cap_blocking": ["security", "security"]', '"after_cap_blocking": ["hang"]',
           '"after_cap_blocking": []', '"after_cap_blocking": [["security"]]', '"after_cap_nonblocking": ["follow-up"]',
           '"after_cap_nonblocking": ["follow-up", "accepted-risk"]', '"after_cap_nonblocking": ["accepted-risk"]',
           '"after_cap_nonblocking": []', '"after_cap_nonblocking": ["follow-up", "other"]', '"after_cap_nonblocking": [{}]',
           '"max_self_passes": 0', '"max_self_passes": -1', '"max_self_passes": 99999999999', '"max_self_passes": false',
           '"cross_family_high_risk": true', '"cross_family_high_risk": "strict"', '"cross_family_high_risk": "loose"',
           '"allow_authorized_exception": true', '"allow_authorized_exception": null',
           '"by_harness": {"a": {"cross_family_high_risk": true}}', '"by_harness": {"a": {"cross_family_high_risk": "strict"}}',
           '"by_harness": {"a": {"cross_family_high_risk": "x"}}', '"by_harness": {"a": {"other": true}}',
           '"by_harness": {"a": {"other": true, "cross_family_high_risk": true}}', '"by_harness": {"a": {}}',
           '"by_harness": {"a": 5}', '"by_harness": {"-a": {"cross_family_high_risk": true}}', '"by_harness": {}',
           '"by_harness": []', '"by_harness": {"a.b_c-d": {"cross_family_high_risk": false}}',
           '"future_option": true', '"future_option": {"x": 1}', '"max_rounds": 2, "max_rounds": 3', '"max_rounds": NaN',
           '"max_rounds": 1e2', '"max_rounds": 99999999999999999999999999', '"on_cap": "close-and-redesign"', '"on_cap": "final-review"',
           '"after_cap_nonblocking": ["follow-up", "follow-up"]', '"changelog_fragment_dir": 5', '"text_only_paths": [5]',
           '"auto_activating_exclude": ["{a"]', '"auto_activating_exclude": ["a}"]', '"auto_activating_exclude": ["[a[!b]]"]',
           '"auto_activating_exclude": [")a;b"]', '"auto_activating_exclude": ["a]b;c"]', '"auto_activating_exclude": ["a(b;c)"]',
           '"auto_activating_exclude": ["a`;`b"]', '"hygiene_paths": [5]', '"hygiene_paths": "x"', '"after_cap_blocking": [5]',
           '"after_cap_blocking": ["security", "data-loss", "regression-vs-base"]', '"round_counting": "review"']
RAW_OPTIONS = ["[" * 100000, '{"a":' * 100000, "", "{}", "[]", "null", "5", '"x"', "{", "{'a': 1}", "{\"a\": }", "[" * 2000, "{\"a\":" * 600 + "1" + "}" * 600,
               '{"post_cap_fix_review": "once"} trailing', '{"post_cap_fix_review": "once",}', '{"followup_target": "x"}',
               '{"post_cap_fix_review": "once", "followup_target": "x"}', '{"followup_target": "x", "post_cap_fix_review": "never"}']
OTHER = ["- Repo-name: demo", "- Implement: x", "- Retro lanes: {\"default\": \"direct\"}", "- Retro land: x", "- Known failures: /a/ => b",
         "- High risk: db/**", "- Unknown-key: value", "- Review-signal: x", "- Review-attest: reviewer", "- Retro: {}",
         "- Review-options: {\"post_cap_fix_review\": \"once\"}", "- Review-options: {\"followup_target\": \"x\"}",
         "- Review-options: {\"post_cap_fix_review\": \"once\"}", "  continuation of the previous line", "\tmore",
         "    - nested bullet", "+ plus bullet", "Review-options: indented", "  Review-options: indented gate",
         "  Retro lanes: indented", "  Retro: indented", "  | review options | x |", "  review_signal: x", "# Heading", "## Heading",
         "", "free text before", "```", "~~~~", "```json", "- Skill-version: >=0.1.0", "malformed: line", "- no colon", "-  : empty key",
         "- **Review-options**: {\"post_cap_fix_review\": \"never\"}", "* Review-options: {\"post_cap_fix_review\": \"never\"}",
         "- review-options: {\"post_cap_fix_review\": \"never\"}", "- Review-options:", "> quoted", "1. numbered", "| a | b |", "\u00a0- nbsp",
         "- Review-options: {\"post_cap_fix_review\": \"once\"} \u2028 split", "  \x1f", "\x0b", "\u2003", " \u2003x", "- Skill-version: >=",
         "  0.124.0", "  ```", "  - nested", "  + plus", "\t- tab nested", "-\tReview-options: {}", "- Review-options:\t{}"]


def option_line(rng):
    return "- Review-options: {" + ", ".join(rng.sample(OPTIONS, rng.randint(1, 3))) + "}"


class TestMatchesTheScripts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = SCRIPTS / "orch.py"
        cls.orch = None
        if path.is_file():
            spec = importlib.util.spec_from_file_location("orch_for_policy_oracle", path)
            cls.orch = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(cls.orch)
        cls.oracle = Oracle("repo_policy")

    @classmethod
    def tearDownClass(cls):
        cls.oracle.save()

    def compare(self, root, label, *, frozen=True):
        new = repo_policy.load_repo_policy(root)
        new_report = Report()
        repo_checks.check_skill_version_policy(root, new_report)
        answer, old_answer = (seen(new), new_report.render()), ABSENT
        if self.orch:
            old = self.orch._load_repo_policy(os.fspath(root), check_fs=False)
            old_report = Report()
            old_check(root, old_report, old)
            old_answer = (seen(old), old_report.render())
        self.oracle.check(self, self._testMethodName, label, answer, old_answer, frozen=frozen)
        return answer

    def policy_in(self, tmp, name, text, *, dot=False):
        root = Path(tmp, name)
        root.mkdir()
        target = root / ".agents/orchestration.md" if dot else root / "AGENTS.md"
        target.parent.mkdir(exist_ok=True)
        target.write_text(text if dot else "## Orchestration\n" + text, encoding="utf-8")
        return root

    def test_a_policy_in_either_file_reads_the_same(self):
        rng = random.Random(618)
        bodies = []
        for _ in range(250):
            lines = [rng.choice(SKILL + OTHER) for _ in range(rng.randint(0, 3))]
            lines.insert(rng.randint(0, len(lines)), option_line(rng))
            if rng.random() < 0.7:
                lines.insert(rng.randint(0, len(lines)), rng.choice(SKILL))
            if rng.random() < 0.3:
                lines.append(rng.choice(OTHER))
            bodies.append("\n".join(lines) + "\n")
        bodies += [f"- Review-options: {raw}\n" for raw in RAW_OPTIONS]
        bodies += [f"- Review-options: {{{option}}}\n" for option in OPTIONS]
        bodies += [f"{skill}\n- Review-options: {{\"post_cap_fix_review\": \"once\", \"followup_target\": \"x\"}}\n" for skill in SKILL]
        with tempfile.TemporaryDirectory() as tmp:
            for index, body in enumerate(bodies):
                for dot in (False, True):
                    root = self.policy_in(tmp, f"{index}-{dot}", body, dot=dot)
                    self.compare(root, f"{dot}: {body[:300]!r}")

    def test_every_option_value_is_judged_alone_and_with_a_note_due(self):
        with tempfile.TemporaryDirectory() as tmp:
            for index, option in enumerate(OPTIONS):
                for extra in ("", ', "post_cap_fix_review": "once"'):
                    body = f"- Review-options: {{{option}{extra}}}\n"
                    self.compare(self.policy_in(tmp, f"o{index}{len(extra)}", body), body)

    def test_values_over_several_lines_and_marked_up_keys_read_the_same(self):
        once = '{"post_cap_fix_review": "once"}'
        bodies = ["- Skill-version: >=\n  0.124.0\n- Review-options: " + once + "\n",
                  "- Skill-version: >=0.\n\t124.0\n- Review-options: " + once + "\n",
                  '- Review-options: {"post_cap_fix_review":\n  "once"}\n',
                  '- Review-options: {"followup_target": "a\n b"}\n- Skill-version: >=0.94.0\n',
                  '- Review-options: {"post_cap_fix_review":\n```\nx\n```\n  "once"}\n',
                  '- Review-options: {"post_cap_fix_review":\n~~~\nx\n~~~\n  "once"}\n',
                  "- Review-options: " + once + "\n````\n```\n- Skill-version: >=9.0.0\n```\n````\n",
                  "- Review-options: " + once + "\n```\n~~~\n- Skill-version: >=9.0.0\n~~~\n```\n",
                  "- Review-options: " + once + "\n~~~\n```\n- Skill-version: >=9.0.0\n```\n~~~\n",
                  "- Review-options: " + once + "\n```\n- Skill-version: >=9.0.0\n``\n- Skill-version: >=9.0.0\n```\n",
                  "- Review-options: " + once + "\n   ```\n- Skill-version: >=9.0.0\n   ```\n- Skill-version: >=0.1.0\n",
                  "- Review-options: " + once + "\n    ```\n- Skill-version: >=9.0.0\n    ```\n",
                  "- Review-options: " + once + "\n```x\n- Skill-version: >=9.0.0\n```\n",
                  "- Review-options: " + once + "\n```\n- Skill-version: >=9.0.0\n``` x\n- Skill-version: >=9.0.0\n"]
        for key in ("Skill-version", "Review-options"):
            value = ">=0.124.0" if key == "Skill-version" else once
            for mark in ("**", "__", "`", "**`", "__**", "* *", "** x **", "****", "*", "_", " "):
                other = "- Review-options: " + once if key == "Skill-version" else "- Skill-version: >=0.124.0"
                bodies.append(f"- {mark}{key}{mark}: {value}\n{other}\n")
                bodies.append(f"{other}\n* {mark}{key.lower()}{mark} : {value}\n")
        with tempfile.TemporaryDirectory() as tmp:
            for index, body in enumerate(bodies):
                for dot in (False, True):
                    self.compare(self.policy_in(tmp, f"{index}-{dot}", body, dot=dot), body)

    def test_an_empty_policy_file_still_wins_over_agents_md(self):
        with tempfile.TemporaryDirectory() as tmp:
            for text in ("", "\n", "# no bullets\n"):
                root = self.policy_in(tmp, f"empty{len(text)}", '- Review-options: {"post_cap_fix_review": "once"}\n')
                (root / ".agents").mkdir()
                (root / ".agents/orchestration.md").write_text(text, encoding="utf-8")
                self.compare(root, repr(text))
            root = self.policy_in(tmp, "device", '- Review-options: {"post_cap_fix_review": "once"}\n')
            (root / "AGENTS.md").unlink()
            (root / "AGENTS.md").symlink_to("/dev/null")
            self.compare(root, "AGENTS.md is a device")

    def test_the_section_of_agents_md_is_found_as_the_script_finds_it(self):
        option = '- Review-options: {"post_cap_fix_review": "once"}\n'
        texts = ["", "# Title\n", f"## Orchestration\n{option}", f"## orchestration ##\n{option}", f"##  Orchestration  \n{option}",
                 f"### Orchestration\n{option}", f"## Orchestration extra\n{option}", f"# x\n## Orchestration\n{option}## Next\n- Skill-version: >=9.0.0\n",
                 f"## Orchestration\n```\n## Next\n```\n{option}", f"## Orchestration\n~~~\n{option}~~~\n- Skill-version: >=0.1.0\n",
                 f"## Orchestration\n````\n```\n{option}````\n{option}", f"## Orchestration\n{option}# Next\n- Skill-version: >=0.1.0\n",
                 f"## Orchestration\n   ```\n{option}   ```\n{option}", f"## Orchestration\n{option}## Orchestration\n- Skill-version: >=0.1.0\n",
                 f"## Orchestration\n### Sub\n{option}", f"## Orchestration\n#### Sub\n{option}# End\n- Skill-version: >=9.0.0\n",
                 f"## Orchestration\n````\n```\n## Next\n```\n````\n{option}", f"## Orchestration\n```\n~~~\n## Next\n~~~\n```\n{option}",
                 f"## Orchestration\n~~~\n```\n## Next\n```\n~~~\n{option}", f"## Orchestration\n```\n## Next\n``\n{option}",
                 f"## Orchestration\n```\n## Next\n```  \n{option}", f"## Orchestration\n```\n## Next\n``` x\n{option}",
                 f"\ufeff## Orchestration\n{option}", f"## Orchestration\r\n{option}".replace("\n", "\r\n"), "## Orchestration\n", "## Orchestration"]
        with tempfile.TemporaryDirectory() as tmp:
            for index, text in enumerate(texts):
                root = Path(tmp, str(index))
                root.mkdir()
                (root / "AGENTS.md").write_text(text, encoding="utf-8", newline="")
                self.compare(root, repr(text))
                both = Path(tmp, f"both{index}")
                (both / ".agents").mkdir(parents=True)
                (both / "AGENTS.md").write_text(text, encoding="utf-8", newline="")
                (both / ".agents/orchestration.md").write_text("- Skill-version: >=0.1.0\n" + option, encoding="utf-8")
                self.compare(both, f"both {text!r}")

    def test_unreadable_and_odd_policy_files_read_the_same(self):
        option = '- Review-options: {"post_cap_fix_review": "once"}\n'
        with tempfile.TemporaryDirectory() as tmp:
            def make(name):
                root = Path(tmp, name)
                root.mkdir()
                return root

            self.compare(make("empty"), "no policy")
            root = make("dot-dir")
            (root / ".agents/orchestration.md").mkdir(parents=True)
            self.compare(root, "directory")
            root = make("dangling")
            (root / ".agents").mkdir()
            (root / ".agents/orchestration.md").symlink_to(root / "gone")
            self.compare(root, "dangling symlink")
            root = make("linked")
            (root / ".agents").mkdir()
            (root / "real.md").write_text(option, encoding="utf-8")
            (root / ".agents/orchestration.md").symlink_to(root / "real.md")
            self.compare(root, "symlink to a file")
            root = make("agents-file")
            (root / ".agents").write_text("x", encoding="utf-8")
            self.compare(root, ".agents is a file")
            for mode in (0o200, 0o000, 0o444, 0o644):
                for name, rel in (("dot", ".agents/orchestration.md"), ("agents", "AGENTS.md")):
                    root = make(f"{name}{mode:o}")
                    path = root / rel
                    path.parent.mkdir(exist_ok=True)
                    path.write_text(("## Orchestration\n" if name == "agents" else "") + option, encoding="utf-8")
                    path.chmod(mode)
                    label = f"{rel} mode {mode:o}"
                    privileged = os.geteuid() == 0
                    answer = self.compare(root, label, frozen=not privileged)
                    path.chmod(0o644)
                    if privileged:
                        # Root can read the restrictive modes, unlike the fixture recorder.
                        readable = self.compare(root, f"{rel} readable as root", frozen=False)
                        self.assertEqual(answer, readable, label)
                        self.assertIn("Review-options.post_cap_fix_review requires 0.124.0", "\n".join(answer[1]))
            root = make("agents-dir")
            (root / "AGENTS.md").mkdir()
            self.compare(root, "AGENTS.md directory")
            for name, data in (("bad-utf8", b"## Orchestration\n- Repo-name: \xff\xfe\n" + option.encode()), ("bom", b"\xef\xbb\xbf## Orchestration\n" + option.encode()),
                               ("nul", b"## Orchestration\n- Repo-name: a\x00b\n" + option.encode()), ("cr", b"## Orchestration\r\n" + option.encode().replace(b"\n", b"\r\n")),
                               ("bad-option", b'## Orchestration\n- Review-options: {"followup_target": "\xff"}\n')):
                for rel in ("AGENTS.md", ".agents/orchestration.md"):
                    root = make(f"{name}-{rel[0]}")
                    path = root / rel
                    path.parent.mkdir(exist_ok=True)
                    path.write_bytes(data)
                    self.compare(root, f"{name} in {rel}")


class TestWorksWithoutTheScripts(unittest.TestCase):
    def test_the_check_runs_with_the_script_loader_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp, patch("importlib.util.spec_from_file_location") as loader:
            root = Path(tmp)
            (root / "AGENTS.md").write_text('## Orchestration\n- Review-options: {"post_cap_fix_review": "once"}\n', encoding="utf-8")
            report = Report()
            repo_checks.check_skill_version_policy(root, report)
            self.assertIn("Review-options.post_cap_fix_review requires 0.124.0", "\n".join(report.render()))
            loader.assert_not_called()

    def test_the_module_imports_only_the_standard_library_and_the_version_helper(self):
        tree = ast.parse(Path(REPO_ROOT, "tools/repo_policy.py").read_text(encoding="utf-8"))
        modules = {alias.name for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names}
        modules |= {"." * node.level + (node.module or "") for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)}
        self.assertEqual(modules, {"json", "os", "re", "stat", ".repo_terms"})
        text = Path(REPO_ROOT, "tools/repo_checks.py").read_text(encoding="utf-8")
        self.assertNotIn("load_orch", text)
        self.assertNotIn("_load_repo_policy", text)

    def test_the_module_imports_in_a_tree_with_no_skill(self):
        with tempfile.TemporaryDirectory() as tmp:
            package = Path(tmp, "tools")
            package.mkdir()
            for name in ("__init__", "repo_policy", "repo_terms"):
                source = Path(REPO_ROOT, "tools", f"{name}.py")
                (package / f"{name}.py").write_bytes(source.read_bytes() if source.exists() else b"")
            code = "from tools import repo_policy; assert repo_policy.load_repo_policy('.')['found'] is False"
            run = subprocess.run([sys.executable, "-c", code], cwd=tmp, capture_output=True, text=True,
                                 env={"PATH": os.environ.get("PATH", ""), "PYTHONPATH": tmp, "PYTHONSAFEPATH": ""})
            self.assertEqual(run.returncode, 0, run.stderr)


if __name__ == "__main__":
    unittest.main()
