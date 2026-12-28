"""Select the committed and worktree paths that require gate replay."""

import os
from pathlib import Path
import re
import subprocess

from . import behaviour, repo_common

STORIES = Path("tests/fixtures/gate-stories")
SKILL = Path(behaviour.SKILL_PATH)
NON_REPLAY_FILES = {
    ".claude-plugin/plugin.json", "AGENTS.md", "README.md",
    "tools/ci_diff_base.py", "tools/ci_weights.py", "tools/happy-path-budgets.json",
    "tools/lint-limits.json", "tools/perf-baseline.json", "tools/ruff-ci.txt",
    "tools/suite-weights.json", "tools/unit_shards.py", "tools/validation_key.py",
    "tools/versions.json", "tools/workflow-load.json",
    f"{SKILL}/references/supervision.md",
}
NON_REPLAY_TREES = (".agents/", ".github/", ".swarmready/", "bin/", "engine/", "tools/added-comments/")


def git(root, *args):
    env = dict(os.environ, GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1")
    return subprocess.run(["git", *args], cwd=root, env=env, check=True, capture_output=True, timeout=30).stdout


def replay_path(path, *, local=False):
    """Skip only audited paths outside the replay's code and fixture inputs."""
    if {"", ".", ".."}.intersection(path.split("/")):
        return True
    if local:
        # Archived CLI inputs, synthetic checkout fixtures, and replay tooling.
        return (path.startswith((f"{SKILL}/scripts/", f"{SKILL}/assets/", f"{SKILL}/engine-changes/",
                                 f"{STORIES}/", f"{behaviour.FIXTURES}/inputs/"))
                or path in {"catalog.yaml", f"{SKILL}/catalog.yaml", f"{SKILL}/SKILL.md",
                            f"{SKILL}/references/changelog.md", "tools/behaviour.py",
                            "tools/cgroup_memory.py", "tools/gate_observations.py", "tools/repo_common.py",
                            "tools/repo_golden.py", "tools/scratch_place.py", "tools/suite_weights.py",
                            "tools/test_scratch.py"}
                or re.fullmatch(r"tools/gate_diff[^/]*\.py", path) is not None
                or re.fullmatch(rf"{SKILL}/references/changelog-archive-[^/]*\.md", path) is not None)
    # Historical Python replay inputs. Post-Python snapshots also use engine/
    # as selected by replay_needed().
    top_level_test = path.startswith("tests/") and path.count("/") == 1 and path.endswith(".py")
    return not (path in NON_REPLAY_FILES or path.startswith(NON_REPLAY_TREES) or top_level_test
                or (path.startswith(("docs/", "changes/")) and path.endswith(".md")))


def replay_needed(root, base):
    """Check committed changes and every layer of the worktree."""
    diff = ("diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z")
    try:
        start = git(root, "rev-parse", "--verify", "--end-of-options", base + "^{commit}").decode().strip()
        local = not os.environ.get("CI")
        ancestor = git(root, "merge-base", start, "HEAD").decode().strip() if local else start
        paths = b"".join((
            git(root, *diff, ancestor, "HEAD", "--"),
            git(root, *diff, "--cached", "HEAD", "--"),
            git(root, *diff, "--"),
            git(root, "ls-files", "--others", "--exclude-standard", "-z"),
        ))
        paths = paths.decode().split("\0")
        uses_engine = not (root / behaviour.PYTHON_ENTRY).is_file() and (
            (root / behaviour.ENGINE_ENTRY).is_file() or str(behaviour.ENGINE_ENTRY) in paths
        )
        return any(
            (replay_path(p, local=local) or (uses_engine and p.startswith("engine/")))
            and not repo_common.engine_marker_inert(root, p, start)
            for p in paths if p
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return True
