"""Pure shadow classification for numbering domain, kind, and validated shorthand."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import Enum
import re


_NUMERIC = re.compile(r"[1-9][0-9]*")
_CLEAN_RE = re.compile(r"[^A-Za-z0-9._#:-]+")
_CHANGE_REQUEST_ROUTES = frozenset(("pull", "pulls", "pull-requests", "merge_requests"))
_ISSUE_ROUTES = frozenset(("issues",))
_PROVEN_REPO_SOURCES = frozenset(("fetch", "live"))
_SAFE_DIAG_DIGEST = re.compile(r"(?:[0-9a-fA-F]{6,64}|idx:[0-9]{1,12}|d-?[A-Za-z0-9_-]{1,24})")
_DIAGNOSTIC_COMPONENTS = frozenset((
    "authority", "blockers", "cohort", "d1_preflight", "duplicate_digest",
    "edge_scope", "explicit_ref", "implementation", "item", "kind",
    "legacy_item_refs", "linked_issue", "live_links", "live_preflight", "local_id",
    "none", "numbering_domain", "path", "plan_ref_switch", "pr_target",
    "prefix", "project", "range", "repo_transfers", "repository",
    "review", "route", "shadow_observer", "shorthand", "unknown",
))
_DIAGNOSTIC_DECISIONS = frozenset((
    "distinct", "missing_project", "no_candidate", "outside_no_locality", "same",
    "unknown", "unresolved", "unresolved_contradictory", "unresolved_label_conflict",
    "unresolved_missing_proof", "unresolved_move", "unresolved_move_hold", "unresolved_refsw",
))
_DIAGNOSTIC_REASONS = frozenset((
    "already_identified_forge", "ambiguous_implementation", "ambiguous_move_hold", "ambiguous_plan_transfer",
    "ambiguous_review", "attestation_mismatch", "author_conflict", "base_mismatch", "branch_mismatch",
    "cap_decision", "conflicting_identity", "conflicting_slot_link", "contradictory", "contradictory_hold",
    "contradictory_move_evidence", "contradictory_ref", "different", "different_checkout", "different_item",
    "different_local_id", "different_ref", "disallowed_consumer", "distinct", "drift",
    "duplicate_digest_conflict", "duplicate_label", "duplicate_target", "empty", "exit_only", "harness_override",
    "independent_authority", "independent_local_namespaces", "independent_sibling", "initial_ungranted",
    "invalid", "invalid_binding", "invalid_owner_edge", "invalid_pr_target", "invalid_range", "invalid_ref",
    "invalid_repo", "invalid_target", "invalid_transfer_config", "label_conflict", "lineage_mismatch",
    "link_changed", "link_removed", "linked_issue_blocker", "linked_issue_unresolved", "live_required",
    "lossy_local_collision", "malformed_assets", "malformed_entry", "malformed_link", "malformed_map",
    "malformed_ref", "mismatch", "missing_binding", "missing_implementation", "missing_link", "missing_project",
    "missing_proof", "missing_range", "missing_review", "move_hold", "multiple_links", "no_candidate",
    "no_edge", "no_local_plan_scope", "no_matching_plan", "no_shared_witness", "not_forge_change", "not_live",
    "obligation", "ok", "outside_no_locality", "owner_edge_unresolved", "pin", "possible_blocker",
    "possible_spend_at_limit", "project_mismatch", "r25_two_remote_exception", "range_drift", "range_mismatch",
    "rangeless_denial_only", "refsw_collision", "repo_mismatch", "same", "same_path", "scope_digest_mismatch",
    "self_link", "shadow_error", "shadow_mismatch", "split_opposite_kinds", "stacked_child", "stale_file", "target_drift",
    "target_mismatch", "truncated_prefix_denial", "unknown", "unlike_labels_no_locality", "unrelated_projects",
    "unresolved_contradictory", "unresolved_label_conflict", "unresolved_missing_proof", "unresolved_move_hold",
    "unvalidated_output", "unverified_ref", "unverified_remote", "unverified_target", "verified",
    "verified_linked_issue", "verified_owner_edge", "verified_plan_binding", "verified_transfer", "wrong_project",
))
_DIAGNOSTIC_READERS = frozenset((
    "attempt", "attempt_rows", "attestation", "author", "binding", "cap", "cap-update",
    "cap_decide", "cap_update", "checkout", "checkout_identity", "containment",
    "count_view", "dispatch", "dispatch_hold", "escalation", "exception",
    "finding_total", "gate_core", "kind", "land-check", "land_check",
    "landing_adapter", "landing_followups", "landing_once", "landing_preflight",
    "landing_recovery", "landing_repo_identity", "landing_rows", "launch",
    "legacy_item_refs", "linked_issue", "linked_issue_recheck", "matrix",
    "merge_review", "moved", "one_call_evidence", "owner_legacy_ref",
    "peers", "permission_view", "plan_ref_switch", "queue_receipt",
    "range_evidence", "repo_transfers", "review-cap", "review-round",
    "review_cap", "review_reporting", "review_round", "rounds", "scope",
    "scope_boundary", "select", "selected-review", "selection_history",
    "selection_receipts", "self-review", "unknown", "validate_new_round",
))


class NumberingDomain(str, Enum):
    SHARED = "shared"
    SPLIT = "split"
    UNKNOWN = "unknown"


class KindClass(str, Enum):
    PR = "pr"
    ISSUE = "issue"
    SHARED = "shared"
    SHORTHAND = "shorthand"
    OBSERVED_ROUTE = "observed_route"
    LOCAL = "local"
    UNPROVEN = "unproven"


@dataclass(frozen=True, slots=True)
class KindFact:
    kind_class: KindClass
    domain: NumberingDomain
    canonical_project: str | None
    authority: str | None
    path: str | None
    item: str | None
    route: str | None = None
    route_kind: str | None = None
    shorthand_shape: str | None = None
    live_proof: bool = False
    position: int | None = None
    digest: str | None = None
    failed_component: str | None = None
    failure_code: object | None = None
    discovered_items: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ShadowDiagnostic:
    reader: str
    digest: str | None
    failed_component: str | None
    relation: str
    reason: str
    current: str | None = None
    shadow: str | None = None

    def __post_init__(self):
        if type(self.reader) is not str or self.reader not in _DIAGNOSTIC_READERS:
            raise ValueError("unsafe reader in ShadowDiagnostic")
        if self.digest is not None and (
            type(self.digest) is not str or len(self.digest) > 64
            or (self.digest != "redacted" and not _SAFE_DIAG_DIGEST.fullmatch(self.digest))
        ):
            raise ValueError("unsafe digest in ShadowDiagnostic")
        if self.failed_component is not None and (
            type(self.failed_component) is not str or self.failed_component not in _DIAGNOSTIC_COMPONENTS
        ):
            raise ValueError("unsafe failed_component in ShadowDiagnostic")
        if type(self.relation) is not str or self.relation not in _DIAGNOSTIC_DECISIONS:
            raise ValueError("unsafe relation in ShadowDiagnostic")
        if type(self.reason) is not str or self.reason not in _DIAGNOSTIC_REASONS:
            raise ValueError("unsafe reason in ShadowDiagnostic")
        if self.current is not None and (
            type(self.current) is not str or self.current not in _DIAGNOSTIC_DECISIONS
        ):
            raise ValueError("unsafe current in ShadowDiagnostic")
        if self.shadow is not None and (
            type(self.shadow) is not str or self.shadow not in _DIAGNOSTIC_DECISIONS
        ):
            raise ValueError("unsafe shadow in ShadowDiagnostic")

    @property
    def effective_shadow(self) -> str:
        return self.relation if self.shadow is None else self.shadow

    def to_dict(self) -> dict[str, str | None]:
        record: dict[str, str | None] = {
            "reader": self.reader,
            "digest": self.digest,
            "failed_component": self.failed_component,
            "relation": self.relation,
            "reason": self.reason,
            "shadow": self.effective_shadow,
        }
        if self.current is not None:
            record["current"] = self.current
        return record


@dataclass(frozen=True, slots=True)
class KindClassification:
    identity: object
    diagnostic: ShadowDiagnostic
    change_request_proven: bool
    bound_by_d1a: bool = False
    bound_by_explicit_ref: bool = False


def route_kind(route: str | None) -> str | None:
    """Map an explicit forge route segment to its semantic kind."""
    if not isinstance(route, str):
        return None
    lowered = route.lower()
    if lowered in _CHANGE_REQUEST_ROUTES:
        return "pr"
    if lowered in _ISSUE_ROUTES:
        return "issue"
    return None


def numbering_domain(authority: str | None, *, proven_domain: NumberingDomain | None = None) -> NumberingDomain:
    """Resolve numbering domain without inferring forge software from hostnames."""
    if isinstance(authority, str) and authority.lower() == "github.com":
        return NumberingDomain.SHARED
    if proven_domain in (NumberingDomain.SHARED, NumberingDomain.SPLIT):
        return proven_domain
    return NumberingDomain.UNKNOWN


def _clean_spelling(value: str) -> str:
    return _CLEAN_RE.sub("-", value.strip()).strip("-")[:64] or "item"


def _canonical_project(project: str | None, aliases: Mapping[str, str] | None) -> str | None:
    if not isinstance(project, str) or not project.strip():
        return None
    if not aliases:
        return project
    seen, current = set(), project
    while current in aliases and current not in seen:
        seen.add(current)
        nxt = aliases[current]
        if not isinstance(nxt, str) or not nxt.strip():
            break
        current = nxt
    return current


def _source_meta(derivation) -> tuple[int | None, str | None]:
    for field in (derivation.item, derivation.project, derivation.kind, derivation.route):
        src = field.source
        if src.position is not None or src.digest is not None:
            return src.position, str(src.digest) if src.digest is not None else None
    return None, None


def _normalize_spelling_host(text: str) -> str:
    head, sep, rest = text.partition("/")
    return f"{head.lower()}/{rest}" if sep else text


def _matches_shorthand_spellings(row, authority: str, path: str, item: str, *, stored: bool) -> bool:
    spellings = [key[9:] for key in row.keys if key.startswith("spelling:")]
    if not spellings:
        return False
    repo = f"{authority}/{path}"
    fold = str.lower if authority == "github.com" else _normalize_spelling_host
    exact = {fold(f"{repo}#{item}"), fold(f"{repo}.git#{item}"), fold(f"{path}#{item}")}
    cleaned = {
        fold(proj)
        for base in (f"{repo}#{item}", f"{repo}.git#{item}", f"{path}#{item}")
        if len(proj := _clean_spelling(base)) < 64
    }
    if stored:
        return all(fold(value) in (exact | cleaned) for value in spellings)
    return any(fold(value) in exact for value in spellings) and all(fold(value) in (exact | cleaned) for value in spellings)


def _has_hash_provenance(row, authority: str, path: str, item: str) -> bool:
    shapes = {w.source.shape for w in row.derivation.witnesses}
    has_input_hash, has_legacy_hash = "input.hash" in shapes, "legacy.hash" in shapes
    if not (has_input_hash or has_legacy_hash):
        return False
    forbidden = ("web", "flattened", "candidate", "transport", "pr", "short", "local")
    if any(shape.endswith("." + bad) for shape in shapes for bad in forbidden):
        return False
    return _matches_shorthand_spellings(row, authority, path, item, stored=has_legacy_hash and not has_input_hash)


def _is_native_issue_provenance(row, authority: str, path: str, item: str) -> bool:
    shapes = {w.source.shape for w in row.derivation.witnesses}
    if any(shape.endswith(".short") for shape in shapes):
        return True
    if not any(shape.endswith(".hash") for shape in shapes):
        return False
    spellings = [key[9:] for key in row.keys if key.startswith("spelling:")]
    if not spellings:
        return False
    repo_prefix = f"{authority}/{path}#{item}"
    cleaned_repo = _clean_spelling(repo_prefix)
    if any(_normalize_spelling_host(s) == repo_prefix or s == cleaned_repo for s in spellings):
        return False
    hostless = {f"{path}#{item}", _clean_spelling(f"{path}#{item}")}
    return all(s in hostless for s in spellings)


def _failed_component(c, derivation) -> tuple[str, object]:
    for name, field in (
        ("project", derivation.project), ("authority", derivation.authority), ("path", derivation.path),
        ("item", derivation.item), ("route", derivation.route), ("kind", derivation.kind),
    ):
        if isinstance(field, c.Failed) and field.code is not c.DerivationFailure.INAPPLICABLE:
            return name, field.code
    return "kind", c.DerivationFailure.UNVERIFIED


def _unproven(
    domain, project, authority, path, item, position, digest, component, code, *,
    route=None, rkind=None, discovered_items=(),
) -> KindFact:
    return KindFact(
        KindClass.UNPROVEN, domain, project, authority, path, item, route=route, route_kind=rkind,
        position=position, digest=digest, failed_component=component, failure_code=code,
        discovered_items=discovered_items,
    )


def _discovered_items(row, item: str | None) -> tuple[str, ...]:
    found = [key[5:] for key in row.keys if key.startswith("item:") and key[5:]]
    if item is not None and item not in found:
        found.append(item)
    return tuple(sorted(set(found)))


def classify_row(
    c,
    row,
    *,
    aliases: Mapping[str, str] | None = None,
    proven_domain: NumberingDomain | None = None,
    native_issue_syntax: bool = False,
) -> KindFact:
    """Classify a single derived Row into a typed kind/shorthand domain fact."""
    d = row.derivation
    position, digest = _source_meta(d)
    project = _canonical_project(str(d.project.value), aliases) if isinstance(d.project, c.Valid) else None
    fail = c.DerivationFailure

    if isinstance(d.kind, c.Valid) and str(d.kind.value) == "local" and d.complete:
        local_item = str(d.item.value)
        return KindFact(KindClass.LOCAL, NumberingDomain.UNKNOWN, project, None, None, local_item,
                        position=position, digest=digest, discovered_items=_discovered_items(row, local_item))

    authority = str(d.authority.value) if isinstance(d.authority, c.Valid) else None
    path = str(d.path.value) if isinstance(d.path, c.Valid) else None
    item = str(d.item.value) if isinstance(d.item, c.Valid) else None
    items = _discovered_items(row, item)
    domain = numbering_domain(authority, proven_domain=proven_domain)
    obs_route = str(d.route.value) if isinstance(d.route, c.Valid) else None
    obs_route_kind = route_kind(obs_route) if obs_route is not None else None

    if authority == "github.com" and proven_domain is NumberingDomain.SPLIT:
        return _unproven(domain, project, authority, path, item, position, digest, "numbering_domain", fail.CONTRADICTORY,
                         route=obs_route, rkind=obs_route_kind, discovered_items=items)
    if isinstance(d.project, c.Failed):
        return _unproven(domain, None, authority, path, item, position, digest, "project", d.project.code,
                         route=obs_route, rkind=obs_route_kind, discovered_items=items)
    for comp_name, field in (("authority", d.authority), ("path", d.path), ("item", d.item)):
        if isinstance(field, c.Failed):
            return _unproven(domain, project, authority, path, item, position, digest, comp_name, field.code,
                             route=obs_route, rkind=obs_route_kind, discovered_items=items)
    if not _NUMERIC.fullmatch(item):
        return _unproven(domain, project, authority, path, item, position, digest, "item", fail.UNVERIFIED,
                         route=obs_route, rkind=obs_route_kind, discovered_items=items)
    if isinstance(d.route, c.Failed) and d.route.code is not fail.MISSING:
        return _unproven(domain, project, authority, path, item, position, digest, "route", d.route.code,
                         route=obs_route, rkind=obs_route_kind, discovered_items=items)
    if isinstance(d.kind, c.Failed) and d.kind.code is not fail.UNVERIFIED:
        return _unproven(domain, project, authority, path, item, position, digest, "kind", d.kind.code,
                         route=obs_route, rkind=obs_route_kind, discovered_items=items)

    if obs_route is not None and obs_route_kind is None:
        return _unproven(domain, project, authority, path, item, position, digest, "route", fail.MALFORMED,
                         route=obs_route, rkind=None, discovered_items=items)

    if isinstance(d.kind, c.Valid):
        kind_val, live = str(d.kind.value), str(d.kind.source.shape) == "live"
        if obs_route_kind is not None and obs_route_kind != kind_val:
            return _unproven(domain, project, authority, path, item, position, digest, "route", fail.CONTRADICTORY,
                             route=obs_route, rkind=obs_route_kind, discovered_items=items)
        if obs_route_kind == "pr" or (live and kind_val == "pr"):
            return KindFact(KindClass.PR, domain, project, authority, path, item, obs_route, "pr",
                            live_proof=live, position=position, digest=digest, discovered_items=items)
        if obs_route_kind == "issue":
            return KindFact(KindClass.ISSUE, domain, project, authority, path, item, obs_route, "issue",
                            live_proof=live, position=position, digest=digest, discovered_items=items)
        if domain is NumberingDomain.SHARED:
            return KindFact(KindClass.SHARED, domain, project, authority, path, item,
                            live_proof=live, position=position, digest=digest, discovered_items=items)
        if kind_val in ("pr", "issue"):
            kcls = KindClass.PR if kind_val == "pr" else KindClass.ISSUE
            return KindFact(kcls, domain, project, authority, path, item, obs_route, kind_val,
                            live_proof=live, position=position, digest=digest, discovered_items=items)

    if obs_route is not None:
        return KindFact(KindClass.OBSERVED_ROUTE, domain, project, authority, path, item, obs_route, obs_route_kind,
                        position=position, digest=digest, failed_component="kind", failure_code=fail.UNVERIFIED,
                        discovered_items=items)

    repo_proven = (str(d.authority.source.shape) in _PROVEN_REPO_SOURCES
                   and str(d.path.source.shape) in _PROVEN_REPO_SOURCES)
    if native_issue_syntax and repo_proven and domain is NumberingDomain.SPLIT and _is_native_issue_provenance(row, authority, path, item):
        return KindFact(KindClass.ISSUE, domain, project, authority, path, item, route_kind="issue",
                        position=position, digest=digest, discovered_items=items)

    no_kind_hint = isinstance(d.kind, c.Failed) and d.kind.safe_hint is None
    if repo_proven and no_kind_hint and _has_hash_provenance(row, authority, path, item):
        return KindFact(KindClass.SHORTHAND, domain, project, authority, path, item,
                        shorthand_shape=f"hash:{authority}/{path}#{item}", position=position, digest=digest,
                        discovered_items=items)

    comp = "shorthand" if repo_proven else _failed_component(c, d)[0]
    return _unproven(domain, project, authority, path, item, position, digest, comp, fail.UNVERIFIED,
                     route=obs_route, rkind=obs_route_kind, discovered_items=items)


def check_cohort_contradictions(c, facts: Sequence[KindFact], *, domain: NumberingDomain) -> tuple[bool, str | None]:
    """Inspect a whole cohort before granting shorthand or D1(a)."""
    fail = c.DerivationFailure
    observed_kinds = set()
    for fact in facts:
        if fact.failure_code in (fail.CONTRADICTORY, fail.AMBIGUOUS):
            return False, "cohort"
        if fact.failure_code is fail.MALFORMED and fact.authority is not None and fact.path is not None:
            return False, "cohort"
        if fact.route_kind in ("pr", "issue"):
            observed_kinds.add(fact.route_kind)
    if domain is not NumberingDomain.SHARED and {"pr", "issue"} <= observed_kinds:
        return False, "cohort"
    return True, None


def _is_safe_diag_digest(value: object) -> bool:
    return type(value) is str and len(value) <= 64 and (
        value == "redacted" or bool(_SAFE_DIAG_DIGEST.fullmatch(value))
    )


def _make_result(c, *, reader, digest, relation, reason, failed_component=None, cr=False, d1a=False, ref=False, current=None):
    reason_text = "label_conflict" if isinstance(reason, c.LabelConflict) else reason.name.lower()
    safe_digest = None if digest in (None, "") else (digest if _is_safe_diag_digest(digest) else "redacted")
    safe_reader = reader if (type(reader) is str and reader in _DIAGNOSTIC_READERS) else "unknown"
    safe_current = None if current is None else (current if (type(current) is str and current in _DIAGNOSTIC_DECISIONS) else "unknown")
    diag = ShadowDiagnostic(safe_reader, safe_digest, failed_component, relation.value, reason_text, current=safe_current, shadow=relation.value)
    return KindClassification(c.Identity(relation, reason), diag, cr, bound_by_d1a=d1a, bound_by_explicit_ref=ref)


def _apply_witness(c, req: KindFact, d1a, explicit_ref, *, proven_domain):
    bad_codes = (c.DerivationFailure.CONTRADICTORY, c.DerivationFailure.MALFORMED, c.DerivationFailure.AMBIGUOUS)
    if d1a is not None and explicit_ref is not None:
        if not explicit_ref.valid and explicit_ref.reason_code in ("contradictory_ref", "malformed_ref"):
            return None, c.Reason.CONTRADICTORY, explicit_ref.failed_component or "explicit_ref", False
        if (d1a.valid and explicit_ref.valid
                and (d1a.authority, d1a.path, d1a.item) != (explicit_ref.authority, explicit_ref.path, explicit_ref.item)):
            return None, c.Reason.CONTRADICTORY, "explicit_ref", False
    for witness, is_live, default_comp in ((d1a, True, "d1_preflight"), (explicit_ref, False, "explicit_ref")):
        if witness is None:
            continue
        if not witness.valid:
            reason = c.Reason.CONTRADICTORY if witness.reason_code == "contradictory_ref" else c.Reason.MISSING_PROOF
            return None, reason, witness.failed_component or default_comp, False
        if req.failure_code in bad_codes:
            return None, c.Reason.CONTRADICTORY, req.failed_component or "route", False
        if req.route_kind == "issue":
            return None, c.Reason.CONTRADICTORY, "route", False
        if ((req.authority is not None and req.authority != witness.authority)
                or (req.path is not None and req.path != witness.path)
                or (req.item is not None and req.item != witness.item)):
            return None, c.Reason.CONTRADICTORY, default_comp, False
        if req.canonical_project is None:
            return None, c.Reason.MISSING_PROJECT, "project", False
        domain = numbering_domain(witness.authority, proven_domain=proven_domain)
        route = req.route if is_live else witness.route
        pos = witness.position if (is_live and witness.position is not None) else req.position
        upgraded = KindFact(KindClass.PR, domain, req.canonical_project, witness.authority, witness.path, witness.item,
                            route=route, route_kind="pr", live_proof=is_live, position=pos, digest=req.digest,
                            discovered_items=(witness.item,))
        return upgraded, None, None, is_live
    return req, None, None, False


def _same_cohort(fact: KindFact, project: str, authority: str, path: str, item: str) -> bool:
    return (fact.canonical_project, fact.authority, fact.path, fact.item) == (project, authority, path, item)


def _cohort_candidate(
    fact: KindFact, project: str, authority: str, path: str, item: str, *, independent_repositories: bool = False,
) -> bool:
    if fact.canonical_project is None:
        if fact.authority != authority or fact.path != path:
            return False
    elif fact.canonical_project != project:
        return False
    if fact.item is not None:
        if fact.item != item:
            return False
    elif item not in fact.discovered_items:
        return False
    if fact.authority is not None and fact.authority != authority:
        return False
    if fact.path is not None and fact.path != path and independent_repositories:
        return False
    return True


def _classify_non_forge(c, req: KindFact, cand: KindFact, out, cr: bool):
    S, R, fail = c.SameItem, c.Reason, c.DerivationFailure
    if req.kind_class is KindClass.UNPROVEN or cand.kind_class is KindClass.UNPROVEN:
        failed = req if req.kind_class is KindClass.UNPROVEN else cand
        reason = R.CONTRADICTORY if failed.failure_code is fail.CONTRADICTORY else R.MISSING_PROOF
        return out(S.UNRESOLVED, reason, failed.failed_component or "kind", cr=cr)
    if req.kind_class is KindClass.LOCAL or cand.kind_class is KindClass.LOCAL:
        if req.kind_class is KindClass.LOCAL and cand.kind_class is KindClass.LOCAL:
            if req.canonical_project != cand.canonical_project:
                return out(S.UNRESOLVED, c.LabelConflict(req.canonical_project, cand.canonical_project), "project")
            return out(S.SAME, R.VERIFIED) if req.item == cand.item else out(S.DISTINCT, R.DIFFERENT)
        return out(S.DISTINCT, R.DIFFERENT, cr=cr) if req.item != cand.item else out(S.UNRESOLVED, R.MISSING_PROOF, "kind", cr=cr)
    if req.kind_class is KindClass.OBSERVED_ROUTE or cand.kind_class is KindClass.OBSERVED_ROUTE:
        same_coords = _same_cohort(cand, req.canonical_project, req.authority, req.path, req.item)
        opposing = same_coords and {req.route_kind, cand.route_kind} == {"pr", "issue"}
        return out(S.UNRESOLVED, R.CONTRADICTORY if opposing else R.MISSING_PROOF, "route" if opposing else "kind", cr=cr)
    return None


def _classify_same_target(c, req: KindFact, cand: KindFact, *, domain, cohort_ok, cohort_comp, used_d1a, used_ref, out, cr):
    S, R = c.SameItem, c.Reason
    if domain is NumberingDomain.SHARED:
        if not cohort_ok:
            return out(S.UNRESOLVED, R.CONTRADICTORY, cohort_comp, cr=cr)
        precedes = req.position is not None and cand.position is not None and cand.position < req.position
        return out(S.SAME, R.VERIFIED, cr=cr, bound_d1a=used_d1a and precedes and cand.kind_class is KindClass.SHORTHAND,
                   bound_ref=used_ref)
    if req.kind_class is KindClass.PR and cand.kind_class is KindClass.PR:
        return out(S.SAME, R.VERIFIED, cr=True, bound_ref=used_ref)
    if req.kind_class is KindClass.ISSUE and cand.kind_class is KindClass.ISSUE:
        return out(S.SAME, R.VERIFIED, cr=False)
    if {req.kind_class, cand.kind_class} == {KindClass.PR, KindClass.ISSUE}:
        return out(S.DISTINCT, R.DIFFERENT, cr=cr) if domain is NumberingDomain.SPLIT else out(S.UNRESOLVED, R.MISSING_PROOF, "numbering_domain", cr=cr)
    if not cohort_ok:
        return out(S.UNRESOLVED, R.CONTRADICTORY, cohort_comp, cr=cr)
    if req.kind_class is KindClass.SHORTHAND and cand.kind_class is KindClass.SHORTHAND:
        if req.shorthand_shape and req.shorthand_shape == cand.shorthand_shape:
            return out(S.SAME, R.VERIFIED, cr=False)
        return out(S.UNRESOLVED, R.MISSING_PROOF, "shorthand", cr=False)
    if used_d1a and req.kind_class is KindClass.PR and cand.kind_class is KindClass.SHORTHAND:
        if req.position is None or cand.position is None or cand.position >= req.position:
            return out(S.UNRESOLVED, R.MISSING_PROOF, "d1_preflight", cr=True)
        return out(S.SAME, R.VERIFIED, cr=True, bound_d1a=True)
    return out(S.UNRESOLVED, R.MISSING_PROOF, "kind", cr=cr)


def classify_pair(
    c,
    request,
    candidate,
    *,
    reader: str = "kind",
    cohort: Sequence = (),
    aliases: Mapping[str, str] | None = None,
    proven_domain: NumberingDomain | None = None,
    d1a=None,
    explicit_ref=None,
    native_issue_syntax_request: bool = False,
    native_issue_syntax_candidate: bool = False,
    independent_repositories: bool = False,
    current: str | None = None,
) -> KindClassification:
    """Classify request vs candidate under kind, validated shorthand, and D1(a) shadow rules."""
    req = classify_row(c, request, aliases=aliases, proven_domain=proven_domain, native_issue_syntax=native_issue_syntax_request)
    cand = classify_row(c, candidate, aliases=aliases, proven_domain=proven_domain, native_issue_syntax=native_issue_syntax_candidate)
    digest, S, R = cand.digest, c.SameItem, c.Reason

    def out(rel, reason, comp=None, *, cr=False, bound_d1a=False, bound_ref=False):
        return _make_result(c, reader=reader, digest=digest, relation=rel, reason=reason,
                            failed_component=comp, cr=cr, d1a=bound_d1a, ref=bound_ref, current=current)

    upgraded_req, err, err_comp, used_d1a = _apply_witness(c, req, d1a, explicit_ref, proven_domain=proven_domain)
    if err is not None:
        return out(S.UNRESOLVED, err, err_comp)
    req = upgraded_req
    used_ref = explicit_ref is not None and explicit_ref.valid and not used_d1a
    cr = req.kind_class is KindClass.PR

    if req.canonical_project is None:
        return out(S.UNRESOLVED, R.MISSING_PROJECT, "project", cr=cr)
    if cand.canonical_project is None:
        return out(S.UNRESOLVED, R.MISSING_PROOF, "project", cr=cr)
    if early := _classify_non_forge(c, req, cand, out, cr):
        return early
    if req.item != cand.item or req.authority != cand.authority:
        return out(S.DISTINCT, R.DIFFERENT, cr=cr)
    if req.path != cand.path:
        return out(S.DISTINCT, R.DIFFERENT, cr=cr) if independent_repositories else out(S.UNRESOLVED, R.MISSING_PROOF, "path", cr=cr)
    if req.canonical_project != cand.canonical_project:
        return out(S.UNRESOLVED, c.LabelConflict(req.canonical_project, cand.canonical_project), "project", cr=cr)

    domain = numbering_domain(req.authority, proven_domain=proven_domain)
    cohort_facts = [req, cand]
    for member in cohort:
        classified = member if isinstance(member, KindFact) else classify_row(c, member, aliases=aliases, proven_domain=proven_domain)
        if _cohort_candidate(
            classified, req.canonical_project, req.authority, req.path, req.item,
            independent_repositories=independent_repositories,
        ):
            cohort_facts.append(classified)
    cohort_ok, cohort_comp = check_cohort_contradictions(c, cohort_facts, domain=domain)
    return _classify_same_target(
        c, req, cand, domain=domain, cohort_ok=cohort_ok, cohort_comp=cohort_comp,
        used_d1a=used_d1a, used_ref=used_ref, out=out, cr=cr,
    )
