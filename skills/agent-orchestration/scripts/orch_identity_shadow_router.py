"""Command-local immutable identity projection and reader diagnostics."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
import os
import sys


_LIVE_ADAPTER_SOURCES = frozenset(("adapter", "github"))
_LANDING_FINDING_REASONS = frozenset((
    "review-findings", "followup-association", "followup-clear-conflict",
    "followup-clear-assets", "followup-clear-missing", "followup-arguments",
))
_LANDING_COVERAGE_REASONS = frozenset((
    "review-evidence", "missing-range", "stale-base", "review-required", "review-identity",
    "review-ledger", "implementation-ledger", "merge-chain-ledger", "target-stale",
    "target-tip-unknown", "checkout-unreadable", "risk-evidence",
))
_LANDING_EXTERNAL_REASONS = frozenset((
    "signal-policy", "signal-target", "adapter-signal", "signal-status", "adapter-attestation",
    "forge-attestation", "review-attestation", "attestation-family", "receipt-or-forge",
    "receipt-unwritable", "checks-pending", "preflight", "policy", "legacy-item-refs",
    "association-scope", "association-policy", "association-repo", "repo-name", "repo-identity",
    "family-policy", "merge-queue",
))


@dataclass
class _CommandScopeState:
    """Per-command shadow routing state attached to Change (never persisted)."""

    bundle: object = None
    ledger_error: str | None = None
    projection_count: int = 0
    context: dict[str, object] = field(default_factory=dict)
    readers: list[str] = field(default_factory=list)
    mismatches: list[object] = field(default_factory=list)
    mismatch_keys: set[tuple] = field(default_factory=set)
    gate_decisions: list[dict[str, object]] = field(default_factory=list)
    errors: list[object] = field(default_factory=list)
    effects: dict[str, object] = field(default_factory=dict)


def _state(change) -> _CommandScopeState:
    state = getattr(change, "_scope_state", None)
    if state is None:
        state = _CommandScopeState()
        change._scope_state = state
    return state


def _active_state(core) -> _CommandScopeState | None:
    change = core._refs.current_change()
    return _state(change) if (change is not None and change.admission) else None


def _record_reader(state: _CommandScopeState, reader: str) -> None:
    if isinstance(reader, str) and reader and reader not in state.readers:
        state.readers.append(reader)


def _append_mismatch(core, state: _CommandScopeState, *, reader: str, digest: str | None,
                     failed_component: str | None, current: str, shadow: str,
                     outcome: str = "", reason: str = "", is_error: bool = False) -> None:
    views = core._sibling_module("orch_gate_identity_views")
    rec = views.record_mismatch(
        reader=reader, digest=digest, failed_component=failed_component,
        current=current, shadow=shadow, outcome=outcome, reason=reason,
    )
    key = (rec.reader, rec.digest, rec.failed_component, rec.current, rec.shadow, rec.reason)
    if key not in state.mismatch_keys:
        state.mismatch_keys.add(key)
        (state.errors if is_error else state.mismatches).append(rec)


def _record_decision_mismatch(
    core, state: _CommandScopeState, reader: str, active_allow: bool, shadow_allow: bool,
    failed_component: str | None, reason: str, *, unresolved_outcome: str = "unresolved",
) -> None:
    _append_mismatch(
        core, state, reader=reader, digest=None, failed_component=failed_component,
        current="same" if active_allow else "unresolved", shadow="same" if shadow_allow else "unresolved",
        outcome="same" if shadow_allow else unresolved_outcome, reason=reason,
    )


def _record_shadow_error(core, state: _CommandScopeState, reader: str) -> None:
    try:
        _append_mismatch(
            core, state, reader=reader, digest=None, failed_component="shadow_observer",
            current="unknown", shadow="unknown", outcome="unknown", reason="shadow_error", is_error=True,
        )
    except Exception:
        pass


def _row_digest(core, row: Mapping) -> str | None:
    if not isinstance(row, dict):
        return None
    corr = core._sibling_module("orch_identity_corrections")
    if any(isinstance(k, str) and k.startswith("_") and k != "_source_digest" for k in row):
        clean = {k: v for k, v in row.items() if not (isinstance(k, str) and k.startswith("_") and k != "_source_digest")}
        return corr.digest(clean)
    return corr.digest(row)


def _first_str(*values, strip: bool = False) -> str | None:
    for val in values:
        if isinstance(val, str) and (val.strip() if strip else val):
            return val.strip() if strip else val
    return None


def _resolve_repo_name(core, change, ctx: Mapping[str, object], explicit: str | None) -> str | None:
    return _first_str(explicit, ctx.get("repo_name"), core._refs.project_name(core, change.args), strip=True)


def _resolve_assets_path(core, change, ctx: Mapping[str, object], assets_path: str | None) -> str:
    return _first_str(assets_path, ctx.get("assets_path"), core._opt_str(change.args, "assets")) or core.def_assets()


def _resolve_ledger_path(core, change, ctx: Mapping[str, object], path: str | None) -> str | None:
    return _first_str(path, ctx.get("ledger_path"), core._opt_str(change.args, "ledger")) or core.def_ledger(
        _resolve_assets_path(core, change, ctx, None),
    )


def _resolve_repo_dir(core, change, ctx: Mapping[str, object], repo_dir: str | None) -> str | None:
    return _first_str(repo_dir, ctx.get("repo_dir")) or (change.root if (change.root and os.path.isdir(change.root)) else None)


def _command_operation(change, ctx: Mapping[str, object]) -> str:
    if isinstance(ctx.get("operation"), str) and ctx["operation"]:
        return str(ctx["operation"])
    return "land" if getattr(change.args, "cmd", None) == "land-check" else "review"


def _command_remotes(change, repo_dir: str | None) -> tuple[str, ...] | None:
    if repo_dir and change.root and os.path.abspath(repo_dir) == os.path.abspath(change.root):
        return tuple(sorted(change.remotes))
    return () if not repo_dir else None


def configure_context(core, *, force_refresh: bool = False, **kwargs) -> None:
    """Attach pre-projection context hints to the active Change (refreshing only on explicit drift)."""
    if (state := _active_state(core)) is None:
        return
    for key, value in kwargs.items():
        if value is not None:
            state.context[key] = value
    if force_refresh and state.bundle is not None:
        state.bundle = None


def ensure_bundle(
    core, *, reader: str = "scope", path: str | None = None, repo: str | None = None,
    ref: str | None = None, repo_dir: str | None = None, raw_assets: Mapping | None = None,
    assets_path: str | None = None,
):
    """Return the command's cached immutable ScopeProjectionBundle (projecting once unless refreshed)."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return None
    raw_ref = change.raw or (ref if isinstance(ref, str) and ref.strip() else None)
    if not raw_ref:
        return None
    state = _state(change)
    _record_reader(state, reader)
    if state.bundle is not None or state.context.get("prepared_failure"):
        return state.bundle
    try:
        ctx = state.context
        if ctx.get("shadow_strict_invalid"):
            raise ValueError("strict shadow ledger stream invalid")
        scope_io = core._sibling_module("orch_identity_scope_io")
        eff_assets_path = _resolve_assets_path(core, change, ctx, assets_path)
        eff_ledger = _resolve_ledger_path(core, change, ctx, path)
        eff_repo_dir = _resolve_repo_dir(core, change, ctx, repo_dir)
        rev = core._sibling_module("orch_identity_admission").revision(core, eff_ledger, eff_repo_dir, eff_assets_path)
        eff_raw_assets = raw_assets if raw_assets is not None else ctx.get("raw_assets")
        if eff_raw_assets is None and eff_assets_path and os.path.exists(eff_assets_path):
            eff_raw_assets = core._sibling_module("orch_assets").load_file(eff_assets_path)
        eff_repo = _resolve_repo_name(core, change, ctx, repo)
        eff_remotes = ctx.get("fetch_remotes")
        if eff_remotes is None:
            eff_remotes = _command_remotes(change, eff_repo_dir)
        shadow_rows = ctx.get("shadow_rows")
        if shadow_rows is not None:
            raw_rows = shadow_rows
        elif not eff_ledger or not (getattr(change, "ledger_present", False) or os.path.exists(eff_ledger)):
            raw_rows = ()
        else:
            raw_rows = None
        assets_view = core._asset_view(eff_raw_assets) if eff_raw_assets is not None else {}
        rev_opts = core._review_options(assets_view, {})
        spend_limit = ctx.get("spend_limit")
        if not isinstance(spend_limit, int) or spend_limit < 1:
            spend_limit = rev_opts.get("max_rounds", 2)
        round_counting = ctx.get("round_counting")
        if round_counting not in ("patch", "review"):
            round_counting = rev_opts.get("round_counting", "patch")
        is_unnamed_manual = bool(ctx.get("is_unnamed_manual_land_or_plan")) or (
            getattr(change.args, "cmd", None) == "land-check"
            and eff_repo is None and not core._opt_str(change.args, "target")
        )
        bundle = scope_io.project_ledger_scope(
            core, raw_ref=raw_ref, repo_name=eff_repo, repo_dir=eff_repo_dir,
            explicit_checkout=change.explicit,
            ledger_path=eff_ledger,
            raw_rows=raw_rows, raw_assets=eff_raw_assets, assets_path=os.path.realpath(eff_assets_path),
            reader=reader, operation=_command_operation(change, ctx),
            base=ctx.get("base") or core._opt_str(change.args, "base"),
            head=ctx.get("head") or core._opt_str(change.args, "head"),
            base_tip=ctx.get("base_tip"), fetch_remotes=eff_remotes,
            d1a=ctx.get("d1a"), explicit_ref=ctx.get("explicit_ref"),
            target=ctx.get("target") or core._opt_str(change.args, "target"),
            owner_consumer=ctx.get("owner_consumer"),
            linked_issue_live_links=ctx.get("linked_issue_live_links"),
            linked_issue_live_source=ctx.get("linked_issue_live_source"),
            plan_ref=ctx.get("plan_ref"), plan_binding_verified=ctx.get("plan_binding_verified"),
            spend_limit=spend_limit, round_counting=round_counting,
            is_unnamed_manual_land_or_plan=is_unnamed_manual,
            require_implementation=ctx.get("require_implementation", True),
            catalog=core._opt_str(change.args, "catalog") or core.DEF_CATALOG,
            load_corrections=True, pre_derived_request=change.source_requests.get(eff_repo),
        )
        if eff_repo_dir and rev[1] is not None:
            state.effects["consulted"] = scope_io.consulted_commits(core, bundle.snapshot, core._repo_aliases(assets_view))
        state.effects["revision"] = eff_ledger, eff_repo_dir, eff_assets_path, rev
        state.effects["policy"] = core._sibling_module("orch_identity_admission").policy_revision(eff_raw_assets)
        state.bundle = bundle
        state.projection_count += 1
        state.effects["transfers_valid"] = bool(getattr(bundle.transfers, "valid", True))
        if not state.effects["transfers_valid"]:
            _record_reader(state, "repo_transfers")
            _append_mismatch(
                core, state, reader="repo_transfers", digest=None, failed_component="repo_transfers",
                current="same", shadow="unresolved", outcome="unresolved_missing_proof", reason="invalid_transfer_config",
            )
        return bundle
    except Exception as error:
        if isinstance(error, ValueError) and str(error).startswith("repair malformed review ledger row in "):
            state.ledger_error = str(error)
        _record_shadow_error(core, state, reader)
        return None


def prepared_evidence(core, change, aliases):
    return core._sibling_module("orch_identity_scope_io").prepared_evidence(core, change, _state(change).bundle.snapshot, aliases)


def compare_row(
    change, row: Mapping, admitted: bool, reader: str, repo: str | None, *,
    aliases=None, pre_derived_candidate=None, decoded_prior=None,
) -> bool:
    """Decide row eligibility from the command snapshot and record diagnostic deltas."""
    if change is None or not change.admission or not change.raw:
        return admitted
    core = change.core
    state = _state(change)
    try:
        bundle = ensure_bundle(core, reader=reader, repo=repo)
        if bundle is None:
            return False
        views = core._sibling_module("orch_gate_identity_views")
        digest = _row_digest(core, row)
        item = bundle.snapshot.by_digest.get(digest) if digest else None
        cur_label = "same" if admitted else "distinct"
        if item is not None:
            if digest in bundle.snapshot.duplicate_digest_conflicts:
                shd_label, out_val, comp, rsn = "unresolved", "unresolved_contradictory", "duplicate_digest", "duplicate_digest_conflict"
            else:
                shd_label, out_val = views._shadow_decision_label(item), views._outcome_value(item)
                comp, rsn = item.failed_component, item.reason_code
        else:
            c = core._sibling_module("orch_gate_contract")
            cand_row = pre_derived_candidate if pre_derived_candidate is not None else (
                change.source_history.get(digest) if digest else None
            )
            if cand_row is None:
                cand_row = core._refs.source_row(
                    core, row, digest=digest,
                    decode=(lambda: decoded_prior) if decoded_prior is not None else None,
                )
            ident = bundle.boundary.same_item(c.Request(bundle.snapshot.request.row), c.Candidate(cand_row))
            shd_label = out_val = ident.relation.value
            comp = "project" if isinstance(ident.reason, c.LabelConflict) else (None if shd_label != "unresolved" else "kind")
            rsn = "label_conflict" if isinstance(ident.reason, c.LabelConflict) else ident.reason.name.lower()
        if cur_label != shd_label:
            _append_mismatch(core, state, reader=reader, digest=digest, failed_component=comp,
                             current=cur_label, shadow=shd_label, outcome=out_val, reason=rsn)
        return core._sibling_module("orch_identity_admission").eligible(
            core, change, bundle, reader, row, item, shd_label, digest, aliases,
        )
    except Exception:
        _record_shadow_error(core, state, reader)
    return False


def _primary_shadow_issue(bundle) -> tuple[str | None, str]:
    pv, cv = bundle.permission_view, bundle.count_view
    if pv.controlling_ambiguities:
        first = pv.controlling_ambiguities[0]
        return first.failed_component or "kind", first.reason_code or "shadow_mismatch"
    if cv.controlling_reasons:
        return "kind", cv.controlling_reasons[0]
    return None, "ok"


def observe_decision(
    core, reader: str, *, active_allow: bool, shadow_allow: bool | None = None,
    failed_component: str | None = None, reason: str | None = None,
    path: str | None = None, repo: str | None = None, ref: str | None = None,
    repo_dir: str | None = None, raw_assets: Mapping | None = None, assets_path: str | None = None,
) -> None:
    """Compare a surface-level allow/hold decision against Scope without altering active control flow."""
    if (state := _active_state(core)) is None:
        return
    try:
        bundle = ensure_bundle(core, reader=reader, path=path, repo=repo, ref=ref,
                               repo_dir=repo_dir, raw_assets=raw_assets, assets_path=assets_path)
        if bundle is None:
            return
        if shadow_allow is None:
            shadow_allow = bool(bundle.permission_view.identity_clear and not bundle.count_view.controlling)
        if bool(active_allow) != bool(shadow_allow):
            comp, rsn = _primary_shadow_issue(bundle)
            _record_decision_mismatch(core, state, reader, active_allow, bool(shadow_allow), failed_component or comp, reason or rsn)
    except Exception:
        _record_shadow_error(core, state, reader)


def observe_rows(
    core, reader: str, rows: Sequence[Mapping] | None = None, *, require_same: bool = False,
    path: str | None = None, repo: str | None = None, ref: str | None = None,
    repo_dir: str | None = None, raw_assets: Mapping | None = None, assets_path: str | None = None,
) -> None:
    """Compare an admitted row collection against ScopeSnapshot / PermissionView (preserving original digests)."""
    if (state := _active_state(core)) is None:
        return
    try:
        bundle = ensure_bundle(core, reader=reader, path=path, repo=repo, ref=ref,
                               repo_dir=repo_dir, raw_assets=raw_assets, assets_path=assets_path)
        if bundle is None or rows is None:
            return
        views = core._sibling_module("orch_gate_identity_views")
        eligible_digests = {it.entry.digest for it in bundle.permission_view.eligible_same if it.entry.digest}
        seen_digests: set[str] = set()
        for entry in rows:
            row = entry[1] if (isinstance(entry, tuple) and len(entry) == 2 and isinstance(entry[1], dict)) else entry
            digest = _row_digest(core, row)
            if not digest:
                continue
            seen_digests.add(digest)
            item = bundle.snapshot.by_digest.get(digest)
            if item is None:
                continue
            shd = views._shadow_decision_label(item)
            if require_same and digest not in eligible_digests:
                _append_mismatch(
                    core, state, reader=reader, digest=digest, failed_component=item.failed_component or "kind",
                    current="same", shadow=shd if shd != "same" else "unresolved",
                    outcome=views._outcome_value(item), reason=item.reason_code or "shadow_mismatch",
                )
            elif not require_same and shd != "same":
                _append_mismatch(
                    core, state, reader=reader, digest=digest, failed_component=item.failed_component,
                    current="same", shadow=shd, outcome=views._outcome_value(item),
                    reason=item.reason_code or "shadow_mismatch",
                )
        for blk in bundle.permission_view.blocking_unresolved:
            if blk.entry.digest and blk.entry.digest not in seen_digests and blk.entry.event in ("review-round", "review-cap"):
                _append_mismatch(
                    core, state, reader=reader, digest=blk.entry.digest, failed_component=blk.failed_component or "kind",
                    current="distinct", shadow="unresolved", outcome=views._outcome_value(blk),
                    reason=blk.reason_code or "shadow_mismatch",
                )
    except Exception:
        _record_shadow_error(core, state, reader)


def observe_gate_core(
    core, *, operation: str, active_allow: bool, family: str = "unknown",
    eligible_families: Sequence[str] = (), findings: Sequence = (),
    has_findings: bool = False, coverage_ok: bool = True, external_ok: bool = True,
    spend_override: tuple[int, int] | None = None,
    path: str | None = None, repo: str | None = None, ref: str | None = None,
    repo_dir: str | None = None, raw_assets: Mapping | None = None, assets_path: str | None = None,
) -> None:
    """Stage pure orch_gate_contract / orch_gate_core / orch_gate_rule_budget evaluation in shadow."""
    if (state := _active_state(core)) is None:
        return
    try:
        bundle = ensure_bundle(core, reader="gate_core", path=path, repo=repo, ref=ref,
                               repo_dir=repo_dir, raw_assets=raw_assets, assets_path=assets_path)
        if bundle is None:
            return
        sys.modules.setdefault("orch_gate_contract", core._sibling_module("orch_gate_contract"))
        sys.modules.setdefault("orch_gate_rule_budget", core._sibling_module("orch_gate_rule_budget"))
        gate_core = core._sibling_module("orch_gate_core")
        gc = gate_core.c
        op = gc.Operation.LAND if operation == "land" else gc.Operation.SELECT
        cv, pv = bundle.count_view, bundle.permission_view
        safe_family = family if (isinstance(family, str) and family.strip()) else "unknown"
        elig = tuple(f for f in eligible_families if isinstance(f, str) and f.strip()) or (safe_family,)
        controlling = [
            ident if type(ident) is gc.Identity else gc.Identity(
                gc.SameItem(ident.relation.value),
                gc.LabelConflict(str(ident.reason.requested), str(ident.reason.recorded))
                if hasattr(ident.reason, "requested") else gc.Reason[ident.reason.name],
                tuple(str(v) for v in ident.verified_candidates),
            )
            for ident in pv.controlling_identities
        ]
        spend_cnt, spend_lim = spend_override if spend_override is not None else (cv.possible_spend, max(1, cv.spend_limit))
        obs_findings = list(findings)
        if has_findings and not obs_findings:
            obs_findings.append(gc.Obligation(gc.Key(gc.ObligationKind.FINDING, ("review",), ("findings",)), "reviewer", 0))
        cov = gc.CheckFacts() if coverage_ok else None
        ext = gc.CheckFacts() if external_ok else None
        if spend_lim <= 0:
            decision = gc.Denied(gc.Blocker.LIMIT)
        else:
            obs = gc.GateObservation(
                spend=gc.Spend(spend_cnt, spend_lim), family=safe_family, eligible_families=elig,
                findings=tuple(obs_findings), checkout="shadow", remote="shadow",
                coverage=cov, external=ext, controlling=tuple(controlling),
            )
            decision = gate_core.combine(op, obs)
        shadow_allow = isinstance(decision, gc.Continue)
        state.gate_decisions.append({
            "operation": operation, "decision_type": type(decision).__name__,
            "possible_spend": spend_cnt, "spend_limit": spend_lim,
            "controlling_count": len(controlling), "has_findings": bool(obs_findings),
            "coverage_ok": coverage_ok, "external_ok": external_ok,
            "shadow_allow": shadow_allow, "active_allow": bool(active_allow),
        })
        if bool(active_allow) != shadow_allow:
            comp, rsn = _primary_shadow_issue(bundle)
            _record_decision_mismatch(core, state, "gate_core", active_allow, shadow_allow, comp, rsn)
    except Exception:
        _record_shadow_error(core, state, "gate_core")


def observe_escalation(
    core, *, path: str | None, repo: str | None, ref: str | None, role: str,
    active_done: int, cap: int, active_allow: bool, repo_dir: str | None = None, capped: bool = False,
) -> None:
    """Project per-role escalation count from Scope and run observe_gate_core for escalate."""
    if (state := _active_state(core)) is None:
        return
    try:
        bundle = ensure_bundle(core, reader="escalation", path=path, repo=repo, ref=ref, repo_dir=repo_dir)
        if bundle is None:
            return
        views = core._sibling_module("orch_gate_identity_views")
        same_done = possible_done = 0
        for item in bundle.snapshot.candidates:
            if item.entry.event != "escalate":
                continue
            item_role = item.entry.metadata.get("role") or "implementer"
            if item_role != role:
                continue
            val = views._outcome_value(item)
            if val == "same":
                same_done += 1
                possible_done += 1
            elif val in views._UNRESOLVED_OUTCOME_VALUES:
                possible_done += 1
        state.effects["escalation_shadow"] = {
            "role": role, "active_done": active_done, "same_done": same_done,
            "possible_done": possible_done, "cap": cap, "capped": capped,
        }
        shadow_allow = (
            (not bundle.count_view.controlling and bundle.permission_view.identity_clear)
            if capped else (possible_done < cap and bundle.permission_view.identity_clear)
        )
        if bool(active_allow) != shadow_allow or (not capped and possible_done >= cap > active_done):
            comp, rsn = ("item", "possible_spend_at_limit") if (not capped and possible_done >= cap) else _primary_shadow_issue(bundle)
            _record_decision_mismatch(core, state, "escalation", active_allow, shadow_allow, comp or "item", rsn)
        observe_gate_core(
            core, operation="select", active_allow=active_allow,
            spend_override=None if capped else (possible_done, cap),
            path=path, repo=repo, ref=ref, repo_dir=repo_dir,
        )
    except Exception:
        _record_shadow_error(core, state, "escalation")


def observe_handbacks(
    core, *, path: str | None, repo: str | None, ref: str | None, rung, now, hours,
    outcomes, resolve, runs, assets, limit: int,
) -> int | None:
    """Compare per-item early handback count against Scope candidates across alternate spellings."""
    if not rung or not ref:
        return 0
    ranking = core._sibling_module("orch_ranking")
    views = core._sibling_module("orch_gate_identity_views")

    def count(bundle):
        entries = (item.entry for item in bundle.snapshot.candidates
                   if views._outcome_value(item) in views._UNRESOLVED_OUTCOME_VALUES or views._outcome_value(item) == "same")
        return ranking.projected_handbacks(core, entries, rung, now, hours, outcomes, resolve)

    if (state := _active_state(core)) is None:
        # Handback reports project the just-appended completion outside an admission command.
        bundle = core._sibling_module("orch_identity_scope_io").project_ledger_scope(
            core, raw_ref=ref, repo_name=repo, ledger_path=path, raw_assets=assets, reader="escalation",
        )
        return count(bundle)
    try:
        bundle = ensure_bundle(core, reader="escalation", path=path, repo=repo, ref=ref)
        if bundle is None:
            return
        shadow_count = count(bundle)
        active_count = sum((project, label) == (repo, ref) for project, label, _ in runs)
        state.effects["handback_shadow"] = {"active": active_count, "shadow": shadow_count, "limit": limit}
        if active_count != shadow_count:
            _record_decision_mismatch(core, state, "escalation", active_count < limit, shadow_count < limit, "item", "shadow_mismatch")
        return shadow_count
    except Exception:
        _record_shadow_error(core, state, "escalation")


def observe_selection_receipt_lookup(
    core, *, path: str | None, selection: str | None, receipts: Sequence[Mapping],
    receipt: Mapping | None, bound: Mapping | None, valid: bool, stale: bool, active_allow: bool,
) -> None:
    """Observe receipt lookup (uniqueness, validity, expiry) on BOTH allows and denials."""
    if (state := _active_state(core)) is None:
        return
    try:
        ref_hint = receipt.get("ref") if isinstance(receipt, Mapping) else (receipts[0].get("ref") if receipts else None)
        change = core._refs.current_change()
        if active_allow and not _resolve_repo_name(core, change, state.context, None):
            configure_context(core, repo_name=receipt["repo"])
        bundle = ensure_bundle(core, reader="selection_receipts", path=path, ref=ref_hint)
        if bundle is None:
            return
        shd_receipts = [
            it for it in bundle.snapshot.candidates
            if it.entry.event == "select-receipt" and selection and core._runs.same(it.entry.run_id, selection)
        ]
        shadow_allow = len(shd_receipts) == 1 and valid and not stale and bundle.permission_view.identity_clear
        state.effects["receipt_lookup"] = {
            "active_count": len(receipts), "shadow_count": len(shd_receipts),
            "valid": valid, "stale": stale, "bound": bound is not None,
        }
        if bool(active_allow) != shadow_allow or len(receipts) != len(shd_receipts):
            comp, rsn = _primary_shadow_issue(bundle)
            if len(shd_receipts) != 1 or len(receipts) != 1:
                comp, rsn = "duplicate_digest", "duplicate_digest_conflict"
            _record_decision_mismatch(core, state, "selection_receipts", active_allow, shadow_allow, comp or "item", rsn)
    except Exception:
        _record_shadow_error(core, state, "selection_receipts")


def observe_selection_receipt_bind(
    core, *, path: str | None, receipt: Mapping, ref: str | None, run: str | None,
    worker: str | None, result: str, prior: Mapping | None = None, active_allow: bool = True,
    pre_append: bool = False,
) -> None:
    """Observe receipt binding and exact worker replay through Scope before effects."""
    if (state := _active_state(core)) is None:
        return
    try:
        bundle = ensure_bundle(core, reader="selection_receipts", path=path, ref=ref)
        if bundle is None:
            return
        sel_id = receipt.get("run_id")
        prior_binds = [
            it for it in bundle.snapshot.candidates
            if it.entry.event == "select" and sel_id and core._runs.same(it.entry.run_id, sel_id) and it.entry.worker_run
        ]
        snap_entries = tuple(
            (it.entry.position, {
                **({"worker_run": it.entry.worker_run} if it.entry.worker_run else {}),
                **({"run_id": it.entry.run_id} if it.entry.run_id else {}),
                **({"exact_run": True} if it.entry.metadata.get("exact_run") is True else {}),
            })
            for it in bundle.snapshot.candidates if it.entry.worker_run or it.entry.run_id
        )
        replay_ok = all(
            core._runs.replays(
                {"worker_run": it.entry.worker_run, **({"exact_run": True} if it.entry.metadata.get("exact_run") is True else {})},
                "worker_run", run, snap_entries,
            ) and not (it.entry.metadata.get("worker") and worker and it.entry.metadata.get("worker") != worker)
            for it in prior_binds
        )
        shadow_allow = result != "mismatch" and replay_ok and bundle.permission_view.identity_clear
        state.effects["receipt_bind"] = {
            "prior_binds": len(prior_binds), "replay_ok": replay_ok, "result": result,
            "active_allow": active_allow, "had_prior": prior is not None,
        }
        if pre_append and prior_binds and not replay_ok:
            return
        if bool(active_allow) != shadow_allow:
            comp, rsn = ("item", "mismatch") if not replay_ok else _primary_shadow_issue(bundle)
            _record_decision_mismatch(core, state, "selection_receipts", active_allow, shadow_allow, comp or "item", rsn)
    except Exception:
        _record_shadow_error(core, state, "selection_receipts")


def observe_landing_preflight(core, a, repo_dir: str, item, current: Mapping, base: str | None, saved) -> None:
    """Stage D1(a) live preflight and linked-issue inputs before Scope projection runs."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return
    state = _state(change)
    _record_reader(state, "landing_preflight")
    try:
        c = core._sibling_module("orch_gate_contract")
        pf_mod = core._sibling_module("orch_gate_identity_preflight")
        source = "forge_state" if core._opt_str(a, "forge_state") else (
            "github" if core._opt_str(a, "adapter") == "github" else (
                "adapter" if core._opt_str(a, "adapter") else None
            )
        )
        d1a = pf_mod.validate_d1a_preflight(
            c, target=item.ref if item is not None else core._opt_str(a, "target"),
            response=current, source=source, supplied_base=core._opt_str(a, "base"),
            supplied_head=core._opt_str(a, "head"), resolved_base=base, ref_raw=core._opt_str(a, "ref"),
            checkout_remotes=tuple(sorted(change.remotes)) if change.remotes else None,
        )
        linked = tuple(vars(a).get("_linked_issues") or current.get("linked_issues") or ())
        configure_context(
            core, operation="land", repo_dir=repo_dir, base=base, head=current.get("head"),
            base_tip=current.get("base"), base_ref=current.get("base_ref"), target=item.ref if item is not None else core._opt_str(a, "target"),
            d1a=d1a if source in _LIVE_ADAPTER_SOURCES else None,
            linked_issue_live_links=linked if source in _LIVE_ADAPTER_SOURCES else None,
            linked_issue_live_source=source if source in _LIVE_ADAPTER_SOURCES else None,
            owner_consumer="approval_ref", plan_ref=core._opt_str(a, "plan_ref"),
            plan_binding_verified=d1a.valid and source in _LIVE_ADAPTER_SOURCES,
        )
        state.effects["d1a_valid"] = d1a.valid
        if not d1a.valid and source in _LIVE_ADAPTER_SOURCES:
            _append_mismatch(
                core, state, reader="landing_preflight", digest=None,
                failed_component=d1a.failed_component or "d1_preflight", current="same", shadow="unresolved",
                outcome="unresolved_missing_proof", reason=d1a.reason_code or "unvalidated_output",
            )
    except Exception:
        _record_shadow_error(core, state, "landing_preflight")


def observe_landing_execution(
    core, a, *, reader: str, current: Mapping | None = None, recheck_live: Mapping | None = None,
    active_allow: bool = True,
) -> None:
    """Observe receipt consumption, one-call execution, adapter status, or queue receipt with drift revalidation."""
    if (state := _active_state(core)) is None:
        return
    try:
        cur_base = current.get("base") if isinstance(current, Mapping) and isinstance(current.get("base"), str) else None
        cur_head = current.get("head") if isinstance(current, Mapping) and isinstance(current.get("head"), str) else None
        cur_status = current.get("status") if isinstance(current, Mapping) and isinstance(current.get("status"), str) else None
        if state.bundle is None and (cur_base or cur_head):
            configure_context(core, base=cur_base, head=cur_head)
        drift = False
        if state.bundle is not None:
            prev_req = state.bundle.snapshot.request
            if (cur_head and prev_req.supplied_head and cur_head != prev_req.supplied_head) or (
                cur_base and prev_req.supplied_base and cur_base != prev_req.supplied_base
            ):
                drift = True
                configure_context(core, force_refresh=True, base=cur_base, head=cur_head)
        bundle = ensure_bundle(core, reader=reader)
        if bundle is None:
            return
        if cur_status is not None:
            state.effects["queue_status"] = cur_status
        shadow_ok = bool(bundle.permission_view.identity_clear and not bundle.count_view.controlling)
        comp, rsn = _primary_shadow_issue(bundle)
        if drift:
            shadow_ok = False
            comp, rsn = "range", "range_drift"
        if isinstance(recheck_live, Mapping):
            live_head, live_base = recheck_live.get("head"), recheck_live.get("base")
            if (cur_head and isinstance(live_head, str) and live_head != cur_head) or (
                cur_base and isinstance(live_base, str) and live_base != cur_base
            ):
                shadow_ok = False
                comp, rsn = "range", "range_drift"
            initial_d1a = state.context.get("d1a")
            if initial_d1a is not None and getattr(initial_d1a, "valid", False):
                pf_mod = core._sibling_module("orch_gate_identity_preflight")
                src = "github" if core._opt_str(a, "adapter") == "github" else "adapter"
                reval = pf_mod.revalidate_d1a_preflight(initial_d1a, recheck_live, source=src)
                if not reval.valid:
                    shadow_ok = False
                    comp, rsn = reval.failed_component or "d1_preflight", reval.reason_code or "drift"
        if cur_status in ("not admitted", "removed"):
            shadow_ok = False
            comp, rsn = comp or "d1_preflight", "drift"
        if drift or bool(active_allow) != shadow_ok:
            _record_decision_mismatch(
                core, state, reader, active_allow, shadow_ok, comp, rsn, unresolved_outcome="unresolved_missing_proof",
            )
    except Exception:
        _record_shadow_error(core, state, reader)


def observe_landing_gate(core, a, preflight, policy, rc: int) -> int:
    """Evaluate shadow gate_core on EVERY land-check outcome (early holds and approvals) with real gate state."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return rc
    try:
        pf_obj = preflight if (preflight is not None and not isinstance(preflight, int)) else None
        p_obj = policy if (policy is not None and not isinstance(policy, int)) else None
        gate = getattr(pf_obj, "gate", None)
        reason = getattr(gate, "last_reason", None) or ""
        inputs = getattr(gate, "inputs", None) if isinstance(getattr(gate, "inputs", None), dict) else {}
        has_findings = reason in _LANDING_FINDING_REASONS or bool(inputs.get("blocking_followups"))
        if rc and (bundle := _state(change).bundle):
            has_findings |= any(it.entry.blocking for it in bundle.snapshot.unresolved_items)
        coverage_ok = reason not in _LANDING_COVERAGE_REASONS
        external_ok = (
            (pf_obj is not None or rc == 0)
            and reason not in _LANDING_EXTERNAL_REASONS
            and (rc == 0 or has_findings or not coverage_ok or not reason)
        )
        observe_gate_core(
            core, operation="land", active_allow=(rc == 0),
            has_findings=has_findings, coverage_ok=coverage_ok, external_ok=external_ok,
            path=getattr(p_obj, "ledger_path", None), repo=getattr(p_obj, "repo", None),
            ref=getattr(p_obj, "ref", None) or core._opt_str(a, "target") or core._opt_str(a, "ref"),
            repo_dir=getattr(pf_obj, "repo_dir", None), raw_assets=getattr(p_obj, "raw_assets", None),
            assets_path=getattr(pf_obj, "assets_path", None),
        )
    except Exception:
        _record_shadow_error(core, _state(change), "gate_core")
    return rc


def observe_legacy_owner(
    core, *, reader: str, raw_assets: Mapping | None, item, repo: str | None,
    aliases: Mapping[str, str] | None, consumer: str, active_valid: bool = True,
    active_matched: bool | None = None, candidate_repo: str | None = None,
    candidate_ref: str | None = None, candidate_range: tuple[str | None, str | None] | None = None,
    request_range: tuple[str | None, str | None] | None = None,
) -> None:
    """Compare preferences.review.legacy_item_refs validation/matching against pure shadow owner edges."""
    if (state := _active_state(core)) is None:
        return
    try:
        ensure_bundle(core, reader=reader, repo=repo, raw_assets=raw_assets)
        c = core._sibling_module("orch_gate_contract")
        edges = core._sibling_module("orch_gate_identity_edges")
        val = edges.validate_legacy_item_refs(core, raw_assets, aliases=aliases, reader=reader)
        if bool(active_valid) != val.valid:
            _append_mismatch(
                core, state, reader=reader, digest=None, failed_component=val.failed_component or "legacy_item_refs",
                current="same" if active_valid else "unresolved", shadow="same" if val.valid else "unresolved",
                outcome="same" if val.valid else "unresolved_contradictory", reason=val.reason_code or "invalid",
            )
            return
        if item is not None and active_matched is not None:
            resolved = edges.resolve_legacy_owner_edge(
                c, val, target=item.ref, expected_project=repo, aliases=aliases, reader=reader,
            )
            if candidate_ref is not None and resolved.matched and resolved.edge is not None:
                hit = edges.match_legacy_owner_edge(
                    c, resolved.edge, consumer=consumer, candidate_repo=candidate_repo,
                    candidate_ref=candidate_ref, candidate_range=candidate_range,
                    request_range=request_range, aliases=aliases, reader=reader,
                )
                shadow_matched, comp, rsn = hit.matched, hit.diagnostic.failed_component, hit.reason_code or "owner_edge_unresolved"
            else:
                shadow_matched, comp, rsn = resolved.matched, resolved.diagnostic.failed_component, resolved.reason_code or "owner_edge_unresolved"
            if bool(active_matched) != bool(shadow_matched):
                _append_mismatch(
                    core, state, reader=reader, digest=None, failed_component=comp or "legacy_item_refs",
                    current="same" if active_matched else "distinct", shadow="same" if shadow_matched else "unresolved",
                    outcome="same" if shadow_matched else "unresolved_missing_proof", reason=rsn,
                )
    except Exception:
        _record_shadow_error(core, state, reader)


def current_report(core=None) -> dict[str, object] | None:
    """Return a read-only snapshot of the active Change's shadow routing state (for tests/audit)."""
    if core is None:
        return None
    change = core._refs.current_change()
    if change is None:
        return None
    state = getattr(change, "_scope_state", None)
    if state is None:
        return {"bundle": None, "projection_count": 0, "readers": (), "mismatches": (),
                "gate_decisions": (), "errors": (), "effects": {}}
    return {
        "bundle": state.bundle, "projection_count": state.projection_count,
        "readers": tuple(state.readers), "mismatches": tuple(state.mismatches),
        "gate_decisions": tuple(state.gate_decisions), "errors": tuple(state.errors),
        "effects": dict(state.effects),
    }


def admission_hold(core, *, repo, path, reader):
    return core._sibling_module("orch_identity_admission").decide_admission(core, repo=repo, path=path, reader=reader)
