"""Pure shadow scope projection and IdentityBoundary over a consistent decision stream."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, fields, replace
from enum import Enum
import re
from types import MappingProxyType

_CLEAN_RE = re.compile(r"[^A-Za-z0-9._#:-]+")
_PROVEN_REPO_SOURCES = frozenset(("fetch", "live"))
_EMPTY_MAP: Mapping[str, object] = MappingProxyType({})


class ScopeOutcome(str, Enum):
    NO_CANDIDATE = "no_candidate"
    OUTSIDE_NO_LOCALITY = "outside_no_locality"
    DISTINCT = "distinct"
    MISSING_PROJECT = "missing_project"
    UNRESOLVED_LABEL_CONFLICT = "unresolved_label_conflict"
    UNRESOLVED_MOVE_HOLD = "unresolved_move_hold"
    SAME = "same"
    UNRESOLVED_CONTRADICTORY = "unresolved_contradictory"
    UNRESOLVED_MISSING_PROOF = "unresolved_missing_proof"


UNRESOLVED_OUTCOMES = frozenset((ScopeOutcome.MISSING_PROJECT, ScopeOutcome.UNRESOLVED_LABEL_CONFLICT, ScopeOutcome.UNRESOLVED_MOVE_HOLD, ScopeOutcome.UNRESOLVED_CONTRADICTORY, ScopeOutcome.UNRESOLVED_MISSING_PROOF))


def _freeze_value(value):
    if value is None or isinstance(value, (str, bytes, int, float, bool, Enum)) or callable(value):
        return value
    if isinstance(value, Mapping):
        return MappingProxyType({k: _freeze_value(v) for k, v in value.items()})
    if isinstance(value, (set, frozenset)):
        return frozenset(_freeze_value(v) for v in value)
    if type(value) in (list, tuple) or (isinstance(value, Sequence) and not isinstance(value, (str, bytes, bytearray))):
        return tuple(_freeze_value(v) for v in value)
    return bytes(value) if isinstance(value, bytearray) else value


def _is_frozen(value) -> bool:
    if isinstance(value, (list, dict, set, bytearray)):
        return False
    if isinstance(value, MappingProxyType):
        return all(_is_frozen(v) for v in value.values())
    return all(_is_frozen(v) for v in value) if (type(value) is tuple or isinstance(value, frozenset)) else True


def _freeze_containers(field_names: tuple[str, ...]):
    target = frozenset(field_names)

    def decorate(cls):
        orig_init, order = cls.__init__, tuple(f.name for f in fields(cls))

        def __init__(self, *args, **kwargs):
            orig_init(self, *(_freeze_value(a) if (i < len(order) and order[i] in target) else a for i, a in enumerate(args)),
                      **{k: (_freeze_value(v) if k in target else v) for k, v in kwargs.items()})

        cls.__init__ = __init__
        return cls

    return decorate


def _assert_frozen(instance, field_names: tuple[str, ...]) -> None:
    if bad := next((n for n in field_names if not _is_frozen(getattr(instance, n))), None):
        raise TypeError(f"mutable container in frozen field: {bad}")


def _scope_clean_spelling(value: str) -> str:
    return _CLEAN_RE.sub("-", value.strip()).strip("-")[:64] or "item"


def _scope_valid_text(value) -> bool:
    return isinstance(value, str) and bool(value.strip()) and value.isprintable()


@dataclass(frozen=True, slots=True)
class ScopeModules:
    contract: object
    kind: object
    locality: object
    moves: object
    edges: object = None
    plan_edges: object = None
    issue_edges: object = None
    runs: object = None
    views: object = None


@_freeze_containers(("commits", "extra"))
@dataclass(frozen=True, slots=True)
class ScopeRequest:
    row: object
    raw_ref: str = ""
    project: str | None = None
    authority: str | None = None
    repo_path: str | None = None
    path_verified: bool = False
    checkout_identity: str | None = None
    commits: tuple[str, ...] = ()
    supplied_base: str | None = None
    supplied_head: str | None = None
    checkout_target_base: str | None = None
    checkout_tip: str | None = None
    subject_id: str | None = None
    operation: str = "review"
    is_unnamed_manual_land_or_plan: bool = False
    require_implementation: bool = True
    native_issue_syntax: bool = False
    d1a: object = None
    explicit_ref: object = None
    target: str | None = None
    extra: Mapping[str, object] = _EMPTY_MAP

    def __post_init__(self):
        _assert_frozen(self, ("commits", "extra"))


@_freeze_containers(("commits", "metadata"))
@dataclass(frozen=True, slots=True)
class ScopeEntry:
    row: object
    position: int
    digest: str
    event: str = "review-round"
    raw_ref: str | None = None
    project: str | None = None
    authority: str | None = None
    repo_path: str | None = None
    path_verified: bool = False
    checkout_identity: str | None = None
    commits: tuple[str, ...] = ()
    lineage_verified: bool = False
    base: str | None = None
    head: str | None = None
    run_id: str | None = None
    worker_run: str | None = None
    amendment_of: str | None = None
    attempt_key: str | None = None
    parent_row_id: str | None = None
    parent_conflict: bool = False
    subject_id: str | None = None
    patch_id: str | None = None
    preserved_from: str | None = None
    cap_decision: str | None = None
    result: str | None = None
    blocking: bool = False
    eligible_review: bool = False
    has_pin: bool = False
    has_disputed_authorship: bool = False
    has_other_obligation: bool = False
    native_issue_syntax: bool = False
    legacy_scoped_hit: bool | None = None
    metadata: Mapping[str, object] = _EMPTY_MAP

    def __post_init__(self):
        _assert_frozen(self, ("commits", "metadata"))


_OPTIONS_FROZEN = ("aliases", "effective_fetch_remotes", "plan_lineage", "linked_issue_live_links", "independent_local_namespaces", "current_decisions")


@_freeze_containers(_OPTIONS_FROZEN)
@dataclass(frozen=True, slots=True)
class ScopeOptions:
    reader: str = "scope"
    aliases: Mapping[str, str] = _EMPTY_MAP
    proven_domain: object = None
    locality_evidence: object = None
    transfers: object = None
    effective_fetch_remotes: tuple[str, ...] = ()
    contradictory_move_evidence: bool = False
    ambiguous_move_endpoints: bool = False
    owner_validation: object = None
    owner_consumer: str | None = None
    plan_same_checkout: bool = True
    plan_lineage: object = ()
    plan_binding: object = None
    linked_issue_live_links: tuple[str, ...] | None = None
    linked_issue_live_source: str | None = None
    linked_issue_consumer: str = "evidence"
    spend_limit: int = 2
    round_counting: str = "patch"
    repo_dir: str = "checkout"
    ledger: str = "ledger.jsonl"
    catalog: str = "catalog.yaml"
    assets_path: str = "assets.yaml"
    independent_local_namespaces: frozenset[tuple[str, str]] = frozenset()
    established_project: str | None = None
    known_controlling_history: bool = False
    current_decisions: Mapping[str, str] = _EMPTY_MAP

    def __post_init__(self):
        if not _scope_valid_text(self.reader):
            raise ValueError("reader must be a non-empty printable string")
        _assert_frozen(self, _OPTIONS_FROZEN)


@dataclass(frozen=True, slots=True)
class ScopeItem:
    stream_index: int
    entry: ScopeEntry
    outcome: ScopeOutcome
    identity: object
    candidate: bool
    failed_component: str | None = None
    reason_code: str = ""
    denial_only: bool = False
    change_request_proven: bool = False
    bound_by_d1a: bool = False
    bound_by_explicit_ref: bool = False
    move_decision: object = None
    move_hold: object = None
    locality_result: object = None
    edge_kind: str | None = None
    diagnostic: object = None


_SNAPSHOT_FROZEN = ("items", "candidates", "same_items", "distinct_items", "unresolved_items", "controlling_identities", "by_digest", "duplicate_digest_conflicts", "verified_candidates")


@_freeze_containers(_SNAPSHOT_FROZEN)
@dataclass(frozen=True, slots=True)
class ScopeSnapshot:
    request: ScopeRequest
    resolved_project: str | None
    manual_resolution: object
    items: tuple[ScopeItem, ...]
    candidates: tuple[ScopeItem, ...]
    same_items: tuple[ScopeItem, ...]
    distinct_items: tuple[ScopeItem, ...]
    unresolved_items: tuple[ScopeItem, ...]
    controlling_identities: tuple[object, ...]
    by_digest: Mapping[str, ScopeItem]
    duplicate_digest_conflicts: frozenset[str]
    plan_refsw: object = None
    linked_issue: object = None
    owner_match: object = None
    verified_candidates: tuple[str, ...] = ()
    reader: str = "scope"

    def __post_init__(self):
        _assert_frozen(self, _SNAPSHOT_FROZEN)


def _row_project(c, row, explicit: str | None) -> str | None:
    if _scope_valid_text(explicit):
        return explicit
    if _scope_valid_text(getattr(row, "project", None)):
        return str(row.project)
    d = getattr(row, "derivation", None)
    return str(d.project.value) if (d is not None and isinstance(d.project, c.Valid)) else None


def _row_endpoint_facts(c, row, auth: str | None, path: str | None, verified: bool):
    d = getattr(row, "derivation", None)
    if d is None:
        return auth, path, verified
    return (str(d.authority.value) if (auth is None and isinstance(d.authority, c.Valid)) else auth,
            str(d.path.value) if (path is None and isinstance(d.path, c.Valid)) else path,
            verified or (isinstance(d.authority, c.Valid) and isinstance(d.path, c.Valid)
                         and str(d.authority.source.shape) in _PROVEN_REPO_SOURCES and str(d.path.source.shape) in _PROVEN_REPO_SOURCES))


def _extract_keys(row) -> tuple[frozenset[str], frozenset[str], frozenset[str]]:
    keys = getattr(row, "keys", ())
    return (frozenset(k[5:] for k in keys if k.startswith("item:") and k[5:]), frozenset(k[9:] for k in keys if k.startswith("spelling:") and k[9:]), frozenset(k[7:] for k in keys if k.startswith("prefix:") and k[7:]))


def _direct_spelling_witness(req_row, cand_row) -> tuple[bool, bool, tuple[str, ...]]:
    r_items, r_spell, r_pref = _extract_keys(req_row)
    c_items, c_spell, c_pref = _extract_keys(cand_row)
    if shared := tuple(sorted(r_items & c_items)) or tuple(sorted(r_spell & c_spell)):
        return True, False, shared
    if ((r_pref & c_pref) or any(sp.startswith(p) or _scope_clean_spelling(sp).startswith(p) for p in c_pref for sp in r_spell)
            or any(sp.startswith(p) or _scope_clean_spelling(sp).startswith(p) for p in r_pref for sp in c_spell)):
        return True, True, ("__prefix__",)
    return False, False, ()


def _with_project_row(c, row, resolved_project: str):
    d = row.derivation
    if d is None or isinstance(d.project, c.Valid):
        return row
    src = c.Source("ordinary_manual", d.project.source.position, d.project.source.digest)
    vals = {str(w.value) for w in d.witnesses}
    if not isinstance(d.kind, c.Valid) and len(vals) == 1 and all(w.source.shape.endswith(".local") for w in d.witnesses):
        w, inapp = d.witnesses[0], c.Failed(c.DerivationFailure.INAPPLICABLE, src)
        new_d = replace(d, project=c.Valid(resolved_project, src), namespace=c.Valid(resolved_project, src), authority=inapp, path=inapp, item=c.Valid(w.value, w.source), kind=c.Valid("local", src))
    else:
        new_d = replace(d, project=c.Valid(resolved_project, src))
    return replace(row, project=resolved_project, derivation=new_d)


def _remap_row_for_transfer(c, row, rep_auth: str, rep_path: str):
    d = row.derivation
    if d is None or not (isinstance(d.authority, c.Valid) and isinstance(d.path, c.Valid)):
        return row
    old_auth, old_path = str(d.authority.value), str(d.path.value)
    if (old_auth, old_path) == (rep_auth, rep_path):
        return row
    new_d = replace(d, authority=c.Valid(rep_auth, d.authority.source), path=c.Valid(rep_path, d.path.source))
    if not isinstance(d.item, c.Valid):
        return replace(row, authority=rep_auth, repo_path=rep_path, derivation=new_d)
    item_val, old_repo, new_repo = str(d.item.value), f"{old_auth}/{old_path}", f"{rep_auth}/{rep_path}"
    exact = {_scope_clean_spelling(f"{old_repo}#{item_val}"): _scope_clean_spelling(f"{new_repo}#{item_val}"), _scope_clean_spelling(f"{old_path}#{item_val}"): _scope_clean_spelling(f"{rep_path}#{item_val}")}

    def remap_key(k: str) -> str:
        if not k.startswith("spelling:"):
            return k
        sp = k[9:]
        if sp in exact:
            return "spelling:" + exact[sp]
        if sp.startswith((old_repo + "#", old_repo + ".git#")):
            return "spelling:" + new_repo + sp[len(old_repo):]
        return "spelling:" + rep_path + sp[len(old_path):] if sp.startswith(old_path + "#") else k

    return replace(row, keys=tuple(sorted({remap_key(k) for k in row.keys})), authority=rep_auth, repo_path=rep_path, derivation=new_d)


def _complete_forge(kind_mod, fact) -> bool:
    K = kind_mod.KindClass
    return (fact.kind_class in (K.PR, K.ISSUE, K.SHARED, K.SHORTHAND) and fact.failure_code is None
            and all(v is not None for v in (fact.authority, fact.path, fact.item, fact.canonical_project)))


def _complete_local(kind_mod, fact) -> bool:
    return fact.kind_class is kind_mod.KindClass.LOCAL and fact.item is not None and fact.canonical_project is not None and fact.failure_code is None


def _effective_request_kind(modules: ScopeModules, req_kind, request: ScopeRequest, proven_domain):
    c, kind_mod = modules.contract, modules.kind
    for witness, is_live in ((request.d1a, True), (request.explicit_ref, False)):
        if witness is None:
            continue
        if not witness.valid:
            code = c.DerivationFailure.CONTRADICTORY if witness.reason_code == "contradictory_ref" else c.DerivationFailure.UNVERIFIED
            return kind_mod.KindFact(kind_mod.KindClass.UNPROVEN, req_kind.domain, req_kind.canonical_project, req_kind.authority, req_kind.path, req_kind.item, position=req_kind.position, digest=req_kind.digest, failed_component=witness.failed_component or "d1_preflight", failure_code=code)
        if req_kind.failure_code is not None or req_kind.route_kind == "issue" or req_kind.canonical_project is None:
            return req_kind
        if any(a is not None and a != b for a, b in ((req_kind.authority, witness.authority), (req_kind.path, witness.path), (req_kind.item, witness.item))):
            return req_kind
        return kind_mod.KindFact(kind_mod.KindClass.PR, kind_mod.numbering_domain(witness.authority, proven_domain=proven_domain), req_kind.canonical_project, witness.authority, witness.path, witness.item, route=req_kind.route if is_live else witness.route, route_kind="pr", live_proof=is_live, position=witness.position if is_live else req_kind.position, digest=req_kind.digest, discovered_items=(witness.item,))
    return req_kind


def _direct_non_candidate_identity(modules: ScopeModules, req_kind, cand_kind, options: ScopeOptions):
    c, kind_mod = modules.contract, modules.kind
    S, R, K = c.SameItem, c.Reason, kind_mod.KindClass
    req_f, cand_f = _complete_forge(kind_mod, req_kind), _complete_forge(kind_mod, cand_kind)
    if req_f and cand_f:
        dom = kind_mod.numbering_domain(req_kind.authority, proven_domain=options.proven_domain)
        if (req_kind.item != cand_kind.item or req_kind.authority != cand_kind.authority
                or (req_kind.path != cand_kind.path and req_kind.canonical_project != cand_kind.canonical_project)
                or (dom is kind_mod.NumberingDomain.SPLIT and {req_kind.kind_class, cand_kind.kind_class} == {K.PR, K.ISSUE})):
            return c.Identity(S.DISTINCT, R.DIFFERENT)
    req_l, cand_l = _complete_local(kind_mod, req_kind), _complete_local(kind_mod, cand_kind)
    if req_l and cand_l:
        pair = (req_kind.canonical_project, cand_kind.canonical_project)
        if ((req_kind.item != cand_kind.item and _scope_clean_spelling(req_kind.item) != _scope_clean_spelling(cand_kind.item))
                or pair in options.independent_local_namespaces or (pair[1], pair[0]) in options.independent_local_namespaces):
            return c.Identity(S.DISTINCT, R.DIFFERENT)
    if ((req_l and cand_f) or (req_f and cand_l)) and req_kind.item != cand_kind.item:
        return c.Identity(S.DISTINCT, R.DIFFERENT)
    return c.Identity(S.UNRESOLVED, R.MISSING_PROOF)


def _evaluate_scoped_edges(modules: ScopeModules, request: ScopeRequest, entries, options: ScopeOptions, alias_map, req_canon, req_target):
    c = modules.contract
    owner_match, owner_hits = None, {}
    if modules.edges and options.owner_validation is not None and options.owner_consumer and req_target:
        owner_match = modules.edges.resolve_legacy_owner_edge(c, options.owner_validation, target=req_target, expected_project=req_canon, aliases=alias_map, reader=options.reader)
        if options.owner_consumer == "approval_ref" and owner_match.matched and owner_match.edge is not None:
            for idx, e in enumerate(entries):
                cand_ref = e.raw_ref if e.raw_ref is not None else next((k[9:] for k in e.row.keys if k.startswith("spelling:")), None)
                hit = modules.edges.match_legacy_owner_edge(c, owner_match.edge, consumer=options.owner_consumer, candidate_repo=_row_project(c, e.row, e.project), candidate_ref=cand_ref, candidate_range=(e.base, e.head), request_range=(request.supplied_base, request.supplied_head), aliases=alias_map, reader=options.reader, digest=e.digest)
                if hit.matched or hit.identity.relation is c.SameItem.UNRESOLVED:
                    owner_hits[idx] = hit

    plan_refsw, plan_indices = None, set()
    if modules.plan_edges and options.plan_same_checkout:
        plan_rows = tuple(modules.plan_edges.PlanLedgerRow(e.row, e.event, e.base, e.head, e.digest, e.position, e.raw_ref) for e in entries)
        plan_refsw = modules.plan_edges.evaluate_plan_refsw(c, request.row, plan_rows, request_raw_ref=request.raw_ref, same_checkout=True, supplied_base=request.supplied_base, supplied_head=request.supplied_head, checkout_target_base=request.checkout_target_base, checkout_tip=request.checkout_tip, lineage=options.plan_lineage, binding=options.plan_binding, aliases=alias_map, operation="land" if request.operation == "land" else "review", repo_dir=options.repo_dir, ledger=options.ledger, catalog=options.catalog, reader=options.reader)
        if plan_refsw.matched:
            scopes = (plan_refsw.plan_scope,) if plan_refsw.plan_scope is not None else modules.plan_edges.index_plan_scopes(c, plan_rows, lineage=options.plan_lineage, aliases=alias_map)
            keys = {(sc.canonical_project, sc.local_id, sc.base) for sc in scopes}
            # A cap decision without a base covers every range. A verified plan brings its whole history, earlier bases included.
            keys |= {(project, item, "*") for project, item, _ in keys}
            for idx, e in enumerate(entries):
                d = getattr(e.row, "derivation", None)
                if d is not None and d.complete and isinstance(d.kind, c.Valid) and str(d.kind.value) == "local" and (modules.locality.canonical_project_label(str(d.project.value), alias_map), str(d.item.value), "*" if plan_refsw.binding_verified or (e.event == "review-cap" and not e.base) else e.base) in keys:
                    plan_indices.add(idx)

    linked_issue, issue_hits, issue_blockers = None, {}, set()
    if modules.issue_edges and req_target and (options.linked_issue_live_links is not None or options.linked_issue_live_source is not None):
        issue_rows = tuple(modules.issue_edges.LinkedIssueRow(e.row, e.event, e.base, e.head, e.digest, e.position, e.raw_ref, e.eligible_review, e.blocking) for e in entries)
        linked_issue = modules.issue_edges.evaluate_linked_issue_edge(c, pr_target=req_target, pr_project=req_canon, verified_base=request.supplied_base, verified_head=request.supplied_head, live_links=options.linked_issue_live_links, live_source=options.linked_issue_live_source, rows=issue_rows, aliases=alias_map, reader=options.reader)
        btags = frozenset(linked_issue.possible_blockers)
        for idx, (e, irow) in enumerate(zip(entries, issue_rows)):
            if (e.digest or f"idx:{idx}") in btags or f"idx:{idx}" in btags:
                issue_blockers.add(idx)
            if linked_issue.granted and linked_issue.edge is not None:
                comp = modules.issue_edges.compare_within_linked_issue_edge(c, linked_issue.edge, irow, consumer=options.linked_issue_consumer, aliases=alias_map, reader=options.reader)
                if comp.matched or comp.identity.relation is c.SameItem.UNRESOLVED:
                    issue_hits[idx] = comp

    return owner_match, owner_hits, plan_refsw, frozenset(plan_indices), linked_issue, issue_hits, frozenset(issue_blockers)


def _build_locality_inputs(modules: ScopeModules, request: ScopeRequest, entries, options: ScopeOptions, req_proj, req_auth, req_path, req_ver, scoped_indices, direct_info):
    c, loc = modules.contract, modules.locality
    base_ev = options.locality_evidence or loc.LocalityEvidence()
    alias_pairs = tuple(sorted({**dict(base_ev.aliases), **dict(options.aliases)}.items()))
    req_tokens = set(_extract_keys(request.row)[0]).union(*(toks for _, (_, _, toks) in direct_info.items()))
    req_subj, scoped_rels, digest_to_indices = request.subject_id or "__req__", set(base_ev.scoped_relations), {}
    for idx, e in enumerate(entries):
        if _scope_valid_text(e.digest):
            digest_to_indices.setdefault(e.digest, []).append(idx)
    cand_inputs = []
    for idx, e in enumerate(entries):
        c_auth, c_path, c_ver = _row_endpoint_facts(c, e.row, e.authority, e.repo_path, e.path_verified)
        raw_parent = e.parent_row_id or e.amendment_of
        hits = digest_to_indices.get(raw_parent, []) if _scope_valid_text(raw_parent) else []
        subj = e.subject_id or f"idx:{idx}"
        if idx in scoped_indices:
            scoped_rels.add((req_subj, subj))
        cand_inputs.append(loc.RowLocalityInput(f"idx:{idx}", _row_project(c, e.row, e.project), tuple(sorted(set(_extract_keys(e.row)[0]) | set(direct_info[idx][2]))), c_auth, c_path, c_ver, e.checkout_identity, e.commits, e.lineage_verified, e.attempt_key, f"idx:{hits[0]}" if len(hits) == 1 else None, e.parent_conflict or len(hits) > 1, subj))
    req_in = loc.RowLocalityInput("req", req_proj, tuple(sorted(req_tokens)), req_auth, req_path, req_ver, request.checkout_identity, request.commits, subject_id=req_subj)
    merged_ev = loc.LocalityEvidence(alias_pairs, base_ev.checkout_identities or options.effective_fetch_remotes, base_ev.present_commits, base_ev.lineage_commits, base_ev.declared_repo_history, frozenset(scoped_rels), base_ev.authoritative_projects)
    return {idx: res for idx, res in enumerate(loc.aggregate_locality(req_in, tuple(cand_inputs), merged_ev))}, merged_ev, digest_to_indices


def _resolve_h4(modules: ScopeModules, request: ScopeRequest, entries, direct_info, locality_by_idx, options: ScopeOptions, alias_map):
    c, loc = modules.contract, modules.locality
    candidates, spend, seen, impl_keys, applicable = [], 0, set(), set(), []
    for idx, e in enumerate(entries):
        loc_res = locality_by_idx[idx]
        if (not direct_info[idx][0] and not loc_res.local) or (not loc_res.local and not e.lineage_verified):
            continue
        d = getattr(e.row, "derivation", None)
        contradictory = d is not None and any(isinstance(f, c.Failed) and f.code is c.DerivationFailure.CONTRADICTORY for f in (d.project, d.authority, d.path, d.item, d.kind, d.route))
        on_lineage = bool(e.lineage_verified or loc.LocalityWitnessKind.COMMIT_OR_LINEAGE in loc_res.witnesses)
        canon_p = loc.canonical_project_label(_row_project(c, e.row, e.project), alias_map)
        if e.event == "implementation" and on_lineage and not e.blocking and not contradictory and not e.metadata.get("dirty", False) and canon_p and e.base and e.head:
            impl_keys.add((canon_p, e.base, e.head))
        applicable.append((idx, e, on_lineage, canon_p, contradictory))
    for idx, e, on_lineage, canon_p, contradictory in applicable:
        if e.event == "review-round" and not e.cap_decision and (rk := e.run_id or f"idx:{idx}") not in seen:
            seen.add(rk)
            spend += 1
        has_impl = (e.metadata["matching_implementation"] is True) if "matching_implementation" in e.metadata else bool(canon_p and e.base and e.head and (canon_p, e.base, e.head) in impl_keys)
        candidates.append(loc.ManualControlCandidate(_row_project(c, e.row, e.project) or "", e.base, e.head, on_lineage, bool(e.event == "review-round" and e.eligible_review and not e.blocking), has_impl, bool(e.event == "review-cap" or e.cap_decision), e.has_pin, e.blocking, e.has_disputed_authorship, e.has_other_obligation, contradictory))
    return loc.resolve_ordinary_manual_project(loc.ManualControlInput(None, request.is_unnamed_manual_land_or_plan, request.supplied_base, request.supplied_head, tuple(candidates), spend, options.spend_limit, request.require_implementation, options.known_controlling_history, options.established_project), aliases=alias_map)


def _sanitize_diag(modules: ScopeModules, reader, digest, comp, decision, reason, *, current=None, shadow=None):
    if modules.views is not None:
        return modules.views.sanitize_diagnostic_fields(reader, digest, comp, decision, reason, current=current, shadow=shadow)
    return ("unknown", None if digest in (None, "") else "redacted", None if comp is None else "unknown", "unresolved", "unknown", None if current is None else "unknown", None if shadow is None else "unknown")


def _sanitize_edge_result(modules: ScopeModules, result):
    diag = getattr(result, "diagnostic", None) if result is not None else None
    if diag is None:
        return result
    sr, sd, sc, srel, srsn, scur, sshd = _sanitize_diag(modules, diag.reader, diag.digest, diag.failed_component, diag.relation, diag.reason, current=diag.current, shadow=diag.shadow)
    return replace(result, diagnostic=replace(diag, reader=sr, digest=sd, failed_component=sc, relation=srel, reason=srsn, current=scur, shadow=sshd))


def _parent_witnesses(entries, direct_info, scoped_indices, digest_to_indices, c, loc, alias_map) -> frozenset[int]:
    inherited: set[int] = set()
    for idx, e in enumerate(entries):
        if direct_info[idx][0] or idx in scoped_indices or e.parent_conflict:
            continue
        raw_parent = e.parent_row_id or e.amendment_of
        hits = digest_to_indices.get(raw_parent, []) if _scope_valid_text(raw_parent) else []
        if len(hits) == 1 and hits[0] != idx and not entries[hits[0]].parent_conflict and (direct_info[hits[0]][0] or hits[0] in scoped_indices):
            if (e_p := loc.canonical_project_label(_row_project(c, e.row, e.project), alias_map)) is not None and e_p == loc.canonical_project_label(_row_project(c, entries[hits[0]].row, entries[hits[0]].project), alias_map):
                inherited.add(idx)
    return frozenset(inherited)


def _make_item(modules: ScopeModules, idx: int, entry: ScopeEntry, outcome: ScopeOutcome, identity, *, candidate: bool, reader: str, comp=None, reason="", deny=False, cr=False, d1a=False, ref=False, mv=None, hold=None, loc_res=None, edge=None, current=None) -> ScopeItem:
    sr, sd, sc, sdec, srsn, scur, sshd = _sanitize_diag(modules, reader, entry.digest, comp, identity.relation.value, reason or outcome.value, current=current, shadow=outcome.value)
    diag = modules.kind.ShadowDiagnostic(sr, sd, sc, sdec, srsn, current=scur, shadow=sshd)
    return ScopeItem(idx, entry, outcome, identity, candidate, comp, reason or outcome.value, deny, cr, d1a, ref, mv, hold, loc_res, edge, diag)


def _finalize_snapshot(modules: ScopeModules, request: ScopeRequest, resolved_project, manual_res, items, *, plan_refsw, linked_issue, owner_match, verified_cands, reader) -> ScopeSnapshot:
    c, by_digest, conflicts = modules.contract, {}, set()
    for it in items:
        if dig := it.entry.digest:
            if dig not in by_digest:
                by_digest[dig] = it
            elif by_digest[dig].outcome != it.outcome or by_digest[dig].identity != it.identity:
                conflicts.add(dig)
    fail_id = c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY)
    for dig in conflicts:
        b = by_digest[dig]
        by_digest[dig] = _make_item(modules, b.stream_index, b.entry, ScopeOutcome.UNRESOLVED_CONTRADICTORY, fail_id, candidate=True, reader=reader, comp="duplicate_digest", reason="duplicate_digest_conflict", deny=True, loc_res=b.locality_result)
    cands = tuple(it for it in items if it.candidate)
    unres = tuple(it for it in cands if it.outcome in UNRESOLVED_OUTCOMES)
    ctrl = tuple(dict.fromkeys([*(it.identity for it in unres), *((fail_id,) if conflicts else ())]))
    return ScopeSnapshot(request, resolved_project, manual_res, tuple(items), cands, tuple(it for it in cands if it.outcome is ScopeOutcome.SAME and it.entry.digest not in conflicts), tuple(it for it in cands if it.outcome is ScopeOutcome.DISTINCT), unres, ctrl, MappingProxyType(by_digest), frozenset(conflicts), plan_refsw, linked_issue, owner_match, verified_cands, reader)


def _eval_move_for_entry(modules: ScopeModules, request, entry, req_kind, cand_kind, resolved_project, cand_canon, req_auth, req_path, req_ver, loc_res, transfers, eff_remotes, opts):
    c, loc, moves = modules.contract, modules.locality, modules.moves
    c_auth, c_path, c_ver = _row_endpoint_facts(c, entry.row, entry.authority, entry.repo_path, entry.path_verified)
    if not (req_auth and req_path and c_auth and c_path):
        return None
    common = bool(entry.lineage_verified or (loc_res is not None and loc.LocalityWitnessKind.COMMIT_OR_LINEAGE in loc_res.witnesses))
    return moves.evaluate_move(moves.MoveEndpoint(req_auth, req_path, req_kind.item, resolved_project, _complete_forge(modules.kind, req_kind), req_ver, req_kind.failure_code is c.DerivationFailure.CONTRADICTORY), moves.MoveEndpoint(c_auth, c_path, cand_kind.item, cand_canon, _complete_forge(modules.kind, cand_kind), c_ver, cand_kind.failure_code is c.DerivationFailure.CONTRADICTORY), moves.MoveContext(transfers, common, eff_remotes, opts.contradictory_move_evidence, opts.ambiguous_move_endpoints))


def _classify_row_via_kind(modules: ScopeModules, req_row_eval, entry, cohorts, request, move_dec, transfers, opts, alias_map, loc_res, cur_dec):
    c, kind_mod, moves = modules.contract, modules.kind, modules.moves
    S, R = c.SameItem, c.Reason
    cohort, cohort_rows, transfer_cohorts = cohorts
    req_k, cand_k = req_row_eval, entry.row
    if move_dec is not None and move_dec.outcome is moves.MoveOutcome.VERIFIED_TRANSFER and move_dec.representative:
        rep_auth, _, rep_path = move_dec.representative.partition("/")
        req_k, cand_k = _remap_row_for_transfer(c, req_row_eval, rep_auth, rep_path), _remap_row_for_transfer(c, entry.row, rep_auth, rep_path)
        if (cohort := transfer_cohorts.get(move_dec.representative)) is None:
            cohort = transfer_cohorts[move_dec.representative] = tuple(kind_mod.classify_row(c, _remap_row_for_transfer(c, r, rep_auth, rep_path) if (isinstance(r.derivation.authority, c.Valid) and isinstance(r.derivation.path, c.Valid) and transfers.canonical_endpoint(f"{r.derivation.authority.value}/{r.derivation.path.value}") == move_dec.representative) else r, aliases=alias_map, proven_domain=opts.proven_domain) for r in cohort_rows)
    cls = kind_mod.classify_pair(c, req_k, cand_k, reader=opts.reader, cohort=cohort, aliases=alias_map, proven_domain=opts.proven_domain, d1a=request.d1a, explicit_ref=request.explicit_ref, native_issue_syntax_request=request.native_issue_syntax, native_issue_syntax_candidate=entry.native_issue_syntax, current=cur_dec)
    kid, deny_only = cls.identity, bool(loc_res is not None and loc_res.deny_only)
    if kid.relation is S.SAME and not deny_only:
        return ScopeOutcome.SAME, kid, None, "verified_transfer" if (move_dec and move_dec.outcome is moves.MoveOutcome.VERIFIED_TRANSFER) else "verified", False, cls.change_request_proven, cls.bound_by_d1a, cls.bound_by_explicit_ref
    if kid.relation is S.DISTINCT:
        return ScopeOutcome.DISTINCT, kid, None, cls.diagnostic.reason, False, False, False, False
    if isinstance(kid.reason, c.LabelConflict):
        return ScopeOutcome.UNRESOLVED_LABEL_CONFLICT, kid, cls.diagnostic.failed_component or "project", "label_conflict", False, False, False, False
    if kid.reason is R.CONTRADICTORY:
        return ScopeOutcome.UNRESOLVED_CONTRADICTORY, kid, cls.diagnostic.failed_component or "kind", cls.diagnostic.reason, False, False, False, False
    return ScopeOutcome.UNRESOLVED_MISSING_PROOF, c.Identity(S.UNRESOLVED, R.MISSING_PROOF), cls.diagnostic.failed_component or "kind", cls.diagnostic.reason, deny_only, False, False, False


def _classify_scoped_edge_hit(modules, idx, entry, owner_invalid, owner_match, owner_hits, plan_indices, plan_refsw, issue_blockers, issue_hits, opts, loc_res, cur_dec):
    c, S, R = modules.contract, modules.contract.SameItem, modules.contract.Reason
    def mk(outcome, ident, comp=None, reason="", deny=False, edge=None):
        return _make_item(modules, idx, entry, outcome, ident, candidate=True, reader=opts.reader, comp=comp, reason=reason, deny=deny, loc_res=loc_res, edge=edge, current=cur_dec)
    if owner_invalid:
        oid = owner_match.identity
        return mk(ScopeOutcome.UNRESOLVED_CONTRADICTORY if oid.reason is R.CONTRADICTORY else ScopeOutcome.UNRESOLVED_MISSING_PROOF, oid, "legacy_item_refs", owner_match.reason_code or "invalid_owner_edge", edge="owner_legacy_ref")
    if (oh := owner_hits.get(idx)) is not None:
        out = ScopeOutcome.SAME if oh.matched else (ScopeOutcome.UNRESOLVED_CONTRADICTORY if oh.identity.reason is R.CONTRADICTORY else ScopeOutcome.UNRESOLVED_MISSING_PROOF)
        return mk(out, oh.identity, None if oh.matched else (oh.diagnostic.failed_component or "legacy_item_refs"), "verified_owner_edge" if oh.matched else (oh.reason_code or "owner_edge_unresolved"), edge="owner_legacy_ref")
    if idx in plan_indices and plan_refsw is not None and plan_refsw.binding_verified:
        return mk(ScopeOutcome.SAME, plan_refsw.identity, reason="verified_plan_binding", edge="plan_ref_switch")
    if idx in issue_blockers:
        return mk(ScopeOutcome.UNRESOLVED_MISSING_PROOF, c.Identity(S.UNRESOLVED, R.MISSING_PROOF), "linked_issue", "linked_issue_blocker", deny=True, edge="linked_issue")
    if (ih := issue_hits.get(idx)) is not None:
        return mk(ScopeOutcome.SAME if ih.matched else ScopeOutcome.UNRESOLVED_MISSING_PROOF, ih.identity, None if ih.matched else (ih.diagnostic.failed_component or "linked_issue"), "verified_linked_issue" if ih.matched else (ih.reason_code or "linked_issue_unresolved"), edge="linked_issue")
    return None


def _classify_distinct_complete(modules, req_kind, cand_kind, resolved_project, cand_canon, move_dec, loc_res, opts):
    """Rows 3 & 4: complete comparable forge or local keys that prove DISTINCT (preserving B4 invariant)."""
    c, kind_mod, moves = modules.contract, modules.kind, modules.moves
    S, R, K = c.SameItem, c.Reason, kind_mod.KindClass
    if _complete_forge(kind_mod, req_kind) and _complete_forge(kind_mod, cand_kind):
        if req_kind.item != cand_kind.item:
            return c.Identity(S.DISTINCT, R.DIFFERENT), "different_item"
        if move_dec is not None and (move_dec.outcome in (moves.MoveOutcome.INDEPENDENT_AUTHORITY, moves.MoveOutcome.R25_TWO_REMOTE_EXCEPTION) or (move_dec.outcome is moves.MoveOutcome.UNRELATED_PROJECTS and (loc_res is None or not loc_res.local))):
            return c.Identity(S.DISTINCT, R.DIFFERENT), move_dec.outcome.name.lower()
        dom = kind_mod.numbering_domain(req_kind.authority, proven_domain=opts.proven_domain)
        if move_dec is not None and move_dec.outcome in (moves.MoveOutcome.SAME_PATH, moves.MoveOutcome.VERIFIED_TRANSFER) and resolved_project == cand_canon and dom is kind_mod.NumberingDomain.SPLIT and {req_kind.kind_class, cand_kind.kind_class} == {K.PR, K.ISSUE}:
            return c.Identity(S.DISTINCT, R.DIFFERENT), "split_opposite_kinds"
    if _complete_local(kind_mod, req_kind) and _complete_local(kind_mod, cand_kind):
        if req_kind.item != cand_kind.item and _scope_clean_spelling(req_kind.item) != _scope_clean_spelling(cand_kind.item):
            return c.Identity(S.DISTINCT, R.DIFFERENT), "different_local_id"
        if req_kind.item == cand_kind.item and resolved_project != cand_canon and ((resolved_project, cand_canon) in opts.independent_local_namespaces or (cand_canon, resolved_project) in opts.independent_local_namespaces):
            return c.Identity(S.DISTINCT, R.DIFFERENT), "independent_local_namespaces"
    return None


def _classify_move_hold(modules, idx, entry, request, move_dec, transfers, opts, loc_res, cur_dec):
    """Row 7: plausible repository move without verified continuity or independence."""
    c, moves = modules.contract, modules.moves
    S, R = c.SameItem, c.Reason
    if move_dec is None:
        return None
    if move_dec.outcome in (moves.MoveOutcome.MOVE_HOLD, moves.MoveOutcome.AMBIGUOUS_MOVE_HOLD, moves.MoveOutcome.INVALID_TRANSFER_CONFIG):
        hold = moves.format_move_hold(move_dec.old_endpoint, move_dec.new_endpoint, assets_path=opts.assets_path, operation="landing" if request.operation == "land" else "review", existing_transfers=transfers, ambiguous_endpoints=(move_dec.outcome is moves.MoveOutcome.AMBIGUOUS_MOVE_HOLD), repo_dir=opts.repo_dir, ledger=opts.ledger)
        return _make_item(modules, idx, entry, ScopeOutcome.UNRESOLVED_MOVE_HOLD, c.Identity(S.UNRESOLVED, R.MISSING_PROOF), candidate=True, reader=opts.reader, comp="repo_transfers", reason=move_dec.outcome.name.lower(), mv=move_dec, hold=hold, loc_res=loc_res, current=cur_dec)
    if move_dec.outcome is moves.MoveOutcome.CONTRADICTORY_HOLD:
        return _make_item(modules, idx, entry, ScopeOutcome.UNRESOLVED_CONTRADICTORY, c.Identity(S.UNRESOLVED, R.CONTRADICTORY), candidate=True, reader=opts.reader, comp="repo_transfers", reason="contradictory_move_evidence", mv=move_dec, loc_res=loc_res, current=cur_dec)
    return None


def _classify_stream_entry(modules, idx, entry, ctx) -> ScopeItem:
    """Classify one entry through the 9-row normative decision order."""
    c, loc = modules.contract, modules.locality
    S, R = c.SameItem, c.Reason
    opts, request = ctx["opts"], ctx["request"]
    has_direct, prefix_only, _ = ctx["direct_info"][idx]
    has_edge, has_parent = idx in ctx["scoped_indices"], idx in ctx["parent_witnesses"]
    loc_res, cand_kind = ctx["locality_by_idx"][idx], ctx["cand_kinds"][idx]
    cand_canon = loc.canonical_project_label(_row_project(c, entry.row, entry.project), ctx["alias_map"])
    resolved_project = ctx["resolved_project"]
    raw_cur = opts.current_decisions.get(entry.digest)
    cur_dec = None if raw_cur is None else _sanitize_diag(modules, opts.reader, None, None, "same", "ok", current=raw_cur)[5]

    def mk(outcome, ident, *, candidate=True, comp=None, reason="", deny=False, cr=False, d1a=False, ref=False, mv=None, edge=None):
        return _make_item(modules, idx, entry, outcome, ident, candidate=candidate, reader=opts.reader, comp=comp, reason=reason, deny=deny, cr=cr, d1a=d1a, ref=ref, mv=mv, loc_res=loc_res, edge=edge, current=cur_dec)

    if not has_direct and not has_edge and not has_parent:
        return mk(ScopeOutcome.NO_CANDIDATE, _direct_non_candidate_identity(modules, ctx["req_kind"], cand_kind, opts), candidate=False, reason="no_shared_witness")
    if resolved_project is not None and cand_canon is not None and resolved_project != cand_canon and not loc_res.local and not has_edge:
        return mk(ScopeOutcome.OUTSIDE_NO_LOCALITY, _direct_non_candidate_identity(modules, ctx["req_kind"], cand_kind, opts), candidate=False, reason="unlike_labels_no_locality")
    move_dec = _eval_move_for_entry(modules, request, entry, ctx["req_kind"], cand_kind, resolved_project, cand_canon, ctx["req_auth"], ctx["req_path"], ctx["req_ver"], loc_res, ctx["transfers"], ctx["eff_remotes"], opts)
    if not has_edge and (dist := _classify_distinct_complete(modules, ctx["req_kind"], cand_kind, resolved_project, cand_canon, move_dec, loc_res, opts)):
        return mk(ScopeOutcome.DISTINCT, dist[0], reason=dist[1], mv=move_dec)
    if resolved_project is None:
        return mk(ScopeOutcome.MISSING_PROJECT, c.Identity(S.UNRESOLVED, R.MISSING_PROJECT, verified_candidates=ctx["verified_cands"]), comp="project", reason="missing_project")
    if idx in ctx["plan_indices"] and ctx["plan_refsw"] is not None and not ctx["plan_refsw"].binding_verified:
        return mk(ScopeOutcome.UNRESOLVED_LABEL_CONFLICT, ctx["plan_refsw"].identity, comp="plan_ref_switch", reason=ctx["plan_refsw"].diagnostic.reason, deny=True, edge="plan_ref_switch")
    oh = ctx["owner_hits"].get(idx)
    if cand_canon is not None and resolved_project != cand_canon and loc_res is not None and loc_res.local and not (oh and oh.matched):
        return mk(ScopeOutcome.UNRESOLVED_LABEL_CONFLICT, c.Identity(S.UNRESOLVED, c.LabelConflict(resolved_project, cand_canon)), comp="project", reason="label_conflict", deny=loc_res.deny_only, mv=move_dec)
    if mv_item := _classify_move_hold(modules, idx, entry, request, move_dec, ctx["transfers"], opts, loc_res, cur_dec):
        return mv_item
    if prefix_only:
        return mk(ScopeOutcome.UNRESOLVED_MISSING_PROOF, c.Identity(S.UNRESOLVED, R.MISSING_PROOF), comp="prefix", reason="truncated_prefix_denial", deny=True)
    if edge_item := _classify_scoped_edge_hit(modules, idx, entry, ctx["owner_invalid"], ctx["owner_match"], ctx["owner_hits"], ctx["plan_indices"], ctx["plan_refsw"], ctx["issue_blockers"], ctx["issue_hits"], opts, loc_res, cur_dec):
        return edge_item
    if _complete_local(modules.kind, ctx["req_kind"]) and _complete_local(modules.kind, cand_kind) and ctx["req_kind"].item != cand_kind.item and _scope_clean_spelling(ctx["req_kind"].item) == _scope_clean_spelling(cand_kind.item):
        return mk(ScopeOutcome.UNRESOLVED_MISSING_PROOF, c.Identity(S.UNRESOLVED, R.MISSING_PROOF), comp="local_id", reason="lossy_local_collision")
    out, kid, comp, rsn, deny, cr, d1a_b, ref_b = _classify_row_via_kind(modules, ctx["req_row_eval"], entry, ctx["cohorts"], request, move_dec, ctx["transfers"], opts, ctx["alias_map"], loc_res, cur_dec)
    return mk(out, kid, comp=comp, reason=rsn, deny=deny, cr=cr, d1a=d1a_b, ref=ref_b, mv=move_dec)


def project_scope(modules: ScopeModules, request: ScopeRequest, entries: Sequence[ScopeEntry], options: ScopeOptions | None = None) -> ScopeSnapshot:
    """Project request and every stream entry once in normative 9-row decision order."""
    raw_opts = options or ScopeOptions()
    safe_reader = _sanitize_diag(modules, raw_opts.reader, None, None, "same", "ok")[0]
    opts = raw_opts if safe_reader == raw_opts.reader else replace(raw_opts, reader=safe_reader)
    c, kind_mod, loc, moves, stream = modules.contract, modules.kind, modules.locality, modules.moves, tuple(entries)
    base_ev = opts.locality_evidence or loc.LocalityEvidence()
    alias_map = loc.resolve_project_aliases({**dict(base_ev.aliases), **dict(opts.aliases)})
    raw_req_proj = _row_project(c, request.row, request.project)
    req_canon = loc.canonical_project_label(raw_req_proj, alias_map)
    req_auth, req_path, req_ver = _row_endpoint_facts(c, request.row, request.authority, request.repo_path, request.path_verified)
    d_req = getattr(request.row, "derivation", None)
    req_target = request.target if _scope_valid_text(request.target) else (f"{req_auth}/{req_path}#{d_req.item.value}" if (req_auth and req_path and d_req is not None and isinstance(d_req.item, c.Valid)) else None)
    direct_info = {idx: _direct_spelling_witness(request.row, e.row) for idx, e in enumerate(stream)}
    if _scope_valid_text(request.raw_ref):
        projected_url = (_scope_clean_spelling(request.raw_ref) if "://" in request.raw_ref
                         and ("?" in request.raw_ref or "#" in request.raw_ref) else None)
        for idx, entry in enumerate(stream):
            if projected_url and entry.raw_ref == projected_url and not direct_info[idx][0]:
                direct_info[idx] = (True, True, ("__prefix__",))
            if entry.event == "escalate" and entry.raw_ref == request.raw_ref and not direct_info[idx][0]:
                direct_info[idx] = (True, False, ())
    owner_match, owner_hits, plan_refsw, plan_indices, linked_issue, issue_hits, issue_blockers = _evaluate_scoped_edges(modules, request, stream, opts, alias_map, req_canon, req_target)
    scoped_indices = frozenset(owner_hits) | plan_indices | frozenset(issue_hits) | issue_blockers
    locality_by_idx, merged_ev, digest_to_indices = _build_locality_inputs(modules, request, stream, opts, raw_req_proj, req_auth, req_path, req_ver, scoped_indices, direct_info)
    parent_witnesses = _parent_witnesses(stream, direct_info, scoped_indices, digest_to_indices, c, loc, alias_map)
    manual_res, resolved_project = None, req_canon
    if resolved_project is None and request.is_unnamed_manual_land_or_plan:
        manual_res = _resolve_h4(modules, request, stream, direct_info, locality_by_idx, opts, alias_map)
        if manual_res.status is loc.ManualResolutionStatus.RESOLVED:
            resolved_project = manual_res.resolved_project
    req_row_eval = _with_project_row(c, request.row, resolved_project) if (resolved_project is not None and _row_project(c, request.row, None) is None) else request.row
    verified_cands = loc.verified_project_candidates(merged_ev.authoritative_projects)
    req_kind = _effective_request_kind(modules, kind_mod.classify_row(c, req_row_eval, aliases=alias_map, proven_domain=opts.proven_domain, native_issue_syntax=request.native_issue_syntax), request, opts.proven_domain)
    cand_kinds = {idx: kind_mod.classify_row(c, e.row, aliases=alias_map, proven_domain=opts.proven_domain, native_issue_syntax=e.native_issue_syntax) for idx, e in enumerate(stream)}
    transfers = opts.transfers if opts.transfers is not None else moves.TransferMapResult(valid=True, transfers=(), errors=())
    # Only rows naming a requested item can join a cohort; classify them once, not once per candidate (#2347).
    req_items = {x for x in (req_kind.item, getattr(request.d1a, "item", None), getattr(request.explicit_ref, "item", None)) if x}
    cohort = [(kind_mod.classify_row(c, e.row, aliases=alias_map, proven_domain=opts.proven_domain) if e.native_issue_syntax else cand_kinds[idx], e.row) for idx, e in enumerate(stream)]
    cohort = [(f, r) for f, r in cohort if not req_items or (f.item in req_items if f.item is not None else req_items.intersection(f.discovered_items))]
    ctx = {
        "opts": opts,
        "request": request,
        "direct_info": direct_info,
        "scoped_indices": scoped_indices,
        "parent_witnesses": parent_witnesses,
        "locality_by_idx": locality_by_idx,
        "cand_kinds": cand_kinds,
        "alias_map": alias_map,
        "resolved_project": resolved_project,
        "req_kind": req_kind,
        "req_auth": req_auth,
        "req_path": req_path,
        "req_ver": req_ver,
        "transfers": transfers,
        "eff_remotes": opts.effective_fetch_remotes or merged_ev.checkout_identities,
        "verified_cands": verified_cands,
        "plan_indices": plan_indices,
        "plan_refsw": plan_refsw,
        "owner_match": owner_match,
        "owner_hits": owner_hits,
        "owner_invalid": owner_match is not None and opts.owner_validation is not None and not opts.owner_validation.valid,
        "issue_blockers": issue_blockers,
        "issue_hits": issue_hits,
        "req_row_eval": req_row_eval,
        "cohorts": (tuple(f for f, _ in cohort), tuple(r for _, r in cohort), {}),
    }
    items = [_classify_stream_entry(modules, idx, entry, ctx) for idx, entry in enumerate(stream)]
    return _finalize_snapshot(modules, request, resolved_project, manual_res, items, plan_refsw=_sanitize_edge_result(modules, plan_refsw), linked_issue=_sanitize_edge_result(modules, linked_issue), owner_match=_sanitize_edge_result(modules, owner_match), verified_cands=verified_cands, reader=opts.reader)


class ScopeBoundary:
    """IdentityBoundary backed by one immutable ScopeSnapshot, failing closed on duplicates."""

    __slots__ = ("snapshot", "modules", "_by_row_key", "_conflicting_row_keys", "_by_digest", "_conflicting_digests")

    def __init__(self, snapshot: ScopeSnapshot, modules: ScopeModules):
        c = modules.contract
        fail_id = c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY)
        row_map, row_conflicts, row_digests = {}, set(), {}
        for item in snapshot.items:
            rk = item.entry.row
            if item.entry.digest:
                row_digests.setdefault(rk, set()).add(item.entry.digest)
            if rk not in row_map:
                row_map[rk] = item.identity
            elif row_map[rk] != item.identity:
                row_conflicts.add(rk)
        row_conflicts.update(rk for rk, digs in row_digests.items() if digs & snapshot.duplicate_digest_conflicts)
        for rk in row_conflicts:
            row_map[rk] = fail_id
        digest_map = {dig: (fail_id if dig in snapshot.duplicate_digest_conflicts else item.identity) for dig, item in snapshot.by_digest.items()}
        self.snapshot, self.modules = snapshot, modules
        self._by_row_key, self._conflicting_row_keys = MappingProxyType(row_map), frozenset(row_conflicts)
        self._by_digest, self._conflicting_digests = MappingProxyType(digest_map), snapshot.duplicate_digest_conflicts

    def same_item(self, request, candidate):
        """Implement IdentityBoundary.same_item(Request, Candidate) -> Identity."""
        c = self.modules.contract
        if request.row != self.snapshot.request.row or candidate.row in self._conflicting_row_keys:
            return c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY)
        d = getattr(candidate.row, "derivation", None)
        dig = next((str(f.source.digest) for f in (d.item, d.project, d.kind, d.route) if f.source.digest is not None), None) if d is not None else None
        if dig is not None and dig in self._conflicting_digests:
            return c.Identity(c.SameItem.UNRESOLVED, c.Reason.CONTRADICTORY)
        if candidate.row in self._by_row_key:
            return self._by_row_key[candidate.row]
        if dig is not None and dig in self._by_digest:
            return self._by_digest[dig]
        return _direct_non_candidate_identity(self.modules, self.modules.kind.classify_row(c, request.row), self.modules.kind.classify_row(c, candidate.row), ScopeOptions())
