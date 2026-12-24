"""Check that each changed engine.txt row pins the attested asset of its engine-v<version> release.

The engine/ tree is not compared with the tag here: a v* release already refuses a tree that no pinned or
release engine tag was built from (npm_engine_assets.engine_tag), and the default branch may carry
engine/ changes that the next release tags.
"""

import hashlib
import os
from pathlib import Path
import re
import shlex
import tempfile
import time

from .npm_engine_assets import attest, retry_until
from .repo_engine_release import PIN, WORKFLOW, engine_step, parse_pins
from .repo_versions import git_output

WAIT_SECONDS = 300
ROW = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*) [a-z0-9-]+ [0-9a-f]{64}")
FORMAT = "'<version> <target> <sha256>' rows separated by single spaces, each ending in LF"
TRANSIENT = re.compile(r"HTTP 5\d\d|returned error: 5\d\d|timed out|timeout|connection reset|release not found", re.I)


class PinError(Exception):
    """A row disagrees with its release, or GitHub refused for a reason a retry cannot fix."""


def strict_rows(text):
    """The rows of `text` in the format the launcher reads and the installer accepts (engine/src/installer/pin.ts)."""
    if not text.endswith("\n"):
        raise ValueError(f"the last line has no newline; action: write {FORMAT}")
    rows = text[:-1].split("\n")
    for number, row in enumerate(rows, 1):
        if not ROW.fullmatch(row):
            raise ValueError(f"line {number} is not in the format; action: write {FORMAT}")
    try:
        parse_pins(text)
    except ValueError as error:
        raise ValueError(f"{error}; action: pin one version and each of the five targets once") from None
    return rows


def changed_rows(root, run, base):
    """Rows of the working-tree engine.txt that the merge-base with `base` lacks (all rows of a new file)."""
    merge_base = git_output(root, run, "merge-base", base, "HEAD").strip()
    rc, before = run(["git", "show", f"{merge_base}:{PIN}"], root)
    if rc and "does not exist" not in before and "exists on disk, but not in" not in before:
        raise ValueError(f"cannot read {PIN} at {merge_base[:12]}: {before.strip()[:200]}; action: run git fetch origin")
    try:
        after = Path(root, PIN).read_bytes().decode("utf-8")
    except FileNotFoundError:
        if rc:
            return []
        raise ValueError(f"engine.txt must exist; action: restore it with git checkout {merge_base} -- {PIN}") from None
    if not rc and before == after:
        return []
    old = set() if rc else set(before.splitlines())
    return [row for row in strict_rows(after) if row not in old]


def origin_tag(root, run, tag):
    """The commit `tag` names on origin (the peeled line of an annotated tag wins), or None."""
    listing = git_output(root, run, "ls-remote", "--tags", "origin", f"refs/tags/{tag}", f"refs/tags/{tag}^{{}}")
    rows = dict(reversed(line.split()) for line in listing.splitlines() if len(line.split()) == 2)
    return rows.get(f"refs/tags/{tag}^{{}}") or rows.get(f"refs/tags/{tag}")


def github_repo(root, run):
    repo = os.environ.get("GITHUB_REPOSITORY")
    if repo:
        return repo
    url = git_output(root, run, "remote", "get-url", "origin").strip()
    match = re.search(r"github\.com[:/]([\w.-]+/[\w.-]+?)(?:\.git)?/?$", url)
    if not match:
        raise PinError(f"origin {url} is not a GitHub repository; action: set GITHUB_REPOSITORY=<owner>/<repo>")
    return match[1]


def network(step):
    """Run one GitHub step; only an outage or a release that is not published yet stays retryable."""
    try:
        return step()
    except ValueError as error:
        if TRANSIENT.search(str(error)):
            raise
        raise PinError(str(error)) from error


def verify_row(root, run, repo, row, commit, deadline):
    version, target, pinned = row.split()
    tag, name = "engine-v" + version, "agent-orchestration-" + target
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory, name)

        def download():
            path.unlink(missing_ok=True)
            engine_step(root, run, "gh", "release", "download", tag, "--repo", repo, "--pattern", name,
                        "--dir", directory)

        retry_until(deadline, lambda: network(download))
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual != pinned:
            raise PinError(f"pinned SHA-256 {pinned}, but {tag} serves {name} with SHA-256 {actual}; action: pin "
                           f"the row of the attested engine.txt asset (gh release download {tag} --repo {repo} "
                           "--pattern engine.txt --output -)")
        retry_until(deadline, lambda: network(lambda: attest(root, run, repo, tag, commit, path)))


def check_engine_pins(root, report, base, run, wait_seconds=WAIT_SECONDS):
    rerun = f"rerun python3 tools/repo.py check --base {shlex.quote(base)}"
    try:
        rows = changed_rows(root, run, base)
    except ValueError as error:
        report.error("engine-pins", f"{PIN}: {error}, then {rerun}")
        return
    if not rows:
        return
    deadline = time.monotonic() + wait_seconds
    plain = run

    def run(argv, cwd):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return 124, f"{argv[0]} not started: the deadline passed"
        return plain(argv, cwd, timeout=min(300, remaining))

    tag = "engine-v" + rows[0].split()[0]
    try:
        commit = retry_until(deadline, lambda: network(lambda: origin_tag(root, run, tag)))
        if not commit:
            raise PinError(f"tag {tag} is not on origin; action: pin a published engine release "
                           f"(gh release list) or publish {tag} with {WORKFLOW}")
        repo = github_repo(root, run)
    except (PinError, ValueError) as error:
        report.error("engine-pins", f"{PIN} row '{rows[0]}': {error}; then {rerun}")
        return
    for row in rows:
        if time.monotonic() >= deadline:
            report.error("engine-pins", f"{PIN} row '{row}': not checked, the deadline passed; action: {rerun}")
            continue
        try:
            verify_row(root, run, repo, row, commit, deadline)
        except PinError as error:
            report.error("engine-pins", f"{PIN} row '{row}': {error}; then {rerun}")
        except (OSError, ValueError) as error:
            report.error("engine-pins", f"{PIN} row '{row}': {error}; action: publish {tag} with {WORKFLOW} "
                         f"or wait until GitHub answers, then {rerun}")
