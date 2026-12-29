"""Fetch the attested engine binaries a v* release ships to npm, from the engine-v* release that built them."""
import argparse
import hashlib
from pathlib import Path
import sys
import tempfile
import time

from .repo_common import sh
from .repo_engine_release import (PIN, TARGETS, WORKFLOW, assets_for, complete_engine, engine_step, older_engines,
                                  parse_pins)
from .repo_versions import git_output

ASSETS = tuple("agent-orchestration-" + target for target in TARGETS)


def engine_tag(root, run, version, repo, deadline=0):
    """The engine tag built from this tree: engine-v<release version> first, then the version of an
    engine.txt, or without one the newest older complete engine release, by the check of the release plan
    (a release with an unchanged engine/ gets no tag of its own). A failed query is retried until the deadline."""
    tree = git_output(root, run, "rev-parse", "HEAD:engine").strip()

    def built(candidate):
        rc, commit = run(["git", "rev-list", "-n1", "refs/tags/engine-v" + candidate], root)
        same = not rc and git_output(root, run, "rev-parse", f"{commit.strip()}:engine").strip() == tree
        return ("engine-v" + candidate, commit.strip()) if same else None

    if found := built(version):
        return found
    if git_output(root, run, "ls-tree", "HEAD", "--", PIN).strip():
        pinned = parse_pins(git_output(root, run, "show", "HEAD:" + PIN))[0]
        if found := built(pinned):
            return found
        missing = " or ".join("engine-v" + name for name in dict.fromkeys((version, pinned))) + " tag"
    else:
        tags = git_output(root, run, "tag", "--list", "engine-v*", "--merged", "HEAD").split()
        query = within(run, deadline)
        for older in older_engines([tag.removeprefix("engine-v") for tag in tags], version):
            if (found := built(older)) and retry_until(deadline, lambda older=older: complete_engine(root, query, repo, older)):
                return found
        missing = f"engine-v{version} tag or complete older engine release"
    raise ValueError(f"no {missing} was built from this tree's engine/; "
                     "tag the engine for this release first")


def within(run, deadline):
    """`run` with no single command outliving the deadline by more than its own 10 s floor."""
    return lambda argv, cwd: run(argv, cwd, timeout=max(10, min(300, deadline - time.monotonic())))


def attest(root, run, repo, tag, commit, path):
    """Require an attestation that WORKFLOW built `path` from `tag` at `commit`."""
    return engine_step(root, run, "gh", "attestation", "verify", str(path), "--repo", repo,
                       "--signer-workflow", f"{repo}/{WORKFLOW}", "--source-ref", "refs/tags/" + tag,
                       "--source-digest", commit)


def retry_until(deadline, step):
    """Run `step`; a ValueError (a query or download that failed or is not complete yet) is retried until the deadline,
    and no attempt starts at or after it."""
    while True:
        try:
            return step()
        except ValueError as error:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError(f"gave up at the deadline: {error}") from error
            time.sleep(min(30, remaining))
            if time.monotonic() >= deadline:
                raise ValueError(f"gave up at the deadline: {error}") from error


def complete(root, run, repo, tag):
    digests = assets_for(root, run, repo, tag)
    if digests is None or not {*ASSETS, "engine.txt"} <= set(digests):
        raise ValueError(f"release {tag} has no complete asset set; publish it with engine-release.yml, then rerun")
    return digests


def fetch(root, run, repo, tag, commit, out, wait_seconds=0):
    deadline = time.monotonic() + wait_seconds
    run = within(run, deadline)
    digests = retry_until(deadline, lambda: complete(root, run, repo, tag))
    with tempfile.TemporaryDirectory() as directory:
        names = (*ASSETS, "engine.txt")
        patterns = [arg for name in names for arg in ("--pattern", name)]
        def download():
            for leftover in Path(directory).iterdir():  # `gh release download` refuses files left by a failed attempt
                leftover.unlink()
            engine_step(root, run, "gh", "release", "download", tag, "--repo", repo, "--dir", directory, *patterns)

        retry_until(deadline, download)
        for name in names:
            attest(root, run, repo, tag, commit, Path(directory, name))
        version, pins = parse_pins(Path(directory, "engine.txt").read_text(encoding="ascii"))
        if "engine-v" + version != tag:
            raise ValueError(f"the attested engine.txt names {version}, not {tag}")
        out.mkdir(parents=True)
        for target, digest in pins.items():
            data = Path(directory, "agent-orchestration-" + target).read_bytes()
            if hashlib.sha256(data).hexdigest() != digest or digests["agent-orchestration-" + target] != "sha256:" + digest:
                raise ValueError(f"{target} differs from the attested SHA-256 in {tag}")
            (out / ("agent-orchestration-" + target)).write_bytes(data)
            (out / ("agent-orchestration-" + target)).chmod(0o755)


def main(argv=None, root=Path(".")):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--release-tag", required=True, help="the v<version> release being published")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--wait-seconds", type=int, default=0)
    args = parser.parse_args(argv)
    try:
        deadline = time.monotonic() + args.wait_seconds
        tag, commit = engine_tag(root, lambda argv, cwd, timeout=300: sh(argv, cwd, timeout=timeout),
                                 args.release_tag.removeprefix("v"), args.repo, deadline)
        fetch(root, sh, args.repo, tag, commit, args.out, max(0, deadline - time.monotonic()))
    except (OSError, ValueError) as error:
        print(f"action: fix the engine release or tag, then rerun this job | {error}", file=sys.stderr)
        return 1
    print(tag)
    print(f"verified {tag} at {commit}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
