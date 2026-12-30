"""Find merge-group batches and the engine changes inside them. Stdlib only: CI also runs this file alone.

`python3 -I tools/batch_merges.py BASE` exits 0 when BASE..HEAD hides no engine change of a merged PR, 1 when it is a
batch and one of its merges touches an engine input (even if another merge undoes it), and 2 when it cannot tell.
"""

import subprocess
import sys

ENGINE_WORKFLOWS = {
    ".nvmrc",
    ".github/workflows/engine-build.yml",
    ".github/workflows/engine-publish.yml",
    ".github/workflows/engine-release.yml",
    ".github/workflows/native-engine.yml",
}


def engine_input(path):
    """Tell whether a change to `path` can change the engine source hash."""
    return path.startswith("engine/") or path in ENGINE_WORKFLOWS


def batch_merges(base, git):
    """Return the (first parent, merge) pairs of a committed chain of two or more two-parent merges, or []."""
    start = git("merge-base", base, "HEAD").strip()
    history = git("rev-list", "--first-parent", "--reverse", "--parents", f"{start}..HEAD")
    pairs, previous = [], start
    for commit, *parents in map(str.split, history.splitlines()):
        if len(parents) != 2 or parents[0] != previous:
            return []
        pairs.append((previous, commit))
        previous = commit
    return pairs if len(pairs) > 1 else []


def touches_engine(merges, git):
    return any(engine_input(path) for parent, merge in merges
               for path in git("diff", "--name-only", "--no-renames", "-z", parent, merge).split("\0"))


def batch_git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, timeout=60).stdout.decode(
        errors="surrogateescape")


def main(argv):
    try:
        base, = argv
        return int(touches_engine(batch_merges(base, batch_git), batch_git))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"cannot inspect the batch: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
