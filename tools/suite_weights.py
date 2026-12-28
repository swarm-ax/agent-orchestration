"""Shared estimates and deterministic partitioning for the unit suite."""

import json
import math
import os
from pathlib import Path
import statistics

SUITE_WEIGHTS = "tools/suite-weights.json"
CPU_BUDGET = 270
DEFAULT_TARGET_SECONDS = 180
CGROUP_ROOT = Path("/sys/fs/cgroup")
FRAGMENT_TESTS = frozenset({
    "test_repo.TestRealRepo.test_check_passes_on_this_tree",
    "test_repo.TestRelease.test_missing_or_invalid_fragments_block_publish",
    "test_repo.TestRelease.test_release_uses_highest_bump_and_builds_one_deterministic_entry",
    "test_repo_lint.RepoLintTests.test_aggregate_guard_activates_when_fragments_exist",
    "test_repo_pr_guards.TestBaseGuard.test_checks_require_exactly_one_new_valid_fragment",
    "test_repo_pr_guards.TestBaseGuard.test_changelog_pointer_headings_in_committed_fragments",
    "test_repo_pr_guards.TestBaseGuard.test_existing_fragments_cannot_be_edited_or_removed",
    "test_repo_pr_guards.TestBaseGuard.test_exact_mechanical_release_skips_pr_body_but_tampering_fails",
})
BEHAVIOUR_CASE_PREFIXES = (
    "test_repo_output_contract.RepoContract.test_behaviour_case_",
    "test_repo_output_contract.RepoContract.test_behaviour_workflow_",
)


def weight_total(weights):
    if not isinstance(weights, dict) or not weights or any(
        type(weight) not in (int, float) or not 0 <= weight < math.inf for weight in weights.values()
    ):
        raise ValueError("invalid suite weights")
    return math.fsum(weights.values())


def read_weights(path):
    weights = json.loads(path.read_bytes())
    weight_total(weights)
    return weights


def partition_weights(path):
    try:
        return read_weights(path)
    except (OSError, ArithmeticError, ValueError, RecursionError):
        return {}


def read_policy(path):
    try:
        policy = json.loads(path.read_bytes())
    except FileNotFoundError:
        return {}
    if not isinstance(policy, dict) or not isinstance(policy.get("unit_shards", {}), dict):
        raise ValueError(f"{path.name} must contain a JSON object with an optional unit_shards object")
    return policy.get("unit_shards", {})


def unweighted_default(settings):
    if "unweighted_test_seconds" not in settings:
        return None
    value = settings["unweighted_test_seconds"]
    if type(value) not in (int, float) or not 0 <= value < math.inf:
        raise ValueError("unit_shards.unweighted_test_seconds must be nonnegative and finite")
    return value


def shard_target(settings):
    target = settings.get("target_seconds", DEFAULT_TARGET_SECONDS)
    if type(target) not in (int, float) or not 0 < target < CPU_BUDGET:
        raise ValueError(f"unit_shards.target_seconds must be between 0 and {CPU_BUDGET} (exclusive)")
    return target


def estimates(weights, test_ids=None, *, unweighted_seconds=None):
    """Order recorded tests by descending cost, then unweighted tests by ID."""
    ids = weights.keys() if test_ids is None else set(test_ids)
    recorded = {name: weight for name, weight in weights.items() if name in ids}
    ordered = dict(sorted(recorded.items(), key=lambda item: (-item[1], item[0])))
    missing = sorted(ids - recorded.keys())
    if not missing:
        return ordered
    if unweighted_seconds is not None:
        ordered.update(dict.fromkeys(missing, unweighted_seconds))
        return ordered
    modules = {}
    for name, weight in recorded.items():
        modules.setdefault(name.rsplit(".", 2)[0], []).append(weight)
    medians = {name: statistics.median(values) for name, values in modules.items()}
    fallback = statistics.median((recorded or weights).values()) if weights else 0.01
    ordered.update((name, 4.0 if name.startswith(BEHAVIOUR_CASE_PREFIXES)
                    else medians.get(name.rsplit(".", 2)[0], fallback)) for name in missing)
    return ordered


def requires_ruff(case):
    return getattr(getattr(case, case._testMethodName), "requires_ruff", False)


def partition(ordered, count, *, ruff_ids=(), target_seconds=DEFAULT_TARGET_SECONDS):
    loads = [0.0] * count
    ruff = ordered.keys() & set(ruff_ids)
    fragments = ordered.keys() & FRAGMENT_TESTS
    together = ruff | fragments
    pin_fragments = bool(fragments) and math.fsum(ordered[name] for name in together) <= target_seconds
    pinned = together if pin_fragments else ruff
    assignments = dict.fromkeys((name for name in ordered if name in pinned), 0)
    loads[0] = math.fsum(ordered[name] for name in assignments)
    for name, weight in ordered.items():
        if name in assignments:
            continue
        fragment_shard_full = pin_fragments and count > 1 and loads[0] + weight > target_seconds
        candidates = range(1 if fragment_shard_full else 0, count)
        shard = min(candidates, key=lambda i: (loads[i], i))
        assignments[name] = shard
        loads[shard] += weight
    return assignments, loads


def cgroup_cpus():
    """Use the process CPU count and every applicable cgroup v2 quota."""
    process_cpu_count = getattr(os, "process_cpu_count", None)
    if process_cpu_count is not None:
        cpus = process_cpu_count()
    else:
        try:
            cpus = len(os.sched_getaffinity(0))
        except (AttributeError, OSError):
            cpus = os.cpu_count()
    cpus = cpus or 1

    group = CGROUP_ROOT
    try:
        for line in Path("/proc/self/cgroup").read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("0::/"):
                relative = Path(line.removeprefix("0::/").lstrip("/"))
                if ".." not in relative.parts:
                    group = CGROUP_ROOT / relative
                break
    except (OSError, ValueError):
        pass
    for directory in (group, *group.parents):
        if directory == CGROUP_ROOT.parent:
            break
        try:
            quota, period = (directory / "cpu.max").read_text().split()
            if quota != "max" and int(quota) > 0 and int(period) > 0:
                cpus = min(cpus, max(1, int(quota) // int(period)))
        except (OSError, ValueError):
            continue
    return cpus


def worker_batches(tests, weights):
    """Balance module groups by CPU estimate while preserving fixture order."""
    if not tests:
        return []
    costs = estimates(weights, (test.id() for test in tests))
    modules = {}
    for test in tests:
        module = type(test).__module__
        modules[module] = modules.get(module, 0.0) + costs[test.id()]
    ordered = dict(sorted(modules.items(), key=lambda item: (-item[1], item[0])))
    try:
        override = int(os.environ.get("AO_SUITE_WORKERS", "0"))
    except ValueError:
        override = 0
    available = override if override > 0 else (
        max(1, cgroup_cpus()) if os.environ.get("CI") else min(cgroup_cpus(), 2)
    )
    slots = min(4, available, len(ordered))
    assignments, _ = partition(ordered, slots)
    batches = [[] for _ in range(slots)]
    for test in tests:
        batches[assignments[type(test).__module__]].append(test.id())
    return [batch for batch in batches if batch]


def select_cases(cases, raw_selectors):
    """Filter discovered test cases by validated JSON selectors; fail closed on any miss."""
    if not raw_selectors:
        return list(cases)
    parsed = json.loads(raw_selectors)
    if not isinstance(parsed, list) or not parsed or any(type(item) is not str or not item for item in parsed):
        raise ValueError("AO_SUITE_SELECTORS must be a non-empty JSON array of test selectors")
    wanted = set(parsed)
    matched = set()
    selected = []
    for case in cases:
        name = case.id()
        hit = False
        while name:
            if name in wanted:
                matched.add(name)
                hit = True
            name = name.rpartition(".")[0]
        if hit:
            selected.append(case)
    if matched != wanted:
        raise ValueError("unmatched test selectors: " + ", ".join(sorted(wanted - matched)))
    return selected
