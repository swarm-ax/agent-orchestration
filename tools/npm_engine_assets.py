"""Fetch the attested engine binaries a v* release ships to npm, from the engine-v* release that built them."""
import argparse
import hashlib
from pathlib import Path
import sys
import tempfile
import time

from .repo_common import sh
from .repo_engine_release import PIN, TARGETS, WORKFLOW, assets_for, engine_step, parse_pins
from .repo_versions import git_output

ASSETS = tuple("agent-orchestration-" + target for target in TARGETS)


def engine_tag(root, run, version):
    """The engine tag built from this tree: engine-v<release version> first, then the version engine.txt pins."""
    tree = git_output(root, run, "rev-parse", "HEAD:engine").strip()
    pinned = parse_pins(git_output(root, run, "show", "HEAD:" + PIN))[0]
    for candidate in dict.fromkeys((version, pinned)):
        rc, commit = run(["git", "rev-list", "-n1", "refs/tags/engine-v" + candidate], root)
        if not rc and git_output(root, run, "rev-parse", f"{commit.strip()}:engine").strip() == tree:
            return "engine-v" + candidate, commit.strip()
    raise ValueError(f"no engine-v{version} or engine-v{pinned} tag was built from this tree's engine/; "
                     "tag the engine for this release first")


def fetch(root, run, repo, tag, commit, out, wait_seconds=0):
    deadline = time.monotonic() + wait_seconds
    while (digests := assets_for(root, run, repo, tag)) is None or not {*ASSETS, "engine.txt"} <= set(digests):
        if time.monotonic() >= deadline:
            raise ValueError(f"release {tag} has no complete asset set; publish it with engine-release.yml, then rerun")
        time.sleep(30)
    with tempfile.TemporaryDirectory() as directory:
        names = (*ASSETS, "engine.txt")
        patterns = [arg for name in names for arg in ("--pattern", name)]
        engine_step(root, run, "gh", "release", "download", tag, "--repo", repo, "--dir", directory, *patterns)
        for name in names:
            engine_step(root, run, "gh", "attestation", "verify", str(Path(directory, name)), "--repo", repo,
                        "--signer-workflow", f"{repo}/{WORKFLOW}", "--source-ref", "refs/tags/" + tag,
                        "--source-digest", commit)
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
        tag, commit = engine_tag(root, sh, args.release_tag.removeprefix("v"))
        fetch(root, lambda argv, cwd: sh(argv, cwd, timeout=300), args.repo, tag, commit, args.out, args.wait_seconds)
    except (OSError, ValueError) as error:
        print(f"action: fix the engine release or tag, then rerun this job | {error}", file=sys.stderr)
        return 1
    print(f"verified {tag} at {commit}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
