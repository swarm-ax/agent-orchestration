"""Policy-Blob-Hash base invariance, safe read-only SHA auto-fetch, and per-target landing locks."""

from __future__ import annotations

from hashlib import sha256
import os
import re
import subprocess


POLICY_FILES = (".agents/orchestration.md", "AGENTS.md")
AUTO_FETCH_TIMEOUT = 15
AUTO_FETCH_MAX_SHAS = 4
_HEX_OID = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")


def policy_blob_digest(orch_oid: str, agents_oid: str) -> str:
    """Return canonical sha256 digest of (M:.agents/orchestration.md, M:AGENTS.md) blob OIDs."""
    return sha256(f"{orch_oid}\0{agents_oid}".encode("ascii")).hexdigest()


def policy_blob_oid_from_graphql(repo_data):
    """Extract policy_blob_oid from GraphQL repository object fields.

    Returns (present, digest):
    - (False, None) when the response omitted both fields (e.g. legacy mock).
    - (True, digest) when both fields were queried and resolved cleanly (absent -> '').
    - (True, None) on malformed or non-Blob objects (fail-closed).
    """
    if not isinstance(repo_data, dict):
        return False, None
    if "orchestrationBlob" not in repo_data and "agentsBlob" not in repo_data:
        return False, None
    oids = []
    for field in ("orchestrationBlob", "agentsBlob"):
        entry = repo_data.get(field)
        if entry is None:
            oids.append("")
            continue
        if not isinstance(entry, dict):
            return True, None
        typename = entry.get("__typename")
        if typename is not None and typename != "Blob":
            return True, None
        oid = entry.get("oid")
        if not isinstance(oid, str) or not _HEX_OID.fullmatch(oid.lower()):
            return True, None
        oids.append(oid.lower())
    return True, policy_blob_digest(oids[0], oids[1])


def policy_blob_oid_local(core, repo_dir, commit):
    """Compute policy_blob_oid from committed Git tree entries at `commit` (fail-closed -> None)."""
    if not isinstance(commit, str) or not core.COMMIT_SHA.fullmatch(commit.lower()):
        return None
    commit = commit.lower()

    def read_bytes(*args):
        return subprocess.check_output(
            ["git", "--no-replace-objects", *args],
            cwd=repo_dir,
            stderr=subprocess.DEVNULL,
            env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
        )

    def object_read(*args):
        return core._git_read(repo_dir, ("policy-blob", args), lambda: read_bytes(*args))

    def ls_tree(revision, *paths):
        rows = object_read("ls-tree", "-z", revision, "--", *paths)
        result = {}
        for row in rows.split(b"\0")[:-1]:
            meta, _, name = row.partition(b"\t")
            parts = meta.split()
            if len(parts) != 3:
                return None
            mode, _, sha = parts
            result[name.decode("ascii")] = (mode, sha.decode("ascii").lower())
        return result

    try:
        if object_read("cat-file", "-t", commit) != b"commit\n":
            return None
        root = ls_tree(commit, ".agents", "AGENTS.md")
        if root is None:
            return None
        orch_oid = ""
        if ".agents" in root:
            mode, tree_sha = root[".agents"]
            if mode != b"040000":
                return None
            sub = ls_tree(tree_sha, "orchestration.md")
            if sub is None:
                return None
            if "orchestration.md" in sub:
                fmode, fsha = sub["orchestration.md"]
                if fmode not in (b"100644", b"100755") or not _HEX_OID.fullmatch(fsha):
                    return None
                orch_oid = fsha
        agents_oid = ""
        if "AGENTS.md" in root:
            fmode, fsha = root["AGENTS.md"]
            if fmode not in (b"100644", b"100755") or not _HEX_OID.fullmatch(fsha):
                return None
            agents_oid = fsha
        return policy_blob_digest(orch_oid, agents_oid)
    except (OSError, subprocess.CalledProcessError, UnicodeError, ValueError):
        return None


def _clear_git_cache(core):
    cache = core._git_cache.get()
    if cache is not None:
        cache.clear()


def ensure_commits_local(core, repo_dir, item, shas, *, pr_head=None, adapter=None):
    """Fetch missing commit SHAs read-only without mutating any local ref.

    Returns the set of SHAs fetched during this call.
    """
    missing = []
    for raw in shas:
        if isinstance(raw, str):
            sha = raw.lower()
            if core.COMMIT_SHA.fullmatch(sha) and sha not in missing and not core._review_commit(repo_dir, sha):
                missing.append(sha)
    if not missing or len(missing) > AUTO_FETCH_MAX_SHAS:
        return set()
    remote = next(core._checkout_forge_remotes(repo_dir, item.repo), None) if item else None
    if not remote:
        return set()
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    base_cmd = [
        "git", "-C", repo_dir, "fetch",
        "--no-write-fetch-head", "--no-auto-maintenance", "--no-tags",
        "--refmap=", "--no-recurse-submodules", "--no-prune", "--no-prune-tags",
        "--", remote,
    ]
    fetched = set()
    for sha in missing:
        try:
            subprocess.run(
                [*base_cmd, sha], env=env, stdin=subprocess.DEVNULL,
                capture_output=True, text=True, check=False, timeout=AUTO_FETCH_TIMEOUT,
            )
            _clear_git_cache(core)
        except (OSError, subprocess.SubprocessError):
            pass
        if core._review_commit(repo_dir, sha):
            fetched.add(sha)
            continue
        if (pr_head and sha == pr_head.lower() and item and item.item_id.isdecimal()
                and (adapter == "github" or item.repo.startswith("github.com/"))):
            try:
                subprocess.run(
                    [*base_cmd, f"refs/pull/{item.item_id}/head"], env=env, stdin=subprocess.DEVNULL,
                    capture_output=True, text=True, check=False, timeout=AUTO_FETCH_TIMEOUT,
                )
                _clear_git_cache(core)
            except (OSError, subprocess.SubprocessError):
                pass
            if core._review_commit(repo_dir, sha):
                fetched.add(sha)
    return fetched


def is_base_invariant(
    core,
    repo_dir,
    *,
    old_tip,
    new_tip,
    head,
    reviewed_base,
    expected_policy_blob=None,
    live_policy_blob=None,
    item=None,
    adapter=None,
):
    """Verify M1 -> M2 base invariance under Merge Queue (fail-closed).

    Returns (True, None) iff:
    - M1 is an ancestor of M2 (no force-push),
    - head is not already contained in M2,
    - unique merge-base(M2, head) == reviewed_base,
    - policy_blob_oid(M1) == policy_blob_oid(M2) (and matches GraphQL blob OID if present).
    """
    if not (old_tip and new_tip and head and reviewed_base):
        return False, "forge range changed"
    old_tip, new_tip, head, reviewed_base = (
        old_tip.lower(), new_tip.lower(), head.lower(), reviewed_base.lower(),
    )
    if old_tip == new_tip:
        if expected_policy_blob and live_policy_blob is not None and live_policy_blob != expected_policy_blob:
            return False, "target policy changed on base branch"
        return True, None
    if expected_policy_blob and live_policy_blob is not None and live_policy_blob != expected_policy_blob:
        return False, "target policy changed on base branch"
    ensure_commits_local(core, repo_dir, item, (old_tip, new_tip, head), pr_head=head, adapter=adapter)
    if not (core._review_commit(repo_dir, old_tip) and core._review_commit(repo_dir, new_tip)
            and core._review_commit(repo_dir, head)):
        return False, "moved target commit could not be fetched"
    if core._git(repo_dir, "--no-replace-objects", "merge-base", "--is-ancestor", old_tip, new_tip)[0] != 0:
        return False, "target branch was force-pushed"
    if core._git(repo_dir, "--no-replace-objects", "merge-base", "--is-ancestor", head, new_tip)[0] == 0:
        return False, "PR head is already contained in target branch"
    new_merge_base = core._landing_preflight.resolve_review_base(core, repo_dir, head, target_tip=new_tip).base
    if new_merge_base != reviewed_base:
        return False, "merge-base changed on target branch"
    old_blob = expected_policy_blob or policy_blob_oid_local(core, repo_dir, old_tip)
    new_blob = policy_blob_oid_local(core, repo_dir, new_tip)
    if not old_blob or not new_blob:
        return False, "target policy blob could not be verified"
    if old_blob != new_blob or (live_policy_blob is not None and live_policy_blob != old_blob):
        return False, "target policy changed on base branch"
    return True, None


def _strict_non_base_equal(left, right):
    keys = ("repo", "target", "base_ref", "head", "merge_queue", "linked_issues", "draft")
    return all(left.get(k) == right.get(k) for k in keys)


def verify_live_range(
    core,
    repo_dir,
    current,
    live,
    *,
    reviewed_base,
    use_queue,
    merged_result_check=None,
    adapter=None,
    item=None,
    expected_policy_blob=None,
    retry_exc=ValueError,
    drift_message="forge range changed before execution",
):
    """Validate `live` against `current`, allowing policy-blob-invariant M1 -> M2 only under Merge Queue."""
    if not _strict_non_base_equal(live, current):
        raise retry_exc(drift_message)
    if live["base"] == current["base"]:
        live_blob = live.get("policy_blob_oid")
        if expected_policy_blob and live_blob is not None and live_blob != expected_policy_blob:
            raise retry_exc("target policy changed on base branch before execution")
        return live
    if not (use_queue and not merged_result_check):
        raise retry_exc("forge range changed before execution")
    ok, reason = is_base_invariant(
        core,
        repo_dir,
        old_tip=current["base"],
        new_tip=live["base"],
        head=current["head"],
        reviewed_base=reviewed_base,
        expected_policy_blob=expected_policy_blob or current.get("policy_blob_oid"),
        live_policy_blob=live.get("policy_blob_oid"),
        item=item,
        adapter=adapter,
    )
    if not ok:
        raise retry_exc(f"{reason} before execution")
    return live


def target_lock_path(ledger_path, target):
    """Per-target execution lock path (`land.<sha256(target)>.lock`) in the ledger directory."""
    directory = os.path.dirname(os.path.realpath(ledger_path))
    os.makedirs(directory, exist_ok=True)
    digest = sha256(str(target).encode("utf-8")).hexdigest()
    return os.path.join(directory, f"land.{digest}.lock")


def merge_queue_checks_regime(policy):
    """Return effective Merge-queue-checks regime: auto | before-enqueue | in-queue."""
    value = policy.get("Merge-queue-checks") if isinstance(policy, dict) else None
    return value if value in ("auto", "before-enqueue", "in-queue") else "auto"


def wait_checks_config():
    """Return bounded (base_seconds, max_seconds, budget_seconds) for --wait-checks polling."""
    def _float(name, default, low, high):
        try:
            value = float(os.environ.get(name, default))
        except (TypeError, ValueError):
            return default
        return max(low, min(high, value))

    base = _float("AO_WAIT_CHECKS_BASE_SECONDS", 5.0, 0.005, 60.0)
    ceiling = _float("AO_WAIT_CHECKS_MAX_SECONDS", 30.0, base, 120.0)
    budget = _float("AO_WAIT_CHECKS_BUDGET_SECONDS", 600.0, base, 3600.0)
    return base, ceiling, budget


def align_saved_receipt(core, a, repo_dir, item, current, saved, *, use_queue, merged_check, policy_blob, fresh_receipt):
    """Validate and align `saved` base_tip when queue base-invariance permits M1 -> M2."""
    if use_queue and saved["decision"] == "queued":
        aligned = dict(saved, base_tip=current["base"])
        if policy_blob and "policy_blob_oid" not in aligned:
            aligned["policy_blob_oid"] = policy_blob
        return aligned
    if use_queue and not merged_check and saved["decision"] == "land" and saved.get("base_tip") != current["base"]:
        ok, reason = is_base_invariant(
            core, repo_dir, old_tip=saved.get("base_tip"), new_tip=current["base"], head=current["head"],
            reviewed_base=a.base, expected_policy_blob=saved.get("policy_blob_oid"), item=item, adapter=a.adapter,
        )
        if not ok:
            raise ValueError(f"{reason}; rerun {fresh_receipt}")
        return dict(saved, base_tip=current["base"], **({"policy_blob_oid": policy_blob} if policy_blob else {}))
    return saved


def execute_queue_or_merge(
    core, a, repo_dir, item, current, raw_saved, decision, inputs, adapter_attestation,
    gate, *, use_queue, policy_blob, status_command, fresh_receipt, suffix,
):
    """Run locked live-recheck and queue/merge execution for receipt-backed landing."""
    status = adapter_attestation and adapter_attestation.get("signal", "").startswith("status:review/cross-family/")
    ledger_path = core._opt_str(a, "ledger") or core.def_ledger(core._opt_str(a, "assets") or core.def_assets())
    regime = inputs.get("merge_queue_checks") or "auto"
    merged_check = inputs.get("merged_result_check")
    with core._file_lock(target_lock_path(ledger_path, current["target"])):
        live = core._landing_preflight._landing_forge_call(
            core, a, "read", attestation=None if status else adapter_attestation,
        )
        try:
            live = verify_live_range(
                core, repo_dir, current, live, reviewed_base=a.base, use_queue=use_queue,
                merged_result_check=merged_check, adapter=a.adapter, item=item, expected_policy_blob=policy_blob,
            )
        except ValueError as exc:
            raise ValueError(f"{exc}; rerun {fresh_receipt}") from None
        core._sibling_module("orch_identity_admission").validate_effect(core, live=live)
        core._sibling_module("orch_identity_shadow_router").observe_landing_execution(
            core, a, reader="landing_preflight", current=current, recheck_live=live, active_allow=True,
        )
        if decision["decision"] == "queued":
            gate.passed()
            core._action("receipt confirms queued; check current status with " + status_command + suffix)
            return None
        operation = "queue" if use_queue else a.operation
        if use_queue:
            queue_receipt = core._sibling_module("orch_landing_queue_receipt")
            print("status: " + status_command)
            if a.adapter == "github":
                queue_receipt.queue_with_github(
                    core, a, live, live, decision, adapter_attestation, inputs["land"],
                    regime=regime, merged_result_check=merged_check, reviewed_base=a.base,
                    repo_dir=repo_dir, expected_policy_blob=policy_blob,
                )
                return "queued; run the status command above" + suffix
            return queue_receipt.queue_with_executable(
                core, a, current, live, raw_saved, decision, adapter_attestation,
                regime=regime, merged_result_check=merged_check, reviewed_base=a.base,
                repo_dir=repo_dir, expected_policy_blob=policy_blob,
            ) + suffix
        core._landing_preflight._landing_forge_call(core, a, operation, live, attestation=adapter_attestation)
        final_action = ("queued" if operation == "queue" else "merged") + suffix
        if operation == "merge":
            final_action += core._sibling_module("orch_worktrees").landing_advice(core, a, current["head"])
        return final_action


def check_preflight_receipt(core, a, repo_dir, item, current, coordinates, saved, fresh_receipt):
    """Validate receipt coordinates during preflight, permitting policy-blob-invariant queue base advance."""
    base_ok = saved.get("decision") == "queued"
    if not base_ok and saved.get("decision") == "land" and saved.get("queue") is True and saved.get("base_tip") != current["base"]:
        ok, reason = is_base_invariant(
            core, repo_dir, old_tip=saved.get("base_tip"), new_tip=current["base"], head=current["head"],
            reviewed_base=saved.get("base"), expected_policy_blob=saved.get("policy_blob_oid"),
            item=item, adapter=a.adapter,
        )
        if not ok:
            raise ValueError(f"{reason}; rerun {fresh_receipt}")
        a._queue_base_invariant = current["base"]
        base_ok = True
    if any(saved.get(key) != value for key, value in coordinates.items() if key != "base_tip" or not base_ok):
        raise ValueError(f"receipt does not match the forge range or item; rerun {fresh_receipt}")

