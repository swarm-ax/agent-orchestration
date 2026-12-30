"""Find merge-group batches and the engine changes inside them. Stdlib only: CI also runs this file alone.

`python3 -I tools/batch_merges.py BASE` exits 0 when BASE..HEAD hides no engine change of a merged PR, 1 when it is a
batch and one of its merges touches an engine input (even if another merge undoes it), and 2 when it cannot tell.
"""

import re
import subprocess
import sys

ENGINE_WORKFLOWS = {
    ".nvmrc",
    ".github/workflows/engine-build.yml",
    ".github/workflows/engine-publish.yml",
    ".github/workflows/engine-release.yml",
    ".github/workflows/native-engine.yml",
}
MARKER_DIR = "skills/agent-orchestration/engine-changes"
SEAL_PATH = re.compile(MARKER_DIR + "/[0-9a-f]{12,64}")
EMPTY_BLOB, NO_OBJECT = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "0" * 40
SEAL_RECORDS = {f":000000 100644 {NO_OBJECT} {EMPTY_BLOB} A", f":100644 000000 {EMPTY_BLOB} {NO_OBJECT} D"}


def engine_input(path):
    """Tell whether a change to `path` can change the engine source hash."""
    return path.startswith("engine/") or path in ENGINE_WORKFLOWS


class MalformedTail(ValueError):
    """Several one-parent commits follow a merge chain and at least one changes a marker."""


def batch_chain(base, git):
    """Return the (first parent, merge) pairs of BASE..HEAD and the one-parent commits after the last one."""
    start = git("merge-base", base, "HEAD").strip()
    history = git("rev-list", "--first-parent", "--reverse", "--parents", f"{start}..HEAD")
    pairs, tails, previous = [], [], start
    for commit, *parents in map(str.split, history.splitlines()):
        if not tails and len(parents) == 2 and parents[0] == previous:
            pairs.append((previous, commit))
        elif pairs and parents == [previous]:
            tails.append(commit)
        else:
            return [], []
        previous = commit
    return pairs, tails


def is_seal(parent, commit, git):
    records = git("diff-tree", "-r", "--no-renames", "--raw", "--no-abbrev", "-z", parent, commit).split("\0")[:-1]
    return bool(records) and all(record in SEAL_RECORDS for record in records[::2]) and all(
        map(SEAL_PATH.fullmatch, records[1::2]))


def batch_merges(base, git):
    """Return the (first parent, merge) pairs of a committed batch, or [].

    A batch is a chain of two or more two-parent merges, or of one or more followed by a seal commit, which is not
    returned. Raises MalformedTail when more than one commit follows the merges and any of them changes a marker.
    """
    pairs, tails = batch_chain(base, git)
    if not tails:
        return pairs if len(pairs) > 1 else []
    if len(tails) == 1:
        return pairs if is_seal(pairs[-1][1], tails[0], git) else []
    if any(git("diff", "--name-only", "-z", f"{commit}^", commit, "--", MARKER_DIR) for commit in tails):
        raise MalformedTail(f"malformed batch tail: {len(tails)} one-parent commits follow the merges and they change "
                            "markers, where only one seal may: rebuild the batch")
    return []


def touches_engine(merges, git):
    return any(engine_input(path) for parent, merge in merges
               for path in git("diff", "--name-only", "--no-renames", "-z", parent, merge).split("\0"))


def batch_git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, timeout=60).stdout.decode(
        errors="surrogateescape")


def main(argv):
    try:
        base, = argv
        merges = batch_merges(base, batch_git)
        tails = [] if merges else batch_chain(base, batch_git)[1]
        if tails:
            raise ValueError(f"commit {tails[0][:12]} after the merges is not a seal")
        return int(touches_engine(merges, batch_git))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"cannot inspect the batch: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
