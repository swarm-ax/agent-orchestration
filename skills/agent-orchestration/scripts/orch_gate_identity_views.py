"""Pure shadow CountView, PermissionView, and O(N)-sanitized mismatch recording."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass
import re


_SAFE_SUMMARY_CHARS = re.compile(r"^[A-Za-z0-9 _.,:;=/+-]+$", re.ASCII)
_STRUCTURED_ID = re.compile(r"^[A-Za-z0-9_.:-]+$", re.ASCII)
_STRUCTURED_TOKEN = re.compile(r"^[A-Za-z0-9_.:=-]+$", re.ASCII)
_PATH_START = re.compile(r"(?:^|[^A-Za-z0-9])/", re.ASCII)
_DOTDOT_END = re.compile(r"/\.\.(?:$|[^A-Za-z0-9])", re.ASCII)
_FILE_SCHEME = re.compile(r"(?:^|[^A-Za-z0-9])file:", re.I | re.ASCII)
_DRIVE_PATH = re.compile(r"(?:^|[^A-Za-z0-9])[A-Za-z]:/", re.ASCII)
_CRED_BEARER = re.compile(r"\bbearer\s+\S", re.I | re.ASCII)
_CRED_BASIC = re.compile(r"\bbasic\s+[A-Za-z0-9+/=]{6}", re.I | re.ASCII)
_SECRET_PREFIX = re.compile(
    r"\b(?:gh[pousr]_|github_pat_|glpat-|xapp-|sk-|xox[abpr]-|AKIA|AIza)[A-Za-z0-9_-]{6}",
    re.ASCII,
)
_CLI_FLAG = re.compile(r"(?:(?<![A-Za-z0-9_.-])-|--)([A-Za-z0-9_.-]+)", re.ASCII)
_CRED_FLAG_PART = re.compile(
    r"(?:access[_-]?token|private[_-]?token|x-amz-signature|x-amz-credential"
    r"|x-amz-security-token|token|password|passwd|passphrase|pwd|secret"
    r"|(?:api|private|secret|access|signing|ssh)[_-]?key"
    r"|credential|(?:^|[._-])creds?(?:$|[._-])|cookie|session|authorization|bearer"
    r"|(?:^|[._-])auth(?:$|[._-]))",
    re.I | re.ASCII,
)
_KV_KEY = re.compile(r"(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+) *[:=]", re.ASCII)
_CRED_KEY_PART = re.compile(
    r"(?:access[_-]?token|private[_-]?token|x-amz-signature|x-amz-credential"
    r"|x-amz-security-token|token|password|passwd|passphrase|pwd|secret"
    r"|(?:api|private|secret|access|signing|ssh)[_-]?key"
    r"|credential|(?:^|[._-])creds?(?:$|[._-])|cookie|session|authorization|bearer"
    r"|(?:^|[._-])auth$)",
    re.I | re.ASCII,
)
_UNRESOLVED_OUTCOME_VALUES = frozenset((
    "missing_project",
    "unresolved_label_conflict",
    "unresolved_move_hold",
    "unresolved_contradictory",
    "unresolved_missing_proof",
))
_DISTINCT_EQUIV_OUTCOMES = frozenset(("distinct", "no_candidate", "outside_no_locality"))


def is_safe_summary(text: object) -> bool:
    """Strictly O(N) allowlist + structural check rejecting paths, transports, credentials, and unsafe chars."""
    if not isinstance(text, str) or not text.strip():
        return False
    if _SAFE_SUMMARY_CHARS.fullmatch(text) is None:
        return False
    if "://" in text or "//" in text:
        return False
    if _PATH_START.search(text) is not None or _DOTDOT_END.search(text) is not None:
        return False
    if _FILE_SCHEME.search(text) is not None or _DRIVE_PATH.search(text) is not None:
        return False
    if _CRED_BEARER.search(text) is not None or _CRED_BASIC.search(text) is not None:
        return False
    if _SECRET_PREFIX.search(text) is not None:
        return False
    if "-" in text:
        for match in _CLI_FLAG.finditer(text):
            flag = match.group(1).lstrip("-")
            if flag and _CRED_FLAG_PART.search(flag) is not None:
                return False
    if ":" in text or "=" in text:
        for match in _KV_KEY.finditer(text):
            if _CRED_KEY_PART.search(match.group(1)) is not None:
                return False
    return True


def _is_safe_structured(text: object, *, allow_equals: bool = False) -> bool:
    if not isinstance(text, str) or not text or "--" in text:
        return False
    pat = _STRUCTURED_TOKEN if allow_equals else _STRUCTURED_ID
    return pat.fullmatch(text) is not None and is_safe_summary(text)


def sanitize_summary(text: object, *, fallback: str = "redacted", max_len: int = 160) -> str:
    """Return a safe summary string or fail closed to fallback."""
    if not isinstance(text, str):
        return fallback
    stripped = text.strip()
    if not stripped or not is_safe_summary(stripped):
        return fallback
    out = stripped[:max_len].strip()
    return out if out and is_safe_summary(out) else fallback


def _sanitize_structured(
    text: object,
    *,
    fallback: str,
    allow_equals: bool = False,
    max_len: int = 160,
) -> str:
    if not isinstance(text, str):
        return fallback
    stripped = text.strip()
    if not _is_safe_structured(stripped, allow_equals=allow_equals):
        return fallback
    out = stripped[:max_len]
    return out if _is_safe_structured(out, allow_equals=allow_equals) else fallback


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
    """Sanitized mismatch record comparing active predicate vs shadow scope decision."""

    reader: str
    digest: str | None
    failed_component: str | None
    current: str
    shadow: str
    outcome: str
    reason: str
    summary: str

    def __post_init__(self):
        if not _is_safe_structured(self.reader):
            raise ValueError("unsafe reader in ShadowMismatch")
        if self.digest is not None and not _is_safe_structured(self.digest):
            raise ValueError("unsafe digest in ShadowMismatch")
        if self.failed_component is not None and not _is_safe_structured(self.failed_component, allow_equals=True):
            raise ValueError("unsafe failed_component in ShadowMismatch")
        for name, value in (
            ("current", self.current), ("shadow", self.shadow),
            ("outcome", self.outcome), ("reason", self.reason),
        ):
            if not _is_safe_structured(value, allow_equals=True):
                raise ValueError(f"unsafe {name} in ShadowMismatch")
        if not is_safe_summary(self.summary):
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
    """Merge a secondary slot into target while preserving unresolved status and all digests."""
    for dig in other["all_digests"]:
        if dig not in target["all_digests"]:
            target["all_digests"].append(dig)
    for dig in other["unresolved_digests"]:
        if dig not in target["unresolved_digests"]:
            target["unresolved_digests"].append(dig)
    for dig in other["same_digests"]:
        if dig not in target["same_digests"]:
            target["same_digests"].append(dig)
    if not target["unresolved_digests"] and other["unresolved_digests"]:
        target["item"] = other["item"]
    elif _outcome_value(target["item"]) == "same" and _outcome_value(other["item"]) in _UNRESOLVED_OUTCOME_VALUES:
        target["item"] = other["item"]
    target["is_ordinary"] = target["is_ordinary"] or other["is_ordinary"]
    target["has_cap_decision"] = target["has_cap_decision"] or other["has_cap_decision"]
    target["legacy_hit"] = target["legacy_hit"] or other["legacy_hit"]
    target["latest_entry"] = other["latest_entry"]
    target["patch_id"] = other["patch_id"] or target["patch_id"]
    target["preserved_from"] = other["preserved_from"] or target["preserved_from"]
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
        if (round_counting == "review" or previous is None or patch is None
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
        if (round_counting == "review" or previous is None or patch is None
                or (patch != previous and slot.preserved_from != previous)):
            spend += 1
        previous = patch
    return spend


def _append_to_slot(slot: dict, item, entry, is_unresolved: bool, leg_hit: bool, run_key: str | None) -> None:
    """Attach a deduplicated row to an existing slot, preserving unresolved item and all digests (B1)."""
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
    slot["latest_entry"] = entry
    slot["is_ordinary"] = slot["is_ordinary"] or (not bool(entry.cap_decision))
    slot["has_cap_decision"] = slot["has_cap_decision"] or bool(entry.cap_decision)
    if patch := _valid_patch(entry.patch_id):
        slot["patch_id"] = patch
    if preserved := _valid_patch(entry.preserved_from):
        slot["preserved_from"] = preserved
    if slot["run_key"] is None and run_key is not None:
        slot["run_key"] = run_key


def _dedup_review_slots(snapshot, *, runs_mod, eval_legacy) -> tuple[tuple[DedupSlot, ...], tuple[str, ...], tuple[str, ...], frozenset[str]]:
    raw_slots: list[dict] = []
    slot_by_digest: dict[str, dict] = {}
    slot_by_run: dict[str, dict] = {}

    for item in snapshot.candidates:
        val = _outcome_value(item)
        if (val != "same" and val not in _UNRESOLVED_OUTCOME_VALUES) or item.entry.event != "review-round":
            continue
        entry = item.entry
        is_unres = (val in _UNRESOLVED_OUTCOME_VALUES) or (entry.digest in snapshot.duplicate_digest_conflicts)
        run_key = _exact_run_key(runs_mod, entry.run_id)
        amend_slot = slot_by_digest.get(entry.amendment_of) if entry.amendment_of else None
        run_slot = slot_by_run.get(run_key) if run_key is not None else None
        leg_hit = eval_legacy(item) if is_unres else False

        slot = None
        if amend_slot is not None and run_slot is not None and amend_slot is not run_slot:
            earlier, later = (amend_slot, run_slot) if amend_slot["order"] < run_slot["order"] else (run_slot, amend_slot)
            _merge_slot_records(earlier, later)
            later["merged"] = True
            for dig in later["all_digests"]:
                slot_by_digest[dig] = earlier
            for rk, ref_slot in list(slot_by_run.items()):
                if ref_slot is later:
                    slot_by_run[rk] = earlier
            slot = earlier
        else:
            slot = amend_slot if amend_slot is not None else run_slot

        if slot is None:
            slot = {
                "order": len(raw_slots), "merged": False, "item": item, "latest_entry": entry,
                "is_ordinary": not bool(entry.cap_decision), "has_cap_decision": bool(entry.cap_decision),
                "legacy_hit": leg_hit, "run_key": run_key,
                "all_digests": [entry.digest] if entry.digest else [],
                "unresolved_digests": [entry.digest] if (is_unres and entry.digest) else [],
                "same_digests": [entry.digest] if (not is_unres and entry.digest) else [],
                "patch_id": _valid_patch(entry.patch_id), "preserved_from": _valid_patch(entry.preserved_from),
            }
            raw_slots.append(slot)
        else:
            _append_to_slot(slot, item, entry, is_unres, leg_hit, run_key)

        if entry.digest:
            slot_by_digest[entry.digest] = slot
        if run_key is not None:
            slot_by_run[run_key] = slot

    dedup_slots: list[DedupSlot] = []
    same_digests: list[str] = []
    possible_unresolved: list[str] = []
    unresolved_members: set[str] = set()
    for rec in raw_slots:
        if rec["merged"]:
            continue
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
    return tuple(dedup_slots), tuple(same_digests), tuple(possible_unresolved), frozenset(unresolved_members)


def _collect_controlling_reasons(snapshot, *, possible_spend: int, spend_limit: int) -> tuple[str, ...]:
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
    if snapshot.duplicate_digest_conflicts:
        add("duplicate_digest_conflict")
    if snapshot.linked_issue is not None and getattr(snapshot.linked_issue, "has_possible_blockers", False):
        add("possible_blocker")
    for item in snapshot.candidates:
        val = _outcome_value(item)
        if val == "distinct":
            continue
        e = item.entry
        for flag, code in (
            (e.event == "review-cap" or bool(e.cap_decision), "cap_decision"),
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

    slots_tuple, same_digests, possible_unresolved, unresolved_members = _dedup_review_slots(
        snapshot, runs_mod=runs_mod, eval_legacy=eval_legacy,
    )
    same_count = _count_ordinary_slots(slots_tuple, round_counting=round_counting, include_unresolved_predicate=lambda _: False)
    legacy_scoped_count = _count_ordinary_slots(slots_tuple, round_counting=round_counting, include_unresolved_predicate=lambda sl: sl.legacy_hit)
    possible_spend = _count_possible_spend(slots_tuple, round_counting=round_counting)
    reasons = _collect_controlling_reasons(snapshot, possible_spend=possible_spend, spend_limit=spend_limit)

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
    cv = count_view if count_view is not None else build_count_view(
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
    """Create a sanitized ShadowMismatch record and optionally append it to mismatches."""
    safe_reader = _sanitize_structured(reader, fallback="scope")
    safe_digest = None if digest in (None, "") else _sanitize_structured(digest, fallback="redacted")
    safe_comp = (
        None
        if failed_component is None
        else _sanitize_structured(failed_component, fallback="redacted", allow_equals=True)
    )
    safe_current = _sanitize_structured(current, fallback="unknown", allow_equals=True)
    safe_shadow = _sanitize_structured(shadow, fallback="unresolved", allow_equals=True)
    safe_outcome = _sanitize_structured(outcome or shadow, fallback="unresolved", allow_equals=True)
    safe_reason = _sanitize_structured(reason or outcome or "mismatch", fallback="mismatch", allow_equals=True)
    safe_summary = sanitize_summary(summary or reason or outcome or "mismatch", fallback="redacted")
    record = ShadowMismatch(
        reader=safe_reader,
        digest=safe_digest,
        failed_component=safe_comp,
        current=safe_current,
        shadow=safe_shadow,
        outcome=safe_outcome,
        reason=safe_reason,
        summary=safe_summary,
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
                summary=reason or outcome,
            )
    return tuple(out)
