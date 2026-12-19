"""Pure immutable shadow CountView, PermissionView, and ShadowMismatch diagnostics."""

from collections.abc import Sequence
from dataclasses import dataclass
import re
from types import MappingProxyType


_UNSAFE_SUMMARY = re.compile(
    r"(?:://|@|\?|#|%2f|[A-Za-z]:[/\\]|\\\\[^\\\s]+\\|"
    r"(?:^|[\s'\"(=:,;\[{])(?:\.\.?/|~/|/(?:home|Users|tmp|var|etc|private|root|opt|srv|mnt|usr|Volumes)/))",
    re.I | re.ASCII,
)
_CRED_BEARER = re.compile(r"\bbearer\s+\S+", re.I | re.ASCII)
_KV_KEY = re.compile(r"(?<![\w.-])([\w.-]+)\s*[:=]", re.ASCII)
_CRED_KEY_PART = re.compile(
    r"(?:access_token|private_token|x-amz-signature|x-amz-credential|"
    r"x-amz-security-token|token|password|passwd|pwd|secret|api[_-]?key|"
    r"credential|cookie|session|authorization|(?:^|[._-])auth$)",
    re.I | re.ASCII,
)

FAILED_COMPONENTS = frozenset((
    "authority", "path", "item", "kind", "route", "locality",
    "move", "edge", "range", "project", "unknown",
))
_COMPONENT_ALIASES = MappingProxyType({
    "authority": "authority",
    "path": "path",
    "repository": "path",
    "item": "item",
    "kind": "kind",
    "numbering_domain": "kind",
    "shorthand": "kind",
    "d1_preflight": "kind",
    "cohort": "kind",
    "route": "route",
    "explicit_ref": "route",
    "locality": "locality",
    "move": "move",
    "edge": "edge",
    "legacy_item_refs": "edge",
    "plan_ref_switch": "edge",
    "linked_issue": "edge",
    "live_links": "edge",
    "edge_scope": "edge",
    "pr_target": "edge",
    "blockers": "edge",
    "implementation": "edge",
    "review": "edge",
    "range": "range",
    "project": "project",
    "unknown": "unknown",
})
_VALID_DECISIONS = frozenset((
    "same", "distinct", "unresolved", "no_candidate", "outside_no_locality",
))


def _views_valid_text(value) -> bool:
    return isinstance(value, str) and bool(value.strip()) and value.isprintable()


def normalize_failed_component(component: str | None) -> str | None:
    """Map detailed sub-components onto the canonical shadow mismatch vocabulary."""
    if component is None:
        return None
    if not isinstance(component, str):
        return "unknown"
    return _COMPONENT_ALIASES.get(component.strip().lower(), "unknown")


def _has_cred_token(text: str) -> bool:
    return bool(_CRED_BEARER.search(text)) or any(
        _CRED_KEY_PART.search(m.group(1)) for m in _KV_KEY.finditer(text)
    )


def is_safe_summary(text: str) -> bool:
    """Reject raw transport URLs, credentials, queries, filesystem paths, and control chars."""
    if not isinstance(text, str) or not text.strip() or not text.isprintable():
        return False
    if "\n" in text or "\r" in text or "\t" in text:
        return False
    return not (_UNSAFE_SUMMARY.search(text) or _has_cred_token(text))


def sanitize_summary(text: str | None, *, fallback: str = "shadow mismatch") -> str:
    """Return a printable summary guaranteed free of raw transport, credentials, query, or paths."""
    if isinstance(text, str):
        collapsed = " ".join(text.split())
        if collapsed and is_safe_summary(collapsed):
            return collapsed[:200]
    return fallback


@dataclass(frozen=True, slots=True)
class ShadowMismatch:
    """Frozen shadow mismatch diagnostic record for future 4a/4b comparison audits."""

    reader: str
    digest: str | None
    failed_component: str | None
    current_decision: str
    shadow_decision: str
    safe_summary: str

    def __post_init__(self):
        if not _views_valid_text(self.reader):
            raise ValueError("reader must be a non-empty printable string")
        if self.digest is not None and not _views_valid_text(self.digest):
            raise ValueError("digest must be None or a non-empty printable string")
        if self.failed_component is not None and self.failed_component not in FAILED_COMPONENTS:
            raise ValueError(f"failed_component must be None or in FAILED_COMPONENTS, got {self.failed_component!r}")
        if self.current_decision not in _VALID_DECISIONS:
            raise ValueError(f"invalid current_decision: {self.current_decision!r}")
        if self.shadow_decision not in _VALID_DECISIONS:
            raise ValueError(f"invalid shadow_decision: {self.shadow_decision!r}")
        if not is_safe_summary(self.safe_summary):
            raise ValueError("safe_summary must not contain transport, credentials, query, or private paths")

    def to_dict(self) -> dict[str, str | None]:
        return {
            "reader": self.reader,
            "digest": self.digest,
            "failed_component": self.failed_component,
            "current_decision": self.current_decision,
            "shadow_decision": self.shadow_decision,
            "safe_summary": self.safe_summary,
        }


def record_mismatch(
    *,
    reader: str,
    digest: str | None,
    failed_component: str | None,
    current_decision: str,
    shadow_decision: str,
    summary: str | None = None,
) -> ShadowMismatch:
    """Build a validated ShadowMismatch record with canonical failed_component and safe summary."""
    comp = normalize_failed_component(failed_component)
    if shadow_decision == "unresolved" and comp is None:
        comp = "unknown"
    default_summary = f"current={current_decision} shadow={shadow_decision}"
    if comp is not None:
        default_summary += f" component={comp}"
    return ShadowMismatch(
        reader=reader,
        digest=digest,
        failed_component=comp,
        current_decision=current_decision,
        shadow_decision=shadow_decision,
        safe_summary=sanitize_summary(summary, fallback=default_summary),
    )


def _shadow_decision_label(item) -> str:
    outcome_val = item.outcome.value
    if outcome_val in ("no_candidate", "outside_no_locality"):
        return outcome_val
    return item.identity.relation.value


def collect_mismatches(classifications: Sequence, *, reader: str) -> tuple[ShadowMismatch, ...]:
    """Collect frozen ShadowMismatch records for rows whose active decision disagrees with shadow."""
    mismatches: list[ShadowMismatch] = []
    ordered = sorted(classifications, key=lambda item: (item.entry.position, item.entry.digest))
    for item in ordered:
        current = item.entry.current_decision
        if current is None:
            continue
        shadow_label = _shadow_decision_label(item)
        shadow_rel = item.identity.relation.value
        if current == shadow_label or (shadow_label in ("no_candidate", "outside_no_locality") and current == shadow_rel):
            continue
        summary = f"{item.outcome.value}: {item.reason_detail}" if item.reason_detail else item.outcome.value
        mismatches.append(record_mismatch(
            reader=reader,
            digest=item.entry.digest,
            failed_component=item.failed_component,
            current_decision=current,
            shadow_decision=shadow_label,
            summary=summary,
        ))
    return tuple(mismatches)


@dataclass(frozen=True, slots=True)
class CountView:
    """Ledger-order deduplicated spend view separating established vs conservative possible spend."""

    lower_display_count: int
    legacy_scoped_count: int
    possible_spend: int
    spend_limit: int
    round_counting: str
    controlling: bool
    controlling_reasons: tuple[str, ...]
    established_at_limit: bool
    same_ordinary_digests: tuple[str, ...]
    legacy_scoped_unresolved_digests: tuple[str, ...]
    possible_unresolved_digests: tuple[str, ...]
    deduped_round_digests: tuple[str, ...]
    unresolved_slot_digests: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class PermissionView:
    """Strict separation between proven same evidence and blocking/denial/ambiguous rows."""

    eligible_same: tuple[object, ...]
    blocking_unresolved: tuple[object, ...]
    denial_only: tuple[object, ...]
    controlling_ambiguities: tuple[object, ...]
    advisory_unresolved: tuple[object, ...]
    controlling_identities: tuple[object, ...]
    has_controlling_hold: bool

    @property
    def can_grant(self) -> bool:
        return bool(self.eligible_same) and not self.has_controlling_hold


def _dedup_ledger_rounds(c, classifications: Sequence, *, runs_mod=None) -> tuple:
    """Deduplicate candidate review-rounds in ledger order preserving amendment ancestry and run_id."""
    ordered = sorted(
        (item for item in classifications if item.is_candidate and item.outcome.value != "distinct"),
        key=lambda item: (item.entry.position, item.entry.digest),
    )
    slots: list[dict] = []
    index_by_digest: dict[str, int] = {}
    index_by_turn: dict[str, int] = {}

    for item in ordered:
        entry = item.entry
        if entry.event != "review-round" or entry.cap_decision or not item.moves_cap_spend:
            continue
        turn_key = (
            runs_mod.key(entry.run_id)
            if runs_mod is not None
            else (entry.run_id if _views_valid_text(entry.run_id) else None)
        )
        slot_idx = None
        if _views_valid_text(entry.amendment_of) and entry.amendment_of in index_by_digest:
            slot_idx = index_by_digest[entry.amendment_of]
        elif turn_key is not None and turn_key in index_by_turn:
            slot_idx = index_by_turn[turn_key]

        is_same = item.outcome.value == "same" and not item.denial_only
        is_unres = item.identity.relation is c.SameItem.UNRESOLVED

        if slot_idx is None:
            slot_idx = len(slots)
            slots.append({
                "item": item,
                "same": is_same,
                "unresolved": is_unres,
                "legacy_hit": bool(entry.legacy_scoped_hit),
                "patch_id": entry.patch_id if _views_valid_text(entry.patch_id) else None,
                "preserved_from": entry.preserved_from if _views_valid_text(entry.preserved_from) else None,
                "unresolved_digests": [entry.digest] if is_unres else [],
                "all_digests": [entry.digest],
            })
        else:
            slot = slots[slot_idx]
            was_unres = slot["unresolved"]
            # Amendment preserves original position; never auto-upgrade an unresolved slot to same.
            slot["same"] = slot["same"] and is_same
            slot["unresolved"] = was_unres or is_unres
            slot["legacy_hit"] = slot["legacy_hit"] or bool(entry.legacy_scoped_hit)
            if _views_valid_text(entry.patch_id):
                slot["patch_id"] = entry.patch_id
            if _views_valid_text(entry.preserved_from):
                slot["preserved_from"] = entry.preserved_from
            if entry.digest not in slot["all_digests"]:
                slot["all_digests"].append(entry.digest)
            if is_unres and entry.digest not in slot["unresolved_digests"]:
                slot["unresolved_digests"].append(entry.digest)
            if not was_unres or is_unres:
                slot["item"] = item

        index_by_digest[entry.digest] = slot_idx
        if turn_key is not None:
            index_by_turn[turn_key] = slot_idx

    return tuple(
        (s["item"], s["same"], s["unresolved"], s["legacy_hit"], s["patch_id"], s["preserved_from"],
         tuple(s["unresolved_digests"]), tuple(s["all_digests"]))
        for s in slots
    )


def _count_patch_rule(rows: Sequence[tuple[str | None, str | None]], round_counting: str) -> int:
    previous = None
    count = 0
    for patch, preserved_from in rows:
        if (round_counting == "review" or not previous or not patch
                or (patch != previous and preserved_from != previous)):
            count += 1
        previous = patch
    return count


def _extend_unique(target: list[str], values: Sequence[str]) -> None:
    for value in values:
        if value not in target:
            target.append(value)


def _controlling_reasons(classifications: Sequence, *, possible_spend: int, spend_limit: int, options) -> tuple[str, ...]:
    reasons: list[str] = []
    active = [item for item in classifications if item.is_candidate and item.outcome.value != "distinct"]
    if any(item.entry.event == "review-cap" or item.entry.cap_decision for item in active):
        reasons.append("decision")
    if any(item.entry.has_pin for item in active):
        reasons.append("pin")
    if possible_spend >= spend_limit:
        reasons.append("possible_spend_at_limit")
    if (any(item.entry.is_blocking for item in active)
            or (options is not None and options.linked_issue is not None
                and getattr(options.linked_issue, "has_possible_blockers", False))):
        reasons.append("possible_blocker")
    if any(item.entry.has_author_conflict for item in active):
        reasons.append("author_conflict")
    if any(item.entry.has_disappearing_obligation for item in active):
        reasons.append("disappearing_obligation")
    if any(item.outcome.value == "unresolved_label_conflict" for item in active):
        reasons.append("label_conflict")
    if any(item.outcome.value == "unresolved_missing_project" for item in active):
        reasons.append("missing_project")
    if any(item.outcome.value == "unresolved_move" for item in active):
        reasons.append("move_hold")
    return tuple(reasons)


def build_count_view(
    c,
    classifications: Sequence,
    *,
    spend_limit: int = 2,
    round_counting: str = "patch",
    options=None,
    runs_mod=None,
) -> CountView:
    """Compute lower display count, legacy scoped count, conservative possible spend, and controlling flags."""
    deduped = _dedup_ledger_rounds(c, classifications, runs_mod=runs_mod)
    same_patches: list[tuple[str | None, str | None]] = []
    legacy_patches: list[tuple[str | None, str | None]] = []
    same_digests: list[str] = []
    legacy_unres_digests: list[str] = []
    possible_unres_digests: list[str] = []
    unresolved_slot_digests: list[str] = []
    deduped_digests: list[str] = []

    # Conservative possible spend: charge each uncertain ordinary report once and break patch adjacency.
    possible_spend = 0
    prev_patch: str | None = None
    for item, is_same, is_unres, legacy_hit, patch, preserved_from, unres_digests, slot_digests in deduped:
        digest = item.entry.digest
        deduped_digests.append(digest)
        if is_same and not is_unres:
            same_patches.append((patch, preserved_from))
            legacy_patches.append((patch, preserved_from))
            same_digests.append(digest)
            if (round_counting == "review" or not prev_patch or not patch
                    or (patch != prev_patch and preserved_from != prev_patch)):
                possible_spend += 1
            prev_patch = patch
        elif is_unres:
            _extend_unique(possible_unres_digests, unres_digests)
            _extend_unique(unresolved_slot_digests, slot_digests)
            if legacy_hit:
                legacy_patches.append((patch, preserved_from))
                _extend_unique(legacy_unres_digests, unres_digests)
            possible_spend += 1
            prev_patch = None

    lower_display = _count_patch_rule(same_patches, round_counting)
    legacy_count = _count_patch_rule(legacy_patches, round_counting)
    reasons = _controlling_reasons(classifications, possible_spend=possible_spend, spend_limit=spend_limit, options=options)

    return CountView(
        lower_display_count=lower_display,
        legacy_scoped_count=legacy_count,
        possible_spend=possible_spend,
        spend_limit=spend_limit,
        round_counting=round_counting,
        controlling=bool(reasons),
        controlling_reasons=reasons,
        established_at_limit=lower_display >= spend_limit,
        same_ordinary_digests=tuple(same_digests),
        legacy_scoped_unresolved_digests=tuple(legacy_unres_digests),
        possible_unresolved_digests=tuple(possible_unres_digests),
        deduped_round_digests=tuple(deduped_digests),
        unresolved_slot_digests=tuple(unresolved_slot_digests),
    )


def build_permission_view(c, classifications: Sequence, count_view: CountView) -> PermissionView:
    """Strictly separate proven same evidence from blocking/denial/ambiguous rows."""
    S = c.SameItem
    eligible, blocking_unres, denial_only = [], [], []
    controlling_ambig, advisory_unres, controlling_ids = [], [], []
    spend_controlled = count_view.possible_spend >= count_view.spend_limit
    unres_slot_set = frozenset(count_view.unresolved_slot_digests)
    hold_outcomes = ("unresolved_missing_project", "unresolved_label_conflict", "unresolved_move")

    ordered = sorted(classifications, key=lambda item: (item.entry.position, item.entry.digest))
    for item in ordered:
        if not item.is_candidate or item.outcome.value == "distinct":
            continue
        if item.denial_only:
            denial_only.append(item)
        if (item.outcome.value == "same"
                and item.identity.relation is S.SAME
                and item.entry.digest not in unres_slot_set
                and not item.denial_only
                and not item.entry.is_foreign_clean
                and not item.is_move_hold
                and not isinstance(item.identity.reason, c.LabelConflict)):
            eligible.append(item)
            continue
        if item.identity.relation is S.UNRESOLVED:
            is_controlling = (
                item.outcome.value in hold_outcomes
                or item.denial_only
                or item.entry.is_blocking
                or item.entry.has_pin
                or item.entry.has_author_conflict
                or item.entry.has_disappearing_obligation
                or item.entry.event == "review-cap"
                or bool(item.entry.cap_decision)
                or (spend_controlled and item.entry.digest in count_view.possible_unresolved_digests)
            )
            if is_controlling:
                blocking_unres.append(item)
                controlling_ambig.append(item)
                if item.identity not in controlling_ids:
                    controlling_ids.append(item.identity)
            else:
                advisory_unres.append(item)

    return PermissionView(
        eligible_same=tuple(eligible),
        blocking_unresolved=tuple(blocking_unres),
        denial_only=tuple(denial_only),
        controlling_ambiguities=tuple(controlling_ambig),
        advisory_unresolved=tuple(advisory_unres),
        controlling_identities=tuple(controlling_ids),
        has_controlling_hold=bool(blocking_unres or controlling_ambig),
    )
