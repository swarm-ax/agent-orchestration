"""I/O adapter building shadow Scope snapshots from real CLI ledgers and git checkouts."""

import os


def _raw_row_is_blocking(row: dict) -> bool:
    if row.get("event") != "review-round":
        return False
    result = row.get("result")
    if result in ("findings", "regression", "blocked"):
        return True
    if row.get("cap_decision") == "close-and-redesign":
        return True
    return False


def _raw_row_is_eligible_review(row: dict) -> bool:
    return (
        row.get("event") == "review-round"
        and row.get("result") == "clean"
        and row.get("dirty") is False
        and not row.get("delta_from")
    )


def _derive_request_row(core, *, raw_ref: str, project: str | None, repo_dir: str | None,
                        explicit_checkout: bool = True, position: int | None = None,
                        digest: str | None = None, remotes=None):
    """Derive request Row once using write-time Change semantics without mutating global state."""
    refs = core._refs
    claim = refs._claim(core, raw_ref.strip()) if isinstance(raw_ref, str) and raw_ref.strip() else None
    if remotes is None:
        if repo_dir and os.path.isdir(repo_dir):
            try:
                remotes = {repo for _, repo in core._forge.fetch_repositories(core, repo_dir)}
            except (OSError, ValueError):
                remotes = set()
        else:
            remotes = set()
    named = bool(claim and "/" in claim[0])
    use_remotes = remotes if named and (
        explicit_checkout or "://" in raw_ref or refs._qualified(claim[0])
    ) else ()
    fact = refs._resolve_input(raw_ref.strip(), claim, project, use_remotes) if raw_ref else None
    req_dict = {"repo": project, "ref": raw_ref}
    if fact is not None:
        req_dict["ref_identity"] = dict(fact, namespace=project) if fact.get("kind") == "local" else fact
    return refs.source_row(core, req_dict, raw=raw_ref, position=position, digest=digest)


def project_ledger_scope(
    core,
    *,
    ledger_path: str | None = None,
    raw_rows=None,
    raw_ref: str,
    project: str | None = None,
    repo_dir: str | None = None,
    raw_assets=None,
    explicit_checkout: bool = True,
    base_tip: str | None = None,
    operation: str = "review",
    reader: str = "scope",
    spend_limit: int = 2,
    round_counting: str = "patch",
    proven_domain=None,
    d1a=None,
    explicit_ref=None,
    current_decisions: dict[str, str] | None = None,
    legacy_scoped_pred=None,
):
    """Load a ledger strictly, derive request and every row once, and return an immutable ScopeSnapshot."""
    c = core._sibling_module("orch_gate_contract")
    kind_mod = core._sibling_module("orch_gate_identity_kind")
    locality_mod = core._sibling_module("orch_gate_identity_locality")
    moves_mod = core._sibling_module("orch_gate_identity_moves")
    scope_mod = core._sibling_module("orch_gate_identity_scope")
    views_mod = core._sibling_module("orch_gate_identity_views")
    loc_io = core._sibling_module("orch_identity_locality_io")
    corr = core._sibling_module("orch_identity_corrections")

    if raw_rows is None:
        if not ledger_path:
            raise ValueError("provide ledger_path or raw_rows")
        stream = list(core._ledger.backend(ledger_path).iter_entries(strict=True, validate=True))
    else:
        stream = [(idx, row) for idx, row in enumerate(raw_rows)]

    assets = core._asset_view(raw_assets) if raw_assets is not None else {}
    aliases = core._repo_aliases(assets) if assets else {}
    rows_only = [row for _, row in stream]

    locality_ev = None
    fetch_remotes: tuple[str, ...] | None = None
    if repo_dir and os.path.isdir(repo_dir):
        locality_ev = loc_io.gather_locality_evidence(
            core, repo_dir, raw_assets=raw_assets, rows=rows_only, base_tip=base_tip,
        )
        fetch_remotes = locality_ev.checkout_identities
    else:
        locality_ev = locality_mod.LocalityEvidence(aliases=tuple(sorted(aliases.items())))

    transfers = (
        loc_io.read_base_repo_transfers(core, raw_assets)
        if raw_assets is not None
        else moves_mod.TransferMapResult(True, (), ())
    )

    req_pos = (stream[-1][0] + 1) if stream else 0
    req_row = _derive_request_row(
        core,
        raw_ref=raw_ref,
        project=project,
        repo_dir=repo_dir,
        explicit_checkout=explicit_checkout,
        position=req_pos,
        remotes=set(fetch_remotes) if fetch_remotes is not None else None,
    )
    scope_request = scope_mod.ScopeRequest(
        row=req_row,
        raw_ref=raw_ref,
        position=req_pos,
        operation=operation,
        effective_fetch_remotes=fetch_remotes or (),
        authoritative_projects=locality_ev.authoritative_projects if locality_ev else (),
    )

    entries = []
    for pos, row in stream:
        if row.get("event") == "gate" or row.get("component") == core._ledger.SKILL_COMPONENT:
            continue
        if not row.get("ref") and "ref_identity" not in row:
            continue
        digest = corr.digest(row)
        derived = core._refs.source_row(core, row, position=pos, digest=digest)
        commits = loc_io.extract_row_commits(row)
        legacy_hit = bool(legacy_scoped_pred(row)) if callable(legacy_scoped_pred) else False
        current_dec = current_decisions.get(digest) if current_decisions else None
        entries.append(scope_mod.ScopeEntry(
            row=derived,
            position=pos,
            digest=digest,
            event=str(row.get("event") or "review-round"),
            run_id=core._runs.key(row.get("run_id")),
            worker_run=core._runs.key(row.get("worker_run")),
            base=row.get("base") if isinstance(row.get("base"), str) else None,
            head=row.get("head") if isinstance(row.get("head"), str) else None,
            commits=commits,
            patch_id=row.get("patch_id") if isinstance(row.get("patch_id"), str) else None,
            preserved_from=row.get("preserved_from") if isinstance(row.get("preserved_from"), str) else None,
            cap_decision=row.get("cap_decision") if isinstance(row.get("cap_decision"), str) else None,
            result=row.get("result") if isinstance(row.get("result"), str) else None,
            eligible_review=_raw_row_is_eligible_review(row),
            is_blocking=_raw_row_is_blocking(row),
            legacy_scoped_hit=legacy_hit,
            raw_ref=row.get("ref") if isinstance(row.get("ref"), str) else None,
            current_decision=current_dec,
        ))

    options = scope_mod.ScopeOptions(
        reader=reader,
        aliases=tuple(sorted(aliases.items())),
        proven_domain=proven_domain,
        d1a=d1a,
        explicit_ref=explicit_ref,
        locality_evidence=locality_ev,
        transfers=transfers,
        spend_limit=spend_limit,
        round_counting=round_counting,
    )
    return scope_mod.project_scope(
        c, scope_request, tuple(entries),
        kind_mod=kind_mod, locality_mod=locality_mod, moves_mod=moves_mod,
        views_mod=views_mod, runs_mod=core._runs, options=options,
    )
