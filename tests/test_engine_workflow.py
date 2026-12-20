"""Keep workflow path filters aligned with their Python entry points."""

import ast
from fnmatch import fnmatchcase
from pathlib import Path
import shlex
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = Path("skills/agent-orchestration/scripts")


def local_imports(path):
    tree = ast.parse((ROOT / path).read_text())
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            package = node.module or ""
            if node.level:
                package = ".".join((*path.parts[:-node.level], package)).rstrip(".")
            names = [package, *(f"{package}.{alias.name}" for alias in node.names)]
        elif isinstance(node, ast.Call) and path.parts[0] in ("engine", "tests"):
            loader = getattr(node.func, "attr", None) or getattr(node.func, "id", None)
            if loader == "_sibling_module":
                yield SCRIPTS / (ast.literal_eval(node.args[0]) + ".py")
            if loader not in ("import_module", "__import__"):
                continue
            names = [ast.literal_eval(node.args[0])]
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            if node.value.endswith(".py") and node.value.split("/")[-1].startswith("orch"):
                yield SCRIPTS / node.value.split("/")[-1]
            continue
        else:
            continue
        for name in names:
            module = Path(*name.split("."))
            for base in (Path(), SCRIPTS, path.parent):
                candidate = base / module
                if candidate.name and (ROOT / candidate.with_suffix(".py")).is_file():
                    yield candidate.with_suffix(".py")
                if (ROOT / candidate / "__init__.py").is_file():
                    yield candidate / "__init__.py"


class SuitePaths(unittest.TestCase):
    def check_suite(self, workflow, roots, required):
        commands = (ROOT / workflow).read_text().replace("\\\n", " ")
        diff = commands.split("HEAD --", 1)[1].splitlines()[0]
        patterns = shlex.split(diff)
        pending = set()
        for line in commands.splitlines():
            if "python3 " not in line:
                continue
            args = shlex.split(line.split("python3 ", 1)[1])
            if args[0] == "-I":
                pending.add(Path(args[1]))
                continue
            self.assertEqual(args[0], "-m", line)
            if args[1] == "venv":
                continue
            targets = args[2:] if args[1] == "unittest" else args[1:]
            targets = [arg for arg in targets if not arg.startswith("-")]
            self.assertTrue(targets)
            for target in targets:
                self.assertRegex(target, r"^tests\.\w+")
                module = Path(*target.split("."))
                while module.name and not (ROOT / module.with_suffix(".py")).is_file():
                    module = module.parent
                self.assertTrue(module.name, target)
                pending.add(module.with_suffix(".py"))
        self.assertLessEqual(roots, {str(path) for path in pending})
        if "engine/" in required:
            pending.add(Path("engine/bridge.py"))
        paths = {Path("tests/__init__.py"), workflow}
        while pending:
            path = pending.pop()
            paths.add(path)
            pending.update(set(local_imports(path)) - paths)

        missing = {str(path) for path in paths if not any(
            fnmatchcase(str(path), pattern + "*" if pattern.endswith("/") else pattern)
            for pattern in patterns
        )}
        missing.update(({f"{SCRIPTS}/"} | required) - set(patterns))
        self.assertFalse(missing, sorted(missing))

    def test_native_dependencies(self):
        self.check_suite(
            Path(".github/workflows/native-engine.yml"),
            {"engine/tooling/bridge_checks.py", "tests/test_engine_oracle.py"},
            {"engine/", "tests/fixtures/", "skills/agent-orchestration/SKILL.md"},
        )

    def test_concurrency_dependencies(self):
        self.check_suite(
            Path(".github/workflows/concurrency.yml"),
            {"tests/test_concurrency_contract.py", "tests/test_concurrency_recovery.py", "tests/_projected_load.py"},
            set(),
        )
