"""Shared estimates and deterministic partitioning for the unit suite."""

import json
import math
import statistics

SUITE_WEIGHTS = "tools/suite-weights.json"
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


def partition(ordered, count, *, ruff_ids=()):
    loads = [0.0] * count
    pinned = set(ruff_ids)
    assignments = {name: 0 for name in ordered if name in pinned}
    loads[0] = math.fsum(ordered[name] for name in assignments)
    for name, weight in ordered.items():
        if name in pinned:
            continue
        shard = min(range(count), key=lambda i: (loads[i], i))
        assignments[name] = shard
        loads[shard] += weight
    return assignments, loads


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
    slots = min(2, len(ordered))
    assignments, _ = partition(ordered, slots)
    batches = [[] for _ in range(slots)]
    for test in tests:
        batches[assignments[type(test).__module__]].append(test.id())
    return [batch for batch in batches if batch]
