"""Determine breaking-release status and format release notification lines."""

import json
import shlex
import subprocess

from .repo_common import VERSIONS_PATH, capped
from .repo_markdown import load_orch
from .repo_versions import SEMVER, find_version, git_output, parse_fragment


def release_version_at(root, run, head):
    entries = json.loads(git_output(root, run, "show", f"{head}:{VERSIONS_PATH}"))["files"]
    versions = set()
    for entry in entries:
        path = entry["file"]
        hit = find_version(git_output(root, run, "show", f"{head}:{path}"), entry["pattern"])
        if not hit or not SEMVER.fullmatch(hit[0]):
            raise ValueError(f"{path}: expected exactly one X.Y.Z version at {head}")
        versions.add(hit[0])
    if len(versions) != 1:
        raise ValueError(f"version files disagree at {head}")
    return versions.pop()


def _major_jump(target_version, previous_tag):
    if not (isinstance(target_version, str) and isinstance(previous_tag, str)):
        return None
    prev = previous_tag.strip().lstrip("v")
    if not (SEMVER.fullmatch(target_version) and SEMVER.fullmatch(prev)):
        return None
    return int(target_version.split(".")[0]) > int(prev.split(".")[0])


def _previous_tag_for_commit(root, run, commit):
    if not (run and isinstance(commit, str) and commit.strip()):
        return None
    try:
        return release_version_at(root, run, f"{commit}^1")
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return None


def _valid_previous_release(previous):
    return (isinstance(previous, (tuple, list)) and len(previous) >= 1
            and isinstance(previous[0], str) and bool(previous[0].strip()))


def _valid_plan_fragments(plan):
    if not (isinstance(plan, (tuple, list)) and len(plan) >= 3):
        return None
    fragments = plan[2]
    if not isinstance(fragments, (tuple, list)):
        return None
    return [path for path in fragments if isinstance(path, str)]


def is_breaking_release(root, run, state, version=None, *, commit=None, competing=False):
    mapping = state if isinstance(state, dict) else {}
    if mapping.get("breaking"):
        return True
    target_version = version if version is not None else mapping.get("version")
    previous = mapping.get("previous_release")
    has_previous = _valid_previous_release(previous)

    if commit is not None and (competing or not has_previous):
        prev_tag = _previous_tag_for_commit(root, run, commit)
        if prev_tag is not None:
            jump = _major_jump(target_version, prev_tag)
            if jump is not None:
                return jump
        if competing:
            return False

    if not competing and has_previous:
        jump = _major_jump(target_version, previous[0])
        if jump is not None:
            return jump

    if not competing:
        fragments = _valid_plan_fragments(mapping.get("plan"))
        head = mapping.get("head")
        if fragments and run and isinstance(head, str) and head.strip():
            try:
                for path in fragments:
                    level, _ = parse_fragment(path, git_output(root, run, "show", f"{head}:{path}"))
                    if level == "major":
                        return True
            except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
                pass
    return False


def release_notice_lines(root, full, *, breaking=False):
    if not breaking:
        return ["note: pull-on-turn active; 0 push notices emitted for non-breaking release"]
    orch = load_orch()
    try:
        threads = orch.release_notification_threads(root)
    except orch._policy_module.PolicyReadError:
        return [f"note: release recipients unavailable; run orch.py policy --check --repo-dir {shlex.quote(str(root))} and repair the policy"]
    except (orch._AssetsReadError, orch._AssetsChoiceError) as exc:
        return [f"note: release recipients unavailable; fix {exc.args[0]} before sending notices"]
    except (OSError, ValueError):
        return ["note: release recipients unavailable; restore access to the local plans before sending notices"]
    return capped([f"release notice: {thread}" for thread in threads], full)
