"""Select the merge queue that guards the default branch and land one pull request through ao-land-queue."""

from pathlib import Path
import re

from .repo_policy import _parse_fields
from .repo_versions import git_output, is_ancestor, release_cut

NATIVE_QUEUE = "native"
LAND_QUEUE = "ao-land-queue"
LAND_CLI = "engine/tooling/land-queue/cli.ts"
LAND_LABELS = {"land", "land-urgent"}
LAND_COMMAND = re.compile(re.escape(LAND_CLI) + r"\s+enqueue\b")
HEAD_MARKER = re.compile(r"<!--\s*ao-land-head\b.*?(?:-->|\Z)", re.S)
HIDDEN_MARKDOWN = re.compile(
    r"^ {0,3}(`{3,}|~{3,}).*?(?:^ {0,3}\1[`~]*[ \t]*$|\Z)|(?P<code>`[^`\n]+`)|<!--.*?-->", re.M | re.S)
POLICY_FILES = (".agents/orchestration.md", "AGENTS.md")
LAND_FIELDS = """body labels(first:100) { nodes { name } }
      comments(last:20) { nodes { body author { __typename } } }"""


class LandQueueEjected(ValueError):
    """The pull request left ao-land-queue without landing."""


def land_queue_declared(root, run, branch):
    """True when a policy file on the fetched default branch declares `- Land:` with the ao-land-queue enqueue command."""
    ref = f"refs/remotes/origin/{branch}"
    for path in git_output(root, run, "ls-tree", "--name-only", ref, "--", *POLICY_FILES).splitlines():
        text = HIDDEN_MARKDOWN.sub(lambda match: match["code"] or "", git_output(root, run, "show", f"{ref}:{path}"))
        fields, invalid = _parse_fields(text.splitlines())
        if "Land" in invalid and LAND_CLI in text:
            raise ValueError(f"ambiguous Land policy in {path}; action: declare `- Land:` once")
        if LAND_COMMAND.search(fields.get("Land", "")):
            return True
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


def marked_to_land(pr, head):
    """True when the body has one head marker and it names this head, as the queue's own admission requires."""
    return HEAD_MARKER.findall(pr["body"] or "") == [f"<!-- ao-land-head: {head} -->"]


def admitted_to_land(pr, active):
    """An admission this clone saved, or another clone's marker unless its ejection was already reported."""
    return active.get("land_admitted") == active["sha"] or (
        marked_to_land(pr, active["sha"]) and not active.get("acknowledged_reason"))


def queue_detail(pr):
    """The latest failure the queue's bot reported, on one line; other authors are ignored."""
    for comment in reversed(pr["comments"]["nodes"]):
        if not isinstance(comment, dict):
            continue
        if (comment["author"] or {}).get("__typename") == "Bot" and "<!-- ao-land-failure:" in comment["body"]:
            return ": " + " ".join(re.sub(r"<!--|-->", " ", comment["body"]).split())[:300]
    return ""


def enqueue_command(root, state, active):
    """The CLI call, bound to the pull request's repository whatever GITHUB_REPOSITORY the caller inherited."""
    return ["env", f"GITHUB_REPOSITORY={state['repo']}", engine_node(root), LAND_CLI, "enqueue",
            active["url"].rsplit("/", 1)[1], "--head", active["sha"]]


def land_queue_step(root, run, state, pr, active, admitted):
    """Advance one poll of an unclosed pull request; return its status.

    A land label with this head's marker is queued. The queue may drop the labels before GitHub reports the merge, so
    a head already on the default branch counts as landed. Otherwise an admitted pull request without a land label
    raises LandQueueEjected, and any other one is enqueued.
    """
    from .repo_release import fetch_release_base

    url, head = active["url"], active["sha"]
    labelled = labelled_to_land(pr)
    if labelled and marked_to_land(pr, head):
        return f"queued in {LAND_QUEUE}"
    if pr["state"] == "MERGED" or is_ancestor(root, run, head, fetch_release_base(root, run, state["branch"])):
        return "landed; awaiting GitHub's merge status"
    if admitted and not labelled:
        raise LandQueueEjected(f"{url} was ejected from {LAND_QUEUE} at {head}{queue_detail(pr)}")
    rc, output = run(enqueue_command(root, state, active), root)
    if rc:
        raise ValueError(f"{LAND_CLI} enqueue failed for {url} (exit {rc}): {output.strip()[:300]}")
    return f"queued in {LAND_QUEUE}"


def land_queue_status(root, run, state, pr, active, out):
    """Admit or watch the release PR in ao-land-queue; None after reporting an ejection.

    The caller marks a queued PR with a `mergeQueueEntry`, which keeps it from being recut or replaced.
    """
    from .repo_release import save_queue_release

    sha, url = active["sha"], active["url"]
    try:
        status = land_queue_step(root, run, state, pr, active, admitted_to_land(pr, active))
    except LandQueueEjected as exc:
        active.pop("land_admitted", None)
        active["acknowledged_reason"] = "FAILED_CHECKS"
        save_queue_release(root, run, active)
        out(f"error: release PR {exc}; action: fix the cause, then rerun {state['resume']} to re-enqueue {url}")
        return None
    if active.get("land_admitted") != sha:
        active["land_admitted"] = sha
        active.pop("acknowledged_reason", None)
        save_queue_release(root, run, active)
    return status


def adopt_queued_release(root, run, state, active, base):
    """Give a new attempt the cut of the release PR that ao-land-queue already holds, after the base moved past it."""
    from .repo_release import find_open_release_pr, release_pr_status, save_queue_release
    from .repo_release_plan import release_branch_sha

    if state["queue"] != LAND_QUEUE or state.get("cut") or not (sha := release_branch_sha(root, run, state)):
        return
    cut = release_cut(root, run, sha)
    if not cut or cut == active["cut"] or not is_ancestor(root, run, cut, base):
        return
    if url := find_open_release_pr(root, run, state, active["target"]):
        pr = release_pr_status(root, run, state, {**active, "url": url, "sha": sha})
        if labelled_to_land(pr) and marked_to_land(pr, sha):
            active["cut"] = cut
            save_queue_release(root, run, active)
