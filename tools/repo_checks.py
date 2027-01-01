"""Repository-wide validation and check output."""

import ast
import io
import tokenize
import json
import subprocess
import sys
import os
import re
import shlex
from pathlib import Path
from .repo_common import ORCH_ENTRY, ORCH_SCRIPTS, SKILL_PATH, Report, list_md, sh
from .repo_markdown import (
    check_budgets,
    check_changelog_pointers,
    check_cli,
    check_done_when,
    check_harnesses,
    check_knobs,
    check_leaks,
    check_links,
    check_models,
    check_pinned,
    check_pointers,
    check_private_terms,
)
from .engine_pin_check import check_engine_pins
from .repo_added_comments import check_added_comments
from .repo_batch import check_candidate
from .repo_gate_imports import check_gate_imports, has_gate_sources
from .repo_identity_boundary import check_identity_boundary
from .repo_hot_path import check_hot_path
from .repo_policy import load_repo_policy
from .repo_lint import LIMITS, limits_for, line_count, load_config
from .repo_shell import check_portable_shell
from .repo_suite_cpu import check_suite_cpu
from .repo_terms import installed_version, minimum_version
from .repo_versions import check_versions, git_output


# This keeps the declarations in sync and catches syntax drift where feature_version
# enforces it. The Python 3.10 CI job compiles the helpers with the actual floor.
PYTHON_FLOOR = (3, 10)
_PYTHON_FLOOR_TEXT = ".".join(map(str, PYTHON_FLOOR)) + "+"
_ORCH_CLI = ORCH_SCRIPTS + "orch_cli.py"
_CI_WEIGHT_REFRESH = ("after a full validate run, refresh weights with python3 -I tools/performance.py "
                      "--record-weights-from-ci <run-id of a green full validate run for this commit>")


_RUN_FIELDS = {"run_id", "worker_run", "author_run_id", "runId", "childRunId", "complete_event", "run", "implementer_run", "resolves"}


def _raw_run(node, aliases):
    if isinstance(node, ast.Name):
        return node.id in _RUN_FIELDS or node.id in aliases
    if isinstance(node, ast.Attribute):
        return node.attr in _RUN_FIELDS
    if isinstance(node, (ast.Tuple, ast.List)):
        return any(_raw_run(item, aliases) for item in node.elts)
    if isinstance(node, ast.Subscript):
        field = node.slice
    elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "get" and node.args:
        field = node.args[0]
    else:
        return False
    return isinstance(field, ast.Constant) and field.value in _RUN_FIELDS


def _local_nodes(scope):
    for node in ast.iter_child_nodes(scope):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            yield node
            yield from _local_nodes(node)


def _run_aliases(nodes):
    assignments = [(node.targets if isinstance(node, ast.Assign) else [node.target], node.value)
                   for node in nodes if isinstance(node, (ast.Assign, ast.AnnAssign, ast.NamedExpr)) and node.value]
    aliases = set()
    while True:
        found = {target.id for targets, value in assignments if _raw_run(value, aliases)
                 for target in targets if isinstance(target, ast.Name)}
        if found <= aliases:
            return aliases
        aliases.update(found)


def _run_bypass(node, aliases):
    if isinstance(node, ast.Compare):
        for left, op, right in zip([node.left, *node.comparators], node.ops, node.comparators):
            if isinstance(op, (ast.Is, ast.IsNot)) and any(isinstance(v, ast.Constant) and v.value is None for v in (left, right)):
                continue
            if isinstance(op, (ast.Eq, ast.NotEq, ast.Is, ast.IsNot, ast.In, ast.NotIn)) and (
                    _raw_run(left, aliases) or _raw_run(right, aliases)):
                return True
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        owner, method = node.func.value, node.func.attr
        if method == "fullmatch" and getattr(owner, "attr", getattr(owner, "id", "")) == "RUN_ID":
            return any(_raw_run(arg, aliases) for arg in node.args)
        if method in ("eq", "ne", "__eq__", "__ne__"):
            return any(_raw_run(arg, aliases) for arg in (owner, *node.args))
    return False


_RUN_EXEMPT = re.compile(r"#\s*run-identity-exempt:\s*\S")


def _run_exemptions(source):
    """An inline or preceding comment can explain one comparison."""
    if "run-identity-exempt:" not in source:
        return set()
    return {token.start[0] + int(not token.line[:token.start[1]].strip())
            for token in tokenize.generate_tokens(io.StringIO(source).readline)
            if token.type == tokenize.COMMENT and _RUN_EXEMPT.match(token.string)}


def check_run_comparisons(tree, path, report, source):
    if path == ORCH_SCRIPTS + "orch_gate_identity_runs.py":
        return
    exemptions = _run_exemptions(source)
    for scope in ast.walk(tree):
        if not isinstance(scope, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        nodes = list(_local_nodes(scope))
        aliases = _run_aliases(nodes)
        for node in nodes:
            if _run_bypass(node, aliases):
                if node.lineno in exemptions and (not isinstance(node, ast.Compare) or len(node.ops) == 1):
                    exemptions.remove(node.lineno)
                    continue
                report.error("run-identity", f"{path}:{node.lineno}: use core._runs.same or core._runs.key for turn comparisons, "
                             "or state why the comparison is not about turn identity in a "
                             "'# run-identity-exempt: <reason>' comment")


def check_python_floor_declarations(root, texts, cli_description, report):
    if cli_description is not None:
        skill = SKILL_PATH + "SKILL.md"
        compatibility = re.search(r"^compatibility: (.*)$", texts.get(skill, ""), re.M)
        declarations = {
            skill: compatibility[1] if compatibility else "",
            "README.md": texts.get("README.md", ""),
            _ORCH_CLI: cli_description,
        }
        for path, text in declarations.items():
            versions = set(re.findall(r"\bPython (\d+\.\d+\+?)", text))
            if versions != {_PYTHON_FLOOR_TEXT}:
                report.error("python-floor", f"{path}: declare Python {_PYTHON_FLOOR_TEXT} for the helper")

    try:
        config = (Path(root) / "ruff.toml").read_text(encoding="utf-8")
    except FileNotFoundError:
        config = ""
    top_level = re.split(r"^\s*\[", config, maxsplit=1, flags=re.M)[0]
    target = "py%d%d" % PYTHON_FLOOR
    targets = re.findall(r"""^\s*target-version\s*=\s*["']([^"']+)["']""", top_level, re.M)
    if targets != [target]:
        report.error("python-floor", f'ruff.toml: set target-version = "{target}" for Python {_PYTHON_FLOOR_TEXT}')


def _cli_description(tree):
    for node in tree.body:
        if (isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant)
                and isinstance(node.value.value, str)
                and any(isinstance(t, ast.Name) and t.id == "CLI_DESCRIPTION" for t in node.targets)):
            return node.value.value
    return ""


def check_line_headroom(root, report, base, run):
    """Advise on changed files near their configured hard limit, without adding a gate."""
    try:
        config = load_config((Path(root) / LIMITS).read_text(encoding="utf-8"))
        limits = config["limits"]
        percent = config.get("headroom_percent", 90)
        rc, merge_base = run(["git", "merge-base", "--", base, "HEAD"], root)
        if rc:
            return
        rc, changed = run(["git", "diff", "--name-only", "--no-renames", "-z", merge_base.strip(), "--"], root)
        if rc:
            return
        rc, untracked = run(["git", "ls-files", "--others", "--exclude-standard", "-z"], root)
        if rc:
            return
        for rel in sorted(set(filter(None, (changed + untracked).split("\0")))):
            path = Path(root) / rel
            limit = limits_for(rel, limits)
            if type(limit) is not int or limit <= 0 or path.is_symlink() or not path.is_file():
                continue
            try:
                count = line_count(path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError):
                continue
            if count * 100 > limit * percent:
                report.warning("line-headroom", f"{rel}: {count} lines, limit {limit}; action: "
                               f"split {rel} by responsibility in a separate refactor PR before adding code")
    except (OSError, UnicodeDecodeError, ValueError, KeyError, TypeError) as exc:
        report.warning("line-headroom", f"cannot use {LIMITS}: {exc}; action: "
                       f"fix the reported entry in {LIMITS}, then rerun python3 tools/repo.py check --base {shlex.quote(base)}")


def check_test_weights(root, report, base, run):
    """Warn about unweighted tests, including cases generated from fixtures."""
    rc, _ = run(["git", "merge-base", "--", base, "HEAD"], root)
    if rc:
        report.warning("test-weights", f"cannot resolve merge base; action: run git fetch origin, "
                       f"then rerun python3 tools/repo.py check --base {shlex.quote(base)}")
        return
    performance = Path(root) / "tools/performance.py"
    if not performance.is_file():
        return
    try:
        weights = json.loads((Path(root) / "tools/suite-weights.json").read_text(encoding="utf-8"))
        if not isinstance(weights, dict):
            raise ValueError("suite weights must be an object")
        output = subprocess.run([sys.executable, "-I", str(performance), "--list-tests"], cwd=root,
                                capture_output=True, text=True, check=True, timeout=30)
        missing = set(json.loads(output.stdout)) - weights.keys()
        if missing:
            report.warning("test-weights", f"{len(missing)} discovered tests have no weight; action: {_CI_WEIGHT_REFRESH}")
    except (OSError, ValueError, TypeError, subprocess.SubprocessError) as exc:
        report.warning("test-weights", f"cannot inspect test weights: {exc}; action: {_CI_WEIGHT_REFRESH}")


# ---------- check ----------
def check_skill_version_policy(root, report):
    policy = load_repo_policy(root)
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


def check_test_skill_version(root, version, report):
    """Refuse literals of the current SKILL.md version in engine/src/**/*.test.ts."""
    tests_dir = Path(root) / "engine/src"
    if not version or not tests_dir.is_dir():
        return
    pattern = re.compile(rf"""(["']){re.escape(version)}\1""")
    for path in sorted(tests_dir.rglob("*.test.ts")):
        if path.is_symlink() or not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            report.error("read", f"{rel}: {exc}; action: restore read access and valid UTF-8")
            continue
        for lineno, line in enumerate(text.splitlines(), 1):
            if pattern.search(line):
                report.error(
                    "test-skill-version",
                    f"{rel}:{lineno}: hardcoded current skill version {version!r}; "
                    "action: read metadata.version from skills/agent-orchestration/SKILL.md instead",
                )


def check_launcher(root, report):
    source = Path(root) / ORCH_SCRIPTS / "orch"
    checkout = Path(root) / "bin/orch"
    if not source.exists() and not checkout.exists():
        return
    if not source.is_file() or not checkout.is_file() or source.read_bytes() != checkout.read_bytes():
        report.error("launcher", "action: cp skills/agent-orchestration/scripts/orch bin/orch")


def python_paths(directory):
    """Enumerate Python files without treating a failed scan as an empty tree."""
    def fail(error):
        raise error

    return sorted(Path(folder, name) for folder, dirs, files in os.walk(directory, onerror=fail)
                  for name in dirs + files if name.endswith(".py"))


def skill_python_paths(root):
    """Find optional legacy sources, rejecting an incomplete checkout."""
    paths = python_paths(Path(root, ORCH_SCRIPTS))
    status, output = sh(["git", "ls-files", "--cached", "-z", "--", ORCH_SCRIPTS], root, timeout=10)
    if os.path.lexists(Path(root, ".git")):
        if status:
            raise OSError(f"cannot verify the Git index for Python skill sources: {output.strip()}")
        if not output:
            index_status, index_path = sh(["git", "rev-parse", "--git-path", "index"], root, timeout=10)
            if index_status or not Path(root, index_path.rstrip("\n")).is_file():
                raise OSError("cannot verify tracked Python skill sources without a readable Git index; "
                              "restore the index or use an intact checkout")
    if status == 0:
        found = {path.relative_to(root).as_posix() for path in paths}
        missing = sorted({rel for rel in output.split("\0") if rel.endswith(".py")} - found)
        if missing:
            raise FileNotFoundError(f"missing tracked Python skill sources: {', '.join(missing)}")
    return paths


def check_python_sources(root, report):
    """Check Python syntax and return the sources for the remaining skill guards."""
    project = Path(root)
    scripts = project / ORCH_SCRIPTS
    sources, gate_sources = {}, {}
    try:
        skill_paths = skill_python_paths(project)
        tool_paths = python_paths(project / "tools")
    except OSError as exc:
        report.error("read", f"{exc}; action: restore the Python source tree and rerun python3 tools/repo.py check")
        return sources, gate_sources
    if skill_paths:
        for rel in (ORCH_ENTRY, _ORCH_CLI):
            if project / rel not in skill_paths:
                report.error("read", f"{rel} is missing from the Python skill; action: restore the file")
    scan_imports = has_gate_sources(scripts, skill_paths)
    for path in (*skill_paths, *tool_paths):
        rel = path.relative_to(project).as_posix()
        try:
            source = path.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(path), feature_version=PYTHON_FLOOR)
        except SyntaxError as exc:
            report.error("python-floor", f"{rel}:{exc.lineno}: use Python {_PYTHON_FLOOR_TEXT} syntax ({exc.msg})")
        except (OSError, UnicodeDecodeError) as exc:
            report.error("read", f"{rel}: {exc}; action: restore read access and valid UTF-8")
        else:
            if path.is_relative_to(scripts):
                sources[rel] = tree
                if scan_imports:
                    gate_sources[path.relative_to(scripts)] = source
                check_identity_boundary(tree, path.stem, report)
                check_run_comparisons(tree, rel, report, source)
    return sources, gate_sources


_PROCESS_CALLS = {"spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"}
_PROCESS_TIMEOUT_MS_CALLS = {"executePipe", "runMutateCheck", "runOrchPython", "runPythonOracle",
                             "spawnExec", "spawnTextExec", "spawnUtf8Exec"}
_PYTHON_PROCESS_CALLS = {
    "run_cli", "subprocess.run", "subprocess.call", "subprocess.check_call", "subprocess.check_output",
}
_TS_TIMEOUT_TOKENS = re.compile(
    r"""//[^\n]*|/\*[\s\S]*?\*/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'"""
    r"""|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|[.()[\]{},:]"""
)
_TIMEOUT_CONTRACT = re.compile(r"(?:#|//)\s*timeout-contract:\s*\S")


def python_process_timeout_lines(source):
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return  # Syntax diagnostics belong to the Python linter.
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not any(kw.arg == "timeout" for kw in node.keywords):
            continue
        name = ast.unparse(node.func)
        if name not in _PYTHON_PROCESS_CALLS and not name.endswith((".wait", ".communicate", ".join")):
            continue
        for kw in node.keywords:
            val = kw.value
            if (kw.arg == "timeout" and isinstance(val, ast.Constant)
                    and type(val.value) in (int, float) and 0 <= val.value < 120):
                yield val.lineno


def typescript_process_timeout_lines(source):
    """Recognize inline options of common child-process APIs without running Node."""
    tokens = [m for m in _TS_TIMEOUT_TOKENS.finditer(source) if not m[0].startswith(("//", "/*"))]
    frames = []
    for i, token in enumerate(tokens):
        value = token[0]
        if value in ("(", "[", "{"):
            parent = frames[-1] if frames else ("", "")
            callee = tokens[i - 1][0] if i else ""
            purpose = ""
            if value == "(" and callee in _PROCESS_CALLS:
                purpose = "timeout"
            if value == "(" and callee in _PROCESS_TIMEOUT_MS_CALLS:
                purpose = "timeoutMs"
            if value == "{" and parent[0] == "(" and parent[1]:
                purpose = parent[1]
            frames.append((value, purpose))
        elif value in (")", "]", "}") and frames and frames[-1][0] == {")": "(", "]": "[", "}": "{"}[value]:
            frames.pop()
        elif value in {"timeout", "timeoutMs"} and i + 3 < len(tokens):
            following = tuple(m[0] for m in tokens[i + 1:i + 4])
            option = frames and frames[-1] == ("{", value) and following[0] == ":" and following[2] in (",", "}")
            signal = (value == "timeout" and i >= 2 and tokens[i - 2][0] == "AbortSignal" and tokens[i - 1][0] == "."
                      and following[0] == "(" and following[2] == ")")
            number = following[1].replace("_", "")
            if (option or signal) and number.isdecimal() and int(number) < 120_000:
                yield source.count("\n", 0, tokens[i + 2].start()) + 1

_ADDED_RANGE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")


def added_test_lines(root, base, run):
    """Return changed line ranges, plus untracked paths whose lines are all new."""
    start = git_output(root, run, "merge-base", base, "HEAD").strip()
    diff = git_output(root, run, "-c", "core.quotePath=false", "diff", "--no-ext-diff",
                      "--no-textconv", "--find-renames", "--unified=0", start, "--", "tests", "engine")
    added = {}
    path = None
    for line in diff.splitlines():
        if line.startswith("diff --git "):
            path = None
        elif line.startswith("+++ b/"):
            path = line[6:].removesuffix("\t")
        elif path and (match := _ADDED_RANGE.match(line)):
            first, count = int(match[1]), int(match[2] or "1")
            if count:
                added.setdefault(path, []).append(range(first, first + count))
    for path in git_output(root, run, "ls-files", "--others", "--exclude-standard", "-z",
                           "--", "tests", "engine").split("\0"):
        if path:
            added[path] = None
    return added


def check_process_timeouts(root, base, run, report):
    try:
        added = added_test_lines(root, base, run)
    except ValueError:
        return  # The base-ref check reports an invalid comparison.
    for path, ranges in sorted(added.items()):
        if path.startswith("tests/") and path.endswith(".py"):
            scan, constant = python_process_timeout_lines, "PROCESS_HANG_TIMEOUT"
        elif path.startswith("engine/") and path.endswith((".test.ts", ".fixture.ts", "-fixture.ts")):
            scan, constant = typescript_process_timeout_lines, "PROCESS_HANG_TIMEOUT_MS"
        else:
            continue
        try:
            source = Path(root, path).read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            continue
        lines = source.splitlines()
        for lineno in sorted(set(scan(source))):
            if ranges is not None and not any(lineno in batch for batch in ranges):
                continue
            if not _TIMEOUT_CONTRACT.search(lines[lineno - 1]):
                report.warning("test-process-timeout",
                               f"{path}:{lineno}: does this test depend on expiration or a timing bound? "
                               "If so, add an inline timeout-contract: comment explaining the assertion. "
                               f"Otherwise, use {constant} for the hang cutoff.")


def run_checks(root, base=None, run=sh, terms_file=None, *, merge_group=False):
    report = Report()
    check_launcher(root, report)
    check_portable_shell(root, report)
    md_files = list_md(root)
    texts = {}
    for rel in md_files:
        try:
            with open(os.path.join(root, rel), encoding="utf-8") as fh:
                texts[rel] = fh.read()
        except (OSError, UnicodeDecodeError) as exc:
            report.error("read", f"{rel}: {exc}; action: restore read access and valid UTF-8")
    skill_sources, gate_sources = check_python_sources(root, report)
    if report.errors:
        return report
    if gate_sources:
        check_gate_imports(gate_sources, report, feature_version=PYTHON_FLOOR)
    cli_description = _cli_description(skill_sources[_ORCH_CLI]) if skill_sources else None
    check_python_floor_declarations(root, texts, cli_description, report)
    _, current_version = check_versions(root, report)
    check_test_skill_version(root, current_version, report)
    check_skill_version_policy(root, report)
    if base:
        check_process_timeouts(root, base, run, report)
        check_candidate(root, report, base, run, merge_group=merge_group)
        check_added_comments(root, report, base, run)
        check_line_headroom(root, report, base, run)
        if not any(error.startswith("version-git:") for error in report.errors):
            check_suite_cpu(root, report, base, run)
            check_test_weights(root, report, base, run)
            check_engine_pins(root, report, base, run)
    check_harnesses(root, report)
    check_links(root, report, md_files, texts)
    check_pointers(root, report, md_files, texts)
    check_changelog_pointers(report, texts, texts.__getitem__)
    check_budgets(root, report, texts)
    check_leaks(report, md_files, texts)
    check_private_terms(root, report, run, terms_file)
    check_models(root, report, md_files, texts)
    check_pinned(root, report)
    check_knobs(root, report, skill_sources)
    check_cli(root, report, md_files, texts)
    check_done_when(root, report, texts)
    if skill_sources:
        check_hot_path(root, report)
    return report


def cmd_check(root, base, out=print, full=False, *, merge_group=False,
              skip_gate_diff=False, gate_diff_success_file=None):
    try:
        report = run_checks(root, base, merge_group=merge_group)
    except (OSError, UnicodeDecodeError) as exc:
        out(f"error: check: cannot read a file: {exc}; action: restore read access and valid UTF-8, then rerun python3 tools/repo.py check")
        return 1
    for line in report.render_compact(full):
        out(line)
    if (base and not skip_gate_diff and (Path(root) / ORCH_ENTRY).is_file()
            and (Path(root) / "tests/fixtures/gate-stories").is_dir()):
        from . import gate_diff
        if gate_diff.replay_needed(root, base):
            def record_success():
                if gate_diff_success_file is not None:
                    try:
                        gate_diff_success_file.write_text("passed\n")
                    except OSError:
                        out("warning: gate-diff: cannot record the successful replay; "
                            "action: use a writable --gate-diff-success-file")

            gate_diff.run(root, base, out, full=full, advisory=True, on_success=record_success)
    out(report.closing())
    return 1 if report.errors else 0
