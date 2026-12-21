"""Plan ref lookup and orch:items marker validation (#492)."""

import re
import unicodedata

_FALLBACK_HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
_CURRENT_STATE_TITLE_RE = re.compile(r"current state(?:\s*\(.*\))?:?")
_REF_MD_LINK_RE = re.compile(r"\[[^\]]*\]\(([a-z][a-z0-9+.-]*://(?:[^()\s]+|\([^()\s]*\))+)\)", re.I)
_REF_FULL_MD_LINK_RE = re.compile(r"^\[[^\]]*\]\((https?://[^)\s]+)\)[.,;:]*$", re.I)
_REF_RANGE_RE = re.compile(r"[-–—]#?[0-9]")
_OUTER_URL_RE = re.compile(r"(?<![\w./:@-])(?:[a-z][a-z0-9+.-]*://[^\s<>]+|[a-z0-9.-]+\.[a-z]{2,}(?::[0-9]+)?/[^\s<>]+)", re.I)
_GH_REPO_REF_RE = re.compile(r"^(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)(?:#([0-9]+))?$", re.I)
_TRAILING_NUM_RE = re.compile(r"\s+#([0-9]+)")
_REF_REPO_SPACED_RE = re.compile(r"(?<![\w./:@-])([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)\s*#([0-9]+)")
_REF_URL_RE = re.compile(r"^https?://(?:www\.)?github\.com/([^/\s]+/[^/\s]+)/(?:pull|issues)/([0-9]+)(?:[/?#].*)?$", re.I)
_PAIR_OPEN = {")": "(", "]": "[", "}": "{"}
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


def validate_single_current_state(plain, plans=None):
    heading_re = getattr(plans, "_PLAN_HEADING", _FALLBACK_HEADING_RE)
    count = sum(
        1 for line in (plain or ())
        if (m := heading_re.match(line)) and _CURRENT_STATE_TITLE_RE.fullmatch(m.group(2).lower())
    )
    if count > 1:
        raise ValueError("multiple Current state sections")


def validate_single_items_table(plan, plans=None):
    span, plain = plan.get("span"), plan.get("plain") or ()
    if not span:
        return
    start, end = span
    cells = getattr(plans, "_cells", None) if plans is not None else None
    item_cols = dict(getattr(plans, "_ITEM_COLS", ())) if plans is not None else {}
    id_re = re.compile(rf"\b(?:{item_cols.get('id', r'^(?:id|item id)$')})\b", re.I)
    state_re = re.compile(rf"\b(?:{item_cols.get('state', r'state|status')})\b", re.I)
    item_re = re.compile(rf"\b(?:{item_cols.get('item', r'item|program|work')})\b", re.I)
    what_re = re.compile(rf"\b(?:{item_cols.get('what', r'what|change')})\b", re.I)
    found = 0
    for i in range(start + 1, end):
        line = plain[i]
        if not line.lstrip().startswith("|") or (i > start + 1 and plain[i - 1].lstrip().startswith("|")):
            continue
        head = [c.lower() for c in (cells(line) if cells is not None else [p.strip() for p in line.strip().strip("|").split("|")])]
        is_items = "needs owner" in head or (
            any(state_re.search(c) for c in head)
            and (any(id_re.search(c) for c in head) or (any(item_re.search(c) for c in head) and any(what_re.search(c) for c in head)))
        )
        if is_items:
            found += 1
            if found > 1:
                raise ValueError("multiple Items tables inside Current state")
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
def _strip_url_punct(raw):
    end = len(raw)
    while end > 0:
        ch = raw[end - 1]
        if ch in ".,;:>":
            end -= 1
        elif ch in _PAIR_OPEN and raw[:end].count(ch) > raw[:end].count(_PAIR_OPEN[ch]):
            end -= 1
        else:
            break
    return raw[:end]


def _consume_outer_urls(text, refs):
    parts, pos = [], 0
    while m := _OUTER_URL_RE.search(text, pos):
        parts.append(text[pos:m.start()])
        raw_tok = m.group(0)
        tok = _strip_url_punct(raw_tok)
        tok_end = m.start() + len(tok)
        had_punct = len(tok) < len(raw_tok)
        consumed_end = tok_end
        if u := _REF_URL_RE.match(tok):
            repo, num = u.group(1).lower(), u.group(2)
            refs.append((("repo_number", repo, num, f"{repo}#{num}"), tok))
        elif g := _GH_REPO_REF_RE.match(tok):
            repo, num = g.group(1).lower(), g.group(2)
            if num is not None:
                if _valid_ref_end(text, tok_end):
                    refs.append((("repo_number", repo, num, f"{repo}#{num}"), tok))
            elif not had_punct and (t := _TRAILING_NUM_RE.match(text, m.end())) and _valid_ref_end(text, t.end()):
                refs.append((("repo_number", repo, t.group(1), f"{repo}#{t.group(1)}"), text[m.start():t.end()]))
                consumed_end = t.end()
        elif not had_punct and (t := _TRAILING_NUM_RE.match(text, m.end())) and _valid_ref_end(text, t.end()):
            consumed_end = t.end()
        parts.append(" ")
        pos = max(consumed_end, tok_end if had_punct else m.end())
    parts.append(text[pos:])
    return "".join(parts)


def extract_plan_refs(ref_text):
    refs = []
    def _collect_md(match):
        url = match.group(1)
        if _REF_URL_RE.match(_strip_url_punct(url)) and (n := normalize_plan_ref(url)) is not None:
            refs.append((n, url))
        return " "
    rem = _REF_MD_LINK_RE.sub(_collect_md, ref_text or "")
    rem = _consume_outer_urls(rem, refs)
    rem = _consume_repo_spans(rem, _REF_REPO_SPACED_RE, refs)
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
