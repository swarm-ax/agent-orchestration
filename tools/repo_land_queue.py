"""Select the merge queue that GitHub's live rules enforce and land one pull request through ao-land-queue."""

import json
from pathlib import Path
import re
import shlex
from urllib.parse import quote

from .repo_common import VERSIONS_PATH
from .repo_github_rest import read_comments, read_pull
from .repo_versions import changed_paths, commit_parents, is_ancestor, mechanical_release, release_cut, release_plan

NATIVE_QUEUE = "native"
LAND_QUEUE = "ao-land-queue"
LAND_CLI = "engine/tooling/land-queue/cli.ts"
GITHUB_ACTIONS_APP_ID = 15368
DEFAULT_LAND_QUEUE_APP_ID = 6437517
LAND_LABELS = {"land", "land-urgent"}
HOLD_LABELS = {"hold", "parked", "on-hold", "do-not-merge"}
LANDED = "landed; awaiting GitHub's merge status"
CONFLICT = re.compile(r"\b(?:(?:main|base|merge)[ -]conflict|conflicts-with-base)\b", re.I)
HEAD_MARKER = re.compile(r"<!--\s*ao-land-head\b.*?(?:-->|\Z)", re.S)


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


def land_checks(root):
    """The checks ao-land-queue must own; release.land_queue_app_id names the GitHub App that certifies."""
    settings = json.loads(Path(root, VERSIONS_PATH).read_text(encoding="utf-8")).get("release", {})
    app = settings.get("land_queue_app_id", DEFAULT_LAND_QUEUE_APP_ID) if isinstance(settings, dict) else None
    if type(app) is not int or app <= 0:
        raise ValueError(f"invalid release.land_queue_app_id {app!r}; "
                         f"action: set it to the GitHub App's positive integer ID in {VERSIONS_PATH}, or remove it")
    return {("ao-land-verified", GITHUB_ACTIONS_APP_ID), ("ao-land-certified", app)}


def select_queue(root, run, repo, branch):
    """The queue that GitHub's live rules enforce on `branch`, native first; anything unclear fails closed."""
    if not re.fullmatch(r"(?!\.{1,2}/)[A-Za-z0-9_.-]+/(?!\.{1,2}\Z)[A-Za-z0-9_.-]+", repo):
        raise ValueError(f"invalid GitHub repository {repo!r}; action: set origin to github.com/<owner>/<repo>")
    required = land_checks(root)
    command = ["gh", "api", f"repos/{repo}/rules/branches/{quote(branch, safe='')}", "--paginate", "--slurp"]
    try:
        rc, output = run(command, root)
        if rc:
            raise ValueError(f"gh api exit {rc}: {output.strip()[:300]}")
        pages = json.loads(output)
        if pages == [[]]:
            raise ValueError("the branch has no rules: no merge_queue rule and no required checks")
        if not isinstance(pages, list) or not pages or not all(isinstance(page, list) and page for page in pages):
            raise ValueError("expected a list of non-empty rule pages")
        rules = [rule for page in pages for rule in page]
        checks = set().union(*map(_required_checks, rules))
        if any(rule["type"] == "merge_queue" for rule in rules):
            return NATIVE_QUEUE
        if required <= checks:
            return LAND_QUEUE
        missing = ", ".join(f"{context} from app {app}" for context, app in sorted(required - checks))
        raise ValueError(f"no merge_queue rule, and missing required checks: {missing}")
    except ValueError as exc:
        raise ValueError(f"cannot select the merge queue of {repo} {branch}: {exc}; "
                         f"action: inspect with {shlex.join(command)}, fix the branch rules, then retry") from exc


def engine_node(root):
    """The engine's pinned Node when installed, else the one on PATH."""
    node = Path(root, "engine/node_modules/.bin/node").absolute()
    return str(node) if node.is_file() else "node"


def read_land_pull(root, run, repo, number):
    """The pull request without GraphQL; one that ao-land-queue holds gets a `mergeQueueEntry`, as in the native queue."""
    pr = read_pull(root, run, repo, number)
    if pr and pr["state"] == "OPEN" and labelled_to_land(pr) and marked_to_land(pr, pr["headRefOid"]):
        pr["mergeQueueEntry"] = {"id": LAND_QUEUE}
    return pr


def read_land_comments(root, run, state, url, pr):
    """Add the comments, where the queue reports failures, unless the pull request is merged or still labelled."""
    if pr["state"] != "MERGED" and (pr["state"] == "CLOSED" or not labelled_to_land(pr)):
        pr["comments"] = {"nodes": read_comments(root, run, state["repo"], int(url.rsplit("/", 1)[1]))}


def poll_pull(root, run, state, active, **options):
    """Select the live queue, then read the pull request through the API that queue needs.

    Unclear rules stop only an open pull request: a finished one no longer depends on them.
    """
    from .repo_release import release_pr_status

    unclear = None
    try:
        state["queue"] = select_queue(root, run, state["repo"], state["branch"])
    except ValueError as exc:
        unclear = exc
    pr = release_pr_status(root, run, state, active, **options)
    if unclear and pr["state"] == "OPEN":
        raise unclear
    return pr


def _nodes(pr, field):
    """The nodes of a connection, or None when GitHub left it null; any other shape fails closed."""
    value = pr.get(field) if isinstance(pr, dict) else pr
    nodes = value.get("nodes") if isinstance(value, dict) else value
    if not isinstance(pr, dict) or nodes is not None and not (isinstance(value, dict) and isinstance(nodes, list)):
        raise ValueError(f"GitHub returned malformed pull request {field}; action: retry the release")
    return nodes


def _has_label(pr, names):
    labels = _nodes(pr, "labels")
    if labels is None or not all(isinstance(label, dict) and isinstance(label.get("name"), str) for label in labels):
        raise ValueError("GitHub returned malformed pull request labels; action: retry the release")
    return any(label["name"].lower() in names for label in labels)


def labelled_to_land(pr):
    return _has_label(pr, LAND_LABELS)


def on_hold(pr):
    """A person's hold: replacing the pull request would drop it."""
    return _has_label(pr, HOLD_LABELS)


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
    binds the CLI to this pull request.
    """
    from .repo_release import fetch_release_base

    url, head = active["url"], active["sha"]
    number = url.rsplit("/", 1)[1]
    labelled = labelled_to_land(pr)
    if labelled and marked_to_land(pr, head):
        return f"queued in {LAND_QUEUE}"
    if is_ancestor(root, run, head, fetch_release_base(root, run, state["branch"])):
        return LANDED
    command = ["env", f"GITHUB_REPOSITORY={state['repo']}", engine_node(root), LAND_CLI, "enqueue", number,
               "--head", head, "--mechanical-release"]
    detail = queue_detail(pr, number, head)
    if not labelled and (admitted or detail):
        raise LandQueueEjected(f"{url} was ejected from {LAND_QUEUE} at {head}{detail}; "
                               f"action: fix the cause and run {shlex.join(command)}")
    rc, output = run(command, root)
    if rc:
        raise ValueError(f"{LAND_CLI} enqueue failed for {url} (exit {rc}): {output.strip()[:300]}")
    return f"queued in {LAND_QUEUE}"


def adopt_release(root, run, state, active, base):
    """The open release PR of an attempt that never saved its URL here, for example one from another clone.

    A fragment that landed later can raise the planned bump, so without an explicit cut every next version counts, the
    planned one first. Everything is read before the single save, so a failed query leaves no wrong cut behind.
    """
    from . import repo_release as release
    from .repo_release_plan import next_versions, release_branch_sha

    if state["queue"] != LAND_QUEUE:
        return None
    pinned = state.get("cut")
    landed = release.pending_release_commit(root, base, run)
    if landed and not release.remote_release_tag(root, run, "v" + landed[1]):
        versions = [landed[1]]
    else:
        plan = release_plan(root, pinned or base, run)
        versions = [plan[0]] if plan else []
        if not pinned:
            versions += [v for v in next_versions(release.release_version_at(root, run, base)) if v not in versions]
    for version in versions:
        target = "release/v" + version
        sha = release_branch_sha(root, run, {**state, "target": target})
        cut = release_cut(root, run, sha) if sha else None
        if (not cut or pinned not in (None, cut) or commit_parents(root, run, sha) != [cut]
                or not is_ancestor(root, run, cut, base)):
            continue
        plan = mechanical_release(root, cut, changed_paths(root, cut, sha, run), run, sha)
        if not plan or plan[0] != version or not (url := release.find_open_release_pr(root, run, state, target)):
            continue
        active = {**(active or {}), "repo": state["repo"], "branch": state["branch"], "target": target,
                  "version": version, "cut": cut, "sha": sha, "url": url}
        if pinned:
            active["pinned_cut"] = True
        release.save_queue_release(root, run, active)
        return active
    return None


def observe_queue(root, run, state, active, pr, base):
    """Drop the other queue's saved state on one poll of the open release PR and return the base to compare with.

    ao-land-queue needs a fresh base each time, also on the first native poll after a cutover: the queue may already
    have pushed the release.
    """
    from .repo_release import fetch_release_base, save_queue_release

    queue = state["queue"]
    if queue == LAND_QUEUE or active.get("land_admitted"):
        base = fetch_release_base(root, run, state["branch"])
    stale = ("enqueued_at", "acknowledged_reason") if queue == LAND_QUEUE else ("land_admitted",)
    if [key for key in stale if active.pop(key, None)]:
        save_queue_release(root, run, active)
    if queue == LAND_QUEUE:
        read_land_comments(root, run, state, active["url"], pr)
    return base


def land_release_status(root, run, state, pr, active, base):
    """Advance the release PR in ao-land-queue; return its status and whether an ejection calls for a new cut."""
    from .repo_release import queue_release_needs_recut, save_queue_release

    try:
        status = land_queue_step(root, run, state, pr, active, bool(active.get("land_admitted")))
    except LandQueueEjected:
        detail = queue_detail(pr, active["url"].rsplit("/", 1)[1], active["sha"])
        reason = "CONFLICT" if CONFLICT.search(detail) else "FAILED_CHECKS"
        if on_hold(pr) or not queue_release_needs_recut(root, run, pr, active, base, reason):
            raise
        return None, True
    if not active.get("land_admitted"):
        active["land_admitted"] = True
        save_queue_release(root, run, active)
    return status, False
