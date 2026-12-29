"""Read pull requests through GitHub's REST API, whose quota is separate from GraphQL, and space the polls."""

import json
import re
from urllib.parse import urlencode

POLL_DELAYS = (10, 15, 22, 33, 50, 60)


class PollBackoff:
    """Waits that grow while polls observe the same thing and restart when it changes."""

    def __init__(self):
        self.observed, self.step = None, 0

    def delay(self, observed, remaining):
        """Seconds to wait after a poll that saw `observed`, never beyond the `remaining` budget."""
        self.step = min(self.step + 1, len(POLL_DELAYS) - 1) if observed == self.observed else 0
        self.observed = observed
        return max(0, min(POLL_DELAYS[self.step], remaining))


def _malformed(what):
    return ValueError(f"GitHub returned malformed {what}; action: retry the release")


def _rest_read(root, run, path, *flags):
    """The exit code and the decoded answer, or the error text when `gh` fails."""
    rc, output = run(["gh", "api", path, *flags], root)
    if rc:
        return rc, output
    try:
        return 0, json.loads(output)
    except ValueError as exc:
        raise _malformed(f"JSON for {path}") from exc


def _failed(path, rc, output):
    return ValueError(f"gh api {path} failed (exit {rc}): {output.strip()[:300]}")


def _rest_field(value, key, kind, what):
    """`value[key]` when it has exactly the expected type; anything else fails closed."""
    if not isinstance(value, dict) or type(value.get(key)) is not kind:
        raise _malformed(f"{what} {key}")
    return value[key]


def _rest_pages(root, run, path, what):
    """The entries of every page of a REST list."""
    rc, pages = _rest_read(root, run, path, "--paginate", "--slurp")
    if rc:
        raise _failed(path, rc, pages)
    if not isinstance(pages, list) or not pages or not all(isinstance(page, list) for page in pages):
        raise _malformed(f"{what} pages")
    return [entry for page in pages for entry in page]


def _is_cross_repository(head, repo):
    """True unless the head names this repository; GitHub reports a deleted fork as null."""
    return head.get("repo") is None or _rest_field(head["repo"], "full_name", str, "pull request head").lower() != repo.lower()


def open_pull_url(root, run, repo, branch, target):
    """The URL of the first open pull request from this repository's `target` to `branch`, or ""."""
    query = urlencode({"state": "open", "head": f"{repo.split('/')[0]}:{target}", "base": branch, "per_page": 100})
    found = ""
    for pr in _rest_pages(root, run, f"repos/{repo}/pulls?{query}", "pull request"):
        head, base = _rest_field(pr, "head", dict, "pull request"), _rest_field(pr, "base", dict, "pull request")
        refs = _rest_field(head, "ref", str, "pull request head"), _rest_field(base, "ref", str, "pull request base")
        if pr.get("state") != "open" or not _rest_field(pr, "html_url", str, "pull request"):
            raise _malformed("pull request list entry")
        if refs == (target, branch) and not _is_cross_repository(head, repo):
            found = found or pr["html_url"]
    return found


def read_pull(root, run, repo, number):
    """The pull request in the shape of the release's GraphQL query, or None when GitHub does not have it.

    `merge_commit_sha` is GitHub's test merge until the pull request merges, so only a merged one reports a commit.
    """
    path, what = f"repos/{repo}/pulls/{number}", "pull request"
    rc, pr = _rest_read(root, run, path)
    if rc:
        if "(HTTP 404)" in pr:
            return None
        raise _failed(path, rc, pr)
    if _rest_field(pr, "number", int, what) != number:
        raise _malformed("pull request number")
    state, merged = _rest_field(pr, "state", str, what), _rest_field(pr, "merged", bool, what)
    if state not in ("open", "closed") or merged and state == "open":
        raise _malformed("pull request state")
    commit, merge_state, body = pr.get("merge_commit_sha"), pr.get("mergeable_state"), pr.get("body")
    head, base = _rest_field(pr, "head", dict, what), _rest_field(pr, "base", dict, what)
    if not re.fullmatch("[0-9a-f]{40}", _rest_field(head, "sha", str, "pull request head")):
        raise _malformed("pull request head sha")
    if not isinstance(merge_state, (str, type(None))) or not isinstance(body, (str, type(None))):
        raise _malformed("pull request mergeable_state or body")
    landed = merged and isinstance(commit, str) and re.fullmatch("[0-9a-f]{40}", commit)
    return {
        "state": "OPEN" if state == "open" else "MERGED" if merged else "CLOSED",
        "headRefOid": head["sha"], "headRefName": _rest_field(head, "ref", str, "pull request head"),
        "baseRefName": _rest_field(base, "ref", str, "pull request base"),
        "isCrossRepository": _is_cross_repository(head, repo),
        "mergeStateStatus": (merge_state or "unknown").upper(),
        "mergeCommit": {"oid": commit} if landed else None,
        "body": body or "",
        "labels": {"nodes": [{"name": _rest_field(label, "name", str, "pull request label")}
                             for label in _rest_field(pr, "labels", list, what)]},
        "mergeQueueEntry": None, "timelineItems": {"nodes": []},
    }


def read_comments(root, run, repo, number):
    """Every comment of the pull request, as GraphQL nodes that tell bots from people."""
    nodes = []
    for entry in _rest_pages(root, run, f"repos/{repo}/issues/{number}/comments?per_page=100", "comment"):
        if not isinstance(entry, dict) or not {"body", "user"} <= entry.keys():
            raise _malformed("comment")
        body, user = entry["body"], entry["user"]
        if not isinstance(body, (str, type(None))):
            raise _malformed("comment body")
        author = None if user is None else {"__typename": _rest_field(user, "type", str, "comment user")}
        nodes.append({"body": body, "author": author})
    return nodes
