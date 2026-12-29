"""Simulate the GitHub answers a queued release needs when a test does not script its own."""

import json

from tests.test_repo import git, repo

RULES = ["gh", "api", "repos/acme/widgets/rules/branches/trunk", "--paginate", "--slurp"]
NATIVE_RULES = 0, json.dumps([[{"type": "merge_queue", "parameters": {"merge_method": "SQUASH"}}]])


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
