"""Pure shadow D1(a) live adapter preflight and explicit --ref URL validation."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import re


_AUTH = re.compile(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?")
_PATH = re.compile(r"[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+")
_NUMERIC = re.compile(r"[1-9][0-9]*")
_COMMIT_SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_NO_SPACE = re.compile(r"[^\s]+")
_WEB_URL = re.compile(
    r"^(https?)://([^/?#@\s]+)/(.+?)(?:/-)?/(pull-requests|pulls?|merge_requests|issues)/([1-9][0-9]*)"
    r"(?:/(?:files|commits(?:/[a-fA-F0-9]+)?|changes|diffs|checks|overview))?/?(?:\?[^#\s]*)?(?:#[^\s]*)?$",
    re.I | re.ASCII,
)
_CHANGE_REQUEST_ROUTES = frozenset(("pull", "pulls", "pull-requests", "merge_requests"))
_ISSUE_ROUTES = frozenset(("issues",))
_LIVE_SOURCES = frozenset(("adapter", "github"))
_PROVEN_REPO_SOURCES = frozenset(("fetch", "live"))
_REQUIRED_RANGE_FIELDS = frozenset(("repo", "target", "base_ref", "base", "head"))
_OPTIONAL_PREFLIGHT_FIELDS = frozenset(("draft", "checks", "merge_queue", "linked_issues", "attestation", "body"))


@dataclass(frozen=True, slots=True)
class AdapterPreflight:
    valid: bool
    normalized_target: str | None = None
    authority: str | None = None
    path: str | None = None
    item: str | None = None
    base_ref: str | None = None
    base: str | None = None
    head: str | None = None
    merge_queue: bool | None = None
    linked_issues: tuple[str, ...] = ()
    source: str | None = None
    position: int | None = None
    failed_component: str | None = None
    reason_code: str | None = None


@dataclass(frozen=True, slots=True)
class ExplicitRefProof:
    valid: bool
    normalized_target: str | None = None
    authority: str | None = None
    path: str | None = None
    item: str | None = None
    route: str | None = None
    live_proof: bool = False
    failed_component: str | None = None
    reason_code: str | None = None


def _route_kind(route: str | None) -> str | None:
    if not isinstance(route, str):
        return None
    lowered = route.lower()
    if lowered in _CHANGE_REQUEST_ROUTES:
        return "pr"
    if lowered in _ISSUE_ROUTES:
        return "issue"
    return None


def _valid_authority(host: str) -> str | None:
    lowered = host.lower()
    if not _AUTH.fullmatch(lowered) or ".." in lowered:
        return None
    if "." not in lowered and ":" not in lowered and lowered != "localhost":
        return None
    name, _, port = lowered.partition(":")
    if not name or name.endswith("."):
        return None
    if port and (port.startswith("0") or len(port) > 5 or not 0 < int(port) <= 65535):
        return None
    return lowered


def _valid_path(path: str, authority: str) -> str | None:
    if not _PATH.fullmatch(path) or {".", ".."}.intersection(path.split("/")) or path.endswith(".git"):
        return None
    return path.lower() if authority == "github.com" else path


def normalize_canonical_target(target: str | None) -> tuple[str, str, str, str] | None:
    """Parse and normalize canonical HOST/PATH#N transport targets."""
    if not isinstance(target, str) or not target or not target.isprintable() or "@" in target or "://" in target:
        return None
    repo_part, sep, item = target.partition("#")
    if not sep or "#" in item or not _NUMERIC.fullmatch(item):
        return None
    raw_host, slash, raw_path = repo_part.partition("/")
    if not slash:
        return None
    authority = _valid_authority(raw_host)
    if authority is None:
        return None
    path = _valid_path(raw_path, authority)
    if path is None:
        return None
    return authority, path, item, f"{authority}/{path}#{item}"


def _normalize_repo(repo: str | None) -> tuple[str, str, str] | None:
    if not isinstance(repo, str) or not repo or not repo.isprintable() or "#" in repo or "@" in repo or "://" in repo:
        return None
    raw_host, slash, raw_path = repo.partition("/")
    if not slash:
        return None
    authority = _valid_authority(raw_host)
    if authority is None:
        return None
    path = _valid_path(raw_path, authority)
    if path is None:
        return None
    return authority, path, f"{authority}/{path}"


def _parse_web_route_url(raw: str | None) -> tuple[str, str, str, str, str] | None:
    if not isinstance(raw, str) or not raw.isprintable():
        return None
    match = _WEB_URL.fullmatch(raw.strip())
    if not match:
        return None
    scheme, netloc, raw_path, route_seg, item = match.groups()
    raw_host = netloc.lower()
    default_port = ":443" if scheme.lower() == "https" else ":80"
    if raw_host.endswith(default_port):
        raw_host = raw_host[:-len(default_port)]
    authority = _valid_authority(raw_host)
    if authority is None:
        return None
    path = _valid_path(raw_path, authority)
    if path is None:
        return None
    route = route_seg.lower()
    rkind = _route_kind(route)
    return (authority, path, item, route, rkind) if rkind is not None else None


def _check_ref_against_target(c, *, authority: str, path: str, item: str, ref_raw: str | None, ref_row):
    if ref_row is not None:
        d = ref_row.derivation
        fail = c.DerivationFailure
        if isinstance(d.route, c.Valid) and _route_kind(str(d.route.value)) == "issue":
            return False, "route", "contradictory_ref"
        if isinstance(d.route, c.Failed) and d.route.code in (fail.AMBIGUOUS, fail.CONTRADICTORY):
            return False, "route", "contradictory_ref"
        if isinstance(d.kind, c.Failed) and d.kind.code in (fail.CONTRADICTORY, fail.MALFORMED):
            return False, "kind", "contradictory_ref"
        for field, expected in ((d.authority, authority), (d.path, path), (d.item, item)):
            if isinstance(field, c.Valid) and str(field.value) != expected:
                return False, "explicit_ref", "contradictory_ref"
    if ref_raw is None:
        return True, None, None
    if not isinstance(ref_raw, str) or not ref_raw.strip():
        return False, "explicit_ref", "contradictory_ref"
    stripped = ref_raw.strip()
    if stripped == f"PR-{item}":
        return True, None, None
    if parsed_target := normalize_canonical_target(stripped):
        ok = parsed_target[:3] == (authority, path, item)
        return (True, None, None) if ok else (False, "explicit_ref", "contradictory_ref")
    parsed_url = _parse_web_route_url(stripped)
    if parsed_url is None:
        return False, "explicit_ref", "contradictory_ref"
    ref_auth, ref_path, ref_item, _, rkind = parsed_url
    if rkind != "pr":
        return False, "route", "contradictory_ref"
    if (ref_auth, ref_path, ref_item) != (authority, path, item):
        return False, "explicit_ref", "contradictory_ref"
    return True, None, None


def _validate_response_payload(response, *, authority: str, path: str, normalized_target: str, expected_attestation=None):
    if not isinstance(response, Mapping):
        return None, "d1_preflight", "unvalidated_output"
    keys = set(response)
    if not _REQUIRED_RANGE_FIELDS <= keys or (keys - _REQUIRED_RANGE_FIELDS - _OPTIONAL_PREFLIGHT_FIELDS):
        return None, "d1_preflight", "unvalidated_output"
    if "body" in response and not isinstance(response["body"], str):
        return None, "d1_preflight", "unvalidated_output"
    if expected_attestation is not None and response.get("attestation") != expected_attestation:
        return None, "d1_preflight", "attestation_mismatch"
    for field in _REQUIRED_RANGE_FIELDS:
        val = response.get(field)
        if not isinstance(val, str) or not val or not val.isprintable():
            return None, "d1_preflight", "unvalidated_output"
    if not _NO_SPACE.fullmatch(response["repo"]) or not _NO_SPACE.fullmatch(response["base_ref"]):
        return None, "d1_preflight", "unvalidated_output"
    if not _COMMIT_SHA.fullmatch(response["base"]) or not _COMMIT_SHA.fullmatch(response["head"]):
        return None, "d1_preflight", "unvalidated_output"
    merge_queue = response.get("merge_queue")
    if merge_queue is not None and type(merge_queue) is not bool:
        return None, "d1_preflight", "unvalidated_output"
    raw_issues = response.get("linked_issues", ())
    if not isinstance(raw_issues, (list, tuple)):
        return None, "d1_preflight", "unvalidated_output"
    linked = []
    for ref in raw_issues:
        parsed_issue = normalize_canonical_target(ref)
        if parsed_issue is None:
            return None, "d1_preflight", "unvalidated_output"
        linked.append(parsed_issue[3])
    resp_target = normalize_canonical_target(response["target"])
    if resp_target is None or resp_target[3] != normalized_target:
        return None, "d1_preflight", "target_mismatch"
    resp_repo = _normalize_repo(response["repo"])
    expected_repo = f"{authority}/{path}"
    if resp_repo is None or resp_repo[2] != expected_repo:
        return None, "d1_preflight", "repo_mismatch"
    return {
        "repo": expected_repo, "target": normalized_target, "base_ref": response["base_ref"],
        "base": response["base"], "head": response["head"], "merge_queue": merge_queue,
        "linked_issues": tuple(linked),
    }, None, None


def validate_d1a_preflight(
    c,
    *,
    target: str | None,
    response,
    source: str | None,
    supplied_base: str | None = None,
    supplied_head: str | None = None,
    supplied_base_ref: str | None = None,
    resolved_base: str | None = None,
    ref_raw: str | None = None,
    ref_row=None,
    checkout_remotes: Sequence[str] | None = None,
    expected_attestation: str | None = None,
    position: int | None = None,
) -> AdapterPreflight:
    """Validate a D1(a) live adapter preflight read for canonical --target HOST/PATH#N."""
    if source == "forge_state":
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="stale_file")
    if source == "exit_only":
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="exit_only")
    if source not in _LIVE_SOURCES:
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="unvalidated_output")
    parsed = normalize_canonical_target(target)
    if parsed is None:
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="invalid_target")
    authority, path, item, normalized_target = parsed
    expected_repo = f"{authority}/{path}"
    ref_ok, ref_comp, ref_reason = _check_ref_against_target(
        c, authority=authority, path=path, item=item, ref_raw=ref_raw, ref_row=ref_row,
    )
    if not ref_ok:
        return AdapterPreflight(False, source=source, failed_component=ref_comp, reason_code=ref_reason)
    payload, comp, reason = _validate_response_payload(
        response, authority=authority, path=path, normalized_target=normalized_target,
        expected_attestation=expected_attestation,
    )
    if payload is None:
        return AdapterPreflight(False, source=source, failed_component=comp, reason_code=reason)
    if checkout_remotes is not None:
        normalized_remotes = {norm[2] for remote in checkout_remotes if (norm := _normalize_repo(remote)) is not None}
        if expected_repo not in normalized_remotes:
            return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="unverified_remote")
    if supplied_base_ref is not None and payload["base_ref"] != supplied_base_ref:
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="branch_mismatch")
    expected_base = resolved_base.lower() if isinstance(resolved_base, str) else payload["base"]
    if resolved_base is not None and (not isinstance(resolved_base, str) or not _COMMIT_SHA.fullmatch(expected_base)):
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="range_mismatch")
    if supplied_base is not None and (not isinstance(supplied_base, str) or supplied_base.lower() != expected_base):
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="range_mismatch")
    if supplied_head is not None and (not isinstance(supplied_head, str) or supplied_head.lower() != payload["head"]):
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="range_mismatch")
    return AdapterPreflight(
        True, normalized_target, authority, path, item, payload["base_ref"], payload["base"], payload["head"],
        payload["merge_queue"], payload["linked_issues"], source, position,
    )


def revalidate_d1a_preflight(
    initial: AdapterPreflight,
    consumed_response,
    *,
    source: str | None = "adapter",
    expected_attestation: str | None = None,
) -> AdapterPreflight:
    """Revalidate a live preflight witness on consumption and reject any drift."""
    if not initial.valid or initial.authority is None or initial.path is None or initial.item is None:
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="unvalidated_output")
    if source not in _LIVE_SOURCES:
        code = "stale_file" if source == "forge_state" else "exit_only" if source == "exit_only" else "unvalidated_output"
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code=code)
    payload, comp, reason = _validate_response_payload(
        consumed_response, authority=initial.authority, path=initial.path,
        normalized_target=initial.normalized_target, expected_attestation=expected_attestation,
    )
    if payload is None:
        return AdapterPreflight(False, source=source, failed_component=comp, reason_code=reason)
    if (payload["base_ref"] != initial.base_ref or payload["base"] != initial.base or payload["head"] != initial.head
            or payload["merge_queue"] != initial.merge_queue
            or payload["linked_issues"] != initial.linked_issues):
        return AdapterPreflight(False, source=source, failed_component="d1_preflight", reason_code="drift")
    return initial


def validate_explicit_ref(
    c,
    *,
    target: str | None,
    ref_raw: str | None,
    ref_row,
    checkout_remotes: Sequence[str] | None = None,
    live_required: bool = False,
) -> ExplicitRefProof:
    """Validate a matching explicit change-request --ref URL when live proof is absent."""
    if live_required:
        return ExplicitRefProof(False, failed_component="live_preflight", reason_code="live_required")
    parsed_target = normalize_canonical_target(target)
    if parsed_target is None:
        return ExplicitRefProof(False, failed_component="explicit_ref", reason_code="invalid_target")
    authority, path, item, normalized_target = parsed_target
    parsed_url = _parse_web_route_url(ref_raw)
    if parsed_url is None:
        return ExplicitRefProof(False, failed_component="explicit_ref", reason_code="malformed_ref")
    ref_auth, ref_path, ref_item, route, rkind = parsed_url
    if rkind != "pr":
        return ExplicitRefProof(False, failed_component="route", reason_code="contradictory_ref")
    if (ref_auth, ref_path, ref_item) != (authority, path, item):
        return ExplicitRefProof(False, failed_component="explicit_ref", reason_code="contradictory_ref")
    if ref_row is None or ref_row.derivation is None:
        return ExplicitRefProof(False, failed_component="explicit_ref", reason_code="unverified_ref")
    d = ref_row.derivation
    if not (isinstance(d.authority, c.Valid) and isinstance(d.path, c.Valid) and isinstance(d.item, c.Valid)):
        return ExplicitRefProof(False, failed_component="explicit_ref", reason_code="unverified_ref")
    if str(d.authority.source.shape) not in _PROVEN_REPO_SOURCES or str(d.path.source.shape) not in _PROVEN_REPO_SOURCES:
        return ExplicitRefProof(False, failed_component="explicit_ref", reason_code="unverified_ref")
    if (str(d.authority.value), str(d.path.value), str(d.item.value)) != (authority, path, item):
        return ExplicitRefProof(False, failed_component="explicit_ref", reason_code="contradictory_ref")
    if not isinstance(d.route, c.Valid) or _route_kind(str(d.route.value)) != "pr":
        return ExplicitRefProof(False, failed_component="route", reason_code="contradictory_ref")
    if not isinstance(d.kind, c.Valid) or str(d.kind.value) != "pr":
        return ExplicitRefProof(False, failed_component="kind", reason_code="contradictory_ref")
    if checkout_remotes is not None:
        expected_repo = f"{authority}/{path}"
        normalized_remotes = {norm[2] for remote in checkout_remotes if (norm := _normalize_repo(remote)) is not None}
        if expected_repo not in normalized_remotes:
            return ExplicitRefProof(False, failed_component="explicit_ref", reason_code="unverified_remote")
    return ExplicitRefProof(True, normalized_target, authority, path, item, route, live_proof=False)
