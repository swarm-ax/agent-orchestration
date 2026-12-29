#!/usr/bin/env python3
"""Validate and run the grow-only no-Python green-list ratchet."""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MANIFEST = REPO_ROOT / "tests" / "no_python_green.txt"
_TEST_PATH_RE = re.compile(r"^tests/test_[A-Za-z0-9_]+\.py$")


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


def _read_git_manifest(base_ref: str, manifest_rel: str, repo_root: Path) -> list[str] | None:
    proc = subprocess.run(
        ["git", "show", f"{base_ref}:{manifest_rel}"],
        cwd=repo_root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if proc.returncode != 0:
        return None
    return parse_manifest(proc.stdout)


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
        base_entries = _read_git_manifest(base_ref, manifest_rel, repo_root)
        if base_entries is not None:
            errors.extend(check_grow_only(base_entries, entries))
    if errors:
        for err in errors:
            print(f"error: {err}", file=sys.stderr)
        return 1
    print(f"ok: {len(entries)} verified green-list entries ({manifest_path.name})")
    return 0


def _build_engine_shim(tmpdir: Path, repo_root: Path) -> tuple[Path, Path]:
    entry = tmpdir / "entry.ts"
    bundle = tmpdir / "orch-ts.mjs"
    stub_bin = tmpdir / "stub-bin"
    stub_log = tmpdir / "python-fallback.log"
    launcher = tmpdir / "orch-bin"

    stub_bin.mkdir()
    stub_script = (
        "#!/bin/sh\n"
        f'printf \'%s %s\\n\' "$0" "$*" >> {json.dumps(str(stub_log))}\n'
        'printf \'error: unexpected python fallback in no-python green ratchet\\n\' >&2\n'
        "exit 99\n"
    )
    for name in ("python3", "python"):
        target = stub_bin / name
        target.write_text(stub_script, encoding="utf-8")
        target.chmod(0o755)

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
    launcher.write_text(
        "#!/bin/sh\n"
        f'PATH="{stub_bin}:$PATH" exec node {bundle} "$@"\n',
        encoding="utf-8",
    )
    launcher.chmod(0o755)
    return launcher, stub_log


def _run_one(launcher: Path, test_file: str, timeout: int, repo_root: Path) -> tuple[str, int, float, str]:
    module = test_file[:-3].replace("/", ".")
    env = dict(os.environ)
    env["ORCH_BIN"] = str(launcher)
    env["AO_ALLOW_PYTHON"] = "0"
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
        tail = proc.stderr.strip().splitlines()[-1] if proc.returncode and proc.stderr.strip() else ""
        return test_file, proc.returncode, elapsed, tail
    except subprocess.TimeoutExpired:
        elapsed = time.monotonic() - start
        return test_file, -1, elapsed, f"TIMEOUT after {timeout}s"


def run_suite(
    manifest_path: Path,
    *,
    jobs: int,
    timeout: int,
    base_ref: str | None = None,
    repo_root: Path = REPO_ROOT,
) -> int:
    rc = run_check(manifest_path, base_ref=base_ref, repo_root=repo_root)
    if rc != 0:
        return rc
    entries = parse_manifest(manifest_path.read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory(prefix="ao-no-python-green-") as td:
        tmpdir = Path(td)
        build_start = time.monotonic()
        launcher, stub_log = _build_engine_shim(tmpdir, repo_root)
        build_elapsed = time.monotonic() - build_start
        print(f"bundled engine wrapper in {build_elapsed:.2f}s; running {len(entries)} files with jobs={jobs}")

        suite_start = time.monotonic()
        failures: list[tuple[str, int, float, str]] = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
            for test_file, code, elapsed, tail in pool.map(
                lambda f: _run_one(launcher, f, timeout, repo_root),
                entries,
            ):
                label = "GREEN" if code == 0 else ("TIMEOUT" if code == -1 else f"RED({code})")
                print(f"  {label:10s} {elapsed:6.2f}s  {test_file}")
                if code != 0:
                    failures.append((test_file, code, elapsed, tail))
        wall = time.monotonic() - suite_start

        if stub_log.exists() and stub_log.read_text(encoding="utf-8").strip():
            print("error: Node engine attempted python fallback:", file=sys.stderr)
            print(stub_log.read_text(encoding="utf-8"), file=sys.stderr)
            return 1

    passed = len(entries) - len(failures)
    print(f"summary: {passed}/{len(entries)} green, {len(failures)} failed, wall={wall:.2f}s")
    if failures:
        for test_file, code, _, tail in failures:
            print(f"  FAIL {test_file} (rc={code}) {tail}", file=sys.stderr)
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
