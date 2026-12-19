"""Pure immutable shadow Scope snapshot projection and IdentityBoundary."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import Enum
import re
from types import MappingProxyType


_DIGITS = re.compile(r"[0-9]+")
_CLEAN_RE = re.compile(r"[^A-Za-z0-9._#:-]+")
_PROVEN_REPO_SOURCES = frozenset(("fetch", "live"))


class ScopeOutcome(str, Enum):
    NO_CANDIDATE = "no_candidate"
    OUTSIDE_NO_LOCALITY = "outside_no_locality"
    DISTINCT = "distinct"
    UNRESOLVED_MISSING_PROJECT = "unresolved_missing_project"
    UNRESOLVED_LABEL_CONFLICT = "unresolved_label_conflict"
    UNRESOLVED_MOVE = "unresolved_move"
    SAME = "same"
    UNRESOLVED_CONTRADICTORY = "unresolved_contradictory"
    UNRESOLVED_MISSING_PROOF = "unresolved_missing_proof"


@dataclass(frozen=True, slots=True)
class ScopeRequest:
    """Derived request facts entering the single Scope snapshot projection."""

    row: object
    raw_ref: str | None = None
    position: int | None = None
    digest: str | None = None
    checkout_identity: str | None = None
    subject_id: str | None = None
    native_issue_syntax: bool = False
    operation: str = "review"
    effective_fetch_remotes: tuple[str, ...] = ()
    authoritative_projects: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ScopeEntry:
    """One original decision-stream row with preserved source position and digest."""

    row: object
    position: int
    digest: str
    event: str = "review-round"
    run_id: str | None = None
    worker_run: str | None = None
    amendment_of: str | None = None
    attempt_key: str | None = None
    parent_digest: str | None = None
    parent_conflict: bool = False
    base: str | None = None
    head: str | None = None
    commits: tuple[str, ...] = ()
    checkout_identity: str | None = None
    lineage_verified: bool = False
    patch_id: str | None = None
    preserved_from: str | None = None
    cap_decision: str | None = None
    result: str | None = None
    eligible_review: bool = False
    is_blocking: bool = False
    has_pin: bool = False
    has_author_conflict: bool = False
    has_disappearing_obligation: bool = False
    is_foreign_clean: bool = False
    legacy_scoped_hit: bool = False
    raw_ref: str | None = None
    subject_id: str | None = None
    native_issue_syntax: bool = False
    current_decision: str | None = None


@dataclass(frozen=True, slots=True)
class ScopeOptions:
    """Pre-gathered pure policy, 3a, 3b, and 3c inputs for a single Scope projection."""

    reader: str = "scope"
    aliases: tuple[tuple[str, str], ...] = ()
    proven_domain: object | None = None
    d1a: object | None = None
    explicit_ref: object | None = None
    locality_evidence: object | None = None
    transfers: object | None = None
    common_commits_by_digest: Mapping[str, bool] = MappingProxyType({})
    ambiguous_move_digests: frozenset[str] = frozenset()
    legacy_owner_matches: Mapping[str, object] = MappingProxyType({})
    plan_refsw: object | None = None
    plan_scope_digests: frozenset[str] = frozenset()
    linked_issue: object | None = None
    linked_issue_matches: Mapping[str, object] = MappingProxyType({})
    manual_resolution: object | None = None
    spend_limit: int = 2
    round_counting: str = "patch"
    independent_local_namespaces: frozenset[tuple[str, str]] = frozenset()


@dataclass(frozen=True, slots=True)
class RowClassification:
    """Immutable direct request-to-row comparison result inside Scope."""

    entry: ScopeEntry
    outcome: ScopeOutcome
    identity: object
    is_candidate: bool
    failed_component: str | None = None
    denial_only: bool = False
    is_move_hold: bool = False
    used_r25_exception: bool = False
    verified_transfer: bool = False
    moves_cap_spend: bool = True
    change_request_proven: bool = False
    bound_by_d1a: bool = False
    bound_by_explicit_ref: bool = False
    prefix_denial_only: bool = False
    edge_kind: str | None = None
    reason_detail: str = ""
    move_decision: object | None = None
    locality: object | None = None


@dataclass(frozen=True, slots=True)
class ScopeSnapshot:
    """Single immutable ordered projection over a consistent decision stream."""

    request: ScopeRequest
    effective_request_project: str | None
    resolved_by_h4: bool
    classifications: tuple[RowClassification, ...]
    by_digest: Mapping[str, RowClassification]
    count_view: object | None
    permission_view: object | None
    mismatches: tuple[object, ...]
    boundary: object


class ScopeBoundary:
    """IdentityBoundary backed by one immutable ScopeSnapshot (no re-derivation or closure)."""

    __slots__ = ("_c", "_request_key", "_by_row_key", "_by_digest")

    def __init__(self, c, request_row, classifications: Sequence[RowClassification]):
        self._c = c
        self._request_key = (request_row.project, request_row.keys, request_row.derivation)
        unresolved = c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF)
        by_row, by_digest = {}, {}
        for item in classifications:
            d = item.entry.digest
            by_digest[d] = unresolved if (d in by_digest and by_digest[d] != item.identity) else item.identity
            rkey = (item.entry.row.project, item.entry.row.keys, item.entry.row.derivation)
            by_row[rkey] = unresolved if (rkey in by_row and by_row[rkey] != item.identity) else item.identity
        self._by_row_key = MappingProxyType(by_row)
        self._by_digest = MappingProxyType(by_digest)

    def same_item(self, request, candidate):
        rkey = (request.row.project, request.row.keys, request.row.derivation)
        if rkey != self._request_key:
            return self._c.Identity(self._c.SameItem.UNRESOLVED, self._c.Reason.MISSING_PROOF)
        cand_row = candidate.row
        digest = _row_digest(cand_row)
        if digest is not None and digest in self._by_digest:
            return self._by_digest[digest]
        ckey = (cand_row.project, cand_row.keys, cand_row.derivation)
        return self._by_row_key.get(ckey, self._c.Identity(self._c.SameItem.UNRESOLVED, self._c.Reason.MISSING_PROOF))


def _scope_valid_text(value) -> bool:
    return isinstance(value, str) and bool(value.strip()) and value.isprintable()


def _canonical_token(value: str) -> str:
    return (value.lstrip("0") or "0") if _DIGITS.fullmatch(value) else value


def _scope_clean_spelling(value: str) -> str:
    return _CLEAN_RE.sub("-", value.strip()).strip("-")[:64] or "item"


def _resolve_aliases(aliases: Sequence[tuple[str, str]] | Mapping[str, str] | None) -> Mapping[str, str]:
    if not aliases:
        return MappingProxyType({})
    raw, resolved = dict(aliases), {}
    for name in raw:
        if not _scope_valid_text(name):
            continue
        trail, current = [], name
        while current in raw and current not in trail and current not in resolved:
            nxt = raw[current]
            if not _scope_valid_text(nxt):
                break
            trail.append(current)
            current = nxt
        target = min(trail[trail.index(current):]) if current in trail else resolved.get(current, current)
        for member in trail:
            resolved[member] = target
    return MappingProxyType(resolved)


def _canon_project(project: str | None, alias_map: Mapping[str, str]) -> str | None:
    return alias_map.get(project, project) if _scope_valid_text(project) else None


def _row_digest(row) -> str | None:
    d = getattr(row, "derivation", None)
    if d is None:
        return None
    return next((str(f.source.digest) for f in (d.item, d.project, d.kind, d.route) if f.source.digest is not None), None)


def _extract_tokens(row) -> tuple[str, ...]:
    tokens = {_canonical_token(k[5:]) for k in row.keys if k.startswith("item:") and k[5:]}
    d = getattr(row, "derivation", None)
    if d is not None:
        if hasattr(d.item, "value"):
            tokens.add(_canonical_token(str(d.item.value)))
        elif getattr(d.item, "safe_hint", None):
            tokens.add(_canonical_token(str(d.item.safe_hint)))
    return tuple(sorted(t for t in tokens if _scope_valid_text(t) and t != "item"))


def _has_prefix_match(req_s: frozenset[str], req_p: frozenset[str],
                      cand_s: frozenset[str], cand_p: frozenset[str]) -> bool:
    return bool(req_p & cand_p) or any(s.startswith(p) for p in cand_p for s in req_s) or any(
        s.startswith(p) for p in req_p for s in cand_s
    )


def _is_plan_entry(entry: ScopeEntry, options: ScopeOptions) -> bool:
    if options.plan_refsw is None or not getattr(options.plan_refsw, "matched", False):
        return False
    scope = getattr(options.plan_refsw, "plan_scope", None)
    return entry.digest in options.plan_scope_digests or (scope is not None and getattr(scope, "scope_digest", None) == entry.digest)


def _is_linked_issue_blocker(entry: ScopeEntry, options: ScopeOptions) -> bool:
    return options.linked_issue is not None and entry.digest in getattr(options.linked_issue, "possible_blockers", ())


def _discover_entries(
    request: ScopeRequest,
    entries: Sequence[ScopeEntry],
    options: ScopeOptions,
    alias_map: Mapping[str, str],
) -> tuple[frozenset[str], frozenset[str]]:
    """Direct request-to-row discovery across full stream; never transitive closure of weak spellings."""
    req_tokens = frozenset(_extract_tokens(request.row))
    req_spellings = frozenset(k[9:] for k in request.row.keys if k.startswith("spelling:") and k[9:])
    req_prefixes = frozenset(k[7:] for k in request.row.keys if k.startswith("prefix:") and k[7:])
    scoped_rels = getattr(options.locality_evidence, "scoped_relations", frozenset()) if options.locality_evidence else frozenset()

    direct_hits, prefix_only = set(), set()
    by_digest = {entry.digest: entry for entry in entries}
    children_by_parent: dict[str, list[ScopeEntry]] = {}

    for entry in entries:
        if _scope_valid_text(entry.parent_digest):
            children_by_parent.setdefault(entry.parent_digest, []).append(entry)
        cand_tokens = frozenset(_extract_tokens(entry.row))
        cand_spellings = frozenset(k[9:] for k in entry.row.keys if k.startswith("spelling:") and k[9:])
        cand_prefixes = frozenset(k[7:] for k in entry.row.keys if k.startswith("prefix:") and k[7:])
        rel_hit = bool(
            _scope_valid_text(request.subject_id) and _scope_valid_text(entry.subject_id)
            and ((request.subject_id, entry.subject_id) in scoped_rels
                 or (entry.subject_id, request.subject_id) in scoped_rels)
        )
        edge_hit = (
            entry.digest in options.legacy_owner_matches or _is_plan_entry(entry, options)
            or entry.digest in options.linked_issue_matches or _is_linked_issue_blocker(entry, options) or rel_hit
        )
        if (req_tokens & cand_tokens) or (req_spellings & cand_spellings) or edge_hit:
            direct_hits.add(entry.digest)
        elif _has_prefix_match(req_spellings, req_prefixes, cand_spellings, cand_prefixes):
            direct_hits.add(entry.digest)
            prefix_only.add(entry.digest)

    vetoed = {
        parent_digest for parent_digest, children in children_by_parent.items()
        if any(child.parent_conflict for child in children)
        or len({p for child in children if (p := _canon_project(child.row.project, alias_map)) is not None}) > 1
    }
    discovered = set(direct_hits)
    for entry in entries:
        if entry.digest in discovered or entry.parent_conflict or not _scope_valid_text(entry.parent_digest):
            continue
        parent = by_digest.get(entry.parent_digest)
        if parent is not None and not parent.parent_conflict and parent.digest in direct_hits and parent.digest not in vetoed:
            discovered.add(entry.digest)
            if parent.digest in prefix_only:
                prefix_only.add(entry.digest)
    return frozenset(discovered), frozenset(prefix_only)


def _row_authority_path(c, row) -> tuple[str | None, str | None, bool]:
    d = row.derivation
    auth = str(d.authority.value) if isinstance(d.authority, c.Valid) else None
    path = str(d.path.value) if isinstance(d.path, c.Valid) else None
    proven = (isinstance(d.authority, c.Valid) and isinstance(d.path, c.Valid)
              and str(d.authority.source.shape) in _PROVEN_REPO_SOURCES and str(d.path.source.shape) in _PROVEN_REPO_SOURCES)
    return auth, path, proven


def _with_effective_project(c, row, project: str | None):
    d = row.derivation
    if project is None or (isinstance(d.project, c.Valid) and str(d.project.value) == project):
        return row
    src = c.Source("h4_manual", d.project.source.position, d.project.source.digest)
    fail = c.DerivationFailure
    # For an unnamed local key (all witnesses .local, single local ID, no route), project the H4 namespace.
    local_values = {str(w.value) for w in d.witnesses}
    is_local_missing_proj = (
        isinstance(d.project, c.Failed) and d.project.code is fail.MISSING
        and bool(d.witnesses) and all(str(w.source.shape).endswith(".local") for w in d.witnesses)
        and len(local_values) == 1
        and isinstance(d.route, c.Failed) and d.route.code is fail.MISSING
        and getattr(d.item, "safe_hint", None) == next(iter(local_values))
    )
    if is_local_missing_proj:
        local_id = next(iter(local_values))
        inapp = c.Failed(fail.INAPPLICABLE, src)
        return c.Row(project, row.keys, derivation=c.Derivation(
            c.Valid(project, src), c.Valid(project, src), inapp, inapp,
            c.Valid(local_id, src), c.Valid("local", src), d.route, d.witnesses,
        ))
    return c.Row(project, row.keys, derivation=c.Derivation(
        c.Valid(project, src), d.namespace, d.authority, d.path, d.item, d.kind, d.route, d.witnesses,
    ))


def _with_transferred_path(c, row, representative: str):
    """Project verified move endpoint onto a transient Row for 3a kind/cohort checks without mutating storage."""
    d = row.derivation
    host, _, rep_path = representative.partition("/")
    if not rep_path or not (isinstance(d.authority, c.Valid) and isinstance(d.path, c.Valid)):
        return row
    old_auth, old_path = str(d.authority.value), str(d.path.value)
    item = str(d.item.value) if isinstance(d.item, c.Valid) else None
    fold = str.lower if host == "github.com" else (lambda s: s)
    repl = (
        (f"{old_auth}/{old_path}#{item}", f"{host}/{rep_path}#{item}"),
        (f"{old_auth}/{old_path}.git#{item}", f"{host}/{rep_path}.git#{item}"),
        (f"{old_path}#{item}", f"{rep_path}#{item}"),
    ) if item is not None else ()
    new_keys = []
    for key in row.keys:
        mapped = key
        if key.startswith("spelling:") and repl:
            val = key[9:]
            for old_s, new_s in repl:
                if fold(val) == fold(old_s):
                    mapped = f"spelling:{new_s}"
                    break
                if val == _scope_clean_spelling(old_s):
                    proj = _scope_clean_spelling(new_s)
                    mapped = ("prefix:" if len(proj) == 64 else "spelling:") + proj
                    break
        new_keys.append(mapped)
    new_d = c.Derivation(d.project, d.namespace, c.Valid(host, d.authority.source),
                         c.Valid(rep_path, d.path.source), d.item, d.kind, d.route, d.witnesses)
    return c.Row(row.project, tuple(sorted(set(new_keys))), derivation=new_d)


def _resolve_h4_project(request: ScopeRequest, options: ScopeOptions, alias_map: Mapping[str, str]) -> tuple[str | None, bool]:
    d = request.row.derivation
    canon = _canon_project(str(d.project.value) if hasattr(d.project, "value") else None, alias_map)
    if canon is not None:
        return canon, False
    res = options.manual_resolution
    if res is not None and getattr(getattr(res, "status", None), "name", None) == "RESOLVED":
        resolved = _canon_project(getattr(res, "resolved_project", None), alias_map)
        if resolved is not None:
            return resolved, True
    return None, False


def _verified_projects_for_missing(request: ScopeRequest, options: ScopeOptions, locality_mod) -> tuple[str, ...]:
    ev = options.locality_evidence
    raw_auth = [*request.authoritative_projects, *(getattr(ev, "authoritative_projects", ()) if ev is not None else ())]
    auth_tuple = tuple(sorted({p for p in raw_auth if _scope_valid_text(p)}))
    if locality_mod is None:
        return auth_tuple
    hist = getattr(ev, "declared_repo_history", frozenset()) if ev is not None else frozenset()
    hist_only = frozenset(name for name in hist if name not in auth_tuple)
    return locality_mod.verified_project_candidates(auth_tuple, hist_only)


def _locality_witness_tokens(row, *, extra_prefixes: Sequence[str] = ()) -> tuple[str, ...]:
    return tuple(sorted(
        {*_extract_tokens(row), *(k for k in row.keys if k.startswith("spelling:") and k[9:]),
         *(f"prefix:{p}" for p in extra_prefixes)}
    ))


def _evaluate_locality_batch(c, request, req_canon, entries, discovered, prefix_only, options, locality_mod) -> Mapping[str, object]:
    if locality_mod is None or not discovered:
        return MappingProxyType({})
    ev = options.locality_evidence or locality_mod.LocalityEvidence(aliases=options.aliases)
    req_auth, req_path, req_proven = _row_authority_path(c, request.row)
    matched_prefs = tuple(sorted(prefix_only))
    req_input = locality_mod.RowLocalityInput(
        row_id=request.digest or "__request__", project=req_canon,
        item_tokens=_locality_witness_tokens(request.row, extra_prefixes=matched_prefs),
        authority=req_auth, repo_path=req_path, path_verified=req_proven,
        checkout_identity=request.checkout_identity, subject_id=request.subject_id,
    )
    cand_inputs, cand_indices = [], []
    for idx, entry in enumerate(entries):
        if entry.digest not in discovered:
            continue
        auth, path, proven = _row_authority_path(c, entry.row)
        cand_prefs = (entry.digest,) if entry.digest in prefix_only else ()
        cand_inputs.append(locality_mod.RowLocalityInput(
            row_id=entry.digest, project=entry.row.project,
            item_tokens=_locality_witness_tokens(entry.row, extra_prefixes=cand_prefs),
            authority=auth, repo_path=path, path_verified=proven, checkout_identity=entry.checkout_identity,
            commits=entry.commits, lineage_verified=entry.lineage_verified, attempt_key=entry.attempt_key,
            parent_row_id=entry.parent_digest, parent_conflict=entry.parent_conflict, subject_id=entry.subject_id,
        ))
        cand_indices.append(idx)
    return MappingProxyType(dict(zip(cand_indices, locality_mod.aggregate_locality(req_input, tuple(cand_inputs), ev))))


def _has_common_commits(entry: ScopeEntry, options: ScopeOptions) -> bool:
    if entry.digest in options.common_commits_by_digest:
        return bool(options.common_commits_by_digest[entry.digest])
    if entry.lineage_verified:
        return True
    ev = options.locality_evidence
    if ev is None or not entry.commits:
        return False
    pool = getattr(ev, "present_commits", frozenset()) | getattr(ev, "lineage_commits", frozenset())
    return any(commit.lower() in pool for commit in entry.commits if isinstance(commit, str))


def _is_forge_comparable(kind_mod, fact) -> bool:
    return fact.kind_class in (kind_mod.KindClass.PR, kind_mod.KindClass.ISSUE, kind_mod.KindClass.SHARED, kind_mod.KindClass.SHORTHAND)


def _evaluate_row_move(c, request, req_fact, entry, cand_fact, options, moves_mod, kind_mod):
    if moves_mod is None or None in (req_fact.authority, cand_fact.authority, req_fact.path, cand_fact.path):
        return None
    _, _, req_proven = _row_authority_path(c, request.row)
    _, _, cand_proven = _row_authority_path(c, entry.row)
    bad = (c.DerivationFailure.CONTRADICTORY, c.DerivationFailure.AMBIGUOUS, c.DerivationFailure.MALFORMED)
    req_ep = moves_mod.MoveEndpoint(
        req_fact.authority, req_fact.path, req_fact.item, req_fact.canonical_project,
        key_complete=_is_forge_comparable(kind_mod, req_fact), proven_endpoint=req_proven or req_fact.live_proof,
        contradictory=req_fact.failure_code in bad,
    )
    cand_ep = moves_mod.MoveEndpoint(
        cand_fact.authority, cand_fact.path, cand_fact.item, cand_fact.canonical_project,
        key_complete=_is_forge_comparable(kind_mod, cand_fact), proven_endpoint=cand_proven or cand_fact.live_proof,
        contradictory=cand_fact.failure_code in bad,
    )
    transfers = options.transfers if options.transfers is not None else moves_mod.TransferMapResult(True, (), ())
    remotes = request.effective_fetch_remotes or (getattr(options.locality_evidence, "checkout_identities", ()) if options.locality_evidence else ())
    return moves_mod.evaluate_move(req_ep, cand_ep, moves_mod.MoveContext(
        transfers=transfers, common_commits=_has_common_commits(entry, options), effective_fetch_remotes=remotes,
        contradictory_evidence=req_ep.contradictory or cand_ep.contradictory,
        ambiguous_endpoints=entry.digest in options.ambiguous_move_digests,
    ))


def _norm_comp(views_mod, comp: str | None) -> str | None:
    return views_mod.normalize_failed_component(comp) if views_mod is not None else comp


def _classify_edge_override(c, entry, req_canon, options, loc_result, views_mod) -> RowClassification | None:
    """Handle explicit scoped edges (3c) before ordinary key equality/separation."""
    S, R = c.SameItem, c.Reason
    if owner_match := options.legacy_owner_matches.get(entry.digest):
        if getattr(owner_match, "matched", False):
            return RowClassification(entry, ScopeOutcome.SAME, c.Identity(S.SAME, R.VERIFIED), True,
                                     edge_kind="owner_legacy_ref", reason_detail="verified_owner_edge", locality=loc_result)
        ident = getattr(owner_match, "identity", None)
        if ident is not None and ident.relation is S.UNRESOLVED:
            outcome = (ScopeOutcome.UNRESOLVED_CONTRADICTORY if ident.reason is R.CONTRADICTORY
                       else ScopeOutcome.UNRESOLVED_MISSING_PROJECT if ident.reason is R.MISSING_PROJECT
                       else ScopeOutcome.UNRESOLVED_MISSING_PROOF)
            comp = _norm_comp(views_mod, getattr(getattr(owner_match, "diagnostic", None), "failed_component", "edge"))
            return RowClassification(entry, outcome, ident, True, failed_component=comp, edge_kind="owner_legacy_ref",
                                     reason_detail=str(getattr(owner_match, "reason_code", "owner_edge_unresolved")), locality=loc_result)
    if _is_plan_entry(entry, options):
        plan_res = options.plan_refsw
        if getattr(plan_res, "binding_verified", False):
            return RowClassification(entry, ScopeOutcome.SAME, c.Identity(S.SAME, R.VERIFIED), True,
                                     edge_kind="plan_ref_switch", reason_detail="verified_plan_binding", locality=loc_result)
        plan_proj = getattr(getattr(plan_res, "plan_scope", None), "canonical_project", None) or entry.row.project or (req_canon or "plan")
        ident = getattr(plan_res, "identity", None) or c.Identity(S.UNRESOLVED, c.LabelConflict(req_canon or plan_proj, plan_proj))
        return RowClassification(entry, ScopeOutcome.UNRESOLVED_LABEL_CONFLICT, ident, True, failed_component="edge",
                                 denial_only=True, edge_kind="plan_ref_switch", reason_detail="plan_refsw_collision", locality=loc_result)
    if issue_match := options.linked_issue_matches.get(entry.digest):
        if getattr(issue_match, "matched", False):
            return RowClassification(entry, ScopeOutcome.SAME, c.Identity(S.SAME, R.VERIFIED), True, moves_cap_spend=False,
                                     edge_kind="linked_issue", reason_detail="verified_linked_issue", locality=loc_result)
        ident = getattr(issue_match, "identity", None)
        if ident is not None and ident.relation is S.UNRESOLVED:
            comp = _norm_comp(views_mod, getattr(getattr(issue_match, "diagnostic", None), "failed_component", "edge"))
            return RowClassification(entry, ScopeOutcome.UNRESOLVED_MISSING_PROOF, ident, True, failed_component=comp,
                                     denial_only=True, moves_cap_spend=False, edge_kind="linked_issue",
                                     reason_detail=str(getattr(issue_match, "reason_code", "linked_issue_unresolved")), locality=loc_result)
    if _is_linked_issue_blocker(entry, options):
        return RowClassification(entry, ScopeOutcome.UNRESOLVED_MISSING_PROOF, c.Identity(S.UNRESOLVED, R.MISSING_PROOF),
                                 True, failed_component="edge", denial_only=True, moves_cap_spend=False,
                                 edge_kind="linked_issue", reason_detail="linked_issue_possible_blocker", locality=loc_result)
    return None


def _classify_distinct_complete(c, req_fact, cand_fact, req_canon, cand_canon, entry, move_decision,
                                options, loc_result, kind_mod, moves_mod) -> RowClassification | None:
    """Steps 3 & 4 of Decision Order: complete comparable forge or local keys that prove distinctness."""
    dist_id = c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT)

    def mk(reason, *, r25=False, md=None):
        return RowClassification(entry, ScopeOutcome.DISTINCT, dist_id, True, used_r25_exception=r25,
                                 reason_detail=reason, move_decision=md, locality=loc_result)

    req_forge, cand_forge = _is_forge_comparable(kind_mod, req_fact), _is_forge_comparable(kind_mod, cand_fact)
    if req_forge and cand_forge:
        if req_fact.item != cand_fact.item or req_fact.authority != cand_fact.authority:
            return mk("different_forge_target")
        if req_fact.path != cand_fact.path and move_decision is not None:
            mo = moves_mod.MoveOutcome
            if move_decision.outcome is mo.R25_TWO_REMOTE_EXCEPTION:
                return mk("r25_two_remote_exception", r25=True, md=move_decision)
            if move_decision.outcome is mo.UNRELATED_PROJECTS and not (loc_result is not None and loc_result.local):
                return mk("independent_repositories", md=move_decision)
        domain = kind_mod.numbering_domain(req_fact.authority, proven_domain=options.proven_domain)
        same_or_moved = req_fact.path == cand_fact.path or (
            move_decision is not None and move_decision.outcome is moves_mod.MoveOutcome.VERIFIED_TRANSFER
        )
        if (domain is kind_mod.NumberingDomain.SPLIT and same_or_moved
                and {req_fact.kind_class, cand_fact.kind_class} == {kind_mod.KindClass.PR, kind_mod.KindClass.ISSUE}):
            return mk("split_opposite_kinds", md=move_decision)

    req_local, cand_local = req_fact.kind_class is kind_mod.KindClass.LOCAL, cand_fact.kind_class is kind_mod.KindClass.LOCAL
    if req_local and cand_local:
        lossy = req_fact.item != cand_fact.item and _scope_clean_spelling(req_fact.item) == _scope_clean_spelling(cand_fact.item)
        if req_fact.item != cand_fact.item and not lossy:
            return mk("different_local_id")
        pairs = options.independent_local_namespaces
        if req_canon and cand_canon and req_canon != cand_canon and ((req_canon, cand_canon) in pairs or (cand_canon, req_canon) in pairs):
            return mk("independent_local_namespaces")
    if ((req_local and cand_forge) or (req_forge and cand_local)) and req_fact.item != cand_fact.item:
        return mk("local_vs_forge_different_item")
    return None


def _classify_candidate(
    c, request, req_row, req_fact, req_canon, entry, cand_fact, cand_canon, *,
    prefix_only, loc_result, move_decision, cohort_rows, options, alias_map,
    kind_mod, locality_mod, moves_mod, views_mod,
) -> RowClassification:
    """Apply the normative 9-row Decision Order table for one discovered candidate."""
    S, R = c.SameItem, c.Reason
    if edge_res := _classify_edge_override(c, entry, req_canon, options, loc_result, views_mod):
        return edge_res

    if req_canon is not None and cand_canon is not None and req_canon != cand_canon and (loc_result is None or not loc_result.local):
        return RowClassification(entry, ScopeOutcome.OUTSIDE_NO_LOCALITY, c.Identity(S.DISTINCT, R.DIFFERENT), False,
                                 reason_detail="unlike_labels_no_locality", locality=loc_result)

    if not prefix_only and (dist := _classify_distinct_complete(
        c, req_fact, cand_fact, req_canon, cand_canon, entry, move_decision, options, loc_result, kind_mod, moves_mod,
    )):
        return dist

    if req_canon is None:
        verified = _verified_projects_for_missing(request, options, locality_mod)
        return RowClassification(entry, ScopeOutcome.UNRESOLVED_MISSING_PROJECT,
                                 c.Identity(S.UNRESOLVED, R.MISSING_PROJECT, verified), True,
                                 failed_component="project", reason_detail="missing_project", locality=loc_result)

    if cand_canon is not None and req_canon != cand_canon:
        deny_only = bool(loc_result and loc_result.deny_only)
        return RowClassification(entry, ScopeOutcome.UNRESOLVED_LABEL_CONFLICT,
                                 c.Identity(S.UNRESOLVED, c.LabelConflict(req_canon, cand_canon)), True,
                                 failed_component="locality" if deny_only else "project", denial_only=deny_only,
                                 reason_detail="label_conflict_with_locality", move_decision=move_decision, locality=loc_result)

    if move_decision is not None and moves_mod is not None:
        mo = moves_mod.MoveOutcome
        if move_decision.outcome in (mo.MOVE_HOLD, mo.AMBIGUOUS_MOVE_HOLD, mo.INVALID_TRANSFER_CONFIG, mo.CONTRADICTORY_HOLD):
            reason = R.CONTRADICTORY if move_decision.outcome is mo.CONTRADICTORY_HOLD else R.MISSING_PROOF
            return RowClassification(entry, ScopeOutcome.UNRESOLVED_MOVE, c.Identity(S.UNRESOLVED, reason), True,
                                     failed_component="move", is_move_hold=True, reason_detail=move_decision.reason,
                                     move_decision=move_decision, locality=loc_result)

    if prefix_only:
        return RowClassification(entry, ScopeOutcome.UNRESOLVED_MISSING_PROOF, c.Identity(S.UNRESOLVED, R.MISSING_PROOF),
                                 True, failed_component="item", denial_only=True, prefix_denial_only=True,
                                 reason_detail="truncated_prefix_denial_only", locality=loc_result)

    if req_fact.kind_class is kind_mod.KindClass.LOCAL and cand_fact.kind_class is kind_mod.KindClass.LOCAL and req_fact.item != cand_fact.item:
        return RowClassification(entry, ScopeOutcome.UNRESOLVED_MISSING_PROOF, c.Identity(S.UNRESOLVED, R.MISSING_PROOF),
                                 True, failed_component="item", reason_detail="lossy_local_collision", locality=loc_result)

    verified_transfer = bool(
        move_decision is not None and moves_mod is not None
        and move_decision.outcome is moves_mod.MoveOutcome.VERIFIED_TRANSFER and move_decision.representative
    )
    cand_for_kind = _with_transferred_path(c, entry.row, move_decision.representative) if verified_transfer else entry.row
    req_for_kind = _with_transferred_path(c, req_row, move_decision.representative) if verified_transfer else req_row

    kind_res = kind_mod.classify_pair(
        c, req_for_kind, cand_for_kind, reader=options.reader, cohort=cohort_rows, aliases=alias_map,
        proven_domain=options.proven_domain, d1a=options.d1a, explicit_ref=options.explicit_ref,
        native_issue_syntax_request=request.native_issue_syntax,
        native_issue_syntax_candidate=entry.native_issue_syntax, independent_repositories=False,
    )
    if kind_res.identity.relation is S.SAME:
        return RowClassification(
            entry, ScopeOutcome.SAME, kind_res.identity, True, verified_transfer=verified_transfer,
            change_request_proven=kind_res.change_request_proven, bound_by_d1a=kind_res.bound_by_d1a,
            bound_by_explicit_ref=kind_res.bound_by_explicit_ref,
            reason_detail="verified_transfer_same" if verified_transfer else "verified_same",
            move_decision=move_decision, locality=loc_result,
        )
    if kind_res.identity.relation is S.DISTINCT:
        return RowClassification(entry, ScopeOutcome.DISTINCT, kind_res.identity, True,
                                 reason_detail="distinct_by_kind", move_decision=move_decision, locality=loc_result)

    outcome = (ScopeOutcome.UNRESOLVED_CONTRADICTORY if kind_res.identity.reason is R.CONTRADICTORY
               else ScopeOutcome.UNRESOLVED_MISSING_PROOF)
    comp = _norm_comp(views_mod, kind_res.diagnostic.failed_component) or "unknown"
    return RowClassification(entry, outcome, kind_res.identity, True, failed_component=comp,
                             reason_detail=kind_res.diagnostic.reason, move_decision=move_decision, locality=loc_result)


def project_scope(
    c,
    request: ScopeRequest,
    entries: Sequence[ScopeEntry],
    *,
    kind_mod,
    locality_mod=None,
    moves_mod=None,
    views_mod=None,
    runs_mod=None,
    options: ScopeOptions | None = None,
) -> ScopeSnapshot:
    """Build one immutable Scope snapshot over a consistent ordered decision stream."""
    opts = options or ScopeOptions()
    alias_map = _resolve_aliases(opts.aliases)
    req_canon, resolved_by_h4 = _resolve_h4_project(request, opts, alias_map)
    req_row = _with_effective_project(c, request.row, req_canon) if resolved_by_h4 else request.row

    discovered, prefix_only = _discover_entries(request, entries, opts, alias_map)
    locality_by_idx = _evaluate_locality_batch(c, request, req_canon, entries, discovered, prefix_only, opts, locality_mod)

    req_fact = kind_mod.classify_row(
        c, req_row, aliases=alias_map, proven_domain=opts.proven_domain,
        native_issue_syntax=request.native_issue_syntax,
    )
    cand_facts, move_decisions, cohort_rows = {}, {}, []
    for idx, entry in enumerate(entries):
        if entry.digest not in discovered:
            continue
        cf = kind_mod.classify_row(
            c, entry.row, aliases=alias_map, proven_domain=opts.proven_domain,
            native_issue_syntax=entry.native_issue_syntax,
        )
        cand_facts[idx] = cf
        if md := _evaluate_row_move(c, request, req_fact, entry, cf, opts, moves_mod, kind_mod):
            move_decisions[idx] = md
        loc = locality_by_idx.get(idx)
        cand_canon = _canon_project(entry.row.project, alias_map)
        if req_canon is not None and cand_canon is not None and req_canon != cand_canon and (loc is None or not loc.local):
            continue
        cohort_row = entry.row
        if opts.transfers is not None and getattr(opts.transfers, "valid", False):
            auth, path, proven = _row_authority_path(c, entry.row)
            if proven and auth and path:
                rep = opts.transfers.canonical_endpoint(f"{auth}/{path}")
                if rep and rep != f"{auth}/{path}":
                    cohort_row = _with_transferred_path(c, entry.row, rep)
        cohort_rows.append(cohort_row)

    classifications, by_digest = [], {}
    for idx, entry in enumerate(entries):
        if entry.digest not in discovered:
            item = RowClassification(entry, ScopeOutcome.NO_CANDIDATE, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT),
                                     False, reason_detail="no_shared_witness")
        else:
            item = _classify_candidate(
                c, request, req_row, req_fact, req_canon, entry, cand_facts[idx],
                _canon_project(entry.row.project, alias_map), prefix_only=entry.digest in prefix_only,
                loc_result=locality_by_idx.get(idx), move_decision=move_decisions.get(idx),
                cohort_rows=cohort_rows, options=opts, alias_map=alias_map,
                kind_mod=kind_mod, locality_mod=locality_mod, moves_mod=moves_mod, views_mod=views_mod,
            )
        classifications.append(item)
        prev = by_digest.get(entry.digest)
        if prev is None:
            by_digest[entry.digest] = item
        elif prev.identity != item.identity or prev.outcome != item.outcome:
            by_digest[entry.digest] = RowClassification(
                prev.entry, ScopeOutcome.UNRESOLVED_MISSING_PROOF, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROOF),
                True, failed_component="unknown", reason_detail="duplicate_digest_conflict",
            )

    frozen = tuple(classifications)
    count_view = views_mod.build_count_view(
        c, frozen, spend_limit=opts.spend_limit, round_counting=opts.round_counting, options=opts, runs_mod=runs_mod,
    ) if views_mod is not None else None
    permission_view = views_mod.build_permission_view(c, frozen, count_view) if (views_mod is not None and count_view is not None) else None
    mismatches = views_mod.collect_mismatches(frozen, reader=opts.reader) if views_mod is not None else ()
    return ScopeSnapshot(
        request=request, effective_request_project=req_canon, resolved_by_h4=resolved_by_h4,
        classifications=frozen, by_digest=MappingProxyType(by_digest),
        count_view=count_view, permission_view=permission_view,
        mismatches=mismatches, boundary=ScopeBoundary(c, request.row, frozen),
    )
