"""Publish the engine tag, verify its attested build and queue the pins of a tree that still has engine.txt."""

import hashlib
import json
from pathlib import Path
import re
import tempfile
import time

from .repo_github_rest import PollBackoff
from .repo_land_queue import LAND_QUEUE, LANDED, NATIVE_QUEUE, land_queue_step, poll_pull, queue_detail, read_land_comments
from .repo_release_notices import release_version_at
from .repo_versions import SEMVER, git_fetch, git_output

PIN = "skills/agent-orchestration/scripts/engine.txt"
NODE_PIN = "skills/agent-orchestration/scripts/engine-node.txt"
NODE_BUNDLE = "skills/agent-orchestration/scripts/engine.mjs"
NODE_ASSET = "agent-orchestration-node.mjs"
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


def version_key(number):
    return tuple(map(int, number.split(".")))


def older_engines(numbers, version):
    """The stable engine versions below `version`, newest first."""
    return sorted((number for number in numbers if SEMVER.fullmatch(number) and version_key(number) < version_key(version)),
                  key=version_key, reverse=True)


def complete_engine(root, run, repo, version):
    """The SHA-256 of each target in the published release of `version`; None unless it holds all that verified_pins needs."""
    assets = assets_for(root, run, repo, "engine-v" + version) or {}
    names = {target: "agent-orchestration-" + target for target in TARGETS}
    if "engine.txt" not in assets or not all(
            re.fullmatch("sha256:[0-9a-f]{64}", str(assets.get(name))) for name in (*names.values(), NODE_ASSET)):
        return None
    return {target: assets[name].removeprefix("sha256:") for target, name in names.items()}


def published_engine(root, run, repo, version):
    """The newest complete engine release below `version`: its version, commit and digests."""
    if not repo:
        raise ValueError("origin must name the GitHub repository that holds the engine releases")
    commits = {}
    for line in git_output(root, run, "ls-remote", "--tags", "origin", "refs/tags/engine-v*").splitlines():
        commit, ref = line.split()
        name = ref.removeprefix("refs/tags/engine-v")
        if SEMVER.fullmatch(name.removesuffix("^{}")):
            commits[name] = commit
    for previous in older_engines(commits, version):
        if pins := complete_engine(root, run, repo, previous):
            return previous, commits.get(previous + "^{}", commits[previous]), pins
    return None


def engine_plan(root, run, state, version, sha):
    """The previous engine version, its digests and whether engine/ changed since; None without an engine workflow.

    A tree with engine.txt names the previous engine there. Without it, the published engine releases do."""
    names = git_output(root, run, "ls-tree", "--name-only", sha, "--", PIN, WORKFLOW).splitlines() if sha else []
    if not names:
        return None
    if PIN in names:
        previous, pins = parse_pins(git_output(root, run, "show", f"{sha}:{PIN}"))
        source = remote_tag(root, run, "engine-v" + previous)
        if not source:
            raise ValueError(f"restore missing origin tag engine-v{previous} before releasing")
    elif found := published_engine(root, run, state["repo"], version):
        previous, source, pins = found
    else:
        return None, {}, True
    if run(["git", "cat-file", "-e", source + "^{commit}"], root)[0]:
        git_fetch(root, run, "--no-tags", "origin", "refs/tags/engine-v" + previous)
    changed = git_output(root, run, "rev-parse", source + ":engine", sha + ":engine").splitlines()
    if len(changed) != 2:
        raise ValueError("cannot compare engine trees")
    return previous, pins, changed[0] != changed[1]


def has_pin(root, run, rev):
    return bool(git_output(root, run, "ls-tree", rev, "--", PIN).strip())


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


def download_verified(root, run, repo, tag, sha, name, directory):
    path = Path(directory, name)
    engine_step(root, run, "gh", "release", "download", tag, "--repo", repo,
            "--pattern", name, "--output", str(path))
    engine_step(root, run, "gh", "attestation", "verify", str(path), "--repo", repo,
            "--signer-workflow", f"{repo}/{WORKFLOW}", "--source-ref", "refs/tags/" + tag,
            "--source-digest", sha)
    return path


def verified_pins(root, run, repo, version, sha, assets):
    tag = "engine-v" + version
    expected_node = assets.get(NODE_ASSET)
    if not isinstance(expected_node, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", expected_node):
        raise ValueError(
            f"{tag} is missing {NODE_ASSET} or its SHA-256 digest; "
            f"action: publish {tag} with {WORKFLOW} including {NODE_ASSET}, then retry"
        )
    with tempfile.TemporaryDirectory() as directory:
        text = download_verified(root, run, repo, tag, sha, "engine.txt", directory).read_text(encoding="ascii")
        node_bytes = download_verified(root, run, repo, tag, sha, NODE_ASSET, directory).read_bytes()
    if not text.endswith("\n") or any(line != " ".join(line.split()) for line in text.splitlines()):
        raise ValueError("engine.txt must use space-separated, newline-terminated rows")
    actual, pins = parse_pins(text)
    if actual != version:
        raise ValueError(f"engine.txt version differs from {tag}")
    for target, digest in pins.items():
        if assets.get("agent-orchestration-" + target) != "sha256:" + digest:
            raise ValueError(f"{tag} missing or mismatched SHA-256 for {target}")
    if not node_bytes:
        raise ValueError(f"{tag} {NODE_ASSET} is empty; action: rebuild and publish {tag} with {WORKFLOW}")
    node_sha = hashlib.sha256(node_bytes).hexdigest()
    if expected_node != "sha256:" + node_sha:
        raise ValueError(f"{tag} missing or mismatched SHA-256 for {NODE_ASSET}; action: verify {tag} assets and rerun")
    return text, node_bytes, f"{version} node {node_sha}\n"


def preview_engine(root, run, state, out):
    version = state["version"]
    sha = state.get("candidate_commit") or state.get("head")
    plan = engine_plan(root, run, state, version, sha)
    if not plan:
        return
    previous, current, changed = plan
    tag = "engine-v" + version
    if not changed:
        out(f"  unchanged engine tree: keep engine-v{previous}")
    else:
        pins = f" and auto-queue {PIN}, {NODE_BUNDLE} and {NODE_PIN}" if has_pin(root, run, sha) else ""
        out(f"  push {tag} on the landed release, verify {WORKFLOW}{pins}")
        remote = remote_tag(root, run, tag)
        if remote:
            if state["plan"] or remote != sha:
                raise ValueError(f"{tag} already points at another commit")
            assets = assets_for(root, run, state["repo"], tag)
            if assets is not None:
                text, _, node_pin = verified_pins(root, run, state["repo"], version, sha, assets)
                previous, current = parse_pins(text)
                node_ver, _, node_sha = node_pin.split()
                out(f"  {NODE_ASSET}: {node_ver} SHA-256 {node_sha}")
    for target in TARGETS:
        pending = f" -> {version} SHA-256 pending {WORKFLOW}" if changed and previous != version else ""
        known = f"{previous} SHA-256 {current[target]}" if previous else "no published engine"
        out(f"  agent-orchestration-{target}: {known}{pending}")


def node_refresh_action(version):
    return (
        f"action: refresh {NODE_BUNDLE} and {NODE_PIN} with "
        f"`gh release download engine-v{version} -p {NODE_ASSET} -O {NODE_BUNDLE} --clobber && "
        f"printf '%s node %s\\n' {version} \"$(sha256sum {NODE_BUNDLE} | cut -d' ' -f1)\" > {NODE_PIN}` "
        f"or close any open pin/engine-v{version} PR, delete origin/pin/engine-v{version}, "
        f"and rerun tools.repo_engine_release.publish_engine"
    )


def blob_matches(root, run, rev, path, data):
    rc, oid = run(["git", "rev-parse", "--verify", "--quiet", f"{rev}:{path}"], root)
    if rc:
        return False
    with tempfile.TemporaryDirectory() as directory:
        file = Path(directory, "blob")
        with file.open("wb") as handle:
            handle.write(data)
        expected = git_output(root, run, "hash-object", "--no-filters", str(file)).strip()
    return oid.strip() == expected


def pin_tree(root, run, base, version, text, node_bytes, node_pin):
    expected_pin = f"{version} node {hashlib.sha256(node_bytes).hexdigest()}\n"
    if not node_bytes or node_pin != expected_pin:
        raise ValueError(f"{NODE_PIN} does not match {version} and {NODE_BUNDLE} SHA-256")
    fragment = f"changes/engine-{version}.md"
    note = f"---\nbump: patch\n---\n\n- Pin the verified engine {version} binaries and Node 26 bundle.\n"
    if git_output(root, run, "ls-tree", base, "--", fragment):
        raise ValueError(f"refusing to replace {fragment}")
    entries = (
        (PIN, text.encode("ascii")),
        (NODE_PIN, node_pin.encode("ascii")),
        (NODE_BUNDLE, node_bytes),
        (fragment, note.encode("ascii")),
    )
    with tempfile.TemporaryDirectory() as directory:
        prefix = ("env", "GIT_INDEX_FILE=" + str(Path(directory, "index")), "git")
        engine_step(root, run, *prefix, "read-tree", base)
        for name, data in entries:
            file = Path(directory, "blob")
            with file.open("wb") as handle:
                handle.write(data)
            blob = git_output(root, run, "hash-object", "-w", "--no-filters", str(file)).strip()
            engine_step(root, run, *prefix, "update-index", "--add", "--cacheinfo", f"100644,{blob},{name}")
        return engine_step(root, run, *prefix, "write-tree")


def pin_branch(root, run, target, base, version, text, node_bytes, node_pin):
    ref = "refs/heads/" + target
    tree = pin_tree(root, run, base, version, text, node_bytes, node_pin)
    existing = git_output(root, run, "ls-remote", "--heads", "origin", ref).split()
    if existing:
        head = existing[0]
        git_fetch(root, run, "--no-tags", "origin", ref)
        if git_output(root, run, "show", "-s", "--format=%P %T", head).split() != [base, tree]:
            raise ValueError(f"reconcile origin/{target}: unexpected pin commit; {node_refresh_action(version)}")
        return head
    head = git_output(root, run, "commit-tree", tree, "-p", base, "-m", f"Pin engine {version}").strip()
    git_output(root, run, "push", "--no-follow-tags", "origin", f"{head}:{ref}")
    return head


def queue_pins(root, run, state, version, sha, text, node_bytes, node_pin):
    from .repo_release import find_open_release_pr, fetch_release_base
    branch, repo = state["branch"], state["repo"]
    base = fetch_release_base(root, run, branch)
    if not has_pin(root, run, base):  # the pin left the branch after this release was cut
        return
    current = git_output(root, run, "show", f"{base}:{PIN}")
    if (
        current == text
        and blob_matches(root, run, base, NODE_PIN, node_pin.encode("ascii"))
        and blob_matches(root, run, base, NODE_BUNDLE, node_bytes)
    ):
        return
    if base != sha and release_version_at(root, run, base) != version:
        raise ValueError("release version changed before pin admission")
    parent = sha
    if current != git_output(root, run, "show", f"{sha}:{PIN}"):
        previous, _ = parse_pins(current)
        if tuple(map(int, previous.split("."))) >= tuple(map(int, version.split("."))):
            action = (
                node_refresh_action(version)
                if previous == version
                else f"action: reconcile pins on {branch} before retrying"
            )
            raise ValueError(f"{PIN} already names {previous}; {action}")
        parent = git_output(root, run, "log", "-1", "--first-parent", "--format=%H", base, "--", PIN).strip()
    target = "pin/engine-v" + version
    head = pin_branch(root, run, target, parent, version, text, node_bytes, node_pin)
    body = f"""## Summary
Pin the binaries and Node 26 bundle published for engine-v{version} from {sha}.

## Generality
All five supported targets and the Node 26 bundle share the same release.

## Configurability
No new settings. The launcher reads {PIN}, {NODE_BUNDLE} and {NODE_PIN}.

## Determinism
Copy only the attested engine.txt, {NODE_ASSET}, {NODE_PIN} and the change fragment.

## Friction
No extra orchestration calls.

## Verification
Verified the engine-release.yml attestation, tag, source commit, all five SHA-256 digests and {NODE_ASSET} SHA-256.

## Not verified
No local execution of downloaded binaries or bundle."""
    url = find_open_release_pr(root, run, state, target) or engine_step(
        root, run, "gh", "pr", "create", "--repo", repo, "--head", target, "--base", branch,
        "--title", f"Pin engine {version}", "--body", body)
    if not re.fullmatch(rf"https://github.com/{re.escape(repo)}/pull/[0-9]+", url, re.I):
        raise ValueError(f"unexpected pin PR URL for {target}")
    admit_pins(root, run, state, dict(url=url, sha=head, target=target))


def admit_pins(root, run, state, active):
    """Land the pin PR through the queue GitHub enforces at each poll; it can change while the release waits."""
    from .repo_release import SavedQueueReleaseError, enqueue_ready_release
    url, head = active["url"], active["sha"]
    deadline = state.setdefault("deadline", time.monotonic() + state["wait_seconds"])
    state, admitted, status, backoff = dict(state), None, None, PollBackoff()
    while True:
        try:
            pr = poll_pull(root, run, state, active)
        except SavedQueueReleaseError as exc:
            raise ValueError(f"verify pin PR {url}: {exc}") from exc
        queue = state["queue"]
        merged = pr["state"] == "MERGED"
        if merged and (queue != LAND_QUEUE or pr["mergeCommit"]):
            return
        if queue == LAND_QUEUE:
            read_land_comments(root, run, state, url, pr)
        if pr["state"] == "CLOSED":
            raise ValueError(f"pin PR {url} closed without merging{queue_detail(pr, url.rsplit('/', 1)[1], head)}")
        if merged:
            status = LANDED
        elif queue == LAND_QUEUE:
            status = land_queue_step(root, run, state, pr, active, admitted == LAND_QUEUE)
            if admitted != LAND_QUEUE:
                state["out"](f"  engine pins {url} {status} at {head}")
            admitted = LAND_QUEUE
        elif admitted != NATIVE_QUEUE and (pr["mergeQueueEntry"] or enqueue_ready_release(root, run, pr, url)):
            state["out"](f"  queued engine pins {url} at {head}")
            admitted, status = NATIVE_QUEUE, None
            continue
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise EnginePending(f"waiting for engine pins {url} to merge")
        time.sleep(backoff.delay((queue, pr["state"], status), remaining))


def publish_engine(root, run, state, version, sha):
    plan = engine_plan(root, run, state, version, sha)
    if not plan or not plan[2]:
        return
    tag = "engine-v" + version
    remote = remote_tag(root, run, tag)
    if remote and remote != sha:
        raise ValueError(f"{tag} exists on origin at another commit")
    if not remote:
        git_output(root, run, "push", "--no-follow-tags", "origin", f"{sha}:refs/tags/{tag}")
    deadline = state.setdefault("deadline", time.monotonic() + state["wait_seconds"])
    backoff = PollBackoff()
    while (assets := assets_for(root, run, state["repo"], tag)) is None:
        if time.monotonic() >= deadline:
            raise EnginePending(f"waiting for {WORKFLOW} to publish {tag}")
        time.sleep(backoff.delay(tag, deadline - time.monotonic()))
    text, node_bytes, node_pin = verified_pins(root, run, state["repo"], version, sha, assets)
    if has_pin(root, run, sha):
        queue_pins(root, run, state, version, sha, text, node_bytes, node_pin)
    else:
        state["out"](f"  verified {tag}: five engine targets and {NODE_ASSET}")
