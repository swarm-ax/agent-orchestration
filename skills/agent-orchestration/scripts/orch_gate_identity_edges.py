"""Pure shadow scoped owner edges for preferences.review.legacy_item_refs."""

from collections.abc import Mapping
from dataclasses import dataclass
from enum import Enum
import re


_EDGE_AUTH = re.compile(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?")
_EDGE_PATH = re.compile(r"[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+")
_EDGE_REPO_NAME = re.compile(r"[\w.-]+")
_EDGE_ITEM = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]*")
_EDGE_NUMERIC = re.compile(r"[1-9][0-9]*")
_EDGE_DIGITS = re.compile(r"[0-9]+")
_EDGE_SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_EDGE_CLEAN = re.compile(r"[^A-Za-z0-9._#:-]+")
_EDGE_LAND_KEY = re.compile(r"[^a-z0-9]+")
_EDGE_SHORT = re.compile(r"(?:pr[-_ #]+|#)([0-9]+)", re.I | re.ASCII)
_EDGE_HOSTLESS = re.compile(r"([A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+)#([A-Za-z0-9][A-Za-z0-9_.:-]*)")
_EDGE_WEB_URL = re.compile(
    r"^(https?)://([^/?#@\s]+)/(.+?)(?:/-)?/(pull-requests|pulls?|merge_requests|issues)/([0-9]+)"
    r"(?:/(?:files|commits(?:/[a-fA-F0-9]+)?|changes|diffs|checks|overview|conversation))?/?(?:\?[^#\s]*)?(?:#[^\s]*)?$",
    re.I | re.ASCII,
)
_EDGE_ROUTE_SEG = re.compile(r"/(?:pull-requests|pulls?|merge_requests|issues)/", re.I | re.ASCII)
_EDGE_FLAT_ROUTE = re.compile(
    r"-(pull-requests|pulls?|merge_requests|issues)-([0-9]+)"
    r"(?:-(?:files|commits(?:-[a-fA-F0-9]+)?|changes|diffs|checks|overview|conversation))?$",
    re.I | re.ASCII,
)
_EDGE_OWNER_CONSUMERS = frozenset(("approval_ref", "followup"))
_EDGE_MISSING = object()


class EdgeKind(str, Enum):
    OWNER_LEGACY_REF = "owner_legacy_ref"
    PLAN_REF_SWITCH = "plan_ref_switch"
    LINKED_ISSUE = "linked_issue"


@dataclass(frozen=True, slots=True)
class EdgeDiagnostic:
    reader: str
    edge_kind: EdgeKind
    digest: str | None
    failed_component: str | None
    relation: str
    reason: str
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
            "edge_kind": self.edge_kind.value,
            "digest": self.digest,
            "failed_component": self.failed_component,
            "relation": self.relation,
            "reason": self.reason,
            "shadow": self.effective_shadow,
        }
        if self.current is not None:
            record["current"] = self.current
        return record


def _edge_safe_str(value) -> bool:
    return isinstance(value, str) and bool(value.strip()) and value.isprintable() and value == value.strip()


def _edge_clean_ref(value: str) -> str:
    return _EDGE_CLEAN.sub("-", value.strip()).strip("-")[:64] or "item"


def _edge_land_key(value: str) -> str:
    return _EDGE_LAND_KEY.sub("-", _edge_clean_ref(value).lower()).strip("-")


def _edge_sha(value) -> str | None:
    if not isinstance(value, str):
        return None
    lowered = value.strip().lower()
    return lowered if _EDGE_SHA.fullmatch(lowered) else None


def _edge_valid_repo_name(value) -> bool:
    return isinstance(value, str) and bool(_EDGE_REPO_NAME.fullmatch(value)) and value not in (".", "..")


def _edge_canon_project(project: str | None, aliases: Mapping[str, str] | None) -> str | None:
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


def _edge_authority(host: str, *, strip_default_port: str | None = None) -> str | None:
    lowered = host.lower()
    if not _EDGE_AUTH.fullmatch(lowered) or ".." in lowered:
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


def _edge_path(raw_path: str, authority: str, *, allow_git_suffix: bool = False) -> str | None:
    cleaned = raw_path[:-4] if (allow_git_suffix and raw_path.endswith(".git")) else raw_path
    if not _EDGE_PATH.fullmatch(cleaned) or {".", ".."}.intersection(cleaned.split("/")):
        return None
    if not allow_git_suffix and cleaned.endswith(".git"):
        return None
    return cleaned.lower() if authority == "github.com" else cleaned


def _edge_canonical_target(raw, *, allow_opaque: bool = False) -> tuple[str, str, str, str, tuple[str, str]] | None:
    """Parse canonical HOST/PATH#ITEM into (authority, path, item, normalized, policy_key)."""
    if not _edge_safe_str(raw) or "@" in raw or "://" in raw or "?" in raw:
        return None
    repo_part, sep, item = raw.partition("#")
    if not sep or "#" in item or not _EDGE_ITEM.fullmatch(item):
        return None
    if _EDGE_DIGITS.fullmatch(item):
        if not _EDGE_NUMERIC.fullmatch(item):
            return None
    elif not allow_opaque:
        return None
    raw_host, slash, raw_path = repo_part.partition("/")
    if not slash:
        return None
    authority = _edge_authority(raw_host)
    if authority is None:
        return None
    path = _edge_path(raw_path, authority)
    if path is None:
        return None
    policy_host = _edge_authority(raw_host, strip_default_port="443") or authority
    policy_path = path.lower() if policy_host == "github.com" else path
    return authority, path, item, f"{authority}/{path}#{item}", (f"{policy_host}/{policy_path}", item)


def _edge_parse_web_url(raw: str) -> tuple[str, str, str, str, tuple[str, str]] | None:
    """Parse web route URL into (authority, path, route, item, policy_key)."""
    if not _edge_safe_str(raw):
        return None
    match = _EDGE_WEB_URL.fullmatch(raw)
    if not match:
        return None
    scheme, netloc, raw_path, route_seg, item = match.groups()
    if not _EDGE_NUMERIC.fullmatch(item) or _EDGE_ROUTE_SEG.search(f"/{raw_path}/"):
        return None
    default_port = "443" if scheme.lower() == "https" else "80"
    authority = _edge_authority(netloc, strip_default_port=default_port)
    if authority is None:
        return None
    path = _edge_path(raw_path, authority, allow_git_suffix=True)
    if path is None:
        return None
    return authority, path, route_seg.lower(), item, (f"{authority}/{path}", item)


def _edge_policy_key(ref: str, *, target_authority: str | None = None) -> str | tuple[str, str]:
    if parsed_url := _edge_parse_web_url(ref):
        return parsed_url[4]
    if parsed_target := _edge_canonical_target(ref, allow_opaque=True):
        return parsed_target[4]
    if hostless := _EDGE_HOSTLESS.fullmatch(ref):
        raw_path, item = hostless[1], hostless[2]
        path = raw_path.lower() if target_authority == "github.com" else raw_path
        return f"{path}#{item}"
    return _edge_land_key(ref)


def _edge_valid_policy_ref(ref: str) -> bool:
    if not _edge_safe_str(ref) or "@" in ref:
        return False
    if "://" in ref:
        return _edge_parse_web_url(ref) is not None
    if _edge_canonical_target(ref, allow_opaque=True) is not None:
        return True
    if _EDGE_HOSTLESS.fullmatch(ref):
        return not {".", ".."}.intersection(ref.partition("#")[0].split("/"))
    return ref == _edge_clean_ref(ref)


def _edge_same_policy_key(left: tuple[str, str], right: tuple[str, str]) -> bool:
    return left == right


def _edge_owner_scope_flattened(authority: str, path: str, target_item: str, normalized_target: str, ref: str) -> str:
    if flat := _EDGE_FLAT_ROUTE.search(ref):
        route, num = flat[1].lower(), flat[2]
        if not _EDGE_NUMERIC.fullmatch(num):
            return "unrelated"
        if _EDGE_DIGITS.fullmatch(target_item) and num != target_item:
            return "unrelated"
        if route == "issues" and authority != "github.com":
            return "unrelated"
        base_part = ref[:flat.end(2)]
        expected = {
            _edge_clean_ref(f"{scheme}://{authority}/{path}{mid}/{route}/{target_item}")
            for scheme in ("https", "http") for mid in ("", "/-")
        }
        if (base_part.lower() not in {x.lower() for x in expected}) if authority == "github.com" else (base_part not in expected):
            return "unrelated"
        return "possible"
    if "#" in ref:
        prefix, _, suffix = ref.rpartition("#")
        if _EDGE_DIGITS.fullmatch(suffix):
            if not _EDGE_NUMERIC.fullmatch(suffix) or (_EDGE_DIGITS.fullmatch(target_item) and suffix != target_item):
                return "unrelated"
        if "." in prefix:
            expected_repo = _edge_clean_ref(f"{authority}/{path}")
            if (prefix.lower() != expected_repo.lower()) if authority == "github.com" else (prefix != expected_repo):
                return "unrelated"
        return "possible" if _edge_land_key(ref) == _edge_land_key(normalized_target) else "unscoped"
    return "unscoped"


def _edge_owner_scope(target: tuple[str, str, str, str, tuple[str, str]], ref: str) -> str:
    """Classify a legacy_item_refs ref relative to canonical target."""
    authority, path, target_item, normalized_target, target_pkey = target
    if ref == normalized_target:
        return "canonical"
    if "://" in ref:
        parsed_url = _edge_parse_web_url(ref)
        if parsed_url is None or not _edge_same_policy_key(parsed_url[4], target_pkey):
            return "unrelated"
        return "unrelated" if (parsed_url[2] == "issues" and authority != "github.com") else "possible"
    if parsed_ref := _edge_canonical_target(ref, allow_opaque=True):
        if parsed_ref[4] == target_pkey and parsed_ref[3] == normalized_target:
            return "canonical"
        return "possible" if _edge_same_policy_key(parsed_ref[4], target_pkey) else "unrelated"
    if hostless := _EDGE_HOSTLESS.fullmatch(ref):
        raw_path, item = hostless[1], hostless[2]
        if _EDGE_DIGITS.fullmatch(item) and not _EDGE_NUMERIC.fullmatch(item):
            return "unrelated"
        host_only = _edge_authority(authority, strip_default_port="443") or authority
        norm_path = _edge_path(raw_path, host_only, allow_git_suffix=True)
        if norm_path is None:
            return "unrelated"
        return "possible" if _edge_same_policy_key((f"{host_only}/{norm_path}", item), target_pkey) else "unrelated"
    if short := _EDGE_SHORT.fullmatch(ref):
        if not _EDGE_NUMERIC.fullmatch(short[1]):
            return "unrelated"
        return "unrelated" if (_EDGE_DIGITS.fullmatch(target_item) and short[1] != target_item) else "possible"
    return _edge_owner_scope_flattened(authority, path, target_item, normalized_target, ref)


@dataclass(frozen=True, slots=True)
class LegacyOwnerEdge:
    canonical_target: str
    authority: str
    path: str
    item: str
    policy_key: tuple[str, str]
    repo: str
    canonical_repo: str
    ref: str
    label_key: str | tuple[str, str]
    scope_kind: str
    global_alias: bool = False
    unrestricted_transfer: bool = False


@dataclass(frozen=True, slots=True)
class LegacyOwnerValidation:
    valid: bool
    edges: tuple[LegacyOwnerEdge, ...] = ()
    failed_component: str | None = None
    reason_code: str | None = None
    diagnostic: EdgeDiagnostic | None = None

    def edge_for_target(self, target: str) -> LegacyOwnerEdge | None:
        parsed = _edge_canonical_target(target, allow_opaque=True)
        if parsed is None:
            return None
        return next((edge for edge in self.edges if _edge_same_policy_key(edge.policy_key, parsed[4])), None)

    def edge_for_ref(self, ref: str) -> LegacyOwnerEdge | None:
        if not _edge_safe_str(ref):
            return None
        exact = _edge_policy_key(ref)
        if hit := next((edge for edge in self.edges if edge.label_key == exact), None):
            return hit
        return next(
            (edge for edge in self.edges if edge.label_key == _edge_policy_key(ref, target_authority=edge.authority)),
            None,
        )


@dataclass(frozen=True, slots=True)
class LegacyOwnerMatch:
    matched: bool
    identity: object
    edge: LegacyOwnerEdge | None
    diagnostic: EdgeDiagnostic
    reason_code: str | None = None
    global_alias: bool = False
    unrestricted_transfer: bool = False


def _edge_has_harness_legacy_override(core, raw_assets: Mapping) -> bool:
    harnesses = raw_assets.get("harnesses")
    if not isinstance(harnesses, Mapping):
        return False
    return any(
        isinstance(scope, Mapping) and core._preference(scope, "review.legacy_item_refs", _EDGE_MISSING) is not _EDGE_MISSING
        for scope in harnesses.values()
    )


def _edge_owner_fail(reader: str, reason_code: str, *, current: str | None = None) -> LegacyOwnerValidation:
    diag = EdgeDiagnostic(
        reader, EdgeKind.OWNER_LEGACY_REF, None, "legacy_item_refs", "unresolved", reason_code, current=current,
    )
    return LegacyOwnerValidation(False, (), "legacy_item_refs", reason_code, diag)


def validate_legacy_item_refs_map(
    raw_map,
    *,
    present: bool = True,
    harness_override: bool = False,
    aliases: Mapping[str, str] | None = None,
    reader: str = "legacy_item_refs",
    current: str | None = None,
) -> LegacyOwnerValidation:
    """Validate an extracted base preferences.review.legacy_item_refs map (default {})."""
    if harness_override:
        return _edge_owner_fail(reader, "harness_override", current=current)
    if not present:
        diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, None, None, "distinct", "empty", current=current)
        return LegacyOwnerValidation(True, (), None, None, diag)
    if not isinstance(raw_map, Mapping):
        return _edge_owner_fail(reader, "malformed_map", current=current)

    edges: list[LegacyOwnerEdge] = []
    seen_targets: set[tuple[str, str]] = set()
    seen_labels: set[str | tuple[str, str]] = set()
    seen_hostless: dict[str, bool] = {}
    for raw_target, raw_entry in raw_map.items():
        parsed = _edge_canonical_target(raw_target, allow_opaque=True)
        if parsed is None:
            return _edge_owner_fail(reader, "invalid_target", current=current)
        authority, path, item, norm_target, policy_key = parsed
        if policy_key in seen_targets:
            return _edge_owner_fail(reader, "duplicate_target", current=current)
        if not isinstance(raw_entry, Mapping) or set(raw_entry) != {"repo", "ref"}:
            return _edge_owner_fail(reader, "malformed_entry", current=current)
        repo, ref = raw_entry["repo"], raw_entry["ref"]
        if not _edge_valid_repo_name(repo):
            return _edge_owner_fail(reader, "invalid_repo", current=current)
        if not _edge_valid_policy_ref(ref):
            return _edge_owner_fail(reader, "invalid_ref", current=current)
        scope_kind = _edge_owner_scope(parsed, ref)
        if scope_kind not in ("possible", "unscoped"):
            return _edge_owner_fail(reader, "conflicting_identity", current=current)
        label_key = _edge_policy_key(ref, target_authority=authority)
        if not label_key or label_key == "current-task":
            return _edge_owner_fail(reader, "invalid_ref", current=current)
        if label_key in seen_labels:
            return _edge_owner_fail(reader, "duplicate_label", current=current)
        is_github = policy_key[0].partition("/")[0] == "github.com"
        if hostless := _EDGE_HOSTLESS.fullmatch(ref):
            folded_hostless = f"{hostless[1].lower()}#{hostless[2]}"
            prev_is_gh = seen_hostless.get(folded_hostless)
            if prev_is_gh is not None and (prev_is_gh or is_github):
                return _edge_owner_fail(reader, "duplicate_label", current=current)
            seen_hostless[folded_hostless] = is_github
        seen_targets.add(policy_key)
        seen_labels.add(label_key)
        canon_repo = _edge_canon_project(repo, aliases) or repo
        edges.append(LegacyOwnerEdge(
            norm_target, authority, path, item, policy_key, repo, canon_repo, ref, label_key, scope_kind,
        ))
    diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, None, None, "same" if edges else "distinct", "verified", current=current)
    return LegacyOwnerValidation(True, tuple(edges), None, None, diag)


def validate_legacy_item_refs(
    core,
    raw_assets,
    *,
    aliases: Mapping[str, str] | None = None,
    reader: str = "legacy_item_refs",
    current: str | None = None,
) -> LegacyOwnerValidation:
    """Validate one-to-one canonical target -> {repo, ref} edges from unmerged base assets."""
    if raw_assets is None:
        return validate_legacy_item_refs_map({}, present=False, aliases=aliases, reader=reader, current=current)
    if not isinstance(raw_assets, Mapping):
        return _edge_owner_fail(reader, "malformed_assets", current=current)
    if _edge_has_harness_legacy_override(core, raw_assets):
        return _edge_owner_fail(reader, "harness_override", current=current)
    raw_map = core._preference(raw_assets, "review.legacy_item_refs", _EDGE_MISSING)
    return validate_legacy_item_refs_map(
        raw_map, present=(raw_map is not _EDGE_MISSING), harness_override=False, aliases=aliases, reader=reader, current=current,
    )


def resolve_legacy_owner_edge(
    c,
    validation: LegacyOwnerValidation,
    *,
    target: str,
    expected_project: str | None,
    aliases: Mapping[str, str] | None = None,
    reader: str = "legacy_item_refs",
    current: str | None = None,
) -> LegacyOwnerMatch:
    """Resolve the verified owner edge for one target and verify its project."""
    S, R = c.SameItem, c.Reason
    if not validation.valid:
        contradictory = validation.reason_code in ("harness_override", "conflicting_identity", "duplicate_target", "duplicate_label")
        reason = R.CONTRADICTORY if contradictory else R.MISSING_PROOF
        diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, None, "legacy_item_refs", S.UNRESOLVED.value, validation.reason_code or "invalid", current=current)
        return LegacyOwnerMatch(False, c.Identity(S.UNRESOLVED, reason), None, diag, validation.reason_code)
    edge = validation.edge_for_target(target)
    if edge is None:
        diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, None, None, S.DISTINCT.value, "no_edge", current=current)
        return LegacyOwnerMatch(False, c.Identity(S.DISTINCT, R.DIFFERENT), None, diag, "no_edge")
    canon_expected = _edge_canon_project(expected_project, aliases)
    if canon_expected is None:
        diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, None, "project", S.UNRESOLVED.value, "missing_project", current=current)
        return LegacyOwnerMatch(False, c.Identity(S.UNRESOLVED, R.MISSING_PROJECT), None, diag, "missing_project")
    if edge.canonical_repo != canon_expected:
        diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, None, "project", S.UNRESOLVED.value, "wrong_project", current=current)
        return LegacyOwnerMatch(False, c.Identity(S.UNRESOLVED, R.CONTRADICTORY), None, diag, "wrong_project")
    diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, None, None, S.SAME.value, "verified", current=current)
    return LegacyOwnerMatch(True, c.Identity(S.SAME, R.VERIFIED), edge, diag, None)


def match_legacy_owner_edge(
    c,
    edge: LegacyOwnerEdge | None,
    *,
    consumer: str,
    candidate_repo: str | None,
    candidate_ref: str | None,
    candidate_range: tuple[str | None, str | None] | None = None,
    request_range: tuple[str | None, str | None] | None = None,
    aliases: Mapping[str, str] | None = None,
    reader: str = "legacy_item_refs",
    digest: str | None = None,
    current: str | None = None,
) -> LegacyOwnerMatch:
    """Match an authorized exception approval_ref or followup strictly inside one verified edge."""
    S, R = c.SameItem, c.Reason
    if edge is None:
        diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, digest, None, S.DISTINCT.value, "no_edge", current=current)
        return LegacyOwnerMatch(False, c.Identity(S.DISTINCT, R.DIFFERENT), None, diag, "no_edge")
    if consumer not in _EDGE_OWNER_CONSUMERS:
        diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, digest, "edge_scope", S.DISTINCT.value, "disallowed_consumer", current=current)
        return LegacyOwnerMatch(False, c.Identity(S.DISTINCT, R.DIFFERENT), edge, diag, "disallowed_consumer")
    if _edge_canon_project(candidate_repo, aliases) != edge.canonical_repo:
        diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, digest, "project", S.DISTINCT.value, "wrong_project", current=current)
        return LegacyOwnerMatch(False, c.Identity(S.DISTINCT, R.DIFFERENT), edge, diag, "wrong_project")
    if not _edge_safe_str(candidate_ref) or _edge_policy_key(candidate_ref, target_authority=edge.authority) != edge.label_key:
        diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, digest, None, S.DISTINCT.value, "different_ref", current=current)
        return LegacyOwnerMatch(False, c.Identity(S.DISTINCT, R.DIFFERENT), edge, diag, "different_ref")
    if consumer == "approval_ref":
        if candidate_range is None or request_range is None:
            diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, digest, "range", S.UNRESOLVED.value, "missing_range", current=current)
            return LegacyOwnerMatch(False, c.Identity(S.UNRESOLVED, R.MISSING_PROOF), edge, diag, "missing_range")
        c_base, c_head = _edge_sha(candidate_range[0]), _edge_sha(candidate_range[1])
        r_base, r_head = _edge_sha(request_range[0]), _edge_sha(request_range[1])
        if not (c_base and c_head and r_base and r_head) or c_base == c_head or (c_base, c_head) != (r_base, r_head):
            diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, digest, "range", S.DISTINCT.value, "range_mismatch", current=current)
            return LegacyOwnerMatch(False, c.Identity(S.DISTINCT, R.DIFFERENT), edge, diag, "range_mismatch")
    diag = EdgeDiagnostic(reader, EdgeKind.OWNER_LEGACY_REF, digest, None, S.SAME.value, "verified", current=current)
    return LegacyOwnerMatch(True, c.Identity(S.SAME, R.VERIFIED), edge, diag, None)

