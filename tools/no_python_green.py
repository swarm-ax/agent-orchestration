#!/usr/bin/env python3
"""Validate and run the grow-only no-Python green-list ratchet.

Each manifest entry is a single test case of the form:
    tests/test_example.py::TestClass.test_method

A test case counts as proven green ONLY if all five hold:
  1. It PASSES with AO_ALLOW_PYTHON=0 against the bundled Node engine (ORCH_BIN).
  2. It executes at least one ORCH_BIN invocation during that test case (orch_calls >= 1).
  3. Zero engine defer/refuse events occur during that test case (defers == 0).
  4. Zero blocked imports of ``orch`` or ``orch_*`` occur (blocked_imports == 0).
  5. It does NOT pass when run against a broken ``exit 99`` engine stub.

Passing test cases with zero ORCH_BIN calls are reported separately as
``not-exercised`` and are neither counted as proven green nor as ratchet
failures during discovery.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import importlib.abc
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.test_scratch import test_scratch

DEFAULT_MANIFEST = REPO_ROOT / "tests" / "no_python_green.txt"
_CASE_ENTRY_RE = re.compile(
    r"^(tests/test_[A-Za-z0-9_]+\.py)::([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+)$"
)
_CALL_LOG_ENV = "AO_NO_PYTHON_CALL_LOG"
_FALLBACK_LOG_ENV = "AO_NO_PYTHON_FALLBACK_LOG"
_DEFER_LOG_ENV = "AO_NO_PYTHON_DEFER_LOG"
_BROKEN_ENGINE_EXEC = ["/bin/sh", "-c", "exit 99"]


class _BlockOrchImports(importlib.abc.MetaPathFinder):
    """Block importing Python skill modules (orch, orch_*) in the test process."""

    def __init__(self) -> None:
        self.blocked: list[str] = []

    def clear_case(self) -> None:
        self.blocked.clear()

    def find_spec(self, fullname: str, path=None, target=None):  # noqa: ANN001, D401
        top = fullname.split(".", 1)[0]
        if top == "orch" or top.startswith("orch_"):
            self.blocked.append(fullname)
            raise ImportError(f"blocked import of Python skill module '{fullname}' in no-python green ratchet")
        return None


def _install_orch_import_blocker() -> _BlockOrchImports:
    for finder in sys.meta_path:
        if isinstance(finder, _BlockOrchImports):
            return finder
    blocker = _BlockOrchImports()
    sys.meta_path.insert(0, blocker)
    return blocker


def parse_manifest(text: str) -> list[str]:
    """Return non-empty, non-comment entries from a green-list manifest."""
    entries: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        entries.append(line)
    return entries


def split_case_entry(entry: str) -> tuple[str, str]:
    """Split ``tests/test_x.py::Cls.test_y`` into ``(test_file, qualname)``."""
    match = _CASE_ENTRY_RE.match(entry)
    if not match:
        raise ValueError(f"invalid test case entry: {entry}")
    return match.group(1), match.group(2)


def case_entry_from_id(test_file: str, test_id: str) -> str:
    """Convert a unittest test id into canonical ``tests/test_x.py::Cls.test_y`` form."""
    module = test_file[:-3].replace("/", ".")
    prefix = f"{module}."
    qualname = test_id[len(prefix):] if test_id.startswith(prefix) else test_id
    return f"{test_file}::{qualname}"


def validate_manifest(entries: list[str], repo_root: Path = REPO_ROOT) -> list[str]:
    """Validate that entries are non-empty, sorted, unique, and point to existing test files."""
    errors: list[str] = []
    if not entries:
        errors.append("manifest must not be empty")
        return errors

    seen: set[str] = set()
    for entry in entries:
        if entry in seen:
            errors.append(f"duplicate entry: {entry}")
        seen.add(entry)
        match = _CASE_ENTRY_RE.match(entry)
        if not match:
            errors.append(
                f"invalid test case entry (expected tests/test_*.py::Class.test_method): {entry}"
            )
            continue
        test_file = match.group(1)
        if not (repo_root / test_file).is_file():
            errors.append(f"missing test file: {test_file}")

    if entries != sorted(entries):
        errors.append("manifest entries must be sorted lexicographically")
    return errors


def check_grow_only(base_entries: list[str], current_entries: list[str]) -> list[str]:
    """Fail if any entry in base_entries was removed from current_entries."""
    removed = sorted(set(base_entries) - set(current_entries))
    if not removed:
        return []
    return [f"green list shrank (removed {len(removed)}): {', '.join(removed)}"]


def _read_git_manifest(base_ref: str, manifest_rel: str, repo_root: Path) -> tuple[list[str] | None, str | None]:
    verify = subprocess.run(
        ["git", "rev-parse", "--verify", "--quiet", f"{base_ref}^{{commit}}"],
        cwd=repo_root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if verify.returncode != 0:
        return None, f"git ref not found: {base_ref}"
    exists = subprocess.run(
        ["git", "cat-file", "-e", f"{base_ref}:{manifest_rel}"],
        cwd=repo_root,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    if exists.returncode != 0:
        return None, None
    proc = subprocess.run(
        ["git", "show", f"{base_ref}:{manifest_rel}"],
        cwd=repo_root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if proc.returncode != 0:
        return None, f"failed to read {base_ref}:{manifest_rel}: {proc.stderr.strip()}"
    return parse_manifest(proc.stdout), None


def run_check(manifest_path: Path, base_ref: str | None = None, repo_root: Path = REPO_ROOT) -> int:
    if not manifest_path.is_file():
        print(f"error: manifest not found: {manifest_path}", file=sys.stderr)
        return 1
    entries = parse_manifest(manifest_path.read_text(encoding="utf-8"))
    errors = validate_manifest(entries, repo_root=repo_root)
    if base_ref:
        try:
            manifest_rel = manifest_path.resolve().relative_to(repo_root.resolve()).as_posix()
        except ValueError:
            manifest_rel = manifest_path.as_posix()
        base_entries, git_error = _read_git_manifest(base_ref, manifest_rel, repo_root)
        if git_error is not None:
            errors.append(git_error)
        elif base_entries is not None:
            errors.extend(check_grow_only(base_entries, entries))
    if errors:
        for err in errors:
            print(f"error: {err}", file=sys.stderr)
        return 1
    print(f"ok: {len(entries)} verified green-list entries ({manifest_path.name})")
    return 0


def _write_python_stubs(stub_bin: Path, default_fallback_log: Path) -> None:
    stub_bin.mkdir(parents=True, exist_ok=True)
    stub_script = (
        "#!/bin/sh\n"
        f'log_path="${{{_FALLBACK_LOG_ENV}:-{default_fallback_log}}}"\n'
        'printf \'%s %s\\n\' "$0" "$*" >> "$log_path" || {\n'
        '  printf \'error: failed to write python fallback log: %s\\n\' "$log_path" >&2\n'
        "  exit 99\n"
        "}\n"
        'printf \'error: unexpected python fallback in no-python green ratchet\\n\' >&2\n'
        "exit 99\n"
    )
    for name in ("python3", "python"):
        target = stub_bin / name
        target.write_text(stub_script, encoding="utf-8")
        target.chmod(0o755)


def _write_launcher_wrapper(
    launcher: Path,
    stub_bin: Path,
    default_call_log: Path,
    exec_cmd: list[str],
    *,
    default_defer_log: Path | None = None,
    skill_cli: Path | None = None,
) -> Path:
    quoted_exec = " ".join(shlex.quote(part) for part in exec_cmd)
    skill_env = f'AO_PYTHON_CLI={shlex.quote(str(skill_cli))} ' if skill_cli is not None else ""
    defer_env = (
        f'{_DEFER_LOG_ENV}="${{{_DEFER_LOG_ENV}:-{default_defer_log}}}" '
        if default_defer_log is not None
        else ""
    )
    launcher.write_text(
        "#!/bin/sh\n"
        f'call_log="${{{_CALL_LOG_ENV}:-{default_call_log}}}"\n'
        'printf \'1\\n\' >> "$call_log" || {\n'
        '  printf \'error: failed to write ORCH_BIN call log: %s\\n\' "$call_log" >&2\n'
        "  exit 98\n"
        "}\n"
        f'{defer_env}{skill_env}PATH={shlex.quote(str(stub_bin))}:"$PATH" exec {quoted_exec} "$@"\n',
        encoding="utf-8",
    )
    launcher.chmod(0o755)
    return launcher


def _build_engine_shim(tmpdir: Path, repo_root: Path) -> tuple[Path, Path, Path, Path]:
    if not shutil.which("bun"):
        raise RuntimeError("error: 'bun' is required to bundle the Node engine wrapper; install bun and retry")
    entry = tmpdir / "entry.ts"
    bundle = tmpdir / "orch-ts.mjs"
    stub_bin = tmpdir / "stub-bin"
    stub_log = tmpdir / "python-fallback.log"
    call_log = tmpdir / "orch-calls.log"
    defer_log = tmpdir / "orch-defers.log"
    launcher = tmpdir / "orch-bin"

    _write_python_stubs(stub_bin, stub_log)

    sr = repo_root / "engine" / "src" / "slice-router"
    bridge_discovery = json.dumps(str(sr / "bridge-discovery.ts"))
    router = json.dumps(str(sr / "router.ts"))
    slice_commands = json.dumps(str(sr / "slice-commands.ts"))
    wire = json.dumps(str(sr / "wire.ts"))
    slice_a = json.dumps(str(sr / "slice-a.ts"))
    slice_b = json.dumps(str(sr / "slice-b.ts"))
    slice_c = json.dumps(str(sr / "slice-c.ts"))
    keyed_cli = json.dumps(str(sr / "keyed-cli.ts"))
    entry.write_text(
        'import { appendFileSync } from "node:fs";\n'
        'import process from "node:process";\n'
        f'import {{ applyDiscoveryBridge }} from {bridge_discovery};\n'
        f'import {{ NODE_SLICES }} from {router};\n'
        f'import {{ SLICE_A_COMMANDS, SLICE_B_COMMANDS, SLICE_C_COMMANDS }} from {slice_commands};\n'
        f'import {{ runPorted, type Dispatch }} from {wire};\n\n'
        f'const deferLogPath = process.env.{_DEFER_LOG_ENV};\n'
        "let dispatchCalled = false;\n\n"
        "function recordDefer(kind: string, reason: string, command = \"\"): void {\n"
        "  if (!deferLogPath) return;\n"
        '  appendFileSync(deferLogPath, JSON.stringify({ kind, command, reason }) + "\\n");\n'
        "}\n\n"
        "const SLICE_A = new Set<string>(SLICE_A_COMMANDS);\n"
        "const SLICE_B = new Set<string>(SLICE_B_COMMANDS);\n"
        "const SLICE_C = new Set<string>(SLICE_C_COMMANDS);\n\n"
        "async function slices(command?: string): Promise<Dispatch> {\n"
        "  if (command !== undefined && SLICE_A.has(command)) {\n"
        f"    const a = await import({slice_a});\n"
        "    return (cmd, argv, ctx) => a.dispatchSliceA(cmd, argv, ctx);\n"
        "  }\n"
        "  if (command !== undefined && SLICE_B.has(command)) {\n"
        f"    const b = await import({slice_b});\n"
        "    return (cmd, argv, ctx) => b.dispatchSliceB(cmd, argv, ctx);\n"
        "  }\n"
        "  if (command !== undefined && SLICE_C.has(command)) {\n"
        f"    const c = await import({slice_c});\n"
        "    return (cmd, argv, ctx) => c.dispatchSliceC(cmd, argv, ctx);\n"
        "  }\n"
        "  const [a, b, c] = await Promise.all([\n"
        f"    import({slice_a}),\n"
        f"    import({slice_b}),\n"
        f"    import({slice_c}),\n"
        "  ]);\n"
        "  return (cmd, argv, ctx) => {\n"
        "    if (SLICE_A.has(cmd)) return a.dispatchSliceA(cmd, argv, ctx);\n"
        "    return SLICE_B.has(cmd) ? b.dispatchSliceB(cmd, argv, ctx) : c.dispatchSliceC(cmd, argv, ctx);\n"
        "  };\n"
        "}\n\n"
        "async function load(command?: string, argv: readonly string[] = []): Promise<Dispatch> {\n"
        "  const plain = await slices(command);\n"
        '  const base: Dispatch = argv.some((arg) => arg.split("=")[0] === "--idempotency-key")\n'
        "    ? await (async () => {\n"
        f"        const {{ runKeyed }} = await import({keyed_cli});\n"
        "        return (cmd, args, ctx) => runKeyed(cmd, args, plain, ctx) ?? plain(cmd, args, ctx);\n"
        "      })()\n"
        "    : plain;\n"
        "  return (cmd, args, ctx) => {\n"
        "    dispatchCalled = true;\n"
        "    try {\n"
        "      const result = base(cmd, args, ctx);\n"
        '      if (result.status === "defer") {\n'
        '        recordDefer("defer", result.reason, cmd);\n'
        "      }\n"
        "      return result;\n"
        "    } catch (error) {\n"
        '      recordDefer("error", String(error), cmd);\n'
        "      throw error;\n"
        "    }\n"
        "  };\n"
        "}\n\n"
        "const code = await runPorted(process.argv.slice(2), {\n"
        "  native: false,\n"
        "  node: true,\n"
        "  nodeSlices: NODE_SLICES,\n"
        "  load,\n"
        "  beforeRun: applyDiscoveryBridge,\n"
        '  defaultEngine: "ts",\n'
        "  allowPython: false,\n"
        '  lastPython: { tag: "pilot", migrationReference: "references/no-python.md" },\n'
        "});\n"
        "if (!dispatchCalled && code === 1) {\n"
        '  recordDefer("refuse", "engine refused before dispatch", process.argv[2] ?? "");\n'
        "}\n"
        'if (typeof code === "number") process.exit(code);\n',
        encoding="utf-8",
    )
    subprocess.run(
        ["bun", "build", str(entry), "--target=node", "--format=esm", f"--outfile={bundle}"],
        check=True,
        cwd=repo_root,
    )
    skill_cli = repo_root / "skills" / "agent-orchestration" / "scripts" / "orch.py"
    _write_launcher_wrapper(
        launcher,
        stub_bin,
        call_log,
        ["node", str(bundle)],
        default_defer_log=defer_log,
        skill_cli=skill_cli if skill_cli.is_file() else None,
    )
    return launcher, stub_log, call_log, defer_log


def _count_lines(path: Path) -> int:
    if not path.is_file():
        return 0
    return sum(1 for line in path.read_text(encoding="utf-8").splitlines() if line.strip())


def _iter_suite_cases(suite: unittest.TestSuite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _iter_suite_cases(item)
        else:
            yield item


def _format_err_tail(err) -> str:
    if not err:
        return ""
    exc_type, exc_val, _ = err
    return f"{exc_type.__name__}: {exc_val}".splitlines()[0]


class _TrackingResult(unittest.TestResult):
    def __init__(
        self,
        test_file: str,
        call_log: Path,
        fallback_log: Path,
        defer_log: Path,
        blocker: _BlockOrchImports,
    ) -> None:
        super().__init__()
        self.test_file = test_file
        self.call_log = call_log
        self.fallback_log = fallback_log
        self.defer_log = defer_log
        self.blocker = blocker
        self.records: list[dict[str, object]] = []
        self._current_start: float = 0.0
        self._calls_before: int = 0
        self._fallbacks_before: int = 0
        self._defers_before: int = 0
        self._status: str = "pass"
        self._reason: str = ""

    def startTest(self, test: unittest.TestCase) -> None:
        super().startTest(test)
        self._current_start = time.monotonic()
        self._calls_before = _count_lines(self.call_log)
        self._fallbacks_before = _count_lines(self.fallback_log)
        self._defers_before = _count_lines(self.defer_log)
        self._status = "pass"
        self._reason = ""
        self.blocker.clear_case()

    def addError(self, test, err) -> None:
        super().addError(test, err)
        self._status = "error"
        self._reason = _format_err_tail(err)

    def addFailure(self, test, err) -> None:
        super().addFailure(test, err)
        if self._status == "pass":
            self._status = "fail"
            self._reason = _format_err_tail(err)

    def addSkip(self, test, reason: str) -> None:
        super().addSkip(test, reason)
        self._status = "skip"
        self._reason = reason

    def addExpectedFailure(self, test, err) -> None:
        super().addExpectedFailure(test, err)
        self._status = "pass"

    def addUnexpectedSuccess(self, test) -> None:
        super().addUnexpectedSuccess(test)
        self._status = "fail"
        self._reason = "unexpected success"

    def addSubTest(self, test, subtest, err) -> None:
        super().addSubTest(test, subtest, err)
        if err is not None:
            self._status = "fail"
            if not self._reason:
                self._reason = _format_err_tail(err)

    def stopTest(self, test: unittest.TestCase) -> None:
        elapsed = time.monotonic() - self._current_start
        orch_calls = _count_lines(self.call_log) - self._calls_before
        fallbacks = _count_lines(self.fallback_log) - self._fallbacks_before
        defers = _count_lines(self.defer_log) - self._defers_before
        blocked = list(self.blocker.blocked)
        entry = case_entry_from_id(self.test_file, test.id())
        status = self._status
        reason = self._reason
        if fallbacks > 0:
            status = "fallback"
            reason = f"python fallback detected ({fallbacks})"
            classification = "red"
        elif defers > 0:
            status = "deferred"
            reason = f"engine deferred ({defers})"
            classification = "red"
        elif blocked:
            status = "blocked-import"
            reason = f"blocked import of Python skill module(s): {', '.join(blocked)}"
            classification = "red"
        elif status == "pass":
            if orch_calls >= 1:
                classification = "green"
            else:
                classification = "not-exercised"
        elif status == "skip":
            classification = "skip"
        else:
            classification = "red"
        self.records.append(
            {
                "entry": entry,
                "status": status,
                "classification": classification,
                "elapsed": elapsed,
                "orch_calls": orch_calls,
                "fallbacks": fallbacks,
                "defers": defers,
                "blocked_imports": blocked,
                "reason": reason,
            }
        )
        super().stopTest(test)


def _run_file_worker(
    test_file: str,
    call_log: Path,
    fallback_log: Path,
    defer_log: Path,
    result_json: Path,
    only_cases: list[str],
    repo_root: Path,
) -> int:
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    blocker = _install_orch_import_blocker()
    blocker.clear_case()

    module = test_file[:-3].replace("/", ".")
    loader = unittest.defaultTestLoader
    load_error = ""
    try:
        loaded = loader.loadTestsFromName(module)
    except Exception as exc:  # noqa: BLE001
        loaded = None
        load_error = f"{type(exc).__name__}: {exc}"

    if load_error:
        payload = {
            "test_file": test_file,
            "load_error": load_error,
            "blocked_imports": list(blocker.blocked),
            "cases": [],
        }
        result_json.write_text(json.dumps(payload), encoding="utf-8")
        return 1

    if only_cases:
        wanted = set(only_cases)
        filtered = unittest.TestSuite()
        found: set[str] = set()
        for case in _iter_suite_cases(loaded):
            entry = case_entry_from_id(test_file, case.id())
            if entry in wanted:
                filtered.addTest(case)
                found.add(entry)
        missing = sorted(wanted - found)
        suite = filtered
    else:
        missing = []
        suite = loaded

    result = _TrackingResult(test_file, call_log, fallback_log, defer_log, blocker)
    suite.run(result)

    for entry in missing:
        result.records.append(
            {
                "entry": entry,
                "status": "error",
                "classification": "red",
                "elapsed": 0.0,
                "orch_calls": 0,
                "fallbacks": 0,
                "defers": 0,
                "blocked_imports": [],
                "reason": "test case not found in module",
            }
        )

    payload = {
        "test_file": test_file,
        "load_error": "",
        "blocked_imports": list(blocker.blocked),
        "cases": result.records,
    }
    result_json.write_text(json.dumps(payload), encoding="utf-8")
    return 0


def _run_one_file(
    launcher: Path,
    call_log: Path,
    stub_log: Path,
    defer_log: Path,
    result_json: Path,
    test_file: str,
    only_cases: list[str],
    timeout: int,
    repo_root: Path,
) -> dict[str, object]:
    env = dict(os.environ)
    env["ORCH_BIN"] = str(launcher)
    env["AO_ALLOW_PYTHON"] = "0"
    env[_CALL_LOG_ENV] = str(call_log)
    env[_FALLBACK_LOG_ENV] = str(stub_log)
    env[_DEFER_LOG_ENV] = str(defer_log)
    cmd = [
        sys.executable,
        str(Path(__file__).resolve()),
        "--_run-file",
        test_file,
        "--_call-log",
        str(call_log),
        "--_fallback-log",
        str(stub_log),
        "--_defer-log",
        str(defer_log),
        "--_result-json",
        str(result_json),
        "--_repo-root",
        str(repo_root),
        *only_cases,
    ]
    start = time.monotonic()
    try:
        proc = subprocess.run(
            cmd,
            cwd=repo_root,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
        )
        elapsed = time.monotonic() - start
        if result_json.is_file():
            data = json.loads(result_json.read_text(encoding="utf-8"))
        else:
            tail = proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else f"rc={proc.returncode}"
            data = {
                "test_file": test_file,
                "load_error": tail,
                "blocked_imports": [],
                "cases": [],
            }
        data["elapsed"] = elapsed
        data["file_fallbacks"] = _count_lines(stub_log)
        data["file_defers"] = _count_lines(defer_log)
        data["file_orch_calls"] = _count_lines(call_log)
        return data
    except subprocess.TimeoutExpired:
        elapsed = time.monotonic() - start
        return {
            "test_file": test_file,
            "load_error": f"TIMEOUT after {timeout}s",
            "blocked_imports": [],
            "cases": [],
            "elapsed": elapsed,
            "file_fallbacks": _count_lines(stub_log),
            "file_defers": _count_lines(defer_log),
            "file_orch_calls": _count_lines(call_log),
        }


def _group_entries_by_file(entries: list[str]) -> dict[str, list[str]]:
    grouped: dict[str, list[str]] = {}
    for entry in entries:
        test_file, _ = split_case_entry(entry)
        grouped.setdefault(test_file, []).append(entry)
    return grouped


def _print_case_summary(
    *,
    green_cases: list[str],
    not_exercised_cases: list[str],
    skipped_cases: list[str],
    red_cases: list[dict[str, object]],
    load_errors: list[tuple[str, str]],
    wall: float,
) -> None:
    print(
        f"summary: {len(green_cases)} green, {len(not_exercised_cases)} not-exercised, "
        f"{len(skipped_cases)} skipped, {len(red_cases)} red, "
        f"{len(load_errors)} load-errors, wall={wall:.2f}s"
    )
    if red_cases:
        for rec in red_cases:
            print(
                f"  FAIL {rec['entry']} (status={rec['status']}, orch_calls={rec['orch_calls']}, "
                f"defers={rec.get('defers', 0)}, fallbacks={rec['fallbacks']}) {rec['reason']}",
                file=sys.stderr,
            )
    if load_errors:
        for test_file, err in load_errors:
            print(f"  LOAD_ERROR {test_file}: {err}", file=sys.stderr)


def _execute_grouped(
    grouped: dict[str, list[str]],
    *,
    jobs: int,
    timeout: int,
    repo_root: Path,
    engine_exec: list[str] | None,
    label_prefix: str = "",
) -> tuple[list[str], list[str], list[str], list[dict[str, object]], list[tuple[str, str]], list[str], float]:
    with test_scratch(), tempfile.TemporaryDirectory(prefix="ao-no-python-green-") as td:
        tmpdir = Path(td)
        if engine_exec is not None:
            stub_bin = tmpdir / "stub-bin"
            stub_log = tmpdir / "python-fallback.log"
            call_log = tmpdir / "orch-calls.log"
            defer_log = tmpdir / "orch-defers.log"
            launcher = tmpdir / "orch-bin"
            _write_python_stubs(stub_bin, stub_log)
            _write_launcher_wrapper(launcher, stub_bin, call_log, engine_exec, default_defer_log=defer_log)
            print(f"{label_prefix}using custom engine wrapper; running {len(grouped)} files with jobs={jobs}")
        else:
            build_start = time.monotonic()
            try:
                launcher, stub_log, _, _ = _build_engine_shim(tmpdir, repo_root)
            except RuntimeError as exc:
                return [], [], [], [], [("<bundle>", str(exc))], [], 0.0
            build_elapsed = time.monotonic() - build_start
            print(f"{label_prefix}bundled engine wrapper in {build_elapsed:.2f}s; running {len(grouped)} files with jobs={jobs}")

        suite_start = time.monotonic()
        green_cases: list[str] = []
        not_exercised_cases: list[str] = []
        skipped_cases: list[str] = []
        red_cases: list[dict[str, object]] = []
        load_errors: list[tuple[str, str]] = []
        fallback_lines: list[str] = []

        tasks = [
            (
                idx,
                test_file,
                only_cases,
                tmpdir / f"calls-{idx}.log",
                tmpdir / f"fallback-{idx}.log",
                tmpdir / f"defers-{idx}.log",
                tmpdir / f"result-{idx}.json",
            )
            for idx, (test_file, only_cases) in enumerate(grouped.items())
        ]

        with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
            for item, data in zip(
                tasks,
                pool.map(
                    lambda t: _run_one_file(launcher, t[3], t[4], t[5], t[6], t[1], t[2], timeout, repo_root),
                    tasks,
                ),
            ):
                _, test_file, _, _, flog, _, _ = item
                file_err = str(data.get("load_error") or "")
                file_fallbacks = int(data.get("file_fallbacks") or 0)
                file_defers = int(data.get("file_defers") or 0)
                elapsed = float(data.get("elapsed") or 0.0)
                cases = list(data.get("cases") or [])

                f_green = 0
                f_ne = 0
                f_skip = 0
                f_red = 0
                for rec in cases:
                    cls = rec["classification"]
                    if cls == "green":
                        f_green += 1
                        green_cases.append(str(rec["entry"]))
                    elif cls == "not-exercised":
                        f_ne += 1
                        not_exercised_cases.append(str(rec["entry"]))
                    elif cls == "skip":
                        f_skip += 1
                        skipped_cases.append(str(rec["entry"]))
                    else:
                        f_red += 1
                        red_cases.append(rec)

                if file_err:
                    load_errors.append((test_file, file_err))
                    label = "LOAD_ERR"
                elif f_red > 0 or file_fallbacks > 0:
                    label = "RED"
                elif f_green > 0:
                    label = "GREEN"
                elif f_ne > 0:
                    label = "NOT_EXERC"
                else:
                    label = "SKIP"

                print(
                    f"  {label:10s} {elapsed:6.2f}s  green={f_green} not_exercised={f_ne} "
                    f"skip={f_skip} red={f_red} defers={file_defers} fallbacks={file_fallbacks}  {test_file}"
                )

                if file_fallbacks > 0 and flog.is_file():
                    fallback_lines.extend(
                        f"{test_file}: {line}"
                        for line in flog.read_text(encoding="utf-8").splitlines()
                        if line.strip()
                    )

        wall = time.monotonic() - suite_start
        if stub_log.exists() and stub_log.read_text(encoding="utf-8").strip():
            fallback_lines.extend(
                line for line in stub_log.read_text(encoding="utf-8").splitlines() if line.strip()
            )

    green_cases.sort()
    not_exercised_cases.sort()
    skipped_cases.sort()
    return green_cases, not_exercised_cases, skipped_cases, red_cases, load_errors, fallback_lines, wall


def run_suite(
    manifest_path: Path,
    *,
    jobs: int,
    timeout: int,
    base_ref: str | None = None,
    repo_root: Path = REPO_ROOT,
    engine_exec: list[str] | None = None,
    discover_files: list[str] | None = None,
    write_manifest: bool = False,
    control_broken: bool = False,
) -> int:
    is_discover = discover_files is not None
    if not is_discover:
        rc = run_check(manifest_path, base_ref=base_ref, repo_root=repo_root)
        if rc != 0:
            return rc
        entries = parse_manifest(manifest_path.read_text(encoding="utf-8"))
        grouped = _group_entries_by_file(entries)
    else:
        entries = []
        grouped = {f: [] for f in sorted(discover_files)}

    if control_broken:
        effective_exec = engine_exec if engine_exec is not None else _BROKEN_ENGINE_EXEC
        green_cases, not_exercised_cases, skipped_cases, red_cases, load_errors, fallback_lines, wall = (
            _execute_grouped(
                grouped,
                jobs=jobs,
                timeout=timeout,
                repo_root=repo_root,
                engine_exec=effective_exec,
                label_prefix="[control-broken] ",
            )
        )
        false_passes = sorted(set(green_cases) | set(not_exercised_cases))
        print(
            f"control-broken summary: {len(false_passes)} false-pass, "
            f"{len(red_cases)} failed-as-expected, {len(skipped_cases)} skipped, "
            f"{len(load_errors)} load-errors, wall={wall:.2f}s"
        )
        for entry in false_passes:
            print(f"  FALSE_PASS {entry} (passed even against broken exit-99 engine)", file=sys.stderr)
        for test_file, err in load_errors:
            print(f"  LOAD_ERROR {test_file}: {err}", file=sys.stderr)
        return 1 if (false_passes or load_errors or fallback_lines) else 0

    green_cases, not_exercised_cases, skipped_cases, red_cases, load_errors, fallback_lines, wall = (
        _execute_grouped(
            grouped,
            jobs=jobs,
            timeout=timeout,
            repo_root=repo_root,
            engine_exec=engine_exec,
        )
    )

    if load_errors and any(f == "<bundle>" for f, _ in load_errors):
        for _, err in load_errors:
            print(err, file=sys.stderr)
        return 1

    if fallback_lines:
        print("error: Node engine attempted python fallback:", file=sys.stderr)
        for line in fallback_lines:
            print(f"  {line}", file=sys.stderr)

    _print_case_summary(
        green_cases=green_cases,
        not_exercised_cases=not_exercised_cases,
        skipped_cases=skipped_cases,
        red_cases=red_cases,
        load_errors=load_errors,
        wall=wall,
    )

    if is_discover:
        if write_manifest:
            if green_cases:
                broken_grouped = _group_entries_by_file(green_cases)
                b_green, b_ne, _, _, b_load_errors, _, _ = _execute_grouped(
                    broken_grouped,
                    jobs=jobs,
                    timeout=timeout,
                    repo_root=repo_root,
                    engine_exec=_BROKEN_ENGINE_EXEC,
                    label_prefix="[control-broken] ",
                )
                false_passes = set(b_green) | set(b_ne)
                if b_load_errors:
                    for test_file, err in b_load_errors:
                        print(f"  LOAD_ERROR (control-broken) {test_file}: {err}", file=sys.stderr)
                    return 1
                if false_passes:
                    print(
                        f"control-broken excluded {len(false_passes)} false-pass case(s):",
                        file=sys.stderr,
                    )
                    for entry in sorted(false_passes):
                        print(f"  EXCLUDED_FALSE_PASS {entry}", file=sys.stderr)
                green_cases = [entry for entry in green_cases if entry not in false_passes]
            header = (
                "# Grow-only green list of Python test cases verified proven green against the\n"
                "# bundled Node engine with ORCH_BIN, AO_ALLOW_PYTHON=0, orch_calls >= 1 per case,\n"
                "# defers == 0, blocked_imports == 0, fallbacks == 0, and failing under the\n"
                "# broken exit-99 engine control.\n"
                "#\n"
                "# Rules:\n"
                "#   - Sorted, unique, one tests/test_*.py::Class.test_method entry per line.\n"
                "#   - Only grow: never remove an entry without an explicit retirement decision.\n"
                "#   - Zero-call passing cases are reported as not-exercised (not listed here).\n"
                "#\n"
                "# Run:            python3 tools/no_python_green.py\n"
                "# Check:          python3 tools/no_python_green.py --check --base origin/main\n"
                "# Control broken: python3 tools/no_python_green.py --control-broken\n"
                "# Discover:       python3 tools/no_python_green.py --discover --write-manifest\n"
            )
            body = "\n".join(green_cases) + ("\n" if green_cases else "")
            manifest_path.write_text(header + body, encoding="utf-8")
            print(f"wrote {len(green_cases)} proven-green cases to {manifest_path}")
        return 1 if fallback_lines else 0

    # Manifest ratchet mode: every listed entry must be strictly proven green.
    if fallback_lines or load_errors or red_cases or skipped_cases or not_exercised_cases:
        for entry in not_exercised_cases:
            print(f"  NOT_EXERCISED {entry} (0 ORCH_BIN invocations)", file=sys.stderr)
        for entry in skipped_cases:
            print(f"  SKIPPED {entry}", file=sys.stderr)
        return 1

    if set(green_cases) != set(entries):
        missing = sorted(set(entries) - set(green_cases))
        for entry in missing:
            print(f"  MISSING {entry} (did not report GREEN)", file=sys.stderr)
        return 1
    return 0


def _all_test_files(repo_root: Path) -> list[str]:
    return sorted(
        p.relative_to(repo_root).as_posix()
        for p in (repo_root / "tests").glob("test_*.py")
        if p.is_file()
    )


def main(argv: list[str] | None = None) -> int:
    if argv is None:
        argv = sys.argv[1:]
    if argv and argv[0] == "--_run-file":
        parser = argparse.ArgumentParser()
        parser.add_argument("--_run-file", dest="test_file", required=True)
        parser.add_argument("--_call-log", dest="call_log", type=Path, required=True)
        parser.add_argument("--_fallback-log", dest="fallback_log", type=Path, required=True)
        parser.add_argument("--_defer-log", dest="defer_log", type=Path, required=True)
        parser.add_argument("--_result-json", dest="result_json", type=Path, required=True)
        parser.add_argument("--_repo-root", dest="repo_root", type=Path, required=True)
        parser.add_argument("only_cases", nargs="*")
        ns = parser.parse_args(argv)
        return _run_file_worker(
            ns.test_file,
            ns.call_log,
            ns.fallback_log,
            ns.defer_log,
            ns.result_json,
            ns.only_cases,
            ns.repo_root,
        )

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--check", action="store_true", help="validate manifest (and grow-only vs --base) without running tests")
    parser.add_argument("--base", default=None, help="git ref to enforce grow-only ratchet against")
    parser.add_argument("--control-broken", action="store_true", help="run manifest against a broken exit-99 engine stub and fail if any entry stays green")
    parser.add_argument("--discover", nargs="*", default=None, help="run test files (all tests/test_*.py if none given) and report green / not-exercised / red")
    parser.add_argument("--write-manifest", action="store_true", help="with --discover, overwrite --manifest with sorted proven-green cases")
    parser.add_argument("--jobs", type=int, default=min(4, os.cpu_count() or 1))
    parser.add_argument("--timeout", type=int, default=90, help="per-file timeout in seconds")
    args = parser.parse_args(argv)
    if args.check:
        return run_check(args.manifest, base_ref=args.base)
    discover_files = None
    if args.discover is not None:
        discover_files = args.discover if args.discover else _all_test_files(REPO_ROOT)
    return run_suite(
        args.manifest,
        jobs=max(1, args.jobs),
        timeout=max(1, args.timeout),
        base_ref=args.base,
        discover_files=discover_files,
        write_manifest=args.write_manifest,
        control_broken=args.control_broken,
    )


if __name__ == "__main__":
    raise SystemExit(main())
