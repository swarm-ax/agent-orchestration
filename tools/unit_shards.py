"""Size the unit matrix and select affected shards for a pull request."""

import ast
from collections import defaultdict
from importlib.util import resolve_name
import json
import math
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

from . import suite_weights
from .repo_common import VERSIONS_PATH

FALLBACK_COUNT = 24
CPU_BUDGET = 90
DEFAULT_TARGET_SECONDS = 55
DEFAULT_MIN_COUNT = 4
DEFAULT_MAX_COUNT = 64
MATRIX_LIMIT = 256
SHARED = {
    ".github/workflows/validate.yml",
    "tools/ci_weights.py",
    "tools/performance.py",
    "tools/performance_workers.py",
    "tools/repo.py",
    "tools/repo_common.py",
    suite_weights.SUITE_WEIGHTS,
    "tools/suite_weights.py",
    VERSIONS_PATH,
    "tools/unit_shards.py",
}


def shard_count(estimates, settings, *, warn=None):
    if not isinstance(settings, dict):
        raise ValueError("unit_shards policy must be an object")
    target = settings.get("target_seconds", DEFAULT_TARGET_SECONDS)
    floor = settings.get("min_count", DEFAULT_MIN_COUNT)
    cap = settings.get("max_count", DEFAULT_MAX_COUNT)
    if type(target) not in (int, float) or not 0 < target < CPU_BUDGET:
        raise ValueError(f"unit_shards.target_seconds must be between 0 and {CPU_BUDGET} (exclusive)")
    if type(floor) is not int or type(cap) is not int or not 1 <= floor <= cap <= MATRIX_LIMIT:
        raise ValueError(f"unit_shards requires 1 <= min_count <= max_count <= {MATRIX_LIMIT}")
    total = math.fsum(estimates.values())
    needed = math.ceil(total / target)
    if warn is not None and needed > cap:
        warn(f"unit_shards.max_count clamps {needed} shards to {cap}. "
             f"Estimated mean is {total / cap:.2f} s CPU per shard vs the {CPU_BUDGET} s budget. "
             f"Adjust unit_shards.max_count in {VERSIONS_PATH}")
    return max(floor, min(cap, needed))


def matrix(count):
    return [f"{index}/{count}" for index in range(1, count + 1)]


def read_plan(root, *, warn=None):
    weights = suite_weights.read_weights(root / suite_weights.SUITE_WEIGHTS)
    settings = suite_weights.read_policy(root / VERSIONS_PATH)
    default = suite_weights.unweighted_default(settings)
    markers = discover_markers(root)
    estimates = suite_weights.estimates(weights, markers, unweighted_seconds=default)
    ruff_ids = {name for name, marked in markers.items() if marked}
    return estimates, shard_count(estimates, settings, warn=warn), ruff_ids


def git_paths(root, *args):
    output = subprocess.check_output(["git", *args], cwd=root, stderr=subprocess.PIPE, timeout=30)
    return {os.fsdecode(path) for path in output.split(b"\0") if path}


def changed_unit_paths(root, base):
    commit = subprocess.check_output(
        ["git", "merge-base", "--", base, "HEAD"], cwd=root, stderr=subprocess.PIPE, timeout=30
    ).decode("ascii").strip()
    return (git_paths(root, "diff", "--name-only", "--no-renames", "-z", commit, "--")
            | git_paths(root, "ls-files", "--others", "--exclude-standard", "-z"))


def test_file(path):
    return path.startswith("tests/") and Path(path).match("test*.py") and not path.startswith("tests/fixtures/")


def source_module(path):
    return path.endswith(".py") and path.startswith(("skills/", "tools/"))


def module_names(path):
    """Include qualified imports and the flat roots used by scripts and discovery."""
    parts = list(Path(path).with_suffix("").parts)
    if parts[-1] == "__init__":
        parts.pop()
    names = [".".join(parts)]
    if path.startswith("tests/"):
        names.append(".".join(parts[1:]))
    if path.startswith("skills/") and "scripts" in parts[:-1]:
        names.append(".".join(parts[parts.index("scripts") + 1:]))
    return [name for name in names if name]


def imports(root, path):
    tree = ast.parse((root / path).read_bytes(), filename=path)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            yield from (alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if node.level:
                name = module_names(path)[0]
                package = name if Path(path).name == "__init__.py" else name.rpartition(".")[0]
                module = resolve_name("." * node.level + module, package)
            yield module
            yield from (f"{module}.{alias.name}" for alias in node.names)


def affected_tests(root, changed, sources, data_sources=()):
    names = defaultdict(set)
    for path in sources | changed:
        for name in module_names(path):
            names[name].add(path)
    dependents = defaultdict(set)
    for path in sources:
        for imported in imports(root, path):
            while imported:
                for dependency in names.get(imported, ()):
                    dependents[dependency].add(path)
                imported = imported.rpartition(".")[0]

    affected = set()
    for changed_path in changed.union(data_sources):
        visited = {changed_path}
        pending = [changed_path]
        while pending:
            path = pending.pop()
            new = dependents[path] - visited
            visited.update(new)
            pending.extend(new)
        tests = {path for path in visited if path in sources and test_file(path)}
        if not tests and changed_path in changed:
            return None
        affected.update(tests)
    return affected


def discover_markers(root):
    output = subprocess.check_output(
        [sys.executable, "-I", str(root / "tools/performance.py"), "--list-test-markers"],
        cwd=root, stderr=subprocess.PIPE, timeout=30,
    )
    rows = json.loads(output)
    if not isinstance(rows, list) or not rows or any(
        not isinstance(row, list) or len(row) != 2 or not isinstance(row[0], str)
        or row[0].startswith("unittest.loader._FailedTest.") or type(row[1]) is not bool for row in rows
    ):
        raise ValueError("invalid Ruff markers from test discovery")
    markers = dict(rows)
    if len(rows) != len(markers):
        raise ValueError("duplicate IDs from unit test discovery")
    return markers


def documentation_path(path):
    """Recognize prose locations while keeping unknown Markdown and release data in scope."""
    relative = Path(path)
    if relative.suffix.lower() != ".md":
        return False
    if path == "README.md" or path.startswith("docs/"):
        return True
    return (path.startswith("skills/") and relative.parts[2:3] == ("references",)
            and not relative.name.lower().startswith("changelog"))


DATA_ROOTS = ("engine", ".swarmready")
FRAGMENT_TESTS = {"test_repo", "test_repo_pr_guards"}


def fragment_path(path):
    return Path(path).parent == Path("changes") and path.endswith(".md")


def shared_unit_path(path):
    """Include CLI modules even when only some of their callers appear in static imports."""
    return (path in SHARED or
            (path.startswith("skills/") and "scripts" in Path(path).parts[:-1]) or
            not (test_file(path) or source_module(path) or documentation_path(path)
                 or fragment_path(path) or path.partition("/")[0] in DATA_ROOTS))


def data_consumers(root, sources, folders):
    """Find path literals and pathlib directory joins that refer to changed data."""
    names = "|".join(map(re.escape, sorted(folders)))
    path_literal = re.compile(rf"""(?:^|['"])(?:\./)?(?:{names})/""")
    consumers = set()
    for path in sources:
        tree = ast.parse((root / path).read_bytes(), filename=path)
        for node in ast.walk(tree):
            if (isinstance(node, ast.Constant) and isinstance(node.value, str)
                    and path_literal.search(node.value)):
                consumers.add(path)
                break
            if (isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div)
                    and isinstance(node.right, ast.Constant) and node.right.value in folders):
                consumers.add(path)
                break
    return consumers


def select_shards(root, changed, estimates, count, *, ruff_ids=()):
    """Keep broad coverage for data and code with no statically mapped tests."""
    if any(map(shared_unit_path, changed)):
        return matrix(count)
    code = {path for path in changed if test_file(path) or source_module(path)}
    folders = {path.partition("/")[0] for path in changed}.intersection(DATA_ROOTS)
    test_modules = set(FRAGMENT_TESTS) if any(map(fragment_path, changed)) else set()
    if code or folders:
        sources = {
            path for path in git_paths(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z",
                                       "--", "tests", "skills", "tools")
            if (path.endswith(".py") and not path.startswith("tests/fixtures/") and (root / path).is_file())
        }
        consumers = data_consumers(root, sources, folders) if folders else set()
        tests = affected_tests(root, code, sources, consumers)
        if tests is None:
            return matrix(count)
        test_modules.update(name for path in tests for name in module_names(path))
    if not test_modules:
        return []
    assignments, _ = suite_weights.partition(estimates, count, ruff_ids=ruff_ids)
    selected = {index for name, index in assignments.items()
                if any(name.startswith(module + ".") for module in test_modules)}
    return [f"{index + 1}/{count}" for index in sorted(selected)] or matrix(count)


def run_selection(root, base, *, run=False, with_count=False, with_ruff=False):
    root = Path(root).resolve()
    mode = "--all" if base is None else f"--base {shlex.quote(base)}"
    rerun = f"rerun python3 -I tools/repo.py unit-shards {mode}"
    if with_ruff:
        rerun += " --with-ruff"

    def warn(detail):
        print(f"::warning::{detail}, then {rerun}", file=sys.stderr)

    ruff_free = []
    try:
        estimates, count, ruff_ids = read_plan(root, warn=warn)
    except (ArithmeticError, OSError, ValueError, RecursionError, subprocess.SubprocessError) as exc:
        warn(f"Unit shard count failed ({exc!r}); running all {FALLBACK_COUNT} shards. "
             f"Check test discovery, {suite_weights.SUITE_WEIGHTS} and {VERSIONS_PATH}")
        count = FALLBACK_COUNT
        shards = matrix(count)
    else:
        shards = matrix(count)
        if base is not None:
            try:
                shards = select_shards(root, changed_unit_paths(root, base), estimates, count, ruff_ids=ruff_ids)
            except (ArithmeticError, ImportError, OSError, SyntaxError, ValueError, subprocess.SubprocessError) as exc:
                warn(f"Unit shard selection failed ({exc!r}); running all shards. Verify the Git base and test discovery")
        if with_ruff:
            ruff_free = [shard for shard in shards if not ruff_ids or shard != f"1/{count}"]
    output = {"count": count, "shards": shards} if with_count or with_ruff else shards
    if with_ruff:
        output["ruff_free"] = ruff_free
    print(json.dumps(output, separators=(",", ":")), flush=True)
    if not run:
        return 0
    failed = False
    for shard in shards:
        failed |= bool(subprocess.call(
            [sys.executable, "-I", str(root / "tools/repo.py"), "perf", "--suite", "--full",
             "--suite-seconds", str(CPU_BUDGET), "--shard", shard], cwd=root,
        ))
    return int(failed)
