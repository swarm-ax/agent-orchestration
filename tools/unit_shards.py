"""Size the unit matrix and select affected shards for a pull request."""

import ast
from collections import defaultdict
from importlib.util import resolve_name
from fnmatch import fnmatchcase
import json
import math
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

from . import suite_weights
from .performance_workers import worker_python_args
from .repo_common import ENGINE_MARKER, VERSIONS_PATH, engine_marker_inert
from .suite_weights import CPU_BUDGET, FRAGMENT_TESTS

FALLBACK_COUNT = 10
DEFAULT_MIN_COUNT = 4
DEFAULT_MAX_COUNT = 64
MATRIX_LIMIT = 256
SHARED = {
    ".github/workflows/validate.yml",
    "engine/package.json",
    "engine/pnpm-lock.yaml",
    "engine/pnpm-workspace.yaml",
    "engine/tsconfig.json",
    "skills/agent-orchestration/SKILL.md",  # Ledger writes read the installed version across commands.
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
    target = suite_weights.shard_target(settings)
    floor = settings.get("min_count", DEFAULT_MIN_COUNT)
    cap = settings.get("max_count", DEFAULT_MAX_COUNT)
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
    paths = (git_paths(root, "diff", "--name-only", "--no-renames", "-z", commit, "--")
             | git_paths(root, "ls-files", "--others", "--exclude-standard", "-z"))
    return {path for path in paths if not engine_marker_inert(root, path, commit)}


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
    loaders = {"_sibling_module", "import_module"}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module == "importlib" and not node.level:
            loaders.update(alias.asname for alias in node.names if alias.name == "import_module" and alias.asname)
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
        elif isinstance(node, ast.Call):
            name = getattr(node.func, "attr", None) or getattr(node.func, "id", None)
            argument = node.args[0] if node.args else next(
                (item.value for item in node.keywords if item.arg == "name"), None
            )
            if name in loaders and isinstance(argument, ast.Constant) and isinstance(argument.value, str):
                imported = argument.value
                if imported.startswith("."):
                    package = node.args[1] if len(node.args) > 1 else next(
                        (item.value for item in node.keywords if item.arg == "package"), None
                    )
                    if isinstance(package, ast.Constant) and isinstance(package.value, str):
                        imported = resolve_name(imported, package.value)
                    elif isinstance(package, ast.Name) and package.id == "__package__":
                        local = module_names(path)[0]
                        imported = resolve_name(imported, local if Path(path).name == "__init__.py"
                                                else local.rpartition(".")[0])
                    else:
                        continue
                yield imported


def affected_tests(root, changed, sources, data_sources=()):
    seeds = changed.union(data_sources)
    names = defaultdict(set)
    for path in sources | seeds:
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
    for changed_path in seeds:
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
    return path == "README.md" or path.startswith("docs/")


SCRIPT_ROOT = "skills/agent-orchestration/scripts/"
# Audit CLI and file-based entry points before adding a script here. Importers
# discovered by the graph are added to these entry-point tests.
LEAF_SCRIPTS = {
    SCRIPT_ROOT + "orch_runtime_evidence.py": {
        "test_runtime_evidence",
        "test_output_contract.OrchContract.test_compact_output_is_bounded_and_ends_with_one_decision",
        "test_repo_output_contract.RepoContract.test_behaviour_case_runtime_evidence",
    },
    SCRIPT_ROOT + "orch_slice_resolver.py": {"test_slice_resolver"},
}

# Test the entry points that use each input, including subprocess callers of
# the Python bridges. Directory entries end in "/" and match whole components.
DAEMON_TESTS = {"test_daemon_durability"}
PROJECTION_TESTS = {"test_projection_vectors", "test_projection_recovery", "test_runtime_evidence",
                    "test_concurrency_contract", "test_concurrency_recovery"}
BRIEF_WORKFLOW = "test_repo_output_contract.RepoContract.test_behaviour_workflow_compiled_brief_default"
RECEIPT_WORKFLOW = "test_repo_output_contract.RepoContract.test_behaviour_workflow_verified_handback"
BRIEF_TESTS = {"test_launch_brief", "test_behaviour", BRIEF_WORKFLOW}
RECEIPT_TESTS = BRIEF_TESTS | {"test_receipt_cli", RECEIPT_WORKFLOW}
CLI_TESTS = RECEIPT_TESTS | {"test_engine_settings", "test_review_shadow", "test_daemon_durability", "test_index_handoff", "test_plans_state", "test_plan_overlap",
             "test_plan_structured"}
MARKER_TESTS = {"test_repo_batch", "test_repo_local_check"}
NODE_TESTS = CLI_TESTS | PROJECTION_TESTS | MARKER_TESTS | {"test_ci_recovery", "test_index_settings", "test_release_land_queue"}
ENGINE_INPUTS = {
    "contracts/knobs-v1.json": {"test_repo", "test_repo_pr_guards"},
    "bridge.py": {"test_daemon_durability", "test_landing_adapter", "test_engine_oracle", "test_engine_workflow"},
    "contracts/": {"test_engine_contracts", "test_orch_sequential", "test_daemon_durability", "test_repo_cli_spec"},
    "npm/bin/orch": {"test_npm_bootstrap", "test_npm_stage", "test_npm_publish", "test_npm_engine_assets",
                     "test_repo_output_contract", "test_repo"},
    "npm/": {"test_npm_bootstrap", "test_npm_stage", "test_npm_publish", "test_npm_engine_assets",
             "test_repo_output_contract"},
    "node_modules/": NODE_TESTS,
    "src/installer/engine-resolver.sha256": {"test_skill_launcher_fingerprint"},
    "tooling/bridge_checks.py": {"test_engine_workflow", "test_engine_oracle"},
    "tooling/ci-edit-reuse.ts": {"test_workflow_reuse"},
    "tooling/engine-marker.ts": MARKER_TESTS,
    "tooling/engine-source-hash.ts": MARKER_TESTS,
    "tooling/land-queue/cli.ts": {"test_release_land_queue"},
    "tooling/guard/run.sh": {"test_repo"},
    "tooling/native-source-selection.ts": {"test_native_cross_job"},
    "tooling/parity/must-native-host.ts": {"test_native_cross_job"},
    "tooling/projection-parity.ts": {"test_projection_vectors", "test_runtime_evidence"},
    "tooling/projection-queries.ts": {"test_projection_vectors", "test_runtime_evidence"},
    "src/projection/": PROJECTION_TESTS | DAEMON_TESTS,
    "src/index-store/": PROJECTION_TESTS | DAEMON_TESTS | {"test_index_settings"},
    "src/slice-router/host-shape/must-answer.json": {"test_native_cross_job"},
    "src/brief-launch.process.test.ts": BRIEF_TESTS,
    "src/brief-ledger-time.ts": BRIEF_TESTS,
    "src/brief-ledger.test.ts": BRIEF_TESTS,
    "src/brief-ledger.ts": BRIEF_TESTS,
    "src/brief-paths.ts": BRIEF_TESTS,
    "src/brief.ts": BRIEF_TESTS,
    "src/native.ts": CLI_TESTS | DAEMON_TESTS | {"test_engine_oracle"},
    "src/assets-path.ts": DAEMON_TESTS,
    "src/parity/regex.ts": CLI_TESTS | PROJECTION_TESTS | {"test_slice3b2_lineage_ratchet"},
    **{f"src/{name}.ts": CLI_TESTS for name in (
        "cli", "cli-routes", "contracts", "dispatcher", "encode-page", "encoding",
        "exit-status", "main", "node-rpc", "review-projection", "reviews", "rpc-wire", "stdin-handover",
    )},
    **{f"src/{name}.ts": DAEMON_TESTS for name in (
        "daemon", "daemon-checkout", "daemon-client", "daemon-events", "daemon-frames", "daemon-group",
        "daemon-http", "daemon-lanes", "daemon-ledger-rpc", "daemon-ledger-session", "daemon-ledger-tail",
        "daemon-path", "daemon-pool", "daemon-rpc", "daemon-runtime-services",
        "daemon-services-rpc", "daemon-settings", "daemon-worker", "rpc-shape", "skill-dir",
    )},
    **{f"src/{name}.ts": RECEIPT_TESTS for name in (
        "receipt", "receipt-archive", "receipt-digest", "codex-assistant-final", "receipt-head",
    )},
    # The Python daemon durability fixture starts the daemon's TypeScript worker.
    "src/state-store/": DAEMON_TESTS | {"test_slice3b2_lineage_ratchet"},
    **{f"src/{name}/": DAEMON_TESTS for name in ("singleflight", "wakeup")},
}
# Bind subprocess entry points to their unit tests when Python imports cannot
# express the call. An empty set denotes a repository command outside unittest.
ENGINE_ENTRY_READERS = {
    SCRIPT_ROOT + "orch_brief_bridge.py": {
        "node_modules/": BRIEF_TESTS, "src/brief.ts": BRIEF_TESTS, "src/cli.ts": BRIEF_TESTS,
    },
    SCRIPT_ROOT + "orch_check.py": {"node_modules/": CLI_TESTS | {"test_index_settings"}},
    SCRIPT_ROOT + "orch_plan_state.py": {"node_modules/": {"test_plan_structured"}, "src/cli.ts": {"test_plan_structured"}},
    SCRIPT_ROOT + "orch_projection.py": {
        "node_modules/": {"test_index_settings", "test_projection_recovery"},
        "src/index-store/": {"test_index_settings", "test_projection_recovery"},
    },
    SCRIPT_ROOT + "orch_receipt_bridge.py": {
        "node_modules/": RECEIPT_TESTS, "src/cli.ts": RECEIPT_TESTS, "src/receipt.ts": RECEIPT_TESTS,
    },
    SCRIPT_ROOT + "orch_review_shadow.py": {
        "node_modules/": {"test_review_shadow"}, "src/cli.ts": {"test_review_shadow"},
    },
    "tests/_projection_process.py": {
        "node_modules/": {"test_projection_recovery"}, "src/index-store/": {"test_projection_recovery"},
    },
    "tools/behaviour.py": {"node_modules/": {"test_behaviour", BRIEF_WORKFLOW, RECEIPT_WORKFLOW}},
    "tools/npm_bootstrap.py": {"npm/": {"test_npm_bootstrap", "test_repo_output_contract"}},
    "tools/npm_stage.py": {"npm/": {"test_npm_stage"}},
    "tools/repo_knobs.py": {"contracts/knobs-v1.json": {"test_repo", "test_repo_pr_guards"}},
    "tools/repo.py": {"node_modules/": MARKER_TESTS, "tooling/engine-marker.ts": MARKER_TESTS},
    "tools/repo_batch.py": {"node_modules/": {"test_repo_batch"}, "tooling/engine-marker.ts": {"test_repo_batch"}},
    "tools/repo_land_queue.py": {
        "node_modules/": {"test_release_land_queue"}, "tooling/land-queue/cli.ts": {"test_release_land_queue"},
    },
    "tools/repo_markdown.py": {"contracts/": {"test_repo_cli_spec"}},
    "tools/repo_shell.py": {"npm/bin/orch": {"test_repo"}, "tooling/guard/run.sh": {"test_repo"}},
    "tools/repo_self_test.py": {"contracts/": {"test_repo_cli_spec"}},
    "tools/performance.py": {"node_modules/": set(), "src/cli.ts": set()},
}

ENGINE_STANDALONE = {
    ".oxfmtrc.json", ".oxlintrc.json", "README.md", "knip.json", "knip.config.ts", "knip.d/",
    "tooling/concurrency/", "tooling/discovery-post-tool-use.ts", "tooling/guard/", "tooling/land-queue/", "tooling/parity/",
    "tooling/golden-write.ts", "tooling/python-oracle.test.ts", "tooling/python-oracle.ts", "tooling/regen-golden.ts",
    *{f"src/{name}/" for name in (
        "backlog", "circuit", "commands", "commands-dispatch", "commands-ledger", "commands-plans", "commands-retro",
        "commands-routing", "core", "decision-projection", "escrow", "fleet", "forge-auth", "host", "host-allowances",
        "installer", "leases", "mcp", "outcomes", "pipe", "plan-catalog", "replay", "review-budget",
        "review-pack", "reviewer-selection", "routing", "rule-cards", "schedule",
        "selection", "session-ctx",
        "shards", "slice-router", "supervision", "webhooks",
    )},
    *{f"src/{name}.ts" for name in (
        "ctx-cli", "ctx-cli-plan", "doctor-cli", "lifecycle-commands", "lifecycle-events", "lifecycle-events-log",
        "lifecycle-hook-cli", "lifecycle-install", "lifecycle-install-command", "lifecycle-install-diff",
        "lifecycle-projection",
        "lifecycle-sanitize", "lifecycle-stdin", "lifecycle-supervisor", "tools-cli", "tools-cli-diff", "tools-cli-reviewers",
        "tools-cli-input", "tools-cli-pack", "tools-cli-spec",
    )},
    *{f"tooling/{name}.ts" for name in (
        "added-comments", "backlog-b1a-probe", "build-identity", "build-node-bundle", "build-resolver-bundle", "cancel-obsolete-merge-groups",
        "check-runtime", "clone-guard", "compiler-compare", "compiler-compare-inputs", "compiler-compare-run",
        "daemon-client-benchmark", "daemon-client-probe", "daemon-fixture", "daemon-perf-bench", "decode-envelope",
        "expect-rule-cases", "fast-gates", "forge-call-guard",
        "function-limits", "in-process-bundle-entry", "in-process-cli", "in-process-eligibility", "in-process-isolation", "js-allowlist", "knip-config", "ledger-bench", "line-headroom", "local-priority", "max-lines",
        "merge-group-unit-replay", "mutate-check", "native-build", "native-build-cache", "native-build-lowering",
        "no-python-bundle-smoke", "no-python-bundle-smoke-cases",
        "oracle-pin-guard", "oxlint-config-guard",
        "policy-native-probe", "projection-benchmark", "python-oracle-server", "python-oracle-worker", "reference-readers", "regex-rule",
        "release", "release-manifest", "run-test-files", "run-tests", "cgroup", "scratch-dir", "scratch-place", "scratch-root", "select-process-paths",
        "select-process-tests", "shadow-counts",
        "shared-read-cases", "socket-temp", "test-cli-bundle", "test-cli-entry", "test-failure-reporter", "test-recovery", "write-guard-native-probe",
    )},
    "tooling/cross/", "tooling/evals/", "tooling/release/", "tooling/test-timing/", "tooling/tests/",
    "tooling/function-limits.json",
    "src/idempotency-durable.ts", "src/idempotency-receipt.ts", "src/idempotency-sqlite.ts", "src/idempotency-store.ts", "src/rpc-idempotency.ts",
    "src/rpc-key-lock.process.test.ts", "src/rpc-key.process.test.ts",
    "src/rpc-executor-parity.process.test.ts", "src/rpc-executor.test.ts", "src/rpc-executor.ts", "src/rpc-worker.ts",
    "src/rpc-process-state.ts", "src/regular-file.test.ts", "src/regular-file.ts",
    *{f"src/{name}.test.ts" for name in (
        "brief", "brief.process", "cli.process", "contracts", "ctx-cli", "ctx-cli-plan-pauses.process",
        "ctx-cli-plan-ready.process", "ctx-cli.process",
        "daemon-checkout.process", "daemon-cwd.process", "daemon-events", "daemon-events.process",
        "daemon-group", "daemon-group.process", "daemon-http.process", "daemon-keepalive.process",
        "daemon-lanes", "daemon-lanes.process", "daemon-ledger-rpc", "daemon-ledger-rpc.process",
        "daemon-parity.process", "daemon-services",
        "daemon-services-rpc", "daemon-settings", "daemon.process", "dispatcher", "dispatcher.process",
        "doctor-cli", "lifecycle-commands", "lifecycle-events",
        "lifecycle-hook-cli", "lifecycle-hook-cli.process", "lifecycle-hook-entry.process", "lifecycle-install",
        "lifecycle-install.process", "lifecycle-projection", "lifecycle-supervisor.process", "main", "node-rpc.process", "receipt",
        "reviews", "rpc-wire", "skill-only.process", "tools-cli", "tools-cli-diff.process", "tools-cli.process",
        "review-pack-native.process", "tools-cli-reviewers.process",
    )},
    *{f"tooling/{name}.test.ts" for name in (
        "added-comments-refactor", "added-comments.process", "ao-guards.process",
        "build-node-bundle", "build-node-bundle.process", "cancel-obsolete-merge-groups",
        "check-runtime", "ci-edit-reuse", "clone-guard",
        "compiler-compare", "compiler-compare.process", "daemon-client-native.process",
        "engine-marker.process", "engine-source-hash", "engine-source-hash-selection.process",
        "forge-call-guard", "guardrails.process", "in-process-cli.process", "knip-config", "max-lines",
        "merge-group-unit-replay", "merge-group-unit-workflow.process", "native-build-cache", "native-build-lowering", "native-build.process",
        "native-host-input-guard", "native-rpc.process", "native-source-selection", "no-python-bundle-smoke.process", "oracle-pin-guard", "oxlint-config-guard.process", "python-oracle-worker.process", "reference-readers",
        "release-manifest", "release-manifest.process", "scratch-root", "select-process-tests",
        "select-process-tests.process", "shadow-counts.process", "socket-temp",
    )},
}
# Use individual cases where a broad test module mostly reads synthetic inputs.
RELEASE_TESTS = {
    "test_repo.TestRealRepo.test_check_passes_on_this_tree",
    "test_repo.TestRelease.test_release_uses_highest_bump_and_builds_one_deterministic_entry",
    "test_repo_pr_guards.TestBaseGuard.test_direct_version_and_changelog_edits_are_rejected_even_with_fragment",
    "test_repo_pr_guards.TestBaseGuard.test_exact_mechanical_release_skips_pr_body_but_tampering_fails",
    "test_repo_output_contract.RepoContract.test_release_contract",
}
BOARD_VERSION_TESTS = {
    "test_behaviour", "test_golden", "test_orch_board", "test_output_contract",
    "test_plan_items", "test_repo_output_contract",
}
SKILL_PREFIX = "skills/agent-orchestration/"
GATE_STORY_TESTS = {
    "test_gate_diff", "test_gate_fuzz", "test_gate_combine",
    "test_repo_output_contract.RepoContract.test_gate_diff_contract",
    "test_repo_output_contract.RepoContract.test_gate_fuzz_contract",
}


def in_engine_root(path, item):
    return path == item or (item.endswith("/") and path.startswith(item))


def engine_reader_covered(reader, reference):
    if reference in SHARED:
        return True
    # A Python variable can point at the directory itself before joining a file.
    if engine_tests(reference) is None:
        reference += "/"
    tests = engine_tests(reference)
    if not tests:
        return False
    if test_file(reader):
        return module_names(reader)[-1] in tests
    relative = reference.removeprefix("engine/")
    return any(in_engine_root(relative, item) and required <= tests
               for item, required in ENGINE_ENTRY_READERS.get(reader, {}).items())


def engine_tests(path):
    """Return mapped tests, an empty set for TS-only inputs, or None for unknown paths."""
    if not path.startswith("engine/"):
        return None
    relative = path.removeprefix("engine/")
    for item, tests in ENGINE_INPUTS.items():
        if in_engine_root(relative, item):
            return tests
    if (relative in ENGINE_STANDALONE
            or any(relative.startswith(item) for item in ENGINE_STANDALONE if item.endswith("/"))):
        return set()
    return None


def mapped_tests(path):
    if path.startswith("tools/added-comments/engine/") and path.endswith(".json"):
        return {"test_added_comments"}
    if path.startswith("engine/"):
        return engine_tests(path)
    if path == ".claude-plugin/plugin.json":
        return RELEASE_TESTS | {
            "test_gate_diff.GateDiff.test_advisory_replay_checks_committed_staged_and_untracked_paths",
            "test_repo_unreadable.TestReleaseUnreadableFiles.test_non_utf8_version_file_is_named_by_check_and_release",
        }
    relative = Path(path)
    if changelog_path(path):
        return RELEASE_TESTS | BOARD_VERSION_TESTS | {
            "test_gate_diff.GateDiff.test_runtime_documents_require_replay",
            "test_repo.TestRealRepo.test_one_time_backfill_accepts_only_the_reviewed_changelog",
            "test_repo.TestRelease.test_release_rotates_only_over_the_limit_and_still_passes_check",
            "test_repo_pr_guards.TestBaseGuard.test_archive_edits_are_release_owned",
            "test_repo_pr_guards.TestBaseGuard.test_committed_rotation_requires_the_exact_archive",
        }
    if relative.parent == Path("tests/fixtures/gate-stories") and relative.suffix == ".json":
        tests = set(GATE_STORY_TESTS)
        if relative.name == "projection-retro.json":
            tests.add("test_gate_projection.ProjectionStories."
                      "test_retro_toggle_and_crash_preserve_permission_attempt_exit_and_action")
        if relative.stem in {"rebased-resolves", "finding-adjudication", "candidate-manifest-bind"}:
            tests.add("test_repo_output_contract.RepoContract.test_behaviour_contract")
        if relative.name.startswith(("input-", "target-")):
            tests.update({"test_gate_target.PrintedRetries", "test_gate_target.Consumers"})
        return tests
    if ENGINE_MARKER.fullmatch(path) is not None:
        return {"test_engine_markers"}
    if fragment_path(path):
        return FRAGMENT_TESTS
    return None


def changelog_path(path):
    relative = Path(path)
    return relative.parent == Path(SKILL_PREFIX + "references") and fnmatchcase(relative.name, "changelog*.md")


def fragment_path(path):
    return Path(path).parent == Path("changes") and path.endswith(".md")


def shared_unit_path(path):
    """Require the complete matrix for shared or unclassified inputs."""
    if path in SHARED:
        return True
    if path.startswith("skills/") and "scripts" in Path(path).parts[:-1]:
        return path not in LEAF_SCRIPTS
    return not (test_file(path) or source_module(path) or documentation_path(path)
                or mapped_tests(path) is not None or path.startswith(".swarmready/"))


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


BOARD_REFERENCE = re.compile(rb"(?<![\w-])board(?![\w-])|\b(?:orch_board|board_cmd|_board_module|_skill_version_notes)\b")


def board_consumers(root, sources):
    """Include board CLI clients and the tests that import their helpers."""
    clients = {path for path in sources if path.startswith("tests/") and BOARD_REFERENCE.search((root / path).read_bytes())}
    return clients | (sources & {SCRIPT_ROOT + "orch_board.py"})


def select_shards(root, changed, estimates, count, *, ruff_ids=()):
    return shard_selection(root, changed, estimates, count, ruff_ids=ruff_ids)[0]


def shard_selection(root, changed, estimates, count, *, ruff_ids=()):
    """Keep broad coverage for data and code with no statically mapped tests."""
    root = Path(root)
    if any(map(shared_unit_path, changed)):
        return matrix(count), None
    code = {path for path in changed if test_file(path) or source_module(path)}
    folders = {".swarmready"} if any(path.startswith(".swarmready/") for path in changed) else set()
    selectors = {name for path in changed for name in mapped_tests(path) or ()}
    leaves = code & LEAF_SCRIPTS.keys()
    for path in leaves:
        selectors.update(LEAF_SCRIPTS[path])
    board_docs = any(map(changelog_path, changed))
    if code or folders or board_docs:
        sources = {
            path for path in git_paths(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z",
                                       "--", "tests", "skills", "tools")
            if (path.endswith(".py") and not path.startswith("tests/fixtures/") and (root / path).is_file())
        }
        consumers = data_consumers(root, sources, folders) if folders else set()
        if any(b"engine" in (root / path).read_bytes() for path in code & sources):
            selectors.add("test_engine_workflow")
        if board_docs:
            consumers.update(board_consumers(root, sources))
        tests = affected_tests(root, code - leaves, sources, consumers | leaves)
        if tests is None:
            return matrix(count), None
        selectors.update(module_names(path)[-1] for path in tests)
    if not selectors:
        return [], []
    settings = suite_weights.read_policy(root / VERSIONS_PATH)
    assignments, _ = suite_weights.partition(
        estimates, count, ruff_ids=ruff_ids, target_seconds=suite_weights.shard_target(settings))
    selected = set()
    matched = set()
    for name, index in assignments.items():
        while name:
            if name in selectors:
                selected.add(index)
                matched.add(name)
            name = name.rpartition(".")[0]
    if matched != selectors:
        return matrix(count), None
    return [f"{index + 1}/{count}" for index in sorted(selected)], sorted(selectors)


def run_selection(root, base, *, run=False, with_count=False, with_ruff=False, with_selectors=False):
    root = Path(root).resolve()
    mode = "--all" if base is None else f"--base {shlex.quote(base)}"
    rerun = f"rerun python3 -I tools/repo.py unit-shards {mode}"
    if with_ruff:
        rerun += " --with-ruff"
    if with_selectors:
        rerun += " --with-selectors"

    def warn(detail):
        print(f"::warning::{detail}, then {rerun}", file=sys.stderr)

    ruff_free = []
    selectors = None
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
                shards, selectors = shard_selection(root, changed_unit_paths(root, base), estimates, count, ruff_ids=ruff_ids)
            except (ArithmeticError, ImportError, OSError, SyntaxError, ValueError, subprocess.SubprocessError) as exc:
                warn(f"Unit shard selection failed ({exc!r}); running all shards. Verify the Git base and test discovery")
        if with_ruff:
            ruff_free = [shard for shard in shards if not ruff_ids or shard != f"1/{count}"]
    output = {"count": count, "shards": shards} if with_count or with_ruff or with_selectors else shards
    if with_ruff:
        output["ruff_free"] = ruff_free
    if with_selectors:
        output["selectors"] = selectors
    print(json.dumps(output, separators=(",", ":")), flush=True)
    if not run:
        return 0
    if selectors and shards != matrix(count) and not os.environ.get("CI"):
        env = {**os.environ, "PYTHONPATH": str(root / "tests")}
        argv = worker_python_args("-m", "unittest", *selectors)
        return subprocess.call([sys.executable, *argv], cwd=root, env=env)
    failed = False
    for shard in shards:
        failed |= bool(subprocess.call(
            [sys.executable, "-I", str(root / "tools/repo.py"), "perf", "--suite", "--full",
             "--suite-seconds", str(CPU_BUDGET), "--shard", shard], cwd=root,
        ))
    return int(failed)
