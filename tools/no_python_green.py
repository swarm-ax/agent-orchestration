#!/usr/bin/env python3
"""Validate and run the grow-only no-Python green-list ratchet."""

from __future__ import annotations

import argparse
import concurrent.futures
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

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.test_scratch import test_scratch

DEFAULT_MANIFEST = REPO_ROOT / "tests" / "no_python_green.txt"
_TEST_PATH_RE = re.compile(r"^tests/test_[A-Za-z0-9_]+\.py$")
_RAN_RE = re.compile(r"^Ran (\d+) tests? in ", re.MULTILINE)
_SKIPPED_RE = re.compile(r"\bskipped=(\d+)\b")
_CALL_LOG_ENV = "AO_NO_PYTHON_CALL_LOG"
_FALLBACK_LOG_ENV = "AO_NO_PYTHON_FALLBACK_LOG"


def parse_manifest(text: str) -> list[str]:
    """Return non-empty, non-comment entries from a green-list manifest."""
    entries: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        entries.append(line)
    return entries


def validate_manifest(entries: list[str], repo_root: Path = REPO_ROOT) -> list[str]:
    """Validate that entries are non-empty, sorted, unique, and point to existing tests."""
    errors: list[str] = []
    if not entries:
        errors.append("manifest must not be empty")
        return errors

    seen: set[str] = set()
    for entry in entries:
        if entry in seen:
            errors.append(f"duplicate entry: {entry}")
        seen.add(entry)
        if not _TEST_PATH_RE.match(entry):
            errors.append(f"invalid test path (expected tests/test_*.py): {entry}")
        elif not (repo_root / entry).is_file():
            errors.append(f"missing test file: {entry}")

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


def parse_unittest_counts(stderr: str) -> tuple[int, int]:
    """Return (non_skipped_tests, skipped_tests) parsed from unittest stderr output."""
    ran_matches = _RAN_RE.findall(stderr)
    if not ran_matches:
        return 0, 0
    ran = int(ran_matches[-1])
    skipped = 0
    for line in reversed(stderr.splitlines()):
        stripped = line.strip()
        if stripped.startswith(("OK", "FAILED")):
            skip_match = _SKIPPED_RE.search(stripped)
            if skip_match:
                skipped = int(skip_match.group(1))
            break
    return max(0, ran - skipped), skipped


def _write_python_stubs(stub_bin: Path, default_fallback_log: Path) -> None:
    stub_bin.mkdir(parents=True, exist_ok=True)
    stub_script = (
        "#!/bin/sh\n"
        f'log_path="${{{_FALLBACK_LOG_ENV}:-{default_fallback_log}}}"\n'
        'printf \'%s %s\\n\' "$0" "$*" >> "$log_path" || {\n'
        '  printf \'error: failed to write python fallback log: %s\\n\' "$log_path" >&2\n'
        '  exit 99\n'
        '}\n'
        'printf \'error: unexpected python fallback in no-python green ratchet\\n\' >&2\n'
        "exit 99\n"
    )
    for name in ("python3", "python"):
        target = stub_bin / name
        target.write_text(stub_script, encoding="utf-8")
        target.chmod(0o755)


def _write_launcher_wrapper(launcher: Path, stub_bin: Path, default_call_log: Path, exec_cmd: list[str]) -> Path:
    quoted_exec = " ".join(shlex.quote(part) for part in exec_cmd)
    launcher.write_text(
        "#!/bin/sh\n"
        f'call_log="${{{_CALL_LOG_ENV}:-{default_call_log}}}"\n'
        'printf \'1\\n\' >> "$call_log" || {\n'
        '  printf \'error: failed to write ORCH_BIN call log: %s\\n\' "$call_log" >&2\n'
        '  exit 98\n'
        '}\n'
        f'PATH={shlex.quote(str(stub_bin))}:"$PATH" exec {quoted_exec} "$@"\n',
        encoding="utf-8",
    )
    launcher.chmod(0o755)
    return launcher


def _build_engine_shim(tmpdir: Path, repo_root: Path) -> tuple[Path, Path, Path]:
    if not shutil.which("bun"):
        raise RuntimeError("error: 'bun' is required to bundle the Node engine wrapper; install bun and retry")
    entry = tmpdir / "entry.ts"
    bundle = tmpdir / "orch-ts.mjs"
    stub_bin = tmpdir / "stub-bin"
    stub_log = tmpdir / "python-fallback.log"
    call_log = tmpdir / "orch-calls.log"
    launcher = tmpdir / "orch-bin"

    _write_python_stubs(stub_bin, stub_log)

    wire_node = json.dumps(str(repo_root / "engine" / "src" / "slice-router" / "wire-node.ts"))
    entry.write_text(
        f'import process from "node:process";\n'
        f'import {{ runNodePorted }} from {wire_node};\n\n'
        f"const code = await runNodePorted(process.argv.slice(2), {{\n"
        f'  defaultEngine: "ts",\n'
        f"  allowPython: false,\n"
        f'  lastPython: {{ tag: "pilot", migrationReference: "references/no-python.md" }},\n'
        f"}});\n"
        f'if (typeof code === "number") process.exit(code);\n',
        encoding="utf-8",
    )
    subprocess.run(
        ["bun", "build", str(entry), "--target=node", "--format=esm", f"--outfile={bundle}"],
        check=True,
        cwd=repo_root,
    )
    _write_launcher_wrapper(launcher, stub_bin, call_log, ["node", str(bundle)])
    return launcher, stub_log, call_log


def _count_lines(path: Path) -> int:
    if not path.is_file():
        return 0
    return sum(1 for line in path.read_text(encoding="utf-8").splitlines() if line.strip())


def _run_one(
    launcher: Path,
    call_log: Path,
    stub_log: Path,
    test_file: str,
    timeout: int,
    repo_root: Path,
) -> tuple[str, int, float, int, int, int, int, str]:
    """Run one test file and return (file, rc, elapsed, ran_ok, skipped, orch_calls, fallbacks, reason)."""
    module = test_file[:-3].replace("/", ".")
    env = dict(os.environ)
    env["ORCH_BIN"] = str(launcher)
    env["AO_ALLOW_PYTHON"] = "0"
    env[_CALL_LOG_ENV] = str(call_log)
    env[_FALLBACK_LOG_ENV] = str(stub_log)
    start = time.monotonic()
    try:
        proc = subprocess.run(
            [sys.executable, "-m", "unittest", module],
            cwd=repo_root,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
        )
        elapsed = time.monotonic() - start
        non_skipped, skipped = parse_unittest_counts(proc.stderr)
        orch_calls = _count_lines(call_log)
        fallbacks = _count_lines(stub_log)
        if proc.returncode != 0:
            tail = proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else f"rc={proc.returncode}"
            return test_file, proc.returncode, elapsed, non_skipped, skipped, orch_calls, fallbacks, tail
        if fallbacks > 0:
            return test_file, 1, elapsed, non_skipped, skipped, orch_calls, fallbacks, f"python fallback detected ({fallbacks})"
        if non_skipped == 0:
            return test_file, 1, elapsed, non_skipped, skipped, orch_calls, fallbacks, f"no non-skipped tests ran (skipped={skipped})"
        if orch_calls == 0:
            return test_file, 1, elapsed, non_skipped, skipped, orch_calls, fallbacks, "0 ORCH_BIN invocations"
        return test_file, 0, elapsed, non_skipped, skipped, orch_calls, fallbacks, ""
    except subprocess.TimeoutExpired:
        elapsed = time.monotonic() - start
        orch_calls = _count_lines(call_log)
        fallbacks = _count_lines(stub_log)
        return test_file, -1, elapsed, 0, 0, orch_calls, fallbacks, f"TIMEOUT after {timeout}s"


def run_suite(
    manifest_path: Path,
    *,
    jobs: int,
    timeout: int,
    base_ref: str | None = None,
    repo_root: Path = REPO_ROOT,
    engine_exec: list[str] | None = None,
) -> int:
    rc = run_check(manifest_path, base_ref=base_ref, repo_root=repo_root)
    if rc != 0:
        return rc
    entries = parse_manifest(manifest_path.read_text(encoding="utf-8"))
    with test_scratch(), tempfile.TemporaryDirectory(prefix="ao-no-python-green-") as td:
        tmpdir = Path(td)
        if engine_exec is not None:
            stub_bin = tmpdir / "stub-bin"
            stub_log = tmpdir / "python-fallback.log"
            call_log = tmpdir / "orch-calls.log"
            launcher = tmpdir / "orch-bin"
            _write_python_stubs(stub_bin, stub_log)
            _write_launcher_wrapper(launcher, stub_bin, call_log, engine_exec)
            print(f"using custom engine wrapper; running {len(entries)} files with jobs={jobs}")
        else:
            build_start = time.monotonic()
            try:
                launcher, stub_log, _ = _build_engine_shim(tmpdir, repo_root)
            except RuntimeError as exc:
                print(str(exc), file=sys.stderr)
                return 1
            build_elapsed = time.monotonic() - build_start
            print(f"bundled engine wrapper in {build_elapsed:.2f}s; running {len(entries)} files with jobs={jobs}")

        suite_start = time.monotonic()
        failures: list[tuple[str, int, float, int, int, int, int, str]] = []
        fallback_lines: list[str] = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
            tasks = [
                (
                    test_file,
                    tmpdir / f"calls-{idx}.log",
                    tmpdir / f"fallback-{idx}.log",
                )
                for idx, test_file in enumerate(entries)
            ]
            for result in pool.map(
                lambda item: _run_one(launcher, item[1], item[2], item[0], timeout, repo_root),
                tasks,
            ):
                test_file, code, elapsed, non_skipped, skipped, orch_calls, fallbacks, reason = result
                label = "GREEN" if code == 0 else ("TIMEOUT" if code == -1 else f"RED({code})")
                print(
                    f"  {label:10s} {elapsed:6.2f}s  tests={non_skipped}(skip={skipped})  "
                    f"orch_calls={orch_calls}  fallbacks={fallbacks}  {test_file}"
                )
                if code != 0:
                    failures.append(result)
                if fallbacks > 0:
                    idx = entries.index(test_file)
                    flog = tmpdir / f"fallback-{idx}.log"
                    if flog.is_file():
                        fallback_lines.extend(f"{test_file}: {line}" for line in flog.read_text(encoding="utf-8").splitlines() if line.strip())
        wall = time.monotonic() - suite_start

        if stub_log.exists() and stub_log.read_text(encoding="utf-8").strip():
            fallback_lines.extend(line for line in stub_log.read_text(encoding="utf-8").splitlines() if line.strip())

        if fallback_lines:
            print("error: Node engine attempted python fallback:", file=sys.stderr)
            for line in fallback_lines:
                print(f"  {line}", file=sys.stderr)
            return 1

    passed = len(entries) - len(failures)
    print(f"summary: {passed}/{len(entries)} green, {len(failures)} failed, wall={wall:.2f}s")
    if failures:
        for test_file, code, _, non_skipped, skipped, orch_calls, fallbacks, reason in failures:
            print(f"  FAIL {test_file} (rc={code}, tests={non_skipped}, skip={skipped}, orch_calls={orch_calls}) {reason}", file=sys.stderr)
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--check", action="store_true", help="validate manifest (and grow-only vs --base) without running tests")
    parser.add_argument("--base", default=None, help="git ref to enforce grow-only ratchet against")
    parser.add_argument("--jobs", type=int, default=min(4, os.cpu_count() or 1))
    parser.add_argument("--timeout", type=int, default=90, help="per-file timeout in seconds")
    args = parser.parse_args(argv)
    if args.check:
        return run_check(args.manifest, base_ref=args.base)
    return run_suite(args.manifest, jobs=max(1, args.jobs), timeout=max(1, args.timeout), base_ref=args.base)


if __name__ == "__main__":
    raise SystemExit(main())
