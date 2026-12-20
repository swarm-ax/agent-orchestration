"""Keep the native workflow's opt-out aligned with its Python entry points."""

import ast
from fnmatch import fnmatchcase
from pathlib import Path
import shlex
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = Path("skills/agent-orchestration/scripts")
WORKFLOW = (ROOT / ".github/workflows/native-engine.yml").read_text()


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
            # The bridge and its tests also load named adapters without import statements.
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


class NativeWorkflow(unittest.TestCase):
    def test_suite_paths_cover_python_dependencies(self):
        commands = WORKFLOW.replace("\\\n", " ")
        suites = [line for line in commands.splitlines() if "unittest" in line]
        self.assertTrue(suites)
        pending = {Path("engine/tooling/bridge_checks.py"), Path("engine/bridge.py")}
        for suite in suites:
            args = shlex.split(suite)
            self.assertIn("unittest", args)
            targets = [arg for arg in args[args.index("unittest") + 1:] if not arg.startswith("-")]
            self.assertTrue(targets)
            for target in targets:
                self.assertRegex(target, r"^tests\.\w+")
                module = Path(*target.split("."))
                while module.name and not (ROOT / module.with_suffix(".py")).is_file():
                    module = module.parent
                self.assertTrue(module.name, target)
                pending.add(module.with_suffix(".py"))
        paths = {Path("tests/__init__.py")}
        while pending:
            path = pending.pop()
            paths.add(path)
            pending.update(set(local_imports(path)) - paths)

        diff = commands.split("HEAD --", 1)[1].splitlines()[0]
        patterns = shlex.split(diff)
        missing = sorted(str(path) for path in paths if not any(
            fnmatchcase(str(path), pattern + "*" if pattern.endswith("/") else pattern)
            for pattern in patterns
        ))
        self.assertFalse(missing, missing)
