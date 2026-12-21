"""Plan ref lookup and orch:items marker validation (#492)."""

import re
import unicodedata

_REF_MD_LINK_RE = re.compile(r"\[[^\]]*\]\((https?://[^)\s]+)\)")
_REF_FULL_MD_LINK_RE = re.compile(r"^\[[^\]]*\]\((https?://[^)\s]+)\)[.,;:]*$")
_REF_URL_SPAN_RE = re.compile(r"https?://[^/\s]+/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/(?:pull|issues)/[0-9]+[^\s,;)>\]]*", re.I)
_REF_RANGE_RE = re.compile(r"[-–—]#?[0-9]")
_REF_GH_ADJ_RE = re.compile(r"(?<![\w./:@-])github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)\s*#([0-9]+)", re.I)
_REF_REPO_SPACED_RE = re.compile(r"(?<![\w./:@-])([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)\s*#([0-9]+)")
_REF_URL_RE = re.compile(r"^https?://[^/]+/([^/\s]+/[^/\s]+)/(?:pull|issues)/([0-9]+)(?:[/?#].*)?$", re.I)
_REF_REPO_NUM_RE = re.compile(r"^([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)#([0-9]+)$")
_REF_NUM_RE = re.compile(r"^(?:pr[-#\s]?|#)([0-9]+)$", re.I)
_REF_SPLIT_RE = re.compile(r"[,;\s]+")
_MARKER_PREFIX_RE = re.compile(r"<!--\s*orch:items\b")


def validate_item_markers(plan):
    plain = plan.get("plain") or ()
    starts, ends = [], []
    for index, line in enumerate(plain):
        if not _MARKER_PREFIX_RE.search(line):
            continue
        stripped = line.strip()
        if stripped == "<!-- orch:items:start -->":
            starts.append(index)
        elif stripped == "<!-- orch:items:end -->":
            ends.append(index)
        else:
            raise ValueError(f"malformed orch:items marker on line {index + 1}; fix or remove it")
    if not starts and not ends:
        return
    span, layout = plan.get("span"), plan.get("layout")
    if (not span or not layout or len(starts) != 1 or len(ends) != 1
            or starts[0] != layout["start"] - 1 or ends[0] != layout["end"] or starts[0] <= span[0] or ends[0] >= span[1]):
        raise ValueError("orch:items markers must wrap only the Items table inside Current state")
def _valid_ref_end(text, end):
    if end >= len(text) or text[end].isspace():
        return True
    ch = text[end]
    return not (ch in "_-" or unicodedata.category(ch)[0] in ("L", "M", "N", "C")) and _REF_RANGE_RE.match(text, end) is None
def normalize_plan_ref(raw):
    trimmed = raw.strip()
    link = _REF_FULL_MD_LINK_RE.match(trimmed)
    token = (link.group(1) if link else trimmed).rstrip(".,;:)]}>")
    if not token or token in ("-", "—"):
        return None
    if m := _REF_URL_RE.match(token) or _REF_REPO_NUM_RE.match(token):
        return ("repo_number", m.group(1).lower(), m.group(2), f"{m.group(1).lower()}#{m.group(2)}")
    if m := _REF_NUM_RE.match(token):
        return ("number", "", m.group(1), f"#{m.group(1)}")
    return ("literal", "", token.lower(), token.lower())
def _consume_repo_spans(text, pattern, refs):
    parts, pos = [], 0
    for m in pattern.finditer(text):
        if _valid_ref_end(text, m.end()):
            parts.extend((text[pos:m.start()], " "))
            repo, num = m.group(1).lower(), m.group(2)
            refs.append((("repo_number", repo, num, f"{repo}#{num}"), m.group(0)))
            pos = m.end()
    return "".join((*parts, text[pos:]))
def extract_plan_refs(ref_text):
    refs = []
    def _collect(group):
        def _sub(match):
            if (n := normalize_plan_ref(match.group(group))) is not None:
                refs.append((n, match.group(group)))
            return " "
        return _sub
    rem = _consume_repo_spans(_consume_repo_spans(_REF_URL_SPAN_RE.sub(_collect(0), _REF_MD_LINK_RE.sub(_collect(1), ref_text or "")), _REF_GH_ADJ_RE, refs), _REF_REPO_SPACED_RE, refs)
    for part in _REF_SPLIT_RE.split(rem):
        if (n := normalize_plan_ref(part)) is not None:
            refs.append((n, part.strip().rstrip(".,;:)]}>")))
    return refs
def plan_refs_match(query, candidate, default_repo=None):
    q_kind, q_repo, q_val, _ = query
    c_kind, c_repo, c_val, _ = candidate
    repo = default_repo.lower() if default_repo else None
    if q_kind == "repo_number":
        return (q_repo == c_repo if c_kind == "repo_number" else c_kind == "number" and bool(repo) and q_repo == repo) and q_val == c_val
    if q_kind == "number":
        return (c_kind == "number" or (c_kind == "repo_number" and (not repo or c_repo == repo))) and q_val == c_val
    return c_kind == "literal" and q_val == c_val
def lookup_items_by_ref(rows, ref, default_repo=None):
    if (query := normalize_plan_ref(ref)) is None:
        return []
    matches = []
    for row in rows:
        hit = next((raw for cand, raw in extract_plan_refs(row.get("ref", "")) if plan_refs_match(query, cand, default_repo=default_repo)), None)
        if hit is None and query[0] == "literal" and row.get("id", "").lower() == query[2]:
            hit = row["id"]
        if hit is not None:
            matches.append({**row, "matched_ref": hit})
    return matches
