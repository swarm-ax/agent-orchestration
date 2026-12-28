"""Pure shadow plan refSw (A3) scoped transfer edge."""

from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
import re


_PLAN_AUTH = re.compile(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?")
_PLAN_PATH = re.compile(r"[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+")
_PLAN_NUMERIC = re.compile(r"[1-9][0-9]*")
_PLAN_SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_PLAN_SHELL_UNSAFE = re.compile(r"[^\w@%+=:,./-]", re.ASCII)
_PLAN_BASE_VAR = '"$REVIEW_BASE"'
_PLAN_HEAD_VAR = '"$REVIEW_HEAD"'
_PLAN_PROJECT_VAR = '"$CANONICAL_PROJECT"'
_PLAN_PROVEN_REPO_SOURCES = frozenset(("fetch", "live"))
_PLAN_SHORT_SPELLING = re.compile(r"(?:pr[-_ #]+|#)?[0-9]+", re.I | re.ASCII)


@dataclass(frozen=True, slots=True)
class PlanEdgeDiagnostic:
    reader: str
    digest: str | None
    failed_component: str | None
    relation: str
    reason: str
    edge_kind: str = "plan_ref_switch"
    current: str | None = None
    shadow: str | None = None

    def __post_init__(self):
        if not isinstance(self.reader, str) or not self.reader.strip() or not self.reader.isprintable():
            raise ValueError("reader must be a non-empty printable string")

    @property
    def effective_shadow(self) -> str:
        return self.relation if self.shadow is None else self.shadow

    def to_dict(self) -> dict[str, str | None]:
        record: dict[str, str | None] = {
            "reader": self.reader,
            "edge_kind": self.edge_kind,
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
class PlanLedgerRow:
    row: object
    event: str
    base: str | None = None
    head: str | None = None
    digest: str | None = None
    position: int | None = None
    raw_ref: str | None = None


@dataclass(frozen=True, slots=True)
class PlanScope:
    local_id: str
    canonical_project: str
    scope_digest: str
    base: str
    head: str
    chain_tip: str
    reviewed_heads: tuple[str, ...]
    position: int | None = None
    stream_index: int = 0


@dataclass(frozen=True, slots=True)
class PlanChangeBinding:
    scope_digest: str
    project: str
    base: str
    head: str
    target: str
    plan_ref: str
    verified_target_proof: bool = False


@dataclass(frozen=True, slots=True)
class PlanRefSwitchResult:
    matched: bool
    identity: object
    diagnostic: PlanEdgeDiagnostic
    denial_only: bool = True
    carries_restriction: bool = False
    coverage_recheck_required: bool = True
    binding_verified: bool = False
    plan_scope: PlanScope | None = None
    hold_command: str | None = None
    hold_action: str | None = None
    exclusion_reason: str | None = None


def _plan_safe_str(value) -> bool:
    return isinstance(value, str) and bool(value.strip()) and value.isprintable() and value == value.strip()


def _plan_sha(value) -> str | None:
    if not isinstance(value, str):
        return None
    lowered = value.strip().lower()
    return lowered if _PLAN_SHA.fullmatch(lowered) else None


def _plan_shell_quote(value: str) -> str:
    if not value:
        return "''"
    if _PLAN_SHELL_UNSAFE.search(value) is None:
        return value
    return "'" + value.replace("'", "'\"'\"'") + "'"


def _plan_canon_project(project: str | None, aliases: Mapping[str, str] | None) -> str | None:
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


def _plan_authority(host: str, *, strip_default_port: str | None = None) -> str | None:
    lowered = host.lower()
    if not _PLAN_AUTH.fullmatch(lowered) or ".." in lowered:
        return None
    if "." not in lowered and ":" not in lowered and lowered != "localhost":
        return None
    name, sep, port = lowered.partition(":")
    if not name or name.endswith("."):
        return None
    if port:
        if port.startswith("0") or len(port) > 5 or not 0 < int(port) <= 65535:
            return None
        return name if (strip_default_port and port == strip_default_port) else f"{name}{sep}{port}"
    return name


def _plan_canonical_target(raw) -> tuple[str, str, str, tuple[str, str]] | None:
    if not _plan_safe_str(raw) or "@" in raw or "://" in raw or "?" in raw:
        return None
    repo_part, sep, item = raw.partition("#")
    if not sep or "#" in item or not _PLAN_NUMERIC.fullmatch(item):
        return None
    raw_host, slash, raw_path = repo_part.partition("/")
    if not slash:
        return None
    authority = _plan_authority(raw_host)
    if authority is None:
        return None
    if not _PLAN_PATH.fullmatch(raw_path) or {".", ".."}.intersection(raw_path.split("/")) or raw_path.endswith(".git"):
        return None
    path = raw_path.lower() if authority == "github.com" else raw_path
    policy_host = _plan_authority(raw_host, strip_default_port="443") or authority
    policy_path = path.lower() if policy_host == "github.com" else path
    return authority, path, item, (f"{policy_host}/{policy_path}", item)


def format_refsw_hold_command(
    *,
    plan_ref: str,
    repo_dir: str = "checkout",
    base: str | None = None,
    head: str | None = None,
    ledger: str = "ledger.jsonl",
    catalog: str = "catalog.yaml",
) -> str:
    """Format the exact A3 refSw hold command, substituting verified B/F SHAs when available."""
    base_arg = _plan_sha(base) or _PLAN_BASE_VAR
    head_arg = _plan_sha(head) or _PLAN_HEAD_VAR
    return (
        "orch.py review-round --cap "
        f"--repo-dir {_plan_shell_quote(repo_dir)} "
        f"--repo-name {_PLAN_PROJECT_VAR} "
        f"--ref {_plan_shell_quote(plan_ref)} "
        f"--base {base_arg} "
        f"--head {head_arg} "
        f"--ledger {_plan_shell_quote(ledger)} "
        f"--catalog {_plan_shell_quote(catalog)}"
    )


def format_refsw_hold_action(
    *,
    operation: str,
    plan_ref: str,
    new_ref: str,
    repo_dir: str = "checkout",
    base: str | None = None,
    head: str | None = None,
    ledger: str = "ledger.jsonl",
    catalog: str = "catalog.yaml",
) -> str:
    """Format the 29 hold action naming old and new refs without suggesting a self alias."""
    verb = "landing" if operation == "land" else "review"
    cmd = format_refsw_hold_command(
        plan_ref=plan_ref, repo_dir=repo_dir, base=base, head=head, ledger=ledger, catalog=catalog,
    )
    return f"action: hold {verb}; local plan {_plan_shell_quote(plan_ref)} overlaps {_plan_shell_quote(new_ref)}; run {cmd}"


def _plan_is_ancestor(
    older: str,
    newer: str,
    lineage: Collection[tuple[str, str]] | Callable[[str, str], bool] | None,
) -> bool:
    a, b = _plan_sha(older), _plan_sha(newer)
    if not a or not b:
        return False
    if a == b:
        return True
    if lineage is None:
        return False
    if callable(lineage):
        return bool(lineage(a, b))
    normalized = {(_plan_sha(x), _plan_sha(y)) for x, y in lineage}
    if (a, b) in normalized:
        return True
    frontier, visited = [a], {a}
    while frontier:
        cur = frontier.pop()
        for src, dst in normalized:
            if src == cur and dst and dst not in visited:
                if dst == b:
                    return True
                visited.add(dst)
                frontier.append(dst)
    return False


def _plan_local_identity(c, row, aliases: Mapping[str, str] | None) -> tuple[str, str] | None:
    d = getattr(row, "derivation", None)
    if d is None or not d.complete:
        return None
    if not (isinstance(d.kind, c.Valid) and str(d.kind.value) == "local"):
        return None
    project = _plan_canon_project(str(d.project.value), aliases)
    local_id = str(d.item.value)
    return (project, local_id) if project and local_id else None


def _plan_is_forge_shaped(c, row) -> bool:
    d = getattr(row, "derivation", None)
    if d is None:
        return False
    if isinstance(d.kind, c.Valid) and str(d.kind.value) == "local":
        return False
    if isinstance(d.authority, c.Valid) or isinstance(d.route, c.Valid):
        return True
    return any(
        w.source.shape.endswith("." + tag)
        for w in d.witnesses
        for tag in ("web", "hash", "short", "pr", "flattened", "transport", "candidate")
    )


def _plan_proven_forge_coords(c, row) -> tuple[str | None, str | None, str | None]:
    d = getattr(row, "derivation", None)
    if d is None:
        return None, None, None
    if not (isinstance(d.authority, c.Valid) and isinstance(d.path, c.Valid) and isinstance(d.item, c.Valid)):
        return None, None, None
    if str(d.authority.source.shape) not in _PLAN_PROVEN_REPO_SOURCES or str(d.path.source.shape) not in _PLAN_PROVEN_REPO_SOURCES:
        return None, None, None
    auth = _plan_authority(str(d.authority.value), strip_default_port="443")
    if auth is None:
        return None, None, None
    raw_path = str(d.path.value)
    path = raw_path.lower() if auth == "github.com" else raw_path
    return auth, path, str(d.item.value)


def _plan_exact_spellings(row) -> set[str]:
    return {
        key[9:] for key in row.keys
        if key.startswith("spelling:") and not _PLAN_SHORT_SPELLING.fullmatch(key[9:])
    }


def _plan_is_explicit_issue(c, d) -> bool:
    return (
        (isinstance(d.route, c.Valid) and str(d.route.value).lower() == "issues")
        or (isinstance(d.kind, c.Valid) and str(d.kind.value) == "issue")
    )


def _plan_same_forge_request(c, request_row, entry_row, aliases: Mapping[str, str] | None) -> bool:
    rd, ed = getattr(request_row, "derivation", None), getattr(entry_row, "derivation", None)
    if rd is None or ed is None or not (isinstance(rd.project, c.Valid) and isinstance(ed.project, c.Valid)):
        return False
    req_proj = _plan_canon_project(str(rd.project.value), aliases)
    ent_proj = _plan_canon_project(str(ed.project.value), aliases)
    if not req_proj or req_proj != ent_proj:
        return False
    req_proven = _plan_proven_forge_coords(c, request_row)
    ent_proven = _plan_proven_forge_coords(c, entry_row)
    if all(req_proven) and all(ent_proven):
        if req_proven != ent_proven:
            return False
        if req_proven[0] != "github.com" and (_plan_is_explicit_issue(c, rd) or _plan_is_explicit_issue(c, ed)):
            return False
        return True
    if all(req_proven) or all(ent_proven):
        return False
    ri = str(rd.item.value) if isinstance(rd.item, c.Valid) else None
    ei = str(ed.item.value) if isinstance(ed.item, c.Valid) else None
    if ri is None or ei is None or ri != ei:
        return False
    return bool(_plan_exact_spellings(request_row) & _plan_exact_spellings(entry_row))


def index_plan_scopes(
    c,
    entries: Sequence[PlanLedgerRow],
    *,
    lineage: Collection[tuple[str, str]] | Callable[[str, str], bool] | None = None,
    aliases: Mapping[str, str] | None = None,
) -> tuple[PlanScope, ...]:
    """Index local implementation scopes with complete reviewed chains on the same base."""
    scopes: list[PlanScope] = []
    reviews_by_plan: dict[tuple[str, str, str], list[tuple[int, int | None, str]]] = {}
    for idx, entry in enumerate(entries):
        if entry.event != "review-round":
            continue
        ident = _plan_local_identity(c, entry.row, aliases)
        base, head = _plan_sha(entry.base), _plan_sha(entry.head)
        if ident and base and head and base != head:
            reviews_by_plan.setdefault((ident[0], ident[1], base), []).append((idx, entry.position, head))

    for idx, entry in enumerate(entries):
        if entry.event != "implementation":
            continue
        ident = _plan_local_identity(c, entry.row, aliases)
        base, head = _plan_sha(entry.base), _plan_sha(entry.head)
        if not ident or not base or not head or base == head or not _plan_safe_str(entry.digest):
            continue
        project, local_id = ident
        chain = [
            r_head for r_idx, r_pos, r_head in reviews_by_plan.get((project, local_id, base), ())
            if (r_pos > entry.position if (r_pos is not None and entry.position is not None) else r_idx > idx)
        ]
        if not chain:
            continue
        cursor = head
        valid_chain = True
        for reviewed_head in chain:
            if not _plan_is_ancestor(cursor, reviewed_head, lineage):
                valid_chain = False
                break
            cursor = reviewed_head
        if not valid_chain:
            continue
        scopes.append(PlanScope(
            local_id, project, entry.digest, base, head, cursor, tuple(chain),
            position=entry.position, stream_index=idx,
        ))
    return tuple(scopes)


def validate_plan_change_binding(
    binding: PlanChangeBinding | None,
    *,
    plan_scope: PlanScope,
    request_target: str | None,
    request_project: str | None,
    request_base: str | None,
    request_head: str | None,
    lineage: Collection[tuple[str, str]] | Callable[[str, str], bool] | None = None,
    aliases: Mapping[str, str] | None = None,
) -> tuple[bool, str | None]:
    """Validate explicit verified plan->change binding (digest, project, range, proven target)."""
    if binding is None:
        return False, "missing_binding"
    if not binding.verified_target_proof:
        return False, "unverified_target"
    if binding.scope_digest != plan_scope.scope_digest or binding.plan_ref != plan_scope.local_id:
        return False, "scope_digest_mismatch"
    bind_proj = _plan_canon_project(binding.project, aliases)
    req_proj = _plan_canon_project(request_project, aliases)
    if not bind_proj or bind_proj != plan_scope.canonical_project or bind_proj != req_proj:
        return False, "project_mismatch"
    b_base, b_head = _plan_sha(binding.base), _plan_sha(binding.head)
    r_base, r_head = _plan_sha(request_base), _plan_sha(request_head)
    if not (b_base and b_head and r_base and r_head) or b_base != plan_scope.base or (b_base, b_head) != (r_base, r_head):
        return False, "range_mismatch"
    if not _plan_is_ancestor(plan_scope.chain_tip, b_head, lineage):
        return False, "lineage_mismatch"
    parsed_bind = _plan_canonical_target(binding.target)
    parsed_req = _plan_canonical_target(request_target)
    if parsed_bind is None or parsed_req is None:
        return False, "target_mismatch"
    if parsed_bind[3] != parsed_req[3]:
        return False, "target_mismatch"
    return True, None


def _plan_has_independent_boundary(
    c, request_row, entries: Sequence[PlanLedgerRow], plan: PlanScope, *, lineage, aliases,
) -> bool:
    """True if the requested forge item already owns an independent implementation boundary."""
    for idx, entry in enumerate(entries):
        if entry.event != "implementation":
            continue
        if _plan_local_identity(c, entry.row, aliases) is not None:
            continue
        if not _plan_same_forge_request(c, request_row, entry.row, aliases):
            continue
        e_base, e_head = _plan_sha(entry.base), _plan_sha(entry.head)
        if not (e_base and e_head):
            continue
        precedes = (
            entry.position < plan.position
            if (entry.position is not None and plan.position is not None)
            else idx < plan.stream_index
        )
        if precedes or e_base != plan.base or not _plan_is_ancestor(plan.head, e_head, lineage):
            return True
    return False


def _plan_refsw_miss(c, reader: str, reason: str, current: str | None) -> PlanRefSwitchResult:
    diag = PlanEdgeDiagnostic(reader, None, None, c.SameItem.DISTINCT.value, reason, current=current)
    return PlanRefSwitchResult(
        False, c.Identity(c.SameItem.DISTINCT, c.Reason.DIFFERENT), diag,
        denial_only=True, carries_restriction=False, coverage_recheck_required=False, exclusion_reason=reason,
    )


def _plan_match_candidates(c, request_row, entries, plans, *, eff_base, eff_head, lineage, aliases):
    matches: list[PlanScope] = []
    exclusion: str | None = None
    for plan in plans:
        if eff_base in (plan.head, plan.chain_tip) or eff_base in plan.reviewed_heads or (
            eff_base != plan.base and _plan_is_ancestor(plan.head, eff_base, lineage)
        ):
            exclusion = exclusion or "stacked_child"
            continue
        if eff_base != plan.base:
            exclusion = exclusion or "base_mismatch"
            continue
        if not _plan_is_ancestor(plan.chain_tip, eff_head, lineage):
            exclusion = exclusion or "independent_sibling"
            continue
        if _plan_has_independent_boundary(c, request_row, entries, plan, lineage=lineage, aliases=aliases):
            exclusion = exclusion or "already_identified_forge"
            continue
        matches.append(plan)
    return matches, exclusion


def evaluate_plan_refsw(
    c,
    request_row,
    entries: Sequence[PlanLedgerRow],
    *,
    request_raw_ref: str,
    same_checkout: bool = True,
    supplied_base: str | None = None,
    supplied_head: str | None = None,
    checkout_target_base: str | None = None,
    checkout_tip: str | None = None,
    lineage: Collection[tuple[str, str]] | Callable[[str, str], bool] | None = None,
    binding: PlanChangeBinding | None = None,
    aliases: Mapping[str, str] | None = None,
    operation: str = "review",
    repo_dir: str = "checkout",
    ledger: str = "ledger.jsonl",
    catalog: str = "catalog.yaml",
    reader: str = "plan_ref_switch",
    current: str | None = None,
) -> PlanRefSwitchResult:
    """Evaluate A3 refSw scoped transfer from an indexed local plan to a newly named forge change."""
    if not same_checkout:
        return _plan_refsw_miss(c, reader, "different_checkout", current)
    if not _plan_is_forge_shaped(c, request_row):
        return _plan_refsw_miss(c, reader, "not_forge_change", current)

    d = request_row.derivation
    req_proj = _plan_canon_project(str(d.project.value), aliases) if isinstance(d.project, c.Valid) else None
    rangeless = supplied_base is None and supplied_head is None
    eff_base = _plan_sha(checkout_target_base if rangeless else supplied_base)
    eff_head = _plan_sha(checkout_tip if rangeless else supplied_head)
    if not eff_base or not eff_head or eff_base == eff_head:
        return _plan_refsw_miss(c, reader, "missing_range", current)

    plans = index_plan_scopes(c, entries, lineage=lineage, aliases=aliases)
    if not plans:
        return _plan_refsw_miss(c, reader, "no_local_plan_scope", current)

    matches, exclusion = _plan_match_candidates(
        c, request_row, entries, plans, eff_base=eff_base, eff_head=eff_head, lineage=lineage, aliases=aliases,
    )
    if not matches:
        return _plan_refsw_miss(c, reader, exclusion or "no_matching_plan", current)

    chain = sorted(matches, key=lambda p: (p.position or 0, p.stream_index))
    if all(p.position is not None for p in chain) and len({(p.canonical_project, p.local_id, p.base) for p in chain}) == 1 and all(
        prev.head != curr.head and _plan_is_ancestor(prev.head, curr.head, lineage) for prev, curr in zip(chain, chain[1:])
    ):
        bound = [p for p in chain if binding is not None and p.scope_digest == binding.scope_digest]
        matches = bound if len(bound) == 1 else chain[-1:]

    if len(matches) > 1:
        plan = matches[0]
        conflict = c.LabelConflict(req_proj or plan.canonical_project, plan.canonical_project)
        diag = PlanEdgeDiagnostic(reader, plan.scope_digest, "plan_ref_switch", c.SameItem.UNRESOLVED.value, "ambiguous_plan_transfer", current=current)
        return PlanRefSwitchResult(True, c.Identity(c.SameItem.UNRESOLVED, conflict), diag, True, True, True, False, None, None, None)

    plan = matches[0]
    cmd = format_refsw_hold_command(
        plan_ref=plan.local_id, repo_dir=repo_dir, base=eff_base, head=eff_head, ledger=ledger, catalog=catalog,
    )
    act = format_refsw_hold_action(
        operation=operation, plan_ref=plan.local_id, new_ref=request_raw_ref,
        repo_dir=repo_dir, base=eff_base, head=eff_head, ledger=ledger, catalog=catalog,
    )
    if not rangeless and binding is not None:
        req_target = request_raw_ref
        fail = c.DerivationFailure
        contradictory_route = (
            (isinstance(d.kind, c.Failed) and d.kind.code in (fail.CONTRADICTORY, fail.MALFORMED))
            or (isinstance(d.route, c.Failed) and d.route.code in (fail.AMBIGUOUS, fail.CONTRADICTORY))
            or (isinstance(d.authority, c.Valid) and str(d.authority.value).lower() != "github.com" and (
                (isinstance(d.route, c.Valid) and str(d.route.value).lower() == "issues")
                or (isinstance(d.kind, c.Valid) and str(d.kind.value) == "issue")
            ))
        )
        if not contradictory_route and _plan_canonical_target(req_target) is None and all(
            isinstance(field, c.Valid) for field in (d.authority, d.path, d.item)
        ):
            req_target = f"{d.authority.value}/{d.path.value}#{d.item.value}"
        ok, bind_err = (False, "contradictory_route") if contradictory_route else validate_plan_change_binding(
            binding, plan_scope=plan, request_target=req_target, request_project=req_proj,
            request_base=eff_base, request_head=eff_head, lineage=lineage, aliases=aliases,
        )
        if ok:
            diag = PlanEdgeDiagnostic(reader, plan.scope_digest, None, c.SameItem.SAME.value, "verified_plan_binding", current=current)
            return PlanRefSwitchResult(True, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED), diag, False, True, True, True, plan, None, None)
        reason_text = bind_err or "invalid_binding"
    else:
        reason_text = "rangeless_denial_only" if rangeless else "refsw_collision"

    conflict = c.LabelConflict(req_proj or plan.canonical_project, plan.canonical_project)
    diag = PlanEdgeDiagnostic(reader, plan.scope_digest, "plan_ref_switch", c.SameItem.UNRESOLVED.value, reason_text, current=current)
    return PlanRefSwitchResult(True, c.Identity(c.SameItem.UNRESOLVED, conflict), diag, True, True, True, False, plan, cmd, act)
