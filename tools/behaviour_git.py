"""Synthetic Git histories for behaviour, gate-diff and unit-test fixtures."""

import subprocess


GIT_COMMAND_TIMEOUT = 10


def fixture_git(cwd, env, *argv):
    return subprocess.run(
        ["git", *argv], check=True, env=env, cwd=cwd, capture_output=True, text=True, timeout=GIT_COMMAND_TIMEOUT,
    ).stdout.strip()


def fixture_target(cwd, env, base, *, configure=True):
    if configure and not fixture_git(cwd, env, "remote"):
        fixture_git(cwd, env, "remote", "add", "origin", ".")
    fixture_git(cwd, env, "update-ref", "refs/remotes/origin/main", base)
    fixture_git(cwd, env, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")


def fixture_target_advance(cwd, env, base, head):
    fixture_git(cwd, env, "checkout", "--quiet", "--detach", base)
    (cwd / "release.txt").write_text("release metadata\n", encoding="utf-8")
    fixture_git(cwd, env, "add", "release.txt")
    fixture_git(cwd, env, "commit", "--quiet", "-m", "Release")
    tip = fixture_git(cwd, env, "rev-parse", "HEAD")
    fixture_git(cwd, env, "checkout", "--quiet", "--detach", head)
    return tip


def fixture_rebase(cwd, env, base, head, *, suffix="", separate_fix=True):
    fixture_git(cwd, env, "reset", "--hard", base)
    update = f"base-update{suffix}.txt"
    (cwd / update).write_text("updated base\n", encoding="utf-8")
    fixture_git(cwd, env, "add", update)
    fixture_git(cwd, env, "commit", "--quiet", "-m", "new base")
    new_base = fixture_git(cwd, env, "rev-parse", "HEAD")
    fixture_git(cwd, env, "cherry-pick", f"{base}..{head}")
    with (cwd / "index.txt").open("a", encoding="utf-8") as content:
        content.write("adapted to updated base\n")
    if separate_fix:
        fixture_git(cwd, env, "commit", "--quiet", "-am", "adapt to updated base")
    else:
        fixture_git(cwd, env, "commit", "--quiet", "--amend", "-a", "--no-edit")
    fixture_target(cwd, env, new_base)
    return new_base, fixture_git(cwd, env, "rev-parse", "HEAD")


def fixture_squash_rebase(cwd, env, base):
    """Build parent P (2 commits) on base, child C1..C2 on P, squash(P)+M on base, and rebased R on M."""
    fixture_git(cwd, env, "reset", "--hard", base)
    (cwd / "parent.txt").write_text("parent 1\n", encoding="utf-8")
    fixture_git(cwd, env, "add", "parent.txt")
    fixture_git(cwd, env, "commit", "--quiet", "-m", "parent 1")
    (cwd / "parent.txt").write_text("parent 2\n", encoding="utf-8")
    fixture_git(cwd, env, "commit", "--quiet", "-am", "parent 2")
    parent = fixture_git(cwd, env, "rev-parse", "HEAD")
    (cwd / "child.txt").write_text("child initial\n", encoding="utf-8")
    fixture_git(cwd, env, "add", "child.txt")
    fixture_git(cwd, env, "commit", "--quiet", "-m", "child initial")
    child1 = fixture_git(cwd, env, "rev-parse", "HEAD")
    (cwd / "child.txt").write_text("child fixed\n", encoding="utf-8")
    fixture_git(cwd, env, "commit", "--quiet", "-am", "child fix")
    child2 = fixture_git(cwd, env, "rev-parse", "HEAD")
    fixture_git(cwd, env, "reset", "--hard", base)
    (cwd / "parent.txt").write_text("parent 2\n", encoding="utf-8")
    fixture_git(cwd, env, "add", "parent.txt")
    fixture_git(cwd, env, "commit", "--quiet", "-m", "squash parent")
    (cwd / "main-other.txt").write_text("unrelated main\n", encoding="utf-8")
    fixture_git(cwd, env, "add", "main-other.txt")
    fixture_git(cwd, env, "commit", "--quiet", "-m", "unrelated main")
    new_base = fixture_git(cwd, env, "rev-parse", "HEAD")
    fixture_git(cwd, env, "cherry-pick", f"{parent}..{child2}")
    rebased = fixture_git(cwd, env, "rev-parse", "HEAD")
    fixture_target(cwd, env, new_base)
    return {"parent": parent, "child1": child1, "child2": child2, "new_base": new_base, "new_head": rebased}


def fixture_merge(cwd, env, base, head):
    fixture_git(cwd, env, "checkout", "--quiet", "--detach", base)
    (cwd / "index.txt").write_text("upstream\n", encoding="utf-8")
    fixture_git(cwd, env, "commit", "--quiet", "-am", "upstream")
    new_base = fixture_git(cwd, env, "rev-parse", "HEAD")
    fixture_git(cwd, env, "checkout", "--quiet", "--detach", head)
    merge = subprocess.run(["git", "merge", "--no-ff", "--no-commit", new_base], cwd=cwd, env=env,
                           capture_output=True, text=True, timeout=GIT_COMMAND_TIMEOUT)
    if merge.returncode != 1:
        raise ValueError("expected a conflict in the merge review fixture")
    (cwd / "index.txt").write_text("resolved\n", encoding="utf-8")
    fixture_git(cwd, env, "add", "index.txt")
    fixture_git(cwd, env, "commit", "--quiet", "-m", "merge upstream")
    fixture_target(cwd, env, new_base)
    return new_base, fixture_git(cwd, env, "rev-parse", "HEAD")


def fixture_automatic_merges(cwd, env, base, head, count):
    updates = []
    for index in range(1, count + 1):
        fixture_git(cwd, env, "checkout", "--quiet", "--detach", base)
        path = f"upstream-{index}.txt"
        (cwd / path).write_text("upstream update\n", encoding="utf-8")
        fixture_git(cwd, env, "add", path)
        fixture_git(cwd, env, "commit", "--quiet", "-m", f"base update {index}")
        base = fixture_git(cwd, env, "rev-parse", "HEAD")
        fixture_git(cwd, env, "checkout", "--quiet", "--detach", head)
        fixture_git(cwd, env, "merge", "--no-ff", "--quiet", "-m", f"merge base update {index}", base)
        head = fixture_git(cwd, env, "rev-parse", "HEAD")
        updates.append([base, head])
    fixture_target(cwd, env, base)
    return updates
