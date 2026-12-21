"""Plan ref lookup and orch:items marker validation (#492)."""

import re
import unicodedata
from urllib.parse import urlsplit

_FALLBACK_HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
_CURRENT_STATE_TITLE_RE = re.compile(r"current state(?:\s*\(.*\))?:?")
_REF_RANGE_RE = re.compile(r"[-–—]#?[0-9]")
_TRAILING_NUM_RE = re.compile(r"\s+#([0-9]+)")
_REF_REPO_SPACED_RE = re.compile(r"(?<![\w./:@-])([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)\s*#([0-9]+)")
_GH_ISSUE_PATH_RE = re.compile(r"^/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)/(?:pull|issues)/([0-9]+)(?:/.*)?$", re.I)
_GH_REPO_PATH_RE = re.compile(r"^/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$")
_DIGITS_RE = re.compile(r"^[0-9]+$")
_REF_REPO_NUM_RE = re.compile(r"^([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)#([0-9]+)$")
_REF_NUM_RE = re.compile(r"^(?:pr[-#\s]?|#)([0-9]+)$", re.I)
_REF_SPLIT_RE = re.compile(r"[,;\s]+")
_MARKER_PREFIX_RE = re.compile(r"<!--\s*orch:items\b")
_OPEN_TO_CLOSE = {"(": ")", "[": "]", "{": "}"}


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


def _is_word_pre(ch):
    return ch in "_./:@-" or ch.isalnum()


def _strip_url_punct(raw):
    bal = {")": 0, "]": 0, "}": 0}
    for ch in raw:
        if ch in _OPEN_TO_CLOSE:
            bal[_OPEN_TO_CLOSE[ch]] -= 1
        elif ch in bal:
            bal[ch] += 1
    end = len(raw)
    while end > 0:
        ch = raw[end - 1]
        if ch == ".":
            k = end
            while k > 0 and raw[k - 1] == ".":
                k -= 1
            if k > 0 and raw[k - 1] == "/":
                break
            end = k
        elif ch in ",;:>":
            end -= 1
        elif ch in bal and bal[ch] > 0:
            bal[ch] -= 1
            end -= 1
        else:
            break
    return raw[:end]


def _raw_authority_and_path(candidate):
    sep = candidate.find("://")
    if sep == -1:
        return None
    start = sep + 3
    n = len(candidate)
    auth_end = start
    while auth_end < n and candidate[auth_end] not in "/?#":
        auth_end += 1
    path_end = auth_end
    while path_end < n and candidate[path_end] not in "?#":
        path_end += 1
    return candidate[start:auth_end], candidate[auth_end:path_end]


def _has_dot_segment(raw_path):
    return any(seg.lower().replace("%2e", ".") in (".", "..") for seg in raw_path.split("/"))


def _parse_github_url(raw_url, *, allow_schemeless=False):
    if not raw_url or "\\" in raw_url or any(ch.isspace() for ch in raw_url):
        return None
    has_scheme = "://" in raw_url
    if not has_scheme and not allow_schemeless:
        return None
    candidate = raw_url if has_scheme else f"https://{raw_url}"
    raw_parts = _raw_authority_and_path(candidate)
    if raw_parts is None:
        return None
    authority, raw_path = raw_parts
    if ":" in authority or "@" in authority or "%" in authority:
        return None
    if authority.lower() not in ("github.com", "www.github.com") or _has_dot_segment(raw_path):
        return None
    try:
        parts = urlsplit(candidate)
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or parts.netloc.lower() not in ("github.com", "www.github.com"):
        return None
    path = parts.path
    if m := _GH_ISSUE_PATH_RE.match(path):
        return ("issue", m.group(1).lower(), m.group(2))
    if not parts.query and "?" not in raw_url.split("#", 1)[0]:
        if m := _GH_REPO_PATH_RE.match(path):
            repo = m.group(1).lower()
            if not parts.fragment and "#" not in raw_url:
                return ("repo", repo, None)
            if _DIGITS_RE.match(parts.fragment):
                return ("repo_num", repo, parts.fragment)
    return None


def _looks_like_url_at(text, i, limit):
    if i >= limit or not (text[i].isascii() and text[i].isalnum()):
        return False, i
    k, has_plus, last_dot = i, False, -1
    while k < limit:
        ch = text[k]
        if ch.isascii() and (ch.isalnum() or ch in ".-+"):
            if ch == "+":
                has_plus = True
            elif ch == ".":
                last_dot = k
            k += 1
        else:
            break
    if k + 3 < limit and text[k:k + 3] == "://" and text[i].isalpha() and text[k + 3] != "/":
        return True, k
    if not has_plus and last_dot != -1 and k - last_dot - 1 >= 2:
        tld = text[last_dot + 1:k]
        if all(c.isascii() and c.isalpha() for c in tld):
            p = k
            if p < limit and text[p] == ":":
                p += 1
                d0 = p
                while p < limit and text[p].isascii() and text[p].isdigit():
                    p += 1
                if p == d0:
                    return False, k
            if p + 1 < limit and text[p] == "/":
                return True, p
    return False, k


def _precompute_backtick_runs(text):
    runs = {}
    i, n = 0, len(text)
    while i < n:
        if text[i] != "`":
            i += 1
            continue
        start = i
        while i < n and text[i] == "`":
            i += 1
        runs.setdefault(i - start, []).append(start)
    return runs


def _skip_code_span(text, j, runs, cursor):
    n = len(text)
    run_end = j
    while run_end < n and text[run_end] == "`":
        run_end += 1
    if runs is None:
        return run_end, False
    k = run_end - j
    starts = runs.get(k, ())
    c = cursor.get(k, 0)
    while c < len(starts) and starts[c] < run_end:
        c += 1
    cursor[k] = c
    if c < len(starts):
        return starts[c] + k, True
    return run_end, False


def _find_close_bracket(text, start, memo):
    if start >= memo["bracket_cached_from"]:
        return memo["bracket_cached_pairs"].get(start)
    n = len(text)
    runs, cursor = memo["tick_runs"], memo["bracket_tick_cursor"]
    stack, pairs, j = [start], {}, start + 1
    while j < n:
        ch = text[j]
        if ch == "\\":
            j += 2
            continue
        if ch == "`" and runs is not None:
            j, _ = _skip_code_span(text, j, runs, cursor)
            continue
        if ch == "[":
            stack.append(j)
        elif ch == "]":
            open_idx = stack.pop()
            if not stack:
                return j
            pairs[open_idx] = j
            if j + 1 < n and text[j + 1] == "(":
                end_i, dest, consumed = _scan_md_link(text, open_idx, j, memo, allow_unclosed=False)
                if consumed and dest is not None:
                    j = end_i
                    continue
        j += 1
    memo["bracket_cached_from"] = start
    memo["bracket_cached_pairs"] = pairs
    return None


def _precompute_next_non_ws(text):
    n = len(text)
    nxt = [n] * (n + 1)
    cur = n
    for i in range(n - 1, -1, -1):
        if not text[i].isspace():
            cur = i
        nxt[i] = cur
    return nxt


def _precompute_bare_dests(text):
    n = len(text)
    paren_dest, run_dest = {}, {}
    j = 0
    while j < n:
        if text[j].isspace():
            j += 1
            continue
        run_start, pstack, run_stop = j, [], None
        while j < n and not text[j].isspace():
            ch = text[j]
            if ch == "\\" and j + 1 < n:
                j += 2
                continue
            if ch == "(":
                pstack.append(j)
            elif ch == ")":
                if pstack:
                    paren_dest[pstack.pop()] = (j, 0)
                elif run_stop is None:
                    run_stop = (j, 0)
            j += 1
        for m, open_idx in enumerate(pstack):
            paren_dest[open_idx] = (j, len(pstack) - 1 - m)
        run_dest[run_start] = run_stop if run_stop is not None else (j, len(pstack))
    return paren_dest, run_dest


def _init_scan_memo(text):
    n = len(text)
    paren_dest, run_dest = _precompute_bare_dests(text)
    return {
        "rangle": (n, n, False),
        "paren_dest": paren_dest,
        "run_dest": run_dest,
        "next_non_ws": _precompute_next_non_ws(text),
        "title_cache": {")": (n, n, False), '"': (n, n, False), "'": (n, n, False)},
        "no_rparen_from": text.rfind(")") + 1,
        "tick_runs": _precompute_backtick_runs(text) if "`" in text else None,
        "tick_cursor": {},
        "bracket_tick_cursor": {},
        "bracket_cached_from": n + 1,
        "bracket_cached_pairs": {},
    }


def _read_link_dest(text, open_p, start, memo):
    n = len(text)
    if start < n and text[start] == "<":
        d0 = start + 1
        lo, hi, found = memo["rangle"]
        if lo <= d0 < hi:
            return d0, hi, (hi + 1 if found else hi), 0, found, True
        p = d0
        while p < n and text[p] not in ">\n\r":
            p += 2 if text[p] == "\\" and p + 1 < n else 1
        found = p < n and text[p] == ">"
        memo["rangle"] = (d0, p, found)
        return d0, p, (p + 1 if found else p), 0, found, True
    if start >= n:
        return start, start, start, 0, True, False
    end, depth = memo["paren_dest"][open_p] if start == open_p + 1 else memo["run_dest"][start]
    return start, end, end, depth, True, False


def _skip_link_title(text, start, memo):
    n = len(text)
    if start >= n or text[start] not in ('"', "'", "("):
        return start
    end_ch = ")" if text[start] == "(" else text[start]
    lo, hi, found = memo["title_cache"][end_ch]
    if lo <= start + 1 < hi:
        p = hi
    else:
        p = start + 1
        while p < n and text[p] != end_ch:
            p += 2 if text[p] == "\\" and p + 1 < n else 1
        found = p < n and text[p] == end_ch
        memo["title_cache"][end_ch] = (start + 1, p, found)
    return memo["next_non_ws"][p + 1] if found else p


def _scan_md_link(text, start, close_b, memo, *, allow_unclosed=True):
    n = len(text)
    open_p = close_b + 1
    next_non_ws = memo["next_non_ws"]
    p = next_non_ws[open_p + 1]
    d0, d1, after_dest, depth, angle_ok, had_angle = _read_link_dest(text, open_p, p, memo)
    p = next_non_ws[after_dest]
    if angle_ok and (d1 > d0 or had_angle) and p > after_dest:
        p = _skip_link_title(text, p, memo)
    if angle_ok and p < n and text[p] == ")":
        return p + 1, text[d0:d1], True
    if not allow_unclosed:
        return start, None, False
    is_url, _ = _looks_like_url_at(text, d0, d1)
    if not is_url:
        return start, None, False
    if p >= memo["no_rparen_from"]:
        return n, None, True
    q = p
    while q < n:
        ch = text[q]
        if ch == "\\" and q + 1 < n:
            q += 2
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            if depth == 0:
                return q + 1, None, True
            depth -= 1
        q += 1
    memo["no_rparen_from"] = min(memo["no_rparen_from"], p)
    return n, None, True


def _emit_dest_ref(dest, refs):
    if not dest:
        return
    parsed = _parse_github_url(dest, allow_schemeless=False)
    if parsed is not None and parsed[0] in ("issue", "repo_num"):
        refs.append((("repo_number", parsed[1], parsed[2], f"{parsed[1]}#{parsed[2]}"), dest))


def _scan_links_and_urls(text, refs):
    n = len(text)
    memo = _init_scan_memo(text)
    runs, top_cursor = memo["tick_runs"], memo["tick_cursor"]
    free, i, cur_tok_end, url_skip_until = [], 0, 0, 0
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n and text[i + 1] in ("\\", "[", "`"):
            free.append(text[i:i + 2])
            i += 2
            continue
        if ch == "`" and runs is not None:
            next_i, closed = _skip_code_span(text, i, runs, top_cursor)
            free.append("," if closed else text[i:next_i])
            i = next_i
            continue
        if ch == "[" and (close_b := _find_close_bracket(text, i, memo)) is not None:
            nxt = text[close_b + 1] if close_b + 1 < n else ""
            if nxt == "(":
                end_i, dest, consumed = _scan_md_link(text, i, close_b, memo)
                if consumed:
                    _emit_dest_ref(dest, refs)
                    free.append(",")
                    i = end_i
                    continue
            elif nxt == "[" and (close_b2 := _find_close_bracket(text, close_b + 1, memo)) is not None:
                free.append(",")
                i = close_b2 + 1
                continue
            free.append(",")
            i = close_b + 1
            continue
        if i >= url_skip_until and (i == 0 or not _is_word_pre(text[i - 1])) and ch.isascii() and ch.isalnum():
            if cur_tok_end <= i:
                cur_tok_end = i
                while cur_tok_end < n and not text[cur_tok_end].isspace() and text[cur_tok_end] not in "<>":
                    cur_tok_end += 1
            is_url, fail_end = _looks_like_url_at(text, i, cur_tok_end)
            if is_url:
                raw_tok = text[i:cur_tok_end]
                tok = _strip_url_punct(raw_tok)
                tok_end = i + len(tok)
                had_punct = len(tok) < len(raw_tok)
                parsed = _parse_github_url(tok, allow_schemeless=True)
                next_i = tok_end if had_punct else cur_tok_end
                if parsed is not None and parsed[0] == "issue":
                    refs.append((("repo_number", parsed[1], parsed[2], f"{parsed[1]}#{parsed[2]}"), tok))
                elif parsed is not None and parsed[0] == "repo_num":
                    if _valid_ref_end(text, tok_end):
                        refs.append((("repo_number", parsed[1], parsed[2], f"{parsed[1]}#{parsed[2]}"), tok))
                elif not had_punct and (t := _TRAILING_NUM_RE.match(text, cur_tok_end)) and _valid_ref_end(text, t.end()):
                    if parsed is not None and parsed[0] == "repo":
                        refs.append((("repo_number", parsed[1], t.group(1), f"{parsed[1]}#{t.group(1)}"), text[i:t.end()]))
                    next_i = t.end()
                free.append(",")
                i = next_i
                continue
            url_skip_until = fail_end
        free.append(text[i])
        i += 1
    return "".join(free)


def normalize_plan_ref(raw):
    trimmed = raw.strip()
    if trimmed.startswith("["):
        memo = _init_scan_memo(trimmed)
        if (close_b := _find_close_bracket(trimmed, 0, memo)) is not None and close_b + 1 < len(trimmed) and trimmed[close_b + 1] == "(":
            end_i, dest, consumed = _scan_md_link(trimmed, 0, close_b, memo)
            if consumed and dest is not None and not trimmed[end_i:].rstrip(".,;:)]}>"):
                parsed = _parse_github_url(dest, allow_schemeless=False)
                if parsed is not None and parsed[0] in ("issue", "repo_num"):
                    return ("repo_number", parsed[1], parsed[2], f"{parsed[1]}#{parsed[2]}")
                return ("literal", "", dest.lower(), dest.lower()) if dest else None
    is_url, _ = _looks_like_url_at(trimmed, 0, len(trimmed))
    token = _strip_url_punct(trimmed) if is_url else trimmed.rstrip(".,;:)]}>")
    if not token or token in ("-", "—"):
        return None
    parsed = _parse_github_url(token, allow_schemeless=False)
    if parsed is not None and parsed[0] in ("issue", "repo_num"):
        return ("repo_number", parsed[1], parsed[2], f"{parsed[1]}#{parsed[2]}")
    if m := _REF_REPO_NUM_RE.match(token):
        return ("repo_number", m.group(1).lower(), m.group(2), f"{m.group(1).lower()}#{m.group(2)}")
    if m := _REF_NUM_RE.match(token):
        return ("number", "", m.group(1), f"#{m.group(1)}")
    return ("literal", "", token.lower(), token.lower())


def _consume_repo_spans(text, pattern, refs):
    parts, pos = [], 0
    for m in pattern.finditer(text):
        if _valid_ref_end(text, m.end()):
            parts.extend((text[pos:m.start()], ","))
            repo, num = m.group(1).lower(), m.group(2)
            refs.append((("repo_number", repo, num, f"{repo}#{num}"), m.group(0)))
            pos = m.end()
    return "".join((*parts, text[pos:]))


def extract_plan_refs(ref_text):
    refs = []
    rem = _scan_links_and_urls(ref_text or "", refs)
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
