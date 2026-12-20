"""Pure shadow CountView, PermissionView, and closed-template mismatch recording."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field


FAILED_COMPONENTS = frozenset((
    "authority", "blockers", "cohort", "d1_preflight", "duplicate_digest",
    "edge_scope", "explicit_ref", "implementation", "item", "kind",
    "legacy_item_refs", "linked_issue", "live_links", "live_preflight", "local_id",
    "none", "numbering_domain", "path", "plan_ref_switch", "pr_target",
    "prefix", "project", "range", "repo_transfers", "repository",
    "review", "route", "shadow_observer", "shorthand", "unknown",
))
MISMATCH_DECISIONS = frozenset((
    "distinct", "missing_project", "no_candidate", "outside_no_locality", "same",
    "unknown", "unresolved", "unresolved_contradictory", "unresolved_label_conflict",
    "unresolved_missing_proof", "unresolved_move", "unresolved_move_hold", "unresolved_refsw",
))
MISMATCH_REASONS = frozenset((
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
MISMATCH_READERS = frozenset((
    "attempt", "attempt_rows", "attestation", "author", "binding", "cap", "cap-update",
    "cap_decide", "cap_update", "checkout", "checkout_identity", "containment",
    "count_view", "dispatch", "dispatch_hold", "escalation", "exception",
    "finding_total", "gate_core", "kind", "land-check", "land_check",
    "landing_adapter", "landing_followups", "landing_once", "landing_preflight",
    "landing_recovery", "landing_repo_identity", "landing_rows", "launch",
    "legacy_item_refs", "linked_issue", "linked_issue_recheck", "matrix",
    "merge_review", "moved", "one_call_evidence", "orch_gate_identity_scope",
    "orch_gate_identity_views", "orch_identity_scope_io", "owner_legacy_ref",
    "peers", "permission_view", "plan_ref_switch", "queue_receipt",
    "range_evidence", "repo_transfers", "review-cap", "review-round",
    "review_cap", "review_reporting", "review_round", "rounds", "scope",
    "scope_boundary", "select", "selected-review", "selection_history",
    "selection_receipts", "self-review", "unknown", "validate_new_round",
))
_HEX_CHARS = frozenset("0123456789abcdefABCDEF")
_SUMMARY_FALLBACKS = frozenset(("unknown_diagnostic", "redacted"))
_MAX_SUMMARY_LEN = (
    len("current= shadow= component= reason=")
    + 2 * max(len(x) for x in MISMATCH_DECISIONS)
    + max(len(x) for x in FAILED_COMPONENTS)
    + max(len(x) for x in MISMATCH_REASONS)
)
_UNRESOLVED_OUTCOME_VALUES = frozenset((
    "missing_project",
    "unresolved_label_conflict",
    "unresolved_move_hold",
    "unresolved_contradictory",
    "unresolved_missing_proof",
))
_DISTINCT_EQUIV_OUTCOMES = frozenset(("distinct", "no_candidate", "outside_no_locality"))


def _is_safe_digest(value: object) -> bool:
    """Allow only 'redacted', 8..64-char ASCII hex SHAs, or 'idx:<1..12 ASCII digits>'."""
    if type(value) is not str or len(value) > 64:
        return False
    if value == "redacted":
        return True
    if value.startswith("idx:"):
        tail = value[4:]
        return 1 <= len(tail) <= 12 and tail.isascii() and tail.isdigit()
    return 8 <= len(value) <= 64 and all(ch in _HEX_CHARS for ch in value)


def _coerce_closed(value: object, allowed: frozenset[str], fallback: str) -> str:
    return value if (type(value) is str and value in allowed) else fallback


def format_mismatch_summary(
    current: str,
    shadow: str,
    failed_component: str | None,
    reason: str,
) -> str:
    """Build the closed deterministic mismatch summary from validated enum values."""
    comp = "none" if failed_component is None else failed_component
    if type(current) is not str or current not in MISMATCH_DECISIONS:
        raise ValueError("unsafe current in mismatch summary")
    if type(shadow) is not str or shadow not in MISMATCH_DECISIONS:
        raise ValueError("unsafe shadow in mismatch summary")
    if type(comp) is not str or comp not in FAILED_COMPONENTS:
        raise ValueError("unsafe failed_component in mismatch summary")
    if type(reason) is not str or reason not in MISMATCH_REASONS:
        raise ValueError("unsafe reason in mismatch summary")
    return f"current={current} shadow={shadow} component={comp} reason={reason}"


def is_safe_summary(text: object) -> bool:
    """O(1) exact closed-template check accepting zero free-form text."""
    if type(text) is not str or len(text) > _MAX_SUMMARY_LEN:
        return False
    parts = text.split(" ")
    if len(parts) != 4:
        return False
    return (
        parts[0].startswith("current=") and parts[0][8:] in MISMATCH_DECISIONS
        and parts[1].startswith("shadow=") and parts[1][7:] in MISMATCH_DECISIONS
        and parts[2].startswith("component=") and parts[2][10:] in FAILED_COMPONENTS
        and parts[3].startswith("reason=") and parts[3][7:] in MISMATCH_REASONS
    )


def sanitize_summary(text: object, *, fallback: str = "unknown_diagnostic") -> str:
    """Return text only if it matches the closed mismatch template; otherwise fail closed."""
    if is_safe_summary(text):
        return text
    return fallback if (type(fallback) is str and fallback in _SUMMARY_FALLBACKS) else "unknown_diagnostic"


def sanitize_diagnostic_fields(
    reader: object,
    digest: object,
    failed_component: object,
    decision: object,
    reason: object,
    *,
    current: object = None,
    shadow: object = None,
) -> tuple[str, str | None, str | None, str, str, str | None, str | None]:
    """Coerce ShadowDiagnostic fields onto the same closed enums and safe digest format as ShadowMismatch."""
    safe_reader = _coerce_closed(reader, MISMATCH_READERS, "unknown")
    safe_digest = None if digest in (None, "") else (digest if _is_safe_digest(digest) else "redacted")
    safe_comp = None if failed_component is None else _coerce_closed(failed_component, FAILED_COMPONENTS, "unknown")
    safe_dec = _coerce_closed(decision, MISMATCH_DECISIONS, "unknown")
    safe_reason = _coerce_closed(reason, MISMATCH_REASONS, "unknown")
    safe_cur = None if current is None else _coerce_closed(current, MISMATCH_DECISIONS, "unknown")
    safe_shd = None if shadow is None else _coerce_closed(shadow, MISMATCH_DECISIONS, "unknown")
    return safe_reader, safe_digest, safe_comp, safe_dec, safe_reason, safe_cur, safe_shd


def _outcome_value(item) -> str:
    outcome = getattr(item, "outcome", "")
    return outcome.value if hasattr(outcome, "value") else str(outcome)


def _shadow_decision_label(item) -> str:
    """Map ScopeItem outcome to the comparison label ('same', 'distinct', 'unresolved')."""
    val = _outcome_value(item)
    if val == "same":
        return "same"
    if val in _DISTINCT_EQUIV_OUTCOMES:
        return "distinct"
    return "unresolved"


@dataclass(frozen=True, slots=True)
class DedupSlot:
    """One deduplicated ledger-order review-round slot preserving amendment & run ancestry."""

    slot_index: int
    item: object
    latest_entry: object
    unresolved: bool
    is_ordinary: bool
    has_cap_decision: bool
    legacy_hit: bool
    run_key: str | None
    all_digests: tuple[str, ...]
    unresolved_digests: tuple[str, ...]
    same_digests: tuple[str, ...]
    patch_id: str | None
    preserved_from: str | None


@dataclass(frozen=True, slots=True)
class CountView:
    """Immutable spend and controlling-signal view derived from one ScopeSnapshot."""

    same_count: int
    lower_display_count: int
    legacy_scoped_count: int
    possible_spend: int
    spend_limit: int
    round_counting: str
    dedup_slots: tuple[DedupSlot, ...]
    same_digests: tuple[str, ...]
    possible_unresolved_digests: tuple[str, ...]
    unresolved_slot_digests: frozenset[str]
    controlling: bool
    controlling_reasons: tuple[str, ...]
    controlling_identities: tuple[object, ...]
    _snapshot: object = field(default=None, repr=False, compare=False)


@dataclass(frozen=True, slots=True)
class PermissionView:
    """Immutable authority view separating proven SAME from unresolved/denial-only evidence."""

    eligible_same: tuple[object, ...]
    blocking_unresolved: tuple[object, ...]
    denial_only: tuple[object, ...]
    controlling_ambiguities: tuple[object, ...]
    controlling_identities: tuple[object, ...]
    excluded_same_digests: frozenset[str]
    unresolved_slot_digests: frozenset[str]
    has_controlling_ambiguity: bool
    identity_clear: bool


@dataclass(frozen=True, slots=True)
class ShadowMismatch:
    """Closed-template mismatch record comparing active predicate vs shadow scope decision."""

    reader: str
    digest: str | None
    failed_component: str | None
    current: str
    shadow: str
    outcome: str
    reason: str
    summary: str

    def __post_init__(self):
        if type(self.reader) is not str or self.reader not in MISMATCH_READERS:
            raise ValueError("unsafe reader in ShadowMismatch")
        if self.digest is not None and not _is_safe_digest(self.digest):
            raise ValueError("unsafe digest in ShadowMismatch")
        if self.failed_component is not None and (
            type(self.failed_component) is not str or self.failed_component not in FAILED_COMPONENTS
        ):
            raise ValueError("unsafe failed_component in ShadowMismatch")
        for name, value in (("current", self.current), ("shadow", self.shadow), ("outcome", self.outcome)):
            if type(value) is not str or value not in MISMATCH_DECISIONS:
                raise ValueError(f"unsafe {name} in ShadowMismatch")
        if type(self.reason) is not str or self.reason not in MISMATCH_REASONS:
            raise ValueError("unsafe reason in ShadowMismatch")
        expected = format_mismatch_summary(self.current, self.shadow, self.failed_component, self.reason)
        if type(self.summary) is not str or self.summary != expected:
            raise ValueError("unsafe summary in ShadowMismatch")

    def to_dict(self) -> dict[str, str | None]:
        return {
            "reader": self.reader,
            "digest": self.digest,
            "failed_component": self.failed_component,
            "current": self.current,
            "shadow": self.shadow,
            "outcome": self.outcome,
            "reason": self.reason,
            "summary": self.summary,
        }


def _exact_run_key(runs_mod, raw_run_id: object) -> str | None:
    if runs_mod is not None:
        return runs_mod.key(raw_run_id)
    if isinstance(raw_run_id, str) and 0 < len(raw_run_id) <= 200 and raw_run_id.isprintable():
        return raw_run_id
    return None


def _valid_patch(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _merge_slot_records(target: dict, other: dict) -> None:
    """Merge a secondary slot into target while preserving unresolved status, order, and all digests."""
    for dig in other["all_digests"]:
        if dig not in target["all_digests"]:
            target["all_digests"].append(dig)
    for dig in other["unresolved_digests"]:
        if dig not in target["unresolved_digests"]:
            target["unresolved_digests"].append(dig)
    for dig in other["same_digests"]:
        if dig not in target["same_digests"]:
            target["same_digests"].append(dig)
    if _outcome_value(target["item"]) == "same" and (
        other["unresolved_digests"] or _outcome_value(other["item"]) in _UNRESOLVED_OUTCOME_VALUES
    ):
        target["item"] = other["item"]
    target["is_ordinary"] = target["is_ordinary"] or other["is_ordinary"]
    target["has_cap_decision"] = target["has_cap_decision"] or other["has_cap_decision"]
    target["legacy_hit"] = target["legacy_hit"] or other["legacy_hit"]
    target["first_order"] = min(target["first_order"], other["first_order"])
    if other["latest_order"] >= target["latest_order"]:
        target["latest_order"] = other["latest_order"]
        target["latest_entry"] = other["latest_entry"]
        target["patch_id"] = other["patch_id"]
        target["preserved_from"] = other["preserved_from"]
    if target["run_key"] is None:
        target["run_key"] = other["run_key"]


def _count_ordinary_slots(slots: tuple[DedupSlot, ...], *, round_counting: str, include_unresolved_predicate) -> int:
    previous = None
    count = 0
    for slot in slots:
        if not slot.is_ordinary:
            continue
        if slot.unresolved and not include_unresolved_predicate(slot):
            continue
        patch = slot.patch_id
        if (round_counting == "review" or slot.latest_entry.metadata.get("charge_v1") == 1 or previous is None or patch is None
                or (patch != previous and slot.preserved_from != previous)):
            count += 1
        previous = patch
    return count


def _count_possible_spend(slots: tuple[DedupSlot, ...], *, round_counting: str) -> int:
    """Conservative upper bound: charge each uncertain ordinary slot once and break patch adjacency."""
    previous = None
    spend = 0
    for slot in slots:
        if not slot.is_ordinary:
            continue
        if slot.unresolved:
            spend += 1
            previous = None
            continue
        patch = slot.patch_id
        if (round_counting == "review" or slot.latest_entry.metadata.get("charge_v1") == 1 or previous is None or patch is None
                or (patch != previous and slot.preserved_from != previous)):
            spend += 1
        previous = patch
    return spend


def _append_to_slot(slot: dict, order: int, item, entry, is_unresolved: bool, leg_hit: bool, run_key: str | None) -> None:
    """Attach a deduplicated row to an existing slot, preserving unresolved item, chronological patch, and all digests (B1/H3)."""
    if entry.digest and entry.digest not in slot["all_digests"]:
        slot["all_digests"].append(entry.digest)
    if is_unresolved:
        if entry.digest and entry.digest not in slot["unresolved_digests"]:
            slot["unresolved_digests"].append(entry.digest)
        if _outcome_value(slot["item"]) == "same":
            slot["item"] = item
        slot["legacy_hit"] = slot["legacy_hit"] or leg_hit
    else:
        if entry.digest and entry.digest not in slot["same_digests"]:
            slot["same_digests"].append(entry.digest)
        if not slot["unresolved_digests"]:
            slot["item"] = item
    slot["first_order"] = min(slot["first_order"], order)
    if order >= slot["latest_order"]:
        slot["latest_order"] = order
        slot["latest_entry"] = entry
        slot["patch_id"] = _valid_patch(entry.patch_id)
        slot["preserved_from"] = _valid_patch(entry.preserved_from)
    slot["is_ordinary"] = slot["is_ordinary"] or (not bool(entry.cap_decision))
    slot["has_cap_decision"] = slot["has_cap_decision"] or bool(entry.cap_decision)
    if slot["run_key"] is None and run_key is not None:
        slot["run_key"] = run_key


def _root_slot(slot: dict | None) -> dict | None:
    while slot is not None and slot["merged_into"] is not None:
        slot = slot["merged_into"]
    return slot


def _new_slot(order: int, item, entry, is_unres: bool, leg_hit: bool, run_key: str | None) -> dict:
    return {
        "first_order": order, "latest_order": order, "merged": False, "merged_into": None,
        "item": item, "latest_entry": entry,
        "is_ordinary": not bool(entry.cap_decision), "has_cap_decision": bool(entry.cap_decision),
        "legacy_hit": leg_hit, "run_key": run_key,
        "all_digests": [entry.digest] if entry.digest else [],
        "unresolved_digests": [entry.digest] if (is_unres and entry.digest) else [],
        "same_digests": [entry.digest] if (not is_unres and entry.digest) else [],
        "patch_id": _valid_patch(entry.patch_id), "preserved_from": _valid_patch(entry.preserved_from),
    }


def _touched_slots(entry, run_key: str | None, by_digest: dict, by_run: dict, children_of: dict) -> list[dict]:
    found: list[dict] = []
    raw_hits = [
        by_digest.get(entry.amendment_of) if entry.amendment_of else None,
        by_run.get(run_key) if run_key is not None else None,
        by_digest.get(entry.digest) if entry.digest else None,
        *(children_of.get(entry.digest, ()) if entry.digest else ()),
    ]
    for cand in raw_hits:
        root = _root_slot(cand)
        if root is not None and not any(root is s for s in found):
            found.append(root)
    return found


def _merge_slot_group(slots: list[dict]) -> dict:
    slots.sort(key=lambda s: s["first_order"])
    target = slots[0]
    for other in slots[1:]:
        _merge_slot_records(target, other)
        other["merged"] = True
        other["merged_into"] = target
    return target


def _dedup_review_slots(snapshot, *, runs_mod, eval_legacy) -> tuple[tuple[DedupSlot, ...], tuple[str, ...], tuple[str, ...], frozenset[str], bool]:
    """Deduplicate review-round rows in ledger order while preserving unresolved taint.

    Conservative bound for indirect uncertain links: given A (SAME, r1), U (uncertain, r2
    amending A), and W (uncertain, r3 amending U), U attaches directly to A's proven slot
    (tainting A) without registering U's digest in the proven index, so W forms a separate
    unresolved slot. Possible spend charges 2 (conservative upper bound) and PermissionView
    grants zero permission because both slots remain unresolved/tainted.
    """
    proven_rows, unres_rows = [], []
    for idx, item in enumerate(snapshot.candidates):
        if getattr(item, "edge_kind", None) == "linked_issue":
            continue
        val = _outcome_value(item)
        if (val != "same" and val not in _UNRESOLVED_OUTCOME_VALUES) or item.entry.event != "review-round":
            continue
        entry = item.entry
        is_unres = (val in _UNRESOLVED_OUTCOME_VALUES) or (entry.digest in snapshot.duplicate_digest_conflicts)
        run_key = _exact_run_key(runs_mod, entry.run_id)
        if is_unres:
            unres_rows.append((idx, item, entry, run_key, eval_legacy(item)))
        else:
            proven_rows.append((idx, item, entry, run_key))

    raw_slots: list[dict] = []
    proven_by_digest, proven_by_run, proven_children = {}, {}, {}
    standalone_by_digest, standalone_by_run, standalone_children = {}, {}, {}
    conflicting_links = False

    for idx, item, entry, run_key in proven_rows:
        touched = _touched_slots(entry, run_key, proven_by_digest, proven_by_run, proven_children)
        if not touched:
            slot = _new_slot(idx, item, entry, False, False, run_key)
            raw_slots.append(slot)
        else:
            slot = _merge_slot_group(touched)
            _append_to_slot(slot, idx, item, entry, False, False, run_key)
        if entry.digest:
            proven_by_digest[entry.digest] = slot
        if run_key is not None:
            proven_by_run[run_key] = slot
        if entry.amendment_of:
            proven_children.setdefault(entry.amendment_of, []).append(slot)

    for idx, item, entry, run_key, leg_hit in unres_rows:
        touched_proven = _touched_slots(entry, run_key, proven_by_digest, proven_by_run, proven_children)
        if touched_proven:
            if len(touched_proven) >= 2:
                conflicting_links = True
            for p_slot in touched_proven:
                _append_to_slot(p_slot, idx, item, entry, True, leg_hit, None)
            continue
        touched_sa = _touched_slots(entry, run_key, standalone_by_digest, standalone_by_run, standalone_children)
        if not touched_sa:
            slot = _new_slot(idx, item, entry, True, leg_hit, run_key)
            raw_slots.append(slot)
        else:
            slot = _merge_slot_group(touched_sa)
            _append_to_slot(slot, idx, item, entry, True, leg_hit, run_key)
        if entry.digest:
            standalone_by_digest[entry.digest] = slot
        if run_key is not None:
            standalone_by_run[run_key] = slot
        if entry.amendment_of:
            standalone_children.setdefault(entry.amendment_of, []).append(slot)

    dedup_slots: list[DedupSlot] = []
    same_digests: list[str] = []
    possible_unresolved: list[str] = []
    unresolved_members: set[str] = set()
    active_slots = sorted((rec for rec in raw_slots if not rec["merged"]), key=lambda s: s["first_order"])
    for rec in active_slots:
        is_unres_slot = bool(rec["unresolved_digests"]) or (_outcome_value(rec["item"]) in _UNRESOLVED_OUTCOME_VALUES)
        slot_obj = DedupSlot(
            len(dedup_slots), rec["item"], rec["latest_entry"], is_unres_slot, rec["is_ordinary"],
            rec["has_cap_decision"], rec["legacy_hit"], rec["run_key"], tuple(rec["all_digests"]),
            tuple(rec["unresolved_digests"]), tuple(rec["same_digests"]), rec["patch_id"], rec["preserved_from"],
        )
        dedup_slots.append(slot_obj)
        if is_unres_slot:
            unresolved_members.update(slot_obj.all_digests)
            possible_unresolved.extend(d for d in slot_obj.unresolved_digests if d not in possible_unresolved)
        else:
            same_digests.extend(d for d in slot_obj.same_digests if d not in same_digests)
    return tuple(dedup_slots), tuple(same_digests), tuple(possible_unresolved), frozenset(unresolved_members), conflicting_links


def _collect_controlling_reasons(
    snapshot, *, possible_spend: int, spend_limit: int, conflicting_slot_links: bool = False,
) -> tuple[str, ...]:
    reasons: list[str] = []
    outcome_reasons = {
        "unresolved_label_conflict": "label_conflict",
        "unresolved_move_hold": "move_hold",
        "missing_project": "missing_project",
    }

    def add(code: str) -> None:
        if code not in reasons:
            reasons.append(code)

    if possible_spend >= spend_limit:
        add("possible_spend_at_limit")
    if conflicting_slot_links:
        add("conflicting_slot_link")
    if snapshot.duplicate_digest_conflicts:
        add("duplicate_digest_conflict")
    if snapshot.linked_issue is not None and getattr(snapshot.linked_issue, "has_possible_blockers", False):
        add("possible_blocker")
    for item in snapshot.candidates:
        val = _outcome_value(item)
        if val == "distinct":
            continue
        e = item.entry
        is_linked_issue = getattr(item, "edge_kind", None) == "linked_issue"
        for flag, code in (
            (not is_linked_issue and (e.event == "review-cap" or bool(e.cap_decision)), "cap_decision"),
            (e.has_pin, "pin"),
            (e.blocking, "possible_blocker"),
            (e.has_disputed_authorship, "author_conflict"),
            (e.has_other_obligation, "obligation"),
        ):
            if flag:
                add(code)
        if val in outcome_reasons:
            add(outcome_reasons[val])
    return tuple(reasons)


def build_count_view(
    snapshot,
    *,
    runs_mod=None,
    legacy_scoped_hit: Callable[[object], bool] | None = None,
    round_counting: str = "patch",
    spend_limit: int = 2,
) -> CountView:
    """Build immutable CountView with ledger-order dedup, B1 slot preservation, and conservative possible spend."""
    legacy_cache: dict[int, bool] = {}

    def eval_legacy(item) -> bool:
        idx = item.stream_index
        if idx not in legacy_cache:
            legacy_cache[idx] = bool(legacy_scoped_hit(item)) if legacy_scoped_hit is not None else bool(item.entry.legacy_scoped_hit)
        return legacy_cache[idx]

    slots_tuple, same_digests, possible_unresolved, unresolved_members, conflicting_links = _dedup_review_slots(
        snapshot, runs_mod=runs_mod, eval_legacy=eval_legacy,
    )
    same_count = _count_ordinary_slots(slots_tuple, round_counting=round_counting, include_unresolved_predicate=lambda _: False)
    legacy_scoped_count = _count_ordinary_slots(slots_tuple, round_counting=round_counting, include_unresolved_predicate=lambda sl: sl.legacy_hit)
    possible_spend = _count_possible_spend(slots_tuple, round_counting=round_counting)
    reasons = _collect_controlling_reasons(
        snapshot, possible_spend=possible_spend, spend_limit=spend_limit, conflicting_slot_links=conflicting_links,
    )

    return CountView(
        same_count=same_count,
        lower_display_count=legacy_scoped_count,
        legacy_scoped_count=legacy_scoped_count,
        possible_spend=possible_spend,
        spend_limit=spend_limit,
        round_counting=round_counting,
        dedup_slots=slots_tuple,
        same_digests=same_digests,
        possible_unresolved_digests=possible_unresolved,
        unresolved_slot_digests=unresolved_members,
        controlling=bool(reasons),
        controlling_reasons=reasons,
        controlling_identities=snapshot.controlling_identities,
        _snapshot=snapshot,
    )


def build_permission_view(
    snapshot,
    *,
    count_view: CountView | None = None,
    runs_mod=None,
    legacy_scoped_hit: Callable[[object], bool] | None = None,
    round_counting: str = "patch",
    spend_limit: int = 2,
) -> PermissionView:
    """Build immutable PermissionView strictly separating proven SAME from unresolved and denial-only rows."""
    if count_view is not None:
        if not isinstance(count_view, CountView) or count_view._snapshot is not snapshot:
            raise ValueError("count_view must belong to the same ScopeSnapshot")
        cv = count_view
    else:
        cv = build_count_view(
            snapshot, runs_mod=runs_mod, legacy_scoped_hit=legacy_scoped_hit,
            round_counting=round_counting, spend_limit=spend_limit,
        )
    tainted = cv.unresolved_slot_digests | snapshot.duplicate_digest_conflicts

    eligible_same: list[object] = []
    excluded_same: set[str] = set()
    blocking_unresolved: list[object] = []
    denial_only: list[object] = []
    controlling_ambig: list[object] = []
    controlling_ids: list[object] = []

    for item in snapshot.candidates:
        val = _outcome_value(item)
        dig = item.entry.digest
        if item.denial_only:
            denial_only.append(item)
        if val == "same":
            if item.denial_only or (dig and dig in tainted):
                if dig:
                    excluded_same.add(dig)
            else:
                eligible_same.append(item)
        elif val in _UNRESOLVED_OUTCOME_VALUES:
            blocking_unresolved.append(item)
            controlling_ambig.append(item)
            if item.identity not in controlling_ids:
                controlling_ids.append(item.identity)

    for ident in snapshot.controlling_identities:
        if ident not in controlling_ids:
            controlling_ids.append(ident)

    has_ambig = bool(controlling_ambig) or bool(snapshot.duplicate_digest_conflicts)
    return PermissionView(
        eligible_same=tuple(eligible_same),
        blocking_unresolved=tuple(blocking_unresolved),
        denial_only=tuple(denial_only),
        controlling_ambiguities=tuple(controlling_ambig),
        controlling_identities=tuple(controlling_ids),
        excluded_same_digests=frozenset(excluded_same),
        unresolved_slot_digests=cv.unresolved_slot_digests,
        has_controlling_ambiguity=has_ambig,
        identity_clear=not has_ambig,
    )


def record_mismatch(
    mismatches: list[ShadowMismatch] | None = None,
    *,
    reader: str,
    digest: str | None,
    failed_component: str | None,
    current: str,
    shadow: str,
    outcome: str = "",
    reason: str = "",
    summary: str = "",
) -> ShadowMismatch:
    """Create a closed-template ShadowMismatch record and optionally append it to mismatches."""
    del summary
    safe_reader = _coerce_closed(reader, MISMATCH_READERS, "unknown")
    safe_digest = None if digest in (None, "") else (digest if _is_safe_digest(digest) else "redacted")
    safe_comp = (
        None
        if failed_component is None
        else _coerce_closed(failed_component, FAILED_COMPONENTS, "unknown")
    )
    safe_current = _coerce_closed(current, MISMATCH_DECISIONS, "unknown")
    safe_shadow = _coerce_closed(shadow, MISMATCH_DECISIONS, "unknown")
    raw_outcome = outcome if outcome else safe_shadow
    safe_outcome = _coerce_closed(raw_outcome, MISMATCH_DECISIONS, "unknown")
    raw_reason = reason if reason else (outcome if outcome else "shadow_mismatch")
    safe_reason = _coerce_closed(raw_reason, MISMATCH_REASONS, "unknown")
    derived_summary = format_mismatch_summary(safe_current, safe_shadow, safe_comp, safe_reason)
    record = ShadowMismatch(
        reader=safe_reader,
        digest=safe_digest,
        failed_component=safe_comp,
        current=safe_current,
        shadow=safe_shadow,
        outcome=safe_outcome,
        reason=safe_reason,
        summary=derived_summary,
    )
    if mismatches is not None:
        mismatches.append(record)
    return record


def collect_mismatches(
    snapshot,
    current_decisions: Mapping[str, str] | Callable[[object], str | None],
    *,
    reader: str | None = None,
) -> tuple[ShadowMismatch, ...]:
    """Compare active current_decision against _shadow_decision_label(item) across a ScopeSnapshot."""
    eff_reader = reader or getattr(snapshot, "reader", "scope")
    out: list[ShadowMismatch] = []
    for item in snapshot.items:
        cur = current_decisions(item) if callable(current_decisions) else current_decisions.get(item.entry.digest)
        if cur is None:
            continue
        if item.entry.digest in snapshot.duplicate_digest_conflicts:
            shadow = "unresolved"
            outcome = "unresolved_contradictory"
            failed_comp = "duplicate_digest"
            reason = "duplicate_digest_conflict"
        else:
            shadow = _shadow_decision_label(item)
            outcome = _outcome_value(item)
            failed_comp = item.failed_component
            reason = item.reason_code
        if cur != shadow:
            record_mismatch(
                out,
                reader=eff_reader,
                digest=item.entry.digest,
                failed_component=failed_comp,
                current=cur,
                shadow=shadow,
                outcome=outcome,
                reason=reason,
            )
    return tuple(out)
