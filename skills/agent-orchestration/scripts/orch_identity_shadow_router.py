"""Shared fail-safe shadow-routing layer for #908 A1b-3c activation PR 4a.

Routes every Atomic Reader Inventory surface through one immutable ScopeSnapshot
projection per command while keeping the active predicate as sole authority.
Zero active decision changes, zero duplicate writes, zero stdout changes.
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
import os
import sys


_SHADOW_ERRORS = (ValueError, TypeError, KeyError, AttributeError, OSError, RecursionError, ImportError)
_LIVE_ADAPTER_SOURCES = frozenset(("adapter", "github"))


@dataclass
class _CommandScopeState:
    """Per-command shadow routing state attached to Change (never persisted)."""

    bundle: object = None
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


def _record_reader(state: _CommandScopeState, reader: str) -> None:
    if isinstance(reader, str) and reader and reader not in state.readers:
        state.readers.append(reader)


def _append_mismatch(core, state: _CommandScopeState, *, reader: str, digest: str | None,
                     failed_component: str | None, current: str, shadow: str,
                     outcome: str = "", reason: str = "", is_error: bool = False) -> None:
    views = core._sibling_module("orch_gate_identity_views")
    rec = views.record_mismatch(
        reader=reader,
        digest=digest,
        failed_component=failed_component,
        current=current,
        shadow=shadow,
        outcome=outcome,
        reason=reason,
    )
    key = (rec.reader, rec.digest, rec.failed_component, rec.current, rec.shadow, rec.reason)
    if is_error:
        if key not in state.mismatch_keys:
            state.mismatch_keys.add(key)
            state.errors.append(rec)
    elif key not in state.mismatch_keys:
        state.mismatch_keys.add(key)
        state.mismatches.append(rec)


def _record_shadow_error(core, state: _CommandScopeState, reader: str) -> None:
    try:
        _append_mismatch(
            core, state, reader=reader, digest=None,
            failed_component="shadow_observer", current="unknown", shadow="unknown",
            outcome="unknown", reason="shadow_error", is_error=True,
        )
    except Exception:
        pass


def _resolve_repo_name(core, change, ctx: Mapping[str, object], explicit: str | None) -> str | None:
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip()
    if isinstance(ctx.get("repo_name"), str) and str(ctx["repo_name"]).strip():
        return str(ctx["repo_name"]).strip()
    if name := core._refs.project_name(core, change.args):
        return name
    return None


def _resolve_ledger_path(core, change, ctx: Mapping[str, object], path: str | None) -> str | None:
    if isinstance(path, str) and path:
        return path
    if isinstance(ctx.get("ledger_path"), str) and ctx["ledger_path"]:
        return str(ctx["ledger_path"])
    assets_path = _resolve_assets_path(core, change, ctx, None)
    return core._opt_str(change.args, "ledger") or core.def_ledger(assets_path)


def _resolve_assets_path(core, change, ctx: Mapping[str, object], assets_path: str | None) -> str:
    if isinstance(assets_path, str) and assets_path:
        return assets_path
    if isinstance(ctx.get("assets_path"), str) and ctx["assets_path"]:
        return str(ctx["assets_path"])
    return core._opt_str(change.args, "assets") or core.def_assets()


def _resolve_repo_dir(core, change, ctx: Mapping[str, object], repo_dir: str | None) -> str | None:
    if isinstance(repo_dir, str) and repo_dir:
        return repo_dir
    if isinstance(ctx.get("repo_dir"), str) and ctx["repo_dir"]:
        return str(ctx["repo_dir"])
    if change.root and os.path.isdir(change.root):
        return change.root
    return None


def _command_operation(change, ctx: Mapping[str, object]) -> str:
    if isinstance(ctx.get("operation"), str) and ctx["operation"]:
        return str(ctx["operation"])
    return "land" if getattr(change.args, "cmd", None) == "land-check" else "review"


def _command_remotes(change, repo_dir: str | None) -> tuple[str, ...] | None:
    if repo_dir and change.root and os.path.abspath(repo_dir) == os.path.abspath(change.root):
        return tuple(sorted(change.remotes))
    if not repo_dir:
        return ()
    return None


def configure_context(core, *, force_refresh: bool = False, **kwargs) -> None:
    """Attach pre-projection context hints to the active Change (before its single projection)."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return
    state = _state(change)
    for key, value in kwargs.items():
        if value is not None:
            state.context[key] = value
    if force_refresh and state.bundle is not None:
        state.bundle = None


def ensure_bundle(
    core,
    *,
    reader: str = "scope",
    path: str | None = None,
    repo: str | None = None,
    ref: str | None = None,
    repo_dir: str | None = None,
    raw_assets: Mapping | None = None,
    assets_path: str | None = None,
    pre_derived_request=None,
):
    """Return the command's single cached immutable ScopeProjectionBundle (projecting at most once)."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return None
    raw_ref = change.raw or (ref if isinstance(ref, str) and ref.strip() else None)
    if not raw_ref:
        return None
    state = _state(change)
    _record_reader(state, reader)
    if state.bundle is not None:
        return state.bundle
    try:
        ctx = state.context
        scope_io = core._sibling_module("orch_identity_scope_io")
        eff_assets_path = _resolve_assets_path(core, change, ctx, assets_path)
        eff_raw_assets = raw_assets if raw_assets is not None else ctx.get("raw_assets")
        if eff_raw_assets is None and eff_assets_path and os.path.exists(eff_assets_path):
            try:
                eff_raw_assets = core._sibling_module("orch_assets").load_file(eff_assets_path)
            except _SHADOW_ERRORS:
                eff_raw_assets = {}
        eff_ledger = _resolve_ledger_path(core, change, ctx, path)
        eff_repo_dir = _resolve_repo_dir(core, change, ctx, repo_dir)
        eff_repo = _resolve_repo_name(core, change, ctx, repo)
        eff_remotes = ctx.get("fetch_remotes")
        if eff_remotes is None:
            eff_remotes = _command_remotes(change, eff_repo_dir)
        cached_rows = ctx.get("cached_rows")
        if cached_rows is not None:
            raw_rows = cached_rows
            preloaded_corr = change.__dict__.get("corrections") or {}
        elif not eff_ledger or not os.path.exists(eff_ledger):
            raw_rows = ()
            preloaded_corr = {}
        else:
            raw_rows = None
            preloaded_corr = None
        if pre_derived_request is None and eff_repo in change.source_requests:
            pre_derived_request = change.source_requests[eff_repo]
        spend_limit = ctx.get("spend_limit")
        if not isinstance(spend_limit, int) or spend_limit < 1:
            assets_view = core._asset_view(eff_raw_assets) if eff_raw_assets is not None else {}
            spend_limit = core._review_options(assets_view, {}).get("max_rounds", 2)
        round_counting = ctx.get("round_counting")
        if round_counting not in ("patch", "review"):
            assets_view = core._asset_view(eff_raw_assets) if eff_raw_assets is not None else {}
            round_counting = core._review_options(assets_view, {}).get("round_counting", "patch")
        is_unnamed_manual = bool(ctx.get("is_unnamed_manual_land_or_plan")) or (
            getattr(change.args, "cmd", None) == "land-check"
            and eff_repo is None
            and not core._opt_str(change.args, "target")
        )
        bundle = scope_io.project_ledger_scope(
            core,
            raw_ref=raw_ref,
            repo_name=eff_repo,
            repo_dir=eff_repo_dir,
            explicit_checkout=change.explicit,
            ledger_path=eff_ledger if raw_rows is None else None,
            raw_rows=raw_rows,
            raw_assets=eff_raw_assets,
            assets_path=eff_assets_path,
            reader=reader,
            operation=_command_operation(change, ctx),
            base=ctx.get("base") or core._opt_str(change.args, "base"),
            head=ctx.get("head") or core._opt_str(change.args, "head"),
            base_tip=ctx.get("base_tip"),
            fetch_remotes=eff_remotes,
            d1a=ctx.get("d1a"),
            explicit_ref=ctx.get("explicit_ref"),
            target=ctx.get("target") or core._opt_str(change.args, "target"),
            owner_consumer=ctx.get("owner_consumer"),
            linked_issue_live_links=ctx.get("linked_issue_live_links"),
            linked_issue_live_source=ctx.get("linked_issue_live_source"),
            spend_limit=spend_limit,
            round_counting=round_counting,
            is_unnamed_manual_land_or_plan=is_unnamed_manual,
            catalog=core._opt_str(change.args, "catalog") or core.DEF_CATALOG,
            load_corrections=(preloaded_corr is None),
            preloaded_corrections=preloaded_corr,
            pre_derived_request=pre_derived_request,
        )
        state.bundle = bundle
        state.projection_count += 1
        state.effects["transfers_valid"] = bool(getattr(bundle.transfers, "valid", True))
        if not state.effects["transfers_valid"]:
            _record_reader(state, "repo_transfers")
            _append_mismatch(
                core, state, reader="repo_transfers", digest=None,
                failed_component="repo_transfers", current="same", shadow="unresolved",
                outcome="unresolved_missing_proof", reason="invalid_transfer_config",
            )
        return bundle
    except _SHADOW_ERRORS:
        _record_shadow_error(core, state, reader)
        return None


def compare_row(
    change,
    row: Mapping,
    admitted: bool,
    reader: str,
    namespace: str | None,
    *,
    aliases=None,
    pre_derived_request=None,
    pre_derived_candidate=None,
    decoded_prior=None,
) -> bool:
    """Compare one active predicate decision against the command's single ScopeSnapshot."""
    if change is None or not change.admission or not change.raw:
        return admitted
    core = change.core
    state = _state(change)
    try:
        bundle = ensure_bundle(
            core, reader=reader, repo=namespace, pre_derived_request=pre_derived_request,
        )
        if bundle is None:
            return admitted
        views = core._sibling_module("orch_gate_identity_views")
        corr = core._sibling_module("orch_identity_corrections")
        digest = corr.digest(row) if isinstance(row, dict) else None
        item = bundle.snapshot.by_digest.get(digest) if digest else None
        cur_label = "same" if admitted else "distinct"
        if item is not None:
            if digest in bundle.snapshot.duplicate_digest_conflicts:
                shd_label, out_val, comp, rsn = "unresolved", "unresolved_contradictory", "duplicate_digest", "duplicate_digest_conflict"
            else:
                shd_label = views._shadow_decision_label(item)
                out_val = views._outcome_value(item)
                comp = item.failed_component
                rsn = item.reason_code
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
            shd_label = ident.relation.value
            out_val = shd_label
            comp = "project" if isinstance(ident.reason, c.LabelConflict) else (None if shd_label != "unresolved" else "kind")
            rsn = "label_conflict" if isinstance(ident.reason, c.LabelConflict) else ident.reason.name.lower()
        if cur_label != shd_label:
            _append_mismatch(
                core, state, reader=reader, digest=digest,
                failed_component=comp, current=cur_label, shadow=shd_label,
                outcome=out_val, reason=rsn,
            )
    except _SHADOW_ERRORS:
        _record_shadow_error(core, state, reader)
    return admitted


def _primary_shadow_issue(bundle) -> tuple[str | None, str]:
    pv = bundle.permission_view
    if pv.controlling_ambiguities:
        first = pv.controlling_ambiguities[0]
        return first.failed_component or "kind", first.reason_code or "shadow_mismatch"
    cv = bundle.count_view
    if cv.controlling_reasons:
        return "kind", cv.controlling_reasons[0]
    return None, "ok"


def observe_decision(
    core,
    reader: str,
    *,
    active_allow: bool,
    shadow_allow: bool | None = None,
    failed_component: str | None = None,
    reason: str | None = None,
    path: str | None = None,
    repo: str | None = None,
    ref: str | None = None,
    repo_dir: str | None = None,
    raw_assets: Mapping | None = None,
    assets_path: str | None = None,
) -> None:
    """Compare a surface-level allow/hold decision against Scope without altering active control flow."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return
    state = _state(change)
    try:
        bundle = ensure_bundle(
            core, reader=reader, path=path, repo=repo, ref=ref,
            repo_dir=repo_dir, raw_assets=raw_assets, assets_path=assets_path,
        )
        if bundle is None:
            return
        if shadow_allow is None:
            shadow_allow = bool(bundle.permission_view.identity_clear and not bundle.count_view.controlling)
        if bool(active_allow) != bool(shadow_allow):
            comp, rsn = _primary_shadow_issue(bundle)
            _append_mismatch(
                core, state, reader=reader, digest=None,
                failed_component=failed_component or comp,
                current="same" if active_allow else "unresolved",
                shadow="same" if shadow_allow else "unresolved",
                outcome="same" if shadow_allow else "unresolved",
                reason=reason or rsn,
            )
    except _SHADOW_ERRORS:
        _record_shadow_error(core, state, reader)


def observe_rows(
    core,
    reader: str,
    rows: Sequence[Mapping] | None = None,
    *,
    require_same: bool = False,
    path: str | None = None,
    repo: str | None = None,
    ref: str | None = None,
    repo_dir: str | None = None,
    raw_assets: Mapping | None = None,
    assets_path: str | None = None,
) -> None:
    """Compare an admitted row collection against ScopeSnapshot / PermissionView (read-only)."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return
    state = _state(change)
    try:
        bundle = ensure_bundle(
            core, reader=reader, path=path, repo=repo, ref=ref,
            repo_dir=repo_dir, raw_assets=raw_assets, assets_path=assets_path,
        )
        if bundle is None:
            return
        if rows is None:
            return
        views = core._sibling_module("orch_gate_identity_views")
        corr = core._sibling_module("orch_identity_corrections")
        eligible_digests = {it.entry.digest for it in bundle.permission_view.eligible_same if it.entry.digest}
        seen_digests: set[str] = set()
        for entry in rows:
            row = entry[1] if (isinstance(entry, tuple) and len(entry) == 2 and isinstance(entry[1], dict)) else entry
            if not isinstance(row, dict):
                continue
            digest = corr.digest(row)
            seen_digests.add(digest)
            item = bundle.snapshot.by_digest.get(digest)
            if item is None:
                continue
            shd = views._shadow_decision_label(item)
            if require_same and digest not in eligible_digests:
                _append_mismatch(
                    core, state, reader=reader, digest=digest,
                    failed_component=item.failed_component or "kind",
                    current="same", shadow=shd if shd != "same" else "unresolved",
                    outcome=views._outcome_value(item),
                    reason=item.reason_code or "shadow_mismatch",
                )
            elif not require_same and shd != "same":
                _append_mismatch(
                    core, state, reader=reader, digest=digest,
                    failed_component=item.failed_component,
                    current="same", shadow=shd,
                    outcome=views._outcome_value(item),
                    reason=item.reason_code or "shadow_mismatch",
                )
        for blk in bundle.permission_view.blocking_unresolved:
            if blk.entry.digest and blk.entry.digest not in seen_digests and blk.entry.event in ("review-round", "review-cap"):
                _append_mismatch(
                    core, state, reader=reader, digest=blk.entry.digest,
                    failed_component=blk.failed_component or "kind",
                    current="distinct", shadow="unresolved",
                    outcome=views._outcome_value(blk),
                    reason=blk.reason_code or "shadow_mismatch",
                )
    except _SHADOW_ERRORS:
        _record_shadow_error(core, state, reader)


def observe_gate_core(
    core,
    *,
    operation: str,
    active_allow: bool,
    family: str = "unknown",
    eligible_families: Sequence[str] = (),
    findings: Sequence = (),
    path: str | None = None,
    repo: str | None = None,
    ref: str | None = None,
    repo_dir: str | None = None,
    raw_assets: Mapping | None = None,
    assets_path: str | None = None,
) -> None:
    """Stage pure orch_gate_contract / orch_gate_core / orch_gate_rule_budget evaluation in shadow."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return
    state = _state(change)
    try:
        bundle = ensure_bundle(
            core, reader="gate_core", path=path, repo=repo, ref=ref,
            repo_dir=repo_dir, raw_assets=raw_assets, assets_path=assets_path,
        )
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
        controlling = []
        for ident in pv.controlling_identities:
            if type(ident) is gc.Identity:
                controlling.append(ident)
            else:
                rel = gc.SameItem(ident.relation.value)
                rsn = (
                    gc.LabelConflict(str(ident.reason.requested), str(ident.reason.recorded))
                    if hasattr(ident.reason, "requested")
                    else gc.Reason[ident.reason.name]
                )
                cands = tuple(str(v) for v in ident.verified_candidates)
                controlling.append(gc.Identity(rel, rsn, cands))
        obs = gc.GateObservation(
            spend=gc.Spend(cv.possible_spend, max(1, cv.spend_limit)),
            family=safe_family,
            eligible_families=elig,
            findings=tuple(findings),
            checkout="shadow",
            remote="shadow",
            coverage=gc.Verified() if op is gc.Operation.LAND else gc.Inapplicable(),
            external=gc.Verified() if op is gc.Operation.LAND else gc.Inapplicable(),
            controlling=tuple(controlling),
        )
        evaluation = gate_core.evaluate_gate(op, obs)
        decision = gate_core.combine(evaluation)
        shadow_allow = isinstance(decision, gc.Continue)
        state.gate_decisions.append({
            "operation": operation,
            "decision_type": type(decision).__name__,
            "possible_spend": cv.possible_spend,
            "spend_limit": cv.spend_limit,
            "controlling_count": len(pv.controlling_identities),
            "shadow_allow": shadow_allow,
            "active_allow": bool(active_allow),
        })
        if bool(active_allow) != shadow_allow:
            comp, rsn = _primary_shadow_issue(bundle)
            _append_mismatch(
                core, state, reader="gate_core", digest=None,
                failed_component=comp,
                current="same" if active_allow else "unresolved",
                shadow="same" if shadow_allow else "unresolved",
                outcome="same" if shadow_allow else "unresolved",
                reason=rsn,
            )
    except _SHADOW_ERRORS:
        _record_shadow_error(core, state, "gate_core")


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
            c,
            target=item.ref if item is not None else core._opt_str(a, "target"),
            response=current,
            source=source,
            supplied_base=core._opt_str(a, "base"),
            supplied_head=core._opt_str(a, "head"),
            resolved_base=base,
            ref_raw=core._opt_str(a, "ref"),
            checkout_remotes=tuple(sorted(change.remotes)) if change.remotes else None,
        )
        linked = tuple(vars(a).get("_linked_issues") or current.get("linked_issues") or ())
        configure_context(
            core,
            operation="land",
            repo_dir=repo_dir,
            base=base,
            head=current.get("head"),
            base_tip=current.get("base"),
            target=item.ref if item is not None else core._opt_str(a, "target"),
            d1a=d1a,
            linked_issue_live_links=linked if source in _LIVE_ADAPTER_SOURCES else None,
            linked_issue_live_source=source if source in _LIVE_ADAPTER_SOURCES else None,
            owner_consumer="approval_ref",
        )
        state.effects["d1a_valid"] = d1a.valid
        if not d1a.valid and source in _LIVE_ADAPTER_SOURCES:
            _append_mismatch(
                core, state, reader="landing_preflight", digest=None,
                failed_component=d1a.failed_component or "d1_preflight",
                current="same", shadow="unresolved",
                outcome="unresolved_missing_proof", reason=d1a.reason_code or "unvalidated_output",
            )
    except _SHADOW_ERRORS:
        _record_shadow_error(core, state, "landing_preflight")


def observe_landing_execution(
    core,
    a,
    *,
    reader: str,
    current: Mapping | None = None,
    recheck_live: Mapping | None = None,
    active_allow: bool = True,
) -> None:
    """Observe receipt consumption, one-call execution, adapter status, or queue receipt in shadow."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return
    state = _state(change)
    try:
        bundle = ensure_bundle(core, reader=reader)
        if bundle is None:
            return
        shadow_ok = bool(bundle.permission_view.identity_clear and not bundle.count_view.controlling)
        comp, rsn = _primary_shadow_issue(bundle)
        initial_d1a = state.context.get("d1a")
        if recheck_live is not None and initial_d1a is not None and getattr(initial_d1a, "valid", False):
            pf_mod = core._sibling_module("orch_gate_identity_preflight")
            src = "github" if core._opt_str(a, "adapter") == "github" else "adapter"
            reval = pf_mod.revalidate_d1a_preflight(initial_d1a, recheck_live, source=src)
            if not reval.valid:
                shadow_ok = False
                comp, rsn = reval.failed_component or "d1_preflight", reval.reason_code or "drift"
        if bool(active_allow) != shadow_ok:
            _append_mismatch(
                core, state, reader=reader, digest=None,
                failed_component=comp,
                current="same" if active_allow else "unresolved",
                shadow="same" if shadow_ok else "unresolved",
                outcome="same" if shadow_ok else "unresolved",
                reason=rsn,
            )
    except _SHADOW_ERRORS:
        _record_shadow_error(core, state, reader)


def observe_legacy_owner(
    core,
    *,
    reader: str,
    raw_assets: Mapping | None,
    item,
    repo: str | None,
    aliases: Mapping[str, str] | None,
    consumer: str,
    active_valid: bool = True,
    active_matched: bool | None = None,
    candidate_repo: str | None = None,
    candidate_ref: str | None = None,
    candidate_range: tuple[str | None, str | None] | None = None,
    request_range: tuple[str | None, str | None] | None = None,
) -> None:
    """Compare preferences.review.legacy_item_refs validation/matching against pure shadow owner edges."""
    change = core._refs.current_change()
    if change is None or not change.admission:
        return
    state = _state(change)
    try:
        ensure_bundle(core, reader=reader, repo=repo, raw_assets=raw_assets)
        c = core._sibling_module("orch_gate_contract")
        edges = core._sibling_module("orch_gate_identity_edges")
        val = edges.validate_legacy_item_refs(core, raw_assets, aliases=aliases, reader=reader)
        if bool(active_valid) != val.valid:
            _append_mismatch(
                core, state, reader=reader, digest=None,
                failed_component=val.failed_component or "legacy_item_refs",
                current="same" if active_valid else "unresolved",
                shadow="same" if val.valid else "unresolved",
                outcome="same" if val.valid else "unresolved_contradictory",
                reason=val.reason_code or "invalid",
            )
            return
        if item is not None and active_matched is not None:
            resolved = edges.resolve_legacy_owner_edge(
                c, val, target=item.ref, expected_project=repo, aliases=aliases, reader=reader,
            )
            if candidate_ref is not None and resolved.matched and resolved.edge is not None:
                hit = edges.match_legacy_owner_edge(
                    c, resolved.edge, consumer=consumer,
                    candidate_repo=candidate_repo, candidate_ref=candidate_ref,
                    candidate_range=candidate_range, request_range=request_range,
                    aliases=aliases, reader=reader,
                )
                shadow_matched = hit.matched
                comp = hit.diagnostic.failed_component
                rsn = hit.reason_code or "owner_edge_unresolved"
            else:
                shadow_matched = resolved.matched
                comp = resolved.diagnostic.failed_component
                rsn = resolved.reason_code or "owner_edge_unresolved"
            if bool(active_matched) != bool(shadow_matched):
                _append_mismatch(
                    core, state, reader=reader, digest=None,
                    failed_component=comp or "legacy_item_refs",
                    current="same" if active_matched else "distinct",
                    shadow="same" if shadow_matched else "unresolved",
                    outcome="same" if shadow_matched else "unresolved_missing_proof",
                    reason=rsn,
                )
    except _SHADOW_ERRORS:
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
        return {
            "bundle": None,
            "projection_count": 0,
            "readers": (),
            "mismatches": (),
            "gate_decisions": (),
            "errors": (),
            "effects": {},
        }
    return {
        "bundle": state.bundle,
        "projection_count": state.projection_count,
        "readers": tuple(state.readers),
        "mismatches": tuple(state.mismatches),
        "gate_decisions": tuple(state.gate_decisions),
        "errors": tuple(state.errors),
        "effects": dict(state.effects),
    }
