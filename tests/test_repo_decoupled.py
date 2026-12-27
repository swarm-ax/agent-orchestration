"""The repository checks read YAML, private terms and skill versions without importing the skill's scripts.

While scripts/ still exists, each local copy must answer exactly as the script it replaces; the recorded answers
(tests/fixtures/oracle/repo_decoupled.json) keep that comparison after scripts/ is gone.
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
from tests._oracle import ABSENT, Oracle, canon  # noqa: E402
from tools import repo_markdown, repo_terms, repo_yaml  # noqa: E402
from tools.repo_common import Report  # noqa: E402

setUpModule = isolate_module
SCRIPTS = Path(REPO_ROOT, "skills/agent-orchestration/scripts")
RETIRED = ("orch_assets_yaml", "orch_private_terms", "orch_policy_version")


def script(name):
    spec = importlib.util.spec_from_file_location(f"{name}_for_decoupled_test", SCRIPTS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def outcome(call, *args, **kwargs):
    try:
        return "ok", call(*args, **kwargs)
    except Exception as exc:  # noqa: BLE001 - the answer includes how the call fails
        return "raises", type(exc).__name__, str(exc)


def tracked(*patterns):
    out = subprocess.run(["git", "ls-files", "-z", "--", *patterns], cwd=REPO_ROOT, capture_output=True, text=True, check=True)
    return sorted(path for path in out.stdout.split("\0") if path)


def parse_yaml(call, text):
    seen = []
    return outcome(call, text), outcome(call, text, diagnostics=seen), seen


def yaml_mutations(texts):
    rng = random.Random(618)
    mutated = []
    for text in texts:
        lines = text.split("\n")
        for _ in range(12):
            edited = list(lines)
            for _ in range(rng.randint(1, 3)):
                at = rng.randrange(len(edited))
                edited[at] = rng.choice((
                    edited[at][1:], "  " + edited[at], edited[at] + " [", edited[at].replace(":", ": {"),
                    "\t" + edited[at], edited[at] + " # c", "", edited[at].replace("- ", "-"), "key: 'x", ">",
                ))
            mutated.append("\n".join(edited))
    return mutated


class TestMatchesTheScripts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.oracle = Oracle("repo_decoupled")

    @classmethod
    def tearDownClass(cls):
        cls.oracle.save()

    def agree(self, label, answer, old=ABSENT, tmp=None, frozen=True):
        shorten = (lambda value: canon(value).replace(tmp, "<tmp>")) if tmp else canon
        self.oracle.check(self, self._testMethodName, label, shorten(answer), old if old is ABSENT else shorten(old), frozen=frozen)

    def test_tracked_yaml_matches_the_live_script(self):
        path = SCRIPTS / "orch_assets_yaml.py"
        if not path.is_file():
            self.skipTest("tracked YAML changes with the checkout and requires the live parser")
        old = script("orch_assets_yaml").parse_assets_yaml
        texts = [Path(REPO_ROOT, rel).read_text(encoding="utf-8") for rel in tracked("*.yaml", "*.yml")]
        self.assertTrue(texts)
        for text in texts + yaml_mutations(texts):
            self.agree(text[:200], parse_yaml(repo_yaml.parse_assets_yaml, text), parse_yaml(old, text), frozen=False)

    def test_yaml_parses_the_fixed_corpus_and_its_mutations(self):
        old = script("orch_assets_yaml").parse_assets_yaml if (SCRIPTS / "orch_assets_yaml.py").is_file() else None
        texts = ["", "\ufeffa: 1", "a: 1\na: 2", "a: [1, 2", "- a\n- b", "a:\n  - b: 1\n    c: 2", "a: |\n  x", "%YAML 1.2\n---\na: 1\n..."]
        scalars = ["+10", "-10", "10", "0", "-0", "+0", "010", "1_0", "0x10", "0o7", "1.5", "-1.5", "1e3", ".5", "5.", "true", "True", "false",
                   "null", "Null", "~", "", "'1'", '"1"', "'+10'", "yes", "no", "on", "off", ".inf", ".nan", "1:2", "2026-01-01", "\u0661.\u0665", "1.\u0665", "\u0661.5", "-\u0661.5", "\u0661\u0662\u0663", "-\u0661", "\u0661\u0660", "1x5", "1,5", "+1.5", "-.5", "1.5.2", "--1", "1 0", "a b", "a #b", "- x",
                   "[1, +2, -3]", "{a: +1, b: '-2'}", "[]", "{}", "'", '"a\\n"', "a: b"]
        texts += [f"a: {scalar}\nb:\n  - {scalar}\n  - k: {scalar}" for scalar in scalars]
        texts += [f"preferences:\n  retry_delta: {scalar}" for scalar in scalars]
        self.assertGreater(len(texts), 100)
        for text in texts + yaml_mutations(texts):
            self.agree(text[:200], parse_yaml(repo_yaml.parse_assets_yaml, text), parse_yaml(old, text) if old else ABSENT)

    def test_terms_are_read_and_matched_as_the_script_does(self):
        old = script("orch_private_terms") if (SCRIPTS / "orch_private_terms.py").is_file() else None
        pair = lambda call_new, call_old, *args: (outcome(call_new, *args), outcome(call_old, *args) if old else ABSENT)  # noqa: E731
        bodies = {"empty": "", "plain": "alpha\nBeta\n", "comments": "# no\n  alpha  \n\n#x\nGamma", "bom": "\ufeffAlpha\nSTRASSE\u00df\n",
                  "folded": "STRA\u00dfE\n\u0130stanbul\n"}
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            for name, body in bodies.items():
                path = home / name
                path.write_text(body, encoding="utf-8")
                self.agree(name, *pair(repo_terms.load_terms, old and old.load_terms, str(path)), tmp=tmp)
            bad = home / "bad"
            bad.write_bytes(b"\xff\xfe\x00bad")
            self.agree("bad", *pair(repo_terms.load_terms, old and old.load_terms, str(bad)), tmp=tmp)
            missing = str(home / "missing")
            self.agree("missing", *pair(repo_terms.load_terms, old and old.load_terms, missing), tmp=tmp)
            self.agree("directory", *pair(repo_terms.load_terms, old and old.load_terms, str(home)), tmp=tmp)
            for env in ({"AO_PRIVATE_TERMS": str(home / "plain")}, {"AO_PRIVATE_TERMS": ""}):
                with patch.dict(os.environ, {"HOME": str(home), **env}):
                    self.agree(str(env), *pair(repo_terms.load_terms, old and old.load_terms), tmp=tmp)
        terms = {"alpha", "stra\u00dfe"}
        for text in ("an ALPHA here", "STRASSE", "Stra\u00dfe", "none", "", "ALP\u0048A"):
            for known in (terms, set()):
                self.agree(text, repo_terms.contains_term(text, known), old.contains_term(text, known) if old else ABSENT)

    def test_versions_compare_as_the_script_does(self):
        old = script("orch_policy_version") if (SCRIPTS / "orch_policy_version.py").is_file() else None
        values = ["", "0.0.0", "1.2.3", "01.2.3", "1.2", "1.2.3.4", "10.0.0", "9.0.0", ">=1.2.3", ">=", ">=01.2.3",
                  ">= 1.2.3", "<=1.2.3", None, 3, ["1.2.3"], "1.2.3\n", ">=1.2.3\n", "\u0661.2.3", ">=0.124.0", ">=0-124-0", "1-2-3", "1_2_3", "1 2 3", "1.2.\u0663", ">=1,2,3", "x.y.z", "1.2.", "1..3", ".2.3", ">=1.2.", ">=.."]
        for value in values:
            for name in ("installed_version", "minimum_version"):
                self.agree(f"{name} {value!r}", getattr(repo_terms, name)(value), getattr(old, name)(value) if old else ABSENT)


class TestWorksWithoutTheScripts(unittest.TestCase):
    def test_the_rules_run_with_the_script_loader_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp, patch("importlib.util.spec_from_file_location") as loader:
            root = Path(tmp)
            (root / "skills/demo").mkdir(parents=True)
            (root / "skills/demo/catalog.yaml").write_text(
                "models:\n  - id: Demo-One\n    aliases: [Demo-Alias, other]\n", encoding="utf-8")
            report = Report()
            self.assertEqual(repo_markdown.catalog_ids(str(root), report), {"demo-one", "demo-alias", "other"})
            self.assertEqual(report.errors, [])
            example = "preferences:\n  # limit: 3  # how many\n  alpha:\n    beta: 1\n"
            self.assertEqual(repo_markdown.preference_examples(example, {"alpha"}), {"alpha", "alpha.beta", "limit"})
            terms = root / "terms.txt"
            terms.write_text("forbidden\n", encoding="utf-8")
            listing = "ok.md\0bad.md\0"
            (root / "ok.md").write_text("fine\n", encoding="utf-8")
            (root / "bad.md").write_text("a Forbidden word\n", encoding="utf-8")
            report = Report()
            repo_markdown.check_private_terms(str(root), report, lambda *_args: (0, listing), str(terms))
            self.assertEqual(len(report.errors), 1)
            self.assertIn("bad.md:1: private term", report.errors[0])
            loader.assert_not_called()

    def test_the_local_modules_import_nothing_from_the_skill_and_no_check_names_the_retired_scripts(self):
        for name in ("repo_yaml", "repo_terms"):
            tree = ast.parse(Path(REPO_ROOT, "tools", f"{name}.py").read_text(encoding="utf-8"))
            modules = {alias.name.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names}
            modules |= {node.module.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.ImportFrom) and node.module}
            self.assertLessEqual(modules, {"os", "re"}, name)
        for rel in tracked("tools/*.py"):
            text = Path(REPO_ROOT, rel).read_text(encoding="utf-8")
            for retired in RETIRED:
                if rel not in ("tools/repo_yaml.py", "tools/repo_terms.py"):
                    self.assertNotIn(f'"{retired}"', text, rel)

    def test_the_modules_import_in_a_tree_with_no_skill(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("repo_yaml", "repo_terms"):
                Path(tmp, f"{name}.py").write_bytes(Path(REPO_ROOT, "tools", f"{name}.py").read_bytes())
            code = "import repo_yaml, repo_terms; assert repo_yaml.parse_assets_yaml('a: 1') == {'a': 1}"
            run = subprocess.run([sys.executable, "-c", code], cwd=tmp, capture_output=True, text=True,
                                 env={"PATH": os.environ.get("PATH", ""), "PYTHONPATH": tmp, "PYTHONSAFEPATH": ""})
            self.assertEqual(run.returncode, 0, run.stderr)


if __name__ == "__main__":
    unittest.main()
