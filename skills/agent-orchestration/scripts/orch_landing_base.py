"""Policy-Blob-Hash base invariance, safe read-only SHA auto-fetch, and per-target landing locks."""

from __future__ import annotations

from contextlib import ExitStack, contextmanager
from hashlib import sha256
import json
import os
import random
import re
import subprocess
import time


POLICY_FILES = (".agents/orchestration.md", "AGENTS.md")
AUTO_FETCH_TIMEOUT = 15
AUTO_FETCH_MAX_SHAS = 4
_HEX_OID = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
_SHA256_HEX = re.compile(r"[0-9a-f]{64}")


class LedgerRecheckHold(Exception):
    """Stop before a remote mutation when a post-read ledger recheck holds landing."""

    def __init__(self, rc):
        super().__init__(f"ledger recheck held ({rc})")
        self.rc = rc


def remaining_deadline(deadline, *, cap=None):
    """Return remaining seconds until monotonic `deadline`, raising TimeoutError once expired."""
    if deadline is None:
        return cap
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError("wait-checks budget expired")
    return min(left, cap) if cap is not None else left


def valid_policy_blob_oid(value) -> bool:
    """Return True iff `value` is a canonical 64-hex-char SHA-256 policy blob digest."""
    return isinstance(value, str) and bool(_SHA256_HEX.fullmatch(value))


def canonical_linked_issues(raw) -> tuple[str, ...]:
    """Return sorted deduplicated linked-issue refs."""
    if not raw:
        return ()
    return tuple(sorted({ref for ref in raw if isinstance(ref, str) and ref}))


def policy_blob_digest(orch_oid: str, agents_oid: str) -> str:
    """Return canonical sha256 digest of (M:.agents/orchestration.md, M:AGENTS.md) blob OIDs."""
    return sha256(f"{orch_oid}\0{agents_oid}".encode("ascii")).hexdigest()


def policy_blob_oid_from_graphql(repo_data):
    """Extract policy_blob_oid from GraphQL repository object fields (fail-closed on omission).

    Returns (complete, digest):
    - (False, None) when either orchestrationBlob or agentsBlob key was omitted.
    - (True, digest) when both keys are present (JSON null -> absent sentinel '').
    - (True, None) when either entry is malformed or not a Blob.
    """
    if not isinstance(repo_data, dict):
        return False, None
    if "orchestrationBlob" not in repo_data or "agentsBlob" not in repo_data:
        return False, None
    oids = []
    for field in ("orchestrationBlob", "agentsBlob"):
        entry = repo_data[field]
        if entry is None:
            oids.append("")
            continue
        if not isinstance(entry, dict):
            return True, None
        if entry.get("__typename") != "Blob":
            return True, None
        oid = entry.get("oid")
        if not isinstance(oid, str) or not _HEX_OID.fullmatch(oid.lower()):
            return True, None
        oids.append(oid.lower())
    return True, policy_blob_digest(oids[0], oids[1])


def base_tip_oid_from_graphql(repo_data):
    """Extract exact base branch commit OID from GraphQL `baseRef { target { oid } }`."""
    if not isinstance(repo_data, dict) or "baseRef" not in repo_data:
        return None
    ref = repo_data["baseRef"]
    target = ref.get("target") if isinstance(ref, dict) else None
    oid = target.get("oid") if isinstance(target, dict) else None
    return oid.lower() if isinstance(oid, str) and _HEX_OID.fullmatch(oid.lower()) else None


def policy_blob_oid_local(core, repo_dir, commit, *, deadline=None):
    """Compute policy_blob_oid from committed Git tree entries at `commit` (fail-closed -> None)."""
    if not isinstance(commit, str) or not core.COMMIT_SHA.fullmatch(commit.lower()):
        return None
    commit = commit.lower()

    def read_bytes(*args):
        dl = deadline if deadline is not None else core._git_deadline.get()
        return subprocess.check_output(
            ["git", "--no-replace-objects", *args],
            cwd=repo_dir,
            stderr=subprocess.DEVNULL,
            env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
            timeout=remaining_deadline(dl),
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
    except (OSError, TimeoutError, subprocess.SubprocessError, UnicodeError, ValueError):
        return None


def _clear_git_cache(core):
    cache = core._git_cache.get()
    if cache is not None:
        cache.clear()


def ensure_commits_local(core, repo_dir, item, shas, *, pr_head=None, adapter=None, timeout=None, deadline=None):
    """Fetch missing commit SHAs read-only without mutating any local ref."""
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
    cap = AUTO_FETCH_TIMEOUT if timeout is None else max(0.05, min(float(AUTO_FETCH_TIMEOUT), float(timeout)))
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
            per_fetch = remaining_deadline(deadline, cap=cap)
        except TimeoutError:
            break
        try:
            subprocess.run(
                [*base_cmd, sha], env=env, stdin=subprocess.DEVNULL,
                capture_output=True, text=True, check=False, timeout=per_fetch,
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
                per_fetch = remaining_deadline(deadline, cap=cap)
            except TimeoutError:
                break
            try:
                subprocess.run(
                    [*base_cmd, f"refs/pull/{item.item_id}/head"], env=env, stdin=subprocess.DEVNULL,
                    capture_output=True, text=True, check=False, timeout=per_fetch,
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
    require_expected_policy_blob=False,
    timeout=None,
    deadline=None,
):
    """Verify M1 -> M2 base invariance and committed policy file modes under Merge Queue."""
    if not (old_tip and new_tip and head and reviewed_base):
        return False, "forge range changed"
    if require_expected_policy_blob and not valid_policy_blob_oid(expected_policy_blob):
        return False, "receipt lacks a valid policy_blob_oid anchor"
    if expected_policy_blob is not None and not valid_policy_blob_oid(expected_policy_blob):
        return False, "invalid policy_blob_oid anchor"
    old_tip, new_tip, head, reviewed_base = (
        old_tip.lower(), new_tip.lower(), head.lower(), reviewed_base.lower(),
    )
    if expected_policy_blob and live_policy_blob is not None and live_policy_blob != expected_policy_blob:
        return False, "target policy changed on base branch"
    ensure_commits_local(
        core, repo_dir, item, (old_tip, new_tip, head), pr_head=head, adapter=adapter,
        timeout=timeout, deadline=deadline,
    )
    if not (core._review_commit(repo_dir, old_tip) and core._review_commit(repo_dir, new_tip)
            and core._review_commit(repo_dir, head)):
        return False, "moved target commit could not be fetched"
    old_blob = policy_blob_oid_local(core, repo_dir, old_tip, deadline=deadline)
    new_blob = policy_blob_oid_local(core, repo_dir, new_tip, deadline=deadline)
    if not old_blob or not new_blob:
        return False, "target policy blob could not be verified"
    if expected_policy_blob and old_blob != expected_policy_blob:
        return False, "receipt policy_blob_oid does not match original base tip"
    if old_blob != new_blob or (live_policy_blob is not None and live_policy_blob != old_blob):
        return False, "target policy changed on base branch"
    if old_tip == new_tip:
        return True, None
    try:
        old_anc_rc, _ = core._git(repo_dir, "--no-replace-objects", "merge-base", "--is-ancestor",
                                  old_tip, new_tip, timeout=remaining_deadline(deadline))
        if old_anc_rc != 0:
            return False, "target branch was force-pushed"
        head_anc_rc, _ = core._git(repo_dir, "--no-replace-objects", "merge-base", "--is-ancestor",
                                   head, new_tip, timeout=remaining_deadline(deadline))
        if head_anc_rc == 0:
            return False, "PR head is already contained in target branch"
        new_merge_base = core._landing_preflight.resolve_review_base(
            core, repo_dir, head, target_tip=new_tip, deadline=deadline).base
    except TimeoutError:
        return False, "wait-checks budget expired"
    if new_merge_base != reviewed_base:
        return False, "merge-base changed on target branch"
    return True, None


def _strict_non_base_equal(left, right):
    keys = ("repo", "target", "base_ref", "head", "merge_queue", "draft")
    if any(left.get(k) != right.get(k) for k in keys):
        return False
    return canonical_linked_issues(left.get("linked_issues")) == canonical_linked_issues(right.get("linked_issues"))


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
    timeout=None,
    deadline=None,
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
        timeout=timeout,
        deadline=deadline,
    )
    if not ok:
        raise retry_exc(f"{reason} before execution")
    return live


class LandingLockUnusable(OSError):
    """A landing lock file that cannot be opened or locked; a held one is waited for instead."""


class LandingLockBusy(LandingLockUnusable):
    """No lock within the ceiling, or no unchanged ledger within the attempts; the message is the action."""

    is_action = True


def lock_file_path(directory, name):
    """`name` in the real `directory`, or in its nearest ancestor where SQLite can open it (504 bytes: 512 less `-journal`)."""
    while len(os.fsencode(path := os.path.join(directory, name))) > 504:
        directory = os.path.dirname(directory)
    return path


def sqlite_lock_path(target, prefix):
    """SQLite sidecar for a canonical target, with a prefixed digest when the journal path would be too long."""
    lock = target + ".lock.sqlite"
    if len(os.fsencode(lock)) <= 504 and len(os.fsencode(os.path.basename(lock))) <= 255 - len("-journal"):
        return lock
    return lock_file_path(
        os.path.dirname(target), f"{prefix}.{sha256(os.fsencode(target)).hexdigest()}.lock.sqlite")


def target_lock_path(ledger_path, target):
    """Per-target execution lock (`land.<sha256(target)>.lock.sqlite`, shared with the engine) beside the ledger."""
    directory = os.path.dirname(os.path.realpath(ledger_path))
    os.makedirs(directory, exist_ok=True)
    digest = sha256(str(target).encode("utf-8")).hexdigest()
    return lock_file_path(directory, f"land.{digest}.lock.sqlite")


def queue_lock_path(attempt):
    """The queue attempt's lock `land-queue.<sha256(attempt)>.lock.sqlite`, beside the receipt."""
    return lock_file_path(os.path.dirname(attempt), f"land-queue.{sha256(os.fsencode(attempt)).hexdigest()}.lock.sqlite")


def reviews_lock_path(ledger_path):
    """`<realpath(ledger)>.reviews.lock.sqlite`, or `reviews.<sha256(realpath)>.lock.sqlite` by `lock_file_path` where SQLite cannot open that."""
    lock = (real := os.path.realpath(ledger_path)) + ".reviews.lock.sqlite"
    if len(os.fsencode(lock)) <= 504 and len(os.fsencode(os.path.basename(lock))) <= 255 - len("-journal"):
        return lock
    return lock_file_path(os.path.dirname(real), f"reviews.{sha256(os.fsencode(real)).hexdigest()}.lock.sqlite")


def reviews_lock(core, ledger_path, deadline=None, snapshot=None):
    """The ledger's reviews lock, shared with the engine and waited for as `bounded_file_lock` waits.

    `snapshot`, as `(snap, store, invalidates, reload)`, holds it only on an unchanged ledger."""
    path = reviews_lock_path(ledger_path)
    return bounded_file_lock(core, path, deadline) if snapshot is None else _unchanged_lock(core, path, deadline, *snapshot)


@contextmanager
def _unchanged_lock(core, path, deadline, snap, store, invalidates, reload):
    """A change seen after the wait is reloaded outside the lock. Yields None, or `reload`'s hold code."""
    for _ in range(8):
        with ExitStack() as held:
            held.enter_context(bounded_file_lock(core, path, deadline))
            inv = invalidates()
            if (not core._sibling_module("orch_review_cap").refresh_locked_scope(core, inv)
                    and (snap._current_revision(store) == snap._revision or snap.advance_if_unaffected(store, inv))):
                yield None
                return
        snap.invalidate()
        snap.ensure_loaded(store)
        if (hold := reload()) is not None:
            yield hold
            return
    raise LandingLockBusy("rerun the command; review ledger changed continuously")


def lock_hold(a, gate, exc):
    if isinstance(exc, ValueError):
        reason, detail = "review-identity", str(exc)
    elif isinstance(exc, TimeoutError):
        reason, detail = "checks-pending", "wait-checks budget expired"
    else:
        reason = "review-ledger"
        detail = str(exc) if isinstance(exc, LandingLockBusy) else "restore access to the review ledger"
    a._last_hold_reason = reason
    return gate.hold(reason, f"hold landing; {detail}")


def _lock_ceiling():
    raw = (os.environ.get("AO_REVIEWS_LOCK_TIMEOUT_MS") or "").strip()
    return time.monotonic() + (int(raw) if raw.isascii() and raw.isdigit() and int(raw) > 0 else 60_000) / 1000


@contextmanager
def bounded_file_lock(core, path, deadline=None):
    """Exclusive lock; a `.lock.sqlite` one is polled with jittered backoff, up to `deadline` or else a 60 s ceiling."""
    sqlite = path.endswith(".lock.sqlite")
    if deadline is None and not sqlite:
        with core._file_lock(path):
            yield
        return
    lock = core._sqlite_lock if sqlite else core._file_lock
    pause, ceiling = 0.01, _lock_ceiling()
    while True:
        with ExitStack() as held:
            try:
                acquired = held.enter_context(lock(path, blocking=False))
            except OSError as exc:
                if not sqlite:
                    raise
                raise LandingLockUnusable(f"landing lock {path} is unusable ({exc.strerror or exc}); make it a regular 0600 file you own in a writable directory, then retry") from exc
            if acquired:
                yield
                return
        remaining = (ceiling if deadline is None else deadline) - time.monotonic()
        if remaining <= 0:
            if deadline is None:
                raise LandingLockBusy(f"wait for the orch process holding {path}, then rerun; the lock stayed busy")
            raise TimeoutError("wait-checks budget expired while waiting for lock")
        time.sleep(min(pause * random.uniform(0.75, 1.25), remaining))
        pause = min(pause * 2, 0.1)


def attempt_marker_path(ledger_path, adapter, target, base_ref, head, operation):
    """Per-(adapter, target, base_ref, head, operation) durable mutation marker path."""
    directory = os.path.dirname(os.path.realpath(ledger_path))
    os.makedirs(directory, exist_ok=True)
    digest = sha256(json.dumps([adapter, target, base_ref, head, operation]).encode("utf-8")).hexdigest()
    return os.path.join(directory, f"land-attempt.{digest}.json")


def read_attempt_marker(core, path):
    try:
        data = core._read_json(path)
    except (OSError, ValueError, RecursionError):
        return None
    return data if isinstance(data, dict) else None


def write_attempt_marker(core, path, payload):
    core._atomic_text(path, json.dumps(payload, sort_keys=True) + "\n", mode=0o600, transient=True)


def clear_attempt_marker(path):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def ledger_revision(store):
    paths = (store.path, store.usage) if store.ordered() else (store.path,)
    return store.revision(paths)


def landing_invalidates(core, a, preflight, policy, snap):
    state = core._sibling_module("orch_identity_shadow_router")._active_state(core)
    refs = [r for r in (policy.ref, (policy.legacy_item or {}).get("ref"), *vars(a).get("_linked_issues", ()), *(preflight.prepared.state.get("linked_issues", ()) if preflight.prepared else ()), *(state.context.get("linked_issue_live_links") or () if state else ())) if isinstance(r, str) and r]
    nums = {m for r in refs for m in re.findall(r"\d+", r)}
    runs = [(policy.attestation or {}).get("run_id"), *(it.entry.run_id for it in (state.bundle.snapshot.candidates if state and state.bundle else ()))]
    if snap and snap._loaded and nums:
        runs.extend(row.get(k) for _, row in snap._entries if any(m in nums for m in re.findall(r"\d+", str(row.get("ref") or ""))) for k in ("run_id", "worker_run", "selection", "review_run"))
    return core._sibling_module("orch_identity_admission").tail_invalidates(core, repos=(policy.repo, *policy.names, *policy.trusted_names, (policy.legacy_item or {}).get("repo")), refs=refs, nums=nums, aliases=policy.aliases, assets=policy.raw_assets, runs=runs)


def recheck_ledger_before_execution(core, a, ledger_path, *, deadline=None, on_stable=None):
    """Verify under a brief reviews lock that ledger evidence has not changed; loop on concurrent writes."""
    if vars(a).get("_landing_evidence_revision") is None or vars(a).get("_revalidate_ledger_decision") is None:
        if on_stable is not None:
            on_stable()
        return None
    store, lock_path, snap_mod = core._ledger.backend(ledger_path), reviews_lock_path(ledger_path), core._sibling_module("orch_ledger_snapshot")
    for _ in range(8):
        with bounded_file_lock(core, lock_path, deadline=deadline):
            current_rev, old_rev, inv = ledger_revision(store), vars(a).get("_landing_evidence_revision"), vars(a).get("_landing_invalidates")
            if current_rev == old_rev or (store._unaffected(old_rev, current_rev, store.path, inv, validate=True) and not core._sibling_module("orch_review_cap").refresh_locked_scope(core, inv)):
                if current_rev != old_rev and (snap := snap_mod.active_for(ledger_path)) and (snap._loaded or snap._decisions_loaded):
                    snap._revision = current_rev
                a._landing_evidence_revision = current_rev
                if on_stable is not None:
                    on_stable()
                return None
        snap_mod.invalidate_active(ledger_path)
        router = core._sibling_module("orch_identity_shadow_router")
        if state := router._active_state(core):
            state.context.pop("shadow_rows", None)
            core._refs.current_change().source_requests.clear()
            router.configure_context(core, force_refresh=True)
        if snap := snap_mod.active_for(ledger_path):
            snap.ensure_loaded(store)
        a._landing_evidence_revision = snap._revision if snap else current_rev
        if refresh_inv := vars(a).get("_refresh_landing_invalidates"):
            a._landing_invalidates = refresh_inv()
        if hold_rc := a._revalidate_ledger_decision():
            return hold_rc
    core._action("hold landing; review ledger changed continuously during verification; rerun land-check")
    return 3


def append_merge_chain_checked(core, a, policy, gate, decision, evidence):
    """Append merge-review-chain only while the reviews lock confirms revision stability."""
    store = core._ledger.backend(policy.ledger_path)
    lock_path = reviews_lock_path(policy.ledger_path)
    os.makedirs(os.path.dirname(lock_path), exist_ok=True)
    appended_chain = [evidence.chain]

    def do_append():
        state = vars(a).get("_revalidated_chain_state")
        chain = state[0] if state is not None else evidence.chain
        head = state[1] if state is not None else evidence.head
        attempt = state[2] if state is not None else decision.attempt
        appended_chain[0] = chain
        if not chain:
            return
        entry = {"event": "merge-review-chain", "repo": policy.repo, "ref": policy.ref, "head": head, **chain}
        if "review_run" in entry and attempt:
            entry["review_run"] = attempt
        core._append_ledger(policy.ledger_path, {**entry, "ts": policy.now.isoformat(timespec="seconds")}, tuple(entry))
        a._landing_evidence_revision = ledger_revision(store)

    try:
        if vars(a).get("_landing_evidence_revision") is None:
            with bounded_file_lock(core, lock_path):
                do_append()
        elif hold_rc := recheck_ledger_before_execution(
            core, a, policy.ledger_path, deadline=vars(a).get("_wait_checks_deadline"), on_stable=do_append,
        ):
            return hold_rc
    except (OSError, UnicodeError, ValueError) as exc:
        return gate.hold("merge-chain-ledger", f"hold landing; {exc}" if isinstance(exc, LandingLockBusy) else
                         f"hold landing; restore write access to {policy.ledger_path}, then rerun land-check with the same range")
    for sha in (appended_chain[0] or {}).get("merges", ()):
        gate.defer_reminder(lambda _, sha=sha: f"chained merge {sha}")
    return None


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
    budget = _float("AO_WAIT_CHECKS_BUDGET_SECONDS", 600.0, 0.01, 3600.0)
    return base, ceiling, budget


def align_saved_receipt(core, a, repo_dir, item, current, saved, *, use_queue, merged_check, policy_blob, fresh_receipt):
    """Validate and align `saved` base_tip when queue base-invariance permits M1 -> M2."""
    if use_queue and saved["decision"] == "queued":
        aligned = dict(saved, base_tip=current["base"])
        if policy_blob and "policy_blob_oid" not in aligned:
            aligned["policy_blob_oid"] = policy_blob
        return aligned
    if use_queue and not merged_check and saved["decision"] == "land" and saved.get("base_tip") != current["base"]:
        saved_blob = saved.get("policy_blob_oid")
        if not valid_policy_blob_oid(saved_blob):
            raise ValueError(f"receipt lacks a valid policy_blob_oid anchor; rerun {fresh_receipt}")
        ok, reason = is_base_invariant(
            core, repo_dir, old_tip=saved.get("base_tip"), new_tip=current["base"], head=current["head"],
            reviewed_base=a.base, expected_policy_blob=saved_blob, item=item, adapter=a.adapter,
            require_expected_policy_blob=True,
        )
        if not ok:
            raise ValueError(f"{reason}; rerun {fresh_receipt}")
        return dict(saved, base_tip=current["base"])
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
    with bounded_file_lock(core, target_lock_path(ledger_path, current["target"])):
        live = core._landing_preflight._landing_forge_call(
            core, a, "read", attestation=None if status else adapter_attestation,
        )
        if a.adapter == "github":
            if use_queue:
                live = dict(live, linked_issues=list(canonical_linked_issues(current.get("linked_issues"))))
            else:
                issues = core._sibling_module("orch_landing").github_closing_issues(
                    current["target"], expected_head=live["head"], expected_base_ref=live["base_ref"],
                )
                live = dict(live, linked_issues=list(issues))
        try:
            live = verify_live_range(
                core, repo_dir, current, live, reviewed_base=a.base, use_queue=use_queue,
                merged_result_check=merged_check, adapter=a.adapter, item=item, expected_policy_blob=policy_blob,
            )
        except ValueError as exc:
            raise ValueError(f"{exc}; rerun {fresh_receipt}") from None
        if recheck_hold := recheck_ledger_before_execution(core, a, ledger_path):
            return ("recheck-hold", recheck_hold)
        core._sibling_module("orch_identity_admission").validate_effect(core, live=live, verified_base=current["base"])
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

            def before_mutate():
                if hold_rc := recheck_ledger_before_execution(core, a, ledger_path):
                    raise LedgerRecheckHold(hold_rc)

            try:
                if a.adapter == "github":
                    outcome = queue_receipt.queue_with_github(
                        core, a, live, live, decision, adapter_attestation, inputs["land"],
                        regime=regime, merged_result_check=merged_check, reviewed_base=a.base,
                        repo_dir=repo_dir, expected_policy_blob=policy_blob, before_mutate=before_mutate,
                    )
                    return f"{outcome or 'queued'}; run the status command above" + suffix
                return queue_receipt.queue_with_executable(
                    core, a, current, live, raw_saved, decision, adapter_attestation,
                    regime=regime, merged_result_check=merged_check, reviewed_base=a.base,
                    repo_dir=repo_dir, expected_policy_blob=policy_blob, before_mutate=before_mutate,
                ) + suffix
            except LedgerRecheckHold as hold:
                return ("recheck-hold", hold.rc)
        core._landing_preflight._landing_forge_call(core, a, operation, live, attestation=adapter_attestation)
        final_action = ("queued" if operation == "queue" else "merged") + suffix
        if operation == "merge":
            final_action += core._sibling_module("orch_worktrees").landing_advice(core, a, current["head"])
        return final_action


def run_executable_adapter(core, a, operation, request, current, *, recover_queue=False, pending_checks=(),
                           timeout=None, deadline=None):
    """Run an executable forge adapter with absolute deadline enforcement and rejection classification."""
    eff_timeout = timeout
    if deadline is not None:
        left = deadline - time.monotonic()
        if left <= 0:
            if operation in ("queue", "merge"):
                module = core._sibling_module("orch_landing")
                raise module.PendingRequiredChecks(current["head"], list(pending_checks) or ["required checks"])
            raise ValueError(f"forge adapter {operation} timed out")
        eff_timeout = min(left, timeout) if timeout is not None else left
    try:
        result = subprocess.run(
            [os.path.abspath(os.path.expanduser(a.adapter))], input=json.dumps(request),
            capture_output=True, encoding="utf-8", check=True, timeout=eff_timeout,
        )
        return json.loads(result.stdout) if operation in ("read", "status") else None
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        if operation in ("queue", "merge"):
            module = core._sibling_module("orch_landing")
            if operation == "queue" and module.is_pending_checks_rejection(exc, known_pending=pending_checks):
                raise module.PendingRequiredChecks(
                    current["head"], list(pending_checks) or ["required checks"],
                ) from None
            error = module.LandingRetry
            if (recover_queue or isinstance(exc, subprocess.TimeoutExpired)) and not module.adapter_queue_rejected(exc):
                error = module.QueueOutcomeUnknown
            detail = module._command_error(exc, "adapter", redact=core._ledger.redact_secret_values)
            raise error(f"forge adapter {operation} failed: {detail}") from None
        if isinstance(exc, subprocess.TimeoutExpired):
            raise ValueError(f"forge adapter {operation} timed out") from None
        raise ValueError(f"check the forge adapter's {operation} operation before retrying") from None


def check_preflight_receipt(core, a, repo_dir, item, current, coordinates, saved, fresh_receipt):
    """Validate receipt coordinates during preflight, requiring valid policy_blob_oid for queue base advance."""
    if saved.get("decision") == "land":
        saved_issues = saved.get("linked_issues")
        if not isinstance(saved_issues, list) or canonical_linked_issues(saved_issues) != canonical_linked_issues(current.get("linked_issues")):
            raise ValueError(f"receipt linked_issues do not match live forge state; rerun {fresh_receipt}")
    base_ok = saved.get("decision") == "queued"
    if not base_ok and saved.get("decision") == "land" and saved.get("queue") is True and saved.get("base_tip") != current["base"]:
        saved_blob = saved.get("policy_blob_oid")
        if not valid_policy_blob_oid(saved_blob):
            raise ValueError(f"receipt lacks a valid policy_blob_oid anchor; rerun {fresh_receipt}")
        ok, reason = is_base_invariant(
            core, repo_dir, old_tip=saved.get("base_tip"), new_tip=current["base"], head=current["head"],
            reviewed_base=saved.get("base"), expected_policy_blob=saved_blob,
            item=item, adapter=a.adapter, require_expected_policy_blob=True,
        )
        if not ok:
            raise ValueError(f"{reason}; rerun {fresh_receipt}")
        a._queue_base_invariant = current["base"]
        base_ok = True
    if any(saved.get(key) != value for key, value in coordinates.items() if key != "base_tip" or not base_ok):
        raise ValueError(f"receipt does not match the forge range or item; rerun {fresh_receipt}")
