"""Recover executable queue attempts and record confirmed receipt admission."""

import json
import os
from hashlib import sha256


def _forge_queue_check(a, current):
    return f"check {a.target} at {current['head']} on {current['base_ref']} in the forge's merge queue"


def _manual_queue_check(core, a, current):
    if a.adapter == "github":
        return f"{_forge_queue_check(a, current)} and verify the PR's merge queue or merge state on GitHub"
    head = current["head"]
    pending, retry = (
        core._land_check_command(a, "--queue-confirmation", outcome, "--head", head, "--operation", "merge",
                                 omit=("base", "head", "operation"))
        for outcome in ("pending", "not-admitted")
    )
    return (f"{_forge_queue_check(a, current)}; "
            f"if pending, run {pending}; if absent after resolving any removal reason, run {retry}")


def _github_marker_path(core, a, current):
    landing_base = core._sibling_module("orch_landing_base")
    ledger_path = core._opt_str(a, "ledger") or core.def_ledger(core._opt_str(a, "assets") or core.def_assets())
    return landing_base.attempt_marker_path(
        ledger_path, a.adapter, current["target"], current["base_ref"], current["head"], "queue",
    )


def _valid_github_marker(marker, saved):
    return (isinstance(marker, dict) and marker.get("state") in ("pending", "admitted")
            and marker.get("target") == saved["target"] and marker.get("base_ref") == saved["base_ref"]
            and marker.get("head") == saved["head"] and marker.get("operation") == "queue")


def reconcile_merged_github_receipt(core, a, repo_dir, gate):
    if (a.adapter != "github" or a.operation != "merge" or not a.receipt or not a.target
            or a.write_receipt or a.forge_state or core._opt_str(a, "now") is not None):
        return None
    pf = core._sibling_module("orch_gate_identity_preflight")
    target = a.target
    if (parsed := pf.normalize_canonical_target(target)) and parsed[0] == "github.com":
        target = parsed[3]
    item = core.ForgeItem.parse(target)
    if not item or not core._checkout_has_forge_repo(repo_dir, item.repo):
        return None
    norm = pf.normalize_canonical_target(item.ref)
    if not norm or not pf._check_ref_against_target(
            core._sibling_module("orch_gate_contract"), authority=norm[0], path=norm[1],
            item=norm[2], ref_raw=a.ref, ref_row=None)[0]:
        return None
    receipt_path = os.path.expanduser(a.receipt)
    try:
        saved = core._read_json(receipt_path)
    except (OSError, ValueError):
        return None
    if (not isinstance(saved, dict) or type(saved.get("version")) is not int or saved["version"] != 1
            or saved.get("decision") != "land" or saved.get("queue") is not True
            or saved.get("risk") != a.risk or saved.get("target") != item.ref or saved.get("repo") != item.repo
            or saved.get("ref") != item.ref
            or not isinstance(saved.get("base_ref"), str) or not saved["base_ref"].strip()
            or not all(isinstance(saved.get(k), str) and core.COMMIT_SHA.fullmatch(saved[k])
                       for k in ("head", "base_tip", "base"))
            or any(val is not None and val.lower() != saved[key] for val, key in
                   ((core._opt_str(a, "head"), "head"), (core._opt_str(a, "base"), "base")))):
        return None
    landing_base = core._sibling_module("orch_landing_base")
    marker_path = _github_marker_path(core, a, saved)
    if not _valid_github_marker(landing_base.read_attempt_marker(core, marker_path), saved):
        return None
    ledger_path = core._opt_str(a, "ledger") or core.def_ledger(core._opt_str(a, "assets") or core.def_assets())
    with landing_base.bounded_file_lock(core, landing_base.target_lock_path(ledger_path, saved["target"])):
        try:
            latest = core._read_json(receipt_path)
        except (OSError, ValueError):
            return None
        marker = landing_base.read_attempt_marker(core, marker_path)
        if latest != saved or not _valid_github_marker(marker, saved):
            return None
        state = dict(saved, base=saved["base_tip"])
        prev_target = a.target
        a.target = item.ref
        try:
            result = core._landing_forge_call(a, "status", state)
        except ValueError:
            a.target = prev_target
            return None
        sha = result.get("sha") if isinstance(result, dict) and result.get("status") == "merged" else None
        if not (isinstance(sha, str) and core.COMMIT_SHA.fullmatch(sha)):
            a.target = prev_target
            return None
        core._sibling_module("orch_identity_shadow_router").observe_landing_execution(
            core, a, reader="queue_receipt", current=dict(state, status="merged"),
            recheck_live=result, active_allow=True,
        )
        status_command = core._landing_preflight._status_command(core, a)
        print("status: " + status_command)
        if not save_queued_receipt(core, a, saved, merge_commit=sha):
            return gate.hold(
                "receipt-unwritable",
                f"hold landing; merged at {sha} but receipt update failed; make the landing receipt path writable and run {status_command}",
            )
        if marker.get("state") == "pending":
            landing_base.clear_attempt_marker(marker_path)
        gate.passed()
        core._action(f"merged at {sha}; run the status command above")
        return 0


def save_queued_receipt(core, a, decision, enqueued_at=None, *, merge_commit=None):
    path = os.path.expanduser(a.receipt)
    queued = dict(decision, decision="queued")
    if enqueued_at:
        queued["enqueued_at"] = enqueued_at
    if merge_commit:
        queued["merge_commit"] = merge_commit
    try:
        core._atomic_text(path, json.dumps(queued, sort_keys=True) + "\n", mode=0o600, transient=True)
    except OSError:
        if not merge_commit:
            print("advisory: queued but receipt update failed; run the status command above before retrying")
        return False
    return True


def queue_with_github(core, a, current, live, decision, attestation, land, *,
                      regime="auto", merged_result_check=None, reviewed_base=None,
                      repo_dir=None, expected_policy_blob=None, before_mutate=None):
    core._sibling_module("orch_identity_shadow_router").observe_landing_execution(
        core, a, reader="queue_receipt", current=current, recheck_live=live, active_allow=True,
    )
    module = core._sibling_module("orch_landing")
    landing_base = core._sibling_module("orch_landing_base")
    marker_path = _github_marker_path(core, a, current)
    marker = landing_base.read_attempt_marker(core, marker_path)
    marker_state = marker.get("state") if marker is not None else None
    if marker_state in ("pending", "admitted"):
        try:
            result = core._landing_forge_call(a, "status", dict(current, decision="land"))
        except ValueError:
            result = None
        if isinstance(result, dict) and result.get("status") == "pending" and result.get("range_changed") is not True:
            if save_queued_receipt(core, a, decision, result.get("enqueued_at")) and marker_state == "pending":
                landing_base.clear_attempt_marker(marker_path)
            return "queued"
        if (isinstance(result, dict) and result.get("status") == "merged"
                and isinstance(result.get("sha"), str) and core.COMMIT_SHA.fullmatch(result["sha"])):
            if save_queued_receipt(core, a, decision, merge_commit=result["sha"]) and marker_state == "pending":
                landing_base.clear_attempt_marker(marker_path)
            return "merged"
        status_command = core._landing_preflight._status_command(core, a)
        detail = ("previous attempt already admitted this head"
                  if marker_state == "admitted" else "a previous attempt for this head did not finish")
        raise ValueError(
            f"queue outcome unknown: {detail}; "
            f"run {status_command}; if unavailable, {_manual_queue_check(core, a, current)}"
        )
    pending = module.check_adapter_pending(live, regime=regime)
    verify_base = None
    if not merged_result_check and reviewed_base and repo_dir:
        item = core.ForgeItem.parse(current["target"])

        def verify_base(live_base, live_blob):
            ok, reason = landing_base.is_base_invariant(
                core, repo_dir, old_tip=current["base"], new_tip=live_base, head=current["head"],
                reviewed_base=reviewed_base, expected_policy_blob=expected_policy_blob,
                live_policy_blob=live_blob, item=item, adapter=a.adapter,
            )
            if not ok:
                raise module.LandingRetry(f"{reason} before execution")

    wrote_pending = False

    def mark_pending():
        nonlocal wrote_pending
        if before_mutate is not None:
            before_mutate()
        landing_base.write_attempt_marker(core, marker_path, {
            "state": "pending", "target": current["target"], "base_ref": current["base_ref"],
            "head": current["head"], "operation": "queue",
        })
        wrote_pending = True

    try:
        enqueued_at = core._landing_forge_call(
            a, "queue", live, attestation=attestation,
            verify_base=verify_base, merge_queue_checks=regime, pending_checks=pending,
            before_mutate=mark_pending,
        )
    except module.UnknownRequiredChecks:
        core._landing_preflight.manual_queue(core, a.ref, current["head"], {"Land": land})
        raise
    except module.QueueOutcomeUnknown as exc:
        status_command = core._landing_preflight._status_command(core, a)
        raise ValueError(
            f"{exc}; queue outcome unknown; run {status_command}; "
            f"if unavailable, {_manual_queue_check(core, a, current)}"
        ) from None
    except ValueError:
        if wrote_pending:
            landing_base.clear_attempt_marker(marker_path)
        raise
    if save_queued_receipt(core, a, decision, enqueued_at):
        landing_base.clear_attempt_marker(marker_path)
    return "queued"


def _attempt_path(a, current):
    receipt = os.path.realpath(os.path.expanduser(a.receipt))
    identity = sha256(json.dumps([current[key] for key in ("target", "base_ref", "head")]).encode()).hexdigest()
    return f"{receipt}.queue-{identity}"


def _reported_queue_status(core, current, result):
    if not isinstance(result, dict) or any(result.get(key, current[key]) != current[key] for key in ("head", "base_ref")):
        return None
    status = result.get("status")
    if status in ("pending", "not admitted"):
        return status
    if status == "removed" and isinstance(result.get("reason"), str) and result["reason"].strip():
        return status
    if status == "merged" and isinstance(result.get("sha"), str) and core.COMMIT_SHA.fullmatch(result["sha"]):
        return status
    return None


def _recover_queue_status(core, a, current, confirmation):
    try:
        result = core._landing_forge_call(a, "status", current)
    except ValueError:
        result = None
    if status := _reported_queue_status(core, current, result):
        return status, False
    if confirmation:
        return confirmation.replace("-", " "), True
    raise ValueError(f"queue outcome unknown for the reviewed range; {_manual_queue_check(core, a, current)}")


def queue_with_executable(core, a, current, live, saved, decision, attestation, *,
                          regime="auto", merged_result_check=None, reviewed_base=None,
                          repo_dir=None, expected_policy_blob=None, before_mutate=None):
    module = core._sibling_module("orch_landing")
    landing_base = core._sibling_module("orch_landing_base")
    receipt = os.path.realpath(os.path.expanduser(a.receipt))
    attempt = _attempt_path(a, current)
    status_command = core._landing_preflight._status_command(core, a)
    confirmation = core._opt_str(a, "queue_confirmation")
    followup = "run the status command above"
    item = core.ForgeItem.parse(current["target"])
    with landing_base.bounded_file_lock(core, landing_base.queue_lock_path(attempt)):
        latest = core._read_json(receipt)
        valid_latest = isinstance(latest, dict) and latest == saved
        observed_cur = dict(latest, base=latest.get("base_tip", current["base"])) if isinstance(latest, dict) else current
        core._sibling_module("orch_identity_shadow_router").observe_landing_execution(
            core, a, reader="queue_receipt", current=observed_cur, recheck_live=live, active_allow=valid_latest,
        )
        if not valid_latest:
            raise module.LandingRetry("landing receipt changed before execution")
        if os.path.exists(attempt):
            status, manual = _recover_queue_status(core, a, current, confirmation)
            if manual:
                followup = _forge_queue_check(a, current)
            if status in ("pending", "merged"):
                if save_queued_receipt(core, a, decision):
                    os.unlink(attempt)
                return f"{'merged' if status == 'merged' else 'queued'}; {followup}"
            if status == "removed":
                os.unlink(attempt)
        elif confirmation:
            raise module.LandingRetry("no unresolved queue attempt for this receipt and head")
        live = core._landing_forge_call(a, "read")
        live = landing_base.verify_live_range(
            core, repo_dir or core._default_repo_dir(a.repo or "."), current, live,
            reviewed_base=reviewed_base or a.base, use_queue=True,
            merged_result_check=merged_result_check, adapter=a.adapter, item=item,
            expected_policy_blob=expected_policy_blob, retry_exc=module.LandingRetry,
        )
        core._sibling_module("orch_identity_admission").validate_effect(core, live=live, verified_base=current["base"])
        pending = module.check_adapter_pending(live, regime=regime)
        if before_mutate is not None:
            before_mutate()
        # Record the attempt before calling an adapter that can write and then lose its response.
        core._atomic_text(attempt, "queue\n", mode=0o600, transient=True)
        try:
            core._landing_forge_call(
                a, "queue", live, attestation=attestation, recover_queue=True, pending_checks=pending,
            )
        except module.QueueOutcomeUnknown as exc:
            raise ValueError(f"{exc}; queue outcome unknown; run {status_command}; "
                             f"if adapter status is unavailable, {_manual_queue_check(core, a, current)}") from None
        except module.LandingRetry:
            os.unlink(attempt)
            raise
        if save_queued_receipt(core, a, decision):
            os.unlink(attempt)
        return f"queued; {followup}"


def queue_status(core, a):
    core._begin(a)
    state = None
    outstanding = False
    github_marker_state = None
    try:
        item = core.ForgeItem.parse(a.ref)
        if (not a.adapter or not item or a.target != item.ref or not a.receipt or a.operation
                or a.plan or a.clear_followup):
            raise ValueError("use --status --adapter ADAPTER --target ITEM --ref ITEM --risk LEVEL --receipt FILE alone")
        root = core._default_repo_dir(os.path.expanduser(a.repo or "."))
        core._landing_preflight._validate_adapter(a, root)
        core._landing_preflight._landing_checkout(core, root, item.repo)
        saved = core._read_json(os.path.expanduser(a.receipt))
        if (not isinstance(saved, dict) or saved.get("version") != 1 or saved.get("risk") != a.risk
                or saved.get("target") != item.ref or saved.get("repo") != item.repo
                or saved.get("queue") is not True or saved.get("decision") not in ("queued", "land")
                or not isinstance(saved.get("base_ref"), str)
                or not all(isinstance(saved.get(key), str) and core.COMMIT_SHA.fullmatch(saved[key])
                           for key in ("head", "base_tip"))):
            raise ValueError("pass the queue receipt for this item with --receipt FILE")
        state = dict(saved, base=saved["base_tip"])
        outstanding = a.adapter != "github" and os.path.exists(_attempt_path(a, state))
        if a.adapter == "github":
            marker = core._sibling_module("orch_landing_base").read_attempt_marker(core, _github_marker_path(core, a, state))
            github_marker_state = marker.get("state") if marker is not None else None
        result = core._landing_forge_call(a, "status", state)
        status = result.get("status") if isinstance(result, dict) else None
        observed_state = dict(state, status=status) if isinstance(status, str) else dict(state)
        core._sibling_module("orch_identity_shadow_router").observe_landing_execution(
            core, a, reader="queue_receipt", current=observed_state,
            recheck_live=result if isinstance(result, dict) else None,
            active_allow=(status in ("merged", "pending")),
        )
        if outstanding and not _reported_queue_status(core, state, result):
            raise ValueError("queue outcome unknown for the reviewed range")
        checks_error = result.get("checks_error") if a.adapter == "github" else None
        if checks_error:
            print(f"note: GitHub checks unreadable: {checks_error}")
        if status == "merged" and isinstance(result.get("sha"), str) and core.COMMIT_SHA.fullmatch(result["sha"]):
            sha = result["sha"]
            command = core.shlex.join(("git", "-C", root, "fetch", "--all"))
            advice = core._sibling_module("orch_worktrees").landing_advice(core, a, state["head"])
            core._action(f"merged at {sha}; {command}" + advice)
        elif status == "not admitted":
            module = core._sibling_module("orch_landing")
            reason = module._forge_message(result.get("reason")) if isinstance(result.get("reason"), str) else ""
            if a.adapter == "github" and (pending := result.get("pending_checks")):
                reason = f"required checks pending on {state['head']} ({', '.join(pending)})"
            if checks_error:
                recovery = result.get("checks_guidance") or (
                    "grant the token read access to check runs and commit statuses, then recheck with " + core._landing_preflight._status_command(core, a))
            elif saved["decision"] == "queued" or (a.adapter == "github" and result.get("range_changed") is True):
                recovery = "run " + core._land_check_command(a, "--write-receipt", a.receipt, omit=("receipt", "head", "base"))
            elif github_marker_state in ("pending", "admitted"):
                recovery = f"{_manual_queue_check(core, a, state)}; recheck with {core._landing_preflight._status_command(core, a)}"
            else:
                recovery = "run " + core._land_check_command(a, "--operation", "merge", omit=("head", "base"))
            core._action(f"not admitted; {reason or 'the adapter reports no queue entry'}; {recovery}")
        elif status == "pending":
            if (outstanding or github_marker_state in ("pending", "admitted")) and saved["decision"] == "land":
                record = core._land_check_command(a, "--operation", "merge", omit=("head", "base"))
                core._action("pending; record confirmed admission with " + record)
            else:
                core._action("pending; recheck with " + core._landing_preflight._status_command(core, a))
        elif status == "removed" and isinstance(result.get("reason"), str) and result["reason"].strip():
            print("removed: " + core._shown(" ".join(result["reason"].split()), 200))
            retry = core._land_check_command(a, "--write-receipt", a.receipt, omit=("receipt", "head", "base"))
            core._action("resolve the removal reason, then run " + retry)
        else:
            raise ValueError("make the adapter return pending, merged with sha, or removed with reason")
    except (ValueError, OSError, KeyError) as exc:
        if outstanding:
            recovery = _manual_queue_check(core, a, state)
        elif github_marker_state in ("pending", "admitted") and state is not None:
            recovery = f"{_manual_queue_check(core, a, state)}; retry with {core._landing_preflight._status_command(core, a)}"
        elif a.adapter != "github" and state is not None:
            recovery = _forge_queue_check(a, state)
        else:
            recovery = f"retry with {core._landing_preflight._status_command(core, a)}"
        core._action(f"hold landing; {exc}; {recovery}")
        return 3
    return 0
