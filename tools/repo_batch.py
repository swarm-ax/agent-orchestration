"""Per-PR rules for a merge-group candidate that lands several pull requests as merge commits."""

from pathlib import Path

from .repo_common import Report
from .repo_versions import changed_paths, check_base, git_output

MARKER_TIMEOUT_SECONDS = 120
ENGINE_WORKFLOWS = {
    ".nvmrc",
    ".github/workflows/engine-publish.yml",
    ".github/workflows/engine-release.yml",
    ".github/workflows/native-engine.yml",
}


def engine_input(path):
    """Tell whether a change to `path` can change the engine source hash."""
    return path.startswith("engine/") or path in ENGINE_WORKFLOWS


def batch_merges(root, base, run):
    """Return the (first parent, merge) pairs of a committed chain of two or more two-parent merges, or []."""
    start = git_output(root, run, "merge-base", base, "HEAD").strip()
    history = git_output(root, run, "rev-list", "--first-parent", "--reverse", "--parents", f"{start}..HEAD")
    pairs, previous = [], start
    for commit, *parents in map(str.split, history.splitlines()):
        if len(parents) != 2 or parents[0] != previous:
            return []
        pairs.append((previous, commit))
        previous = commit
    return pairs if len(pairs) > 1 else []


def check_batch_markers(root, report, base, merges, run):
    """Run the engine's own per-merge marker check; only it can compute the source hash."""
    if not any(engine_input(path) for parent, merge in merges for path in changed_paths(root, parent, merge, run)):
        return
    if not Path(root, "engine/node_modules/knip/package.json").is_file():
        report.note("engine-marker: engine dependencies are not installed here, so the TypeScript workflow's fast gates "
                    "check each PR's marker; to check now, run bash scripts/worktree-setup.sh and rerun", compact=True)
        return
    node = Path(root, "engine/node_modules/.bin/node")
    code, output = run([str(node) if node.is_file() else "node", "engine/tooling/engine-marker.ts",
                        "--check", "--merge-group", "--base", base], root, timeout=MARKER_TIMEOUT_SECONDS)
    if code:
        for line in output.strip().splitlines() or [f"the marker check exited {code}"]:
            report.error("engine-marker", line)


def check_candidate(root, report, base, run, *, merge_group=False):
    """Check each merged PR of a batch against its own first parent, and anything else as a single range."""
    try:
        merges = batch_merges(root, base, run) if merge_group else []
        dirty = git_output(root, run, "status", "--porcelain").splitlines() if merges else []
        if dirty:
            report.error("merge-group", f"{len(dirty)} uncommitted path(s), first {dirty[0][3:]}: "
                         "only a clean checkout can be checked merge by merge")
        if dirty or not merges:
            check_base(root, report, base, run, merge_group=merge_group)
            return
        base_tip = git_output(root, run, "rev-parse", "--verify", f"{base}^{{commit}}").strip()
        for parent, merge in merges:
            part = Report()
            released = check_base(root, part, parent, run, merge, merge_group=True)
            if released and merges[0][0] != base_tip:
                part.error("fragment", "the base advanced; regenerate the release from the current default branch")
            for kind, text in part.lines:
                rule, _, message = text.partition(": ")
                report.lines.append((kind, f"{rule}: merge {merge[:12]}: {message}"))
        check_batch_markers(root, report, base, merges, run)
    except ValueError as exc:
        report.error("version-git", str(exc))
