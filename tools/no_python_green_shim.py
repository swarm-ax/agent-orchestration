"""Engine shim builder, import blocker, and per-file worker for no_python_green."""

from __future__ import annotations

import importlib.abc
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import time
import unittest

_CALL_LOG_ENV = "AO_NO_PYTHON_CALL_LOG"
_FALLBACK_LOG_ENV = "AO_NO_PYTHON_FALLBACK_LOG"
_DEFER_LOG_ENV = "AO_NO_PYTHON_DEFER_LOG"
_BROKEN_ENGINE_EXEC = ["/bin/sh", "-c", "exit 99"]


def case_entry_from_id(test_file: str, test_id: str) -> str:
    """Convert a unittest test id into canonical ``tests/test_x.py::Cls.test_y`` form."""
    module = test_file[:-3].replace("/", ".")
    prefix = f"{module}."
    qualname = test_id[len(prefix):] if test_id.startswith(prefix) else test_id
    return f"{test_file}::{qualname}"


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
    *,
    runner_script: Path | None = None,
) -> dict[str, object]:
    script = runner_script if runner_script is not None else Path(__file__).resolve().with_name("no_python_green.py")
    env = dict(os.environ)
    env["ORCH_BIN"] = str(launcher)
    env["AO_ALLOW_PYTHON"] = "0"
    env[_CALL_LOG_ENV] = str(call_log)
    env[_FALLBACK_LOG_ENV] = str(stub_log)
    env[_DEFER_LOG_ENV] = str(defer_log)
    cmd = [
        sys.executable,
        str(script),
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
