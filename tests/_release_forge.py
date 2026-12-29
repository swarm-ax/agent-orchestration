"""Simulate the GitHub answers a queued release needs when a test does not script its own."""

import json
from urllib.parse import parse_qs, urlsplit

from tests.test_repo import git, repo

RULES = ["gh", "api", "repos/acme/widgets/rules/branches/trunk", "--paginate", "--slurp"]
NATIVE_RULES = 0, json.dumps([[{"type": "merge_queue", "parameters": {"merge_method": "SQUASH"}}]])


PULLS = "repos/acme/widgets/pulls"
RATE_LIMITED = 1, "gh: API rate limit already exceeded for user ID 1. (RATE_LIMIT)"
TEST_MERGE = "f" * 40


def lists_pulls(argv):
    return argv[:2] == ["gh", "api"] and argv[2].startswith(PULLS + "?")


def rest_pull(number, pr):
    """The REST form of a pull request kept in GraphQL form; an open one reports its test merge as `merge_commit_sha`."""
    merged = pr["state"] == "MERGED"
    commit = (pr["mergeCommit"] or {}).get("oid") if merged else TEST_MERGE
    repository = {"full_name": "fork/widgets" if pr["isCrossRepository"] else "Acme/Widgets"}
    return {
        "number": number, "html_url": f"https://github.com/acme/widgets/pull/{number}",
        "state": "open" if pr["state"] == "OPEN" else "closed", "merged": merged, "merge_commit_sha": commit,
        "head": {"sha": pr["headRefOid"], "ref": pr["headRefName"], "repo": repository},
        "base": {"ref": pr["baseRefName"]}, "mergeable_state": pr["mergeStateStatus"].lower(),
        "body": pr["body"] or None, "labels": [{"name": label["name"]} for label in pr["labels"]["nodes"]]}


def rest_answer(argv, prs):
    """Answer the REST reads of pull requests; None for any other command."""
    if argv[:2] != ["gh", "api"] or argv[2] == "graphql" or "/rules/" in argv[2]:
        return None
    url = urlsplit(argv[2])
    if url.path == PULLS:
        assert argv[3:] == ["--paginate", "--slurp"], argv
        query = {key: values[0] for key, values in parse_qs(url.query).items()}
        assert query["state"] == "open" and query["head"].startswith("acme:"), argv
        rows = [rest_pull(number, pr) for number, pr in prs.items()
                if pr["state"] == "OPEN" and pr["headRefName"] == query["head"].removeprefix("acme:")
                and pr["baseRefName"] == query["base"]]
        return 0, json.dumps([rows])
    if url.path.startswith(PULLS + "/"):
        assert argv[3:] == [], argv
        number = int(url.path.rsplit("/", 1)[1])
        return 0, json.dumps(rest_pull(number, prs[number]))
    number = int(url.path.split("/")[4])
    assert url.path == f"repos/acme/widgets/issues/{number}/comments" and argv[3:] == ["--paginate", "--slurp"], argv
    nodes = (prs[number]["comments"] or {"nodes": []})["nodes"]
    return 0, json.dumps([[{"body": node["body"], "user": {"type": node["author"]["__typename"]}} for node in nodes]])


def waiting_queue(root, argv):
    """A native queue whose required checks stay pending; the PR is merged once trunk carries its release."""
    if argv[:3] == ["gh", "pr", "checks"]:
        return 8, "checks pending"
    if argv[:3] != ["gh", "api", "graphql"]:
        return None
    active = json.loads(git(root, "config", "--local", "--get", repo.repo_release.ACTIVE_RELEASE_KEY))
    landed = repo.repo_release.pending_release_commit(root, git(root, "rev-parse", "origin/trunk").strip(), repo.sh)
    merged = landed[0] if landed and landed[1] == active["version"] else None
    return 0, json.dumps({"data": {"repository": {"pullRequest": {
        "id": "PR", "state": "MERGED" if merged else "OPEN", "headRefOid": active["sha"],
        "headRefName": active["target"], "baseRefName": "trunk", "isCrossRepository": False,
        "mergeStateStatus": "BLOCKED", "mergeCommit": {"oid": merged} if merged else None,
        "mergeQueueEntry": None, "timelineItems": {"nodes": []}}}}})
