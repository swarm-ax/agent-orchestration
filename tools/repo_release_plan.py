"""Plan a mechanical release and validate an explicitly pinned cut."""

import json
import os
import re
import shlex

from .repo_checks import run_checks
from .repo_common import Report, VERSIONS_PATH, sh
from .repo_release_notices import release_version_at
from .repo_replay_summary import DEFAULT_RELEASE_WAIT, queue_resume_command
from .repo_versions import (
    BUMP_LEVELS, changed_paths, check_versions, commit_parents, git_fetch, git_files, git_output, is_ancestor,
    parse_fragment, release_cut, release_plan,
)

GITHUB_REMOTE_RE = re.compile(r"github\.com[:/]([^/\s]+)/([^/\s]+?)(?:\.git)?/?$")
PINNED_CUT_TRAILER = "Release-Pinned-Cut"


def release_mode(cfg):
    settings = cfg.get("release", {})
    if not isinstance(settings, dict) or settings.get("mode", "pr") not in ("pr", "commit"):
        raise ValueError(f"set release.mode to pr or commit in {VERSIONS_PATH}")
    return settings.get("mode", "pr")


class ReleaseCutError(ValueError):
    """A cut cannot be used or would change an existing release attempt."""


def resolve_cut(root, run, branch, origin, cut):
    retry = f"python3 tools/repo.py release --cut $(git rev-parse origin/{shlex.quote(branch)})"
    if re.fullmatch(r"[0-9a-fA-F]{4,64}", cut):
        rc, resolved = run(["git", "rev-parse", "--verify", f"{cut}^{{commit}}"], root)
        if rc == 0:
            resolved = resolved.strip()
            if is_ancestor(root, run, resolved, origin):
                return resolved
            raise ReleaseCutError(f"{resolved} is not an ancestor of origin/{branch}; action: run {retry}")
    raise ReleaseCutError(f"cannot resolve cut {cut!r} to a commit; action: run {retry}")


def require_matching_cut(root, state, existing, *, pinned):
    requested = state.get("cut")
    if not os.environ.get("CI") and existing and requested != existing and (requested or pinned):
        resume = state.get("resume") or queue_resume_command(root, DEFAULT_RELEASE_WAIT)
        if (skip := state.get("skip_landed")) is not None:
            resume += f" --skip-landed {shlex.quote(skip)}"
        raise ReleaseCutError(f"existing release was cut from {existing}; action: run {resume} --cut {existing}")


def release_source(root, run, sha):
    parents = commit_parents(root, run, sha)
    return parents[1] if len(parents) == 2 else sha


def landed_cut(root, run, sha):
    return release_cut(root, run, release_source(root, run, sha))


def deferred_release_fragments(root, run, sha):
    cut = landed_cut(root, run, sha)
    if not cut:
        return ""
    added = git_files(root, run, sha, "changes").keys() - git_files(root, run, cut, "changes").keys()
    if not added:
        return ""
    bumps = [parse_fragment(path, git_output(root, run, "show", f"{sha}:{path}"))[0] for path in sorted(added)]
    return f"; {len(added)} fragment(s) landed ahead (max bump: {max(bumps, key=BUMP_LEVELS.index)})"


def shipped_release_path(path):
    """Include engine build and packaging inputs except tests, fixtures and READMEs."""
    if path == "engine" or path.startswith("engine/"):
        return not (path.endswith((".test.ts", "/README.md"))
                    or "fixtures" in path.split("/")[1:-1])
    return (path == "skills" or path.startswith(("skills/", "bin/", ".claude-plugin/", "tools/npm_"))
            or path in {".nvmrc", "LICENSE", "scripts/worktree-setup.sh",
                        ".github/workflows/engine-release.yml", ".github/workflows/native-engine.yml",
                        ".github/workflows/npm-publish.yml"})


def landed_release_drift(root, run, sha, out):
    """Report drift and return its range when it changes shipped inputs."""
    cut = landed_cut(root, run, sha)
    parent = f"{sha}^1"
    if not cut:
        out(f"release drift: missing release cut for {sha}")
        return cut, parent
    if not is_ancestor(root, run, cut, parent):
        raise ReleaseCutError(f"release cut {cut} is outside {parent}; action: inspect git show {sha}")
    commits = git_output(root, run, "rev-list", "--no-merges", f"{cut}..{parent}").splitlines()
    shipped = sorted(path for path in changed_paths(root, cut, parent, run) if shipped_release_path(path))
    if not commits and not shipped:
        return None
    kind = "shipped paths changed" if shipped else "non-shipped changes"
    out(f"release drift from {cut} ({len(commits)} non-merge commits, {kind}): {', '.join(commits)}")
    if shipped:
        out("shipped paths: " + ", ".join(map(repr, shipped)))
        return cut, parent
    return None


def release_resume(state):
    accepted = state.get("accept_landed")
    resume = state["retry"]
    return resume if accepted is None else f"{resume} --accept-landed {shlex.quote(accepted)}"


def check_landed_drift(root, run, state, version, sha, *, active=None, obsolete_pr=None):
    from .repo_release import save_queue_release

    drift = landed_release_drift(root, run, sha, state["out"])
    if drift is None or state.get("accept_landed") == sha:
        return
    cut, parent = drift
    if state.get("recovering"):
        raise ValueError(f"landed release {sha} requires drift review after resetting the saved attempt")
    if not (active and active.get("held")):
        pinned = state.get("cut") or pinned_release(root, run, release_source(root, run, sha))
        saved = dict(repo=state["repo"], branch=state["branch"], version=version, merged=sha, cut=cut or state.get("cut"),
                     held=True, pinned_cut=bool(pinned))
        if obsolete_pr:
            saved["obsolete"] = active
        save_queue_release(root, run, saved)
    reason = (f"--accept-landed must name the full landed SHA {sha}"
              if state.get("accept_landed") is not None else "release drift requires acceptance")
    inspect = f"{cut}..{parent}" if cut else f"the landed release {sha} (missing Release-Cut)"
    resume = state.get("resume") or queue_resume_command(
        root, state.get("wait_seconds", DEFAULT_RELEASE_WAIT), state.get("replay_summary_path")
    )
    raise ReleaseCutError(f"{reason}; action: inspect {inspect}. To accept, run {resume} --accept-landed {sha}. "
                          f"To skip, land a fix PR with a fragment, keep the landed release commit, "
                          f"then run {resume} --skip-landed {sha}")


def preview_landed_hold(root, run, state, sha):
    return landed_release_drift(root, run, sha, state["notes"].append) is not None


def skip_release_cut(root, run, state, origin, sha):
    from .repo_release import pending_release_commit, remote_release_tag

    pending = pending_release_commit(root, origin, run)
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or not pending or pending[0] != sha:
        raise ReleaseCutError("--skip-landed requires the full lowercase pending landed SHA; "
                              f"action: run {state['resume']} to identify it")
    for prefix in ("v", "engine-v"):
        if remote_release_tag(root, run, tag := prefix + pending[1]):
            raise ReleaseCutError(f"{tag} exists on origin; action: inspect the existing tag before publishing")
    cut = state.get("cut") or origin
    plan = release_plan(root, cut, run) if cut != sha and is_ancestor(root, run, sha, cut) else None
    if not plan or not (set(plan[2]) - git_files(root, run, sha, "changes").keys()):
        raise ReleaseCutError("skipping requires a descendant cut with a new pending fragment; "
                              f"action: land a fix PR with a fragment, then rerun {state['resume']} --skip-landed {sha}")
    return cut


def previous_published_release(root, run, head, version):
    from .repo_release import pending_release_commit, remote_release_tag

    while True:
        tag = f"v{version}"
        if previous := remote_release_tag(root, run, tag):
            return tag, previous
        landed = pending_release_commit(root, head, run)
        if not landed or landed[1] != version:
            return tag, None
        head = f"{landed[0]}^1"
        version = release_version_at(root, run, head)


def pinned_release(root, run, sha):
    return bool(git_output(root, run, "show", "-s", f"--format=%(trailers:key={PINNED_CUT_TRAILER},valueonly)", sha).strip())


def check_landed_pin(root, run, state, sha, tag):
    source = release_source(root, run, sha)
    if pinned_release(root, run, source):
        require_matching_cut(root, state, release_cut(root, run, source), pinned=True)
    release_branch_sha(root, run, {**state, "target": "release/" + tag})


def validate_cut_version(root, run, state, origin, committed):
    from .repo_release import release_tag_steps, remote_release_tag

    cut = state["cut"]
    cut_version = release_version_at(root, run, cut)
    current = release_version_at(root, run, origin)
    tag = f"v{current}"
    previous = remote_release_tag(root, run, tag)
    if committed and landed_cut(root, run, committed[0]) == cut:
        landed = committed[0]
        if not previous or (previous == landed and release_tag_steps(
            root, run, {**state, "tag": tag}, landed, allow_published=True
        )):
            tag = f"v{cut_version}"
            tag, previous = previous_published_release(root, run, cut, cut_version)
    if not previous:
        raise ReleaseCutError(f"current release tag {tag} is missing on origin; action: run python3 tools/repo.py release")
    if run(["git", "cat-file", "-e", f"{previous}^{{commit}}"], root)[0]:
        git_fetch(root, run, "--quiet", "--no-tags", "origin", f"refs/tags/{tag}")
    if cut == previous or not is_ancestor(root, run, previous, cut):
        raise ReleaseCutError(f"cut {cut} is not strictly newer than {tag} ({previous}); "
                              f"action: run git log {previous}..origin/{state['branch']} and retry --cut with a newer SHA")
    return cut_version


def release_state(root, run=sh, check_fn=run_checks, *, publish=False, cut=None, skip_landed=None, resume=None):
    """Plan the next release from a clean checkout of the remote default branch."""
    from .repo_release import fetch_release_base, pending_release_commit, read_queue_release, release_has_queue, release_tag_steps

    problems, notes = [], []
    state = {"repo": None, "steps": [], "notes": notes, "problems": problems, "plan": None,
             "resume": resume, "skip_landed": skip_landed}
    if cut is not None and os.environ.get("CI"):
        command = f"python3 tools/repo.py release --cut {shlex.quote(cut)}"
        state.update(problems=[f"--cut is available outside CI; action: run {command} locally"],
                     cut_error=True)
        return state
    report = Report()
    try:
        cfg, version = check_versions(root, report)
    except (OSError, UnicodeDecodeError) as exc:
        problems.append(f"cannot read a version file: {exc}")
        state["action"] = "restore read access and valid UTF-8"
        cfg, version = None, None
    if version is None:
        problems.append("versions are not in sync: " + "; ".join(report.errors or ["unreadable"]))
    rc, out = run(["git", "status", "--porcelain"], root)
    if rc or out.strip():
        problems.append("git status failed" if rc else "working tree is not clean")
    try:
        remote_head = git_output(root, run, "ls-remote", "--symref", "origin", "HEAD")
        match = re.search(r"(?m)^ref: refs/heads/([^\s]+)\tHEAD$", remote_head)
        if not match:
            raise ValueError("cannot discover the default branch from origin")
        branch = state["branch"] = match[1]
        origin = fetch_release_base(root, run, branch)
        head = git_output(root, run, "rev-parse", "HEAD").strip()
        state.update(head=head, origin=origin)
        if cfg is not None:
            state["mode"] = release_mode(cfg)
        url = git_output(root, run, "remote", "get-url", "origin")
        match = GITHUB_REMOTE_RE.search(url.strip())
        if match:
            state["repo"] = "%s/%s" % match.groups()
        else:
            problems.append("cannot derive owner/repo from the origin URL (gh needs --repo)")
        if cut is not None:
            origin_cfg = json.loads(git_output(root, run, "show", f"{origin}:{VERSIONS_PATH}"))
            if release_mode(origin_cfg) == "commit":
                raise ReleaseCutError("--cut requires release.mode=pr; action: run python3 tools/repo.py release without --cut")
            state.update(cut=resolve_cut(root, run, branch, origin, cut), origin=origin, mode="pr")
        try:
            read_active = publish or cut is not None or (state.get("mode") == "pr" and not os.environ.get("CI"))
            active = read_queue_release(root, run, state) if read_active and state["repo"] else None
        except (ValueError, OSError):
            if cut is not None:
                raise
            active = None
        held = bool(active and active.get("held"))
        state["held_release"] = publish and held
        state["skip_attempt"] = bool(publish and active and active.get("skipped"))
        queued = state["queue"] = (
            publish and (not held or skip_landed is not None) and state.get("mode") == "pr"
            and state["repo"] and release_has_queue(root, run, state)
        )
        if publish and active and not held and not state["skip_attempt"] and (
            cut is not None or (not queued and state.get("mode") == "pr")
        ):
            require_matching_cut(root, state, active.get("cut"), pinned=active.get("pinned_cut"))
        if head != origin and not ((held or queued or cut is not None or state["skip_attempt"] or skip_landed is not None)
                                   and is_ancestor(root, run, head, origin)):
            problems.append(f"HEAD is not origin/{branch} (pull first)")
        if head == origin:
            rc, out = run(["git", "rev-parse", "--abbrev-ref", "HEAD"], root)
            if rc == 0 and out.strip() != branch:
                notes.append(f"releasing from {out.strip() if out.strip() not in ('', 'HEAD') else 'detached HEAD'} at origin/{branch}")
    except ReleaseCutError as exc:
        return {**state, "problems": problems + [str(exc)], "cut_error": True}
    except (OSError, ValueError, KeyError, TypeError) as exc:
        problems.append(str(exc))
    try:
        checked = check_fn(root)
        if checked.errors:
            problems.extend(error for error in checked.errors if error.startswith("read: "))
            problems.append("check has %d error(s); run: python3 tools/repo.py check" % len(checked.errors))
    except (OSError, UnicodeDecodeError) as exc:
        problems.append(f"check could not read a file: {exc}")
        state["action"] = "restore read access and valid UTF-8"
    if problems or state["held_release"] or state["skip_attempt"] or skip_landed is not None or (state["queue"] and cut is None):
        return state

    try:
        if held and preview_landed_hold(root, run, state, active["merged"]):
            return {**state, "preview_hold": True}
        committed = pending_release_commit(root, origin if cut is not None else head, run)
        if cut is not None:
            head = state["cut"]
            version = validate_cut_version(root, run, state, origin, committed)
        if committed and (landed_cut(root, run, committed[0]) == head if cut is not None else committed[1] == version):
            state["version"] = committed[1]
            state["tag"] = "v" + committed[1]
            steps = release_tag_steps(root, run, state, committed[0], allow_published=True)
            if steps:
                if not publish and preview_landed_hold(root, run, state, committed[0]):
                    return {**state, "preview_hold": True}
                if not publish and active:
                    require_matching_cut(root, state, active.get("cut"), pinned=active.get("pinned_cut"))
                if not publish and cut is None and state["mode"] == "pr" and not os.environ.get("CI"):
                    check_landed_pin(root, run, state, committed[0], state["tag"])
                state.update(steps=steps, candidate_commit=committed[0])
                return state
        if not publish and active:
            require_matching_cut(root, state, active.get("cut"), pinned=active.get("pinned_cut"))
        plan_next_release(root, run, state, head, version)
    except ReleaseCutError as exc:
        return {**state, "problems": [str(exc)], "cut_error": True}
    except (OSError, ValueError) as exc:
        problems.append(str(exc))
    return state


def plan_next_release(root, run, state, head, version):
    from .repo_release import release_tag_steps

    plan = release_plan(root, head, run)
    if not plan:
        state["problems"].append("no pending change fragments or unpublished mechanical release")
        state["action"] = "merge a valid changes/<branch-slug>.md fragment into the default branch"
        return
    previous_tag, previous_commit = previous_published_release(root, run, head, version)
    if not previous_commit:
        state["problems"].append(f"current version v{version} has no tag on origin")
        state["action"] = f"tag the release commit for v{version} first"
        return
    state.update(head=head, plan=plan, version=plan[0], tag="v" + plan[0],
                 previous_release=(previous_tag, previous_commit))
    state["target"] = "release/" + state["tag"] if state["mode"] == "pr" else state["branch"]
    if state["mode"] == "pr" and not os.environ.get("CI"):
        check_pinned_branches(root, run, state, version)
        release_branch_sha(root, run, state)
    tag_steps = release_tag_steps(root, run, state, None)
    if state["mode"] == "commit":
        state["steps"] = tag_steps


def check_pinned_branches(root, run, state, version):
    major, minor, patch = map(int, version.split("."))
    versions = (f"{major}.{minor}.{patch + 1}", f"{major}.{minor + 1}.0", f"{major + 1}.0.0")
    refs = tuple(f"refs/heads/release/v{version}" for version in versions)
    listing = git_output(root, run, "ls-remote", "--heads", "origin", *refs)
    for line in listing.splitlines():
        sha, ref = line.split()
        if ref in refs and ref != "refs/heads/" + state["target"]:
            fetch_release_branch(root, run, sha, ref)
            if pinned_release(root, run, sha):
                require_matching_cut(root, state, release_cut(root, run, sha), pinned=True)


def fetch_release_branch(root, run, sha, ref, *, force=False):
    if force or run(["git", "cat-file", "-e", f"{sha}^{{commit}}"], root)[0]:
        git_fetch(root, run, "--quiet", "origin", ref)


def release_branch_sha(root, run, state, *, fetch=False):
    from .repo_release import peeled_sha

    ref = "refs/heads/" + state["target"]
    sha = peeled_sha(git_output(root, run, "ls-remote", "--heads", "origin", ref))
    if not sha:
        return None
    fetch_release_branch(root, run, sha, ref, force=fetch)
    if os.environ.get("CI"):
        return sha
    pinned = pinned_release(root, run, sha)
    if state.get("cut") or pinned:
        existing = release_cut(root, run, sha)
        if not existing:
            raise ReleaseCutError(f"origin/{state['target']} has no recorded cut; "
                                  f"action: run git fetch origin {ref} and inspect FETCH_HEAD")
        require_matching_cut(root, state, existing, pinned=pinned)
    return sha
