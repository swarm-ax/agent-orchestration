"""Pure shadow linked-issue scoped edge for PR->issue evidence without global aliasing."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import re


_ISSUE_AUTH = re.compile(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?")
_ISSUE_PATH = re.compile(r"[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+")
_ISSUE_NUMERIC = re.compile(r"[1-9][0-9]*")
_ISSUE_SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_ISSUE_CLEAN = re.compile(r"[^A-Za-z0-9._#:-]+")
_ISSUE_WEB_URL = re.compile(
    r"^(https?)://([^/?#@\s]+)/(.+?)(?:/-)?/(pull-requests|pulls?|merge_requests|issues)/([0-9]+)"
    r"(?:/(?:files|commits(?:/[a-fA-F0-9]+)?|changes|diffs|checks|overview|conversation))?/?(?:\?[^#\s]*)?(?:#[^\s]*)?$",
    re.I | re.ASCII,
)
_ISSUE_ROUTE_SEG = re.compile(r"/(?:pull-requests|pulls?|merge_requests|issues)/", re.I | re.ASCII)
_ISSUE_PR_ROUTES = frozenset(("pull", "pulls", "pull-requests", "merge_requests"))
_ISSUE_LIVE_SOURCES = frozenset(("adapter", "github"))
_ISSUE_PROVEN_REPO_SOURCES = frozenset(("fetch", "live"))


@dataclass(frozen=True, slots=True)
class LinkedIssueDiagnostic:
    reader: str
    digest: str | None
    failed_component: str | None
    relation: str
    reason: str
    edge_kind: str = "linked_issue"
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
class LinkedIssueRow:
    row: object
    event: str
    base: str | None = None
    head: str | None = None
    digest: str | None = None
    position: int | None = None
    raw_ref: str | None = None
    eligible_review: bool = False
    blocking: bool = False


@dataclass(frozen=True, slots=True)
class LinkedIssueEdge:
    pr_target: str
    issue_target: str
    authority: str
    path: str
    issue_item: str
    canonical_project: str
    base: str
    head: str
    implementation_digest: str
    review_digest: str
    global_alias: bool = False
    moves_cap_spend: bool = False


@dataclass(frozen=True, slots=True)
class LinkedIssueEdgeResult:
    granted: bool
    edge: LinkedIssueEdge | None
    identity: object
    diagnostic: LinkedIssueDiagnostic
    reason_code: str | None = None
    possible_blockers: tuple[str, ...] = ()
    global_alias: bool = False
    moves_cap_spend: bool = False

    @property
    def has_possible_blockers(self) -> bool:
        return bool(self.possible_blockers)


@dataclass(frozen=True, slots=True)
class LinkedIssueCompareResult:
    matched: bool
    identity: object
    diagnostic: LinkedIssueDiagnostic
    reason_code: str | None = None
    moves_cap_spend: bool = False
    global_alias: bool = False


def _issue_safe_str(value) -> bool:
    return isinstance(value, str) and bool(value.strip()) and value.isprintable() and value == value.strip()


def _issue_clean_ref(value: str) -> str:
    return _ISSUE_CLEAN.sub("-", value.strip()).strip("-")[:64] or "item"


def _issue_sha(value) -> str | None:
    if not isinstance(value, str):
        return None
    lowered = value.strip().lower()
    return lowered if _ISSUE_SHA.fullmatch(lowered) else None


def _issue_canon_project(project: str | None, aliases: Mapping[str, str] | None) -> str | None:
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


def _issue_authority(host: str, *, strip_default_port: str | None = None) -> str | None:
    lowered = host.lower()
    if not _ISSUE_AUTH.fullmatch(lowered) or ".." in lowered:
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


def _issue_path(raw_path: str, authority: str, *, allow_git_suffix: bool = False) -> str | None:
    cleaned = raw_path[:-4] if (allow_git_suffix and raw_path.endswith(".git")) else raw_path
    if not _ISSUE_PATH.fullmatch(cleaned) or {".", ".."}.intersection(cleaned.split("/")):
        return None
    if not allow_git_suffix and cleaned.endswith(".git"):
        return None
    return cleaned.lower() if authority == "github.com" else cleaned


def _issue_canonical_target(raw) -> tuple[str, str, str, str, tuple[str, str]] | None:
    """Parse canonical HOST/PATH#N into (authority, path, item, normalized, policy_key)."""
    if not _issue_safe_str(raw) or "@" in raw or "://" in raw or "?" in raw:
        return None
    repo_part, sep, item = raw.partition("#")
    if not sep or "#" in item or not _ISSUE_NUMERIC.fullmatch(item):
        return None
    raw_host, slash, raw_path = repo_part.partition("/")
    if not slash:
        return None
    authority = _issue_authority(raw_host)
    if authority is None:
        return None
    path = _issue_path(raw_path, authority)
    if path is None:
        return None
    policy_host = _issue_authority(raw_host, strip_default_port="443") or authority
    policy_path = path.lower() if policy_host == "github.com" else path
    return authority, path, item, f"{authority}/{path}#{item}", (f"{policy_host}/{policy_path}", item)


def _issue_parse_web_url(raw: str) -> tuple[str, str, str, str] | None:
    if not _issue_safe_str(raw):
        return None
    match = _ISSUE_WEB_URL.fullmatch(raw)
    if not match:
        return None
    scheme, netloc, raw_path, route_seg, item = match.groups()
    if not _ISSUE_NUMERIC.fullmatch(item) or _ISSUE_ROUTE_SEG.search(f"/{raw_path}/"):
        return None
    default_port = "443" if scheme.lower() == "https" else "80"
    authority = _issue_authority(netloc, strip_default_port=default_port)
    if authority is None:
        return None
    path = _issue_path(raw_path, authority, allow_git_suffix=True)
    if path is None:
        return None
    return authority, path, route_seg.lower(), item


def _issue_same_policy_key(left: tuple[str, str], right: tuple[str, str]) -> bool:
    return left == right


def _issue_flattened_spellings(authority: str, path: str, item: str) -> frozenset[str]:
    suffix = f"-issues-{item}"
    forms = (
        f"https://{authority}/{path}/issues/{item}",
        f"http://{authority}/{path}/issues/{item}",
        f"https://{authority}/{path}/-/issues/{item}",
        f"http://{authority}/{path}/-/issues/{item}",
    )
    out = set()
    for url in forms:
        cleaned = _issue_clean_ref(url)
        if len(cleaned) < 64 and cleaned.endswith(suffix):
            out.add(cleaned.lower() if authority == "github.com" else cleaned)
    return frozenset(out)


def _issue_row_matches(
    c,
    entry: LinkedIssueRow,
    issue_parsed: tuple[str, str, str, str, tuple[str, str]],
    canonical_project: str,
    aliases: Mapping[str, str] | None,
) -> bool:
    """True if row matches this exact issue in this repo (proven target or exact legacy flattened issue URL)."""
    authority, path, item, _, issue_pkey = issue_parsed
    norm_auth = _issue_authority(authority, strip_default_port="443") or authority
    d = getattr(entry.row, "derivation", None)
    if d is None or not isinstance(d.project, c.Valid):
        return False
    if _issue_canon_project(str(d.project.value), aliases) != canonical_project:
        return False

    fail = c.DerivationFailure
    if isinstance(d.kind, c.Failed) and d.kind.code is fail.CONTRADICTORY:
        return False
    if isinstance(d.route, c.Failed) and d.route.code in (fail.AMBIGUOUS, fail.CONTRADICTORY, fail.MALFORMED):
        return False
    if isinstance(d.route, c.Valid) and str(d.route.value).lower() in _ISSUE_PR_ROUTES and norm_auth != "github.com":
        return False
    if isinstance(d.kind, c.Valid) and str(d.kind.value) == "local":
        return False

    proven_auth = isinstance(d.authority, c.Valid) and str(d.authority.source.shape) in _ISSUE_PROVEN_REPO_SOURCES
    proven_path = isinstance(d.path, c.Valid) and str(d.path.source.shape) in _ISSUE_PROVEN_REPO_SOURCES
    if proven_auth or proven_path:
        if not (proven_auth and proven_path and isinstance(d.item, c.Valid)):
            return False
        d_auth = _issue_authority(str(d.authority.value), strip_default_port="443")
        d_path = _issue_path(str(d.path.value), d_auth) if d_auth else None
        return (f"{d_auth}/{d_path}", str(d.item.value)) == issue_pkey

    if not (isinstance(d.route, c.Valid) and str(d.route.value).lower() == "issues"):
        return False
    expected_flat = _issue_flattened_spellings(norm_auth, path, item)
    if expected_flat:
        for key in entry.row.keys:
            if not key.startswith("spelling:"):
                continue
            text = key[9:]
            folded = text.lower() if norm_auth == "github.com" else text
            if folded in expected_flat:
                return True
            if parsed_url := _issue_parse_web_url(text):
                if (f"{parsed_url[0]}/{parsed_url[1]}", parsed_url[3]) == issue_pkey and parsed_url[2] == "issues":
                    return True
    return False


def _issue_collect_blockers(
    c,
    rows: Sequence[LinkedIssueRow],
    plausible_issues: Sequence[tuple[str, str, str, str, tuple[str, str]]],
    canonical_project: str,
    aliases: Mapping[str, str] | None,
) -> tuple[str, ...]:
    """Preserve every blocking row on any plausible linked issue across ranges."""
    blockers: list[str] = []
    seen: set[str] = set()
    for idx, entry in enumerate(rows):
        if not entry.blocking:
            continue
        if any(_issue_row_matches(c, entry, issue, canonical_project, aliases) for issue in plausible_issues):
            tag = entry.digest or f"idx:{idx}"
            if tag not in seen:
                seen.add(tag)
                blockers.append(tag)
    return tuple(blockers)


def _issue_deny(
    c, *, reader: str, reason_code: str, failed_component: str,
    blockers: tuple[str, ...] = (), unresolved: bool = False, digest: str | None = None, current: str | None = None,
) -> LinkedIssueEdgeResult:
    S, R = c.SameItem, c.Reason
    rel = S.UNRESOLVED if (unresolved or blockers) else S.DISTINCT
    reason = R.MISSING_PROOF if rel is S.UNRESOLVED else R.DIFFERENT
    diag = LinkedIssueDiagnostic(reader, digest, failed_component, rel.value, reason_code, current=current)
    return LinkedIssueEdgeResult(False, None, c.Identity(rel, reason), diag, reason_code, blockers)


def _issue_parse_live_links(
    live_links: Sequence[str] | None,
) -> tuple[bool, list[tuple[str, str, str, str, tuple[str, str]]]]:
    if live_links is None:
        return True, []
    ok = True
    parsed_list: list[tuple[str, str, str, str, tuple[str, str]]] = []
    seen: set[tuple[str, str]] = set()
    for raw in live_links:
        parsed = _issue_canonical_target(raw)
        if parsed is None:
            ok = False
            continue
        if parsed[4] not in seen:
            seen.add(parsed[4])
            parsed_list.append(parsed)
    return ok, parsed_list


def evaluate_linked_issue_edge(
    c,
    *,
    pr_target: str,
    pr_project: str | None,
    verified_base: str | None,
    verified_head: str | None,
    live_links: Sequence[str] | None,
    live_source: str | None,
    rows: Sequence[LinkedIssueRow],
    aliases: Mapping[str, str] | None = None,
    reader: str = "linked_issue",
    current: str | None = None,
) -> LinkedIssueEdgeResult:
    """Evaluate a scoped PR->issue edge: live unique link, unique matching impl+review at exact range."""
    pr_parsed = _issue_canonical_target(pr_target)
    if pr_parsed is None:
        return _issue_deny(c, reader=reader, reason_code="invalid_pr_target", failed_component="pr_target", unresolved=True, current=current)
    _, _, _, pr_norm, pr_pkey = pr_parsed
    canon_proj = _issue_canon_project(pr_project, aliases)
    if canon_proj is None:
        diag = LinkedIssueDiagnostic(reader, None, "project", c.SameItem.UNRESOLVED.value, "missing_project", current=current)
        return LinkedIssueEdgeResult(False, None, c.Identity(c.SameItem.UNRESOLVED, c.Reason.MISSING_PROJECT), diag, "missing_project")
    base, head = _issue_sha(verified_base), _issue_sha(verified_head)
    if not base or not head or base == head:
        return _issue_deny(c, reader=reader, reason_code="invalid_range", failed_component="range", unresolved=True, current=current)

    ok_links, parsed_links = _issue_parse_live_links(live_links)
    same_repo_links = [item for item in parsed_links if item[4][0] == pr_pkey[0] and not _issue_same_policy_key(item[4], pr_pkey)]
    blockers = _issue_collect_blockers(c, rows, same_repo_links, canon_proj, aliases)

    if live_source not in _ISSUE_LIVE_SOURCES:
        return _issue_deny(c, reader=reader, reason_code="not_live", failed_component="live_links", blockers=blockers, unresolved=True, current=current)
    if not ok_links:
        return _issue_deny(c, reader=reader, reason_code="malformed_link", failed_component="live_links", blockers=blockers, unresolved=True, current=current)
    if not parsed_links:
        return _issue_deny(c, reader=reader, reason_code="missing_link", failed_component="live_links", blockers=blockers, current=current)
    if len(parsed_links) > 1:
        return _issue_deny(c, reader=reader, reason_code="multiple_links", failed_component="live_links", blockers=blockers, unresolved=True, current=current)

    issue = parsed_links[0]
    if _issue_same_policy_key(issue[4], pr_pkey):
        return _issue_deny(c, reader=reader, reason_code="self_link", failed_component="live_links", blockers=blockers, unresolved=True, current=current)
    if issue[4][0] != pr_pkey[0]:
        return _issue_deny(c, reader=reader, reason_code="repo_mismatch", failed_component="repository", blockers=blockers, current=current)

    impls, reviews = [], []
    for idx, entry in enumerate(rows):
        if not _issue_row_matches(c, entry, issue, canon_proj, aliases):
            continue
        if (_issue_sha(entry.base), _issue_sha(entry.head)) != (base, head):
            continue
        tag = entry.digest or f"idx:{idx}"
        if entry.event == "implementation":
            impls.append(tag)
        elif entry.event == "review-round" and entry.eligible_review and not entry.blocking:
            reviews.append(tag)

    unique_impls = tuple(dict.fromkeys(impls))
    unique_reviews = tuple(dict.fromkeys(reviews))
    if blockers:
        return _issue_deny(c, reader=reader, reason_code="possible_blocker", failed_component="blockers", blockers=blockers, unresolved=True, current=current)
    if not unique_impls:
        return _issue_deny(c, reader=reader, reason_code="missing_implementation", failed_component="implementation", current=current)
    if len(unique_impls) > 1:
        return _issue_deny(c, reader=reader, reason_code="ambiguous_implementation", failed_component="implementation", unresolved=True, current=current)
    if not unique_reviews:
        return _issue_deny(c, reader=reader, reason_code="missing_review", failed_component="review", current=current)
    if len(unique_reviews) > 1:
        return _issue_deny(c, reader=reader, reason_code="ambiguous_review", failed_component="review", unresolved=True, current=current)

    edge = LinkedIssueEdge(
        pr_norm, issue[3], issue[0], issue[1], issue[2], canon_proj, base, head, unique_impls[0], unique_reviews[0],
    )
    diag = LinkedIssueDiagnostic(reader, unique_reviews[0], None, c.SameItem.SAME.value, "verified_linked_issue", current=current)
    return LinkedIssueEdgeResult(True, edge, c.Identity(c.SameItem.SAME, c.Reason.VERIFIED), diag, None, ())


def compare_within_linked_issue_edge(
    c,
    edge: LinkedIssueEdge | None,
    candidate: LinkedIssueRow,
    *,
    consumer: str = "evidence",
    aliases: Mapping[str, str] | None = None,
    reader: str = "linked_issue",
    current: str | None = None,
) -> LinkedIssueCompareResult:
    """Compare evidence to the bound issue within this edge ONLY (no global alias, no cap spend move)."""
    S, R = c.SameItem, c.Reason
    if edge is None:
        diag = LinkedIssueDiagnostic(reader, candidate.digest, None, S.DISTINCT.value, "no_edge", current=current)
        return LinkedIssueCompareResult(False, c.Identity(S.DISTINCT, R.DIFFERENT), diag, "no_edge")
    if consumer != "evidence":
        diag = LinkedIssueDiagnostic(reader, candidate.digest, "edge_scope", S.DISTINCT.value, "disallowed_consumer", current=current)
        return LinkedIssueCompareResult(False, c.Identity(S.DISTINCT, R.DIFFERENT), diag, "disallowed_consumer")
    parsed_issue = _issue_canonical_target(edge.issue_target)
    if parsed_issue is None or not _issue_row_matches(c, candidate, parsed_issue, edge.canonical_project, aliases):
        diag = LinkedIssueDiagnostic(reader, candidate.digest, None, S.DISTINCT.value, "different_item", current=current)
        return LinkedIssueCompareResult(False, c.Identity(S.DISTINCT, R.DIFFERENT), diag, "different_item")
    if (_issue_sha(candidate.base), _issue_sha(candidate.head)) != (edge.base, edge.head):
        rel = S.UNRESOLVED if candidate.blocking else S.DISTINCT
        reason = R.MISSING_PROOF if candidate.blocking else R.DIFFERENT
        diag = LinkedIssueDiagnostic(reader, candidate.digest, "range", rel.value, "range_mismatch", current=current)
        return LinkedIssueCompareResult(False, c.Identity(rel, reason), diag, "range_mismatch")
    diag = LinkedIssueDiagnostic(reader, candidate.digest, None, S.SAME.value, "verified_linked_issue", current=current)
    return LinkedIssueCompareResult(True, c.Identity(S.SAME, R.VERIFIED), diag, None)


def recheck_linked_issue_edge(
    c,
    initial: LinkedIssueEdgeResult,
    *,
    execution_target: str | None,
    execution_base: str | None,
    execution_head: str | None,
    execution_live_links: Sequence[str] | None,
    execution_source: str | None,
    rows: Sequence[LinkedIssueRow],
    aliases: Mapping[str, str] | None = None,
    reader: str = "linked_issue_recheck",
    current: str | None = None,
) -> LinkedIssueEdgeResult:
    """Recheck a verified linked-issue edge at execution and fail closed on any drift."""
    if not initial.granted or initial.edge is None:
        return _issue_deny(
            c, reader=reader, reason_code="initial_ungranted", failed_component="live_links",
            blockers=initial.possible_blockers, unresolved=initial.has_possible_blockers, current=current,
        )
    edge = initial.edge
    initial_pr = _issue_canonical_target(edge.pr_target)
    initial_issue = _issue_canonical_target(edge.issue_target)
    edge_repo_pkey = initial_pr[4][0] if initial_pr else f"{edge.authority}/{edge.path}"
    ok_links, parsed_links = _issue_parse_live_links(execution_live_links)
    plausible = [item for item in parsed_links if item[4][0] == edge_repo_pkey]
    if initial_issue and all(item[4] != initial_issue[4] for item in plausible):
        plausible.append(initial_issue)
    blockers = _issue_collect_blockers(c, rows, plausible, edge.canonical_project, aliases)

    if execution_source not in _ISSUE_LIVE_SOURCES:
        return _issue_deny(c, reader=reader, reason_code="not_live", failed_component="live_links", blockers=blockers, unresolved=True, current=current)
    parsed_exec = _issue_canonical_target(execution_target) if execution_target is not None else None
    if parsed_exec is None or initial_pr is None or parsed_exec[4] != initial_pr[4]:
        return _issue_deny(c, reader=reader, reason_code="target_drift", failed_component="pr_target", blockers=blockers, unresolved=True, current=current)
    if (_issue_sha(execution_base), _issue_sha(execution_head)) != (edge.base, edge.head):
        return _issue_deny(c, reader=reader, reason_code="range_drift", failed_component="range", blockers=blockers, unresolved=True, current=current)
    if not ok_links:
        return _issue_deny(c, reader=reader, reason_code="malformed_link", failed_component="live_links", blockers=blockers, unresolved=True, current=current)
    if not parsed_links:
        return _issue_deny(c, reader=reader, reason_code="link_removed", failed_component="live_links", blockers=blockers, unresolved=True, current=current)
    if len(parsed_links) > 1:
        return _issue_deny(c, reader=reader, reason_code="multiple_links", failed_component="live_links", blockers=blockers, unresolved=True, current=current)
    if initial_issue is None or parsed_links[0][4] != initial_issue[4]:
        return _issue_deny(c, reader=reader, reason_code="link_changed", failed_component="live_links", blockers=blockers, unresolved=True, current=current)
    return evaluate_linked_issue_edge(
        c, pr_target=edge.pr_target, pr_project=edge.canonical_project, verified_base=edge.base, verified_head=edge.head,
        live_links=execution_live_links, live_source=execution_source, rows=rows, aliases=aliases, reader=reader, current=current,
    )
