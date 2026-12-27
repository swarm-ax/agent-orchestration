"""Plan and publish a repository release."""

import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import time
from .repo_replay_summary import DEFAULT_RELEASE_WAIT, queue_resume_command, replay_summary_section, replay_summary_steps
from .repo_release_notices import is_breaking_release, release_notice_lines, release_version_at
from .repo_release_recovery import (
    closed_release_message, manually_closed_release, refresh_release_base, release_replacement_needed,
)
from .repo_release_plan import (
    PINNED_CUT_TRAILER, ReleaseCutError, check_landed_drift, check_landed_pin, deferred_release_fragments, landed_cut, release_resume,
    plan_next_release, release_branch_sha, release_state,
    require_matching_cut, resolve_cut, skip_release_cut, validate_cut_version,
)
from .repo_release_weights import WEIGHTS_RUN_TRAILER, refresh_release_weights, release_weights_body
from .repo_checks import run_checks
from .repo_engine_release import EnginePending, preview_engine, publish_engine
from .repo_common import CHANGELOG_PATH, capped, load_repo_tool, sh
from .repo_golden import GOLDEN_DIR
from .repo_lock import file_lock
from .repo_versions import (
    RELEASE_CUT, RELEASE_WEIGHTS, SEMVER, changed_paths, commit_parents, git_files,
    git_fetch, git_output, is_ancestor, mechanical_release, release_base_compatible, release_cut, release_plan,
)


# ---------- release ----------
DEFAULT_RELEASE_PERF_RUNS = 3
RELEASE_NETWORK_TIMEOUT = 60
ACTIVE_RELEASE_KEY = "orchestration.activeRelease"
QUEUE_QUERY = """
query($owner:String!, $name:String!, $branch:String!) {
  repository(owner:$owner, name:$name) { mergeQueue(branch:$branch) { id } }
}
"""
QUEUE_PR_QUERY = """
query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      id state headRefOid headRefName baseRefName isCrossRepository
      mergeStateStatus mergeCommit { oid } mergeQueueEntry { id enqueuedAt }
      timelineItems(last:1, itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes { ... on RemovedFromMergeQueueEvent { reason createdAt } }
      }
    }
  }
}
"""
QUEUE_ENQUEUE = """
mutation($id:ID!, $head:GitObjectID!) {
  enqueuePullRequest(input:{pullRequestId:$id, expectedHeadOid:$head}) { mergeQueueEntry { id enqueuedAt } }
}
"""


class SavedQueueReleaseError(ValueError):
    """The saved attempt requires inspection or an explicit reset."""


def peeled_sha(ls_remote_out):
    """Commit sha a `git ls-remote --tags` listing points at (the peeled `^{}` line wins for annotated tags)."""
    sha = None
    for line in ls_remote_out.splitlines():
        parts = line.split()
        if len(parts) == 2:
            if parts[1].endswith("^{}"):
                return parts[0]
            sha = parts[0]
    return sha


def pending_release_commit(root, head, run):
    commit = git_output(root, run, "log", "-1", "--first-parent", "--format=%H", head, "--", CHANGELOG_PATH).strip()
    if not commit:
        return None
    rc, parent = run(["git", "rev-parse", "--verify", "--quiet", f"{commit}^1"], root)
    parent = parent.strip()
    if rc or not parent:
        return None
    changed = changed_paths(root, parent, commit, run)
    former = git_files(root, run, parent, "changes")
    remaining = git_files(root, run, commit, "changes")
    consumed = set(former) - set(remaining)
    plan = mechanical_release(root, parent, changed, run, commit, consumed=consumed)
    return (commit, plan[0]) if plan else None


def fetch_release_base(root, run, branch):
    remote_ref = f"refs/remotes/origin/{branch}"
    git_fetch(root, run, "--quiet", "origin", f"+refs/heads/{branch}:{remote_ref}")
    return git_output(root, run, "rev-parse", "--verify", "--quiet", remote_ref + "^{commit}").strip()


def remote_release_tag(root, run, tag):
    listing = git_output(root, run, "ls-remote", "--tags", "origin", f"refs/tags/{tag}", f"refs/tags/{tag}^{{}}")
    return peeled_sha(listing)


def release_tag_steps(root, run, state, head, allow_published=False, replay_summary_path=None):
    tag, repo = state["tag"], state["repo"]
    rc, local = run(["git", "rev-parse", "--verify", "--quiet", f"refs/tags/{tag}^{{commit}}"], root)
    local = local.strip() if rc == 0 else None
    remote = remote_release_tag(root, run, tag)
    for where, sha in (("locally", local), ("on origin", remote)):
        if sha and sha != head:
            target = f"HEAD {head[:7]}" if head else "the planned release commit"
            raise ValueError(f"tag {tag} exists {where} at {sha[:7]}, not at {target}")
    if remote:
        rc, text = run(["gh", "release", "view", tag, "--repo", repo], root)
        if rc == 0:
            if allow_published:
                return None
            raise ValueError(f"release {tag} already exists")
        if text.strip().lower() != "release not found":
            raise ValueError(f"cannot query GitHub releases: {text.strip() or 'no output'}")
    steps = []
    if not local:
        steps.append(["git", "tag", "-a", tag, "-m", "Release " + tag, head or "<release-commit>"])
    if not remote:
        steps.append(["git", "push", "--no-follow-tags", "origin", "refs/tags/" + tag])
    release = ["gh", "release", "create", tag, "--repo", repo, "--generate-notes", "--verify-tag"]
    if replay_summary_path is not None:
        release.extend(["--notes", replay_summary_section(replay_summary_path)])
    steps.append(release)
    return steps


def release_step(root, run, argv):
    rc, output = run(argv, root)
    if rc:
        details = output.strip().splitlines()
        raise ValueError(" ".join(argv) + " failed" + (": " + details[0] if details else ""))
    return output.strip()


def run_release_command(argv, root):
    network = (argv[0] == "gh" or "--record-weights-from-ci" in argv
               or argv[:2] in (["git", "fetch"], ["git", "ls-remote"], ["git", "push"]))
    return sh(argv, root, timeout=RELEASE_NETWORK_TIMEOUT if network else None)


def release_title(tag, cut):
    return f"Release {tag} (cut {cut})"


def publish_release_commit(root, run, state):
    version, replacements, fragments = state["plan"]
    head, target = state["head"], state["target"]
    target_ref = "refs/heads/" + target
    if state["mode"] == "pr":
        sha = release_branch_sha(root, run, state, fetch=True)
        if sha:
            # Retry after a successful push and a failed PR creation.
            if (state.get("cut") and commit_parents(root, run, sha) != [head]) or run(
                ["git", "merge-base", "--is-ancestor", head, sha], root
            )[0] or not mechanical_release(
                root, head, changed_paths(root, head, sha, run), run, sha
            ):
                error = SavedQueueReleaseError if state.get("queue") else ValueError
                raise error(f"origin/{target} differs from the planned release; reconcile that branch")
            state["release_sha"] = sha
            return sha
    with tempfile.TemporaryDirectory(prefix="ao-release-") as folder:
        checkout = os.path.join(folder, "checkout")
        git_output(root, run, "worktree", "add", "--detach", "--quiet", checkout, head)
        try:
            for path, text in replacements.items():
                file = Path(checkout, path)
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(text.encode("utf-8"))
            for fragment in fragments:
                Path(checkout, fragment).unlink()
            release_step(checkout, run, ["env", "GOLDEN_UPDATE=1", sys.executable, "-m", "unittest", "tests.test_golden"])
            expected = set(replacements).union(fragments)
            weights_run = refresh_release_weights(checkout, run, state) if state["mode"] == "pr" else None
            if weights_run:
                expected.add(RELEASE_WEIGHTS)
            git_output(checkout, run, "add", "--", *sorted(expected))
            untracked = git_output(checkout, run, "ls-files", "--others", "--exclude-standard", "--", GOLDEN_DIR)
            if untracked or changed_paths(checkout, head, None, run) != expected:
                raise ValueError("release changed unexpected paths; normalize golden snapshots")
            trailers = f"{RELEASE_CUT}: {head}" + (f"\n{WEIGHTS_RUN_TRAILER}: {weights_run}" if weights_run else "")
            if state.get("cut"):
                trailers += f"\n{PINNED_CUT_TRAILER}: yes"
            git_output(checkout, run, "commit", "-m", release_title("v" + version, head), "-m", trailers)
            sha = git_output(checkout, run, "rev-parse", "HEAD").strip()
            if run(["git", "merge-base", "--is-ancestor", head, sha], root)[0] or not mechanical_release(
                root, head, changed_paths(root, head, sha, run), run, sha
            ):
                raise ValueError("release output changed beyond the version fields, changelog and consumed fragments; normalize golden snapshots")
            git_output(checkout, run, "push", "--no-follow-tags", "origin", f"{sha}:{target_ref}")
        finally:
            git_output(root, run, "worktree", "remove", "--force", checkout)
    state["release_sha"] = sha
    return sha


def find_open_release_pr(root, run, state, target):
    return release_step(root, run, [
        "gh", "pr", "list", "--repo", state["repo"], "--head", target, "--base", state["branch"],
        "--state", "open", "--json", "url,isCrossRepository", "--jq", "[.[] | select(.isCrossRepository | not)][0].url // empty",
    ])


def open_release_pr(root, run, state):
    repo, target, tag = state["repo"], state["target"], state["tag"]
    existing = find_open_release_pr(root, run, state, target)
    weights = release_weights_body(root, run, state, state["release_sha"]) if not existing else ""
    return existing or release_step(root, run, ["gh", "pr", "create", "--repo", repo, "--head", target, "--base", state["branch"],
                                    "--title", release_title(tag, state["head"]), "--body",
                                    f"Mechanical release from pending change fragments.\n\n{RELEASE_CUT}: {state['head']}" + ("\n\n" + weights if weights else "")])


def release_graphql(root, run, query, **variables):
    args = ["gh", "api", "graphql", "--hostname", "github.com", "-f", f"query={query.strip()}"]
    for key, value in variables.items():
        args.extend(("-F" if isinstance(value, int) else "-f", f"{key}={value}"))
    response = json.loads(release_step(root, run, args))
    if response.get("errors"):
        raise ValueError(f"GitHub GraphQL: {response['errors'][0]['message']}")
    return response["data"]


def release_has_queue(root, run, state):
    owner, name = state["repo"].split("/")
    data = release_graphql(root, run, QUEUE_QUERY, owner=owner, name=name, branch=state["branch"])
    return data["repository"]["mergeQueue"] is not None


def release_pr_status(root, run, state, active, *, stop_on_close=False):
    owner, name = state["repo"].split("/")
    match = re.fullmatch(rf"https://github\.com/{re.escape(state['repo'])}/pull/([1-9]\d*)", active["url"], re.I)
    if not match:
        raise SavedQueueReleaseError("release PR URL does not belong to the target GitHub repository")
    data = release_graphql(root, run, QUEUE_PR_QUERY, owner=owner, name=name, number=int(match[1]))
    pr = data["repository"]["pullRequest"]
    if pr is None:
        raise SavedQueueReleaseError(f"GitHub cannot find the saved release PR {active['url']}")
    if stop_on_close and manually_closed_release(pr, active):
        return pr
    if pr["state"] == "OPEN" and not pr["isCrossRepository"] and pr["headRefName"] == state.get("reset_target"):
        state["reset_url"] = active["url"]
    if (pr["headRefOid"], pr["headRefName"], pr["baseRefName"], pr["isCrossRepository"]) != (
        active["sha"], active["target"], state["branch"], False
    ):
        raise SavedQueueReleaseError("release PR head or target changed; inspect the PR before resetting the saved attempt")
    return pr


def save_queue_release(root, run, active):
    git_output(root, run, "config", "--local", "--replace-all", ACTIVE_RELEASE_KEY, json.dumps(active))


def clear_queue_release(root, run):
    git_output(root, run, "config", "--local", "--unset-all", ACTIVE_RELEASE_KEY)


def read_queue_release(root, run, state):
    rc, text = run(["git", "config", "--local", "--get", ACTIVE_RELEASE_KEY], root)
    if rc == 1 and not text.strip():
        return None
    if rc:
        raise ValueError("cannot read the saved release in local Git configuration")
    try:
        active = json.loads(text)
        identity = active["repo"], active["branch"]
        version = active.get("version")
        if not isinstance(version, str) or not SEMVER.fullmatch(version) or not (active.get("cut") or active.get("merged")):
            raise ValueError("invalid release version or missing commit")
        if active.get("url") and not (active.get("sha") and active.get("target")):
            raise ValueError("missing release PR head or branch")
    except (ValueError, TypeError, KeyError) as exc:
        raise SavedQueueReleaseError("saved release is incomplete or unreadable") from exc
    if identity != (state["repo"], state["branch"]):
        raise SavedQueueReleaseError("saved release targets a different repository or default branch")
    return active


def start_queue_release(root, run, state, base, *, skipped=None):
    plan_next_release(root, run, state, base, release_version_at(root, run, base))
    if state["problems"]:
        raise ValueError("; ".join(state["problems"]))
    active = {key: state[key] for key in ("repo", "branch", "target", "version")}
    active["cut"] = base
    if state.get("cut"):
        active["pinned_cut"] = True
    if skipped:
        active["skipped"] = skipped
    save_queue_release(root, run, active)
    return active


def resume_queue_pr(root, run, state, active):
    cut = active["cut"]
    try:
        plan = release_plan(root, cut, run)
    except (ValueError, TypeError, KeyError) as exc:
        raise SavedQueueReleaseError(f"cannot verify the saved release cut: {exc}") from exc
    if not plan or plan[0] != active["version"] or active.get("target") != "release/v" + plan[0]:
        raise SavedQueueReleaseError("saved release does not match the mechanical release at its cut")
    state.update(head=cut, plan=plan, target=active["target"], tag="v" + plan[0])
    sha = publish_release_commit(root, run, state)
    if release_cut(root, run, sha) != cut or commit_parents(root, run, sha) != [cut]:
        raise SavedQueueReleaseError("release branch is missing its verified Release-Cut trailer")
    active.update(sha=sha, url=open_release_pr(root, run, state))
    save_queue_release(root, run, active)


def enqueue_ready_release(root, run, pr, url):
    status = pr["mergeStateStatus"]
    if status not in {"CLEAN", "HAS_HOOKS", "BEHIND", "UNSTABLE"}:
        return None
    rc, checks = run(["gh", "pr", "checks", url, "--required", "--json", "bucket"], root)
    if rc == 8:
        return None
    if rc:
        if not checks.strip().startswith(("no checks reported on", "no required checks reported on")):
            raise ValueError(f"cannot read required checks for {url}: {checks.strip()}")
        if status == "BEHIND":
            return None
    if not rc and any(check["bucket"] not in {"pass", "skipping"} for check in json.loads(checks)):
        return None
    try:
        result = release_graphql(root, run, QUEUE_ENQUEUE, id=pr["id"], head=pr["headRefOid"])
    except ValueError as exc:
        # GitHub reports a required check that has not started yet (for example a job that waits on shards) as
        # "Required status check ... is expected" (or, for several, "N of M required status checks are expected");
        # wait for them like a pending check instead of failing the release.
        if re.search(r"Required status check .+ is expected|\d+ of \d+ required status checks are expected", str(exc)):
            return None
        raise
    entry = result["enqueuePullRequest"]["mergeQueueEntry"]
    if not entry or not entry.get("id") or not entry.get("enqueuedAt"):
        raise ValueError("GitHub did not confirm release queue admission")
    return entry["enqueuedAt"]


def release_queue_removal(pr, active):
    """Read only a removal that followed this attempt's GitHub admission."""
    events = pr["timelineItems"]["nodes"]
    enqueued_at = active.get("enqueued_at")
    if events and enqueued_at and events[-1]["createdAt"] > max(enqueued_at, active.get("acknowledged_at", "")):
        return (events[-1]["reason"] or "unknown").upper()
    return None


def queue_release_needs_recut(root, run, pr, active, base, reason):
    if active["cut"] == base or not is_ancestor(root, run, active["cut"], base):
        return False
    reason = reason or ""
    if "CONFLICT" in reason or reason.startswith("BASE_") or pr["mergeStateStatus"] == "DIRTY":
        return True
    if reason != "FAILED_CHECKS" and pr["state"] != "CLOSED":
        return False
    _, _, fragments = release_plan(root, active["cut"], run)
    weights_changed = RELEASE_WEIGHTS in changed_paths(root, active["cut"], active["sha"], run)
    return not release_base_compatible(root, run, active["cut"], base, fragments, weights_changed=weights_changed)


def retire_queue_release(root, run, active, pr):
    if pr["state"] == "OPEN":
        release_step(root, run, ["gh", "pr", "close", active["url"]])
    elif pr["state"] != "CLOSED":
        raise ValueError("release PR changed state during recut; verify the PR before resuming")
    target = "refs/heads/" + active["target"]
    if peeled_sha(git_output(root, run, "ls-remote", "--heads", "origin", target)):
        git_output(root, run, "push", "--no-follow-tags", f"--force-with-lease={target}:{active['sha']}", "origin", f":{target}")


def publish_landed_release(root, run, state, version, sha, base, *, active=None, obsolete_pr=None):
    if not is_ancestor(root, run, sha, base) or pending_release_commit(root, sha, run) != (sha, version):
        raise ValueError("GitHub's merge commit does not verify as the release on the default branch")
    steps = release_tag_steps(root, run, {**state, "tag": "v" + version}, sha, allow_published=True, replay_summary_path=state.get("replay_summary_path")) or []
    if steps or (active and active.get("held")):
        check_landed_drift(root, run, state, version, sha, active=active, obsolete_pr=obsolete_pr)
    if steps:
        if not state.get("cut") and not os.environ.get("CI"):
            check_landed_pin(root, run, state, sha, f"v{version}")
        publish_engine(root, run, state, version, sha)
    for argv in steps:
        release_step(root, run, argv)
    return bool(steps)


def finish_queue_release(root, run, state, version, sha, base, out, full, *, active=None, obsolete_pr=None):
    if state.get("cut") and (cut := landed_cut(root, run, sha)) and cut != state["cut"]:
        raise ReleaseCutError(f"landed release {sha} does not match cut {state['cut']}; "
                              f"action: run git show {sha} to verify the landed release")
    publish_landed_release(root, run, state, version, sha, base, active=active, obsolete_pr=obsolete_pr)
    if active and (obsolete := active.get("obsolete")):
        obsolete_pr = release_pr_status(root, run, state, obsolete)
    action = f"update to origin/{state['branch']} before starting another release"
    if obsolete_pr and obsolete_pr["mergeQueueEntry"]:
        action = f"rerun {release_resume(state)} after {(active.get('obsolete') or active)['url']} leaves the queue"
    elif active:
        if obsolete_pr:
            retire_queue_release(root, run, active.get("obsolete") or active, obsolete_pr)
        clear_queue_release(root, run)
    breaking = is_breaking_release(root, run, state, version, commit=sha, competing=bool(obsolete_pr))
    for line in release_notice_lines(breaking=breaking):
        out(line)
    carried = deferred_release_fragments(root, run, sha)
    out(f"ok: released v{version}{carried}; action: {action}")
    return 0


def competing_release(root, run, active, base):
    cut = active["cut"]
    if base == cut:
        return None
    latest = pending_release_commit(root, base, run)
    return latest if latest and cut != latest[0] and is_ancestor(root, run, cut, latest[0]) else None


def queue_admission_status(root, run, pr, active, reason, resume, out):
    entry = pr["mergeQueueEntry"]
    if entry:
        timestamp = entry["enqueuedAt"]
        if timestamp <= active.get("acknowledged_at", ""):
            return "awaiting queue status"
        if timestamp > active.get("enqueued_at", ""):
            active["enqueued_at"] = timestamp
            save_queue_release(root, run, active)
        return "queued"
    if reason:
        if reason != "FAILED_CHECKS" or active.get("retried"):
            active["acknowledged_at"] = pr["timelineItems"]["nodes"][-1]["createdAt"]
            active["acknowledged_reason"] = reason
            active.pop("enqueued_at")
            save_queue_release(root, run, active)
            url = active["url"]
            out(f"error: release PR {url} was removed from the merge queue ({reason.lower()}); "
                f"action: fix the cause, then rerun {resume} to re-enqueue {url}")
            return None
        active.pop("enqueued_at")
        active["retried"] = True
        save_queue_release(root, run, active)
    if active.get("enqueued_at"):
        return "awaiting queue status"
    if timestamp := enqueue_ready_release(root, run, pr, active["url"]):
        active["enqueued_at"] = timestamp
        active.pop("acknowledged_reason", None)
        save_queue_release(root, run, active)
        return "queued"
    return "waiting for required checks or queue admission"


def queued_release(root, run, state, wait_seconds, out, full):
    deadline = state["deadline"] = time.monotonic() + wait_seconds
    base = fetch_release_base(root, run, state["branch"])
    state["reset_base"] = base
    active = read_queue_release(root, run, state)
    if (skip := state.get("skip_landed")) is not None:
        cut = skip_release_cut(root, run, state, base, skip)
        if active and active.get("skipped") != skip and (not active.get("held") or active["merged"] != skip):
            raise SavedQueueReleaseError("saved release differs from the requested skip")
        if not active or active.get("held"):
            state["cut"] = cut
            active = start_queue_release(root, run, state, cut, skipped=skip)
    if active and active.get("skipped") and active.get("pinned_cut") and not state.get("cut"):
        state["cut"] = active["cut"]
    if active and active.get("held"):
        state["held_release"] = True
        if pending_release_commit(root, base, run) != (active["merged"], active["version"]):
            reset = queue_reset_commands(root, run, state, stale=True)
            raise ReleaseCutError(f"saved landed release {active['merged']} is stale; action: run {reset}")
        require_matching_cut(root, state, active["cut"], pinned=False)
        if active.get("pinned_cut"):
            state["cut"] = active["cut"]
        return finish_queue_release(root, run, state, active["version"], active["merged"], base, out, full, active=active)
    if state.get("accept_landed") is not None:
        raise ReleaseCutError(f"--accept-landed requires a saved drift hold; action: rerun {state['resume']}")
    if active:
        require_matching_cut(root, state, active.get("cut"), pinned=active.get("pinned_cut"))
    if (cut := state.get("cut")) and not (active and active.get("skipped")):
        resolve_cut(root, run, state["branch"], base, cut)
        if base != state["origin"]:
            validate_cut_version(root, run, state, base, pending_release_commit(root, base, run))
    replaced = seen_open = False
    while True:
        if not active:
            committed = pending_release_commit(root, base, run)
            if committed:
                sha, version = committed
                if cut:
                    if landed_cut(root, run, sha) == cut:
                        return finish_queue_release(root, run, state, version, sha, base, out, full)
                elif (
                    (not replaced and not is_ancestor(root, run, sha, state["head"]))
                    or release_tag_steps(root, run, {**state, "tag": "v" + version}, sha, allow_published=True)
                ):
                    return finish_queue_release(root, run, state, version, sha, base, out, full)
            active = start_queue_release(root, run, state, state.get("cut") or base)
        if "merged" in active:
            return finish_queue_release(root, run, state, active["version"], active["merged"], base, out, full, active=active)

        target = active.get("target")
        if target == f"release/v{active['version']}":
            state.update(reset_target=target, reset_url=None)
        if "url" not in active:
            if winner := competing_release(root, run, active, base):
                sha, version = winner
                return finish_queue_release(root, run, state, version, sha, base, out, full, active=active)
            resume_queue_pr(root, run, state, active)
            seen_open = True
        stop_on_close = replaced or seen_open
        pr = release_pr_status(root, run, state, active, stop_on_close=stop_on_close)
        url = active["url"]
        if stop_on_close and manually_closed_release(pr, active):
            if active.pop("enqueued_at", None):
                save_queue_release(root, run, active)
            out(closed_release_message(url, state["retry"], replaced=replaced))
            return 0
        seen_open = seen_open or pr["state"] == "OPEN"
        if pr["state"] == "MERGED":
            base = fetch_release_base(root, run, state["branch"])
            return finish_queue_release(
                root, run, state, active["version"], pr["mergeCommit"]["oid"], base, out, full, active=active
            )

        reason = release_queue_removal(pr, active) if not pr["mergeQueueEntry"] else None
        recut_reason = reason or active.get("acknowledged_reason")
        base, reconsider, checks_failed = refresh_release_base(
            root, run, state["branch"], pr, active, base, recut_reason, url, fetch_release_base
        )
        if winner := competing_release(root, run, active, base):
            sha, version = winner
            return finish_queue_release(root, run, state, version, sha, base, out, full, active=active, obsolete_pr=pr)
        if active.get("skipped") and not state.get("queue"):
            out(f"ok: release PR {url}; action: after it lands, rerun {state['retry']}")
            return 0
        replace, recut = release_replacement_needed(
            root, run, pr, active, base, recut_reason, reconsider, checks_failed, url, queue_release_needs_recut
        )
        if replace:
            if state.get("cut") and pr["mergeStateStatus"] == "DIRTY" and active.get("restacked") == base:
                reset = queue_reset_commands(root, run, state)
                raise ReleaseCutError(f"release PR {url} still conflicts with {base} after replacing cut {active['cut']}; "
                                      f"action: run {reset} to abandon this attempt")
            if replaced and time.monotonic() >= deadline:
                out(f"ok: release PR {url} needs replacement; action: rerun {state['retry']} to resume")
                return 0
            active = replace_queue_release(root, run, active, pr, recut=recut, base=base,
                                           pinned=bool(state.get("cut")))
            replaced = True
            continue

        status = queue_admission_status(root, run, pr, active, reason, state["retry"], out)
        if status is None:
            return 1
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            out(f"ok: release PR {url} ({status}); action: rerun {state['retry']} to resume")
            return 0
        time.sleep(min(10, remaining))


def replace_queue_release(root, run, active, pr, *, recut, base=None, pinned=False):
    if recut:
        active["recut"] = True
        save_queue_release(root, run, active)
        retire_queue_release(root, run, active, pr)
        if pinned:
            return save_replacement(root, run, active, base, pinned)
        clear_queue_release(root, run)
        return None
    if pr["state"] == "OPEN":
        release_step(root, run, ["gh", "pr", "close", active["url"]])
    return save_replacement(root, run, active, base, pinned)


def save_replacement(root, run, active, base, pinned):
    restacked = {"restacked": base} if base else {}
    if active.get("skipped"):
        restacked["skipped"] = active["skipped"]
    active = {key: active[key] for key in ("repo", "branch", "version", "cut", "target")} | restacked
    if pinned:
        active["pinned_cut"] = True
    save_queue_release(root, run, active)
    return active


def release_performance_lines(root, state, run, perf_runs):
    perf = load_repo_tool("performance")
    title = "Performance delta vs previous release"
    try:
        candidate = state.get("candidate_commit")
        previous = state.get("previous_release")
        if previous is None:
            tag = git_output(root, run, "describe", "--first-parent", "--tags", "--abbrev=0",
                             "--match", "v[0-9]*.[0-9]*.[0-9]*", f"{candidate}^1").strip()
            commit = remote_release_tag(root, run, tag)
            if not commit:
                raise ValueError(f"previous release tag {tag} is missing on origin")
        else:
            tag, commit = previous
        title = f"Performance delta vs {tag}"
        if not Path(root, perf.ENTRY).is_file():
            raise ValueError("the checkout has no Python CLI")
        measured, baseline = perf.measure_against(Path(root), perf_runs, commit, candidate_commit=candidate)
        return [title, *perf.release_delta_rows(measured, baseline)]
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        return [f"{title} (unavailable): {str(exc).splitlines()[0]}"]


def publish_default_release_before_reset(root, run, state, out):
    try:
        base = fetch_release_base(root, run, state["branch"])
        state["reset_base"] = base
        if committed := pending_release_commit(root, base, run):
            sha, version = committed
            if publish_landed_release(root, run, {**state, "recovering": True}, version, sha, base):
                return f"; released v{version}{deferred_release_fragments(root, run, sha)}"
    except (OSError, ValueError) as exc:
        out(f"error: release: could not publish the latest merged release: {exc}")
    return ""


def publish_queued_release(root, run, state, wait_seconds, out, full):
    resume = release_resume(state)
    published = ""
    try:
        git_dir = git_output(root, run, "rev-parse", "--path-format=absolute", "--git-common-dir").strip()
        with file_lock(Path(git_dir, "orchestration-release.lock"), blocking=False) as acquired:
            if acquired:
                try:
                    return queued_release(root, run, state, wait_seconds, out, full)
                except SavedQueueReleaseError:
                    if not state.get("cut") and not state.get("held_release") and state.get("skip_landed") is None:
                        published = publish_default_release_before_reset(root, run, state, out)
                    raise
        out(f"ok: release publication already running in this clone; action: rerun {resume} to resume after it exits")
        return 0
    except EnginePending as exc:
        out(f"ok: {exc}; action: rerun {resume} to resume")
        return 0
    except ReleaseCutError as exc:
        out(f"error: release: {exc}")
        return 1
    except (OSError, ValueError, TypeError, KeyError) as exc:
        out(f"error: release: {exc}")
        action = state.get("action", "fix the cause above")
        if isinstance(exc, SavedQueueReleaseError):
            try:
                action = "run " + queue_reset_commands(root, run, state)
            except (OSError, ValueError) as cleanup:
                out(f"error: release: could not verify cleanup commands: {cleanup}")
                action = "restore access to the release PR and branch"
        out(f"error: 1 problem(s){published}; action: {action}, then rerun {resume}")
        return 1


def queue_reset_commands(root, run, state, *, stale=False):
    git = ["git"]
    if os.path.abspath(root) != os.getcwd():
        git.extend(("-C", os.path.abspath(root)))
    commands = []
    target = None if stale else state.get("reset_target")
    if not stale and not target and (plan := release_plan(root, state["reset_base"], run)):
        target = "release/v" + plan[0]
    if target:
        if url := state.get("reset_url") or find_open_release_pr(root, run, state, target):
            commands.append(["gh", "pr", "close", url, "--delete-branch"])
        else:
            ref = "refs/heads/" + target
            if sha := peeled_sha(git_output(root, run, "ls-remote", "--heads", "origin", ref)):
                commands.append([*git, "push", "--no-follow-tags", f"--force-with-lease={ref}:{sha}", "origin", f":{ref}"])
    commands.append([*git, "config", "--local", "--unset-all", ACTIVE_RELEASE_KEY])
    return " && ".join(map(shlex.join, commands))


def cmd_release(root, publish, run=run_release_command, check_fn=run_checks, out=print, full=False, *,
                perf_runs=DEFAULT_RELEASE_PERF_RUNS, wait_seconds=DEFAULT_RELEASE_WAIT, replay_summary_path=None,
                cut=None, accept_landed=None, skip_landed=None):
    resume = queue_resume_command(root, wait_seconds, replay_summary_path)
    if accept_landed is not None and skip_landed is not None:
        out("error: --accept-landed and --skip-landed are mutually exclusive; action: pass only one")
        return 1
    if (accept_landed is not None or skip_landed is not None) and not publish:
        out(f"error: landed release options require --publish; action: rerun {resume}")
        return 1
    options = {key: value for key, value in (("cut", cut), ("skip_landed", skip_landed)) if value is not None}
    state = release_state(root, run, check_fn, publish=publish, resume=resume, **options)
    retry = resume
    if state.get("cut"):
        retry += f" --cut {state['cut']}"
    state.update(wait_seconds=wait_seconds, resume=resume, retry=retry, replay_summary_path=replay_summary_path,
                 out=out, accept_landed=accept_landed, skip_landed=skip_landed)
    for line in capped(["error: release: " + p for p in state["problems"]], full):
        out(line)
    if state["problems"]:
        if state.get("cut_error"):
            return 1
        action = state.get("action", "fix the problems above")
        retry = retry if publish else "python3 tools/repo.py release"
        if not publish and state.get("cut"):
            retry += f" --cut {state['cut']}"
        out(f"error: {len(state['problems'])} problem(s); action: {action}, then rerun {retry}")
        return 1
    for line in state["notes"]:
        out("note: " + line)
    if state.get("preview_hold"):
        out(f"error: publication would hold; action: review the landed release before running {resume}")
        return 1
    try:
        steps = replay_summary_steps(state["steps"], replay_summary_path)
    except (OSError, ValueError) as exc:
        out(f"error: invalid replay summary: {exc}")
        return 1
    if skip_landed is not None and state.get("mode") != "pr":
        out("error: --skip-landed requires release.mode=pr")
        return 1
    if state.get("queue") or state.get("held_release") or state.get("skip_attempt") or skip_landed is not None:
        return publish_queued_release(root, run, state, wait_seconds, out, full)
    if accept_landed is not None:
        out(f"error: --accept-landed requires a saved drift hold; action: rerun {resume}")
        return 1
    version = state["version"]
    out(f"{'publishing' if publish else 'dry run (pass --publish to run)'} release v{version}:")
    if not publish and state.get("cut"):
        cut, origin = state["cut"], state["origin"]
        later = git_output(root, run, "rev-list", "--count", f"{cut}..{origin}").strip()
        out(f"cut: {cut} (origin/{state['branch']} is {origin}, {later} commit(s) later stay unreleased)")
    if state["plan"]:
        count = len(state["plan"][2])
        out(f"  consume {count} fragment(s), regenerate golden snapshots, commit and push to {state['target']}")
        if state["mode"] == "pr":
            out(f"  open a release PR into {state['branch']}; tag and publish after it lands")
    for argv in steps:
        out("  " + " ".join(argv))
    if not publish:
        from .npm_publish import release_plan_line
        try:
            preview_engine(root, run, state, out)
        except (OSError, ValueError) as exc:
            out(f"error: release: {exc}; action: verify engine tags and pins, then rerun python3 tools/repo.py release")
            return 1
        out(release_plan_line(run, root, state.get("repo")))
        if perf_runs:
            for line in release_performance_lines(root, state, run, perf_runs):
                out(line)
        breaking = is_breaking_release(
            root, run, state, version,
            commit=state.get("candidate_commit") or state.get("head"),
        )
        for line in release_notice_lines(breaking=breaking) if steps else ():
            out(line)
        command = retry if state.get("cut") else "with --publish"
        out(f"ok: dry run v{version}; action: show the steps above to the user, then rerun {command} only under "
            "the owner's request or a recorded standing authorization that names releases")
        return 0

    published_sha = None
    try:
        if state["plan"]:
            sha = publish_release_commit(root, run, state)
            published_sha = sha
            if state["mode"] == "pr":
                url = open_release_pr(root, run, state)
                command = retry if state.get("cut") else "release --publish"
                out(f"ok: release PR {url}; action: after it lands, update to origin/{state['branch']} and rerun {command}")
                return 0
            steps = release_tag_steps(root, run, state, sha, replay_summary_path=replay_summary_path)
        if (sha := published_sha or state.get("candidate_commit")) and steps:
            check_landed_drift(root, run, state, version, sha)
            if not state.get("cut") and state["mode"] == "pr" and not os.environ.get("CI"):
                check_landed_pin(root, run, state, sha, f"v{version}")
        publish_engine(root, run, state, version, published_sha or state.get("candidate_commit") or state.get("head"))
        for argv in steps:
            release_step(root, run, argv)
    except EnginePending as exc:
        out(f"ok: {exc}; action: update to origin/{state['branch']}, then rerun {retry} to resume")
        return 0
    except ReleaseCutError as exc:
        out(f"error: release: {exc}")
        return 1
    except (OSError, ValueError) as exc:
        out(f"error: release: {exc}")
        command = retry if state.get("cut") else "release --publish"
        out(f"error: 1 problem(s); action: fix the cause above, sync with the remote default branch and rerun {command}")
        return 1
    breaking = is_breaking_release(
        root, run, state, version,
        commit=published_sha or state.get("candidate_commit") or state.get("head"),
    )
    for line in release_notice_lines(breaking=breaking):
        out(line)
    out(f"ok: released v{version}; action: update to origin/{state.get('branch', 'HEAD')} before starting another release")
    return 0
