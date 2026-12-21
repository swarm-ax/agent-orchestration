"""Plan ref lookup, marker validation, iterative critical-path ordering and overlap checks."""

import re
import unicodedata
from collections import deque

_REF_MD_LINK_RE = re.compile(r"\[[^\]]*\]\((https?://[^)\s]+)\)")
_REF_FULL_MD_LINK_RE = re.compile(r"^\[[^\]]*\]\((https?://[^)\s]+)\)[.,;:]*$")
_REF_URL_SPAN_RE = re.compile(
    r"https?://[^/\s]+/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/(?:pull|issues)/[0-9]+[^\s,;)>\]]*",
    re.I,
)
_REF_TRAILING_RANGE_RE = re.compile(r"[-–—]#?[0-9]")
_REF_GH_ADJ_SPAN_RE = re.compile(
    r"(?<![\w./:@-])github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)#([0-9]+)",
    re.I,
)
_REF_REPO_SPACED_SPAN_RE = re.compile(
    r"(?<![\w./:@-])([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)\s*#([0-9]+)",
)
_REF_URL_RE = re.compile(r"^https?://[^/]+/([^/\s]+/[^/\s]+)/(?:pull|issues)/([0-9]+)(?:[/?#].*)?$", re.I)
_REF_REPO_NUM_RE = re.compile(r"^([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)#([0-9]+)$")
_REF_PR_NUM_RE = re.compile(r"^pr[-#\s]?([0-9]+)$", re.I)
_REF_HASH_NUM_RE = re.compile(r"^#([0-9]+)$")
_REF_SPLIT_RE = re.compile(r"[,;\s]+")

_MARKER_PREFIX_RE = re.compile(r"<!--\s*orch:items\b")
_MARKER_START = "<!-- orch:items:start -->"
_MARKER_END = "<!-- orch:items:end -->"


def plans_overlap_mode(core, assets):
    value = core._preference(assets, "plans.overlap", "advisory")
    return value if value in ("off", "advisory", "hold") else "advisory"


def validate_item_markers(plan):
    plain = plan.get("plain") or ()
    starts, ends = [], []
    for index, line in enumerate(plain):
        if not _MARKER_PREFIX_RE.search(line):
            continue
        stripped = line.strip()
        if stripped == _MARKER_START:
            starts.append(index)
        elif stripped == _MARKER_END:
            ends.append(index)
        else:
            raise ValueError(f"malformed orch:items marker on line {index + 1}; fix or remove it")
    if not starts and not ends:
        return
    span, layout = plan.get("span"), plan.get("layout")
    if (not span or not layout or len(starts) != 1 or len(ends) != 1
            or starts[0] != layout["start"] - 1 or ends[0] != layout["end"]
            or starts[0] <= span[0] or ends[0] >= span[1]):
        raise ValueError("orch:items markers must wrap only the Items table inside Current state")


def normalize_plan_ref(raw):
    trimmed = raw.strip()
    link_match = _REF_FULL_MD_LINK_RE.match(trimmed)
    token = (link_match.group(1) if link_match else trimmed).rstrip(".,;:)]}>")
    if not token or token in ("-", "—"):
        return None
    if match := _REF_URL_RE.match(token):
        repo, num = match.group(1).lower(), match.group(2)
        return ("repo_number", repo, num, f"{repo}#{num}")
    if match := _REF_REPO_NUM_RE.match(token):
        repo, num = match.group(1).lower(), match.group(2)
        return ("repo_number", repo, num, f"{repo}#{num}")
    if match := _REF_PR_NUM_RE.match(token):
        num = match.group(1)
        return ("number", "", num, f"#{num}")
    if match := _REF_HASH_NUM_RE.match(token):
        num = match.group(1)
        return ("number", "", num, f"#{num}")
    low = token.lower()
    return ("literal", "", low, low)


def _valid_ref_end(text, end):
    if end >= len(text):
        return True
    ch = text[end]
    if ch in "_-" or unicodedata.category(ch)[0] in ("L", "M", "N", "C"):
        return False
    return _REF_TRAILING_RANGE_RE.match(text, end) is None


def _consume_valid_repo_spans(text, pattern, refs):
    parts, pos = [], 0
    for match in pattern.finditer(text):
        if not _valid_ref_end(text, match.end()):
            continue
        parts.append(text[pos:match.start()])
        parts.append(" ")
        repo, num = match.group(1).lower(), match.group(2)
        refs.append((("repo_number", repo, num, f"{repo}#{num}"), match.group(0)))
        pos = match.end()
    parts.append(text[pos:])
    return "".join(parts)


def extract_plan_refs(ref_text):
    refs = []
    text = ref_text or ""

    def _collect_link(match):
        url = match.group(1)
        normalized = normalize_plan_ref(url)
        if normalized is not None:
            refs.append((normalized, url))
        return " "

    def _collect_url(match):
        raw = match.group(0)
        normalized = normalize_plan_ref(raw)
        if normalized is not None:
            refs.append((normalized, raw))
        return " "

    remainder = _REF_MD_LINK_RE.sub(_collect_link, text)
    remainder = _REF_URL_SPAN_RE.sub(_collect_url, remainder)
    remainder = _consume_valid_repo_spans(remainder, _REF_GH_ADJ_SPAN_RE, refs)
    remainder = _consume_valid_repo_spans(remainder, _REF_REPO_SPACED_SPAN_RE, refs)
    for part in _REF_SPLIT_RE.split(remainder):
        normalized = normalize_plan_ref(part)
        if normalized is not None:
            refs.append((normalized, part.strip().rstrip(".,;:)]}>")))
    return refs


def plan_refs_match(query, candidate, default_repo=None):
    q_kind, q_repo, q_val, _ = query
    c_kind, c_repo, c_val, _ = candidate
    repo = default_repo.lower() if default_repo else None
    if q_kind == "repo_number":
        if c_kind == "repo_number":
            return q_repo == c_repo and q_val == c_val
        return c_kind == "number" and bool(repo) and q_repo == repo and q_val == c_val
    if q_kind == "number":
        if c_kind == "number":
            return q_val == c_val
        return c_kind == "repo_number" and q_val == c_val and (not repo or c_repo == repo)
    return c_kind == "literal" and q_val == c_val


def lookup_items_by_ref(rows, ref, default_repo=None):
    query = normalize_plan_ref(ref)
    if query is None:
        return []
    matches = []
    for row in rows:
        hit = next((raw for candidate, raw in extract_plan_refs(row.get("ref", ""))
                    if plan_refs_match(query, candidate, default_repo=default_repo)), None)
        if hit is None and query[0] == "literal" and row.get("id", "").lower() == query[2]:
            hit = row["id"]
        if hit is not None:
            matches.append({**row, "matched_ref": hit})
    return matches


def critical_path_order(rows, ready_rows, options, state_kind_fn):
    by_id = {row["id"]: row for row in rows if row.get("id")}
    is_open = {item_id: state_kind_fn(row.get("state", ""), options) != "done" for item_id, row in by_id.items()}
    parents = {item_id: [] for item_id in by_id}
    children = {item_id: [] for item_id in by_id}
    in_degree = dict.fromkeys(by_id, 0)
    open_out = dict.fromkeys(by_id, 0)

    for item_id, row in by_id.items():
        for dep in dict.fromkeys(row.get("after", ())):
            if dep in by_id:
                parents[item_id].append(dep)
                children[dep].append(item_id)
                in_degree[item_id] += 1
                if is_open[item_id]:
                    open_out[dep] += 1

    depths = dict.fromkeys(by_id, 0)
    q_depth = deque(item_id for item_id, deg in in_degree.items() if deg == 0)
    while q_depth:
        node = q_depth.popleft()
        next_depth = depths[node] + 1
        for child in children[node]:
            if next_depth > depths[child]:
                depths[child] = next_depth
            in_degree[child] -= 1
            if in_degree[child] == 0:
                q_depth.append(child)

    heights = dict.fromkeys(by_id, 0)
    q_height = deque(item_id for item_id, deg in open_out.items() if deg == 0)
    while q_height:
        node = q_height.popleft()
        if not is_open[node]:
            continue
        candidate = heights[node] + 1
        for parent in parents[node]:
            if candidate > heights[parent]:
                heights[parent] = candidate
            open_out[parent] -= 1
            if open_out[parent] == 0:
                q_height.append(parent)

    original = {row["id"]: idx for idx, row in enumerate(ready_rows)}
    return sorted(
        ready_rows,
        key=lambda row: (-heights.get(row["id"], 0), -depths.get(row["id"], 0), original.get(row["id"], 0)),
    )


def open_item_overlaps(rows, options, state_kind_fn, default_repo=None):
    by_key = {}
    repo_keys_by_num = {}
    order = {}
    repo = default_repo.lower() if default_repo else None
    for idx, row in enumerate(rows):
        item_id = row.get("id", "")
        if not item_id or state_kind_fn(row.get("state", ""), options) == "done":
            continue
        order.setdefault(item_id, idx)
        for normalized, _ in extract_plan_refs(row.get("ref", "")):
            kind, _, num, key = normalized
            if kind == "number" and repo:
                kind = "repo_number"
                key = f"{repo}#{num}"
            by_key.setdefault(key, set()).add(item_id)
            if kind == "repo_number":
                repo_keys_by_num.setdefault(num, set()).add(key)

    merged = {}
    for key, item_ids in by_key.items():
        if match := _REF_HASH_NUM_RE.match(key):
            qualified = repo_keys_by_num.get(match.group(1))
            if qualified:
                for repo_key in qualified:
                    merged.setdefault(repo_key, set()).update(item_ids)
                continue
        merged.setdefault(key, set()).update(item_ids)

    return [
        (key, sorted(item_ids, key=lambda item_id: order.get(item_id, 0)))
        for key in sorted(merged)
        if len(item_ids := merged[key]) > 1
    ]
