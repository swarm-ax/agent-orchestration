#!/usr/bin/env python3
"""Maintainer tooling for this repository (not shipped with the skill).

Stdlib only, Python 3.9+; run it as `python3 -I tools/repo.py <command>`.

Commands:
  check [--base REF] [--root DIR]   repo-wide rules; exit 0 ok, 1 on any `error:` line
  check --self-test                 build broken fixture trees and assert every rule fires
  check-pr --body-file FILE         report workflow deltas and validate skill PR bodies
  load                             estimate Markdown loaded by common workflows
  unit-shards (--all | --base REF)   print the full or PR unit matrix as JSON, optionally run it
  behaviour [--live ...]           replay action traces or opt into paired live evaluation
  conformance [--harness ID ...]   replay versioned harness evidence offline
  gate-diff --base REF             compare review decisions against the working tree
  gate-fuzz --base REF             generate and shrink variations for changed gate rules
  golden-diff [--base REF]          per-group count and decision changes of tests/fixtures/golden vs REF
  release [--publish] [--perf-runs N]  verify release preconditions; dry run unless --publish

Output contract (see tests/test_repo_output_contract.py): compact by
default, every list capped at 10 per rule followed by `… N more (rerun with --full)`,
no color, no prompts, and the last line is the decision: `ok: …` or
`error: N problem(s); action: <fix or rerun hint>`. `--full` prints every line.
Machine-readable commands such as unit-shards have their own output contracts.

Data files (all under tools/): versions.json (version locators), harnesses.json
(single source for harness lists), pinned-rules.json (rules that must stay in
the docs), model-id-allowlist.json (intentional unknown model-id tokens).

Model-id allowlist: entries are exact, case-insensitive tokens; there is no
globbing. A family prefix written in docs as `claude-opus-*` is read as the
token `claude-opus` (trailing `-` and `.` are stripped), so allow `claude-opus`;
an effort suffix (`-high`, ...) on a catalog id needs no entry.

Output: one line per problem, `error: <rule>: <message>` (fails the run);
`note:` lines appear with --full, except when a check needs to report that it skipped optional input.
Rules: read, version, version-git (git could not answer for --base), fragment, harness, links, pointers, budget,
leak, private-terms, model, pinned, knobs, skills, cli, done-when.

Rule `pointers`: in skills/**/*.md, README.md and AGENTS.md, a section pointer ``(`references/x.md`, **Heading**``
(any `, step N` tail is ignored) must name a heading of that file, ignoring case, backticks, emphasis and a trailing
` (…)` or `: …` qualifier on the heading; `references/x.md#anchor` outside a markdown link must name a GitHub slug in
it. `references/` resolves in the citing skill, or in any skills/*/ for README.md and AGENTS.md. Same-file pointers
(`**Heading**, above`) are not checked.

Rule `cli` (docs <-> CLI): imports `build_parser()` from skills/agent-orchestration/scripts/orch.py and
tools/repo.py under the checked root, then reads every checked markdown file (the `links` set, README.md and
AGENTS.md included). Only code is scanned: inline code spans and fenced lines (a trailing `\\` joins the next
line; ` # comment` tails are dropped). Each `scripts/orch <sub>`, `orch.py <sub>` or `repo.py <sub>` mention must name a real subcommand,
and the `--flags` after it, up to the next mention in the same span, must belong to that subcommand (or be --help).
Every subcommand of either script must also be mentioned in README.md.

Rule `done-when`: every `## N.` step of skills/*/SKILL.md, and every `##` section of skills/*/references/*.md that
holds an ordered list (two or more items starting at column 0), needs a line starting `*Done when*` before the next
`##` heading. Lookup lists (rankings, fallback orders) are exempt through tools/done-when-exempt.json, which maps a
file to its exempt section titles; an entry naming a missing section is an error.
"""
import argparse
from contextlib import nullcontext
import hashlib
from importlib.util import spec_from_file_location
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
from types import ModuleType

# Anchor relative imports to this checkout in isolated mode and when loaded by path.
# Maintainer tests can load repo.py from two checkouts in the same interpreter.
if __spec__ is None or not __spec__.parent:
    _repo_dir = os.path.dirname(os.path.abspath(__file__))
    __package__ = "_ao_repo_" + hashlib.sha256(os.fsencode(_repo_dir)).hexdigest()
    __spec__ = spec_from_file_location(f"{__package__}.repo", __file__)
    if __package__ not in sys.modules:
        _package = ModuleType(__package__)
        _package.__path__ = [_repo_dir]
        sys.modules[__package__] = _package

from . import repo_pr as repo_pr, repo_release as repo_release
from .batch_merges import engine_input
from .repo_checks import cmd_check, run_checks as run_checks
from .repo_common import (
    CAP,
    CHANGELOG_PATH as CHANGELOG_PATH,
    ORCH_CORE as ORCH_CORE,
    ORCH_ENTRY as ORCH_ENTRY,
    ORCH_SCRIPTS as ORCH_SCRIPTS,
    REPO_ROOT,
    Report as Report,
    SKILL_PATH as SKILL_PATH,
    VERSIONS_PATH as VERSIONS_PATH,
    capped,
    list_md as list_md,
    load_behaviour,
    load_repo_tool,
    sh as sh,
)
from .repo_golden import (
    GOLDEN_DIR as GOLDEN_DIR,
    cmd_golden_diff,
    decision_change as decision_change,
    golden_diff_lines as golden_diff_lines,
)
from .repo_markdown import (
    SKILL_WORD_BUDGET as SKILL_WORD_BUDGET,
    cli_mentions as cli_mentions,
    heading_slugs as heading_slugs,
    load_cli_parsers as load_cli_parsers,
)
from .repo_pr import (
    LOAD_ROUTES as LOAD_ROUTES,
    ORCH_LINE_WARNING,
    added_production_lines as added_production_lines,
    cmd_check_pr,
    cmd_load,
    pr_body_errors as pr_body_errors,
)
from .repo_release import cmd_release, release_tag_steps as release_tag_steps
from .repo_self_test import (
    FIX_FILES as FIX_FILES,
    FIX_FRAGMENT as FIX_FRAGMENT,
    FIX_FRAGMENT_PATH as FIX_FRAGMENT_PATH,
    FIX_SKILL as FIX_SKILL,
    GIT_FIXTURE_CFG as GIT_FIXTURE_CFG,
    _append as _append,
    _edit as _edit,
    _git_repo as _git_repo,
    _write as _write,
    cmd_self_test,
    pr_recovery_scenario,
    suite_cpu_warning_scenario,
    release_queue_scenario,
    write_fixture as write_fixture,
)
from .repo_versions import (
    NO_ORCHESTRATOR_CHANGES as NO_ORCHESTRATOR_CHANGES,
    changed_paths,
    git_output,
    is_changelog_backfill as is_changelog_backfill,
    release_plan as release_plan,
)


def cmd_behaviour(args, out=print, *, cli=None):
    if os.environ.get("GITHUB_JOB") == "behaviour":
        out("error: deliberate failure to prove the behaviour job blocks the land queue")
        return 1
    root = Path(args.root).resolve()
    behaviour = load_behaviour()

    live_args = (args.adapter, args.baseline_skill, args.harness, args.harness_version,
                 args.model, args.budget_microusd, args.per_run_microusd, args.timeout_seconds)
    if args.live:
        if (None in live_args or args.budget_microusd < 0
                or args.per_run_microusd <= 0 or args.timeout_seconds <= 0):
            out("error: 1 problem(s); action: supply all live pins and limits (see behaviour --help)")
            return 1
        if os.name != "posix":
            out("error: 1 problem(s); action: use a POSIX host for live adapter process isolation")
            return 1
        adapter, baseline = (Path(value).resolve() for value in live_args[:2])
        if not (adapter.is_file() and os.access(adapter, os.X_OK) and (baseline / "SKILL.md").is_file()):
            out("error: 1 problem(s); action: supply an executable adapter and a baseline skill directory")
            return 1
    elif args.seed is not None or any(value is not None for value in live_args):
        out("error: 1 problem(s); action: use --live with live options, or rerun behaviour without them")
        return 1

    try:
        if not args.live:
            from .gate_diff import behaviour_scenarios

            results = behaviour.replay(root, cli, gate_replay=behaviour_scenarios)
            results.append(("queue-safe-release", release_queue_scenario()))
            results.append(("suite-cpu-warning", suite_cpu_warning_scenario()))
            from .npm_bootstrap import DEFAULT_MANIFEST, load_npm_manifest
            tag = load_npm_manifest(DEFAULT_MANIFEST)[1]["tag_pattern"][:-1] + "1.2.3"
            for switch, code, message in (("", 0, "npm: disabled"), ("1", 1, "unexpected release context")):
                result = subprocess.run([sys.executable, "-m", "tools.npm_publish", "release",
                                         "--enable-switch", "TEST_NPM_ENABLED"],
                                        cwd=root, capture_output=True, text=True,
                                        env={**os.environ, "TEST_NPM_ENABLED": switch, "GITHUB_REPOSITORY": "",
                                             "GITHUB_REF": "refs/tags/" + tag})
                passed = result.returncode == code and result.stdout.strip().endswith(message)
                results.append(("npm-" + ("wrong-repository" if switch else "disabled"),
                                "pass" if passed else "unexpected release decision"))
            recovery = pr_recovery_scenario()
            if recovery == "skip":
                out("warning: CI recovery contract skipped; action: install Node.js 22.17+ and rerun python3 tools/repo.py behaviour")
            else:
                results.append(("pr-recovery-once", recovery))
            failures = [f"{case}: {status}" for case, status in results if status != "pass"]
            happy_paths = []
            outcomes = behaviour.replay_happy_paths(root, cli, skipped=out)
            for name, count, budget, failure, _ in outcomes:
                if failure:
                    failures.append(f"{name}: {failure}")
                elif args.full:
                    happy_paths.append(f"happy path: {name}: {count}/{budget} orch.py invocations")
            for line in happy_paths:
                out(line)
            for line in capped(failures, args.full):
                out(line)
            if failures:
                actions = []
                if any(count > budget for _, count, budget, _, _ in outcomes):
                    actions.append("shorten the path, or raise tools/happy-path-budgets.json and justify it under ## Friction")
                if any(count < budget for _, count, budget, _, _ in outcomes):
                    actions.append("lower each unused budget to its observed count in tools/happy-path-budgets.json")
                if any(status != "pass" for _, status in results) or any(
                    mismatch for _, _, _, _, mismatch in outcomes
                ):
                    actions.append("restore the replay contract or update the fixtures")
                out(f"error: {len(failures)} problem(s); action: {'; and '.join(actions)}")
                return 1
            out(f"ok: {len(results)} behaviour case(s) replayed without model calls; {len(outcomes)} happy-path budgets matched")
            return 0

        pin = {"harness": args.harness, "harness_version": args.harness_version, "model": args.model}
        seed = args.seed if args.seed is not None else 0
        results, spend = behaviour.compare(
            behaviour.load_cases(root), baseline, root / behaviour.SKILL_PATH, adapter, pin,
            budget=args.budget_microusd, per_run=args.per_run_microusd, timeout=args.timeout_seconds, seed=seed,
        )
    except ValueError as exc:
        out(f"error: 1 problem(s); action: {exc}")
        return 1
    except (OSError, KeyError, TypeError, subprocess.SubprocessError):
        out("error: 1 problem(s); action: check fixture JSON and skill directory inputs")
        return 1
    for line in capped((f"{case}: baseline {old}; candidate {new}" for case, old, new in results), args.full):
        out(line)
    verdict = behaviour.live_verdict(results)
    incomplete, failed, improved = (verdict[k] for k in ("incomplete", "failed", "improved"))
    out(f"live: {spend['reported']}/{args.budget_microusd} microUSD reported; "
        f"{spend['unreported']} unverified allowance; seed {seed}; "
        f"{incomplete} incomplete; {failed} candidate failure(s); {improved} improvement(s)")
    if incomplete or failed:
        if spend["overrun"]:
            action = "fix the adapter spend ceiling before retrying"
        elif incomplete:
            action = "inspect results and complete the missing pairs"
        else:
            action = "inspect candidate failures"
        out(f"error: {incomplete + failed} problem(s); action: {action}")
        return 1
    out(f"ok: {len(results)} live behaviour pair(s) passed")
    return 0


def cmd_conformance(args, out=print):
    root = Path(args.root).resolve()
    directory = root / "tests/fixtures/conformance"
    if not args.harness and args.harness_version:
        out("error: 1 problem(s); action: pair --harness-version with --harness")
        return 1
    version_pattern = r"[0-9][a-zA-Z0-9.+-]*"
    if args.harness_version is not None and not re.fullmatch(version_pattern, args.harness_version):
        out("error: 1 problem(s); action: pass the exact harness version without a product prefix")
        return 1
    fixtures = [directory / f"{args.harness}.json"] if args.harness else sorted(directory.glob("*.json"))
    if not fixtures or any(not path.is_file() for path in fixtures):
        out("error: 1 problem(s); action: restore the harness conformance fixtures")
        return 1
    tests, versions = [], []
    for path in fixtures:
        try:
            fixture = json.loads(path.read_text(encoding="utf-8"))
            harness, version = fixture["harness"], fixture["version"]
            if (fixture.get("schema") != 1 or harness != path.stem
                    or not re.fullmatch(r"[a-z][a-z0-9_]*", harness)
                    or not re.fullmatch(version_pattern, version)):
                raise ValueError
        except (KeyError, TypeError, ValueError, OSError):
            out(f"error: invalid conformance manifest for {path.stem}")
            out("error: 1 problem(s); action: repair the fixture schema, harness or version")
            return 1
        if args.harness_version is not None and args.harness_version != version:
            out(f"unverified: {harness} {args.harness_version} (fixture: {version})")
            out("action: capture sanitized evidence for the requested harness version")
            return 0
        tests.append(f"tests.test_harness_conformance.HarnessConformance.test_{harness}")
        versions.append(f"{harness} {version}")
    result = subprocess.run([sys.executable, "-m", "unittest", *tests], cwd=root, capture_output=True, text=True)
    if result.returncode:
        lines = [line for line in result.stderr.splitlines() if line.startswith(("FAIL:", "ERROR:", "AssertionError:"))]
        for line in capped(lines, args.full):
            out(line[:160] if not args.full else line)
        out("error: 1 problem(s); action: rerun python3 -m unittest tests.test_harness_conformance for details")
        return 1
    for line in capped((f"fixture: {version}" for version in versions), args.full):
        out(line)
    out(f"ok: replayed {len(tests)} harness fixture(s) offline")
    return 0


def build_parser():
    exits = "exit codes: 0 ok; 1 any `error:` line (the last line says what to do)"
    ap = argparse.ArgumentParser(
        prog="repo.py",
        description="Maintainer tooling for this repository.",
        epilog=exits,
        formatter_class=lambda prog: argparse.RawDescriptionHelpFormatter(prog, width=154),
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add(name, help_text, example, *, full=True):
        p = sub.add_parser(
            name, help=help_text, description=help_text, epilog="example: python3 tools/repo.py " + example,
            formatter_class=lambda prog: argparse.RawDescriptionHelpFormatter(prog, width=154),
        )
        p.add_argument("--root", default=REPO_ROOT, help="repository root (default: this repository)")
        if full:
            p.add_argument("--full", action="store_true", help="print every line and remove the list caps")
        return p

    c = add("check", "run repo-wide rules", "check --base origin/main")
    c.add_argument("--base", help="git ref (e.g. origin/main): guarded changes since the merge-base need a fragment")
    c.add_argument("--merge-group", action="store_true", help="validate a CI merge-group candidate against --base, each merged PR of a batch on its own")
    gate_replay = c.add_mutually_exclusive_group()
    gate_replay.add_argument("--skip-gate-diff", action="store_true", help="omit the advisory gate replay")
    gate_replay.add_argument("--gate-diff-success-file", type=Path, help="record a successful advisory gate replay")
    c.add_argument("--self-test", action="store_true", help="assert every rule fires on a broken fixture tree")
    lint = add("lint", "run Ruff and repository conflict guards", "lint --base origin/main")
    lint.add_argument("--base", help="PR base ref for aggregate and baseline checks")
    lint.add_argument("--json", action="store_true", help="print one JSON document with findings and decision")
    lint.add_argument("--update-baseline", action="store_true", help="lower size allowances after a clean lint")
    p = add("check-pr", "report workflow deltas and validate required skill PR body sections", "check-pr --body-file pr.md")
    p.add_argument("--base", default="origin/main", help="PR base ref (default: origin/main)")
    p.add_argument("--body-file", required=True, help="file containing the PR body in Markdown")
    p.add_argument("--orch-line-warning", type=int, default=ORCH_LINE_WARNING,
                   help=f"warn above this net increase in lines (default: {ORCH_LINE_WARNING})")
    add("load", "estimate Markdown loaded by common workflows", "load --full")
    shards = add("unit-shards", "print unit shards as JSON", "unit-shards --base origin/main", full=False)
    shard_mode = shards.add_mutually_exclusive_group(required=True)
    shard_mode.add_argument("--base", help="Git ref for the candidate's change range")
    shard_mode.add_argument("--all", action="store_true", help="print the full matrix")
    shards.add_argument("--with-count", action="store_true", help="print an object with the computed count and shard list")
    shards.add_argument("--with-ruff", action="store_true", help="include shards that can run without Ruff in the plan")
    shards.add_argument("--with-selectors", action="store_true", help="include exact test selectors in the plan")
    shards.add_argument("--run", action="store_true", help="also run each selected shard with the CI CPU budget")
    perf = add("perf", "guard offline CLI latency or unit suite wall time", "perf --runs 7")
    perf.usage = "%(prog)s [options]"
    perf.formatter_class = lambda prog: argparse.RawDescriptionHelpFormatter(prog, width=154, max_help_position=32)
    perf.add_argument("--runs", type=int, default=7, help="samples per command after one warmup (default: 7)")
    perf.add_argument("--tolerance-percent", type=float, default=20, metavar="N", help="baseline tolerance percent (default: 20)")
    perf.add_argument("--absolute-ms", type=float, metavar="N", default=150, help="per-command median budget in ms (default: 150)")
    perf.add_argument("--noise-ms", type=float, metavar="N", default=10, help="minimum latency margin in ms (default: 10)")
    perf.add_argument("--hybrid-margin-ms", type=float, metavar="N", default=2, help="paired hybrid median margin in ms (default: 2)")
    comparison = perf.add_mutually_exclusive_group()
    comparison.add_argument("--base", metavar="REF", help="interleave with this ref (default: origin/main when available)")
    comparison.add_argument("--baseline", metavar="FILE", help="use this file instead of a Git ref (fallback: tools/perf-baseline.json)")
    mode = perf.add_mutually_exclusive_group()
    mode.add_argument("--record-baseline", action="store_true", help="write measured medians to the baseline file")
    mode.add_argument("--launcher", action="store_true", help="compare pinned launcher with direct execution")
    perf.add_argument("--launcher-ms", type=float, default=5, help="launcher median overhead budget (default: 5 ms)")
    mode.add_argument("--suite", action="store_true", help="profile the full unittest suite instead of CLI calls")
    perf.add_argument("--shard", default="1/1", metavar="INDEX/COUNT",
                      help="one-based test partition with --suite (default: 1/1)")
    perf.add_argument("--suite-seconds", type=float, default=60, metavar="N", help="suite CPU budget in seconds (wall fallback, default: 60)")
    perf.add_argument("--missing-weight-warning", type=int, default=20, metavar="N",
                      help="warn above this number of unweighted discovered tests (default: 20)")
    g = add("golden-diff", "summarise golden snapshot changes against a git ref", "golden-diff --base v0.20.0")
    g.add_argument("--base", default="origin/main", help="git ref to compare tests/fixtures/golden against (default: origin/main)")
    gates = add("gate-diff", "compare gate stories against the working tree", "gate-diff --base origin/main")
    gates.add_argument("--base", required=True, help="base Git ref")
    gates.add_argument("--combine", action="store_true", help="advise on provisional combinations of committed refs")
    gates.add_argument("--with", dest="related", action="append", default=[], metavar="REF",
                       help="use a trusted local candidate ref (repeatable, skips forge discovery)")
    gates.add_argument("--queue-ref", metavar="REF", help="use a trusted local accumulated queue ref")
    gates.add_argument("--story", metavar="FILE", help="focus combination replay on one story")
    gates.add_argument("--head", metavar="REF", help="use a trusted local primary ref and skip forge discovery")
    gates.add_argument("--pr", action="append", type=int, default=[], metavar="NUMBER",
                       help="focus sandboxed discovery on an open PR (repeatable)")
    fuzz = add("gate-fuzz", "find a counterexample for changed gate rules", "gate-fuzz --base origin/main", full=False)
    fuzz.add_argument("--base", required=True, help="base Git ref")
    fuzz.add_argument("--output", metavar="FILE", type=Path, help="write the counterexample to a new file (default: stdout)")
    e = add("behaviour", "check the skill's observable actions", "behaviour")
    mode = e.add_mutually_exclusive_group()
    mode.add_argument("--select-base", metavar="REF", help="print run or skip for the CI replay diff (empty ref runs all)")
    mode.add_argument("--live", action="store_true", help="opt into paired model runs (default: offline replay)")
    e.add_argument("--adapter", metavar="FILE", help="executable harness adapter")
    e.add_argument("--baseline-skill", metavar="DIR", help="path to baseline agent-orchestration skill directory")
    e.add_argument("--harness", help="pinned harness name")
    e.add_argument("--harness-version", metavar="VERSION", help="exact harness version")
    e.add_argument("--model", help="exact model ID")
    e.add_argument("--budget-microusd", metavar="N", type=int, help="total live budget in millionths of USD")
    e.add_argument("--per-run-microusd", metavar="N", type=int, help="enforced maximum cost per live run in millionths of USD")
    e.add_argument("--timeout-seconds", metavar="N", type=int, help="adapter timeout per live run")
    e.add_argument("--seed", type=int, help="shuffle seed (default: 0)")
    f = add("conformance", "replay versioned harness fixtures offline", "conformance --harness t3 --harness-version 0.1.13")
    f.add_argument("--harness", choices=("claude", "codex", "t3"), help="replay one harness (default: all fixtures)")
    f.add_argument("--harness-version", metavar="VERSION", help="report unverified when the fixture version differs")
    r = add("release", "plan or publish a release from pending fragments", "release  # dry run before authorized --publish")
    r.add_argument("--replay-summary", metavar="PATH", help="append a replay parity report to release notes")
    r.add_argument("--cut", metavar="SHA", help="pin a PR release to a commit on the remote default branch")
    r.add_argument("--publish", action="store_true",
                   help="publish the release; on GitHub merge-queue branches also enqueue, wait and tag (default: dry run)")
    r.add_argument("--wait-seconds", type=int, default=repo_release.DEFAULT_RELEASE_WAIT, metavar="N",
                   help=f"queue wait budget (default: {repo_release.DEFAULT_RELEASE_WAIT}; 0 skips waiting); rerun to resume")
    r.add_argument("--perf-runs", metavar="N", type=int, default=repo_release.DEFAULT_RELEASE_PERF_RUNS,
                   help=f"dry-run timing samples per command per revision (default: {repo_release.DEFAULT_RELEASE_PERF_RUNS}; 0 skips)")
    return ap


def perf_launcher(args, out):
    import hashlib
    import platform
    import shutil
    import statistics
    import tempfile
    import time

    arch = {"x86_64": "x64", "aarch64": "arm64"}.get(platform.machine(), platform.machine())
    target = f"linux-{arch}-musl" if sys.platform == "linux" else f"darwin-{arch}"
    if args.runs < 1 or args.launcher_ms < 0:
        out("error: use --runs 1 or more and a non-negative --launcher-ms")
        return 1
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve() / "scripts"
        root.mkdir(mode=0o700)
        for name in ("orch", "orch-launcher.sh"):
            shutil.copy(Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts" / name, root)
        payload = b"#!/bin/sh\necho engine\n"
        digest = hashlib.sha256(payload).hexdigest()
        (root / "engine.txt").write_text(f"1 {target} {digest}\n")
        (root / "payload").write_bytes(payload)
        (root / "curl").write_text('#!/bin/sh\ncat "$HOME/payload"\n')
        (root / "curl").chmod(0o700)
        env = dict(PATH=f"{root}:/usr/bin:/bin", HOME=str(root), AO_BIN_CACHE_DIR=str(root / "cache"), AO_ENGINE="ts")
        launcher = root / "orch"
        binary = root / f"cache/1/{target}-{digest[:12]}/orch"
        subprocess.run([launcher, "install"], env=env | {"AO_ENGINE_FINGERPRINT": "0"}, check=True,
                       stdout=subprocess.DEVNULL)
        (root / "engine.txt").unlink()
        (root.parent / "SKILL.md").write_text('---\n  version: "1"\n---\n')
        identity = hashlib.sha256(b"1\n").hexdigest()
        (root / f"cache/identity-{identity}").write_text(f"1 {target} {digest} {'0' * 64}\n")
        samples = []
        for index in range(args.runs + 1):
            pair = {}
            for path in ((binary, launcher) if index % 2 else (launcher, binary)):
                start = time.perf_counter_ns()
                result = subprocess.run([path], env=env, capture_output=True)
                pair[path] = time.perf_counter_ns() - start
                if result.returncode or result.stdout != b"engine\n":
                    out("error: launcher failed to run fixture; action: check the host target and cache permissions")
                    return 1
            if index:
                samples.append((pair[launcher] - pair[binary]) / 1e6)
    delta = statistics.median(samples)
    out(f"launcher: paired median overhead {delta:.2f} ms, budget {args.launcher_ms:g} ms")
    if delta > args.launcher_ms:
        out("error: reduce launcher overhead and rerun python3 tools/repo.py perf --launcher")
        return 1
    out("ok: launcher within budget")
    return 0


def cmd_perf(args, out=print):
    if getattr(args, "launcher", False):
        return perf_launcher(args, out)
    return load_repo_tool("performance").run(args, out)


def cmd_lint(root, base=None, *, update=False, json_output=False, full=False, out=print, quiet=False):
    return load_repo_tool("repo_lint").command(Path(root).resolve(), base, update, json_output, None if full else CAP, out, quiet)


BEHAVIOUR_INPUT_PREFIXES = ("tools/", "skills/", "tests/fixtures/", ".github/swarmready/ci-recovery/")


def local_check_plan(root, base, *, ci=False):
    try:
        start = git_output(root, sh, "merge-base", "--", base, "HEAD").strip()
        committed = changed_paths(root, start, "HEAD", sh)
        paths = committed | changed_paths(root, start, None, sh)
        paths.update(git_output(root, sh, "diff", "--cached", "--name-only", "--no-renames", "-z", start).split("\0"))
        paths.update(git_output(root, sh, "ls-files", "--others", "--exclude-standard", "-z").split("\0"))
    except ValueError:
        return True, True, False
    behaviour = any(path.startswith(BEHAVIOUR_INPUT_PREFIXES) or path == "engine/npm/packages.json" for path in paths)
    if ci:
        # CI prepares the source engine for the pinned-engine scenarios.
        behaviour |= any(map(engine_input, paths)) or bool(paths & {".github/workflows/validate.yml", "scripts/worktree-setup.sh"})
    return any(path.startswith("tools/") for path in paths), behaviour, any(map(engine_input, committed))


def run_local_checks(args, root, parser):
    self_test, behaviour, marker = local_check_plan(root, args.base)
    if marker and Path(root, "engine/node_modules/knip/package.json").is_file():
        node = Path(root, "engine/node_modules/.bin/node")
        head_rc, head = sh(["git", "rev-parse", "--verify", "HEAD"], root)
        if head_rc == 0:
            code, output = sh([str(node) if node.is_file() else "node", "engine/tooling/engine-marker.ts",
                               "--check", "--base", args.base, "--head", head.strip()], root, timeout=10)
            missing = re.fullmatch(r"add (skills/agent-orchestration/engine-changes/[0-9a-f]{12,64}): "
                                   r"run pnpm -C engine engine:marker\n?", output)
            if code == 1 and missing:
                command = f"pnpm -C engine engine:marker --base={shlex.quote(args.base)}"
                print(f"warning: an engine build input changed and a marker is missing — "
                      f"run {command} and commit {missing[1]}")
    failed = 0
    if self_test:
        failed |= cmd_self_test(out=lambda line: print(f"self-test: {line}"), full=args.full)
    else:
        print("note: self-test skipped (no tools/ changes); run all cases with python3 tools/repo.py check --self-test")
    if behaviour:
        options = ["behaviour", "--root", root, *(["--full"] if args.full else [])]
        failed |= cmd_behaviour(parser.parse_args(options), out=lambda line: print(f"behaviour: {line}"))
    else:
        print("note: behaviour skipped (no replay input changes); "
              "run all cases with python3 tools/repo.py behaviour")
    return failed


def needs_scratch(a):
    """Tell whether the command writes temporary files. A full disk must not stop one that only reads."""
    if a.cmd in {"check", "lint"}:
        return bool(a.base or getattr(a, "self_test", False))
    if a.cmd == "perf":
        return not getattr(a, "launcher", False)
    return a.run if a.cmd == "unit-shards" else a.cmd not in {"load", "golden-diff", "check-pr"}


def needs_slot(a):
    """Tell whether the command is heavy enough to lower priority and take a verify slot."""
    if a.cmd == "check":
        return bool(a.base or a.self_test)
    if a.cmd == "unit-shards":
        return bool(a.run)
    if a.cmd == "perf":
        return bool(a.suite)
    return a.cmd in {"behaviour", "gate-diff", "gate-fuzz", "conformance"}


def main(argv=None):
    from .local_slot import lower_priority_locally, verify_slot
    from .test_scratch import test_scratch

    parser = build_parser()
    a = parser.parse_args(argv)
    if a.cmd == "behaviour" and a.select_base is not None:
        replay = not a.select_base or local_check_plan(os.path.abspath(a.root), a.select_base, ci=True)[1]
        print("run" if replay else "skip")
        return 0
    heavy = needs_slot(a)
    if heavy:
        lower_priority_locally()
    with (verify_slot() if heavy else nullcontext()), (test_scratch() if needs_scratch(a) else nullcontext()):
        return _main(a, parser)


def _main(a, parser):
    if a.cmd == "lint":
        return cmd_lint(a.root, a.base, update=a.update_baseline, json_output=a.json, full=a.full)
    if a.cmd in {"check", "check-pr"}:
        if a.cmd == "check" and a.self_test:
            return cmd_self_test(full=a.full)
        root = os.path.abspath(a.root)
        check, kwargs = cmd_check, {}
        if a.cmd == "check-pr":
            check, kwargs = cmd_check_pr, dict(body_file=a.body_file, orch_line_warning=a.orch_line_warning)
        else:
            if a.merge_group and not a.base:
                parser.error("--merge-group requires --base")
            kwargs = dict(merge_group=a.merge_group, skip_gate_diff=a.skip_gate_diff,
                          gate_diff_success_file=a.gate_diff_success_file)
        extra_rc = run_local_checks(a, root, parser) if a.cmd == "check" and a.base and not os.environ.get("CI") else 0
        lines = []
        rc = load_repo_tool("repo_lint").run_with_lint(a, root, cmd_lint, check, kwargs,
                                                      out=lines.append if extra_rc else print)
        if extra_rc:
            if not rc:
                lines[-1] = "error: 1 problem(s); action: fix the self-test or behaviour failures reported above"
            print("\n".join(lines))
        return extra_rc | rc
    if a.cmd == "load":
        return cmd_load(os.path.abspath(a.root), full=a.full)
    if a.cmd == "unit-shards":
        from . import unit_shards
        return unit_shards.run_selection(
            a.root, a.base, run=a.run, with_count=a.with_count, with_ruff=a.with_ruff, with_selectors=a.with_selectors,
        )
    if a.cmd == "perf":
        return cmd_perf(a)
    if a.cmd == "gate-diff":
        if a.combine:
            if a.pr and (min(a.pr) < 1 or a.related or a.queue_ref or a.head):
                parser.error("--pr requires positive PR numbers and cannot be used with --with, --queue-ref or --head")
            from . import gate_combine
            return gate_combine.run(Path(a.root).resolve(), a.base, a.related, a.queue_ref, a.story, a.head, prs=a.pr)
        if a.related or a.queue_ref or a.story or a.head or a.pr:
            parser.error("--with, --queue-ref, --story, --head and --pr require --combine")
        from . import gate_diff
        return gate_diff.run(Path(a.root).resolve(), a.base, full=a.full)
    if a.cmd == "gate-fuzz":
        from . import gate_fuzz
        return gate_fuzz.run(Path(a.root).resolve(), a.base, output=a.output)
    if a.cmd == "golden-diff":
        return cmd_golden_diff(os.path.abspath(a.root), a.base, full=a.full)
    if a.cmd == "behaviour":
        return cmd_behaviour(a)
    if a.cmd == "conformance":
        return cmd_conformance(a)
    if a.perf_runs < 0:
        parser.error("--perf-runs must be non-negative")
    if a.wait_seconds < 0:
        parser.error("--wait-seconds must be non-negative")
    return cmd_release(os.path.abspath(a.root), a.publish, full=a.full, perf_runs=a.perf_runs,
                       wait_seconds=a.wait_seconds, replay_summary_path=a.replay_summary, cut=a.cut)


if __name__ == "__main__":
    sys.exit(main())
