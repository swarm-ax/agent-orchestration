"""Keep workflow path filters aligned with their Python entry points."""

import ast
from fnmatch import fnmatchcase
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import textwrap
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
    def test_every_engine_src_and_tooling_entry_is_classified(self):
        def classified(path):
            return path in unit_shards.SHARED or unit_shards.engine_tests(path) is not None

        unclassified = []
        for folder in ("src", "tooling"):
            for entry in sorted((ROOT / "engine" / folder).iterdir()):
                if entry.is_dir():
                    rel = f"engine/{folder}/{entry.name}/"
                    if classified(rel):
                        continue
                    files = sorted(
                        path for path in unit_shards.git_paths(
                            ROOT, "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", rel,
                        )
                        if (ROOT / path).is_file()
                    )
                    if files and all(classified(path) for path in files):
                        continue
                    unclassified.append(rel)
                else:
                    rel = f"engine/{folder}/{entry.name}"
                    if not classified(rel):
                        unclassified.append(rel)
        self.assertFalse(
            unclassified,
            "Unclassified engine paths fall through to every Python unit shard. "
            "Add each to ENGINE_INPUTS, ENGINE_STANDALONE, or SHARED in tools/unit_shards.py, "
            "keyed without the engine prefix (a new src directory is \"src/<name>/\"): "
            + ", ".join(unclassified),
        )

    def test_python_engine_paths_are_classified(self):
        # These references are directory existence checks or inputs to diff selection.
        probes = {
            (str(SCRIPTS / "orch_check.py"), "src"),
            ("tests/test_engine_settings.py", "src"),
            ("tests/test_engine_pins_release.py", "a"),
            ("tests/test_npm_engine_assets.py", "a"),
            ("tests/test_daemon_durability.py", "src"),
            ("tests/test_gate_diff.py", "../unknown"),
            ("tests/test_gate_diff.py", "/unknown"),
            ("tests/test_gate_diff.py", "rules.ts"),
            ("tests/test_gate_diff.py", "src/sample.ts"),
            ("tests/test_gate_diff_paths.py", "src/sample.ts"),
            ("tests/test_unit_shards.py", "src/selection/sample.ts"),
            ("tests/test_unit_shards.py", "src/pipe/entry.ts"),
            ("tests/test_unit_shards.py", "src/unknown.ts"),
            ("tests/test_unit_shards.py", "src/unknown.test.ts"),
            ("tests/test_unit_shards.py", "src/selection-extra/sample.ts"),
            ("tests/test_unit_shards.py", "contracts/vectors.json"),
            ("tests/test_unit_shards.py", "node_modules/.bin/node"),
            ("tests/test_unit_shards.py", "npm/packages.json"),
            ("tests/test_unit_shards.py", "src/state-store/lineage-pack.ts"),
            ("tests/test_unit_shards.py", "src/parity/regex.ts"),
            ("tests/test_unit_shards.py", "tooling/projection-parity.ts"),
            ("tests/test_repo_local_check.py", "src/p3-selection-probe.ts"),
            ("tests/test_repo_local_check.py", "npm/packages.json"),
            ("tests/test_engine_workflow.py", "src/daemon-http.ts"),
            ("tests/test_engine_workflow.py", "src/new-module/config.json"),
            ("tests/test_engine_workflow.py", "other/settings.json"),
            ("tests/test_engine_workflow.py", "src/config.ts"),
            ("tests/test_engine_workflow.py", "src/slice-router/host-shape/must-answer.json"),
            ("tests/test_engine_workflow.py", "src/slice-router/host-shape/native-gaps.json"),
            ("tests/test_engine_workflow.py", "src/native.ts"),
            ("tests/test_engine_workflow.py", "src/slice-router/router.ts"),
            ("tests/test_engine_workflow.py", "tooling/run-tests.ts"),
            ("tests/test_engine_workflow.py", "tooling/cross/package.json"),
            ("tests/test_native_coverage_workflow.py", "src/config.ts"),
            ("tests/test_native_coverage_workflow.py", "tooling/native-build.ts"),
            ("tests/test_validation_key.py", "src/changed.ts"),
            ("tests/test_slice3b2_lineage_ratchet.py", "src"),
            ("tools/repo_checks.py", "src"),
            ("tools/repo.py", "npm/packages.json"),
            ("tools/repo_self_test.py", "src/sample.process.test.ts"),
            ("tools/repo_self_test.py", "src/sample.test.ts"),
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

    def check_suite(self, workflow, roots, required, *, narrow_scripts=False):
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
        workflow = Path(".github/workflows/typescript.yml")
        self.assertIn(package["scripts"]["test"].split(" && ")[-1], (ROOT / workflow).read_text())
        self.check_suite(
            workflow,
            {"tests/test_projection_vectors.py", "tests/test_projection_recovery.py", "tests/test_plan_structured.py"},
            {"engine/", "tests/fixtures/"},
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

    def test_native_parallel_jobs_use_restore_only_caches_on_pull_requests(self):
        workflow = self.workflow("native-engine")
        jobs = dict(re.findall(r"(?ms)^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", workflow.split("jobs:\n")[1]))
        host, cross, aggregate = (jobs[name] for name in ("native-linux-host", "native-linux-cross", "native"))
        for job, selection in ((host, "run_host"), (cross, "run_cross")):
            self.assertIn("needs: native-selection", job)
            self.assertIn(f"needs.native-selection.outputs.{selection} == 'true'", job)
        self.assertIn("target: [linux-x64-musl, linux-arm64-gnu, linux-arm64-musl, darwin-arm64]", cross)
        self.assertIn("NATIVE_TARGET: linux-x64-gnu", host)
        self.assertIn("name: Native engine (ubuntu-22.04)", aggregate)
        self.assertIn("needs: [native-selection, native-linux-host, native-linux-cross]", aggregate)
        self.assertIn("if: ${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}", aggregate)
        self.assertEqual(workflow.count("name: Upload validation marker"), 2)
        self.assertIn("steps.results.outcome == 'success'", aggregate.split("- name: Upload validation marker")[1])
        steps = workflow.split("\n      - ")
        restores = [step for step in steps if "uses: actions/cache/restore@" in step]
        saves = [step for step in steps if "uses: actions/cache/save@" in step]
        self.assertEqual(len(restores), 3)
        self.assertEqual(len(saves), 3)
        self.assertNotIn("uses: actions/cache@", workflow)
        self.assertNotIn("restore-keys:", workflow)
        self.assertIn("${{ env.SCRIPTC_CACHE_DIR }}", workflow)
        self.assertIn("${{ env.ZIG_LOCAL_CACHE_DIR }}", workflow)
        self.assertIn("${{ runner.temp }}/native-apt", workflow)
        guard = workflow.split("NATIVE_CACHE_WRITE:", 1)[1].split("\njobs:", 1)[0]
        self.assertIn("github.event_name == 'push' && github.ref == 'refs/heads/main'", guard)
        self.assertIn("github.event_name == 'merge_group' && github.event.merge_group.base_ref == 'refs/heads/main'", guard)
        for step in saves:
            self.assertIn("env.NATIVE_CACHE_WRITE == 'true'", step)
            self.assertIn("outputs.cache-hit != 'true'", step)
        self.assertIn("sha256sum --check", host)

    @unittest.skipUnless(shutil.which("bash"), "requires bash from the workflow runner")
    def test_native_required_check_rejects_incomplete_results(self):
        aggregate = self.workflow("native-engine").split("\n  native:\n")[1]
        command = aggregate.split("        run: |\n", 1)[1].split("\n      - ", 1)[0]
        script = textwrap.dedent(command)
        for host, cross, suite in (("true", "true", "true"), ("false", "true", "true"),
                                   ("true", "false", "false"), ("false", "false", "false")):
            complete = {"RUN_SUITE": suite, "RUN_HOST": host, "RUN_CROSS": cross, "SELECTION": "success",
                        "HOST": "success" if host == "true" else "skipped",
                        "CROSS": "success" if cross == "true" else "skipped"}
            outcomes = [(complete, True), (complete | {"RUN_HOST": ""}, False),
                        (complete | {"RUN_CROSS": ""}, False), (complete | {"RUN_SUITE": ""}, False)]
            for name in ("SELECTION", "HOST", "CROSS"):
                for bad in {"", "success", "skipped", "failure", "cancelled"} - {complete[name]}:
                    outcomes.append((complete | {name: bad}, False))
            for env, allowed in outcomes:
                with self.subTest(env=env):
                    checked = subprocess.run(["bash", "-e", "-c", script], env=env, capture_output=True, timeout=5)
                    self.assertEqual(checked.returncode == 0, allowed, checked.stderr)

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
                selection = ("needs.ts-selection.outputs.run_suite == 'true'" if name == "typescript"
                             else "needs.native-selection.outputs.run_suite == 'true'")
                self.assertIn(selection, workflow.split("id: validation-key")[1])
        native = self.workflow("native-engine")
        self.assertNotIn("macos-15", native)
        self.assertNotIn("schedule:", native)
        self.assertIn("runs-on: ubuntu-22.04", native)

    def test_macos_workflow_has_scoped_triggers_and_full_smoke(self):
        native = self.workflow("native-engine")
        mac = self.workflow("native-engine-macos")
        self.assertIn("name: Native engine (ubuntu-22.04)", native)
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

    def test_typescript_shards_and_marker_contract(self):
        workflow = self.workflow("typescript")
        jobs = dict(re.findall(r"(?ms)^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", workflow.split("jobs:\n")[1]))
        for index in range(1, 5):
            self.assertNotIn(f"ts-process-{index}", jobs)
        unit_job, process = jobs["ts-unit-and-gates"], jobs["ts-process"]
        self.assertCountEqual(re.search(r"needs: \[(.+)\]", process)[1].split(", "), ["ts-selection", "ts-unit-and-gates"])
        self.assertIn(
            "if: ${{ needs.ts-selection.outputs.run_suite != 'false' && needs.ts-unit-and-gates.result == 'success'"
            " && needs.ts-unit-and-gates.outputs.process_shards != '[]'"
            " && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
            process,
        )
        self.assertIn("timeout-minutes: 15\n", process)
        self.assertIn(
            "    strategy:\n      fail-fast: true\n      matrix:\n"
            "        shard: ${{ fromJSON(needs.ts-unit-and-gates.outputs.process_shards || '[\"1/4\",\"2/4\",\"3/4\",\"4/4\"]') }}\n",
            process,
        )
        self.assertIn("AO_PROCESS_SHARD: ${{ matrix.shard }}", process)
        self.assertIn('AO_REQUIRE_ENGINE_SANDBOX: "1"', process)
        self.assertIn('pnpm exec node tooling/run-tests.ts --group process --shard "$AO_PROCESS_SHARD" --files-file "$selection_file"', process)
        self.assertIn("run: pnpm exec node tooling/run-tests.ts --group exclusive", jobs["ts-bridge"])
        self.assertIn('export PATH="$PWD/node_modules/.bin:$PATH"\n          cd ..', jobs["ts-bridge"])
        self.assertIn("run: pnpm exec node tooling/run-tests.ts --group unit", unit_job)
        self.assertNotIn("--group native", workflow)
        native_smoke = self.workflow("native-engine").split("- name: Build and smoke native executable", 1)[1]
        self.assertIn("command -v clang\n", native_smoke.split("- name:", 1)[0])
        self.assertIn("--group native", native_smoke.split("- name:", 1)[0])
        self.assertIn("if: ${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}", jobs["typescript"])
        deps = re.search(r"needs: \[(.+)\]", jobs["typescript"])[1].split(", ")
        self.assertCountEqual(deps, ["ts-selection", "ts-references", "ts-unit-and-gates", "ts-bridge", "ts-process"])
        self.assertIn("if: ${{ needs.ts-selection.outputs.run_references == 'true' && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}", jobs["ts-references"])
        self.assertIn("run: pnpm exec node tooling/run-tests.ts --group references\n", jobs["ts-references"])
        for step in ("Check vendored CI recovery", "Ratchet Oxlint configuration", "Check runtime pin",
                     "Run fast gates", "Check production dependencies", "Check added comments"):
            self.assertIn(f"- name: {step}\n", jobs["typescript"])
            self.assertIn(f"- name: {step}\n", unit_job)
        self.assertIn("steps.tests.outcome == 'success'", jobs["typescript"].split("- name: Upload validation marker")[1])

    @unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "requires bash and jq from the workflow runner")
    def test_typescript_required_check_rejects_incomplete_results(self):
        workflow = self.workflow("typescript").split("\n  typescript:\n", 1)[1]
        command = workflow.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0]
        script = textwrap.dedent(command)
        suite_jobs, full_shards = ("ts-unit-and-gates", "ts-bridge", "ts-process"), '["1/4","2/4","3/4","4/4"]'
        cases = []
        for selection, references, suite, refs, shards, full in (
            ("true", "false", "success", "skipped", full_shards, "true"),
            ("false", "false", "skipped", "skipped", "", ""),
            ("false", "true", "skipped", "success", "", ""),
        ):
            complete = {"ts-selection": {"result": "success"}, "ts-references": {"result": refs},
                        **{name: {"result": suite} for name in suite_jobs}}
            cases.extend([(selection, references, shards, full, complete, True), ("", references, shards, full, complete, False),
                          (selection, "", shards, full, complete, False)])
            for name in complete:
                cases.append((selection, references, shards, full, {k: v for k, v in complete.items() if k != name}, False))
                for bad in {"success", "skipped", "failure", "cancelled"} - {complete[name]["result"]}:
                    cases.append((selection, references, shards, full, {**complete, name: {"result": bad}}, False))
        cascades = (
            ("failure", "success", "skipped"), ("failure", "failure", "skipped"), ("failure", "cancelled", "skipped"),
            ("cancelled", "success", "skipped"), ("cancelled", "cancelled", "skipped"), ("skipped", "success", "skipped"),
            ("success", "success", "skipped"), ("success", "success", "failure"), ("success", "success", "cancelled"),
            ("success", "failure", "success"), ("success", "cancelled", "success"),
        )
        for unit, bridge, process in cascades:
            results = {"ts-selection": {"result": "success"}, "ts-references": {"result": "skipped"},
                       "ts-unit-and-gates": {"result": unit}, "ts-bridge": {"result": bridge}, "ts-process": {"result": process}}
            cases.append(("true", "false", full_shards, "true", results, False))
        for selection_result in ("failure", "cancelled", "skipped"):
            results = {"ts-selection": {"result": selection_result}, "ts-references": {"result": "skipped"},
                       **{name: {"result": "skipped"} for name in suite_jobs}}
            cases.append(("", "", "", "", results, False))
        for decision, run_references, shards, full, results, expected in cases:
            with self.subTest(decision=decision, references=run_references, results=results):
                env = {**os.environ, "EVENT_NAME": "pull_request", "RUN_SUITE": decision, "RUN_REFERENCES": run_references,
                       "PROCESS_SHARDS": shards, "PROCESS_FULL": full, "RESULTS": json.dumps(results)}
                checked = subprocess.run(["bash", "-e", "-c", script], env=env, capture_output=True, timeout=5)
                self.assertEqual(checked.returncode == 0, expected, checked.stderr)

    @unittest.skipUnless(shutil.which("git") and shutil.which("bash"), "requires git and bash from the workflow runner")
    def test_typescript_selection_runs_references_tests_for_skill_file_changes(self):
        workflow = self.workflow("typescript")
        script = textwrap.dedent(workflow.split("id: changes\n", 1)[1].split("        run: |\n", 1)[1].split("\n\n  ", 1)[0])
        cases = (
            ("skills/agent-orchestration/references/changelog.md", "", "false", "true"),
            ("skills/agent-orchestration/references/new-topic.md", "", "false", "true"),
            ("skills/agent-orchestration/SKILL.md", "", "false", "true"),
            ("changes/slug.md", "", "false", "false"),
            ("docs/note.md", "", "false", "false"),
            ("tools/validation_key.py", "", "true", "false"),
            ("skills/agent-orchestration/references/harnesses.md", "", "true", "false"),
            ("skills/agent-orchestration/references/changelog.md", "true", "false", "false"),
        )
        for path, prior, suite, references in cases:
            with self.subTest(path=path, prior=prior), tempfile.TemporaryDirectory() as root:
                def git(*args):
                    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=root,
                                   check=True, capture_output=True, timeout=30)
                git("init", "-q")
                Path(root, "README").write_text("base")
                git("add", "-A")
                git("commit", "-qm", "base")
                base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, check=True, capture_output=True,
                                      text=True).stdout.strip()
                target = Path(root, path)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("change")
                git("add", "-A")
                git("commit", "-qm", "candidate")
                output = Path(root, "output.txt")
                env = {**os.environ, "PRIOR": prior, "CANDIDATE_BASE": base, "GITHUB_OUTPUT": str(output)}
                checked = subprocess.run(["bash", "-e", "-c", script], cwd=root, env=env, capture_output=True, timeout=30)
                self.assertEqual(checked.returncode, 0, checked.stderr)
                self.assertEqual(output.read_text().split(), [f"run_suite={suite}", f"run_references={references}"])

    def test_typescript_cache_keeps_store_and_metadata_in_sync(self):
        workflow = self.workflow("typescript")
        self.assertIn("pnpm config get cache-dir", workflow)
        self.assertIn("$HOME/.cache}/pnpm", workflow)
        cache = workflow.split("with: &pnpm-cache", 1)[1].split("      - ", 1)[0]
        for item in ("outputs.store", "outputs.metadata", "runner.os", "engine/pnpm-lock.yaml", ".nvmrc"):
            self.assertIn(item, cache)
        self.assertEqual(workflow.count("uses: actions/cache/save@"), 1)
        save = workflow.split("uses: actions/cache/save@", 1)[1].split("      - ", 1)[0]
        self.assertIn("with: *pnpm-cache", save)
        self.assertNotIn("pull_request", save)

    def test_workflow_shell_does_not_interpolate_github_expressions(self):
        for name in ("validate", "typescript", "native-engine", "release", "release-back"):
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

    def test_release_is_a_dry_run_unless_publish_and_one_step_gives_its_token(self):
        workflow = self.workflow("release")
        triggers = workflow.split("\non:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(re.findall(r"(?m)^  (\w+):", triggers), ["workflow_dispatch"])
        self.assertIn("      publish:\n", triggers)
        self.assertIn("        type: boolean\n        default: false", triggers)
        self.assertIn("\npermissions:\n  contents: read\n", workflow)
        self.assertIn("\nconcurrency:\n  group: release-${{ inputs.publish }}\n  cancel-in-progress: false\n", workflow)
        self.assertIn("    if: ${{ !inputs.publish || github.ref == 'refs/heads/main' }}\n", workflow)
        self.assertIn("    permissions:\n      contents: write\n      id-token: write\n      attestations: write\n",
                      workflow)
        self.assertIn("persist-credentials: false", workflow)
        steps = ("Plan the release", "Prepare the release", "Attest the build provenance", "Release token",
                 "Publish the release")
        indices = [workflow.index(f"      - name: {name}\n") for name in steps]
        self.assertEqual(indices, sorted(indices))
        step = {name: workflow.split(f"      - name: {name}\n", 1)[1].split("\n      - ", 1)[0] for name in steps}
        self.assertIn("        type: string\n        default: \"\"", triggers.split("      fixed:\n", 1)[1])
        self.assertIn('if [ -n "$FIXED" ]; then args+=(--fixed "$FIXED"); fi', step["Plan the release"])
        self.assertIn("if: inputs.publish && steps.prepare.outputs.assets != ''", step["Attest the build provenance"])
        token = step["Release token"]
        self.assertIn("id: token\n        if: inputs.publish\n", token)
        self.assertIn("GH_TOKEN: ${{ github.token }}", step["Plan the release"])
        self.assertNotIn("TOKEN", step["Prepare the release"])
        self.assertEqual(workflow.count("github.token"), token.count("github.token") + 1)
        publish = workflow.split("      - name: Publish the release\n", 1)[1]
        self.assertIn("GH_TOKEN: ${{ steps.token.outputs.token }}", publish)
        guarded = publish.split('if [ "$PUBLISH" = true ]; then\n', 1)[1].split("          fi\n", 1)[0]
        self.assertIn("args+=(--publish)", guarded)
        self.assertIn("GIT_CONFIG_VALUE_0=", guarded)

    def test_release_back_is_a_dry_run_unless_publish_and_has_no_concurrency_group(self):
        workflow = self.workflow("release-back")
        triggers = workflow.split("\non:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(re.findall(r"(?m)^  (\w+):", triggers), ["workflow_dispatch"])
        inputs = dict(re.findall(r"(?m)^      (\w+):\n((?:        .*\n?)+)", triggers))
        self.assertEqual(sorted(inputs), ["back_to", "publish", "reason"])
        for name in ("back_to", "reason"):
            self.assertIn("        type: string\n        required: true", inputs[name])
        self.assertIn("        type: boolean\n        default: false", inputs["publish"])
        self.assertNotIn("concurrency:", workflow)
        self.assertIn("\npermissions:\n  contents: read\n", workflow)
        self.assertIn("    if: ${{ !inputs.publish || github.ref == 'refs/heads/main' }}\n", workflow)
        self.assertIn("    permissions:\n      contents: write\n    env:", workflow)
        self.assertIn("persist-credentials: false", workflow)
        token = workflow.split("      - name: Release token\n", 1)[1].split("\n      - ", 1)[0]
        self.assertIn("id: token\n        if: inputs.publish\n", token)
        back = workflow.split("      - name: Roll back\n", 1)[1]
        self.assertIn("GH_TOKEN: ${{ steps.token.outputs.token || github.token }}", back)
        self.assertIn('args=(back --state "$RUNNER_TEMP/release" --back-to "$BACK_TO" --reason "$REASON")', back)
        guarded = back.split('if [ "$PUBLISH" = true ]; then\n', 1)[1].split("          fi\n", 1)[0]
        self.assertIn("args+=(--publish)", guarded)
        self.assertIn("GIT_CONFIG_VALUE_0=", guarded)

    def test_validate_reuse_only_routes_gate_diff(self):
        workflow = self.workflow("validate")
        concurrency = workflow.split("\nconcurrency:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(
            concurrency,
            "  group: ${{ github.workflow }}-${{ github.event_name }}-"
            "${{ github.event.pull_request.number || github.ref }}\n"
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
        self.assertIn("not selective and actual != expected", workflow.split("\n  validate:\n", 1)[1])


@unittest.skipUnless(shutil.which("bash") and shutil.which("git"), "requires bash and git from the workflow runner")
class NativePullRequestSelection(unittest.TestCase):
    """Pull requests run the native suite only when they change the native build itself."""

    @classmethod
    def setUpClass(cls):
        workflow = (ROOT / ".github/workflows/native-engine.yml").read_text()
        step = workflow.split("id: changes\n", 1)[1].split("\n\n", 1)[0]
        cls.script = textwrap.dedent(step.split("        run: |\n", 1)[1])
        listed = re.search(r"(?s)\bnative_build=\(\n(.*?)\n *\)\n", cls.script)
        cls.native_build = shlex.split(listed[1]) if listed else []

    def select(self, event, path, base=True, prior_host="", details=False):
        with tempfile.TemporaryDirectory() as scratch:
            repo, output = Path(scratch, "repo"), Path(scratch, "output")
            env = {"PATH": os.environ["PATH"], "HOME": scratch, "GIT_CONFIG_NOSYSTEM": "1",
                   "GIT_CONFIG_GLOBAL": os.devnull, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
                   "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid"}

            def git(*args):
                return subprocess.run(["git", "-C", repo, *args], env=env, check=True, capture_output=True,
                                      text=True, timeout=10).stdout.strip()

            repo.mkdir()
            git("init", "-q")
            git("commit", "-q", "--allow-empty", "-m", "base")
            candidate_base = git("rev-parse", "HEAD")
            (repo / path).parent.mkdir(parents=True, exist_ok=True)
            (repo / path).write_text("change\n")
            git("add", "-A")
            git("commit", "-q", "-m", "change")
            env |= {"GITHUB_EVENT_NAME": event, "GITHUB_OUTPUT": str(output), "PRIOR": "",
                    "CANDIDATE_BASE": candidate_base if base else "", "PRIOR_HOST": prior_host}
            checked = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", self.script], cwd=repo, env=env,
                                     capture_output=True, text=True, timeout=10)
            self.assertEqual(checked.returncode, 0, checked.stderr)
            if details:
                return dict(line.split("=", 1) for line in output.read_text().splitlines())
            return re.findall(r"(?m)^run_suite=(.*)$", output.read_text())

    def test_pull_request_runs_suite_only_for_native_build_changes(self):
        for event, path, base, expected in (
            ("pull_request", "engine/src/config.ts", True, "false"),
            ("pull_request", "engine/tooling/run-tests.ts", True, "false"),
            ("pull_request", "skills/agent-orchestration/SKILL.md", True, "false"),
            ("pull_request", "README.md", True, "false"),
            ("pull_request", "engine/pnpm-lock.yaml", True, "true"),
            ("pull_request", "engine/tooling/cross/package.json", True, "true"),
            ("pull_request", "engine/src/config.ts", False, "true"),
            ("merge_group", "engine/src/config.ts", True, "true"),
            ("merge_group", "skills/agent-orchestration/SKILL.md", True, "true"),
            ("merge_group", "README.md", True, "false"),
            ("push", "engine/src/config.ts", True, "true"),
        ):
            with self.subTest(event=event, path=path, base=base):
                self.assertEqual(self.select(event, path, base), [expected])

    def test_host_only_inputs_and_reuse_do_not_add_cross_builds_to_prs(self):
        paths = ("engine/src/slice-router/host-shape/must-answer.json",
                 "engine/src/slice-router/host-shape/native-gaps.json",
                 "engine/src/native.ts", "engine/src/slice-router/router.ts") + tuple("engine/" + path for path in (
                 "src/slice-router/wire-native.ts", "src/slice-router/slice-a.ts",
                 "src/slice-router/slice-b-native.ts", "src/slice-router/slice-c.ts",
                 "src/slice-router/slice-c-native.ts", "tooling/parity/must-native.ts",
                 "src/slice-router/host-shape/tree.ts", "src/slice-router/resolve.ts",
                 "tooling/parity/write-guard.ts", "src/parity/regex.ts",
                 "src/slice-router/wrote.ts", "src/skill-dir.ts", "tooling/parity/must-native-static.test.ts",
                 "src/slice-router/host-shape/home/example", "src/slice-router/host-shape/work/example"))
        for path in paths:
            with self.subTest(path=path):
                self.assertEqual(self.select("pull_request", path, details=True),
                                 {"run_suite": "false", "run_host": "true", "run_cross": "false"})
                self.assertEqual(self.select("merge_group", path, prior_host="true", details=True),
                                 {"run_suite": "true", "run_host": "false", "run_cross": "true"})
        self.assertEqual(self.select("pull_request", "skills/agent-orchestration/SKILL.md", details=True),
                         {"run_suite": "false", "run_host": "true", "run_cross": "false"})
        self.assertEqual(self.select("pull_request", "engine/src/config.ts", details=True),
                         {"run_suite": "false", "run_host": "false", "run_cross": "false"})

    def test_every_native_build_entry_names_tracked_files_that_run_the_pull_request_suite(self):
        self.assertIn(".github/workflows/native-engine.yml", self.native_build)
        for spec in self.native_build:
            with self.subTest(spec=spec):
                tracked = subprocess.run(["git", "-C", ROOT, "ls-files", "--", spec], check=True,
                                         capture_output=True, text=True, timeout=10).stdout.split()
                self.assertTrue(tracked, spec)
                self.assertEqual(self.select("pull_request", tracked[0]), ["true"])
                self.assertEqual(self.select("pull_request", tracked[-1]), ["true"])
