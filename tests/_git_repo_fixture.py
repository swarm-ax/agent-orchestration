"""Neutral git and catalog helpers shared by the identity and dispatch tests."""

import json
import os
from pathlib import Path
import subprocess

CATALOG = str(Path(__file__).resolve().parents[1] / "skills/agent-orchestration/catalog.yaml")
REPO = "forge.example/test/checkout"


def _write_jsonl(path: Path, rows) -> None:
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")


def _git(cwd: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.invalid",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.invalid",
        "GIT_NO_LAZY_FETCH": "1",
    }
    proc = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True, env=env)
    return proc.stdout.strip()


def _init_repo(path: Path, remote_repo: str = REPO) -> tuple[str, str]:
    path.mkdir(parents=True, exist_ok=True)
    _git(path, "init", "-q")
    _git(path, "remote", "add", "origin", f"https://{remote_repo}.git")
    (path / ".agents").mkdir(exist_ok=True)
    (path / ".agents" / "orchestration.md").write_text("- Repo-name: checkout\n", encoding="utf-8")
    (path / "base.txt").write_text("base\n", encoding="utf-8")
    _git(path, "add", ".agents/orchestration.md", "base.txt")
    _git(path, "commit", "-q", "-m", "base")
    b = _git(path, "rev-parse", "HEAD")
    _git(path, "update-ref", "refs/remotes/origin/main", b)
    _git(path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    (path / "work.txt").write_text("work\n", encoding="utf-8")
    _git(path, "add", "work.txt")
    _git(path, "commit", "-q", "-m", "work")
    h = _git(path, "rev-parse", "HEAD")
    return b, h
