"""Run and report one-call landing through the preflight adapter."""

import json
import time


class _LandingSettled(Exception):
    """The forge already reports a terminal outcome for this invocation."""


def receipt_preflight(core, a, *options):
    if not a.target:
        return core._land_check_command(a, "--plan", omit=("operation", "adapter", "forge_state", "merge_method"))
    return core._land_check_command(a, *options, "--ref", a.target, "--write-receipt",
                                   a._admission_path.removesuffix(".json") + ".receipt.json",
                                   omit=("operation", "ref", "head", "base"))


def missing_target(core, a, root):
    number = core._sibling_module("orch_review_cap").cap_ref_key(core, a.ref)
    _, names = core._git(root, "remote")
    repos = set()
    if isinstance(number, str) and number.startswith("PR-") and number[3:].isdigit():
        for remote in names.splitlines():
            rc, url = core._git(root, "remote", "get-url", "--", remote)
            if rc == 0 and (repo := core._landing_remote_repo(url.strip())):
                repos.add(repo)
    if len(repos) == 1:
        a._landing_recovery = core._land_check_command(a, "--target", f"{repos.pop()}#{number[3:]}")
    else:
        a._landing_recovery = core.shlex.join(("git", "-C", root, "remote", "-v"))


def _read_admission(core, a):
    try:
        cached = core._read_json(a._admission_path)
    except (OSError, ValueError, RecursionError):
        return {}
    return cached if isinstance(cached, dict) else {}


def _confirm_admission(core, a, status, head, branch, reviewed=None):
    admitted = reviewed or _read_admission(core, a)
    requested = core._opt_str(a, "head")
    if not requested or head == requested.lower():
        if reviewed is None:
            a._observed_landing = (status, head)
            return
        if (head, branch) == (admitted.get("head"), admitted.get("base_ref")):
            core._sibling_module("orch_identity_admission").validate_effect(core, live=reviewed)
            _save_admission(core, a, reviewed)
            raise _LandingSettled(status)
    root = core._default_repo_dir(a.repo or ".")
    a._landing_recovery = core._review_fix_command(a, root, a.repo_name, a.target, head=head)
    raise ValueError(f"{status} head {head} on {branch} does not match the admitted reviewed range")


def _github_landing_state(core, a, *, reviewed=None, timeout=None):
    retry_removed = vars(a).get("retry_removed")
    head, branch, status, issues = core._sibling_module("orch_landing").github_landing_state(
        a.target, retry_removed=retry_removed, timeout=timeout,
    )
    if change := core._refs.current_change():
        change.github_pull(a.target)
        router = core._sibling_module("orch_identity_shadow_router")
        if reviewed is None:
            router.configure_context(
                core, operation="land", target=a.target, head=head,
                linked_issue_live_links=tuple(issues) if isinstance(issues, (list, tuple)) else None,
                linked_issue_live_source="github",
            )
            router._record_reader(router._state(change), "landing_adapter")
        else:
            router.observe_landing_execution(
                core, a, reader="landing_adapter", active_allow=(status not in ("removed", "closed")),
            )
    if status in ("queued", "merged"):
        if reviewed is not None and issues != a._linked_issues:
            raise ValueError("forge linked issues changed while checking the reviewed range")
        _confirm_admission(core, a, status, head, branch, reviewed)
    if status == "removed":
        _removed_from_queue(core, a, issues.get("reason") or "GitHub supplied no reason", issues.get("id"))
    if status == "closed":
        raise ValueError("the pull request is closed; reopen it before landing")
    return head, branch, issues


def _removed_from_queue(core, a, reason, event_id):
    if isinstance(event_id, str) and event_id and event_id.isprintable() and not event_id.startswith("-"):
        a._landing_recovery = core._land_check_command(a, "--retry-removed", event_id, omit=("head", "base"))
    elif a.adapter != "github":
        a._landing_recovery = '"${EDITOR:-vi}" ' + core.shlex.quote(a.adapter)
        reason += "; make the adapter report a stable removal_id before retrying"
    raise ValueError("removed from the merge queue: " + reason)


def _adapter_admission(core, a, state, *, reviewed=None, timeout=None):
    try:
        result = core._landing_preflight._landing_forge_call(core, a, "status", state, timeout=timeout)
    except ValueError:
        a._landing_recovery = receipt_preflight(core, a)
        raise
    status = result.get("status") if isinstance(result, dict) else None
    if status in ("pending", "merged"):
        head, branch = result.get("head"), result.get("base_ref")
        if (not isinstance(head, str) or not core.COMMIT_SHA.fullmatch(head)
                or not isinstance(branch, str) or not branch.strip()):
            a._landing_recovery = receipt_preflight(core, a, "--plan")
            raise ValueError("make the forge adapter report the queued or merged head and base_ref in status")
        if (head, branch) != (state["head"], state["base_ref"]):
            root = core._default_repo_dir(a.repo or ".")
            a._landing_recovery = core._review_fix_command(a, root, a.repo_name, a.target, head=state["head"])
            raise ValueError(f"forge status head {head} on {branch} differs from the live PR range")
        return _confirm_admission(core, a, "queued" if status == "pending" else status, head, branch, reviewed)
    if status == "removed" and isinstance(result.get("reason"), str) and result["reason"].strip():
        event_id = result.get("removal_id")
        if event_id and event_id == vars(a).get("retry_removed"):
            a._confirmed_retry_removed = event_id
            return
        _removed_from_queue(core, a, result["reason"], event_id)
    if status != "not admitted":
        a._landing_recovery = receipt_preflight(core, a)
        raise ValueError("check the adapter status operation for this target; it must report not admitted, pending, merged or removed")


def confirm_reviewed_status(core, a, preflight, policy, approval):
    current = preflight.prepared.state
    rows = ([approval.qualifying.get("review", {})] if policy.required and approval.qualifying
            else [] if policy.required else approval.ready)
    if not any((row.get("base"), row.get("head")) == (a.base, a.head) for row in rows):
        a._landing_recovery = core._review_fix_command(a, preflight.repo_dir, policy.repo, policy.ref, a.base, a.head)
        return preflight.gate.hold("review-evidence", "hold landing; record a clean review for the observed range")
    try:
        if a.adapter == "github":
            _github_landing_state(core, a, reviewed=current)
        else:
            _adapter_admission(core, a, current, reviewed=current)
    except ValueError as exc:
        return preflight.gate.hold("receipt-or-forge", f"hold landing; {exc}")
    return preflight.gate.hold("receipt-or-forge", "hold landing; forge status changed while checking the reviewed range")


def _execute_one_call(core, a, current, use_queue, attestation, gate, inputs=None):
    module = core._sibling_module("orch_landing")
    landing_base = core._sibling_module("orch_landing_base")
    repo_dir = core._default_repo_dir(a.repo or ".")
    ledger_path = core._opt_str(a, "ledger") or core.def_ledger(core._opt_str(a, "assets") or core.def_assets())
    merged_check = (inputs or {}).get("merged_result_check")
    regime = (inputs or {}).get("merge_queue_checks") or "auto"
    item = core.ForgeItem.parse(current["target"])
    expected_blob = landing_base.policy_blob_oid_local(core, repo_dir, current["base"])
    allow_base_advance = bool(use_queue and not merged_check)
    wait_checks = core._opt_bool(a, "wait_checks")
    operation = "queue" if use_queue else "merge"
    marker_path = landing_base.attempt_marker_path(
        ledger_path, a.adapter, current["target"], current["base_ref"], current["head"], operation,
    )
    base_delay, max_delay, budget = landing_base.wait_checks_config()
    deadline = time.monotonic() + budget
    last_pending = []

    def remaining_timeout():
        if not wait_checks:
            return None
        left = deadline - time.monotonic()
        if left <= 0:
            raise module.PendingRequiredChecks(current["head"], last_pending or ["required checks"])
        return left

    def verify_github_base(live_base, live_blob):
        ok, reason = landing_base.is_base_invariant(
            core, repo_dir, old_tip=current["base"], new_tip=live_base, head=current["head"],
            reviewed_base=a.base, expected_policy_blob=expected_blob, live_policy_blob=live_blob,
            item=item, adapter=a.adapter, timeout=remaining_timeout(),
        )
        if not ok:
            raise module.LandingRetry(f"{reason} before execution")

    class _AttemptError(Exception):
        def __init__(self, attempted):
            self.attempted = attempted

    def attempt_once(active_regime):
        attempted = False
        is_status = attestation and attestation.get("signal", "").startswith("status:review/cross-family/")
        if a.adapter == "github":
            head, branch, issues = _github_landing_state(core, a, reviewed=current, timeout=remaining_timeout())
            if (head, branch, issues) != (current["head"], current["base_ref"], a._linked_issues):
                raise module.LandingRetry("forge range or linked issues changed before execution")
        live = core._landing_preflight._landing_forge_call(
            core, a, "read", attestation=None if is_status else attestation, timeout=remaining_timeout(),
        )
        if a.adapter == "github":
            live = dict(live, linked_issues=list(a._linked_issues))
        live = landing_base.verify_live_range(
            core, repo_dir, current, live, reviewed_base=a.base, use_queue=use_queue,
            merged_result_check=merged_check, adapter=a.adapter, item=item,
            expected_policy_blob=expected_blob, retry_exc=module.LandingRetry,
            drift_message="forge range or linked issues changed before execution",
            timeout=remaining_timeout(),
        )
        if a.adapter != "github":
            try:
                _adapter_admission(core, a, live, reviewed=current, timeout=remaining_timeout())
            except _LandingSettled:
                landing_base.write_attempt_marker(core, marker_path, {
                    "state": "admitted", "target": current["target"], "base_ref": current["base_ref"],
                    "head": current["head"], "operation": operation, "retry_removed": vars(a).get("retry_removed"),
                })
                raise
        if hold_rc := landing_base.recheck_ledger_before_execution(
            core, a, ledger_path, deadline=deadline if wait_checks else None,
        ):
            return ("recheck-hold", hold_rc)
        core._sibling_module("orch_identity_shadow_router").observe_landing_execution(
            core, a, reader="landing_once", current=current, recheck_live=live, active_allow=True,
        )
        core._sibling_module("orch_identity_admission").validate_effect(core, live=live)
        retry_removed = vars(a).get("retry_removed")
        marker = landing_base.read_attempt_marker(core, marker_path)
        if marker is not None:
            fresh_retry = bool(retry_removed and marker.get("retry_removed") != retry_removed)
            if fresh_retry or marker.get("state") == "pending":
                landing_base.clear_attempt_marker(marker_path)
            elif marker.get("state") == "admitted":
                _save_admission(core, a, current)
                raise _LandingSettled("queued" if use_queue else "merged")
        pending_names = module.check_adapter_pending(live, regime=active_regime) if use_queue else ()
        if pending_names:
            last_pending[:] = list(pending_names)
        landing_base.write_attempt_marker(core, marker_path, {
            "state": "pending", "target": current["target"], "base_ref": current["base_ref"],
            "head": current["head"], "operation": operation, "retry_removed": retry_removed,
        })
        attempted = True
        try:
            core._landing_preflight._landing_forge_call(
                core, a, operation, live, attestation=attestation, recover_queue=True,
                verify_base=verify_github_base if (use_queue and allow_base_advance and a.adapter == "github") else None,
                merge_queue_checks=active_regime if use_queue else None,
                pending_checks=pending_names, timeout=remaining_timeout(),
            )
        except ValueError as exc:
            if not isinstance(exc, module.QueueOutcomeUnknown):
                landing_base.clear_attempt_marker(marker_path)
            raise _AttemptError(attempted) from exc
        landing_base.write_attempt_marker(core, marker_path, {
            "state": "admitted", "target": current["target"], "base_ref": current["base_ref"],
            "head": current["head"], "operation": operation, "retry_removed": retry_removed,
        })
        _save_admission(core, a, current)
        return live

    attempted = False
    try:
        delay = base_delay
        active_regime = regime
        while True:
            if wait_checks and time.monotonic() >= deadline:
                raise module.PendingRequiredChecks(current["head"], last_pending or ["required checks"])
            try:
                with landing_base.bounded_file_lock(
                    core, landing_base.target_lock_path(ledger_path, current["target"]),
                    deadline=deadline if wait_checks else None,
                ):
                    result = attempt_once(active_regime)
                if isinstance(result, tuple) and result[0] == "recheck-hold":
                    return result[1]
                break
            except TimeoutError:
                raise module.PendingRequiredChecks(current["head"], last_pending or ["required checks"]) from None
            except _AttemptError as wrapped:
                attempted = wrapped.attempted
                exc = wrapped.__cause__ or wrapped.__context__
                if isinstance(exc, module.PendingRequiredChecks):
                    last_pending[:] = list(exc.names)
                    if wait_checks and time.monotonic() < deadline:
                        active_regime = "before-enqueue"
                        sleep_for = min(delay, max(0.0, deadline - time.monotonic()))
                        if sleep_for > 0:
                            time.sleep(sleep_for)
                        if time.monotonic() >= deadline:
                            raise exc from None
                        delay = min(max_delay, delay * 2)
                        continue
                raise exc from None
            except module.PendingRequiredChecks as exc:
                last_pending[:] = list(exc.names)
                if wait_checks and time.monotonic() < deadline:
                    active_regime = "before-enqueue"
                    sleep_for = min(delay, max(0.0, deadline - time.monotonic()))
                    if sleep_for > 0:
                        time.sleep(sleep_for)
                    if time.monotonic() >= deadline:
                        raise
                    delay = min(max_delay, delay * 2)
                    continue
                raise
    except ValueError as exc:
        detail = str(exc)
        pending = isinstance(exc, module.PendingRequiredChecks)
        if isinstance(exc, module.UnknownRequiredChecks):
            a._landing_recovery = exc.command
        if attempted and not pending:
            reconcile_timeout = max(0.05, deadline - time.monotonic()) if wait_checks else None
            if not wait_checks or deadline > time.monotonic():
                try:
                    if a.adapter == "github":
                        _github_landing_state(core, a, reviewed=current, timeout=reconcile_timeout)
                    else:
                        _adapter_admission(core, a, current, reviewed=current, timeout=reconcile_timeout)
                except _LandingSettled:
                    landing_base.write_attempt_marker(core, marker_path, {
                        "state": "admitted", "target": current["target"], "base_ref": current["base_ref"],
                        "head": current["head"], "operation": operation, "retry_removed": vars(a).get("retry_removed"),
                    })
                    raise
                except ValueError as status_error:
                    if isinstance(exc, module.QueueOutcomeUnknown) and "queue outcome unknown" not in detail:
                        detail += "; queue outcome unknown"
                    if vars(a).get("_landing_recovery"):
                        detail += f"; status check: {status_error}"
        if not vars(a).get("_landing_recovery"):
            a._landing_recovery = core._landing_preflight._landing_retry(core, a, exc)
        gate.inputs = None
        return gate.hold("checks-pending" if pending else "receipt-or-forge", f"hold landing; {detail}")
    gate.passed()
    if not use_queue:
        advice = core._sibling_module("orch_worktrees").landing_advice(core, a, current["head"])
        if advice:
            print("advisory: " + advice.removeprefix("; "))
    print("queued" if use_queue else "merged")
    return 0


def _save_admission(core, a, current):
    admission = {key: current[key] for key in ("head", "base_ref")}
    try:
        core._atomic_text(a._admission_path, json.dumps(admission) + "\n", mode=0o600)
    except OSError:
        print("advisory: restore ledger write access to remember the admitted reviewed head")


def revalidate_settled(core, a, previous):
    """A cached effect can describe only its original forge item and range."""
    preflight = core._landing_preflight
    try:
        approved = a._approved_range
        target = approved.get("target") if isinstance(approved, dict) else None
        if not isinstance(target, str) or not core.ForgeItem.parse(target):
            raise ValueError("restore the canonical forge target in the recorded operation")
        a.target = target
        preflight._validate_adapter(a, core._default_repo_dir(a.repo or "."))
        live = preflight._landing_forge_call(core, a, "read")
        if a.adapter == "github":
            issues = core._sibling_module("orch_landing").github_closing_issues(
                live["target"], expected_head=live["head"], expected_base_ref=live["base_ref"],
            )
            live = dict(live, linked_issues=list(issues))
        if preflight._effect_coordinates(live) == a._approved_range:
            return previous
        error = "forge range changed since the recorded operation"
    except ValueError as exc:
        error = str(exc)
    retry = (preflight._fresh_receipt(core, a) if a.receipt else
             core._land_check_command(a, omit=("base", "head")))
    text = f"action: hold landing; {error}; verify the previous outcome before running {retry}\n"
    if core._opt_bool(a, "json"):
        text = core._sibling_module("orch_json").command_output(a, 3, text)
    return {"status": 3, "stdout": text, "stderr": ""}


def linked_recovery(core, a, preflight, policy, entries, cap):
    router = core._sibling_module("orch_identity_shadow_router")
    bundle = router.ensure_bundle(core, reader="one_call_evidence", path=policy.ledger_path, repo=policy.repo)
    linked = bundle.snapshot.linked_issue if bundle else None
    granted = bool(linked and linked.granted and linked.edge)
    router.observe_decision(core, "one_call_evidence", active_allow=granted, path=policy.ledger_path, repo=policy.repo, ref=policy.ref)
    if granted:
        issue = linked.edge.issue_target
        stopped, recovery, final = cap.landing_recovery(core, a, preflight, policy._replace(ref=issue), entries)
        if stopped:
            return stopped, recovery, final
    return None
