"""By-ref lookup (#492), iterative critical-path ready ordering, and advisory path overlap."""

from collections import deque
import fnmatch
import json
import os
import re


STATE_SUFFIX = ".state.json"

_REF_TOKEN = re.compile(
    r"(?:https://github\.com/(?P<url>[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+)/(?P<url_kind>issues|pull)/"
    r"|(?:(?P<repo>[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+)\s*)?(?P<prefix>PR-|#))"
    r"(?P<num>[0-9]+)",
    re.I,
)


def _extract_ref_keys(core, text, default_repo=None):
    keys = set()
    if not text:
        return keys
    for match in _REF_TOKEN.finditer(text):
        url_repo = match.group("url")
        url_kind = match.group("url_kind")
        prefix = match.group("prefix") or ""
        raw_repo = url_repo or match.group("repo") or default_repo
        repo = core._forge_repo(raw_repo) if raw_repo else None
        if url_kind:
            kind = "pull" if url_kind.lower() == "pull" else "issue"
        elif prefix.upper() == "PR-":
            kind = "pull"
        else:
            kind = None
        num = int(match.group("num"))
        keys.add((kind, repo, num))
    return keys


def resolve_item_by_ref(core, rows, ref, *, repo=None, default_repo=None, options=None):
    """Exact (repo- and kind-qualified when given) ref lookup (#492). Never mutates state."""
    eff_default = repo or default_repo or (options.get("default_repo") if options else None)
    norm_repo = core._forge_repo(repo) if repo else None
    target_keys = _extract_ref_keys(core, ref, default_repo=norm_repo)
    if not target_keys:
        return {
            "status": "not_found",
            "ref": ref,
            "matches": [],
            "action": "pass a ref like #N or owner/repo#N, or set --ref on the right item",
        }

    matches = []
    closest = None
    for row in rows:
        item_keys = _extract_ref_keys(core, str(row.get("ref") or ""), default_repo=eff_default)
        hit = False
        for t_kind, t_repo, t_num in target_keys:
            for i_kind, i_repo, i_num in item_keys:
                if i_num != t_num:
                    continue
                if t_repo is not None and i_repo != t_repo:
                    continue
                if t_kind is not None and i_kind is not None and i_kind != t_kind:
                    continue
                hit = True
                break
            if hit:
                break
        if hit:
            matches.append(row)
        elif closest is None and any(
            abs(i_num - t_num) <= 2 and (t_repo is None or i_repo == t_repo)
            for _, t_repo, t_num in target_keys
            for _, i_repo, i_num in item_keys
        ):
            closest = row

    if len(matches) == 1:
        return {"status": "ok", "ref": ref, "item": matches[0], "matches": matches, "action": None}
    if len(matches) > 1:
        summary = "; ".join(f"{m.get('id', '?')} — {m.get('title', '')}" for m in matches)
        return {
            "status": "ambiguous",
            "ref": ref,
            "matches": matches,
            "message": f"multiple items match {ref}: {summary}",
            "action": "rerun with the item id",
        }
    if closest is not None:
        return {
            "status": "not_found",
            "ref": ref,
            "matches": [],
            "closest": closest,
            "action": f"no exact match for {ref}; closest item is {closest.get('id', '?')} — {closest.get('title', '')}, or add --ref {ref} on the right item",
        }
    return {
        "status": "not_found",
        "ref": ref,
        "matches": [],
        "action": f"no item matches {ref}; add --ref {ref} on the right item",
    }


def critical_path_order(ready_rows, *, all_rows=None, options=None, state_kind_fn=None):
    """Order ready items deterministically by (unblocks_downstream_count DESC, phase_remaining ASC, position).

    Depth DP uses iterative Kahn topological sort in O(V+E); downstream reachability runs
    iteratively per ready item in O(R*(V+E)) (zero recursion), with explicit cycle handling.
    """
    rows = list(all_rows) if all_rows is not None else list(ready_rows)
    by_id = {r["id"]: r for r in rows if r.get("id")}
    children = {rid: set() for rid in by_id}
    parents = {rid: set() for rid in by_id}
    for r in rows:
        rid = r.get("id")
        if not rid:
            continue
        is_done = bool(state_kind_fn and options and state_kind_fn(r.get("state", ""), options) == "done")
        if is_done:
            continue
        for dep in r.get("after") or ():
            if dep in children and dep != rid:
                children[dep].add(rid)
                parents[rid].add(dep)

    out_deg = {rid: len(ch) for rid, ch in children.items()}
    depth = {rid: 1 for rid in by_id}
    queue = deque(rid for rid, deg in out_deg.items() if deg == 0)
    while queue:
        u = queue.popleft()
        du = depth[u]
        for p in parents[u]:
            if du + 1 > depth[p]:
                depth[p] = du + 1
            out_deg[p] -= 1
            if out_deg[p] == 0:
                queue.append(p)

    downstream = {}
    for r in ready_rows:
        start = r.get("id", "")
        if start in downstream:
            continue
        seen = set()
        stack = list(children.get(start, ()))
        while stack:
            cur = stack.pop()
            if cur == start or cur in seen:
                continue
            seen.add(cur)
            stack.extend(children.get(cur, ()))
        downstream[start] = len(seen)

    positions = {id(r): i for i, r in enumerate(ready_rows)}
    return sorted(
        ready_rows,
        key=lambda r: (-downstream.get(r.get("id", ""), 0), depth.get(r.get("id", ""), 1), positions[id(r)]),
    )


def _norm_glob(pat):
    s = str(pat or "").strip().replace("\\", "/")
    while s.startswith("./"):
        s = s[2:]
    return s


def _split_wildcard(pat):
    for i, ch in enumerate(pat):
        if ch in "*?[":
            return pat[:i], pat[i + 1:]
    return pat, None


def _glob_prefix(pat):
    for i, ch in enumerate(pat):
        if ch in "*?[":
            cut = pat.rfind("/", 0, i)
            return pat[:cut + 1] if cut >= 0 else ""
    return pat


def patterns_overlap(a, b):
    na, nb = _norm_glob(a), _norm_glob(b)
    if not na or not nb:
        return False
    if na == nb or fnmatch.fnmatchcase(na, nb) or fnmatch.fnmatchcase(nb, na):
        return True
    has_wa = any(c in na for c in "*?[")
    has_wb = any(c in nb for c in "*?[")
    if has_wa and has_wb:
        pa, pb = _glob_prefix(na), _glob_prefix(nb)
        if pa and pb and (pa.startswith(pb) or pb.startswith(pa)):
            return True
        la, ra = _split_wildcard(na)
        lb, rb = _split_wildcard(nb)
        if (ra is not None and "*" not in ra and "?" not in ra and "[" not in ra
                and rb is not None and "*" not in rb and "?" not in rb and "[" not in rb):
            for witness in (lb + ra, la + rb, lb + "x" + ra, la + "x" + rb):
                if fnmatch.fnmatchcase(witness, na) and fnmatch.fnmatchcase(witness, nb):
                    return True
    return False


def detect_path_overlaps(
    core,
    plans_dir,
    *,
    repo,
    paths,
    exclude_plan=None,
    exclude_item=None,
    options=None,
    state_kind_fn=None,
    advisory=True,
):
    """Find active in-progress items in open `<slug>.state.json` files targeting overlapping paths."""
    if not advisory or not paths or not repo or not os.path.isdir(plans_dir):
        return []
    canon_repo = core._forge_repo(repo) or repo.strip().lower()
    overlaps = []
    for name in sorted(os.listdir(plans_dir)):
        if not name.endswith(STATE_SUFFIX):
            continue
        slug = name[:-len(STATE_SUFFIX)]
        try:
            with open(os.path.join(plans_dir, name), encoding="utf-8") as fh:
                state = json.load(fh)
        except (OSError, ValueError):
            continue
        if not isinstance(state, dict) or state.get("closed"):
            continue
        st_repo = core._forge_repo(state.get("repo") or "") or (state.get("repo") or "").strip().lower()
        if st_repo != canon_repo:
            continue
        for item in state.get("items") or []:
            iid = item.get("id", "")
            if exclude_plan == slug and (exclude_item is None or exclude_item == iid):
                continue
            raw_state = item.get("state", "")
            is_active = (
                state_kind_fn(raw_state, options) == "in-progress"
                if (state_kind_fn and options)
                else raw_state.strip().lower() in ("in-progress", "in progress", "active")
            )
            if not is_active:
                continue
            for other_glob in item.get("paths") or ():
                for target_glob in paths:
                    if patterns_overlap(target_glob, other_glob):
                        overlaps.append({
                            "plan": slug,
                            "item": iid,
                            "glob": other_glob,
                            "target": target_glob,
                            "repo": canon_repo,
                        })
                        break
    return overlaps


def format_overlap_note(overlap):
    return f"note: overlap: active run {overlap['item']} in {overlap['plan']}/{overlap['item']} targets {overlap['glob']}"


def plan_check_issues(core, ps, path, plain, span, layout, items, plans_state):
    """Return (warnings, fixes) for marker bounds, duplicate IDs, divergence, and state.json parity."""
    warns, fixes = [], []
    marker_status, marker_detail = ps.validate_markers(plain, span=span, layout=layout, check_bounds=True)
    if marker_status == "invalid":
        warns.append(f"invalid item markers: {marker_detail}")
        fixes.append("repair the orch:items:start / orch:items:end markers so exactly one valid pair wraps the Items table")
    if plans_state != "json":
        return warns, fixes
    if items:
        seen, dups = set(), []
        for row in items:
            rid = row["id"]
            if rid in seen and rid not in dups:
                dups.append(rid)
            seen.add(rid)
        if dups:
            warns.append("duplicate item ID(s): " + ", ".join(core._capped(dups)))
            fixes.append("give every Items row a unique ID before updating")
    state = ps.read_state(path)
    if state is None:
        return warns, fixes
    if marker_status == "missing":
        warns.append("missing orch:items:start / orch:items:end markers in json mode")
        fixes.append("run orch.py item sync to re-render the marked Items block from state.json")
    if state.get("markdown_diverged"):
        warns.append("plan was modified in markdown rollback mode; state.json is diverged")
        fixes.append("reconcile or re-import state.json before resuming json mode")
    parity = ps.check_render_parity(core, {"path": path, "layout": layout, "plain": plain, "span": span}, state)
    if parity:
        warns.append("render parity mismatch with state.json: " + "; ".join(core._capped(parity)))
        fixes.append("re-render the marked Items block from state.json using orch.py item sync")
    return warns, fixes
