"""Publish the engine tag and queue pins attested by the tagged build."""

import json
from pathlib import Path
import re
import tempfile
import time

from .repo_release_notices import release_version_at
from .repo_versions import SEMVER, git_output

PIN = "skills/agent-orchestration/scripts/engine.txt"
WORKFLOW = ".github/workflows/engine-release.yml"
TARGETS = ("linux-x64-gnu", "linux-x64-musl", "linux-arm64-gnu", "linux-arm64-musl", "darwin-arm64")


class EnginePending(Exception):
    """A normal wait ended before the engine release was complete."""


def engine_step(root, run, *argv):
    rc, output = run(list(argv), root)
    if rc:
        raise ValueError(f"{' '.join(argv[:3])} failed: {output.strip()[:300]}")
    return output.strip()


def parse_pins(text):
    pins = {}
    versions = set()
    for line in text.splitlines():
        fields = line.split()
        if len(fields) != 3 or not SEMVER.fullmatch(fields[0]) or not re.fullmatch("[0-9a-f]{64}", fields[2]):
            raise ValueError(f"invalid version, target or SHA-256 in {PIN}")
        version, target, digest = fields
        if target in pins:
            raise ValueError(f"duplicate target {target} in {PIN}")
        pins[target] = digest
        versions.add(version)
    if len(versions) != 1 or set(pins) != set(TARGETS):
        raise ValueError(f"expected one version and all five engine targets in {PIN}")
    return versions.pop(), pins


def remote_tag(root, run, tag):
    from .repo_release import remote_release_tag
    return remote_release_tag(root, run, tag)


def engine_plan(root, run, sha):
    if not sha or not git_output(root, run, "ls-tree", sha, "--", PIN, WORKFLOW):
        return None
    previous, pins = parse_pins(git_output(root, run, "show", f"{sha}:{PIN}"))
    tag = "engine-v" + previous
    source = remote_tag(root, run, tag)
    if not source:
        raise ValueError(f"restore missing origin tag {tag} before releasing")
    if run(["git", "cat-file", "-e", source + "^{commit}"], root)[0]:
        git_output(root, run, "fetch", "--no-tags", "origin", "refs/tags/" + tag)
    changed = git_output(root, run, "rev-parse", source + ":engine", sha + ":engine").splitlines()
    if len(changed) != 2:
        raise ValueError("cannot compare engine trees")
    return previous, pins, changed[0] != changed[1]


def assets_for(root, run, repo, tag):
    rc, raw = run(["gh", "release", "view", tag, "--repo", repo, "--json", "assets,isDraft"], root)
    if rc and raw.strip().lower() == "release not found":
        return None
    if rc:
        raise ValueError(f"cannot query {tag}: {raw.strip()}")
    try:
        release = json.loads(raw)
        if release["isDraft"]:
            return None
        assets = release["assets"]
        digests = {asset["name"]: asset.get("digest") for asset in assets}
    except (TypeError, KeyError, AttributeError) as exc:
        raise ValueError(f"invalid release metadata for {tag}") from exc
    if len(digests) != len(assets):
        raise ValueError(f"duplicate assets in {tag}")
    return digests


def verified_pins(root, run, repo, version, sha, assets):
    tag = "engine-v" + version
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory, "engine.txt")
        engine_step(root, run, "gh", "release", "download", tag, "--repo", repo,
                "--pattern", path.name, "--output", str(path))
        engine_step(root, run, "gh", "attestation", "verify", str(path), "--repo", repo,
                "--signer-workflow", f"{repo}/{WORKFLOW}", "--source-ref", "refs/tags/" + tag,
                "--source-digest", sha)
        text = path.read_text(encoding="ascii")
    if not text.endswith("\n") or any(line != " ".join(line.split()) for line in text.splitlines()):
        raise ValueError("engine.txt must use space-separated, newline-terminated rows")
    actual, pins = parse_pins(text)
    if actual != version:
        raise ValueError(f"engine.txt version differs from {tag}")
    for target, digest in pins.items():
        if assets.get("agent-orchestration-" + target) != "sha256:" + digest:
            raise ValueError(f"{tag} missing or mismatched SHA-256 for {target}")
    return text


def preview_engine(root, run, state, out):
    version = state["version"]
    sha = state.get("candidate_commit") or state.get("head")
    plan = engine_plan(root, run, sha)
    if not plan:
        return
    previous, current, changed = plan
    tag = "engine-v" + version
    if not changed:
        out(f"  unchanged engine tree: keep engine-v{previous} in {PIN}")
    else:
        out(f"  push {tag} on the landed release, verify {WORKFLOW} and auto-queue {PIN}")
        remote = remote_tag(root, run, tag)
        if remote:
            if state["plan"] or remote != sha:
                raise ValueError(f"{tag} already points at another commit")
            assets = assets_for(root, run, state["repo"], tag)
            if assets is not None:
                text = verified_pins(root, run, state["repo"], version, sha, assets)
                previous, current = parse_pins(text)
    for target in TARGETS:
        pending = f" -> {version} SHA-256 pending {WORKFLOW}" if changed and previous != version else ""
        out(f"  agent-orchestration-{target}: {previous} SHA-256 {current[target]}{pending}")


def pin_tree(root, run, base, version, text):
    fragment = f"changes/engine-{version}.md"
    note = f"---\nbump: patch\n---\n\n- Pin the verified engine {version} binaries.\n"
    if git_output(root, run, "ls-tree", base, "--", fragment):
        raise ValueError(f"refusing to replace {fragment}")
    with tempfile.TemporaryDirectory() as directory:
        prefix = ("env", "GIT_INDEX_FILE=" + str(Path(directory, "index")), "git")
        engine_step(root, run, *prefix, "read-tree", base)
        for name, data in ((PIN, text), (fragment, note)):
            file = Path(directory, "blob")
            file.write_text(data, encoding="ascii")
            blob = git_output(root, run, "hash-object", "-w", str(file)).strip()
            engine_step(root, run, *prefix, "update-index", "--add", "--cacheinfo", f"100644,{blob},{name}")
        return engine_step(root, run, *prefix, "write-tree")


def pin_branch(root, run, target, base, version, text):
    ref = "refs/heads/" + target
    tree = pin_tree(root, run, base, version, text)
    existing = git_output(root, run, "ls-remote", "--heads", "origin", ref).split()
    if existing:
        head = existing[0]
        git_output(root, run, "fetch", "--no-tags", "origin", ref)
        if git_output(root, run, "show", "-s", "--format=%P %T", head).split() != [base, tree]:
            raise ValueError(f"reconcile origin/{target}: unexpected pin commit")
        return head
    head = git_output(root, run, "commit-tree", tree, "-p", base, "-m", f"Pin engine {version}").strip()
    git_output(root, run, "push", "--no-follow-tags", "origin", f"{head}:{ref}")
    return head


def queue_pins(root, run, state, version, sha, text):
    from .repo_release import find_open_release_pr, fetch_release_base
    branch, repo = state["branch"], state["repo"]
    base = fetch_release_base(root, run, branch)
    current = git_output(root, run, "show", f"{base}:{PIN}")
    if current == text:
        return
    if base != sha and release_version_at(root, run, base) != version:
        raise ValueError("release version changed before pin admission")
    parent = sha
    if current != git_output(root, run, "show", f"{sha}:{PIN}"):
        previous, _ = parse_pins(current)
        if tuple(map(int, previous.split("."))) >= tuple(map(int, version.split("."))):
            raise ValueError(f"{PIN} already names {previous}, reconcile pins before retrying")
        # Use the same parent on retries even if unrelated changes landed later.
        parent = git_output(root, run, "log", "-1", "--first-parent", "--format=%H", base, "--", PIN).strip()
    target = "pin/engine-v" + version
    head = pin_branch(root, run, target, parent, version, text)
    body = f"""## Summary
Pin the binaries published for engine-v{version} from {sha}.

## Generality
All five supported targets share the same release.

## Configurability
No new settings. The launcher reads {PIN}.

## Determinism
Copy only the attested engine.txt and its change fragment.

## Friction
No extra orchestration calls.

## Verification
Verified the engine-release.yml attestation, tag, source commit and all five SHA-256 digests.

## Not verified
No local execution of downloaded binaries."""
    url = find_open_release_pr(root, run, state, target) or engine_step(
        root, run, "gh", "pr", "create", "--repo", repo, "--head", target, "--base", branch,
        "--title", f"Pin engine {version}", "--body", body)
    if not re.fullmatch(rf"https://github.com/{re.escape(repo)}/pull/[0-9]+", url, re.I):
        raise ValueError(f"unexpected pin PR URL for {target}")
    admit_pins(root, run, state, dict(url=url, sha=head, target=target))


def admit_pins(root, run, state, active):
    from .repo_release import SavedQueueReleaseError, enqueue_ready_release, release_has_queue, release_pr_status
    url, head = active["url"], active["sha"]
    queued = state.get("queue") or release_has_queue(root, run, state)
    deadline = time.monotonic() + state["wait_seconds"]
    requested = False
    while True:
        try:
            pr = release_pr_status(root, run, state, active)
        except SavedQueueReleaseError as exc:
            raise ValueError(f"verify pin PR {url}: {exc}") from exc
        if pr["state"] == "MERGED":
            return
        if pr["state"] != "OPEN":
            raise ValueError(f"pin PR {url} closed without merging")
        if not requested and not queued:
            engine_step(root, run, "gh", "pr", "merge", url, "--auto", "--squash", "--match-head-commit", head)
            state["out"](f"  auto-merge requested for {url} at {head}")
            requested = True
            continue
        if not requested and (pr["mergeQueueEntry"] or enqueue_ready_release(root, run, pr, url)):
            state["out"](f"  queued engine pins {url} at {head}")
            requested = True
            continue
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise EnginePending(f"waiting for engine pins {url} to merge")
        time.sleep(min(10, remaining))


def publish_engine(root, run, state, version, sha):
    plan = engine_plan(root, run, sha)
    if not plan or not plan[2]:
        return
    tag = "engine-v" + version
    remote = remote_tag(root, run, tag)
    if remote and remote != sha:
        raise ValueError(f"{tag} exists on origin at another commit")
    if not remote:
        git_output(root, run, "push", "--no-follow-tags", "origin", f"{sha}:refs/tags/{tag}")
    deadline = time.monotonic() + state["wait_seconds"]
    while (assets := assets_for(root, run, state["repo"], tag)) is None:
        if time.monotonic() >= deadline:
            raise EnginePending(f"waiting for {WORKFLOW} to publish {tag}")
        time.sleep(min(10, max(0, deadline - time.monotonic())))
    text = verified_pins(root, run, state["repo"], version, sha, assets)
    queue_pins(root, run, state, version, sha, text)
