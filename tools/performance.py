"""Offline CLI timings and a profiled unittest budget for repo.py perf.

Refresh test weights from the repository root with:
    python3 -I tools/performance.py --record-weights-from-ci RUN_ID
The --record-weights fallback records local CPU seconds; do not commit those as CI weights.
"""

import contextlib
from functools import partial
import io
import json
import math
import os
from pathlib import Path
import shlex
import shutil
import statistics
import subprocess
import sys
import tempfile
from time import perf_counter, process_time, sleep
import unittest
from zipfile import ZipFile

if __package__:
    from . import performance_workers, suite_weights
else:
    from importlib.util import module_from_spec, spec_from_file_location

    def _load_sibling(name):
        spec = spec_from_file_location(name, Path(__file__).with_name(f"{name}.py"))
        module = module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    performance_workers = _load_sibling("performance_workers")
    suite_weights = _load_sibling("suite_weights")

run_suite = performance_workers.run_suite

try:
    from resource import RUSAGE_CHILDREN, getrusage
except ImportError:
    getrusage = None


def suite_cpu():
    """Measure this interpreter and any reaped subprocesses where supported."""
    cpu = process_time()
    if getrusage is not None:
        children = getrusage(RUSAGE_CHILDREN)
        cpu += children.ru_utime + children.ru_stime
    return cpu


NOW = "2026-11-20T21:00:00Z"
AVAILABLE = "codex:gpt-6.2-sol,claudeAgent:claude-opus-5-5"
LARGE_LEDGER_SELECT = "select (large ledger)"
ACTIVE_LEDGER_SELECT = "select (active ledger growth)"
LEDGER_SELECT_COMMANDS = (LARGE_LEDGER_SELECT, ACTIVE_LEDGER_SELECT)
BUDGET_MS = dict.fromkeys((*LEDGER_SELECT_COMMANDS, "land-check"), 300)
LEDGER_USAGE_ROW = json.dumps({
    "event": "usage", "role": "implementer", "source": "manual", "run_key": "<run-key>",
    "observed_at": NOW, "model": "gpt-6.2-sol",
    "usage": {"input_tokens": {"value": 300}, "output_tokens": {"value": 30}},
}, separators=(",", ":")) + "\n"


def commands():
    """Offline command forms supported by the TypeScript engine."""
    clock = ["--now", NOW]
    select = ["select", "--complexity", "standard", "--risk", "low", "--available", AVAILABLE]
    return {
        "select --help": ["select", "--help"],
        "select": select,
        LARGE_LEDGER_SELECT: select,
        ACTIVE_LEDGER_SELECT: select,
        "board": ["board", "--plans-dir", "decision-plans", *clock],
        "item": ["item", "perf-plan.md", "a", "--state", "in progress", *clock],
        "report": ["report", "--ledger", "ledger.jsonl", "--event", "perf-event", "--kind", "update"],
        "land-check": ["land-check", "--ref", "fixture", "--risk", "low", "--available", AVAILABLE],
        "plan-check": ["plan-check", "plan-bounded.md"],
    }


ENGINE_ENTRY = Path("engine/src/cli.ts")
# Use the CLI entry's shared command dispatch with the Python bridge disabled. Keep this until the
# source CLI defaults to TypeScript-only, so an unported fixture fails instead of timing a fallback.
ENGINE_COMMAND = """
import { pathToFileURL } from "node:url";
const entry = pathToFileURL(process.argv[1]);
const { main } = await import(new URL("main.ts", entry));
const { runNodePorted } = await import(new URL("slice-router/wire-node.ts", entry));
process.exitCode = await main((args) =>
  runNodePorted(args, { defaultEngine: "ts", allowPython: false }));
"""
BENCH_PLAN = """# Plan

## Current state
Owner thread: t-1

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a | Write tests | pending | #1 | no |  |  |  |  |

## History
- Start
"""
DEFAULT_BASE = "origin/main"
CI_WEIGHT_REFRESH = ("after a full validate run, refresh weights with python3 -I tools/performance.py "
                     "--record-weights-from-ci <run-id of a green full validate run for this commit>")


def measure_sample(entry, inputs, name, argv, *, cache=None):
    with tempfile.TemporaryDirectory(prefix="ao-perf-") as tmp:
        work = Path(tmp) / "work"
        shutil.copytree(inputs, work)
        home = Path(tmp) / "home"
        home.mkdir()
        path = ""
        if name in {"select", "item", "land-check"}:
            path = checkout_fixture(work, home)
        if name in {"select", "land-check"}:
            (work / "quota.yaml").write_text("preferences: {}\n", encoding="utf-8")
        if name == "item":
            (work / "perf-plan.md").write_text(BENCH_PLAN, encoding="utf-8")
        if name == "land-check":
            argv = [*argv, "--base", landing_base(work, home, path)]
        return measure_cli(entry, work, home, name, argv, path=path, cache=cache)


def checkout_fixture(work, home):
    """Initialize an offline checkout and expose only Git to the timed process."""
    git = shutil.which("git")
    if not git:
        raise ValueError("checkout benchmarks require Git on PATH")
    bin_dir = home / "bin"
    bin_dir.mkdir()
    (bin_dir / "git").symlink_to(git)
    env = {"HOME": str(home), "XDG_CONFIG_HOME": str(home), "GIT_CONFIG_NOSYSTEM": "1"}
    subprocess.run([git, "init", "--quiet", "--template="], cwd=work, env=env,
                   check=True, capture_output=True, timeout=30)
    return str(bin_dir)


def landing_base(work, home, path):
    """Give land-check a canonical repository name and an offline, resolvable range."""
    git = Path(path) / "git"
    env = {"HOME": str(home), "XDG_CONFIG_HOME": str(home), "GIT_CONFIG_NOSYSTEM": "1"}
    def run(*args):
        return subprocess.run(
            [git, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", *args],
            cwd=work, env=env, check=True, capture_output=True, timeout=30, text=True,
        ).stdout.strip()

    run("commit", "--quiet", "--allow-empty", "-m", "Base")
    base = run("rev-parse", "HEAD")
    run("remote", "add", "origin", "https://example.invalid/bench/fixture.git")
    run("update-ref", "refs/remotes/origin/main", base)
    run("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    run("switch", "--quiet", "-c", "fixture")
    run("commit", "--quiet", "--allow-empty", "-m", "Change")
    (work / "AGENTS.md").write_text("## Orchestration\n- Repo-name: fixture\n- Land: squash merge\n",
                                  encoding="utf-8")
    return base


def benchmark_node_executable(root):
    pinned = root / "engine/node_modules/.bin/node"
    node = str(pinned) if pinned.is_file() else shutil.which("node")
    if node is None:
        raise ValueError("install Node.js or run scripts/worktree-setup.sh to benchmark the TypeScript CLI")
    return node


def measure_cli(entry, work, home, name, argv, *, path="", cache=None):
    assets = home / "assets.yaml" if name == "board" else work / "quota.yaml"
    env = {
        "HOME": str(home), "USERPROFILE": str(home), "XDG_CONFIG_HOME": str(home),
        "AGENT_ORCHESTRATION_ASSETS": str(assets), "LANG": "C.UTF-8", "NO_COLOR": "1", "PATH": path,
    }
    if name == "report":
        env["AO_HOST_ID"] = "abcd1234abcd1234abcd1234abcd1234"
    if path:
        env.update(GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file")
    if cache is not None:
        env["NODE_COMPILE_CACHE"] = str(cache)
    node = benchmark_node_executable(Path(__file__).resolve().parents[1])
    command = ([node, str(entry)] if name == "hook" else
               [node, "--input-type=module", "--eval", ENGINE_COMMAND, "--", str(entry)])
    started = perf_counter()
    done = subprocess.run([*command, *argv], cwd=work, env=env, input=b"{}" if name == "hook" else None,
                          capture_output=True, timeout=30)
    elapsed = (perf_counter() - started) * 1000
    expected_hold = name == "land-check" and done.returncode == 3 and b"action: hold landing;" in done.stdout
    if done.returncode and not expected_hold:
        detail = (done.stderr or done.stdout).decode(errors="replace").strip().splitlines()
        raise ValueError(f"{name} exited {done.returncode}: {(detail or ['no output'])[-1][:180]}")
    return elapsed


def _usage_fixture_rows(first, count):
    return "".join(LEDGER_USAGE_ROW.replace("<run-key>", f"{key:064x}") for key in range(first, first + count))


def write_large_ledger(root, *, archived=True):
    """Create a 200k-row ledger with 98.5% usage rows."""
    segments = (("ledger.jsonl.archive-0000000000000001", 960), ("ledger.jsonl", 40)) if archived else (("ledger.jsonl", 1000),)
    root.mkdir()
    (root / "quota.yaml").write_text("preferences: {}\n", encoding="utf-8")
    usage_index = 0
    for segment, attempts in segments:
        with (root / segment).open("w", encoding="utf-8") as stream:
            for item in range(attempts):
                stream.write(_usage_fixture_rows(usage_index, 197))
                usage_index += 197
                common = {"ref": f"item-{item}", "repo": "example", "ts": NOW}
                rework = item % 5 == 0
                provider, model, effort = (("claudeAgent", "claude-opus-5-5", "medium") if item % 5 == 1 else
                                           ("codex", "gpt-6.2-sol", "low"))
                for row in (
                    {"event": "select", "provider": provider, "model": model, "effort": effort,
                     "complexity": "standard", "risk": "low"},
                    {"event": "review-round", "run_id": f"review-{item}", "implementer": model,
                     "result": "findings" if rework else "clean"},
                    {"event": "complete", "outcome": "rework" if rework else "ok"},
                ):
                    stream.write(json.dumps({**common, **row}) + "\n")


def append_ledger_usage(root):
    with (root / "ledger.jsonl").open("a", encoding="utf-8") as stream:
        stream.write(_usage_fixture_rows(197_000, 2000))


def measure(root, runs, base=None, *, sample=measure_sample, candidate=None):
    matrix = commands()
    inputs = root / "tests/fixtures/golden/input"
    candidate = candidate or root
    trees = [base, candidate] if base is not None else [candidate]
    for tree in trees:
        if not (tree / ENGINE_ENTRY).is_file():
            raise ValueError("a compared revision has no TypeScript CLI; choose a base with engine/src/cli.ts")
    samples = {tree: {name: [] for name in matrix} for tree in trees}
    with tempfile.TemporaryDirectory(prefix="ao-perf-ledger-") as tmp:
        cache = Path(tmp) / "code-cache"
        run_sample = partial(sample, cache=cache) if sample is measure_sample else sample
        ledger_work = {}
        for name in LEDGER_SELECT_COMMANDS:
            if name in matrix:
                for index, tree in enumerate(trees):
                    work = Path(tmp) / f"{name}-{index}"
                    write_large_ledger(work, archived=name == LARGE_LEDGER_SELECT)
                    home = work / "home"
                    home.mkdir()
                    ledger_work[tree, name] = work, home, checkout_fixture(work, home)
        if LARGE_LEDGER_SELECT in matrix:
            # An archive written within the last two seconds may still be rotating.
            sleep(2.1)
        for round_index in range(runs + 1):
            order = trees if round_index % 2 == 0 else trees[::-1]
            for name, argv in matrix.items():
                for tree in order:
                    if name in LEDGER_SELECT_COMMANDS:
                        work, home, path = ledger_work[tree, name]
                        if round_index and name == ACTIVE_LEDGER_SELECT:
                            append_ledger_usage(work)
                        elapsed = measure_cli(tree / ENGINE_ENTRY, work, home, name, argv, path=path, cache=cache)
                    else:
                        elapsed = run_sample(tree / ENGINE_ENTRY, inputs, name, argv)
                    if round_index:
                        samples[tree][name].append(elapsed)
    medians = {tree: {name: round(statistics.median(values), 1) for name, values in rows.items()}
               for tree, rows in samples.items()}
    return medians[candidate], medians.get(base)


def resolve_base(root, explicit):
    ref = explicit or DEFAULT_BASE
    try:
        result = subprocess.run(["git", "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}"],
                                cwd=root, capture_output=True, text=True, timeout=30)
    except FileNotFoundError:
        if explicit is None:
            return None
        raise
    if result.returncode == 0:
        return result.stdout.strip()
    if explicit is not None:
        raise ValueError(f"cannot resolve benchmark base {ref!r}")
    return None


def export_base(root, commit, destination):
    paths = subprocess.run(["git", "ls-tree", "--name-only", commit, "--", "engine", "skills"],
                           cwd=root, check=True, capture_output=True, text=True, timeout=30).stdout.splitlines()
    if "engine" not in paths:
        raise ValueError(f"{commit} has no TypeScript CLI; choose a base with engine/src/cli.ts")
    # The engine still reads shipped catalog and skill metadata in these revisions.
    args = ["git", "archive", "--format=zip", commit, "--", "engine"]
    if "skills" in paths:
        args.extend(["skills", ":(exclude,glob)skills/**/*.py"])
    archive = subprocess.run(args,
                             cwd=root, check=True, capture_output=True, timeout=30)
    with ZipFile(io.BytesIO(archive.stdout)) as source:
        source.extractall(destination)


def measure_against(root, runs, commit, *, benchmark=measure, candidate_commit=None):
    with tempfile.TemporaryDirectory(prefix="ao-perf-base-") as tmp:
        base = Path(tmp, "base")
        export_base(root, commit, base)
        if candidate_commit:
            candidate = Path(tmp, "candidate")
            export_base(root, candidate_commit, candidate)
            return benchmark(root, runs, base, candidate=candidate)
        return benchmark(root, runs, base)


def latency_delta(value, reference):
    delta = value - reference
    return f"{delta:+.1f} ms ({100 * delta / reference:+.1f}%)" if reference else f"{delta:+.1f} ms"


def release_delta_rows(measured, baseline):
    yield "| CLI command | Previous median | Release median | Delta |"
    yield "| --- | ---: | ---: | ---: |"
    for name, value in measured.items():
        reference = baseline[name]
        yield f"| `{name}` | {reference:.1f} ms | {value:.1f} ms | {latency_delta(value, reference)} |"


def load_baseline(path):
    baseline = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(baseline, dict) or baseline.keys() != commands().keys() or any(
        type(value) not in (int, float) or not 0 < value < math.inf for value in baseline.values()
    ):
        raise ValueError("baseline needs one positive median per TypeScript command; use --base REF or --record-baseline")
    return baseline


def command_budget(name, absolute):
    return BUDGET_MS.get(name, absolute)


def compare(measured, baseline, tolerance, absolute, out, *, noise=0):
    failed = False
    for name, value in measured.items():
        reference = baseline[name]
        budget = command_budget(name, absolute)
        # A base within noise of the budget must not turn jitter into a failure; only a regression beyond noise fails.
        cap = reference + noise if budget - noise < reference <= budget + noise else budget
        limit = min(reference + max(reference * tolerance / 100, noise), cap)
        slower = value > limit
        failed |= slower
        out(f"{name}: {value:.1f} ms (baseline {reference:.1f}, delta {latency_delta(value, reference)}, limit {limit:.1f}) {'FAIL' if slower else 'ok'}")
        if not slower and value > budget:
            out(f"advisory: {name} is over its {budget:.0f} ms budget while its base ({reference:.1f} ms) is within noise of it; fix its latency separately")
    return failed


def perf_command(root, *options):
    command = ["python3", "tools/repo.py", "perf", *options]
    if Path(root).resolve() != Path(__file__).resolve().parents[1]:
        command.extend(("--root", os.fspath(root)))
    return shlex.join(command)


def benchmark_retry(args):
    options = ["--runs", str(args.runs), "--tolerance-percent", str(args.tolerance_percent),
               "--absolute-ms", str(args.absolute_ms), "--noise-ms", str(args.noise_ms)]
    for flag, value in (("--base", args.base), ("--baseline", args.baseline)):
        if value is not None:
            options.append(f"{flag}={value}")
    if args.record_baseline:
        options.append("--record-baseline")
    return perf_command(args.root, *options)


def rerun_action(out, prefix, command):
    line = f"{prefix} and rerun {command}"
    if len(line) <= 350:
        out(line)
    else:
        out(f"rerun: {command}")
        out(f"{prefix} and run the command above")


def _hook_budget(root, out):
    node = benchmark_node_executable(Path(__file__).resolve().parents[1])
    with tempfile.TemporaryDirectory(prefix="ao-perf-hook-") as tmp:
        home = Path(tmp)
        floor, hook = [], []

        def sample_floor():
            start = perf_counter()
            subprocess.run([node, "--eval", ""], cwd=home, env={}, check=True, capture_output=True, timeout=5)
            return (perf_counter() - start) * 1000

        for index in range(12):
            for kind in ("floor", "hook") if index % 2 == 0 else ("hook", "floor"):
                if kind == "floor":
                    floor.append(sample_floor())
                else:
                    hook.append(measure_cli(root / ENGINE_ENTRY, home, home, "hook", ["hook", "probe"]))
        floor_ms, hook_ms = statistics.median(floor[1:]), statistics.median(hook[1:])
    budget = 3 * floor_ms + 2
    failed = hook_ms > budget
    out(f"hook probe: {hook_ms:.1f} ms (Node startup {floor_ms:.1f} ms, limit {budget:.1f} ms) "
        f"{'FAIL' if failed else 'ok'}")
    return failed


def run(args, out, *, benchmark=measure, suite=None):
    try:
        if args.base is not None and (args.suite or args.record_baseline):
            raise ValueError("--base is only for latency comparisons")
        if args.suite:
            if not math.isfinite(args.suite_seconds) or args.suite_seconds <= 0:
                raise ValueError("--suite-seconds must be positive and finite")
            if args.missing_weight_warning < 0:
                raise ValueError("--missing-weight-warning must be nonnegative")
            index, count = shard_spec(args.shard)
            run = suite or (lambda root: run_suite(root, index, count, full=args.full))
            return report_suite(args.root, args.suite_seconds, out, run, shard=args.shard,
                                missing_weight_warning=args.missing_weight_warning)
        if args.runs < 1:
            raise ValueError("--runs must be positive")
        if not math.isfinite(args.tolerance_percent) or args.tolerance_percent < 0:
            raise ValueError("--tolerance-percent must be nonnegative and finite")
        if not math.isfinite(args.absolute_ms) or args.absolute_ms <= 0:
            raise ValueError("--absolute-ms must be positive and finite")
        if not math.isfinite(args.noise_ms) or args.noise_ms < 0:
            raise ValueError("--noise-ms must be nonnegative and finite")
        root = Path(args.root).resolve()
        path = root / (args.baseline or "tools/perf-baseline.json")
        if args.record_baseline:
            measured, _ = benchmark(root, args.runs)
            if any(value > command_budget(name, args.absolute_ms) for name, value in measured.items()):
                compare(measured, measured, 0, args.absolute_ms, out)
                out("action: reduce latency below the absolute budget before recording the baseline")
                return 1
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as output:
                tmp = Path(output.name)
                try:
                    json.dump(measured, output, indent=2)
                    output.write("\n")
                    output.close()
                    tmp.replace(path)
                finally:
                    if tmp.exists():
                        tmp.unlink()
            compare(measured, measured, 0, args.absolute_ms, out)
            out("action: review and commit the recorded baseline")
            return 0
        commit = resolve_base(root, args.base) if args.baseline is None else None
        if commit:
            measured, baseline = measure_against(root, args.runs, commit, benchmark=benchmark)
            source = f"base {commit[:12]}"
        else:
            baseline = load_baseline(path)
            measured, _ = benchmark(root, args.runs)
            source = "baseline file"
        failed = compare(measured, baseline, args.tolerance_percent, args.absolute_ms, out, noise=args.noise_ms)
        if benchmark is measure:
            failed |= _hook_budget(root, out)
            out("note: the Python/hybrid comparison has been retired; --hybrid-margin-ms is ignored")
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        out(f"error: perf: {str(exc).splitlines()[0][:250]}")
        prefix = "error: 1 problem(s); action: correct the benchmark inputs"
        command = (perf_command(args.root, "--suite", "--shard", args.shard, "--suite-seconds",
                                str(args.suite_seconds), "--missing-weight-warning", str(args.missing_weight_warning),
                                "--full") if args.suite else benchmark_retry(args))
        rerun_action(out, prefix, command)
        return 1
    if failed:
        rerun_action(out, f"action: investigate the commands over budget ({source})", benchmark_retry(args))
    else:
        out(f"action: paste this summary in the PR body ({source})")
    return int(failed)


def report_suite(root, budget, out, run, *, shard="1/1", missing_weight_warning=20):
    started = perf_counter()
    result = run(root)
    wall = perf_counter() - started
    if os.environ.get("AO_SUITE_CI_TIMINGS") == "1" and "timings" in result:
        out("suite-weights-json: " + json.dumps(result["timings"], sort_keys=True, separators=(",", ":")))
    cpu = result["cpu"]
    metric = result["metric"]
    child_cpu = metric == "suite CPU"
    budget_metric = "CPU" if child_cpu else "wall"
    failed = (cpu if child_cpu else wall) >= budget
    test_cpu = result["test_cpu"]
    outside_cpu = cpu - test_cpu
    out(f"suite: {result['count']} tests, {wall:.2f} s wall, {cpu:.2f} s {metric} "
        f"({wall - cpu:.2f} s wall minus CPU), {budget:g} s {budget_metric} budget")
    if "missing_weights" in result:
        missing = result["missing_weights"]
        out(f"weights: {missing} of {result['discovered']} discovered tests have no recorded weight")
        if missing > missing_weight_warning:
            out(f"warning: {CI_WEIGHT_REFRESH}")
    if "timings" in result:
        weights = suite_weights.partition_weights(Path(root) / suite_weights.SUITE_WEIGHTS)
        for name, cpu_time in sorted(result["timings"].items()):
            weight = weights.get(name)
            if cpu_time > (max(3 * weight, weight + 10) if weight is not None else 10):
                label = f"weight {weight:.2f} s" if weight is not None else "unweighted"
                out(f"warning: {name} used {cpu_time:.2f} s CPU ({label}); investigate the test or {CI_WEIGHT_REFRESH}")
    out(f"CPU breakdown: {test_cpu:.2f} s in tests, {outside_cpu:.2f} s outside tests")
    slowest = result["slow_cpu"] if failed and child_cpu else result["slow_wall"]
    for elapsed, measured_cpu, name in slowest:
        out(f"slow: {elapsed:.2f} s wall, {measured_cpu:.2f} s {metric} {name}")
    if failed:
        names = slowest[0][2] if slowest else "suite discovery and fixtures"
        setup = None
        if child_cpu and outside_cpu >= test_cpu:
            fixtures = result["fixtures"]
            if fixtures and fixtures[0][0] >= outside_cpu / 2:
                setup = fixtures[0][1]
                names = f"{setup} ({fixtures[0][0]:.2f} s CPU outside tests)"
            else:
                names = "suite discovery, fixtures, and runner overhead"
        detail = "" if child_cpu else " (child CPU unavailable)"
        prefix = f"action: {budget_metric} budget exceeded{detail}; investigate "
        command = perf_command(root, "--suite", "--shard", shard, "--suite-seconds", str(budget),
                               "--missing-weight-warning", str(missing_weight_warning))
        suffix = f" and rerun {command}"
        if len(prefix) + len(names) + len(suffix) > 350:
            if setup:
                out(f"setup: {setup}")
                names = "the setup above"
            else:
                names = "the slow tests above"
        rerun_action(out, f"{prefix}{names}", command)
    elif wall >= budget:
        out("action: suite within CPU budget (wall time exceeded the threshold; wait does not fail the budget)")
    else:
        detail = "" if child_cpu else " (child CPU unavailable)"
        out(f"action: suite within {budget_metric} budget{detail}")
    return int(failed)


class TimedResult(unittest.TextTestResult):
    def __init__(self, *args):
        super().__init__(*args)
        self.timings = []

    def startTest(self, test):
        super().startTest(test)
        self.started = perf_counter(), suite_cpu()

    def stopTest(self, test):
        wall, cpu = self.started
        self.timings.append((perf_counter() - wall, suite_cpu() - cpu, test.id()))
        super().stopTest(test)


def shard_spec(value):
    index, separator, count = value.partition("/")
    if separator and index.isascii() and index.isdecimal() and count.isascii() and count.isdecimal():
        first, total = int(index), int(count)
        if 1 <= first <= total:
            return first, total
    raise ValueError("--shard needs INDEX/COUNT with 1 <= INDEX <= COUNT")


def test_cases(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from test_cases(test)
        else:
            yield test


class ProfiledSuite(unittest.TestSuite):
    """Time unittest's shared fixture transitions separately from individual tests."""

    def __init__(self, tests):
        super().__init__(tests)
        self.fixtures = []

    def _handleModuleFixture(self, test, result):
        module = type(test).__module__
        previous = self._get_previous_module(result)
        if module == previous:
            return
        label = f"module setup {module}"
        if previous:
            label += f" and teardown {previous}"
        started = suite_cpu()
        super()._handleModuleFixture(test, result)
        self.fixtures.append((suite_cpu() - started, label))

    def _handleClassSetUp(self, test, result):
        cls = type(test)
        if cls == result._previousTestClass:
            return
        started = suite_cpu()
        super()._handleClassSetUp(test, result)
        self.fixtures.append((suite_cpu() - started, f"class setup {cls.__module__}.{cls.__qualname__}"))


def suite_shard(suite, index, count, *, weights=None, selectors=None):
    if count == 1:
        return ProfiledSuite(suite_weights.select_cases(test_cases(suite), selectors))
    root = Path(__file__).resolve().parents[1]
    if weights is None:
        weights = suite_weights.partition_weights(root / suite_weights.SUITE_WEIGHTS)
    try:
        settings = suite_weights.read_policy(root / "tools/versions.json")
        default = suite_weights.unweighted_default(settings)
        target = suite_weights.shard_target(settings)
    except (OSError, ValueError, RecursionError):
        default, target = None, suite_weights.DEFAULT_TARGET_SECONDS
    cases = [(test.id(), test) for test in test_cases(suite)]
    estimates = suite_weights.estimates(weights, (name for name, _ in cases), unweighted_seconds=default)
    ruff_ids = (name for name, case in cases if suite_weights.requires_ruff(case))
    assignments, _ = suite_weights.partition(estimates, count, ruff_ids=ruff_ids, target_seconds=target)
    return ProfiledSuite(test for name, test in cases if assignments[name] == index - 1)


def run_profiled_tests(suite, stream):
    result = unittest.TextTestRunner(stream=stream, resultclass=TimedResult).run(suite)
    if not result.wasSuccessful():
        print(stream.getvalue(), file=sys.stderr, end="")
        return None
    return {"count": result.testsRun, "timings": result.timings, "fixtures": suite.fixtures}


def profile_worker():
    names = json.load(sys.stdin)
    selected = set(names)
    stream = io.StringIO()
    with contextlib.redirect_stdout(stream):
        tests = unittest.defaultTestLoader.discover("tests")
        suite = ProfiledSuite(test for test in test_cases(tests) if test.id() in selected)
        if [test.id() for test in suite] != names:
            print("unit worker discovery differs from the selected tests", file=sys.stderr)
            return 1
        result = run_profiled_tests(suite, stream)
    if result is None:
        return 1
    print(json.dumps(result))
    return 0


def profile_suite(index, count, weights_path=None):
    cpu = suite_cpu()
    stream = io.StringIO()
    with contextlib.redirect_stdout(stream):
        discovered = unittest.defaultTestLoader.discover("tests")
        cases = list(test_cases(discovered))
        weights = suite_weights.partition_weights(Path(__file__).with_name("suite-weights.json"))
        suite = suite_shard(discovered, index, count, weights=weights, selectors=os.environ.pop("AO_SUITE_SELECTORS", None))
        batches = suite_weights.worker_batches(list(suite), weights) if weights_path is None and getrusage is not None else []
        if len(batches) > 1:
            result = performance_workers.run_profile_workers(batches)
        else:
            result = run_profiled_tests(suite, stream)
    if result is None:
        return 1
    # Reaping the workers accounts for their CPU and their own reaped children once.
    elapsed_cpu = suite_cpu() - cpu
    rows = result["timings"]
    timings = {name: round(cpu, 6) for _, cpu, name in rows}
    if weights_path is not None:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=weights_path.parent,
                                         delete=False) as output:
            tmp = Path(output.name)
            try:
                json.dump(timings, output, indent=2, sort_keys=True)
                output.write("\n")
                output.close()
                tmp.replace(weights_path)
            finally:
                tmp.unlink(missing_ok=True)
    print(json.dumps({
        "timings": timings,
        "cpu": elapsed_cpu,
        "metric": "suite CPU" if getrusage is not None else "parent CPU",
        "count": result["count"],
        "discovered": len(cases),
        "missing_weights": sum(case.id() not in weights for case in cases),
        "test_cpu": sum(cpu for _, cpu, _ in rows),
        "fixtures": sorted(result["fixtures"], reverse=True),
        "slow_wall": sorted(rows, reverse=True)[:5],
        "slow_cpu": sorted(rows, key=lambda timing: timing[1], reverse=True)[:5],
    }))
    return 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["--ledger-index"]:
        sys.exit("action: the legacy Python index comparison has been retired; "
                 "run node engine/tooling/projection-benchmark.ts for the TypeScript index benchmark")
    if len(sys.argv) == 3 and sys.argv[1] == "--record-weights-from-ci":
        module = _load_sibling("ci_weights")
        weights_path = Path(__file__).with_name("suite-weights.json")
        try:
            count = module.refresh(
                sys.argv[2], weights_path,
                lambda: (case.id() for case in test_cases(unittest.defaultTestLoader.discover("tests"))),
                previous=suite_weights.partition_weights(weights_path),
            )
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            sys.exit(f"error: cannot refresh weights: {exc}")
        print(f"recorded {count} CI test weights; review tools/suite-weights.json")
        sys.exit(0)
    if sys.argv[1:] == ["--suite-worker"]:
        sys.exit(profile_worker())
    if sys.argv[1:] == ["--list-test-markers"]:
        cases = test_cases(unittest.defaultTestLoader.discover("tests"))
        print(json.dumps([[case.id(), suite_weights.requires_ruff(case)] for case in cases]))
        sys.exit(0)
    if sys.argv[1:] == ["--list-tests"]:
        print(json.dumps([case.id() for case in test_cases(unittest.defaultTestLoader.discover("tests"))]))
        sys.exit(0)
    if sys.argv[1:] == ["--record-weights"]:
        sys.exit(profile_suite(1, 1, Path(__file__).with_name("suite-weights.json")))
    sys.exit(profile_suite(*map(int, sys.argv[1:])))
