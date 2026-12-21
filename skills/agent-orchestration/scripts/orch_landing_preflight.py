"""Forge preflight and execution for an approved landing."""

from __future__ import annotations

import json
import os
import re
import selectors
import subprocess
import tempfile
import threading
import time
from hashlib import sha256
from typing import TYPE_CHECKING, NamedTuple

if TYPE_CHECKING:
    from orch_core import ForgeRange, LandingDecision, LandingPreflight


DEFAULT_GITHUB_MERGE_METHOD = "squash"
DEFAULT_CI_ADVISORY_CACHE_LIMIT = 500
MERGED_RESULT_TIMEOUT = 300
_CHECK_TAIL = 8192
_RANGE_FIELDS = {"repo", "target", "base", "base_ref", "head"}


_CHECK_STATUS_ALIASES = {
    "success": "passed",
    "failure": "failed",
    "error": "failed",
    "cancelled": "failed",
    "timed_out": "failed",
    "neutral": "skipped",
}


def _forge_range(state):
    return {key: state[key] for key in _RANGE_FIELDS}


def _effect_coordinates(state):
    return {**_forge_range(state), **{key: state.get(key) for key in ("merge_queue", "linked_issues", "draft")}}


def _same_forge_range(left, right):
    return _effect_coordinates(left) == _effect_coordinates(right)


def _report_forge_ci(state, *, draft_skips_only=False, landing_advisory=False, emit=print):
    checks = state.get("checks")
    if not isinstance(checks, list) or (draft_skips_only and state.get("draft") is not True):
        return [], {}, None
    advisories = {}
    groups = {"passed": set(), "failed": set(), "skipped": set(), "pending": set()}
    failures = set()
    unknown_status = False
    for check in checks:
        if not isinstance(check, dict):
            continue
        name, raw_status = check.get("name"), check.get("status")
        if not isinstance(name, str) or not name.strip() or not name.isprintable():
            continue
        status = raw_status.casefold() if isinstance(raw_status, str) else None
        status = _CHECK_STATUS_ALIASES.get(status, status)
        required = check.get("required")
        if "required" in check and not isinstance(required, bool):
            advisories[f"CI check {name!r} has invalid required value {required!r}"] = (
                f"set required to a JSON boolean for CI check {name!r} in the forge response (got {required!r})")
        if status not in groups:
            unknown_status = True
            advisories[f"CI check {name!r} has unknown status {raw_status!r}"] = (
                f"map CI check {name!r} to passed, failed, skipped, or pending in the forge response (got {raw_status!r})")
            continue
        groups[status].add(name)
        if status == "failed" and required is not False:
            failures.add(name if required is True else f"{name} (required status unknown)")
    green = groups["passed"] and not (unknown_status or groups["pending"])
    red_ci = True if failures else False if green else None
    if draft_skips_only:
        groups = {"skipped": groups["skipped"]}
    elif not landing_advisory:
        del groups["pending"]
    if any(groups.values()) or not draft_skips_only:
        summary = "; ".join(f"{status}: {', '.join(sorted(names)) or 'none'}" for status, names in groups.items())
        emit(f"CI at {state['head']}: {summary}")
    if landing_advisory and (failed := groups.get("failed")):
        print(f"advisory: CI failed for {', '.join(sorted(failed))} at {state['head']}")
    return sorted(failures), advisories, red_ci


def _new_forge_ci_advisories(core, ledger_path, state, advisories):
    """Remember advisory fingerprints outside the landing gate and receipt."""
    path = os.path.realpath(ledger_path) + ".ci-advisories.json"
    try:
        limit = int(os.environ.get("AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT", DEFAULT_CI_ADVISORY_CACHE_LIMIT))
    except ValueError:
        limit = DEFAULT_CI_ADVISORY_CACHE_LIMIT
    if limit < 1:
        limit = DEFAULT_CI_ADVISORY_CACHE_LIMIT
    fingerprints = {
        sha256(json.dumps([state["target"], state["head"], message]).encode()).hexdigest(): message
        for message in advisories
    }
    try:
        with core._file_lock(path + ".lock"):
            try:
                cached = core._read_json(path)
            except (OSError, ValueError, RecursionError):
                cached = []
            seen = dict.fromkeys(entry for entry in cached if isinstance(entry, str)) if isinstance(cached, list) else {}
            new = [digest for digest in fingerprints if digest not in seen]
            updated = [*seen, *new][-limit:]
            if updated != cached:
                core._atomic_text(path, json.dumps(updated) + "\n", mode=0o600)
            return [message for digest, message in fingerprints.items() if digest not in seen or core._FULL]
    except OSError:
        return list(advisories)


def _report_landing_forge_ci(core, state, ledger_path):
    _, advisories, _ = _report_forge_ci(state, draft_skips_only=True)
    if advisories:
        for message in _new_forge_ci_advisories(core, ledger_path, state, advisories):
            print(f"advisory: CI at {state['head']}: {message}; {advisories[message]}")


def _report_github_landing_ci(core, replay, prepared, *, deadline=None):
    item, state = prepared.item, prepared.state
    head = state["head"]
    cached = getattr(replay, "_github_check_rollup", None)
    if cached is not None:
        prior_item, prior_head, checks = cached
        if (prior_item, prior_head) == (item, head) and checks is not None:
            state["checks"] = checks
        return

    checks, unavailable = core._sibling_module("orch_landing").github_check_evidence(item, head, deadline=deadline)
    replay._github_check_rollup = (item, head, None if unavailable else checks)
    if unavailable:
        print(f"advisory: GitHub CI for {item.ref} at {head} unavailable ({unavailable}); "
              "check the PR's Checks tab for that head")
    else:
        state["checks"] = checks
        _report_forge_ci(state, landing_advisory=True)


def _review_forge_ci(core, path, ref, head, *, emit):
    if path is None:
        return [], [], None
    try:
        try:
            state = core._read_json(os.path.expanduser(path))
        except OSError:
            raise ValueError(f"unreadable file {path!r}") from None
        except (ValueError, RecursionError):
            raise ValueError(f"invalid JSON in {path!r}") from None
        if not isinstance(state, dict):
            raise ValueError(f"expected a JSON object in {path!r}")
        if head is None:
            raise ValueError(f"no reviewed head for {path!r}")
        if state.get("head") != head:
            raise ValueError(f"head {state.get('head')!r} does not match reviewed head {head}")
        if state.get("target") != ref:
            raise ValueError(f"target {state.get('target')!r} does not match reviewed ref {ref!r}")
        checks = state.get("checks")
        if not isinstance(checks, list):
            raise ValueError(f"checks value {checks!r} is not a list")
    except ValueError as exc:
        emit(f"advisory: --forge-state ignored ({exc})")
        exact_head = head or "the commit passed with --head"
        return [], [f"pass --forge-state {core.shlex.quote(path)} with a readable JSON object for "
                    f"{ref!r} at {exact_head} and a checks array"], None
    failures, advisories, red_ci = _report_forge_ci(state, emit=emit)
    for message in advisories:
        emit(f"advisory: {message}")
    return failures, list(advisories.values()), red_ci


def _landing_checkout(core, root, repo):
    if not core._checkout_has_forge_repo(root, repo):
        raise ValueError("choose a checkout remote whose effective fetch URL matches the canonical forge repository")


def _landing_merge_base(core, root, tip, head, *, deadline=None):
    timeout = None if deadline is None else max(0.0, deadline - time.monotonic())
    rc, out = core._git(root, "--no-replace-objects", "merge-base", "--all", tip, head, timeout=timeout)
    base = out.strip()
    return base if rc == 0 and core.COMMIT_SHA.fullmatch(base) else None


def _fetched_default_tips(core, root, item):
    remotes = tuple(core._checkout_forge_remotes(root, item.repo)) if item else ("origin",)
    tips = {}
    for remote in remotes:
        prefix = f"refs/remotes/{remote}/"
        rc, ref = core._git(root, "symbolic-ref", "--quiet", prefix + "HEAD")
        if rc or not ref.strip().startswith(prefix):
            continue
        rc, tip = core._git(root, "--no-replace-objects", "rev-parse", "--verify", ref.strip() + "^{commit}")
        if rc == 0 and core.COMMIT_SHA.fullmatch(tip.strip()):
            tips.setdefault(tip.strip(), remote)
    return remotes, tips


class ReviewBase(NamedTuple):
    base: str | None
    merge_base: str | None
    target_tip: str | None
    on_target: bool


def resolve_review_base(core, root, head, *, supplied=None, target_tip=None, discover_ref=None, deadline=None):
    """Resolve a review base and verify ancestry before substituting a supplied base."""
    start = supplied or target_tip
    merge_base = _landing_merge_base(core, root, start, head, deadline=deadline) if start and head else None
    if target_tip is None and discover_ref is not None and merge_base == supplied:
        return ReviewBase(merge_base, merge_base, None, False)
    if target_tip is None and discover_ref is not None:
        _, tips = _fetched_default_tips(core, root, core.ForgeItem.parse(discover_ref))
        if len(tips) == 1:
            target_tip = next(iter(tips))
    timeout = None if deadline is None else max(0.0, deadline - time.monotonic())
    on_target = bool(target_tip and (not supplied or supplied == target_tip or not core._git(
        root, "--no-replace-objects", "merge-base", "--is-ancestor", supplied, target_tip, timeout=timeout,
    )[0]))
    base = merge_base if on_target or merge_base == supplied else None
    return ReviewBase(base, merge_base, target_tip, on_target)


def _landing_forge_call(core, a, operation, current=None, *, attestation=None, recover_queue=False,
                        verify_base=None, merge_queue_checks=None, pending_checks=(),
                        timeout=None, deadline=None, before_mutate=None):
    request = {"operation": operation, "target": a.target}
    if attestation is not None:
        request["attestation"] = attestation
    if current is not None:
        request.update(repo=current["repo"], expected_base=current["base"], expected_base_ref=current["base_ref"],
                       expected_head=current["head"])
    if a.forge_state:
        try:
            current = core._read_json(os.path.expanduser(a.forge_state))
        except (OSError, ValueError):
            raise ValueError("supply a readable --forge-state JSON file") from None
    elif a.adapter == "github":
        module = core._sibling_module("orch_landing")
        if _one_call(a):
            request["one_call"] = True
        if operation == "read" and (vars(a).get("_reconcile_merged_receipt") or (
                _one_call(a) and (vars(a).get("_observed_landing") or (None,))[0] == "merged")):
            request["merged"] = True
        if operation == "queue":
            if merge_queue_checks:
                request["merge_queue_checks"] = merge_queue_checks
            if current is not None and "linked_issues" in current:
                request["expected_linked_issues"] = list(
                    core._sibling_module("orch_landing_base").canonical_linked_issues(current.get("linked_issues"))
                )
        if operation == "status":
            request["admitted"] = current["decision"] == "queued"
            request["enqueued_at"] = current.get("enqueued_at")
        current = module.github_landing(
            request, a.merge_method or DEFAULT_GITHUB_MERGE_METHOD, verify_base=verify_base,
            timeout=timeout, deadline=deadline, before_mutate=before_mutate,
        )
    else:
        current = core._sibling_module("orch_landing_base").run_executable_adapter(
            core, a, operation, request, current, recover_queue=recover_queue,
            pending_checks=pending_checks, timeout=timeout, deadline=deadline,
        )
    if operation != "read":
        return current
    if attestation is not None:
        if not isinstance(current, dict) or current.pop("attestation", None) != attestation:
            raise ValueError("verify the live review attestation for this forge item with the trusted executable adapter")
    if isinstance(current, dict) and a.target and a.target.startswith("github.com/"):
        normalize = core._sibling_module("orch_gate_identity_preflight").normalize_canonical_target
        if (parsed := normalize(current.get("target"))) and parsed[3] == a.target and isinstance(current.get("repo"), str) and current["repo"].lower() == a.target.split("#")[0]:
            current.update(repo=current["repo"].lower(), target=a.target)
    if (not isinstance(current, dict) or set(current) - {"draft", "checks", "merge_queue", "linked_issues", "body"} != _RANGE_FIELDS
            or not all(isinstance(current[key], str) and current[key] for key in _RANGE_FIELDS)
            or not isinstance(current.get("merge_queue", False), bool)
            or current["target"] != a.target
            or not all(re.fullmatch(r"[^\s]+", current[key]) for key in ("repo", "base_ref"))
            or not all(core.COMMIT_SHA.fullmatch(current[key]) for key in ("base", "head"))):
        raise ValueError("make the forge adapter return a canonical repo, matching target, base ref, and full base and head SHAs")
    issues = current.get("linked_issues", [])
    if not isinstance(issues, list) or any(not isinstance(ref, str) or not core.ForgeItem.parse(ref) for ref in issues):
        path = a.forge_state or a.adapter
        if _one_call(a) and path:
            a._landing_recovery = '"${EDITOR:-vi}" ' + core.shlex.quote(path)
        raise ValueError("make the forge adapter return linked_issues as canonical HOST/REPO-PATH#ITEM strings")
    return current


def _validate_adapter(a, repo_dir):
    if a.adapter and a.adapter != "github":
        adapter = os.path.realpath(os.path.expanduser(a.adapter))
        root = os.path.realpath(repo_dir)
        if os.path.commonpath((root, adapter)) == root:
            raise ValueError("run a trusted executable adapter outside the candidate checkout")
        a.adapter = adapter


def _one_call(a):
    options = vars(a)
    return options.get("operation") == "merge" and not (options.get("receipt") or options.get("write_receipt"))


def _read_landing_range(core, a, repo_dir, one_call, saved=None):
    deadline = vars(a).get("_wait_checks_deadline")
    if one_call:
        once = core._sibling_module("orch_landing_once")
        target = core.ForgeItem.parse(a.target)
        if target is None:
            raise ValueError("pass a canonical --target HOST/REPO-PATH#ITEM")
        _landing_checkout(core, repo_dir, target.repo)
        if a.adapter == "github":
            live_head, live_branch, a._linked_issues = once._github_landing_state(core, a, deadline=deadline)
    try:
        current: ForgeRange = _landing_forge_call(core, a, "read", deadline=deadline)
    except ValueError as exc:
        if (not one_call and "PR is closed" in str(exc)
                and core._sibling_module("orch_landing_queue_receipt").can_reconcile_merged_github_receipt(core, a, saved)):
            a._reconcile_merged_receipt = True
            current = _landing_forge_call(core, a, "read", deadline=deadline)
        else:
            retry = _landing_retry(core, a, exc)
            if one_call and a.adapter == "github":
                a._landing_recovery = retry
                once._github_landing_state(core, a, deadline=deadline)
            elif retry:
                raise ValueError(f"{exc}; retry with {retry}") from None
            raise
    item = core.ForgeItem.parse(current["target"])
    if not item or item.repo != current["repo"]:
        raise ValueError("use a canonical target HOST/REPO-PATH#ITEM in the forge repository")
    _landing_checkout(core, repo_dir, item.repo)
    if one_call:
        if a.adapter == "github":
            if (live_head, live_branch) != (current["head"], current["base_ref"]):
                raise ValueError("PR head or target changed while reading the live range")
            current["linked_issues"] = list(a._linked_issues)
        else:
            once._adapter_admission(core, a, current, deadline=deadline)
            a._linked_issues = tuple(current.get("linked_issues", ()))
        key = core._sibling_module("orch_forge").landing_ref_key(core, item.ref, issues=a._linked_issues)
        if key(a.ref) != key(item.ref):
            raise ValueError("use the PR ref or a forge-confirmed linked issue with --ref")
    else:
        if a.adapter == "github" and not a.forge_state:
            current["linked_issues"] = list(core._sibling_module("orch_landing").github_closing_issues(
                item.ref, expected_head=current["head"], expected_base_ref=current["base_ref"], deadline=deadline,
            ))
        if a.ref != item.ref:
            pf = core._sibling_module("orch_gate_identity_preflight")
            target = pf.normalize_canonical_target(item.ref)
            if not target or (not a.adapter and not pf.normalize_canonical_target(a.ref)) or not pf._check_ref_against_target(
                    core._sibling_module("orch_gate_contract"), authority=target[0], path=target[1],
                    item=target[2], ref_raw=a.ref, ref_row=None)[0]:
                raise ValueError("use the same canonical forge item for --ref and --target")
    return item, current


def _fresh_receipt(core, a):
    return core._land_check_command(a, "--write-receipt", a.receipt, omit=("operation", "receipt", "base", "head"))


def _prepare_landing(core, a, repo_dir):
    one_call = _one_call(a)
    pf = core._sibling_module("orch_gate_identity_preflight")
    if parsed := pf.normalize_canonical_target(a.target):
        if parsed[0] == "github.com":
            a.target = parsed[3]
    elif a.target and "#" in a.target and not a.target.rsplit("#", 1)[1].isdecimal():
        raise ValueError("unsupported nonnumeric target; pass a canonical HOST/REPO#NUMBER with --target")
    if one_call and not (a.adapter and a.target):
        once = core._sibling_module("orch_landing_once")
        if not a.target:
            once.missing_target(core, a, repo_dir)
        else:
            a._landing_recovery = once.receipt_preflight(core, a)
        raise ValueError("one-call landing needs a live adapter and a canonical --target")
    if not one_call and (not (a.adapter or a.forge_state) or not a.target or not (a.write_receipt or a.receipt)
                         or bool(a.receipt) != bool(a.operation)):
        raise ValueError("pass --target and --adapter or --forge-state with --write-receipt, or use --adapter with --receipt and --operation")
    if a.forge_state and a.receipt:
        raise ValueError("use a live --adapter for --receipt and --operation")
    _validate_adapter(a, repo_dir)
    if a.merge_method and a.adapter != "github":
        raise ValueError("use --merge-method with the github adapter")
    if core._opt_str(a, "now") is not None:
        raise ValueError("use the adapter's live range and current time for landing")
    saved = None
    if a.receipt:
        try:
            saved = core._read_json(os.path.expanduser(a.receipt))
        except (OSError, ValueError):
            raise ValueError("restore a readable landing receipt or rerun land-check --write-receipt") from None
        if (not isinstance(saved, dict) or type(saved.get("version")) is not int
                or saved["version"] != 1 or saved.get("decision") not in ("land", "queued")):
            raise ValueError("supply an approved receipt from land-check --write-receipt")
    item, current = _read_landing_range(core, a, repo_dir, one_call, saved=saved)
    a._observed_range = _effect_coordinates(current)
    if vars(a).get("_approved_range", a._observed_range) != a._observed_range:
        retry = core._land_check_command(a, omit=("head", "base"))
        raise ValueError(f"forge range changed since approval; run {retry}")
    coordinates = dict(repo=item.repo, target=item.ref, base_tip=current["base"],
                       base_ref=current["base_ref"], head=current["head"], ref=item.ref, risk=a.risk)
    landing_base = core._sibling_module("orch_landing_base")
    a._auto_fetched_commits = landing_base.ensure_commits_local(
        core, repo_dir, item, (current["base"], current["head"]), pr_head=current["head"],
        adapter=a.adapter, deadline=vars(a).get("_wait_checks_deadline"),
    )
    if saved is not None:
        landing_base.check_preflight_receipt(core, a, repo_dir, item, current, coordinates, saved, _fresh_receipt(core, a))
    base = resolve_review_base(core, repo_dir, current["head"], target_tip=current["base"]).base
    if not base:
        if one_call:
            remote = next(core._checkout_forge_remotes(repo_dir, item.repo), "origin")
            refs = ((current["base"], f"refs/pull/{item.item_id}/head")
                    if a.adapter == "github" and vars(a).get("_observed_landing") else ())
            a._landing_recovery = core.shlex.join(("git", "-C", repo_dir, "fetch", remote, *refs))
        raise ValueError("fetch both forge commits and ensure they have a unique merge base")
    if any(value is not None and value.lower() != live for value, live in
           ((core._opt_str(a, "base"), base), (core._opt_str(a, "head"), current["head"]))):
        command = core._land_check_command(a, "--base", base, "--head", current["head"], omit=("base", "head"))
        raise ValueError(f"live review range is {base}..{current['head']}; rerun with {command}")
    removal = vars(a).get("retry_removed")
    a._landing_retry_command = core._land_check_command(a, *(("--retry-removed", removal) if removal else ()))
    core._sibling_module("orch_identity_shadow_router").observe_landing_preflight(core, a, repo_dir, item, current, base, saved)
    a.base, a.head = base, current["head"]
    return core.LandingPreflight(item, current, coordinates, saved)


def _landing_retry(core, a, exc):
    module = core._sibling_module("orch_landing")
    if "changed before" in str(exc):
        return _fresh_receipt(core, a) if a.receipt else core._land_check_command(a, omit=("head", "base"))
    if isinstance(exc, module.LandingRetry) or (_one_call(a) and isinstance(exc, module.QueueOutcomeUnknown)):
        return vars(a).get("_landing_retry_command") or core._land_check_command(a)
    return None


def _finish_landing(core, a, prepared: LandingPreflight, repo, inputs, evidence, action, adapter_attestation, gate):
    item, current, coordinates, saved = prepared
    use_queue = inputs.get("enqueue") is True
    if _one_call(a):
        return core._sibling_module("orch_landing_once")._execute_one_call(
            core, a, current, use_queue, adapter_attestation, gate, inputs=inputs,
        )
    repo_dir = core._default_repo_dir(a.repo or ".")
    landing_base = core._sibling_module("orch_landing_base")
    policy_blob = landing_base.policy_blob_oid_local(core, repo_dir, current["base"])
    decision: LandingDecision = dict(
        version=1, decision="land", **coordinates, base=a.base, ledger_repo=repo,
        linked_issues=list(landing_base.canonical_linked_issues(current.get("linked_issues"))),
        policy=core._landing_fingerprint(inputs), evidence=core._landing_fingerprint(evidence),
    )
    if policy_blob:
        decision["policy_blob_oid"] = policy_blob
    if waived := evidence.get("waived_verification"):
        decision["waived_verification"] = waived
    if use_queue:
        decision["queue"] = True
    suffix = action.removeprefix("land now")
    try:
        if not use_queue and core._opt_str(a, "queue_confirmation"):
            raise ValueError("queue confirmation requires a merge queue; run " + core._land_check_command(a))
        if saved is None:
            core._sibling_module("orch_identity_shadow_router").observe_landing_execution(
                core, a, reader="landing_preflight", current=current, active_allow=True,
            )
            core._sibling_module("orch_identity_admission").validate_effect(core)
            core._atomic_text(os.path.expanduser(a.write_receipt), json.dumps(decision, sort_keys=True) + "\n", mode=0o600, transient=True)
            if a.forge_state:
                next_step = "pass the receipt to the repository's landing process"
                if use_queue:
                    manual_queue(core, a.ref, current["head"], {"Land": inputs["land"]})
                    next_step += " for queue admission and status"
            else:
                operation = "merge" if use_queue or a.adapter == "github" else "queue or merge"
                next_step = f"pass the receipt to land-check --receipt FILE --operation {operation}"
            final_action = next_step + suffix
        else:
            raw_saved = saved
            merged_check = inputs.get("merged_result_check")
            saved = landing_base.align_saved_receipt(
                core, a, repo_dir, item, current, saved,
                use_queue=use_queue, merged_check=merged_check, policy_blob=policy_blob, fresh_receipt=_fresh_receipt(core, a),
            )
            if saved["decision"] == "queued":
                if not use_queue or a.operation != "merge" or a.adapter == "github":
                    raise ValueError("already queued; run " + _status_command(core, a))
                decision["decision"] = "queued"
            if saved != decision:
                raise ValueError("receipt does not match current policy or evidence; rerun " + _fresh_receipt(core, a))
            final_action = landing_base.execute_queue_or_merge(
                core, a, repo_dir, item, current, raw_saved, decision, inputs, adapter_attestation, gate,
                use_queue=use_queue, policy_blob=policy_blob, status_command=_status_command(core, a),
                fresh_receipt=_fresh_receipt(core, a), suffix=suffix,
            )
            if isinstance(final_action, tuple) and final_action[0] == "recheck-hold":
                return final_action[1]
            if final_action is None:
                return 0
    except OSError:
        gate.inputs = None
        return gate.hold("receipt-unwritable", "hold landing; make the landing receipt path writable")
    except ValueError as exc:
        gate.inputs = None
        retry = _landing_retry(core, a, exc)
        pending = isinstance(exc, core._sibling_module("orch_landing").PendingRequiredChecks)
        return gate.hold("checks-pending" if pending else "receipt-or-forge",
                         f"hold landing; {exc}" + (f"; retry with {retry}" if retry else ""))
    gate.passed()
    core._action(final_action)
    return 0


def _pump_check(stream, ready, tail, stop):
    """Keep the last bytes of the check's output; stop soon after the check exits, not at EOF.

    The reader owns the read end and closes it when it returns, so no other descriptor can take
    its number while it still reads.
    """
    try:
        fd = stream.fileno()
        os.set_blocking(fd, False)
        ready.register(fd, selectors.EVENT_READ)
        drained = 0
        while True:
            if stop.is_set():
                # A writer that outlives the check gets at most 16 reads, then EPIPE once the
                # pipe is closed.
                drained += 1
                if drained > 16:
                    return
            if not ready.select(0 if stop.is_set() else 0.05):
                if stop.is_set():
                    return
                continue
            try:
                chunk = os.read(fd, 65536)
            except BlockingIOError:
                continue
            if not chunk:
                return
            tail.extend(chunk)
            del tail[:-_CHECK_TAIL]
    finally:
        ready.close()
        stream.close()


def _check_processes():
    """Read PID, parent, state, start time and name from Linux or macOS ps."""
    try:
        result = subprocess.run(["ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "stat=", "-o", "lstart=", "-o", "ucomm="],
                                env={"PATH": os.defpath, "LC_ALL": "C"}, capture_output=True,
                                text=True, errors="replace", timeout=0.5, check=True)
    except (OSError, subprocess.SubprocessError):
        return {}
    processes = {}
    for line in result.stdout.splitlines():
        fields = line.split(None, 8)
        if len(fields) != 9:
            continue
        pid, parent, state, *start, name = fields
        try:
            processes[int(pid)] = (int(parent), state, tuple(start), name)
        except ValueError:
            continue
    return processes


def _observe_check_descendants(process, stop, leftovers):
    """Keep observed identities across reparenting and check them again at exit."""
    observed = {}
    while not stop.is_set():
        processes = _check_processes()
        children = {}
        for pid, (parent, _, _, _) in processes.items():
            children.setdefault(parent, []).append(pid)

        # Compare start times so PID reuse is less likely to produce a false match.
        roots = [pid for pid, start in observed.items() if pid in processes and processes[pid][2] == start]
        leader = processes.get(process.pid)
        if process.returncode is None and leader and leader[0] == os.getpid():
            roots.append(process.pid)
        visited = {process.pid}
        while roots:
            pid = roots.pop()
            for child in children.get(pid, ()):
                if child not in visited:
                    visited.add(child)
                    observed[child] = processes[child][2]
                    roots.append(child)
        stop.wait(0.5)

    if observed:
        for pid, (_, state, start, name) in sorted(_check_processes().items()):
            if observed.get(pid) == start and not state.startswith("Z"):
                leftovers.append((pid, name))


def _run_check(command, checkout, check_env, *, deadline=None):
    """Run the check like subprocess.run(timeout=...), but wait for exit instead of end of output.

    The deadline, kill and Ctrl-C handling follow subprocess.run: Popen.wait(timeout) plus
    `except: kill; raise` inside `with Popen`, and a check that ends after the deadline is a timeout.
    A reader thread only drains the pipe, so a background process that keeps the output open
    cannot delay the result. The check stays in the operator's process group, so group signals
    reach it as before.
    """
    tail = bytearray()
    now = time.monotonic()
    limit = MERGED_RESULT_TIMEOUT if deadline is None else min(deadline - now, MERGED_RESULT_TIMEOUT)
    if limit <= 0:
        return "timeout", tail, []
    check_deadline = now + limit
    # Created before the check starts: if it fails, the check fails at once instead of timing out.
    ready = selectors.DefaultSelector()
    try:
        process = subprocess.Popen(command, cwd=checkout, env=check_env, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    except BaseException as exc:
        ready.close()
        if isinstance(exc, FileNotFoundError):
            return "command not found", tail, []
        raise
    stop = threading.Event()
    reader = None
    observer = None
    leftovers = []
    timed_out = False

    def read_output():
        nonlocal observer
        if os.name == "posix" and not stop.is_set():
            try:
                observer = threading.Thread(target=_observe_check_descendants,
                                            args=(process, stop, leftovers), daemon=True)
                observer.start()
            except (OSError, RuntimeError):
                observer = None
        _pump_check(stream, ready, tail, stop)

    with process:
        stream, process.stdout = process.stdout, None
        try:
            reader = threading.Thread(target=read_output, daemon=True)
            reader.start()
            try:
                process.wait(timeout=max(0.0, check_deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                timed_out = True
                process.kill()
                process.wait()
        except BaseException:
            process.kill()
            raise
        finally:
            stop.set()
            if reader is not None and reader.ident is not None:
                reader.join()
            else:
                ready.close()
                stream.close()
    timed_out = timed_out or time.monotonic() > check_deadline
    if observer is not None:
        observer.join()
    output = bytes(tail)
    code = process.returncode
    cause = f"signal {-code}" if code < 0 else f"exit {code}"
    return "timeout" if timed_out else cause, output.lstrip(bytes(range(0x80, 0xc0))), leftovers


def _merged_result_check(root, tip, head, command, extra_env=(), *, deadline=None):
    """Run the configured command against a clean materialization of the merged tree."""
    if not command:
        return False
    try:
        with tempfile.TemporaryDirectory(prefix="orch-merged-result-") as directory:
            env = {key: os.environ[key] for key in ("PATH", "LANG") if key in os.environ}
            env.update(HOME=os.path.join(directory, "home"), TMPDIR=os.path.join(directory, "tmp"),
                       GIT_INDEX_FILE=os.path.join(directory, "index"))
            os.mkdir(env["HOME"])
            os.mkdir(env["TMPDIR"])

            def git(*args):
                eff = 60 if deadline is None else min(deadline - time.monotonic(), 60)
                if eff <= 0:
                    raise subprocess.TimeoutExpired(["git", *args], 0)
                return subprocess.run(["git", "-C", root, "--no-replace-objects", *args], env=env,
                                      capture_output=True, text=True, check=True, timeout=eff)
            try:
                tree = git("merge-tree", "--write-tree", tip, head).stdout.strip()
            except subprocess.CalledProcessError as exc:
                print("merged-result: conflict" if exc.returncode == 1 else f"merged-result: git exit {exc.returncode}")
                return False
            if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", tree):
                print("merged-result: invalid merge tree")
                return False
            checkout = os.path.join(directory, "checkout")
            os.mkdir(checkout)
            git("read-tree", tree)
            git("checkout-index", "--all", "--prefix=" + checkout + "/")
            check_env = {key: os.environ[key] for key in extra_env if key in os.environ}
            check_env.update(env)
            check_env.pop("GIT_INDEX_FILE", None)
            cause, output, leftovers = _run_check(command, checkout, check_env, deadline=deadline)
            for pid, name in leftovers:
                safe = "".join(c if c.isprintable() else "?" for c in name)
                print(f"warning: Merged-result check left PID {pid} ({safe[:120]}) running")
            if leftovers:
                print("warning: The Merged-result check must not leave background processes behind. "
                      "Edit the check to stop and wait for every process it starts.")
    except subprocess.TimeoutExpired:
        print("merged-result: timeout")
        return False
    except subprocess.CalledProcessError as exc:
        print(f"merged-result: git exit {exc.returncode}")
        return False
    except OSError:
        print("merged-result: command not found or could not run")
        return False
    if cause == "exit 0":
        return True
    for line in output.decode("utf-8", errors="replace").splitlines()[-3:]:
        safe = "".join(c if c.isprintable() else "?" for c in line)
        print(f"merged-result: {safe[:200]}")
    print(f"merged-result: {cause}")
    return False


def queue_enabled(core, a, preflight, assets, policy):
    mode = core._preference(assets, "landing.merge_queue", "auto")
    if mode not in ("auto", "off", "required"):
        raise ValueError("set preferences.landing.merge_queue to auto, off or required in assets.yaml")
    declared = policy.get("Merge-queue")
    if declared is not None:
        enabled = declared == "on"
        if enabled and a.adapter == "github" and preflight.prepared and not _detected_queue(core, a, preflight):
            raise ValueError("verify the GitHub queue for the target branch and retry " + core._land_check_command(preflight.replay))
    else:
        enabled = mode != "off" and _detected_queue(core, a, preflight)
        if mode == "required" and not enabled:
            raise ValueError("confirm the queue with --adapter and --target or set preferences.landing.merge_queue to auto")
    if (core._opt_str(a, "operation") == "queue" and not enabled
            and (a.adapter == "github" or mode == "off")):
        raise ValueError("queue disabled or unavailable; rerun land-check with --operation merge")
    return enabled


def _detected_queue(core, a, preflight):
    if not preflight.prepared:
        return False
    if a.adapter != "github":
        return preflight.prepared.state.get("merge_queue", False)
    branch = preflight.prepared.state["base_ref"]
    cache = getattr(preflight.replay, "_branch_queues", {})
    key = (preflight.item.repo, branch)
    if key not in cache:
        cache[key] = core._sibling_module("orch_landing").github_queue(
            preflight.item, branch, deadline=vars(a).get("_wait_checks_deadline"),
        )
        preflight.replay._branch_queues = cache
        if cache[key] is None:
            if _one_call(a):
                query = core._sibling_module("orch_landing").GITHUB_QUEUE_QUERY
                host, owner, name = preflight.item.repo.split("/")
                a._landing_recovery = core.shlex.join(("gh", "api", "--hostname", host, "graphql",
                                                      "-f", f"query={query}", "-f", f"owner={owner}",
                                                      "-f", f"name={name}", "-f", f"branch={branch}"))
                raise ValueError("verify GitHub queue availability before landing")
            retry = core._land_check_command(preflight.replay, "--write-receipt", a.write_receipt or a.receipt,
                                             omit=("write_receipt", "receipt", "operation"))
            print(f"warning: GitHub queue detection unavailable. Retry detection with {retry}")
    return cache[key] is True


def _status_command(core, a):
    return core._land_check_command(a, "--status", omit=("operation", "base", "head", "write_receipt"))


def manual_queue(core, ref, head, policy):
    item = core.ForgeItem.parse(ref)
    print(f"enqueue: use the repository Land process for {ref} at {head}")
    land = policy.get("Land") or "add - Land: <command> to the target policy before admission"
    print("Land: " + " ".join(land.split()))
    if item and item.repo.startswith("github.com/") and item.item_id.isdecimal() and item.repo.count("/") == 2:
        host, owner, name = item.repo.split("/")
        query = ("query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) { "
                 "pullRequest(number:$number) { headRefOid mergeQueueEntry { id } merged mergeCommit { oid } } } }")
        print("status: " + core.shlex.join(("gh", "api", "--hostname", host, "graphql", "-f", "query=" + query,
                                           "-f", "owner=" + owner, "-f", "name=" + name, "-F", "number=" + item.item_id)))
    else:
        print("status: check the item timeline for admission, removal or merge")
