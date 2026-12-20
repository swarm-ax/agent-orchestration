"""Pure locality, policy-history, alias, S3 hold, and H4 manual-control logic for shadow identity."""

from dataclasses import dataclass
from enum import Enum, auto
import re

_SHELL_UNSAFE = re.compile(r"[^\w@%+=:,./-]", re.ASCII)
_HOST_AUTH = re.compile(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?")
_REPO_SEGMENTS = re.compile(r"[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+")
_FULL_COMMIT = re.compile(r"(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})")
COMMIT_WITNESS_FIELDS = ("base", "head", "old_base", "old_head", "delta_from", "candidate_parent")


def _quote_shell_arg(text: str) -> str:
    if not text:
        return "''"
    if not _SHELL_UNSAFE.search(text):
        return text
    return "'" + text.replace("'", "'\"'\"'") + "'"


def _valid_text(value) -> bool:
    return isinstance(value, str) and bool(value.strip()) and value.isprintable()


def _valid_port(authority: str) -> bool:
    _, sep, port = authority.partition(":")
    if not sep:
        return True
    if not port or (len(port) > 1 and port.startswith("0")):
        return False
    number = int(port)
    return 0 < number <= 65535


def _normalize_authority_and_path(authority: str | None, repo_path: str | None) -> tuple[str, str] | None:
    if not (_valid_text(authority) and _valid_text(repo_path)):
        return None
    host = authority.strip().lower()
    if ".." in host or host.endswith(".") or not _HOST_AUTH.fullmatch(host) or not _valid_port(host):
        return None
    host_only = host.partition(":")[0]
    if "." not in host_only and ":" not in host and host_only != "localhost":
        return None
    path = repo_path.strip()
    if path.endswith(".git") or not _REPO_SEGMENTS.fullmatch(path):
        return None
    segments = path.split("/")
    if any(seg in ("", ".", "..") for seg in segments):
        return None
    if host == "github.com":
        path = path.lower()
    return host, path


def _normalize_endpoint_text(value: str | None) -> str | None:
    if not _valid_text(value) or "://" in value or "#" in value or "?" in value or "@" in value:
        return None
    host, sep, path = value.strip().partition("/")
    if not sep:
        return None
    normalized = _normalize_authority_and_path(host, path)
    if normalized is None:
        return None
    return f"{normalized[0]}/{normalized[1]}"


def resolve_project_aliases(aliases: dict[str, str] | tuple[tuple[str, str], ...] | None) -> dict[str, str]:
    """Resolve alias chains and assign a deterministic minimum representative to cycles."""
    if not aliases:
        return {}
    raw = dict(aliases)
    resolved: dict[str, str] = {}
    for name in raw:
        if not _valid_text(name):
            continue
        trail: list[str] = []
        current = name
        while current in raw and current not in trail and current not in resolved:
            next_name = raw[current]
            if not _valid_text(next_name):
                break
            trail.append(current)
            current = next_name
        if current in trail:
            target = min(trail[trail.index(current):])
        else:
            target = resolved.get(current, current)
        for member in trail:
            resolved[member] = target
    return resolved


def canonical_project_label(project: str | None, alias_map: dict[str, str]) -> str | None:
    """Return the alias-normalized canonical project label, or None if missing."""
    if not _valid_text(project):
        return None
    return alias_map.get(project, project)


class LocalityWitnessKind(Enum):
    PATH_OR_ALIAS = auto()
    COMMIT_OR_LINEAGE = auto()
    REPO_NAME_HISTORY = auto()
    SCOPED_RELATION = auto()


@dataclass(frozen=True, slots=True)
class LocalityEvidence:
    """Immutable pre-gathered locality facts (no git or filesystem I/O inside pure logic)."""

    aliases: tuple[tuple[str, str], ...] = ()
    checkout_identities: tuple[str, ...] = ()
    present_commits: frozenset[str] = frozenset()
    lineage_commits: frozenset[str] = frozenset()
    declared_repo_history: frozenset[str] = frozenset()
    scoped_relations: frozenset[tuple[str, str]] = frozenset()
    authoritative_projects: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class RowLocalityInput:
    """Normalized request or candidate row facts for locality evaluation."""

    row_id: str
    project: str | None
    item_tokens: tuple[str, ...]
    authority: str | None = None
    repo_path: str | None = None
    path_verified: bool = False
    checkout_identity: str | None = None
    commits: tuple[str, ...] = ()
    lineage_verified: bool = False
    attempt_key: str | None = None
    parent_row_id: str | None = None
    parent_conflict: bool = False
    subject_id: str | None = None


@dataclass(frozen=True, slots=True)
class LocalityResult:
    """Outcome of direct or attempt-aggregated locality evaluation."""

    row_id: str
    local: bool
    same_project: bool
    deny_only: bool
    witnesses: tuple[LocalityWitnessKind, ...]
    canonical_request_project: str | None
    canonical_candidate_project: str | None
    shared_tokens: tuple[str, ...]
    aggregated_from_attempt: bool = False

    @property
    def can_establish_same(self) -> bool:
        return self.same_project and not self.deny_only

    @property
    def can_authorize_transfer(self) -> bool:
        return self.local and not self.deny_only


def _normalized_commits(commits: tuple[str, ...]) -> frozenset[str]:
    return frozenset(c.lower() for c in commits if isinstance(c, str) and _FULL_COMMIT.fullmatch(c))


def _has_scoped_relation(request: RowLocalityInput, candidate: RowLocalityInput, evidence: LocalityEvidence) -> bool:
    if not (_valid_text(request.subject_id) and _valid_text(candidate.subject_id)):
        return False
    pair = (request.subject_id, candidate.subject_id)
    reverse = (candidate.subject_id, request.subject_id)
    return pair in evidence.scoped_relations or reverse in evidence.scoped_relations


def _witness_path_or_checkout(
    request: RowLocalityInput,
    candidate: RowLocalityInput,
    checkout_endpoints: frozenset[str],
) -> tuple[bool, bool]:
    """Return (matched, deny_only) for Witness 1 (path or recorded checkout/fetch identity)."""
    req_ep = _normalize_authority_and_path(request.authority, request.repo_path)
    cand_ep = _normalize_authority_and_path(candidate.authority, candidate.repo_path)
    cand_checkout = _normalize_endpoint_text(candidate.checkout_identity)
    checkout_match = bool(cand_checkout and cand_checkout in checkout_endpoints)
    if checkout_match:
        return True, False
    if req_ep is not None and cand_ep is not None and req_ep == cand_ep:
        deny_only = not (request.path_verified and candidate.path_verified)
        return True, deny_only
    return False, False


def evaluate_direct_locality(
    request: RowLocalityInput,
    candidate: RowLocalityInput,
    evidence: LocalityEvidence,
) -> LocalityResult:
    """Evaluate the 4 direct locality witnesses (H1, A1, H7) without transitive bridging."""
    alias_map = resolve_project_aliases(evidence.aliases)
    req_canon = canonical_project_label(request.project, alias_map)
    cand_canon = canonical_project_label(candidate.project, alias_map)
    shared = tuple(sorted(set(t for t in request.item_tokens if _valid_text(t))
                          & set(t for t in candidate.item_tokens if _valid_text(t))))
    scoped_hit = _has_scoped_relation(request, candidate, evidence)
    if not shared and not scoped_hit:
        return LocalityResult(
            row_id=candidate.row_id, local=False, same_project=False, deny_only=False,
            witnesses=(), canonical_request_project=req_canon,
            canonical_candidate_project=cand_canon, shared_tokens=(),
        )

    if req_canon is not None and cand_canon is not None and req_canon == cand_canon:
        witnesses: list[LocalityWitnessKind] = []
        if request.project != candidate.project:
            witnesses.append(LocalityWitnessKind.PATH_OR_ALIAS)
        if scoped_hit:
            witnesses.append(LocalityWitnessKind.SCOPED_RELATION)
        return LocalityResult(
            row_id=candidate.row_id, local=True, same_project=True, deny_only=False,
            witnesses=tuple(witnesses), canonical_request_project=req_canon,
            canonical_candidate_project=cand_canon, shared_tokens=shared,
        )

    raw_checkouts = (*evidence.checkout_identities, *((request.checkout_identity,) if request.checkout_identity else ()))
    checkout_endpoints = frozenset(
        ep for raw in raw_checkouts if (ep := _normalize_endpoint_text(raw)) is not None
    )
    present_pool = frozenset(c.lower() for c in evidence.present_commits if _FULL_COMMIT.fullmatch(c))
    lineage_pool = frozenset(c.lower() for c in evidence.lineage_commits if _FULL_COMMIT.fullmatch(c))
    history_labels = frozenset(
        lbl for raw in evidence.declared_repo_history
        if _valid_text(raw) for lbl in (raw, canonical_project_label(raw, alias_map)) if lbl
    )

    witnesses = []
    non_deny_only = False

    w1_hit, w1_deny_only = _witness_path_or_checkout(request, candidate, checkout_endpoints)
    if w1_hit:
        witnesses.append(LocalityWitnessKind.PATH_OR_ALIAS)
        if not w1_deny_only:
            non_deny_only = True

    cand_commits = _normalized_commits(candidate.commits)
    if candidate.lineage_verified or bool(cand_commits & (present_pool | lineage_pool)):
        witnesses.append(LocalityWitnessKind.COMMIT_OR_LINEAGE)
        non_deny_only = True

    if (candidate.project in history_labels) or (cand_canon is not None and cand_canon in history_labels):
        witnesses.append(LocalityWitnessKind.REPO_NAME_HISTORY)

    if scoped_hit:
        witnesses.append(LocalityWitnessKind.SCOPED_RELATION)
        non_deny_only = True

    is_local = bool(witnesses)
    deny_only = is_local and not non_deny_only
    return LocalityResult(
        row_id=candidate.row_id, local=is_local, same_project=False, deny_only=deny_only,
        witnesses=tuple(witnesses), canonical_request_project=req_canon,
        canonical_candidate_project=cand_canon, shared_tokens=shared,
    )


def _merge_witnesses(
    existing: tuple[LocalityWitnessKind, ...],
    extra: tuple[LocalityWitnessKind, ...],
) -> tuple[LocalityWitnessKind, ...]:
    seen = list(existing)
    for item in extra:
        if item not in seen:
            seen.append(item)
    return tuple(seen)


def aggregate_locality(
    request: RowLocalityInput,
    candidates: tuple[RowLocalityInput, ...],
    evidence: LocalityEvidence,
) -> tuple[LocalityResult, ...]:
    """Aggregate direct locality across original project and bound attempt; never bridge across projects or items."""
    direct = [evaluate_direct_locality(request, cand, evidence) for cand in candidates]
    by_id = {cand.row_id: (cand, res) for cand, res in zip(candidates, direct)}

    parent_resolved: list[LocalityResult] = []
    for cand, res in zip(candidates, direct):
        if res.local or cand.parent_conflict or not _valid_text(cand.parent_row_id):
            parent_resolved.append(res)
            continue
        parent_entry = by_id.get(cand.parent_row_id)
        if parent_entry is None:
            parent_resolved.append(res)
            continue
        parent_cand, parent_res = parent_entry
        same_orig_project = (res.canonical_candidate_project is not None
                             and res.canonical_candidate_project == parent_res.canonical_candidate_project)
        shared_with_parent = bool(set(res.shared_tokens) & set(parent_res.shared_tokens))
        if (
            parent_res.local
            and same_orig_project
            and not parent_cand.parent_conflict
            and (shared_with_parent or parent_res.witnesses == (LocalityWitnessKind.SCOPED_RELATION,))
        ):
            parent_resolved.append(LocalityResult(
                row_id=res.row_id, local=True, same_project=parent_res.same_project,
                deny_only=parent_res.deny_only, witnesses=parent_res.witnesses,
                canonical_request_project=res.canonical_request_project,
                canonical_candidate_project=res.canonical_candidate_project,
                shared_tokens=res.shared_tokens, aggregated_from_attempt=True,
            ))
        else:
            parent_resolved.append(res)

    attempt_witnesses: dict[tuple[str, str, str], tuple[bool, bool, tuple[LocalityWitnessKind, ...]]] = {}
    project_witnesses: dict[tuple[str, str], tuple[bool, bool, tuple[LocalityWitnessKind, ...]]] = {}

    def record_group(table, key, res: LocalityResult):
        prev = table.get(key)
        if prev is None:
            table[key] = (res.same_project, res.deny_only, res.witnesses)
        else:
            same_p, prev_deny, prev_w = prev
            table[key] = (same_p or res.same_project, prev_deny and res.deny_only, _merge_witnesses(prev_w, res.witnesses))

    for cand, res in zip(candidates, parent_resolved):
        if not res.local or cand.parent_conflict or res.canonical_candidate_project is None:
            continue
        for tok in res.shared_tokens:
            record_group(project_witnesses, (tok, res.canonical_candidate_project), res)
            if _valid_text(cand.attempt_key):
                record_group(attempt_witnesses, (tok, res.canonical_candidate_project, cand.attempt_key), res)

    final_results: list[LocalityResult] = []
    for cand, res in zip(candidates, parent_resolved):
        if res.local or cand.parent_conflict or res.canonical_candidate_project is None or not res.shared_tokens:
            final_results.append(res)
            continue
        inherited = None
        for tok in res.shared_tokens:
            if _valid_text(cand.attempt_key):
                hit = attempt_witnesses.get((tok, res.canonical_candidate_project, cand.attempt_key))
            else:
                hit = project_witnesses.get((tok, res.canonical_candidate_project))
            if hit is not None:
                if inherited is None:
                    inherited = hit
                else:
                    inherited = (inherited[0] or hit[0], inherited[1] and hit[1], _merge_witnesses(inherited[2], hit[2]))
        if inherited is None:
            final_results.append(res)
        else:
            final_results.append(LocalityResult(
                row_id=res.row_id, local=True, same_project=inherited[0], deny_only=inherited[1],
                witnesses=inherited[2], canonical_request_project=res.canonical_request_project,
                canonical_candidate_project=res.canonical_candidate_project,
                shared_tokens=res.shared_tokens, aggregated_from_attempt=True,
            ))
    return tuple(final_results)


@dataclass(frozen=True, slots=True)
class LabelConflictHold:
    """Structured 3/29 or 3/F hold output adhering to A8, S3, and S5."""

    rc: int
    verb: str
    data_lines: tuple[str, ...]
    action_line: str
    next_command: str
    verified_projects: tuple[str, ...]
    historical_excluded: tuple[str, ...]
    a1_verified_project_interaction: str


def verified_project_candidates(
    authoritative_projects: tuple[str, ...],
    historical_only_projects: frozenset[str] = frozenset(),
) -> tuple[str, ...]:
    """Return sorted verified projects from current authoritative Repo-name or verified aliases only."""
    excluded = {name for name in historical_only_projects if _valid_text(name)}
    allowed = {name for name in authoritative_projects if _valid_text(name) and name not in excluded}
    return tuple(sorted(allowed))


def format_label_conflict_hold(
    repo_dir: str,
    ref: str,
    *,
    operation: str = "review",
    ledger: str = "ledger.jsonl",
    catalog: str = "catalog.yaml",
    authoritative_projects: tuple[str, ...] = (),
    historical_only_projects: frozenset[str] = frozenset(),
) -> LabelConflictHold:
    """Format exact 3/29 hold for rnF, xo, and R2-4 Repo-name history conflicts (S3, S5)."""
    verb = "landing" if operation == "landing" else "review"
    verified = verified_project_candidates(authoritative_projects, historical_only_projects)
    next_command = (
        f"orch.py review-round --cap --repo-dir {_quote_shell_arg(repo_dir)} "
        f'--repo-name "$CANONICAL_PROJECT" --ref {_quote_shell_arg(ref)} '
        f"--ledger {_quote_shell_arg(ledger)} --catalog {_quote_shell_arg(catalog)}"
    )
    data_lines = (
        (f"verified projects: {', '.join(_quote_shell_arg(name) for name in verified)}",)
        if verified else ()
    )
    action_line = f"action: hold {verb}; name the canonical project and run {next_command}"
    interaction = (
        "Historical Repo-name declarations (R2-4) are deny-only: they establish locality to hold "
        "with literal --repo-name \"$CANONICAL_PROJECT\" and are excluded from the A1 verified-project "
        "exception. Only current authoritative Repo-name or verified repo_aliases may appear on the "
        "separate verified projects data line, and even then the action line keeps \"$CANONICAL_PROJECT\"."
    )
    return LabelConflictHold(
        rc=3, verb=verb, data_lines=data_lines, action_line=action_line,
        next_command=next_command, verified_projects=verified,
        historical_excluded=tuple(sorted(historical_only_projects)),
        a1_verified_project_interaction=interaction,
    )


def format_r24_history_conflict_hold(
    repo_dir: str,
    ref: str,
    *,
    operation: str = "review",
    ledger: str = "ledger.jsonl",
    catalog: str = "catalog.yaml",
    authoritative_projects: tuple[str, ...] = (),
    declared_repo_history: frozenset[str] = frozenset(),
) -> LabelConflictHold:
    """Format the R2-4 Repo-name deny-only hold (S3), stripping historical-only names from A1 candidates."""
    auth_set = {name for name in authoritative_projects if _valid_text(name)}
    historical_only = frozenset(name for name in declared_repo_history if _valid_text(name) and name not in auth_set)
    return format_label_conflict_hold(
        repo_dir, ref, operation=operation, ledger=ledger, catalog=catalog,
        authoritative_projects=tuple(sorted(auth_set)),
        historical_only_projects=historical_only,
    )


def format_foreign_land_hold(
    repo_dir: str,
    ref: str,
    *,
    risk: str = "low",
    ledger: str = "ledger.jsonl",
    catalog: str = "catalog.yaml",
    authoritative_projects: tuple[str, ...] = (),
    historical_only_projects: frozenset[str] = frozenset(),
) -> LabelConflictHold:
    """Format the 3/F foreignland/sameidland landing retry preserving range variables (S5)."""
    verified = verified_project_candidates(authoritative_projects, historical_only_projects)
    next_command = (
        f"orch.py land-check --repo {_quote_shell_arg(repo_dir)} "
        f'--repo-name "$CANONICAL_PROJECT" --ref {_quote_shell_arg(ref)} '
        f'--risk {_quote_shell_arg(risk)} --base "$REVIEW_BASE" --head "$REVIEW_HEAD" '
        f"--ledger {_quote_shell_arg(ledger)} --catalog {_quote_shell_arg(catalog)}"
    )
    data_lines = (
        (f"verified projects: {', '.join(_quote_shell_arg(name) for name in verified)}",)
        if verified else ()
    )
    action_line = f"action: hold landing; run {next_command}"
    return LabelConflictHold(
        rc=3, verb="landing", data_lines=data_lines, action_line=action_line,
        next_command=next_command, verified_projects=verified,
        historical_excluded=tuple(sorted(historical_only_projects)),
        a1_verified_project_interaction=(
            "Foreign landing retries keep literal --repo-name \"$CANONICAL_PROJECT\" and exclude "
            "historical Repo-name and inferred basenames from A1 verified project candidates."
        ),
    )


class ManualResolutionStatus(Enum):
    RESOLVED = auto()
    MISSING_PROJECT = auto()
    LABEL_CONFLICT = auto()
    CAP_DENIED = auto()
    INAPPLICABLE = auto()


@dataclass(frozen=True, slots=True)
class ManualControlCandidate:
    """One local candidate inspected by the H4 ordinary manual control rule."""

    project: str
    base: str | None
    head: str | None
    on_current_lineage: bool
    full_eligible_review: bool
    matching_implementation: bool = True
    has_controlling_decision: bool = False
    has_pin: bool = False
    has_blocker: bool = False
    has_disputed_authorship: bool = False
    has_other_obligation: bool = False
    contradictory: bool = False


@dataclass(frozen=True, slots=True)
class ManualControlInput:
    """Facts for shadow H4 single-recorded-project resolution on unnamed manual land/plan."""

    explicit_project: str | None
    is_unnamed_manual_land_or_plan: bool
    verified_base: str | None
    verified_head: str | None
    candidates: tuple[ManualControlCandidate, ...] = ()
    possible_spend: int = 0
    spend_limit: int = 2
    require_implementation: bool = True
    known_controlling_history: bool = False
    established_project: str | None = None


@dataclass(frozen=True, slots=True)
class ManualProjectResolution:
    """Single-evaluation H4 project resolution (never persists an alias or uses a basename)."""

    status: ManualResolutionStatus
    resolved_project: str | None
    applicable_projects: tuple[str, ...]
    reason: str
    persist_alias: bool = False
    used_basename: bool = False


def _candidate_has_control(candidate: ManualControlCandidate) -> bool:
    return (
        candidate.has_controlling_decision
        or candidate.has_pin
        or candidate.has_blocker
        or candidate.has_disputed_authorship
        or candidate.has_other_obligation
        or candidate.contradictory
    )


def resolve_ordinary_manual_project(
    facts: ManualControlInput,
    aliases: dict[str, str] | tuple[tuple[str, str], ...] | None = None,
) -> ManualProjectResolution:
    """Shadow H4 rule: resolve one recorded project for unnamed manual land/plan without basename or alias persistence."""
    alias_map = resolve_project_aliases(aliases)
    candidate_projects = tuple(sorted({
        canon for cand in facts.candidates
        if (canon := canonical_project_label(cand.project, alias_map)) is not None
    }))

    explicit = canonical_project_label(facts.explicit_project, alias_map)
    if explicit is not None:
        conflicting = [proj for proj in candidate_projects if proj != explicit]
        if conflicting:
            return ManualProjectResolution(
                status=ManualResolutionStatus.LABEL_CONFLICT, resolved_project=None,
                applicable_projects=candidate_projects,
                reason="explicit project conflicts with local candidate history",
            )
        if facts.possible_spend >= facts.spend_limit:
            return ManualProjectResolution(
                status=ManualResolutionStatus.CAP_DENIED, resolved_project=None,
                applicable_projects=candidate_projects,
                reason="established explicit project is at or above spend limit",
            )
        return ManualProjectResolution(
            status=ManualResolutionStatus.INAPPLICABLE, resolved_project=None,
            applicable_projects=candidate_projects,
            reason="explicit project supplied; unnamed H4 rule not needed",
        )

    if not facts.is_unnamed_manual_land_or_plan:
        return ManualProjectResolution(
            status=ManualResolutionStatus.INAPPLICABLE, resolved_project=None,
            applicable_projects=candidate_projects,
            reason="operation is not an unnamed manual land or plan",
        )

    controlling = (
        facts.known_controlling_history
        or facts.possible_spend >= facts.spend_limit
        or any(_candidate_has_control(cand) for cand in facts.candidates)
    )
    if controlling:
        established = canonical_project_label(facts.established_project, alias_map)
        if established is not None and facts.possible_spend >= facts.spend_limit and len(candidate_projects) <= 1:
            return ManualProjectResolution(
                status=ManualResolutionStatus.CAP_DENIED, resolved_project=None,
                applicable_projects=candidate_projects,
                reason="controlling cap denial on established project disables H4",
            )
        return ManualProjectResolution(
            status=ManualResolutionStatus.MISSING_PROJECT, resolved_project=None,
            applicable_projects=candidate_projects,
            reason="controlling history, spend at limit, or obligation disables H4",
        )

    has_blank_project = any(
        canonical_project_label(cand.project, alias_map) is None for cand in facts.candidates
    )
    if has_blank_project or len(candidate_projects) != 1:
        return ManualProjectResolution(
            status=ManualResolutionStatus.MISSING_PROJECT, resolved_project=None,
            applicable_projects=candidate_projects,
            reason="H4 requires exactly one recorded project among local candidates",
        )

    if not (_valid_text(facts.verified_base) and _valid_text(facts.verified_head)):
        return ManualProjectResolution(
            status=ManualResolutionStatus.MISSING_PROJECT, resolved_project=None,
            applicable_projects=candidate_projects,
            reason="missing independently verified landing base or head",
        )

    qualifying = [
        cand for cand in facts.candidates
        if cand.base == facts.verified_base
        and cand.head == facts.verified_head
        and cand.on_current_lineage
        and cand.full_eligible_review
        and (not facts.require_implementation or cand.matching_implementation)
        and not cand.contradictory
    ]
    if not qualifying:
        return ManualProjectResolution(
            status=ManualResolutionStatus.MISSING_PROJECT, resolved_project=None,
            applicable_projects=candidate_projects,
            reason="no full eligible review of exact verified landing base and head on current lineage",
        )

    return ManualProjectResolution(
        status=ManualResolutionStatus.RESOLVED, resolved_project=candidate_projects[0],
        applicable_projects=candidate_projects,
        reason="single recorded project resolved for this evaluation only",
        persist_alias=False, used_basename=False,
    )
