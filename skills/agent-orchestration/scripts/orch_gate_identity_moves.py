"""Pure repository-move detection, base repo_transfers validation, R2-5 exception, and S1/S2/S5 recovery."""

from dataclasses import dataclass
from enum import Enum, auto
import re

REPO_TRANSFERS_BASE_ONLY = "put preferences.review.repo_transfers in base assets.yaml"

_SHELL_UNSAFE = re.compile(r"[^\w@%+=:,./-]", re.ASCII)
_HOST_AUTH = re.compile(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?")
_REPO_SEGMENTS = re.compile(r"[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+")
_ROUTE_SUFFIX = re.compile(r"(?:/-)?/(?:pulls?|pull-requests|merge_requests|issues)/[0-9]+(?:/.*)?$", re.I | re.ASCII)
_GITLAB_SEPARATOR = "/-/"


def _quote_arg(text: str) -> str:
    if not text:
        return "''"
    if not _SHELL_UNSAFE.search(text):
        return text
    return "'" + text.replace("'", "'\"'\"'") + "'"


def _valid_move_port(authority: str) -> bool:
    _, sep, port = authority.partition(":")
    if not sep:
        return True
    if not port or (len(port) > 1 and port.startswith("0")):
        return False
    number = int(port)
    return 0 < number <= 65535


def parse_repo_endpoint(value) -> tuple[str, str, str] | None:
    """Validate and normalize a scheme-less, item-less repository endpoint into (full, authority, path)."""
    if not isinstance(value, str) or not value or value != value.strip() or not value.isprintable():
        return None
    if any(marker in value for marker in ("://", "#", "?", "@", "\\")) or any(ch.isspace() for ch in value):
        return None
    if _GITLAB_SEPARATOR in value or _ROUTE_SUFFIX.search(value):
        return None
    host_raw, sep, path = value.partition("/")
    if not sep or not host_raw or not path:
        return None
    host = host_raw.lower()
    if ".." in host or host.endswith(".") or not _HOST_AUTH.fullmatch(host) or not _valid_move_port(host):
        return None
    host_only = host.partition(":")[0]
    if "." not in host_only and ":" not in host and host_only != "localhost":
        return None
    if path.endswith(".git") or path.endswith("/") or not _REPO_SEGMENTS.fullmatch(path):
        return None
    segments = path.split("/")
    if any(seg in ("", ".", "..") for seg in segments):
        return None
    if host == "github.com":
        path = path.lower()
    return f"{host}/{path}", host, path


def normalize_repo_endpoint(value) -> str | None:
    """Return normalized 'authority/path' for a repository endpoint, or None if invalid."""
    parsed = parse_repo_endpoint(value)
    return parsed[0] if parsed is not None else None


@dataclass(frozen=True, slots=True)
class TransferMapResult:
    """Validated base-only preferences.review.repo_transfers map."""

    valid: bool
    transfers: tuple[tuple[str, str], ...]
    errors: tuple[str, ...]

    def as_dict(self) -> dict[str, str]:
        return dict(self.transfers)

    def canonical_endpoint(self, endpoint: str) -> str | None:
        normalized = normalize_repo_endpoint(endpoint)
        if normalized is None:
            return None
        if not self.valid:
            return normalized
        mapping = dict(self.transfers)
        return mapping.get(normalized, normalized)

    def connects(self, left: str, right: str) -> bool:
        if not self.valid:
            return False
        left_norm = normalize_repo_endpoint(left)
        right_norm = normalize_repo_endpoint(right)
        if left_norm is None or right_norm is None or left_norm == right_norm:
            return False
        mapping = dict(self.transfers)
        return mapping.get(left_norm, left_norm) == mapping.get(right_norm, right_norm)


def _find_cycles_and_chains(mapping: dict[str, str]) -> list[str]:
    errors: list[str] = []
    seen_cycles: set[tuple[str, ...]] = set()
    for start in sorted(mapping):
        trail = [start]
        nxt = mapping[start]
        while nxt in mapping and nxt not in trail:
            trail.append(nxt)
            nxt = mapping[nxt]
        if nxt in trail:
            cycle_slice = trail[trail.index(nxt):]
            canonical_cycle = tuple(sorted(cycle_slice))
            if canonical_cycle not in seen_cycles:
                seen_cycles.add(canonical_cycle)
                errors.append(f"cycle in repo_transfers involving {' -> '.join((*cycle_slice, nxt))}")
        elif len(trail) > 1:
            errors.append(f"chain in repo_transfers is forbidden: {' -> '.join((*trail, nxt))}")
    return errors


def _normalize_contradictions(contradictions: frozenset[tuple[str, str]]) -> frozenset[tuple[str, str]]:
    normalized: set[tuple[str, str]] = set()
    for left, right in contradictions:
        a = normalize_repo_endpoint(left)
        b = normalize_repo_endpoint(right)
        if a and b:
            normalized.add((a, b))
            normalized.add((b, a))
    return frozenset(normalized)


def validate_repo_transfers(
    value,
    *,
    has_harness_override: bool = False,
    contradictions: frozenset[tuple[str, str]] = frozenset(),
) -> TransferMapResult:
    """Validate unmerged base preferences.review.repo_transfers (S6)."""
    errors: list[str] = []
    if has_harness_override:
        errors.append(REPO_TRANSFERS_BASE_ONLY)
    if not isinstance(value, dict):
        errors.append("preferences.review.repo_transfers must be a mapping")
        return TransferMapResult(valid=False, transfers=(), errors=tuple(errors))

    normalized_map: dict[str, str] = {}
    targets: dict[str, str] = {}
    blocked_pairs = _normalize_contradictions(contradictions)

    for raw_old, raw_new in value.items():
        old_parsed = parse_repo_endpoint(raw_old)
        new_parsed = parse_repo_endpoint(raw_new)
        if old_parsed is None or new_parsed is None:
            errors.append(f"malformed repo_transfers entry {raw_old!r} -> {raw_new!r}")
            continue
        old_ep, old_auth, _ = old_parsed
        new_ep, new_auth, _ = new_parsed
        if old_ep == new_ep:
            errors.append(f"self-mapping cycle in repo_transfers: {old_ep}")
            continue
        if old_auth != new_auth:
            errors.append(f"cross-authority transfer is forbidden: {old_ep} -> {new_ep}")
            continue
        if old_ep in normalized_map:
            errors.append(f"duplicate source endpoint in repo_transfers: {old_ep}")
            continue
        if new_ep in targets:
            errors.append(f"duplicate target endpoint in repo_transfers: {new_ep}")
            continue
        if (old_ep, new_ep) in blocked_pairs:
            errors.append(f"contradictory evidence rejects repo_transfers edge: {old_ep} -> {new_ep}")
            continue
        normalized_map[old_ep] = new_ep
        targets[new_ep] = old_ep

    errors.extend(_find_cycles_and_chains(normalized_map))
    if errors:
        return TransferMapResult(valid=False, transfers=(), errors=tuple(errors))
    return TransferMapResult(valid=True, transfers=tuple(sorted(normalized_map.items())), errors=())


class MoveOutcome(Enum):
    NOT_APPLICABLE = auto()
    SAME_PATH = auto()
    INDEPENDENT_AUTHORITY = auto()
    UNRELATED_PROJECTS = auto()
    VERIFIED_TRANSFER = auto()
    R25_TWO_REMOTE_EXCEPTION = auto()
    MOVE_HOLD = auto()
    AMBIGUOUS_MOVE_HOLD = auto()
    INVALID_TRANSFER_CONFIG = auto()
    CONTRADICTORY_HOLD = auto()


@dataclass(frozen=True, slots=True)
class MoveEndpoint:
    """Normalized endpoint facts for one side of a repository-move comparison."""

    authority: str | None
    repo_path: str | None
    item_token: str | None
    canonical_project: str | None
    key_complete: bool = False
    proven_endpoint: bool = False
    contradictory: bool = False


@dataclass(frozen=True, slots=True)
class MoveContext:
    """Validated transfer config and checkout facts for move classification."""

    transfers: TransferMapResult = TransferMapResult(valid=True, transfers=(), errors=())
    common_commits: bool = False
    effective_fetch_remotes: tuple[str, ...] = ()
    contradictory_evidence: bool = False
    ambiguous_endpoints: bool = False


@dataclass(frozen=True, slots=True)
class MoveDecision:
    """Classification of a candidate pair under H3 move rules and R2-5 accepted risk."""

    outcome: MoveOutcome
    relation: str
    old_endpoint: str | None = None
    new_endpoint: str | None = None
    representative: str | None = None
    used_r25_exception: bool = False
    reason: str = ""


def _endpoint_from_side(side: MoveEndpoint) -> tuple[str, str, str] | None:
    if not (isinstance(side.authority, str) and isinstance(side.repo_path, str)):
        return None
    return parse_repo_endpoint(f"{side.authority}/{side.repo_path}")


def evaluate_move(
    request: MoveEndpoint,
    candidate: MoveEndpoint,
    context: MoveContext,
) -> MoveDecision:
    """Evaluate plausible repository move continuity, R2-5 accepted risk, or 3/MOVE hold."""
    both_complete = request.key_complete and candidate.key_complete
    if not request.item_token or not candidate.item_token or request.item_token != candidate.item_token:
        return MoveDecision(
            outcome=MoveOutcome.NOT_APPLICABLE,
            relation="distinct" if both_complete else "unresolved",
            reason="items do not share a token",
        )
    req_parsed = _endpoint_from_side(request)
    cand_parsed = _endpoint_from_side(candidate)
    if req_parsed is None or cand_parsed is None:
        return MoveDecision(
            outcome=MoveOutcome.NOT_APPLICABLE,
            relation="unresolved",
            reason="missing or invalid repository endpoint",
        )
    req_ep, req_auth, _ = req_parsed
    cand_ep, cand_auth, _ = cand_parsed
    if req_auth != cand_auth:
        return MoveDecision(
            outcome=MoveOutcome.INDEPENDENT_AUTHORITY,
            relation="distinct" if both_complete else "unresolved",
            old_endpoint=cand_ep, new_endpoint=req_ep,
            reason="different authorities are independent repositories",
        )
    if req_ep == cand_ep:
        return MoveDecision(
            outcome=MoveOutcome.SAME_PATH,
            relation="same" if both_complete else "unresolved",
            old_endpoint=cand_ep, new_endpoint=req_ep, representative=req_ep,
            reason="same normalized authority and repository path",
        )

    same_project = (request.canonical_project is not None
                    and request.canonical_project == candidate.canonical_project)
    if not (same_project or context.common_commits):
        return MoveDecision(
            outcome=MoveOutcome.UNRELATED_PROJECTS,
            relation="distinct" if both_complete else "unresolved",
            old_endpoint=cand_ep, new_endpoint=req_ep,
            reason="distinct projects without common commits",
        )

    if not context.transfers.valid:
        return MoveDecision(
            outcome=MoveOutcome.INVALID_TRANSFER_CONFIG,
            relation="unresolved",
            old_endpoint=cand_ep, new_endpoint=req_ep,
            reason="invalid preferences.review.repo_transfers leaves original hold intact",
        )
    if request.contradictory or candidate.contradictory or context.contradictory_evidence:
        return MoveDecision(
            outcome=MoveOutcome.CONTRADICTORY_HOLD,
            relation="unresolved",
            old_endpoint=cand_ep, new_endpoint=req_ep,
            reason="contradictory identity evidence blocks transfer and R2-5 exception",
        )

    if context.ambiguous_endpoints:
        return MoveDecision(
            outcome=MoveOutcome.AMBIGUOUS_MOVE_HOLD,
            relation="unresolved",
            old_endpoint=cand_ep, new_endpoint=req_ep,
            reason="ambiguous endpoints; do not guess a transfer mapping",
        )

    if request.proven_endpoint and candidate.proven_endpoint and context.transfers.connects(cand_ep, req_ep):
        rep = context.transfers.canonical_endpoint(req_ep)
        return MoveDecision(
            outcome=MoveOutcome.VERIFIED_TRANSFER,
            relation="same" if (both_complete and same_project) else "unresolved",
            old_endpoint=cand_ep, new_endpoint=req_ep, representative=rep,
            used_r25_exception=False,
            reason="confirmed base preferences.review.repo_transfers continuity",
        )

    remotes = frozenset(
        norm for raw in context.effective_fetch_remotes if (norm := normalize_repo_endpoint(raw)) is not None
    )
    mapped_nodes = {node for pair in context.transfers.transfers for node in pair}
    if (both_complete and req_ep in remotes and cand_ep in remotes
            and req_ep not in mapped_nodes and cand_ep not in mapped_nodes):
        return MoveDecision(
            outcome=MoveOutcome.R25_TWO_REMOTE_EXCEPTION,
            relation="distinct",
            old_endpoint=cand_ep, new_endpoint=req_ep,
            used_r25_exception=True,
            reason="R2-5 accepted risk: both distinct paths configured simultaneously as effective fetch remotes",
        )

    return MoveDecision(
        outcome=MoveOutcome.MOVE_HOLD,
        relation="unresolved",
        old_endpoint=cand_ep, new_endpoint=req_ep,
        reason="plausible repository move without confirmed continuity",
    )


@dataclass(frozen=True, slots=True)
class MoveHold:
    """Rendered 3/MOVE hold carrying YAML entry, literal action line (S1), S2 replacement, and S5 verb."""

    rc: int
    verb: str
    assets_path: str
    location: str
    yaml_entry: str | None
    replaced_entries: tuple[tuple[str, str], ...]
    data_lines: tuple[str, ...]
    action_line: str
    resulting_map_valid: bool


def _existing_transfer_pairs(existing_transfers) -> tuple[tuple[str, str], ...]:
    if isinstance(existing_transfers, TransferMapResult):
        return existing_transfers.transfers
    if isinstance(existing_transfers, dict):
        items = existing_transfers.items()
    else:
        items = existing_transfers or ()
    pairs: list[tuple[str, str]] = []
    for raw_k, raw_v in items:
        k = normalize_repo_endpoint(raw_k)
        v = normalize_repo_endpoint(raw_v)
        if k and v:
            pairs.append((k, v))
    return tuple(sorted(set(pairs)))


def format_move_hold(
    old_endpoint: str | None,
    new_endpoint: str | None,
    *,
    assets_path: str,
    operation: str = "review",
    existing_transfers=(),
    replay_command: str | None = None,
    ambiguous_endpoints: bool = False,
    repo_dir: str = "checkout",
    ledger: str = "ledger.jsonl",
) -> MoveHold:
    """Render Move recovery hold (S1 exact entry in action line, S2 replace old step, S5 landing verb)."""
    verb = "landing" if operation == "landing" else "review"
    location = "preferences.review.repo_transfers"
    existing_valid = not (isinstance(existing_transfers, TransferMapResult) and not existing_transfers.valid)

    old_parsed = parse_repo_endpoint(old_endpoint) if not ambiguous_endpoints else None
    new_parsed = parse_repo_endpoint(new_endpoint) if not ambiguous_endpoints else None
    if (ambiguous_endpoints or old_parsed is None or new_parsed is None
            or old_parsed[1] != new_parsed[1] or old_parsed[0] == new_parsed[0]):
        inspect_cmd = (
            f"orch.py correct-identity --repo-dir {_quote_arg(repo_dir)} "
            f"--ledger {_quote_arg(ledger)} --dry-run"
        )
        data_lines = (f"assets: {assets_path}", f"location: {location}")
        action_line = (
            f"action: hold {verb}; repository move endpoints are ambiguous; "
            f"inspect identity with {inspect_cmd}"
        )
        return MoveHold(
            rc=3, verb=verb, assets_path=assets_path, location=location,
            yaml_entry=None, replaced_entries=(), data_lines=data_lines,
            action_line=action_line, resulting_map_valid=existing_valid,
        )

    old_ep = old_parsed[0]
    new_ep = new_parsed[0]
    existing = _existing_transfer_pairs(existing_transfers)
    replaced = tuple(
        (k, v) for k, v in existing
        if k == old_ep or v == old_ep or k == new_ep or v == new_ep
    )
    simulated = {k: v for k, v in existing if (k, v) not in replaced}
    simulated[old_ep] = new_ep
    simulated_check = validate_repo_transfers(simulated)

    yaml_entry = f'"{old_ep}": "{new_ep}"'
    replay_tail = f" and rerun {replay_command}" if replay_command else " and rerun the original command"
    data = [f"assets: {assets_path}", f"location: {location}"]
    if replaced:
        old_steps = ", ".join(f'"{rk}": "{rv}"' for rk, rv in replaced)
        data.append(f"replace: {old_steps}")
        data.append(f"  {yaml_entry}")
        action_line = (
            f"action: hold {verb}; if the owner confirms this repository move, "
            f"replace {old_steps} with {yaml_entry} under {location} in {assets_path}{replay_tail}"
        )
    else:
        data.append(f"  {yaml_entry}")
        action_line = (
            f"action: hold {verb}; if the owner confirms this repository move, "
            f"add {yaml_entry} under {location} in {assets_path}{replay_tail}"
        )

    return MoveHold(
        rc=3, verb=verb, assets_path=assets_path, location=location,
        yaml_entry=yaml_entry, replaced_entries=replaced,
        data_lines=tuple(data), action_line=action_line,
        resulting_map_valid=existing_valid and simulated_check.valid,
    )


def apply_move_hold_edit(existing_transfers, hold: MoveHold) -> dict[str, str]:
    """Apply a confirmed MoveHold edit to a base repo_transfers map (used by shadow edit-to-landing simulation)."""
    updated = dict(_existing_transfer_pairs(existing_transfers))
    for rk, _ in hold.replaced_entries:
        updated.pop(rk, None)
    if hold.yaml_entry is not None:
        left, _, right = hold.yaml_entry.partition(": ")
        updated[left.strip('"')] = right.strip('"')
    return updated
