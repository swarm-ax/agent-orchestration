"""Git and base-assets I/O adapter for shadow locality, policy history, and repo_transfers."""

import os
import re
import subprocess
from typing import NamedTuple

_COMMIT_SHA = re.compile(r"(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})")
_COMMIT_FIELDS = ("base", "head", "old_base", "old_head", "delta_from", "candidate_parent")


def _safe_base_tip(base_tip: str | None) -> str | None:
    if isinstance(base_tip, str) and not base_tip.startswith("-") and _COMMIT_SHA.fullmatch(base_tip):
        return base_tip
    return None


class CommittedRepoHistory(NamedTuple):
    current_authoritative: str | None
    committed_names: frozenset[str]
    historical_only_names: frozenset[str]


def extract_row_commits(row: dict) -> tuple[str, ...]:
    """Extract full recorded commit SHAs from the 6 spec commit fields."""
    if not isinstance(row, dict):
        return ()
    commits: list[str] = []
    for field in _COMMIT_FIELDS:
        value = row.get(field)
        if isinstance(value, str) and _COMMIT_SHA.fullmatch(value):
            lowered = value.lower()
            if lowered not in commits:
                commits.append(lowered)
    return tuple(commits)


def batch_check_present_commits(repo_dir: str, commits, *, core=None) -> frozenset[str]:
    """Batch-check recorded full commits locally with replacements and lazy fetch disabled."""
    unique = sorted({c.lower() for c in commits if isinstance(c, str) and _COMMIT_SHA.fullmatch(c)})
    if not unique or not repo_dir:
        return frozenset()
    if core is not None:
        return core._git_read(repo_dir, ("present", tuple(unique)), lambda: _present(repo_dir, unique))
    return _present(repo_dir, unique)


def _present(repo_dir, unique):
    try:
        proc = subprocess.run(
            ["git", "--no-replace-objects", "cat-file", "--batch-check=%(objectname) %(objecttype)"],
            cwd=repo_dir,
            input="".join(f"{sha}\n" for sha in unique),
            capture_output=True,
            text=True,
            check=False,
            env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
        )
    except OSError:
        return frozenset()
    if proc.returncode != 0:
        return frozenset()
    return frozenset(
        line.split()[0].lower()
        for line in proc.stdout.splitlines()
        if line.endswith(" commit") and line.split()
    )


def repo_name_log(core, repo_dir, revisions):
    return core._git_read(repo_dir, ("name-log", tuple(revisions)), lambda: subprocess.run(
        ["git", "--no-replace-objects", "log", "-G", "Repo-name", "--format=%H %P",
         *revisions, "--", ".agents/orchestration.md", "AGENTS.md"],
        cwd=repo_dir, capture_output=True, text=True, check=False, env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
    ))


def read_committed_repo_name_history(core, repo_dir: str, *, base_tip: str | None = None, aliases=None) -> CommittedRepoHistory:
    """Collect current authoritative and committed historical Repo-name declarations, excluding inferred basenames."""
    alias_map = aliases if isinstance(aliases, dict) else {}
    current_authoritative = None
    try:
        raw_current = core._project_options(repo_dir).get("Repo-name")
        if isinstance(raw_current, str) and raw_current.strip():
            current_authoritative = core._alias_repo(core._repo_key(raw_current), alias_map)
    except (core._policy_module.PolicyReadError, OSError, ValueError):
        current_authoritative = None

    committed: set[str] = set()
    safe_tip = _safe_base_tip(base_tip)
    revisions = ["HEAD"] + ([safe_tip] if safe_tip else [])
    proc = None
    for rev_args in (revisions, ["HEAD"]) if safe_tip else (revisions,):
        try:
            proc = repo_name_log(core, repo_dir, rev_args)
        except OSError:
            proc = None
            break
        if proc.returncode == 0:
            break

    commits_to_inspect = set(revisions)
    if proc is not None and proc.returncode == 0:
        commits_to_inspect.update(proc.stdout.split())

    for rev in sorted(commits_to_inspect):
        try:
            policy = core._load_repo_policy(repo_dir, check_fs=False, base_tip=rev)
        except (ValueError, OSError):
            continue
        name = policy["parsed"].get("Repo-name")
        if isinstance(name, str) and name.strip():
            key = core._repo_key(name)
            committed.add(key)
            committed.add(core._alias_repo(key, alias_map))

    authoritative_set = {current_authoritative} if current_authoritative else set()
    if current_authoritative:
        for alias, target in alias_map.items():
            if isinstance(alias, str) and core._alias_repo(target, alias_map) == current_authoritative:
                authoritative_set.add(alias)
    historical_only = frozenset(name for name in committed if name not in authoritative_set)
    return CommittedRepoHistory(
        current_authoritative=current_authoritative,
        committed_names=frozenset(committed),
        historical_only_names=historical_only,
    )


def read_effective_fetch_remotes(core, repo_dir: str) -> tuple[str, ...]:
    """Read each remote's first effective fetch URL after rewrites as normalized authority/path endpoints."""
    moves = core._sibling_module("orch_gate_identity_moves")
    endpoints: list[str] = []
    try:
        for _, repo in core._forge.fetch_repositories(core, repo_dir):
            normalized = moves.normalize_repo_endpoint(repo)
            if normalized and normalized not in endpoints:
                endpoints.append(normalized)
    except (OSError, ValueError):
        return ()
    return tuple(sorted(endpoints))


def has_scoped_repo_transfers(core, raw_assets) -> bool:
    """Return True if any harness overlay defines preferences.review.repo_transfers."""
    missing = object()
    harnesses = core._map(core._map(raw_assets).get("harnesses"))
    return any(
        core._preference(scope, "review.repo_transfers", missing) is not missing
        for scope in harnesses.values()
    )


def read_base_repo_transfers(core, raw_assets, *, contradictions: frozenset[tuple[str, str]] = frozenset()):
    """Read and validate preferences.review.repo_transfers from unmerged base assets.yaml only (default {})."""
    moves = core._sibling_module("orch_gate_identity_moves")
    has_override = has_scoped_repo_transfers(core, raw_assets)
    raw_value = core._preference(raw_assets, "review.repo_transfers", {})
    return moves.validate_repo_transfers(
        raw_value,
        has_harness_override=has_override,
        contradictions=contradictions,
    )


def gather_locality_evidence(
    core,
    repo_dir: str,
    *,
    raw_assets=None,
    rows=(),
    base_tip: str | None = None,
    lineage_commits: frozenset[str] = frozenset(),
    scoped_relations: frozenset[tuple[str, str]] = frozenset(),
):
    """Gather immutable LocalityEvidence via git/assets I/O for pure locality evaluation."""
    locality = core._sibling_module("orch_gate_identity_locality")
    assets = core._asset_view(raw_assets) if raw_assets is not None else {}
    aliases = core._repo_aliases(assets) if assets else {}
    commits = {sha for row in rows for sha in extract_row_commits(row)}
    present = batch_check_present_commits(repo_dir, commits, core=core)
    history = read_committed_repo_name_history(core, repo_dir, base_tip=base_tip, aliases=aliases)
    fetch_endpoints = read_effective_fetch_remotes(core, repo_dir)
    authoritative = []
    if history.current_authoritative:
        authoritative.append(history.current_authoritative)
        for alias, target in sorted(aliases.items()):
            if target == history.current_authoritative and alias not in authoritative:
                authoritative.append(alias)
    return locality.LocalityEvidence(
        aliases=tuple(sorted(aliases.items())),
        checkout_identities=fetch_endpoints,
        present_commits=present,
        lineage_commits=frozenset(c.lower() for c in lineage_commits if isinstance(c, str) and _COMMIT_SHA.fullmatch(c)),
        declared_repo_history=history.committed_names,
        scoped_relations=frozenset(scoped_relations),
        authoritative_projects=tuple(sorted(set(authoritative))),
    )
