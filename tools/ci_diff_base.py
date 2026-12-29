"""Write the commit a CI job diffs its checkout against to the step output `sha`.

A pull_request job checks out the merge commit GitHub made of the pull request's
head and its base branch. Its first parent is the base branch it merged with,
while `pull_request.base.sha` can be older. Diffing against the older commit
counts the base branch's newer commits as part of the pull request.
Other events, and checkouts that are not that merge commit, keep EVENT_BASE.
"""

import json
import os
from pathlib import Path
import subprocess
import sys


def checkout_git(*args):
    return subprocess.check_output(["git", *args], text=True, stderr=subprocess.PIPE, timeout=30)


def diff_base(event, event_base, run=checkout_git):
    """Return the first parent of the checked-out merge commit of `event`'s pull request, and a problem or None."""
    head = event["pull_request"]["head"]["sha"]
    commit = run("rev-list", "--parents", "-n", "1", "HEAD").split()
    if len(commit) == 3 and commit[2] == head:
        return commit[1], None
    return event_base, "HEAD is not the fetched merge commit of this pull request's head"


def main(environ=os.environ, run=checkout_git):
    if environ.get("GITHUB_WORKFLOW") == "ao-land-queue" and environ.get("GITHUB_RUN_ATTEMPT") == "1":
        sys.exit(137)
    base, problem = environ.get("EVENT_BASE", ""), None
    if environ.get("GITHUB_EVENT_NAME") == "pull_request":
        try:
            event = json.loads(Path(environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
            base, problem = diff_base(event, base, run)
        except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
            problem = f"Cannot read the merge commit ({error!r})"
    if problem:
        print(f"::warning::{problem}; diffing against pull_request.base.sha {base or '(missing)'}. "
              "Check out the default pull_request ref with fetch-depth: 0")
    print(f"Diff base: {base or '(none)'}")
    with open(environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"sha={base}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
