"""Keep workflow path filters aligned with their Python entry points."""

import ast
from fnmatch import fnmatchcase
import json
from pathlib import Path
import re
import shlex
import unittest

from tools import unit_shards, validation_key

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = Path("skills/agent-orchestration/scripts")


def local_imports(path):
    return python_imports(path, ast.parse((ROOT / path).read_text()))


def command_handler_modules(tree, call):
    """Resolve orch_core's dispatcher through its literal command table."""
    for function in tree.body:
        if not isinstance(function, ast.FunctionDef) or function.name != "_run_command_body":
            continue
        nodes = list(ast.walk(function))
        if call not in nodes:
            continue
        assignments = {node for node in nodes if isinstance(node, ast.Name) and node.id == "module"
                       and isinstance(node.ctx, ast.Store)}
        template = ast.parse('module, separator, handler = _COMMAND_HANDLERS[a.cmd].rpartition(".")').body[0]
        if len(assignments) != 1 or not any(ast.dump(node) == ast.dump(template) for node in nodes):
            break
        for node in tree.body:
            if isinstance(node, ast.Assign) and ast.dump(node.targets[0]) == ast.dump(ast.Name(
                id="_COMMAND_HANDLERS", ctx=ast.Store(),
            )):
                return {module for value in ast.literal_eval(node.value).values()
                        if (module := value.rpartition(".")[0])}
    raise AssertionError("Cannot resolve orch_core.py command handler modules")


def python_imports(path, tree):
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            package = node.module or ""
            if node.level:
                package = ".".join((*path.parts[:-node.level], package)).rstrip(".")
            names = [package, *(f"{package}.{alias.name}" for alias in node.names)]
        elif isinstance(node, ast.Call):
            loader = getattr(node.func, "attr", None) or getattr(node.func, "id", None)
            if loader not in ("_sibling_module", "import_module", "__import__"):
                continue
            argument = node.args[0] if node.args else None
            if isinstance(argument, ast.Constant) and isinstance(argument.value, str):
                names = [argument.value]
            elif (path == SCRIPTS / "orch_core.py" and loader == "_sibling_module"
                  and isinstance(argument, ast.Name) and argument.id == "module"):
                names = command_handler_modules(tree, node)
            else:
                raise AssertionError(f"{path}:{node.lineno}: {loader} requires a literal module name")
            if loader == "_sibling_module":
                yield from (SCRIPTS / f"{name}.py" for name in names)
                continue
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            if node.value.endswith(".py") and node.value.split("/")[-1].startswith("orch"):
                yield SCRIPTS / node.value.split("/")[-1]
            if re.fullmatch(r"orch_\w+", node.value):
                sibling = SCRIPTS / f"{node.value}.py"
                if (ROOT / sibling).is_file():
                    yield sibling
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


ENGINE_LITERAL = re.compile(r"(?<![\w-])engine/[.@\w/-]+")


def engine_references(tree):
    """Collect direct path literals and resolve literal joins rooted at engine."""
    nodes = list(ast.walk(tree))
    bindings = {}

    def joined_parts(node):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return node.value.removeprefix("./")
        if isinstance(node, ast.Name):
            return bindings.get(node.id, "")
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            return join((node.left, node.right))
        if isinstance(node, ast.Call) and getattr(node.func, "id", None) in {"Path", "PurePath"}:
            return join(node.args)
        if isinstance(node, ast.Call) and getattr(node.func, "attr", None) == "joinpath":
            return join((node.func.value, *node.args))
        return ""

    def join(parts):
        return "/".join(filter(None, (joined_parts(part) for part in parts)))

    # Resolve aliases such as ENGINE = ROOT / "engine"; NODE = ENGINE / "node_modules/...".
    # Only follow simple local names rooted at engine and stop at dynamic suffixes.
    while True:
        before = bindings.copy()
        for node in nodes:
            if not isinstance(node, ast.Assign):
                continue
            value = joined_parts(node.value)
            if value == "engine" or value.startswith("engine/"):
                for target in node.targets:
                    if isinstance(target, ast.Name) and target.id not in bindings:
                        bindings[target.id] = value
        if bindings == before:
            break

    for node in nodes:
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            yield from ENGINE_LITERAL.findall(node.value)
        if isinstance(node, (ast.BinOp, ast.Call)):
            joined = joined_parts(node)
            if joined.startswith("engine/"):
                yield joined


class EngineUnitInputs(unittest.TestCase):
    def test_python_engine_paths_are_classified(self):
        # These references are directory existence checks or synthetic diff paths.
        probes = {
            (str(SCRIPTS / "orch_check.py"), "src"),
            ("tests/test_engine_settings.py", "src"),
            ("tests/test_daemon_durability.py", "src"),
            ("tests/test_gate_diff.py", "../unknown"),
            ("tests/test_gate_diff.py", "/unknown"),
            ("tests/test_gate_diff.py", "rules.ts"),
            ("tests/test_gate_diff.py", "src/sample.ts"),
            ("tests/test_unit_shards.py", "src/selection/sample.ts"),
            ("tests/test_unit_shards.py", "src/pipe/entry.ts"),
            ("tests/test_unit_shards.py", "src/unknown.ts"),
            ("tests/test_unit_shards.py", "src/unknown.test.ts"),
            ("tests/test_unit_shards.py", "src/selection-extra/sample.ts"),
            ("tests/test_unit_shards.py", "contracts/vectors.json"),
            ("tests/test_unit_shards.py", "node_modules/.bin/node"),
            ("tests/test_unit_shards.py", "npm/packages.json"),
            ("tests/test_unit_shards.py", "tooling/projection-parity.ts"),
            ("tests/test_engine_workflow.py", "src/daemon-http.ts"),
            ("tests/test_engine_workflow.py", "src/new-module/config.json"),
            ("tests/test_engine_workflow.py", "other/settings.json"),
            ("tests/test_engine_workflow.py", "src/config.ts"),
            ("tests/test_validation_key.py", "src/changed.ts"),
            ("tests/test_slice3b2_lineage_ratchet.py", "src"),
            ("tests/test_slice3b2_lineage_ratchet.py", "src/state-store"),
            ("tests/test_slice3b2_lineage_ratchet.py", "src/state-store/lineage-pack.ts"),
        }
        missing = set()
        for path in unit_shards.git_paths(ROOT, "ls-files", "--cached", "--others", "--exclude-standard",
                                          "-z", "--", "tests", "tools", "skills"):
            if not path.endswith(".py") or not (ROOT / path).is_file():
                continue
            source = (ROOT / path).read_bytes()
            if b"engine" not in source:
                continue
            tree = ast.parse(source, filename=path)
            references = set(engine_references(tree))
            if path == str(SCRIPTS / "orch_check.py"):
                for node in tree.body:
                    if isinstance(node, ast.Assign) and any(
                        isinstance(target, ast.Name) and target.id == "ENGINE_CLI_SOURCES" for target in node.targets
                    ):
                        for name in ast.literal_eval(node.value):
                            reference = "engine" + f"/src/{name}"
                            if not unit_shards.CLI_TESTS <= (unit_shards.engine_tests(reference) or set()):
                                missing.add((path, reference))
            for reference in references:
                # The CI key's Oxlint policy checks use synthetic commits in test_validation_key.py.
                if (path, reference) == ("tools/validation_key.py", validation_key.OX_CONFIG):
                    continue
                if (path, reference.rstrip("/").removeprefix("engine/")) in probes:
                    continue
                if not unit_shards.engine_reader_covered(path, reference):
                    missing.add((path, reference))
        self.assertFalse(missing, sorted(missing))

    def test_known_engine_input_rejects_unmapped_consumers(self):
        self.assertTrue(unit_shards.engine_reader_covered("tests/test_daemon_durability.py", "engine/src/daemon-http.ts"))
        self.assertFalse(unit_shards.engine_reader_covered("tests/test_slice_resolver.py", "engine/src/daemon-http.ts"))
        self.assertFalse(unit_shards.engine_reader_covered("tools/unknown.py", "engine/src/daemon-http.ts"))

    def test_engine_path_scan_follows_literal_joins(self):
        tree = ast.parse("""
from pathlib import Path
root = Path(__file__).parent / "engine"
module_dir = root.joinpath("src", "new-module")
file = module_dir / "config.json"
Path("engine", "other", "settings.json")
call("launch ./engine/src/config.ts")
""")
        self.assertLessEqual(
            {"engine/src/new-module/config.json", "engine/other/settings.json", "engine/src/config.ts"},
            set(engine_references(tree)),
        )


class SuitePaths(unittest.TestCase):
    def test_computed_imports_in_scripts_fail_closed(self):
        for loader in ("_sibling_module", "import_module"):
            with self.subTest(loader=loader), self.assertRaisesRegex(AssertionError, "requires a literal module name"):
                tree = ast.parse(f'{loader}("orch_" + "slice_resolver")')
                list(python_imports(SCRIPTS / "orch_core.py", tree))

    def check_suite(self, workflow, roots, required, *, extra_commands=(), narrow_scripts=False):
        commands = (ROOT / workflow).read_text().replace("\\\n", " ")
        diff = commands.split("HEAD --", 1)[1].splitlines()[0]
        patterns = shlex.split(diff)
        pending = set()
        for line in [*commands.splitlines(), *extra_commands]:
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
        missing.update(required - set(patterns))
        if narrow_scripts:
            script_paths = {str(path) for path in paths if path.parent == SCRIPTS}
            script_patterns = {pattern for pattern in patterns if pattern.startswith(f"{SCRIPTS}/")}
            self.assertEqual(script_patterns, script_paths)
        else:
            self.assertIn(f"{SCRIPTS}/", patterns)
        self.assertFalse(missing, sorted(missing))

    def test_native_dependencies(self):
        self.check_suite(
            Path(".github/workflows/native-engine.yml"),
            {"engine/tooling/bridge_checks.py", "tests/test_engine_oracle.py"},
            {"engine/", "tests/fixtures/", "skills/agent-orchestration/SKILL.md"},
            narrow_scripts=True,
        )

    def test_typescript_dependencies(self):
        package = json.loads((ROOT / "engine/package.json").read_text())
        self.check_suite(
            Path(".github/workflows/typescript.yml"),
            {"tests/test_projection_vectors.py", "tests/test_projection_recovery.py"},
            {"engine/", "tests/fixtures/"},
            extra_commands=package["scripts"]["test"].split("&&"),
            narrow_scripts=True,
        )

    def test_concurrency_dependencies(self):
        self.check_suite(
            Path(".github/workflows/concurrency.yml"),
            {"tests/test_concurrency_contract.py", "tests/test_concurrency_recovery.py", "tests/_projected_load.py"},
            set(),
        )


class ValidationReuseWiring(unittest.TestCase):
    def workflow(self, name):
        return (ROOT / ".github" / "workflows" / f"{name}.yml").read_text()

    def test_engine_probes_read_only_and_keep_full_checkout_on_miss(self):
        for name in ("typescript", "native-engine"):
            with self.subTest(workflow=name):
                workflow = self.workflow(name)
                paths = shlex.split(workflow.replace("\\\n", " ").split("HEAD --", 1)[1].splitlines()[0])
                self.assertEqual(tuple(paths), validation_key.suite_paths(workflow.encode()))
                self.assertIn("permissions:\n  contents: read\n  actions: read", workflow)
                sparse = workflow.split("id: validation-source", 1)[1].split("- name:", 1)[0]
                for path in (f"/.github/workflows/{name}.yml", "/.nvmrc",
                             "/engine/package.json", "/tools/validation_key.py"):
                    self.assertIn(f"            {path}\n", sparse)
                self.assertIn("sparse-checkout-cone-mode: false", sparse)
                self.assertIn("fetch-depth: 0", sparse)
                self.assertIn("persist-credentials: false", sparse)
                self.assertIn("runner.os == 'Linux'", sparse)
                for event in ("merge_group", "push"):
                    self.assertIn(f"github.event_name == '{event}'", sparse)
                self.assertIn(f"run: python3 -I tools/validation_key.py probe {name}", workflow)
                self.assertIn("if [ \"$PRIOR\" = true ]; then\n            echo 'run_suite=false'", workflow)
                self.assertIn("'tools/validation_key.py'", workflow)
                self.assertIn("retention-days: 1", workflow)
                self.assertIn("steps.validation-key.outputs.marker != ''", workflow)
                self.assertIn("steps.changes.outputs.run_suite != 'false'", workflow.split("id: validation-key")[1])
        native = self.workflow("native-engine")
        self.assertNotIn("macos-15", native)
        self.assertNotIn("schedule:", native)
        self.assertIn("os: [ubuntu-22.04]", native)

    def test_macos_workflow_has_scoped_triggers_and_full_smoke(self):
        native = self.workflow("native-engine")
        mac = self.workflow("native-engine-macos")
        self.assertIn("name: Native engine (${{ matrix.os }})", native)
        self.assertNotIn("merge_group:", mac)
        for item in ("push:", "branches: [main]", "schedule:", 'cron: "0 3 * * *"',
                     "workflow_dispatch:", "pull_request:", "paths:",
                     "bin/orch", "engine/" + "src/installer/**", "engine/" + "src/daemon*",
                     "engine/" + "src/native.ts", "engine/" + "tooling/native-build.ts",
                     ".github/workflows/native-*.yml", "name: Native engine (macos-15)",
                     "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
                     "fetch-depth: 0", "Fetch mixed-process test base", "--self-check",
                     "AO_BUILD_ENGINE_VERSION=spoof", ".schema == 1", "test:daemon-native",
                     "hook probe", "bridge_checks.py"):
            self.assertIn(item, mac)
        for action in re.findall(r"uses: ([^\s]+)", mac):
            self.assertRegex(action, r"@[0-9a-f]{40}$")
            self.assertIn(action, native)

    def test_full_suite_checkout_isolated_from_probe_on_merge_group_and_push(self):
        for name in ("typescript", "native-engine"):
            workflow = self.workflow(name)
            steps = workflow.split("\n      - ")
            sparse = next(step for step in steps if "id: validation-source" in step)
            probe = next(step for step in steps if "id: prior-validation" in step)
            full = next(step for step in steps if step.startswith("name: Check out full suite source\n"))
            changes = next(step for step in steps if "id: changes" in step)
            setup = next(step for step in steps if re.search(r"run: bash (?:\.\./)?scripts/worktree-setup\.sh", step))

            target = re.search(r"(?m)^          path: (\S+)$", sparse)
            self.assertIsNotNone(target, name)
            self.assertNotIn(target[1], (".", "./"), name)
            self.assertIn(f"working-directory: {target[1]}\n", probe)
            self.assertIn("uses: actions/checkout@", full)
            self.assertNotRegex(full, r"(?m)\b(?:path|sparse-checkout):")
            self.assertLess(steps.index(sparse), steps.index(probe))
            self.assertLess(steps.index(probe), steps.index(full))
            self.assertLess(steps.index(full), steps.index(changes))
            self.assertLess(steps.index(changes), steps.index(setup))

            predicate = re.search(r"(?m)^        if: steps\.prior-validation\.outputs\.verified != '([^']+)'$", full)
            self.assertIsNotNone(predicate, name)
            for event in ("merge_group", "push"):
                self.assertIn(f"github.event_name == '{event}'", sparse)
                for verified, checkout in (("", True), ("false", True), ("true", False)):
                    with self.subTest(workflow=name, event=event, verified=verified):
                        self.assertEqual(verified.casefold() != predicate[1].casefold(), checkout)

    def test_workflow_shell_does_not_interpolate_github_expressions(self):
        for name in ("validate", "typescript", "native-engine"):
            for run in re.finditer(r"(?m)^( *)(?:- )?run: *(.*)\n", self.workflow(name)):
                body = run[2]
                if body in {"|", ">-", ">"}:
                    indentation = len(run[1]) + (2 if run[0].lstrip().startswith("- ") else 0)
                    lines = []
                    for line in run.string[run.end():].splitlines():
                        if line and len(line) - len(line.lstrip()) <= indentation:
                            break
                        lines.append(line)
                    body = "\n".join(lines)
                self.assertNotIn("${{", body, (name, body))

    def test_validate_reuse_only_routes_gate_diff(self):
        workflow = self.workflow("validate")
        concurrency = workflow.split("\nconcurrency:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(
            concurrency,
            "  group: ${{ github.workflow }}-${{ github.event_name }}-"
            "${{ github.event.pull_request.number || github.ref }}-"
            "${{ github.event.action == 'edited' && github.event.changes.base == null && 'metadata' || 'code' }}\n"
            "  cancel-in-progress: true",
        )
        rules = workflow.split("\n  repo-rules-check:\n", 1)[1].split("\n  gate-fuzz:", 1)[0]
        self.assertIn("permissions:\n      actions: read\n      contents: read", rules)
        self.assertIn("run: python3 -I tools/validation_key.py probe validate", rules)
        self.assertNotIn("sparse-checkout:", rules)
        self.assertLess(rules.index("uses: actions/checkout@"), rules.index("id: gate-reuse"))
        self.assertIn("if: github.event_name == 'merge_group'", rules.split("id: gate-reuse")[1])
        marker = rules.split("id: validation-key", 1)[1].split("\n      - ", 1)[0]
        self.assertIn("if: env.METADATA_ONLY != 'true' && github.event_name == 'pull_request'\n", marker)
        self.assertEqual(workflow.count("steps.gate-reuse.outputs.verified"), 1)
        self.assertEqual(workflow.count("--skip-gate-diff"), 1)
        self.assertIn('if [ "$GATE_REUSED" = true ]; then\n              args+=(--skip-gate-diff)', rules)
        self.assertIn("--gate-diff-success-file", rules)
        self.assertIn("steps.rules.outputs.gate_diff_passed == 'true'", rules)
        unit = workflow.split("\n  unit:\n", 1)[1].split("\n  python_floor:", 1)[0]
        self.assertIn("needs: unit_selection", unit)
        self.assertIn("fromJSON(needs.unit_selection.outputs.shards)", unit)
        self.assertIn("--shard \"$AO_SUITE_SHARD\"", unit)
        self.assertIn("args=(--all)", workflow.split("\n  unit:\n", 1)[0])
        self.assertIn("not pr and actual != expected", workflow.split("\n  validate:\n", 1)[1])
