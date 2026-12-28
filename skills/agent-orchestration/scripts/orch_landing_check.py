"""Review and follow-up decisions for land-check."""

from __future__ import annotations

from contextlib import redirect_stdout
from functools import partial
import io
import os
import time
from typing import NamedTuple, Optional, TYPE_CHECKING

if TYPE_CHECKING:
    from orch_core import ForgeItem


try:
    from orch_landing_policy import (
        _LandingInputs as _LandingInputs,
        _LandingPolicy as _LandingPolicy,
        _landing_inputs as _landing_inputs,
        _landing_repo_identity as _landing_repo_identity,
        _landing_policy as _landing_policy,
        _landing_high_risk as _landing_high_risk,
        _read_review_attestation as _read_review_attestation,
        _review_signal as _review_signal,
    )
except ModuleNotFoundError:
    from importlib.util import module_from_spec, spec_from_file_location
    from pathlib import Path

    _spec = spec_from_file_location("orch_landing_policy", Path(__file__).with_name("orch_landing_policy.py"))
    _module = module_from_spec(_spec)
    _spec.loader.exec_module(_module)
    _LandingInputs = _module._LandingInputs
    _LandingPolicy = _module._LandingPolicy
    _landing_inputs = _module._landing_inputs
    _landing_repo_identity = _module._landing_repo_identity
    _landing_policy = _module._landing_policy
    _landing_high_risk = _module._landing_high_risk
    _read_review_attestation = _module._read_review_attestation
    _review_signal = _module._review_signal


class _LandingReviewEvidence(NamedTuple):
    available: Optional[list[str]]
    catalog: Optional[dict]
    rebase_errors: dict[int, str]
    rows: list[dict]
    disclosure_rows: list[dict]
    head: str
    ready: list[dict]
    chain: dict


class _LandingReviewApproval(NamedTuple):
    catalog: Optional[dict]
    attested: dict[int, dict]
    qualifying: Optional[dict]
    ready: list[dict]


def land_check_cmd(core, a):
    if core._opt_str(a, "queue_confirmation") and (
            not a.receipt or a.operation != "merge" or a.adapter in (None, "github") or a.status or a.plan
            or not a.head or not core.COMMIT_SHA.fullmatch(a.head)):
        core._action("hold landing; use --queue-confirmation with --adapter EXECUTABLE --receipt FILE "
                     "--operation merge --head FULL_SHA as printed by queue recovery")
        return 3
    if core._opt_bool(a, "status"):
        return core._sibling_module("orch_landing_queue_receipt").queue_status(core, a)
    if core._opt_bool(a, "plan"):
        return core._sibling_module("orch_review_plan").land_plan_cmd(
            core, a, _landing_inputs, _landing_policy, _review_evidence_with_cap, _landing_review_approval,
        )
    if core._landing_preflight._one_call(a):
        return core._sibling_module("orch_landing_report").land_one_call(core, a, _check_landing)
    return _check_landing(core, a)


def _check_landing(core, a):
    router = core._sibling_module("orch_identity_shadow_router")
    projection = core._sibling_module("orch_gate_projection")
    ap = core._opt_str(a, "assets") or core.def_assets()
    ledger_path = core._opt_str(a, "ledger") or core.def_ledger(ap)
    snapshot_mod = core._sibling_module("orch_ledger_snapshot")
    if core._opt_bool(a, "wait_checks") and core._landing_preflight._one_call(a) and vars(a).get("_wait_checks_deadline") is None:
        a._wait_checks_deadline = time.monotonic() + core._sibling_module("orch_landing_base").wait_checks_config()[2]
    token = core._git_deadline.set(vars(a).get("_wait_checks_deadline"))
    try:
        with snapshot_mod.ledger_snapshot(ledger_path) as snap:
            preflight = _landing_inputs(core, a)
            if isinstance(preflight, int):
                return router.observe_landing_gate(core, a, preflight, None, projection.project_landing(preflight).exit_code)
            policy = _landing_policy(core, a, preflight)
            if isinstance(policy, int):
                a._last_hold_reason = preflight.gate.last_reason
                return router.observe_landing_gate(core, a, preflight, policy, projection.project_landing(policy).exit_code)
            if (preflight.prepared is not None and a.adapter == "github" and not a.forge_state
                    and core._preference(policy.assets, "landing.github_check_evidence", False) is True):
                core._landing_preflight._report_github_landing_ci(
                    core, preflight.replay, preflight.prepared, deadline=vars(a).get("_wait_checks_deadline"))
            if preflight.clearing:
                rc = _checked_reviews(core, a, preflight, policy)
                a._last_hold_reason = preflight.gate.last_reason
                return rc
            landing_base = core._sibling_module("orch_landing_base")
            try:
                path, store = os.path.realpath(policy.ledger_path), core._ledger.backend(policy.ledger_path)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                snap.ensure_loaded(store)
                a._refresh_landing_invalidates = partial(landing_base.landing_invalidates, core, a, preflight, policy, snap)
                a._landing_invalidates = inv = a._refresh_landing_invalidates()
                for _ in range(8):  # reload outside the lock; a changed ledger is never rescanned while holding it
                    with landing_base.reviews_lock(core, path, vars(a).get("_wait_checks_deadline")):
                        if not core._sibling_module("orch_review_cap").refresh_locked_scope(core, inv) and landing_base.unchanged(snap, store, inv):
                            a._landing_evidence_revision = snap._revision
                            break
                    snap.invalidate()
                    router.configure_context(core, force_refresh=True)
                    if hold := router.admission_hold(core, repo=policy.repo, path=policy.ledger_path, reader="landing_repo_identity"):
                        a._last_hold_reason = "review-identity"
                        return core._sibling_module("orch_projection_reporting").stop(core, hold)
                    snap.ensure_loaded(store)
                    a._landing_invalidates = inv = a._refresh_landing_invalidates()
                else:
                    raise landing_base.LandingLockBusy("rerun land-check; review ledger changed continuously")
            except TimeoutError:
                a._last_hold_reason = "checks-pending"
                return preflight.gate.hold("checks-pending", "hold landing; wait-checks budget expired")
            except OSError as exc:
                a._last_hold_reason = "review-ledger"
                action = exc if isinstance(exc, landing_base.LandingLockBusy) else "restore access to the review ledger"
                return preflight.gate.hold("review-ledger", f"hold landing; {action}")
            a._revalidate_ledger_decision = partial(_revalidate_ledger_decision, core, a, preflight, policy)
            rc = _checked_reviews(core, a, preflight, policy)
            a._last_hold_reason = preflight.gate.last_reason
            return rc
    finally:
        core._git_deadline.reset(token)


def _revalidate_ledger_decision(core, a, preflight, policy):
    router = core._sibling_module("orch_identity_shadow_router")
    if hold := router.admission_hold(core, repo=policy.repo, path=policy.ledger_path, reader="landing_repo_identity"):
        a._last_hold_reason = "review-identity"
        return core._sibling_module("orch_projection_reporting").stop(core, hold)
    buf = io.StringIO()
    a._revalidate_only = True
    try:
        with redirect_stdout(buf):
            rc = _decide_reviews(core, a, preflight, policy)
    finally:
        a._revalidate_only = False
    if rc == 0:
        return None
    if buf.getvalue():
        print(buf.getvalue(), end="")
    a._last_hold_reason = preflight.gate.last_reason
    return rc


def _checked_reviews(core, a, preflight, policy):
    report = core._sibling_module("orch_landing_report")
    return report.checked_reviews(core, a, preflight, policy, _decide_reviews)


def _decide_reviews(core, a, preflight, policy):
    evidence, cap_recovery, cap_final = _review_evidence_with_cap(core, a, preflight, policy)
    if isinstance(evidence, int):
        return evidence
    approval = _landing_review_approval(core, a, preflight, policy, evidence, cap_recovery)
    if isinstance(approval, int):
        return approval
    if vars(a).get("_observed_landing"):
        return core._sibling_module("orch_landing_once").confirm_reviewed_status(core, a, preflight, policy, approval)
    return _approved_landing(core, a, preflight, policy, evidence, approval, cap_recovery, cap_final)


def _approved_landing(core, a, preflight, policy, evidence, approval, cap_recovery, cap_final):
    gate, prepared = preflight.gate, preflight.prepared
    assets, available, catalog = policy.assets, evidence.available, approval.catalog
    qualifying = approval.qualifying
    if block := core._sibling_module("orch_review_adjudicate").missing_block(core, evidence.disclosure_rows, prepared):
        print(block)
        source = "supply --adapter or --forge-state to read it and " if prepared is None else ""
        return gate.hold("adjudications", "hold landing; add the Orchestrator adjudications block above to the PR body and "
                         + source + "rerun " + core._land_check_command(a))
    check_followups = a.risk == "high" or (prepared is not None and policy.required)

    if qualifying and "exception" in qualifying:
        gate.grants["exception"] = core._landing_fingerprint(qualifying["exception"])

    def approve(action="land now"):
        if preflight.clearing:
            return gate.hold("followup-clear-missing", "hold landing; no unscoped follow-up blocks this decision; "
                             "rerun without --clear-followup")
        if (result := _check_landing_target(core, a, preflight, policy, evidence.head, cap_recovery, cap_final)) is not None:
            return result
        if vars(a).get("_revalidate_only"):
            run = ((qualifying or {}).get("review") or {}).get("run_id")
            a._revalidated_chain_state = (evidence.chain, evidence.head, run)
            return 0
        projection = core._sibling_module("orch_gate_projection")
        run = ((qualifying or {}).get("review") or {}).get("run_id")
        decision = projection.project_landing(0, run, approved=True)
        gate.landing_decision = decision
        if not decision.permission or decision.typed_next_action != projection.Action.LAND:
            return gate.hold("review", "hold landing; rerun land-check --plan")
        if evidence.chain:
            if hold_rc := core._sibling_module("orch_landing_base").append_merge_chain_checked(
                core, a, policy, gate, decision, evidence,
            ):
                return hold_rc
        gate_for_landing = core._sibling_module("orch_landing_report").LandingReport(gate, core, a, policy, decision)
        if prepared is None:
            a._manual_land = policy.target_policy.get("Land")
            gate_for_landing.passed()
            if policy.queue:
                core._landing_preflight.manual_queue(core, a.ref, evidence.head, policy.target_policy)
                action = "use the queue commands above" + action.removeprefix("land now")
            core._action(action)
            return decision.exit_code
        selected = qualifying or {"reviews": approval.ready}
        inputs = {
            "signal": policy.signal, "options": policy.options, "independent_review_required": policy.required,
            "legacy_item": policy.legacy_item, "policy_source": preflight.loaded.get("source_rel"),
            "attest": core._process_choice(policy.parsed, "Review-attest", core._preference(assets, "review.attest"), "reviewer"),
            "high_risk": policy.parsed.get("High risk", []), "land": policy.parsed.get("Land"),
            "merge_queue": policy.parsed.get("Merge-queue"), "merged_result_check": policy.parsed.get("Merged-result check"),
            "merged_result_env": policy.parsed.get("Merged-result env", []),
            "adapter": (os.path.realpath(os.path.expanduser(a.adapter))
                        if a.adapter and a.adapter != "github" else a.adapter),
            "merge_method": (a.merge_method or core.DEFAULT_GITHUB_MERGE_METHOD) if a.adapter == "github" else None,
            "harness": getattr(assets, "harness", None), "available": available, "catalog": catalog,
            "families": sorted(core._review_families(core._exposed_review_models(catalog, assets, available))) if catalog else [],
        }
        if policy.queue:
            inputs["enqueue"] = True
        if mqc := policy.parsed.get("Merge-queue-checks"):
            inputs["merge_queue_checks"] = mqc
        if check_followups:
            inputs.update(hold_hours=hold_hours, followups=[fu for fu, _ in fus], landing_action=action)
        receipt_evidence = {
            "selected": selected, "rounds": evidence.rows,
            **({"waived_verification": waived} if (waived := gate.inputs.get("waived_verification")) else {}),
            "attestations": [approval.attested[id(row)] for row in approval.ready if id(row) in approval.attested],
        }
        if evidence.chain:
            receipt_evidence["merge_chain"] = evidence.chain
        return core._finish_landing(
            a, prepared, policy.repo, inputs, receipt_evidence, action, policy.adapter_attestation, gate_for_landing,
        )

    if not check_followups:
        return approve()
    catalog, exposed, hold_hours, all_fus, fus, hold = core._landing_followups._landing_followup_inputs(
        core, a, preflight, policy, catalog, available,
    )
    if not fus and hold is None:
        return approve()
    return core._landing_followups._landing_followup_decision(
        core=core, a=a, replay=preflight.replay, assets_path=preflight.assets_path, gate=gate,
        blocking_followups=preflight.blocking_followups, assets=assets, now=policy.now, available=available,
        catalog=catalog, approve=approve, exposed=exposed, hold_hours=hold_hours,
        all_fus=all_fus, fus=fus, hold=hold, land_check=land_check_cmd,
    )


def _check_landing_target(core, a, preflight, policy, head, cap_recovery=None, cap_final=None):
    gate = preflight.gate
    tip = preflight.target_tip
    report = core._sibling_module("orch_landing_report")
    gate.defer_reminder(partial(report.fetch_reminder, core, preflight))
    deadline = vars(a).get("_wait_checks_deadline")
    if tip != head:
        left = None if deadline is None else deadline - time.monotonic()
        if left is not None and left <= 0:
            return gate.hold("checks-pending", "hold landing; wait-checks budget expired")
        stale_rc, _ = core._git(
            preflight.repo_dir, "--no-replace-objects", "merge-base", "--is-ancestor", tip, head,
        )
        if stale_rc == 124 and deadline is not None:
            return gate.hold("checks-pending", "hold landing; wait-checks budget expired")
        stale = stale_rc != 0
    else:
        stale = False
    landing_policy = policy.target_policy
    if (stale and (not policy.queue or landing_policy.get("Merged-result check"))
            and not core._landing_preflight._merged_result_check(
                preflight.repo_dir, tip, head, landing_policy.get("Merged-result check"),
                landing_policy.get("Merged-result env", ()), deadline=deadline)):
        cap = core._sibling_module("orch_review_cap")
        if cap_final:
            cap_recovery = cap.rebase_stale_action(core, a, preflight.repo_dir, policy.repo, policy.ref, cap_final, tip)
        if cap_recovery:
            return gate.hold("stale-base", f"hold landing; target moved since the branch base; {cap_recovery}")
        command = core._sibling_module("orch_merge_review")._update_stale_base_command(
            core, a, preflight.repo_dir, policy.ref, tip, head,
        )
        if core._preference(policy.assets, "review.chain_plan") == "advisory":
            core._sibling_module("orch_review_plan").review_advisory(core, gate, preflight.replay, None)
        return gate.hold("stale-base", "hold landing; target moved since the branch base; " + command)
    return None


def _review_evidence_with_cap(core, a, preflight, policy):
    protocol = core._sibling_module("orch_protocol_advisories")

    entries = list(protocol.review_entries(core._ledger.backend(policy.ledger_path).iter_entries()))
    report = core._sibling_module("orch_landing_report")
    preflight.gate.protocol_reminder = partial(report.protocol_reminder, core, a, policy, entries)
    cap = core._sibling_module("orch_review_cap")
    if preflight.item and core._landing_preflight._one_call(a):
        once = core._sibling_module("orch_landing_once")
        if stopped := once.linked_recovery(core, a, preflight, policy, entries, cap):
            return stopped
    stopped, recovery, final = cap.landing_recovery(core, a, preflight, policy, entries)
    return (stopped or _landing_review_evidence(core, a, preflight, policy, recovery)), recovery, final


def _set_review_recovery(a, exc, cap_recovery):
    if not cap_recovery and exc.args and (steps := getattr(exc.args[0], "steps", ())):
        a._landing_recovery = " && ".join(steps)


def _landing_rows(core, policy, strict, names, *, legacy, hold_only=False):
    ref = policy.ref

    def included(row):
        return (not hold_only or core._repo_identity.matches_row(core, row, policy.trusted_names, policy.aliases)
                or "unexecuted" in row
                or core._review_outcome(row, policy.options["max_rounds"], policy.options) not in ("clean", "nonblocking"))

    rows = core._review_rows(
        policy.ledger_path, policy.repo, ref, aliases=policy.aliases, strict=strict,
        validate=policy.required, legacy=legacy,
        defer_range_diff_validation=True, names=names, row_filter=included,
    )
    core._sibling_module("orch_identity_shadow_router").observe_rows(
        core, "landing_rows", rows, require_same=not hold_only, path=policy.ledger_path, repo=policy.repo, ref=ref,
    )
    return rows


def _budget_ready(core, rows, accepted, limit_run, recovery):
    ready = core._review_ranges.ready_reviews(rows, accepted)
    if limit_run:
        ready = [row for row in ready if core._runs.key(row.get("run_id")) == limit_run]
        if not ready:
            raise ValueError(recovery)
    return ready


def _landing_review_evidence(core, a, preflight: _LandingInputs, policy: _LandingPolicy,
                             cap_recovery=None) -> _LandingReviewEvidence | int:
    gate, prepared, repo_dir = preflight.gate, preflight.prepared, preflight.repo_dir
    repo, ref, options = policy.repo, policy.ref, policy.options
    available = core._review_discovery(a)
    gate.inputs = {
        "operation": core._opt_str(a, "operation"), "risk": a.risk, "required": policy.required,
        "base": core._opt_str(a, "base"), "head": core._opt_str(a, "head"),
        "forge": core._landing_preflight._forge_range(prepared.state) if prepared is not None else None,
        "receipt": prepared.saved if prepared is not None else None,
        "signal": policy.signal, "options": options, "attestation": policy.attestation,
        "available": available, "association": policy.legacy_item,
    }
    if policy.required and (not repo or not core._opt_str(a, "base")):
        gate.hold("missing-range")
        core._action("hold landing; pass --base and a canonical repo name")
        return 3
    strict = policy.signal != "none" or core._opt_str(a, "base") is not None
    catalog = None

    author_receipts = None

    def author_for(base, head):
        nonlocal author_receipts
        if author_receipts is None:
            author_receipts = core._sibling_module("orch_scope")._implementation_receipts(
                core, policy.ledger_path, repo, ref, policy.aliases, legacy=preflight.item is None,
            )
        return author_receipts(base, head)

    def model_catalog():
        nonlocal catalog
        if catalog is None:
            catalog = core._range_diff_catalog(preflight.catalog_path, preflight.assets_path)
        return catalog

    def rebase_author(old, current, earlier, *, merge=False):
        models = model_catalog()
        author, _ = core._range_diff_prerequisites(old, current, earlier, repo_dir, models, author_for, options,
                                                   merge=merge, allow_same_family=allow_same_family,
                                                   implementer_runs=range_author_runs, command_args=a)
        return author

    def allow_same_family(family):
        review_policy = core._sibling_module("orch_review_policy")
        models = model_catalog()
        exposed = core._exposed_review_models(models, policy.assets, available)
        base_opt, head_opt = core._opt_str(a, "base"), core._opt_str(a, "head")
        author = author_for(a.base, a.head) if base_opt and head_opt else None
        floor = core._sibling_module("orch_selection_receipts").reviewer_floor(
            core, models, policy.assets, author, risk="high" if policy.required else a.risk,
            path=policy.ledger_path, repo=repo, ref=ref, aliases=policy.aliases,
            base=base_opt, head=head_opt, names=policy.names, legacy=preflight.item is None,
        )
        usable = core._usable_review_models(models, policy.assets, available, policy.now, floor=floor)
        explicit = review_policy.explicit_cross_family(core, policy.parsed)
        return review_policy.same_family_allowed(
            policy.required, options, explicit, core._review_families(exposed), family,
            usable_families=core._review_families(usable),
        )

    def retry_for_row(row):
        if not all(isinstance(row.get(key), str)
                   for key in ("base", "head", "old_base", "old_head", "implementer")):
            return None
        return core._rebase_review_command(a, repo_dir, repo, ref, (row["old_base"], row["old_head"]),
                                           row["base"], row["head"], {"model": row["implementer"]},
                                           merge=row.get("scope") == "merge-resolution", delta=row.get("delta_from"))

    rebase_errors = {}
    chain = {}
    try:
        read_rows = partial(_landing_rows, core, policy, strict, legacy=preflight.item is None)
        trusted_rows = read_rows(policy.trusted_names)
        all_rows = read_rows(policy.names, hold_only=True)
        implementer_runs, range_author_runs = set(), set()
        if all_rows:
            author_key = None
            if vars(a).get("cap_source"):
                author_key = partial(core._sibling_module("orch_review_cap").cap_ref_key, core)

            implementer_runs = core._review_author_runs(
                policy.ledger_path, ref, policy.names, policy.aliases, key=author_key, strict=strict,
                roles=("implementer", "orchestrator"),
            )
            range_author_runs = implementer_runs
        # Inferred-only rows may add holds; approval state comes from the trusted pass, evaluated last.
        for rows in (all_rows, trusted_rows) if policy.names != policy.trusted_names else (all_rows,):
            invalid_runs = core._sibling_module("orch_review_policy").disqualified_runs(core, rows, model_catalog)
            classified = core._review_resolution_rows(rows, options, implementer_runs.union(invalid_runs), repo_dir)
            rebase_errors = {}
            if any(core._has_range_diff(row) for row in rows):
                _, rebase_errors = core._checked_range_diffs(classified, repo_dir, model_catalog, author_for, options,
                                                            allow_same_family=allow_same_family,
                                                            implementer_runs=range_author_runs,
                                                            retry_for_row=retry_for_row, command_args=a)
            reviews, head, inherited_findings = core._landing_review(
                a, repo_dir, classified, options, allow_empty=(policy.required or preflight.local_tip is not None) and policy.signal == "none",
                local_tip=preflight.local_tip, local_remote=preflight.local_remote,
                target_tip=preflight.target_tip, rebase_errors=rebase_errors,
                repo=repo, fixed_repo=policy.fixed_repo, ref=ref, rebase_author=rebase_author, chain=chain,
                qualify_fix=core._review_deltas._contained_fix_qualifier(
                    core, model_catalog, author_for, allow_same_family, range_author_runs, required=policy.required,
                ),
            )
            accepted, blocked = core._review_ranges._review_decisions(core, reviews, options)
            ready = _budget_ready(core, rows, accepted, vars(a).get("_limit_run"), cap_recovery)
            if any("unexecuted" in row for row in classified):
                if result := core._sibling_module("orch_review_verification").check_landing(
                    core, a, preflight, policy, classified, accepted,
                    model_catalog, author_for, range_author_runs, head, _review_exception_matches, rebase_errors):
                    return result
                ready = [row for row in ready if "unexecuted" not in row]
            if inherited_findings or blocked:
                verified = [row for n, row in enumerate(classified, 1) if n not in rebase_errors]
                return _hold_review_findings(core, a, repo_dir, repo, ref, gate, blocked, inherited_findings, cap_recovery,
                                             (core._opt_str(a, "base"), head), verified, policy.options)
    except (OSError, UnicodeError):
        return gate.hold("review-ledger", "hold landing; restore access to the review ledger")
    except ValueError as exc:
        if not cap_recovery and (core._opt_bool(a, "plan") or core._preference(policy.assets, "review.chain_plan") == "advisory"):
            core._sibling_module("orch_review_plan").review_advisory(core, gate, preflight.replay, exc)
        _set_review_recovery(a, exc, cap_recovery)
        projection = core._sibling_module("orch_identity_shadow_router").ensure_bundle(core, reader="landing_rows")
        if projection and not core._opt_bool(a, "plan") and (
                (projection.snapshot.request.target and projection.snapshot.unresolved_items and not projection.snapshot.same_items)
                or (cap_recovery and core._suspicious_repo(core._repo_key(repo_dir)) and not any(it.entry.cap_decision for it in projection.snapshot.candidates))):
            gate.last_reason = "review-evidence"
            core._action(f"hold landing; {cap_recovery or exc}")
            return 3
        return gate.hold("review-evidence", f"hold landing; {cap_recovery or exc}")
    if reviews and not ready and not policy.required and policy.signal == "none" and not gate.inputs.get("waived_verification"):
        command = core._review_fix_command(a, repo_dir, repo, ref, core._opt_str(a, "base"), head)
        return gate.hold("review-identity", f"hold landing; obtain an independent review and record it with {command}")
    gate.inputs.update(rows=rows, reviewed_head=head)
    return _LandingReviewEvidence(
        disclosure_rows=[row for n, row in enumerate(classified, 1) if n not in rebase_errors],
        available=available, catalog=catalog, rebase_errors=rebase_errors, rows=rows, head=head, ready=ready, chain=chain,
    )


def _hold_review_findings(core, a, repo_dir, repo, ref, gate, blocked, inherited, cap_recovery, current, verified, options=None):
    inherited_ids = {id(row) for row in inherited}
    lines = [f"review findings: {core._shown(row.get('run_id') or 'unrecorded', 100)} "
             f"on {row['base']}..{row['head']}" for row in inherited]
    lines.extend(f"review findings: {core._shown(row.get('run_id') or 'unrecorded', 100)}"
                 for row in blocked if id(row) not in inherited_ids)
    for line in core._capped(lines):
        print(line)
    if cap_recovery:
        return gate.hold("review-findings", f"hold landing; {cap_recovery}")
    if blocked and not inherited and all(current) and all(
        row.get("base") != current[0] and core._review_rounds._resolution_target(core, row)
        for row in blocked
    ):
        inputs = core._sibling_module("orch_review_inputs")
        action = inputs.rebased_resolution_action(core, a, repo_dir, repo, ref, current, blocked)
        return gate.hold("review-findings", f"hold landing; {action}")
    fallback = "hold landing; follow review-round for the findings on this range"
    recovery = core._sibling_module("orch_review_containment").recovery_commands
    if blocked:
        action = fallback + "; fix the findings and re-review the delta"
        commands = recovery(core, a, repo_dir, repo, ref, blocked, fix=True)
        if commands:
            action += "; record with " + "; then ".join(commands)
    else:
        commands = recovery(core, a, repo_dir, repo, ref, inherited, current=current, verified=verified, options=options)
        dirty = next((row.get("_landing_target") for row in inherited if row.get("dirty") is not False), None)
        lead = (f"hold landing; review the committed range {dirty[0]}..{dirty[1]}; current evidence is from a dirty tree; record with "
                if dirty else "hold landing; " if any(getattr(cmd, "steps", ()) for cmd in commands)
                else "hold landing; verify the listed fixes and record each review with ")
        action = lead + "; then ".join(commands) if commands else fallback
    if commands and (core._opt_bool(a, "plan") or core._preference(gate.assets, "review.chain_plan") == "advisory"):
        planner = core._sibling_module("orch_review_plan")
        planner.review_advisory(core, gate, a, planner.Advice(action, *(s for c in commands for s in getattr(c, "steps", (c,)))))
    return gate.hold("review-findings", action)


def _landing_review_approval(
    core, a, preflight: _LandingInputs, policy: _LandingPolicy, evidence: _LandingReviewEvidence, cap_recovery=None,
) -> _LandingReviewApproval | int:
    gate, item = preflight.gate, preflight.item
    ap, cpath = preflight.assets_path, preflight.catalog_path
    assets, signal, required = policy.assets, policy.signal, policy.required
    available, catalog, ready = evidence.available, evidence.catalog, evidence.ready
    attested, qualifying = {}, None
    if signal != "none":
        catalog = catalog if catalog is not None else (
            core.load_catalog_with_local(cpath, ap) if os.path.exists(cpath) else {"models": []})
        review_policy = core._sibling_module("orch_review_policy")
        families = core._review_families(core._exposed_review_models(catalog, assets, available))
        single_family = next(iter(families)) if len(families) == 1 else None
        explicit_cross_family = review_policy.explicit_cross_family(core, policy.parsed)
        same_family_scoped_allowed = not (required and policy.options["scoped_cross_family_requirement"] in (True, "strict"))
        usable_by_author = {}

        def _usable_for_row(row):
            implementer = row.get("implementer")
            key = (implementer, row.get("base"), row.get("head"))
            if key not in usable_by_author:
                floor = core._sibling_module("orch_selection_receipts").reviewer_floor(
                    core, catalog, assets, implementer, risk="high" if required else a.risk,
                    path=policy.ledger_path, repo=policy.repo, ref=policy.ref, aliases=policy.aliases,
                    base=row.get("base"), head=row.get("head"), names=policy.names, legacy=item is None,
                )
                usable_by_author[key] = core._review_families(
                    core._usable_review_models(catalog, assets, available, policy.now, floor=floor),
                )
            return usable_by_author[key]

        attested = {
            id(row): accepted for row in ready
            if (accepted := _valid_attestation(
                core, a, policy.attestation, signal, policy.parsed, assets, catalog, ap, policy.repo, row,
                evidence.head, item=item, same_family=(row.get("author_family") if review_policy.same_family_allowed(
                    required, policy.options, explicit_cross_family, families, row.get("author_family"),
                    usable_families=_usable_for_row(row),
                ) else None),
            ))
        }
        if not attested:
            if signal.startswith("status:review/cross-family/"):
                return gate.hold("signal-status", core._sibling_module("orch_landing_policy").status_refresh(core, preflight.replay))
            if single_family and not same_family_scoped_allowed and any(row.get("author_family") == single_family for row in ready):
                action = cap_recovery or "defer until discovery exposes another family and verify the review attestation"
                return gate.hold("attestation-family", f"hold landing; {action}")
            else:
                description = "cross-family review" if available is None else "independent review"
                scope = "this forge item and exact head" if item is not None else "this exact head"
                att_path = core._opt_str(preflight.replay, "attestation") or "review-attestation.json"
                command = core._land_check_command(preflight.replay, "--attestation", att_path, omit=("attestation",))
                return gate.hold(
                    "review-attestation",
                    f"hold landing; verify the {description} attestation for {scope} and rerun {command}",
                )
        ready = [row for row in ready if id(row) in attested]
    if required or any(row.get("family") for row in ready):
        try:
            catalog = catalog if catalog is not None else core.load_catalog_with_local(cpath, ap)
            approvals = core._preference(policy.approval_assets, "review.authorized_exceptions")
            approvals = core._sibling_module("orch_review_verification").applicable_approvals(approvals, gate.inputs)
            verified_rows = [row for n, row in enumerate(evidence.rows, 1) if n not in evidence.rebase_errors]
            qualifying = _landing_receipt(
                core, a, policy.repo, policy.ref, policy.ledger_path, policy.aliases, catalog, assets,
                policy.options, verified_rows, ready, evidence.head, required, signal, available,
                explicit_cross_family=core._sibling_module("orch_review_policy").explicit_cross_family(core, policy.parsed),
                approvals=approvals, legacy_item=policy.legacy_item, legacy=item is None, chain=evidence.chain,
                now=policy.now, emit=(lambda *args: None) if preflight.clearing else print, raw_assets=policy.raw_assets,
            )
        except (OSError, UnicodeError):
            return gate.hold("implementation-ledger", "hold landing; restore access to the implementation ledger and catalog")
        except ValueError as exc:
            if core._landing_preflight._one_call(a) and not cap_recovery and str(exc).startswith("record scope "):
                scope = core._sibling_module("orch_scope")._committed_scope_command
                review = core._review_fix_command(a, preflight.repo_dir, policy.repo, policy.ref, a.base, a.head)
                a._landing_recovery = scope(core, a, preflight.repo_dir, policy.ref, a.base, a.head) + " && " + review
            gate.hold("review-required")
            core._action(f"hold landing; {cap_recovery or exc}")
            return 3
    return _LandingReviewApproval(catalog=catalog, attested=attested, qualifying=qualifying, ready=ready)


def _qualifying_review(core, rows, ready, catalog, author, author_family, *, same_family_range=None, verified_transitions=False,
                       verified_fixes=()):
    review_models = core._sibling_module("orch_review_models")
    author_model = review_models.receipt_author_model(core, catalog, author.get("model"))
    if not author_model:
        return None
    # Findings can establish coverage. _landing_review checks their resolution before a delta is ready.
    reviewed, selected = set(), None
    ready_ids = {id(row) for row in ready}
    for row in rows:
        delta, pointers = row.get("delta_from"), row.get("evidence")
        examined = row.get("base"), row.get("head")
        if verified_transitions and row.get("scope") == "merge-resolution" and row.get("result") == "clean":
            # Range-diff verification uses the author of the merge, who may differ from the delta's author.
            reviewed.add(examined)
        reviewer = review_models.receipt_model(core, catalog, row)
        family = core.review_family(reviewer) if reviewer else None
        same_family = family == author_family
        review_policy = core._sibling_module("orch_review_policy")
        if ("unexecuted" in row or not review_policy.fresh_context_eligible(author_model, reviewer)
                or (review_policy.same_model(author_model, reviewer) and row["model"] != reviewer["id"])
                or (same_family and row.get("relation") != "same-family")
                or (same_family and (same_family_range is None or row.get("role") != "reviewer"))
                or row.get("relation") not in (None, core._review_relation(author_family, family))
                or row.get("author_family") != author_family
                or row.get("implementer") != author_model["id"] or row.get("dirty") is not False
                or not isinstance(row.get("run_id"), str) or not core._runs.key(row["run_id"])
                or not isinstance(pointers, list) or not all(core._review_pointer(p) for p in pointers)
                or (row.get("report") is not None and not core._review_report(row["report"]))
                or not (pointers or row.get("report")) or not core._review_row_shape(row) or not row.get("base")
                or (delta is not None and not (verified_transitions and row.get("scope") == "range-diff")
                    and (delta == row["head"] or (id(row) not in verified_fixes and (row["base"], delta) not in reviewed)))):
            continue
        if row.get("result") in core.REVIEW_RESULTS:
            reviewed.add(examined)
        if id(row) in ready_ids and (not same_family or (row["base"], row["head"]) == same_family_range):
            selected = row
    return selected


def _landing_receipt(core, a, repo, ref, path, aliases, catalog, assets, options, rows, ready, head, required, signal,
                     available, *, approvals, legacy_item, legacy, chain=None, explicit_cross_family=False, now=None,
                     emit=print, raw_assets=None):
    base = core._opt_str(a, "base")
    base = base.lower() if base else base
    reviewed = ((chain["review_base"], chain["review_head"])
                if chain and "review_run" in chain else (base, head))
    source = vars(a).get("cap_source")
    ref_key = None
    if source:
        ref_key = core._sibling_module("orch_review_cap").cap_ref_key
    author = core._implementation_receipt(path, repo, ref, aliases, *reviewed, legacy=legacy, ref_key=ref_key)
    if not author and source:
        author = core._implementation_receipt(path, repo, ref, aliases, *source, legacy=legacy, ref_key=ref_key)
    author_family = core._receipt_family(catalog, author)
    if not author_family and isinstance(author.get("model"), str):
        model = core.resolve_implementer(catalog, author["model"])
        if model and not core.review_family(model):
            raise ValueError(f"set a non-empty family for {model['id']} in the catalog and rerun land-check")
    if not author_family or author.get("role") not in ("implementer", "orchestrator"):
        if required or signal.startswith("status:review/cross-family/"):
            raise ValueError(f"record scope --base {reviewed[0]} --ref {ref} "
                             f"--author P:M@E --author-role ROLE at {reviewed[1]}")
        return
    exposed = core._exposed_review_models(catalog, assets, available)
    families = core._review_families(exposed)
    now = now if now is not None else core.get_now(core._opt_str(a, "now"))
    floor = core._sibling_module("orch_selection_receipts").reviewer_floor(
        core, catalog, assets, author, risk="high" if required else a.risk,
        path=path, repo=repo, ref=ref, aliases=aliases, base=reviewed[0], head=reviewed[1], legacy=legacy, ref_key=ref_key,
    )
    usable_families = core._review_families(core._usable_review_models(catalog, assets, available, now, floor=floor))
    only_author_family = families == {author_family}
    review_policy = core._sibling_module("orch_review_policy")
    allow_same_family = review_policy.same_family_allowed(
        required, options, explicit_cross_family, families, author_family, usable_families=usable_families)
    qualifying = _qualifying_review(core, rows, ready, catalog, author, author_family,
                                   same_family_range=reviewed if allow_same_family else None, verified_transitions=True)
    if qualifying:
        relation = core._review_relation(author_family, qualifying["family"])
        same_model = qualifying.get("model") and qualifying.get("model") == qualifying.get("implementer")
        tag = " (same-model, fresh context)" if same_model else ""
        label = f"{relation} {author_family} -> {qualifying['family']}{tag}" if available is None else f"{relation}{tag}"
        emit(f"review receipt: {label}; "
              f"run {core._shown(qualifying['run_id'], 100)}; author role {author['role']}; head {head}")
        return {"author": author, "review": qualifying}
    if not required and signal == "none":
        review_models = core._sibling_module("orch_review_models")
        author_model = review_models.receipt_author_model(core, catalog, author["model"])
        identified = [row["model"] for row in ready if isinstance(row.get("model"), str)]
        if identified and not any(
            (reviewer := review_models.resolve_review_model(catalog, name, accept_norm=True))
            and review_policy.fresh_context_eligible(author_model, reviewer)
            and not (review_policy.same_model(author_model, reviewer) and name != reviewer["id"])
            for name in identified
        ):
            raise ValueError(f"run select --role reviewer --implementer {author_model['id']} --ref {ref} "
                             f"with the current offers and record an independent review at {head}")
        return None
    allow_exception = signal == "none" and options["allow_authorized_exception"]
    if allow_exception and isinstance(approvals, list):
        approval_refs = {ref, legacy_item["ref"]} if legacy_item else {ref}
        for row in approvals:
            if not _authorized_review_exception(core, row):
                continue
            matched = _review_exception_matches(core, row, repo, approval_refs | ({a.ref} if "verification" in row else set()), aliases, base, head)
            if legacy_item and not legacy and row["ref"] != ref:
                core._sibling_module("orch_identity_shadow_router").observe_legacy_owner(
                    core, reader="exception", raw_assets=raw_assets if raw_assets is not None else assets,
                    item=core.ForgeItem.parse(ref), repo=repo, aliases=aliases, consumer="approval_ref",
                    active_matched=matched, candidate_repo=row["repo"], candidate_ref=row["ref"],
                    candidate_range=(row["base"], row["head"]), request_range=(base, head),
                )
            if matched:
                emit(f"review receipt: authorized exception {row['approval']}; head {head}")
                return {"author": author, "exception": row}
    if available is not None:
        exception = " or ask the owner to record an authorized exception for this range" if allow_exception else ""
        if allow_same_family:
            raise ValueError(f"request a fresh-context review of {base}..{head} in this harness{exception}")
        if only_author_family or not families:
            raise ValueError(f"defer this land until discovery exposes another family{exception}")
        if not (usable_families - {author_family}):
            range_flags = f" --base {base} --head {head}" if base and head else ""
            raise ValueError(
                f"select --role reviewer{range_flags} with the current offers and record a cross-family review "
                f"at {head}, or rerun on quota recovery{exception}"
            )
        raise ValueError(f"select --role reviewer with the current offers and record a cross-family review at {head}{exception}")
    if allow_same_family:
        raise ValueError(f"select --role reviewer --risk high --implementer {author['model']} --ref {ref} "
                         f"with the current offers; record a fresh-context review at {head}")
    raise ValueError(f"select --role reviewer --risk high --implementer {author['model']} --ref {ref} "
                     f"with the current offers; record a review from outside {author_family} at {head}, or rerun on quota recovery")


def _review_exception_matches(core, row, repo, refs, aliases, base, head):
    return (core._alias_repo(row["repo"], aliases) == repo and (row["base"], row["head"]) == (base, head)
            and core._refs.shadow_match(row, row["ref"] in refs, "exception", repo, aliases=aliases))


def _authorized_review_exception(core, row):
    return core._sibling_module("orch_review_verification").valid_waiver(core, row)


def _valid_attestation(core, a, evidence, signal, policy, assets, catalog, ap, repo, review, head, *,
                       item: Optional[ForgeItem] = None, same_family=None):
    if not evidence or not core.COMMIT_SHA.fullmatch(head):
        return None
    aliases = core._repo_aliases(assets)
    ledger_path = core._opt_str(a, "ledger") or core.def_ledger(ap)
    ref = item.ref if item is not None else review["ref"]
    if (item is not None or "target" in evidence) and evidence.get("target") != ref:
        return None
    # Ranged candidates passed exact-range or patch-equivalence validation in _landing_review.
    if ((not review.get("base") and review.get("head") != head) or evidence.get("signal") != signal
            or str(evidence.get("head")).lower() != head
            or not core._runs.same(review.get("run_id"), evidence.get("run_id"))
            or not review.get("provider") or review["provider"] != evidence.get("provider")):
        return None
    try:
        reviewer_attempt = core._ledger_attempt(ledger_path, repo, ref, "reviewer", aliases, strict=True)
        implementer_attempt = core._ledger_attempt(ledger_path, repo, ref, "implementer", aliases, strict=True)
        reviewer = core._review_effective(reviewer_attempt, catalog)
        implementer = core._review_effective(implementer_attempt, catalog)
    except (ValueError, OSError):
        return None
    review_models = core._sibling_module("orch_review_models")
    model = review_models.resolve_review_model(catalog, evidence.get("model"))
    if (not reviewer or not implementer or not model or model["id"] != review.get("model")
            or not core._sibling_module("orch_review_policy").fresh_context_eligible(implementer[1], reviewer[1])
            or reviewer[0] != review["provider"] or reviewer[1]["id"] != model["id"]
            or implementer[1]["id"] != review.get("implementer")
            or core.review_family(reviewer[1]) == core.review_family(implementer[1]) != same_family):
        return None
    if evidence.get("posted_by") == "reviewer":
        valid = core._runs.same(evidence.get("author_run_id"), review["run_id"])
    else:
        author = core._process_choice(policy, "Review-attest", core._preference(assets, "review.attest"), "reviewer")
        valid = (evidence.get("posted_by") == "orchestrator" and author == "orchestrator-with-run-id"
                 and bool(review.get("report")) and evidence.get("report") == review["report"])
    if valid and signal.startswith("status:review/cross-family/"):
        valid = core._sibling_module("orch_landing_policy").valid_status(core, evidence, review, head)
    core._sibling_module("orch_identity_shadow_router").observe_decision(
        core, "attestation", active_allow=bool(valid), path=ledger_path, repo=repo, ref=ref,
    )
    if valid:
        return {"signal": evidence, "reviewer": reviewer_attempt, "implementer": implementer_attempt}
    return None
