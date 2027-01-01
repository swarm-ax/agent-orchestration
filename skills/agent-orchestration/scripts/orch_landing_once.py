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


def _github_landing_state(core, a, *, reviewed=None, timeout=None, deadline=None):
    retry_removed = vars(a).get("retry_removed")
    confirmed = []
    extra = {"on_retry_removed": confirmed.append} if retry_removed else {}
    head, branch, status, issues = core._sibling_module("orch_landing").github_landing_state(
        a.target, retry_removed=retry_removed, timeout=timeout, deadline=deadline, **extra,
    )
    if (retry_removed and status == "open" and confirmed == [retry_removed]
            and (reviewed is None or (head, branch) == (reviewed.get("head"), reviewed.get("base_ref")))):
        a._confirmed_retry_removed = retry_removed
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


def _adapter_admission(core, a, state, *, reviewed=None, timeout=None, deadline=None):
    try:
        result = core._landing_preflight._landing_forge_call(
            core, a, "status", state, timeout=timeout, deadline=deadline,
        )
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
    deadline = vars(a).get("_wait_checks_deadline") if core._opt_bool(a, "wait_checks") else None
    try:
        if a.adapter == "github":
            _github_landing_state(core, a, reviewed=current, deadline=deadline)
        else:
            _adapter_admission(core, a, current, reviewed=current, deadline=deadline)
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
    wait_checks = core._opt_bool(a, "wait_checks")
    base_delay, max_delay, budget = landing_base.wait_checks_config()
    deadline = vars(a).get("_wait_checks_deadline") if wait_checks else None
    if wait_checks and deadline is None:
        deadline = time.monotonic() + budget
    expected_blob = landing_base.policy_blob_oid_local(core, repo_dir, current["base"], deadline=deadline)
    allow_base_advance = bool(use_queue and not merged_check)
    operation = "queue" if use_queue else "merge"
    marker_path = landing_base.attempt_marker_path(
        ledger_path, a.adapter, current["target"], current["base_ref"], current["head"], operation,
    )
    last_pending = []

    def check_deadline():
        if deadline is not None and deadline <= time.monotonic():
            raise module.PendingRequiredChecks(current["head"], last_pending or ["required checks"])

    def verify_github_base(live_base, live_blob):
        check_deadline()
        ok, reason = landing_base.is_base_invariant(
            core, repo_dir, old_tip=current["base"], new_tip=live_base, head=current["head"],
            reviewed_base=a.base, expected_policy_blob=expected_blob, live_policy_blob=live_blob,
            item=item, adapter=a.adapter, deadline=deadline,
        )
        if not ok:
            raise module.LandingRetry(f"{reason} before execution")

    def mark_admitted():
        landing_base.write_attempt_marker(core, marker_path, {
            "state": "admitted", "target": current["target"], "base_ref": current["base_ref"],
            "head": current["head"], "operation": operation, "retry_removed": vars(a).get("retry_removed"),
        })

    def attempt_once(active_regime):
        check_deadline()
        a._confirmed_retry_removed = None
        is_status = attestation and attestation.get("signal", "").startswith("status:review/cross-family/")
        if a.adapter == "github":
            try:
                head, branch, issues = _github_landing_state(core, a, reviewed=current, deadline=deadline)
            except _LandingSettled:
                mark_admitted()
                raise
            if (head, branch, issues) != (current["head"], current["base_ref"], a._linked_issues):
                raise module.LandingRetry("forge range or linked issues changed before execution")
        live = core._landing_preflight._landing_forge_call(
            core, a, "read", attestation=None if is_status else attestation, deadline=deadline,
        )
        if a.adapter == "github":
            live = dict(live, linked_issues=list(a._linked_issues))
        live = landing_base.verify_live_range(
            core, repo_dir, current, live, reviewed_base=a.base, use_queue=use_queue,
            merged_result_check=merged_check, adapter=a.adapter, item=item,
            expected_policy_blob=expected_blob, retry_exc=module.LandingRetry,
            drift_message="forge range or linked issues changed before execution",
            deadline=deadline,
        )
        if a.adapter != "github":
            try:
                _adapter_admission(core, a, live, reviewed=current, deadline=deadline)
            except _LandingSettled:
                mark_admitted()
                raise
        if hold_rc := landing_base.recheck_ledger_before_execution(core, a, ledger_path, deadline=deadline):
            return ("recheck-hold", hold_rc)
        core._sibling_module("orch_identity_shadow_router").observe_landing_execution(
            core, a, reader="landing_once", current=current, recheck_live=live, active_allow=True,
        )
        core._sibling_module("orch_identity_admission").validate_effect(core, live=live, verified_base=current["base"])
        retry_removed = vars(a).get("retry_removed")
        marker = landing_base.read_attempt_marker(core, marker_path)
        if marker is not None:
            confirmed_retry = vars(a).get("_confirmed_retry_removed")
            fresh_retry = bool(
                retry_removed and confirmed_retry == retry_removed and marker.get("retry_removed") != retry_removed
            )
            if fresh_retry:
                landing_base.clear_attempt_marker(marker_path)
            elif marker.get("state") == "admitted":
                _save_admission(core, a, current)
                raise _LandingSettled("queued" if use_queue else "merged")
            elif marker.get("state") == "pending":
                raise module.QueueOutcomeUnknown(
                    "queue outcome unknown: a previous attempt for this head did not finish; verify queue status before retrying"
                )
        pending_names = module.check_adapter_pending(live, regime=active_regime) if use_queue else ()
        if pending_names:
            last_pending[:] = list(pending_names)
        check_deadline()

        def write_pending():
            landing_base.write_attempt_marker(core, marker_path, {
                "state": "pending", "target": current["target"], "base_ref": current["base_ref"],
                "head": current["head"], "operation": operation, "retry_removed": retry_removed,
            })

        def before_github_mutate():
            if hold_rc := landing_base.recheck_ledger_before_execution(core, a, ledger_path, deadline=deadline):
                raise landing_base.LedgerRecheckHold(hold_rc)
            check_deadline()
            write_pending()

        if a.adapter != "github":
            write_pending()
        try:
            core._landing_preflight._landing_forge_call(
                core, a, operation, live, attestation=attestation, recover_queue=True,
                verify_base=verify_github_base if (use_queue and allow_base_advance and a.adapter == "github") else None,
                merge_queue_checks=active_regime if use_queue else None,
                pending_checks=pending_names, deadline=deadline,
                before_mutate=before_github_mutate if a.adapter == "github" else None,
            )
        except landing_base.LedgerRecheckHold as hold:
            return ("recheck-hold", hold.rc)
        except ValueError as exc:
            if not isinstance(exc, module.QueueOutcomeUnknown):
                landing_base.clear_attempt_marker(marker_path)
                raise
            detail = str(exc)
            if "queue outcome unknown" not in detail:
                detail += "; queue outcome unknown"
            if deadline is None or time.monotonic() < deadline:
                try:
                    if a.adapter == "github":
                        _github_landing_state(core, a, reviewed=current, deadline=deadline)
                    else:
                        _adapter_admission(core, a, current, reviewed=current, deadline=deadline)
                except _LandingSettled:
                    mark_admitted()
                    raise
                except ValueError as status_error:
                    if vars(a).get("_landing_recovery"):
                        detail += f"; status check: {status_error}"
            raise module.QueueOutcomeUnknown(detail) from None
        mark_admitted()
        _save_admission(core, a, current)
        return live

    try:
        delay = base_delay
        active_regime = regime
        while True:
            check_deadline()
            try:
                with landing_base.bounded_file_lock(
                    core, landing_base.target_lock_path(ledger_path, current["target"]),
                    deadline=deadline,
                ):
                    result = attempt_once(active_regime)
                if isinstance(result, tuple) and result[0] == "recheck-hold":
                    return result[1]
                break
            except TimeoutError:
                raise module.PendingRequiredChecks(current["head"], last_pending or ["required checks"]) from None
            except landing_base.LandingLockUnusable as exc:
                gate.inputs = None
                return gate.hold("receipt-unwritable", f"hold landing; {exc}")
            except module.PendingRequiredChecks as exc:
                last_pending[:] = list(exc.names)
                if wait_checks and deadline is not None and time.monotonic() < deadline:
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
