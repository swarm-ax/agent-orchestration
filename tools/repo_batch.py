"""Per-PR rules for a merge-group candidate that lands several pull requests as merge commits."""

from functools import partial
from pathlib import Path

from .batch_merges import MalformedTail, batch_merges, touches_engine
from .repo_common import Report
from .repo_versions import check_base, git_output

MARKER_TIMEOUT_SECONDS = 120


def check_batch_markers(root, report, base, merges, run):
    """Run the engine's own per-merge marker check; only it can compute the source hash."""
    if not touches_engine(merges, partial(git_output, root, run)):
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
        merges = batch_merges(base, partial(git_output, root, run)) if merge_group else []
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
    except MalformedTail as exc:
        report.error("merge-group", str(exc))
    except ValueError as exc:
        report.error("version-git", str(exc))
