"""Select the merge queue that GitHub's live rules enforce and land one pull request through ao-land-queue."""

import json
from pathlib import Path
import re
import shlex
from urllib.parse import quote

from .repo_common import sh
from .repo_versions import is_ancestor

NATIVE_QUEUE = "native"
LAND_QUEUE = "ao-land-queue"
LAND_CLI = "engine/tooling/land-queue/cli.ts"
LAND_CHECKS = {("ao-land-verified", 15368), ("ao-land-certified", 6437517)}
LAND_LABELS = {"land", "land-urgent"}
HEAD_MARKER = re.compile(r"<!--\s*ao-land-head\b.*?(?:-->|\Z)", re.S)
LAND_QUERY = """query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) {
  pullRequest(number:$number) { body labels(first:100) { nodes { name } }
    comments(last:100) { nodes { body author { __typename } } } } } }"""


class LandQueueEjected(ValueError):
    """The pull request left ao-land-queue without landing."""


def _required_checks(rule):
    """The (context, integration_id) pairs of a rule; an id that is not an integer becomes None."""
    if not isinstance(rule, dict) or not isinstance(rule.get("type"), str):
        raise ValueError("malformed rule")
    if rule["type"] != "required_status_checks":
        return set()
    parameters = rule.get("parameters")
    checks = parameters.get("required_status_checks") if isinstance(parameters, dict) else None
    if not isinstance(checks, list) or not all(
            isinstance(check, dict) and isinstance(check.get("context"), str) for check in checks):
        raise ValueError("malformed required_status_checks rule")
    ids = ((check["context"], check.get("integration_id")) for check in checks)
    return {(context, value if type(value) is int else None) for context, value in ids}


def select_queue(root, run, repo, branch):
    """The queue that GitHub's live rules enforce on `branch`, native first; anything unclear fails closed."""
    if not re.fullmatch(r"(?!\.{1,2}/)[A-Za-z0-9_.-]+/(?!\.{1,2}\Z)[A-Za-z0-9_.-]+", repo):
        raise ValueError(f"invalid GitHub repository {repo!r}; action: set origin to github.com/<owner>/<repo>")
    command = ["gh", "api", f"repos/{repo}/rules/branches/{quote(branch, safe='')}", "--paginate", "--slurp"]
    try:
        rc, output = run(command, root)
        if rc:
            raise ValueError(f"gh api exit {rc}: {output.strip()[:300]}")
        pages = json.loads(output)
        if not isinstance(pages, list) or not all(isinstance(page, list) and page for page in pages):
            raise ValueError("expected a list of non-empty rule pages")
        rules = [rule for page in pages for rule in page]
        checks = set().union(*map(_required_checks, rules))
        if any(rule["type"] == "merge_queue" for rule in rules):
            return NATIVE_QUEUE
        if LAND_CHECKS <= checks:
            return LAND_QUEUE
        missing = ", ".join(f"{context} from app {app}" for context, app in sorted(LAND_CHECKS - checks))
        raise ValueError(f"no merge_queue rule, and missing required checks: {missing}")
    except ValueError as exc:
        raise ValueError(f"cannot select the merge queue of {repo} {branch}: {exc}; "
                         f"action: inspect with {shlex.join(command)}, fix the branch rules, then retry") from exc


def engine_node(root):
    """The engine's pinned Node when installed, else the one on PATH."""
    node = Path(root, "engine/node_modules/.bin/node")
    return str(node) if node.is_file() else "node"


def land_fields(root, run, state, url):
    """The body, labels and comments that ao-land-queue keeps its state in."""
    from .repo_release import release_graphql

    owner, name, number = *state["repo"].split("/"), int(url.rsplit("/", 1)[1])
    pr = release_graphql(root, run, LAND_QUERY, owner=owner, name=name, number=number)["repository"]["pullRequest"]
    if not isinstance(pr, dict):
        raise ValueError(f"GitHub cannot find pull request {url}; action: retry the release")
    return pr


def _nodes(pr, field):
    """The nodes of a connection, or None when GitHub left it null; any other shape fails closed."""
    value = pr.get(field) if isinstance(pr, dict) else pr
    nodes = value.get("nodes") if isinstance(value, dict) else value
    if not isinstance(pr, dict) or nodes is not None and not (isinstance(value, dict) and isinstance(nodes, list)):
        raise ValueError(f"GitHub returned malformed pull request {field}; action: retry the release")
    return nodes


def labelled_to_land(pr):
    labels = _nodes(pr, "labels")
    if labels is None or not all(isinstance(label, dict) and isinstance(label.get("name"), str) for label in labels):
        raise ValueError("GitHub returned malformed pull request labels; action: retry the release")
    return any(label["name"].lower() in LAND_LABELS for label in labels)


def marked_to_land(pr, head):
    """True when the body has one head marker and it names this head, as the queue's own admission requires."""
    return HEAD_MARKER.findall(pr["body"] or "") == [f"<!-- ao-land-head: {head} -->"]


def queue_detail(pr, number, head):
    """The latest failure the queue's bot reported for this pull request and head, on one line, or ""."""
    marker = re.compile(rf"<!--\s*ao-land-failure:\s*{number}:{re.escape(head)}:\S+\s*-->")
    for comment in reversed(_nodes(pr, "comments") or []):
        comment = comment if isinstance(comment, dict) else {}
        author, body = comment.get("author"), comment.get("body")
        if (isinstance(author, dict) and author.get("__typename") == "Bot"
                and isinstance(body, str) and marker.search(body)):
            return ": " + " ".join(re.sub(r"<!--|-->", " ", body).split())[:300]
    return ""


def land_queue_step(root, run, state, pr, active, admitted):
    """Advance one poll of an open pull request; return its status.

    The queue may drop the label before GitHub reports the merge, so a head already on the default branch has landed.
    Without a label, an admission seen by this process or a bot failure comment for this head means an ejection. A head
    marker alone does not: the CLI writes it before the label, so an interrupted call is repeated. GITHUB_REPOSITORY
    binds the CLI to this pull request, and it gets the network timeout that `run_release_command` gives only to gh and
    git.
    """
    from .repo_release import RELEASE_NETWORK_TIMEOUT, fetch_release_base, run_release_command

    url, head = active["url"], active["sha"]
    number = url.rsplit("/", 1)[1]
    labelled = labelled_to_land(pr)
    if labelled and marked_to_land(pr, head):
        return f"queued in {LAND_QUEUE}"
    if is_ancestor(root, run, head, fetch_release_base(root, run, state["branch"])):
        return "landed; awaiting GitHub's merge status"
    command = ["env", f"GITHUB_REPOSITORY={state['repo']}", engine_node(root), LAND_CLI, "enqueue", number,
               "--head", head]
    detail = queue_detail(pr, number, head)
    if not labelled and (admitted or detail):
        raise LandQueueEjected(f"{url} was ejected from {LAND_QUEUE} at {head}{detail}; "
                               f"action: fix the cause and run {shlex.join(command)}")
    rc, output = (sh(command, root, timeout=RELEASE_NETWORK_TIMEOUT) if run is run_release_command
                  else run(command, root))
    if rc:
        raise ValueError(f"{LAND_CLI} enqueue failed for {url} (exit {rc}): {output.strip()[:300]}")
    return f"queued in {LAND_QUEUE}"
