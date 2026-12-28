"""Select the merge queue that guards the default branch and land one pull request through ao-land-queue."""

from pathlib import Path
import re

from .repo_policy import _parse_fields
from .repo_versions import git_output, is_ancestor

NATIVE_QUEUE = "native"
LAND_QUEUE = "ao-land-queue"
LAND_CLI = "engine/tooling/land-queue/cli.ts"
LAND_LABELS = {"land", "land-urgent"}
POLICY_FILES = (".agents/orchestration.md", "AGENTS.md")
LAND_FIELDS = """body labels(first:100) { nodes { name } }
      comments(last:20) { nodes { body author { __typename } } }"""


class LandQueueEjected(ValueError):
    """The pull request left ao-land-queue without landing."""


def land_queue_declared(root, run, branch):
    """True when the fetched default branch declares `- Land:` with the ao-land-queue CLI in either policy file."""
    ref = f"refs/remotes/origin/{branch}"
    for path in git_output(root, run, "ls-tree", "--name-only", ref, "--", *POLICY_FILES).splitlines():
        text = git_output(root, run, "show", f"{ref}:{path}")
        fields, invalid = _parse_fields(text.splitlines())
        if LAND_CLI in fields.get("Land", ""):
            return True
        if "Land" in invalid and LAND_CLI in text:
            raise ValueError(f"ambiguous Land policy in {path}; action: declare `- Land:` once")
    return False


def select_queue(root, run, branch, native):
    """The active queue, native first; None keeps the caller's queue-less path."""
    if native:
        return NATIVE_QUEUE
    return LAND_QUEUE if land_queue_declared(root, run, branch) else None


def engine_node(root):
    """The engine's pinned Node when installed, else the one on PATH."""
    node = Path(root, "engine/node_modules/.bin/node")
    return str(node) if node.is_file() else "node"


def labelled_to_land(pr):
    return any(label["name"].lower() in LAND_LABELS for label in pr["labels"]["nodes"])


def queue_detail(pr):
    """The latest comment the queue's bot left, on one line; other authors are ignored."""
    for comment in reversed(pr["comments"]["nodes"]):
        if (comment["author"] or {}).get("__typename") == "Bot" and "<!-- ao-land-" in comment["body"]:
            return ": " + " ".join(re.sub(r"<!--|-->", " ", comment["body"]).split())[:300]
    return ""


def land_queue_step(root, run, state, pr, active, admitted):
    """Advance one poll of an open pull request; return its status.

    Enqueue it unless this attempt already did or the live labels and head marker show it queued, and raise
    LandQueueEjected once an admitted pull request has no land label. The queue may drop the labels before GitHub
    reports the merge, so a head already on the default branch counts as landed.
    """
    from .repo_release import fetch_release_base

    url, head = active["url"], active["sha"]
    if labelled_to_land(pr) and (admitted or f"<!-- ao-land-head: {head} -->" in (pr["body"] or "")):
        return f"queued in {LAND_QUEUE}"
    if admitted:
        if is_ancestor(root, run, head, fetch_release_base(root, run, state["branch"])):
            return "landed; awaiting GitHub's merge status"
        raise LandQueueEjected(f"{url} was ejected from {LAND_QUEUE} at {head}{queue_detail(pr)}")
    rc, output = run([engine_node(root), LAND_CLI, "enqueue", url.rsplit("/", 1)[1], "--head", head], root)
    if rc:
        raise ValueError(f"{LAND_CLI} enqueue failed for {url} (exit {rc}): {output.strip()[:300]}")
    return f"queued in {LAND_QUEUE}"
