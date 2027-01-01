"""I/O adapter for shadow scope projection, strict ledger reading, and view assembly."""

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
import os


_BLOCKING_RESULTS = frozenset(("findings", "blocking", "blocked", "fail", "failed", "redesign"))


@dataclass(frozen=True, slots=True)
class ScopeProjectionBundle:
    """Immutable bundle of shadow snapshot, boundary, count view, and permission view."""

    snapshot: object
    boundary: object
    count_view: object
    permission_view: object
    fetch_remotes: tuple[str, ...]
    transfers: object
    present_commits: frozenset[str] = frozenset()
    inferred_plan: bool = False


def load_scope_modules(core):
    """Load the pure shadow sibling modules into a ScopeModules container."""
    scope_mod = core._sibling_module("orch_gate_identity_scope")
    return scope_mod.ScopeModules(
        contract=core._sibling_module("orch_gate_contract"),
        kind=core._sibling_module("orch_gate_identity_kind"),
        locality=core._sibling_module("orch_gate_identity_locality"),
        moves=core._sibling_module("orch_gate_identity_moves"),
        edges=core._sibling_module("orch_gate_identity_edges"),
        plan_edges=core._sibling_module("orch_gate_identity_plan_edges"),
        issue_edges=core._sibling_module("orch_gate_identity_issue_edges"),
        runs=core._sibling_module("orch_gate_identity_runs"),
        views=core._sibling_module("orch_gate_identity_views"),
    )


def read_scope_rows(core, ledger_path: str) -> tuple[tuple[int, dict], ...]:
    """Read every ledger row strictly; corrupt/non-dict JSON raises ValueError, unreadable raises PermissionError."""
    if not isinstance(ledger_path, str) or not ledger_path:
        raise ValueError("ledger_path must be a non-empty string")
    entries: list[tuple[int, dict]] = []
    for pos, row in core._ledger.backend(ledger_path).iter_entries(strict=True, validate=True):
        if not isinstance(row, dict):
            raise ValueError(f"malformed ledger row at position {pos}: expected JSON object")
        entries.append((pos, row))
    return tuple(entries)


def _normalize_fetch_remotes(core, repo_dir: str | None, fetch_remotes: Sequence[str] | None) -> tuple[str, ...]:
    """Read effective fetch remotes only when fetch_remotes is None (never re-fetch on empty ())."""
    moves = core._sibling_module("orch_gate_identity_moves")
    if fetch_remotes is not None:
        normalized: list[str] = []
        for raw in fetch_remotes:
            norm = moves.normalize_repo_endpoint(raw)
            if norm and norm not in normalized:
                normalized.append(norm)
        return tuple(sorted(normalized))
    if not repo_dir:
        return ()
    loc_io = core._sibling_module("orch_identity_locality_io")
    return loc_io.read_effective_fetch_remotes(core, repo_dir)


def _resolve_request_identity(core, raw_ref: str, project: str | None, remotes: tuple[str, ...], *, explicit_checkout: bool):
    """Resolve input identity matching parser semantics: hostless owner/path needs explicit checkout."""
    claim = core._refs._claim(core, raw_ref.strip()) if isinstance(raw_ref, str) and raw_ref.strip() else None
    named = bool(claim and "/" in claim[0])
    qualified = bool(claim and ("://" in raw_ref or core._refs._qualified(claim[0])))
    allowed_remotes = remotes if (named and (explicit_checkout or qualified)) else ()
    return core._refs._resolve_input(raw_ref.strip(), claim, project, allowed_remotes)


def derive_request_row(
    core,
    raw_ref: str,
    *,
    project: str | None = None,
    fetch_remotes: Sequence[str] | None = (),
    explicit_checkout: bool = True,
    position: int | None = None,
):
    """Derive an immutable contract Row for a request ref without mutating active state."""
    remotes = _normalize_fetch_remotes(core, None, fetch_remotes if fetch_remotes is not None else ())
    fact = _resolve_request_identity(core, raw_ref, project, remotes, explicit_checkout=explicit_checkout)
    row_dict = {"repo": project, "ref": core._clean_ref(raw_ref) if raw_ref else "", "ref_identity": fact}
    return core._refs.source_row(core, row_dict, raw=raw_ref, position=position)


def _is_blocking_row(row: dict) -> bool:
    if row.get("blocking") is True:
        return True
    result = row.get("result")
    if isinstance(result, str) and result.lower() in _BLOCKING_RESULTS:
        return True
    findings = row.get("findings")
    return isinstance(findings, list) and bool(findings)


def _is_eligible_review_row(row: dict) -> bool:
    if row.get("event") != "review-round":
        return False
    if row.get("result") != "clean":
        return False
    if row.get("is_foreign_clean") is True or row.get("foreign_clean") is True:
        return False
    return row.get("dirty") is not True and not _is_blocking_row(row)


def _has_original_repo_proof(core, row: dict, decoded_raw, corrected_key) -> bool:
    """Require original independent repository proof before applying a correction (a1b3c-spec.md:161)."""
    if not (isinstance(decoded_raw, tuple) and len(decoded_raw) == 3 and decoded_raw[0] == "unknown"):
        return False
    if not (isinstance(corrected_key, tuple) and len(corrected_key) == 3 and corrected_key[0] in ("pr", "issue")):
        return False
    fact = row.get("ref_identity")
    if not isinstance(fact, dict) or type(fact.get("version")) is not int or fact["version"] != 1:
        return False
    if fact.get("kind") == "unverified":
        return False
    auth, repo_path, proof = fact.get("authority"), fact.get("repo_path"), fact.get("proof")
    if not (isinstance(auth, str) and auth and isinstance(repo_path, str) and repo_path and isinstance(proof, dict)):
        return False
    orig_repo = f"{auth}/{repo_path}"
    fetch_val = proof.get("fetch")
    if not isinstance(fetch_val, str) or not fetch_val or fetch_val != orig_repo or decoded_raw[1] != orig_repo:
        return False
    fold = str.lower if orig_repo.startswith("github.com/") else str
    return fold(corrected_key[1]) == fold(orig_repo) and corrected_key[2] == decoded_raw[2]


def _apply_corrected_kind(c, derived, corrected_key, *, position: int, digest: str):
    """Propagate validated correction kind onto derivation when source stayed Failed(UNVERIFIED)."""
    d = getattr(derived, "derivation", None)
    if (d is None or not isinstance(corrected_key, tuple) or len(corrected_key) != 3
            or not (isinstance(d.kind, c.Failed) and d.kind.code is c.DerivationFailure.UNVERIFIED)):
        return derived
    domain, location, item_id = corrected_key
    if not (isinstance(d.item, c.Valid) and str(d.item.value) == item_id):
        return derived
    if domain in ("pr", "issue"):
        if not (isinstance(d.authority, c.Valid) and isinstance(d.path, c.Valid)
                and f"{d.authority.value}/{d.path.value}" == location):
            return derived
        corr_src = c.Source("correction", position, digest)
        return replace(derived, derivation=replace(d, kind=c.Valid(domain, corr_src)))
    if domain == "local":
        if not (isinstance(d.namespace, c.Valid) and str(d.namespace.value) == location):
            return derived
        corr_src = c.Source("correction", position, digest)
        return replace(derived, derivation=replace(d, kind=c.Valid("local", corr_src)))
    return derived


def build_scope_entry(core, position: int, row: dict, *, corrections=None, aliases=None):
    """Convert one raw ledger dict into an immutable ScopeEntry with its original digest."""
    c = core._sibling_module("orch_gate_contract")
    scope_mod = core._sibling_module("orch_gate_identity_scope")
    loc_io = core._sibling_module("orch_identity_locality_io")
    corr_mod = core._sibling_module("orch_identity_corrections")

    digest = corr_mod.digest(row)
    decoded_raw = core._refs._decode(core, row)
    effective_key = decoded_raw
    upgraded_by_correction = False
    rehomed_info = None
    if corrections and core._refs.uncertain_key(decoded_raw):
        corrected_key = corr_mod.corrected(row, decoded_raw, corrections)
        if corrected_key is None:
            effective_key = None
        elif corrected_key != decoded_raw:
            rehomed_info = core._sibling_module("orch_identity_rehome").apply_scope_rehome(
                core, corr_mod, row, corrected_key, corrections, digest, aliases,
            )
            if rehomed_info is not None:
                effective_key = corrected_key
                upgraded_by_correction = True
            elif _has_original_repo_proof(core, row, decoded_raw, corrected_key):
                effective_key = corrected_key
                upgraded_by_correction = True
    source = row
    if rehomed_info is not None:
        source, rehome_project, rehome_ref, rehome_checkout, rehomed_from = rehomed_info
    elif (decoded_raw and decoded_raw[0] == "legacy" and "ref_identity" not in row
            and core._clean_ref(row["ref"]) == row["ref"] and len(row["ref"]) < 64):
        source = dict(row, ref_identity=core._refs._local_identity(row["repo"], row["ref"]))
        effective_key = core._refs._decode(core, source)
    derived = core._refs.source_row(core, source, position=position, digest=digest, decode=lambda: effective_key)
    if upgraded_by_correction and rehomed_info is None:
        derived = _apply_corrected_kind(c, derived, effective_key, position=position, digest=digest)
    commits = loc_io.extract_row_commits(row)
    raw_ref = rehome_ref if rehomed_info is not None else (row.get("ref") if isinstance(row.get("ref"), str) else None)
    project = rehome_project if rehomed_info is not None else (row.get("repo") if isinstance(row.get("repo"), str) and row.get("repo").strip() else None)
    base = row.get("base") if isinstance(row.get("base"), str) else None
    head = row.get("head") if isinstance(row.get("head"), str) else None
    run_id = row.get("run_id") if isinstance(row.get("run_id"), str) else None
    worker_run = row.get("worker_run") if isinstance(row.get("worker_run"), str) else None
    amendment_of = (
        row.get("amendment_of") if isinstance(row.get("amendment_of"), str) and row.get("amendment_of") else (
            row.get("amends") if isinstance(row.get("amends"), str) and row.get("amends") else None
        )
    )
    parent_row_id = (
        row.get("parent_digest") if isinstance(row.get("parent_digest"), str) and row.get("parent_digest") else (
            row.get("parent_row_id") if isinstance(row.get("parent_row_id"), str) and row.get("parent_row_id") else amendment_of
        )
    )
    parent_conflict = bool(row.get("parent_conflict"))
    attempt_key = (
        row.get("attempt_key") if isinstance(row.get("attempt_key"), str) and row.get("attempt_key") else (
            row.get("cycle") if isinstance(row.get("cycle"), str) and row.get("cycle") else (
                row.get("selection") if isinstance(row.get("selection"), str) and row.get("selection") else (
                    row.get("attempt") if isinstance(row.get("attempt"), str) and row.get("attempt") else None
                )
            )
        )
    )
    patch_id = row.get("patch_id") if isinstance(row.get("patch_id"), str) else None
    if not patch_id and isinstance(row.get("budget_key"), str):
        patch_id = row["budget_key"]
    preserved_from = row.get("preserved_from") if isinstance(row.get("preserved_from"), str) else None
    cap_decision = row.get("cap_decision") if isinstance(row.get("cap_decision"), str) else (
        row.get("decision") if row.get("event") == "review-cap" and isinstance(row.get("decision"), str) else None
    )
    result = row.get("result") if isinstance(row.get("result"), str) else None
    checkout_id = rehome_checkout if rehomed_info is not None else None
    if checkout_id is None and isinstance(row.get("ref_identity"), dict):
        proof = row["ref_identity"].get("proof")
        if isinstance(proof, dict) and isinstance(proof.get("fetch"), str):
            checkout_id = proof["fetch"]
    has_pin = bool(
        row.get("pin")
        or row.get("pinned")
        or (row.get("event") == "review-cap" and isinstance(row.get("base"), str) and isinstance(row.get("head"), str))
    )
    has_disputed_authorship = bool(row.get("disputed_authorship") or row.get("author_conflict"))
    has_other_obligation = bool(row.get("obligation") or row.get("disappearing_obligation") or row.get("obligations"))
    meta: dict[str, object] = {}
    if row.get("charge_v1") == 1:
        meta["charge_v1"] = 1
    if upgraded_by_correction:
        meta["correction"] = effective_key
    if rehomed_info is not None:
        meta["rehomed_from"] = rehomed_from
    if row.get("candidate_sha256") and isinstance(row.get("candidate_parent"), str):
        meta["candidate_parent"] = row["candidate_parent"]
    if row.get("dirty") is True:
        meta["dirty"] = True
    if row.get("is_foreign_clean") is True or row.get("foreign_clean") is True:
        meta["is_foreign_clean"] = True
    if row.get("exact_run") is True:
        meta["exact_run"] = True
    for field_name in ("role", "outcome", "effective", "ts", "worker"):
        val = row.get(field_name)
        if isinstance(val, str) and val:
            meta[field_name] = val

    return scope_mod.ScopeEntry(
        row=derived,
        position=position,
        digest=digest,
        event=row.get("event") if isinstance(row.get("event"), str) else "unknown",
        raw_ref=raw_ref,
        project=project,
        checkout_identity=checkout_id,
        commits=commits,
        base=base,
        head=head,
        run_id=run_id,
        worker_run=worker_run,
        amendment_of=amendment_of,
        attempt_key=attempt_key,
        parent_row_id=parent_row_id,
        parent_conflict=parent_conflict,
        patch_id=patch_id,
        preserved_from=preserved_from,
        cap_decision=cap_decision,
        result=result,
        blocking=_is_blocking_row(row),
        eligible_review=_is_eligible_review_row(row),
        has_pin=has_pin,
        has_disputed_authorship=has_disputed_authorship,
        has_other_obligation=has_other_obligation,
        metadata=meta,
    )


def _gather_evidence_with_remotes(
    core,
    repo_dir: str | None,
    *,
    raw_assets,
    raw_rows: Sequence[dict],
    fetch_remotes: tuple[str, ...],
    repo_name: str | None = None,
    base_tip: str | None = None,
    lineage_commits: frozenset[str] = frozenset(),
    scoped_relations: frozenset[tuple[str, str]] = frozenset(),
):
    """Build LocalityEvidence using pre-resolved fetch_remotes (never re-invoking fetch_repositories)."""
    loc = core._sibling_module("orch_gate_identity_locality")
    loc_io = core._sibling_module("orch_identity_locality_io")
    assets = core._asset_view(raw_assets) if raw_assets is not None else {}
    aliases = core._repo_aliases(assets) if assets else {}
    commits = {sha for row in raw_rows for sha in loc_io.extract_row_commits(row)}
    present = loc_io.batch_check_present_commits(repo_dir, commits, core=core) if (repo_dir and commits) else frozenset()
    if repo_dir:
        canon_req = core._alias_repo(repo_name, aliases) if isinstance(repo_name, str) and repo_name.strip() else None
        needs_history = (canon_req is None) or any(
            isinstance(r.get("repo"), str) and r["repo"].strip() and core._alias_repo(r["repo"], aliases) != canon_req
            for r in raw_rows
        )
        if needs_history:
            history = loc_io.read_committed_repo_name_history(core, repo_dir, base_tip=base_tip, aliases=aliases)
        else:
            current_auth = None
            try:
                raw_cur = core._project_options(repo_dir).get("Repo-name")
                if isinstance(raw_cur, str) and raw_cur.strip():
                    current_auth = core._alias_repo(core._repo_key(raw_cur), aliases)
            except (core._policy_module.PolicyReadError, OSError, ValueError):
                current_auth = None
            committed = frozenset((current_auth,)) if current_auth else frozenset()
            history = loc_io.CommittedRepoHistory(current_auth, committed, frozenset())
    else:
        history = loc_io.CommittedRepoHistory(None, frozenset(), frozenset())
    authoritative: list[str] = []
    if history.current_authoritative:
        authoritative.append(history.current_authoritative)
        for alias, target in sorted(aliases.items()):
            if target == history.current_authoritative and alias not in authoritative:
                authoritative.append(alias)
    return loc.LocalityEvidence(
        aliases=tuple(sorted(aliases.items())),
        checkout_identities=fetch_remotes,
        present_commits=present,
        lineage_commits=frozenset(lineage_commits),
        declared_repo_history=history.committed_names,
        scoped_relations=frozenset(scoped_relations),
        authoritative_projects=tuple(sorted(set(authoritative))),
    )


def project_ledger_scope(
    core,
    *,
    raw_ref: str,
    repo_name: str | None = None,
    repo_dir: str | None = None,
    explicit_checkout: bool = True,
    ledger_path: str | None = None,
    raw_rows: Sequence[tuple[int, dict]] | Sequence[dict] | None = None,
    raw_assets: Mapping | None = None,
    assets_path: str | None = None,
    reader: str = "scope",
    operation: str = "review",
    base: str | None = None,
    head: str | None = None,
    base_tip: str | None = None,
    fetch_remotes: Sequence[str] | None = None,
    d1a=None,
    explicit_ref=None,
    target: str | None = None,
    proven_domain=None,
    owner_consumer: str | None = None,
    plan_same_checkout: bool = True,
    plan_lineage=(),
    plan_binding=None,
    plan_ref: str | None = None,
    plan_binding_verified: bool | None = None,
    linked_issue_live_links: Sequence[str] | None = None,
    linked_issue_live_source: str | None = None,
    linked_issue_consumer: str = "evidence",
    lineage_commits: frozenset[str] = frozenset(),
    scoped_relations: frozenset[tuple[str, str]] = frozenset(),
    spend_limit: int = 2,
    round_counting: str = "patch",
    is_unnamed_manual_land_or_plan: bool = False,
    require_implementation: bool = True,
    legacy_scoped_hit: Callable[[object], bool] | None = None,
    current_decisions: Mapping[str, str] | None = None,
    catalog: str = "catalog.yaml",
    load_corrections: bool = True,
    preloaded_corrections: Mapping | None = None,
    pre_derived_request=None,
) -> ScopeProjectionBundle:
    """Strictly read ledger + assets + git facts and project immutable shadow scope and views."""
    scope_mod = core._sibling_module("orch_gate_identity_scope")
    views_mod = core._sibling_module("orch_gate_identity_views")
    loc_io = core._sibling_module("orch_identity_locality_io")
    edges_mod = core._sibling_module("orch_gate_identity_edges")
    modules = load_scope_modules(core)

    loaded_assets = raw_assets
    if loaded_assets is None and assets_path and os.path.exists(assets_path):
        loaded_assets = core._sibling_module("orch_assets").load_file(assets_path)
    assets_view = core._asset_view(loaded_assets) if loaded_assets is not None else {}
    aliases = core._repo_aliases(assets_view) if assets_view else {}

    if raw_rows is None:
        if ledger_path is None:
            indexed_rows: tuple[tuple[int, dict], ...] = ()
        else:
            indexed_rows = read_scope_rows(core, ledger_path)
    else:
        parsed_rows: list[tuple[int, dict]] = []
        for idx, item in enumerate(raw_rows):
            if isinstance(item, tuple) and len(item) == 2 and isinstance(item[1], dict):
                parsed_rows.append((item[0], item[1]))
            elif isinstance(item, dict):
                parsed_rows.append((idx, item))
            else:
                raise ValueError(f"malformed raw row at index {idx}: expected dict or (pos, dict)")
        indexed_rows = tuple(parsed_rows)

    corrections = {}
    if preloaded_corrections is not None:
        corrections = preloaded_corrections
    elif load_corrections and indexed_rows:
        stream_for_bindings = tuple((idx, row) for idx, (_, row) in enumerate(indexed_rows))
        corrections = core._sibling_module("orch_identity_corrections").bindings(
            core, stream_for_bindings, aliases=aliases,
        )

    eff_remotes = _normalize_fetch_remotes(core, repo_dir, fetch_remotes)
    req_pos = max((pos for pos, _ in indexed_rows), default=-1) + 1
    req_row = pre_derived_request if pre_derived_request is not None else derive_request_row(
        core, raw_ref, project=repo_name, fetch_remotes=eff_remotes,
        explicit_checkout=explicit_checkout, position=req_pos,
    )
    skip_events = ("identity-correction", "gate", "usage", "quota-sample")
    skill_component = core._ledger.SKILL_COMPONENT
    scope_entries = tuple(
        build_scope_entry(core, pos, row, corrections=corrections, aliases=aliases)
        for pos, row in indexed_rows
        if row.get("event") not in skip_events and row.get("component") != skill_component
    )
    evidence = _gather_evidence_with_remotes(
        core, repo_dir, raw_assets=loaded_assets, raw_rows=[r for _, r in indexed_rows],
        fetch_remotes=eff_remotes, repo_name=repo_name, base_tip=base_tip,
        lineage_commits=lineage_commits, scoped_relations=scoped_relations,
    )
    transfers = (
        loc_io.read_base_repo_transfers(core, loaded_assets)
        if loaded_assets is not None
        else modules.moves.TransferMapResult(valid=True, transfers=(), errors=())
    )
    safe_reader = views_mod.sanitize_diagnostic_fields(reader, None, None, "same", "ok")[0]
    owner_val = (
        edges_mod.validate_legacy_item_refs(core, loaded_assets, aliases=aliases, reader=safe_reader)
        if loaded_assets is not None and owner_consumer is not None
        else None
    )

    if (is_unnamed_manual_land_or_plan or target) and not repo_name and repo_dir and raw_ref:
        local = core._log_repo(None, aliases, repo_dir)
        names = {
            core._alias_repo(e.project, aliases) for e in scope_entries
            if e.project and (e.raw_ref == raw_ref or e.raw_ref in (linked_issue_live_links or ())) and e.event in ("implementation", "review-round")
            and e.base in evidence.present_commits and (e.head in evidence.present_commits or e.metadata.get("candidate_parent") in evidence.present_commits or (
                head and core.COMMIT_SHA.fullmatch(head) and e.head and core.COMMIT_SHA.fullmatch(e.head)
                and core._git(repo_dir, "--no-replace-objects", "rev-parse", "--verify", head + "^{tree}")[1].strip() == e.head))
        }
        if local and names == {local} and (not target or eff_remotes) and (not require_implementation or target or any(
                e.event == "implementation" and e.raw_ref == raw_ref and e.project == local
                and (e.base, e.head) == (base, head) for e in scope_entries)):
            repo_name = local
            req_row = derive_request_row(core, raw_ref, project=repo_name, fetch_remotes=eff_remotes,
                                         explicit_checkout=explicit_checkout, position=req_pos)
    inferred_plan = False
    checkout_base = checkout_tip = None
    if repo_dir and any(e.event == "implementation" and e.row.derivation is not None
                        and getattr(e.row.derivation.kind, "value", None) == "local" for e in scope_entries):
        if not plan_lineage:
            def plan_lineage(older, newer):
                return core._git(repo_dir, "--no-replace-objects", "merge-base", "--is-ancestor", older, newer)[0] == 0
        if not base and not head:
            inferred_plan = True
            rc, refs = core._git(repo_dir, "--no-replace-objects", "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes")
            tips = {line.split()[-1] for line in refs.splitlines() if line.split()[0].endswith("/HEAD")}
            if not rc and len(tips) == 1:
                checkout_base = tips.pop()
                checkout_tip = core._review_commit(repo_dir, "HEAD")
    request = scope_mod.ScopeRequest(
        checkout_target_base=checkout_base,
        checkout_tip=checkout_tip,
        row=req_row,
        raw_ref=raw_ref,
        project=repo_name,
        checkout_identity=eff_remotes[0] if len(eff_remotes) == 1 else None,
        supplied_base=base,
        supplied_head=head,
        operation=operation,
        is_unnamed_manual_land_or_plan=is_unnamed_manual_land_or_plan,
        require_implementation=require_implementation,
        d1a=d1a,
        explicit_ref=explicit_ref,
        target=target,
    )
    options = scope_mod.ScopeOptions(
        reader=safe_reader,
        aliases=aliases,
        proven_domain=proven_domain,
        locality_evidence=evidence,
        transfers=transfers,
        effective_fetch_remotes=eff_remotes,
        owner_validation=owner_val,
        owner_consumer=owner_consumer,
        plan_same_checkout=plan_same_checkout,
        plan_lineage=plan_lineage,
        plan_binding=plan_binding,
        linked_issue_live_links=tuple(linked_issue_live_links) if linked_issue_live_links is not None else None,
        linked_issue_live_source=linked_issue_live_source,
        linked_issue_consumer=linked_issue_consumer,
        spend_limit=spend_limit,
        round_counting=round_counting,
        repo_dir=(getattr(core._refs.current_change(), "argv_options", {}).get("_identity_checkout") or repo_dir or "checkout"),
        ledger=ledger_path or "ledger.jsonl",
        catalog=catalog,
        assets_path=assets_path or "assets.yaml",
        current_decisions=current_decisions or {},
    )
    snapshot = scope_mod.project_scope(modules, request, scope_entries, options)
    plan = snapshot.plan_refsw.plan_scope if plan_ref and snapshot.plan_refsw else None
    # plan_scope is unset when several plans match. A commit after the reviewed tip never transfers.
    if (plan and plan_binding_verified is True
            and (plan.local_id, plan.canonical_project) == (plan_ref, snapshot.resolved_project)
            and (plan.base, plan.chain_tip) == (base, head)):
        binding = modules.plan_edges.PlanChangeBinding(
            plan.scope_digest, plan.canonical_project, base, head, target, plan_ref, verified_target_proof=True)
        snapshot = scope_mod.project_scope(modules, request, scope_entries, replace(options, plan_binding=binding))
    boundary = scope_mod.ScopeBoundary(snapshot, modules)
    if legacy_scoped_hit is None:
        cap = core._sibling_module("orch_review_cap")
        ref_key = cap.cap_ref_key(core, core._clean_ref(raw_ref))

        def legacy_scoped_hit(item):
            entry = item.entry
            return (core._alias_repo(entry.project, aliases) == snapshot.resolved_project
                    and cap.cap_ref_key(core, entry.raw_ref) == ref_key)

    count_view = views_mod.build_count_view(
        snapshot, runs_mod=modules.runs, legacy_scoped_hit=legacy_scoped_hit,
        round_counting=round_counting, spend_limit=spend_limit,
    )
    permission_view = views_mod.build_permission_view(
        snapshot, count_view=count_view, runs_mod=modules.runs,
        legacy_scoped_hit=legacy_scoped_hit, round_counting=round_counting, spend_limit=spend_limit,
    )
    return ScopeProjectionBundle(
        snapshot=snapshot,
        boundary=boundary,
        count_view=count_view,
        permission_view=permission_view,
        fetch_remotes=eff_remotes,
        transfers=transfers,
        present_commits=evidence.present_commits, inferred_plan=inferred_plan,
    )


def scope_tail(core, change, snapshot, aliases):
    """A new witness, plan, correction or parent can reclassify existing rows."""
    scope = core._sibling_module("orch_gate_identity_scope")
    modules = load_scope_modules(core)
    request = snapshot.request.row
    parents = {item.entry.parent_row_id for item in snapshot.items if item.entry.parent_row_id}
    tokens = set(scope._extract_keys(request)[0])
    for item in snapshot.candidates:
        tokens.update(scope._direct_spelling_witness(request, item.entry.row)[2])
    forge = modules.plan_edges._plan_is_forge_shaped(modules.contract, request)

    def invalidates(row):
        event = row.get("event")
        if event in ("usage", "gate", "quota-sample"):
            return False
        if (not isinstance(event, str) or event == "identity-correction" or not isinstance(row.get("ref"), str)
                or not row["ref"] or row.get("linked_issues") or row.get("parent_conflict")
                or row.get("component") == core._ledger.SKILL_COMPONENT):
            return True
        entry = build_scope_entry(core, 0, row, aliases=aliases)
        if (entry.parent_row_id or entry.digest in parents or entry.digest in snapshot.by_digest
                or tokens.intersection(scope._extract_keys(entry.row)[0])
                or scope._direct_spelling_witness(request, entry.row)[0]):
            return True
        if event in ("implementation", "review-round") and forge and entry.base and entry.head:
            if modules.plan_edges._plan_local_identity(modules.contract, entry.row, aliases):
                return True
        if event == "implementation":
            prior = core._refs._decode(core, row)
            target, number = change.target(snapshot.request.project)
            relation = core._refs._compare_refs(core, prior, target, aliases)
            return relation == "same" or (relation == "unresolved" and number and number == core._refs._candidate_number(core, row))
        return False

    return invalidates


def consulted_commits(core, snapshot, aliases):
    """Commits whose presence can change a decision. Without a shared witness, a row matters only as a local plan."""
    plan = core._sibling_module("orch_gate_identity_plan_edges")
    contract = core._sibling_module("orch_gate_contract")
    forge = plan._plan_is_forge_shaped(contract, snapshot.request.row)

    def consulted(item):
        entry = item.entry
        return item.outcome.value != "no_candidate" or (
            forge and entry.event in ("implementation", "review-round") and entry.base and entry.head
            and plan._plan_local_identity(contract, entry.row, aliases))

    return frozenset(sha for item in snapshot.items if consulted(item) for sha in item.entry.commits)


def prepared_evidence(core, change, snapshot, aliases):
    """Return the commits that the prepared bundle consulted and the check for rows appended after it."""
    return consulted_commits(core, snapshot, aliases), scope_tail(core, change, snapshot, aliases)
