"""Machine-owned plan state (<slug>.state.json), CAS-safe Markdown rendering,
by-ref lookup (#492), critical-path ready ordering, and advisory path overlap."""

from contextlib import suppress
from datetime import datetime, timezone
import fnmatch
import hashlib
import json
import os
import re


STATE_SCHEMA = "orch.plan_state.v1"
STATE_SUFFIX = ".state.json"
BACKUP_SUFFIX = ".bak"
ITEMS_START_MARKER = "<!-- orch:items:start -->"
ITEMS_END_MARKER = "<!-- orch:items:end -->"

DEFAULT_PLANS_STATE = "markdown"
DEFAULT_OVERLAP_ADVISORY = "on"
DEFAULT_OWNER_STALE_HOURS = 24
DEFAULT_ARCHIVE_CLOSED = False

_REF_TOKEN = re.compile(
    r"(?:https://github\.com/(?P<url>[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+)/(?:issues|pull)/"
    r"|(?:(?P<repo>[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+)\s*)?#)"
    r"(?P<num>[0-9]+)",
    re.I,
)


def _pref(core, assets, key, default=None):
    # orch_assets.py is unchanged in this PR; follow-up registers plans.* in PREFERENCE_KEYS for core._preference.
    container = core._sibling_module("orch_assets")._preference_container(assets)
    cur = container
    for part in key.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return default
        cur = cur[part]
    return cur


def plans_state_mode(core, assets):
    raw = _pref(core, assets, "plans.state", DEFAULT_PLANS_STATE)
    if isinstance(raw, str) and raw.strip().lower() in ("json", "markdown"):
        return raw.strip().lower()
    return DEFAULT_PLANS_STATE


def overlap_advisory_enabled(core, assets):
    raw = _pref(core, assets, "plans.overlap_advisory", DEFAULT_OVERLAP_ADVISORY)
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, str):
        return raw.strip().lower() not in ("off", "false", "0", "no")
    return True


def owner_stale_hours(core, assets):
    raw = _pref(core, assets, "plans.owner_stale_hours", DEFAULT_OWNER_STALE_HOURS)
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
        return raw
    return DEFAULT_OWNER_STALE_HOURS


def archive_closed_enabled(core, assets):
    return _pref(core, assets, "plans.archive_closed", DEFAULT_ARCHIVE_CLOSED) is True


def state_path(plan_path):
    base = plan_path[:-3] if plan_path.endswith(".md") else plan_path
    return base + STATE_SUFFIX


def backup_path(plan_path):
    return plan_path + BACKUP_SUFFIX


def read_state(plan_path):
    path = state_path(plan_path)
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def save_state(core, plan_path, state, *, expected_rev=None):
    path = state_path(plan_path)
    if expected_rev is not None:
        current = read_state(plan_path)
        current_rev = current.get("rev", 0) if isinstance(current, dict) else 0
        if current_rev != expected_rev:
            raise ValueError(
                f"plan state conflict: expected rev {expected_rev}, found rev {current_rev}; reload and retry"
            )
    payload = json.dumps(state, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    core._atomic_text(path, payload)
    return path


def _sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def marker_span(plain):
    """Return (start_idx, end_idx) inclusive of marker lines, or None if missing/invalid."""
    start_idx = end_idx = None
    for i, line in enumerate(plain):
        stripped = line.strip()
        if stripped == ITEMS_START_MARKER:
            if start_idx is not None:
                return None
            start_idx = i
        elif stripped == ITEMS_END_MARKER:
            if start_idx is None or end_idx is not None:
                return None
            end_idx = i
    if start_idx is None or end_idx is None or end_idx <= start_idx:
        return None
    return start_idx, end_idx


def _table_region(plan):
    mspan = marker_span(plan["plain"])
    if mspan is not None:
        return mspan[0], mspan[1] + 1, True
    layout = plan.get("layout")
    if layout:
        return layout["start"], layout["end"], False
    if plan.get("span"):
        end = plan["span"][1]
        return end, end, False
    end = len(plan["lines"])
    return end, end, False


def prose_digest(lines, start, end):
    return _sha256_text("".join(lines[:start] + lines[end:]))


def table_digest(lines):
    return _sha256_text("".join(lines))


def _row_to_item(row):
    item = {
        "id": row.get("id", ""),
        "title": row.get("title", ""),
        "item": row.get("item", row.get("title", "")),
        "state": row.get("state", ""),
        "ref": row.get("ref", ""),
        "owner": row.get("owner", "no"),
        "note": row.get("note", ""),
        "after": list(row.get("after") or ()),
        "updated": row.get("updated", ""),
        "threads": list(row.get("threads") or ()),
        "thread_harnesses": dict(row.get("thread_harnesses") or {}),
        "decisions": row.get("decisions", ""),
        "failure_class": row.get("failure_class", ""),
        "asked_at": row.get("asked_at", ""),
        "rejected_decisions": row.get("rejected_decisions", ""),
        "paths": list(row.get("paths") or ()),
    }
    return item


def _apply_changes_to_item(item, changes, stamp):
    updated = dict(item)
    for key, value in changes.items():
        if key == "after":
            updated["after"] = [p.strip() for p in value.split(",") if p.strip()] if isinstance(value, str) else list(value)
        elif key == "threads":
            updated["threads"] = [p.strip() for p in value.split(",") if p.strip()] if isinstance(value, str) else list(value)
        elif key == "thread_harnesses":
            if isinstance(value, str):
                with suppress(ValueError):
                    parsed = json.loads(value)
                    updated["thread_harnesses"] = parsed if isinstance(parsed, dict) else {}
            elif isinstance(value, dict):
                updated["thread_harnesses"] = dict(value)
        elif key == "paths":
            updated["paths"] = [p.strip() for p in value.split(",") if p.strip()] if isinstance(value, str) else list(value)
        else:
            updated[key] = value
    updated["updated"] = stamp
    return updated


def _item_field_text(item, key):
    value = item.get(key, "")
    if key in ("after", "threads"):
        return ", ".join(value) if isinstance(value, list) else str(value or "")
    if key == "thread_harnesses":
        return json.dumps(value, ensure_ascii=False) if value else ""
    if key == "paths":
        return ", ".join(value) if isinstance(value, list) else str(value or "")
    return str(value or "")


def _escape_cell(value):
    return str(value).replace("\\", "\\\\").replace("|", "\\|")


def _extract_repo(core, plan, options=None):
    plans_mod = core._sibling_module("orch_plans")
    if plan.get("span"):
        aliases = {"repo": "repo", "forge repo": "repo", "repository": "repo"}
        values = plans_mod._plan_fields(plan["plain"][:plan["span"][1]], aliases).get("repo", [])
        if values:
            repo = core._forge_repo(values[-1].strip("`"))
            if repo:
                return repo
    if options and options.get("default_repo"):
        return core._forge_repo(options["default_repo"])
    return None


def _build_state_from_plan(core, plan, *, now=None, owner_host=None, options=None):
    layout = plan.get("layout")
    rows = layout["rows"] if layout else []
    stamp = (now or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat(timespec="seconds")
    plans_mod = core._sibling_module("orch_plans")
    _, unblocks = plans_mod._unblock_times(core, plan) if plan.get("span") else (None, {})
    stored_layout = None
    if layout:
        stored_layout = {
            "head": list(layout["head"]),
            "columns": dict(layout["columns"]),
            "separator": list(layout["separator"]) if layout["separator"] else None,
        }
    return {
        "schema": STATE_SCHEMA,
        "rev": 1,
        "repo": _extract_repo(core, plan, options),
        "owner_host": owner_host,
        "owner_seen_at": stamp,
        "closed": bool(plan.get("closed")),
        "unblocked": dict(unblocks),
        "layout": stored_layout,
        "last_rendered_table_sha256": None,
        "items": [_row_to_item(r) for r in rows],
    }


def _render_table_lines(state, *, eol="\n"):
    plans_layout = state.get("layout") or {}
    head = list(plans_layout.get("head") or ["ID", "Item", "State", "PR / issue", "Needs owner", "Note", "After", "Updated"])
    columns = dict(plans_layout.get("columns") or {
        "id": 0, "item": 1, "state": 2, "ref": 3, "owner": 4, "note": 5, "after": 6, "updated": 7
    })
    separator = plans_layout.get("separator")
    if separator and len(separator) != len(head):
        separator = None
    if not separator:
        separator = ["---"] * len(head)

    extra_labels = (
        ("threads", "Threads"),
        ("thread_harnesses", "Thread harnesses"),
        ("decisions", "Decisions"),
        ("failure_class", "Failure class"),
        ("asked_at", "Asked at"),
        ("rejected_decisions", "Rejected decisions"),
    )
    items = state.get("items") or []
    for key, label in extra_labels:
        if key not in columns and any(_item_field_text(it, key) for it in items):
            columns[key] = len(head)
            head.append(label)
            separator.append("---")

    def table_line(cells):
        return "| " + " | ".join(cells) + " |" + eol

    lines = [table_line(head), table_line(separator)]
    for item in items:
        cells = [""] * len(head)
        for key, idx in columns.items():
            if idx < len(cells):
                if key == "item" and "what" in columns:
                    # Preserve split Item/What tables where legacy_key sits in item col.
                    cells[idx] = _escape_cell(item.get("id", ""))
                elif key == "what":
                    cells[idx] = _escape_cell(item.get("title", ""))
                else:
                    cells[idx] = _escape_cell(_item_field_text(item, key))
        lines.append(table_line(cells))
    return lines


def check_render_parity(core, plan, state):
    """Compare state items against the Markdown table in `plan`. Return list of mismatch strings."""
    layout = plan.get("layout")
    state_items = state.get("items") or []
    if not layout:
        return ["missing Items table in Markdown"] if state_items else []
    md_rows = layout["rows"]
    mismatches = []
    if len(md_rows) != len(state_items):
        mismatches.append(f"row count differs (markdown={len(md_rows)}, state={len(state_items)})")
    state_by_id = {it["id"]: it for it in state_items}
    compare_fields = ("title", "state", "ref", "owner", "note", "after", "updated", "threads")
    for row in md_rows:
        rid = row.get("id", "")
        it = state_by_id.get(rid)
        if it is None:
            mismatches.append(f"item {rid!r} present in Markdown but missing from state.json")
            continue
        for field in compare_fields:
            md_val = row.get(field, "")
            st_val = it.get(field, "")
            if field in ("after", "threads"):
                md_norm = list(md_val or ())
                st_norm = list(st_val or ())
            else:
                md_norm = str(md_val or "")
                st_norm = str(st_val or "")
            if md_norm != st_norm:
                mismatches.append(f"item {rid!r} field {field!r} differs (markdown={md_norm!r}, state={st_norm!r})")
    return mismatches


def ensure_state(core, plan, *, now=None, owner_host=None, options=None):
    """Lazily and idempotently import `<slug>.md` into `<slug>.state.json` with a `.md.bak` backup."""
    existing = read_state(plan["path"])
    if existing is not None:
        return existing, False, []

    bak = backup_path(plan["path"])
    if not os.path.exists(bak):
        core._atomic_text(bak, "".join(plan["lines"]), mode=plan.get("mode"))

    state = _build_state_from_plan(core, plan, now=now, owner_host=owner_host, options=options)
    warnings = []
    parity = check_render_parity(core, plan, state)
    if parity:
        warnings.append("warn: render parity mismatch on import: " + "; ".join(parity[:3]))
    if plan.get("layout"):
        start, end = plan["layout"]["start"], plan["layout"]["end"]
        state["last_rendered_table_sha256"] = table_digest(plan["lines"][start:end])
    save_state(core, plan["path"], state, expected_rev=0)
    return state, True, warnings


def write_state_and_render(
    core,
    plan,
    rows,
    now,
    *,
    options=None,
    close_note=None,
    expected_rev=None,
    owner_host=None,
    max_retries=1,
    _pre_render_hook=None,
):
    """Commit `<slug>.state.json` with CAS on `rev`, then CAS-render ONLY the marked Items block."""
    plans_mod = core._sibling_module("orch_plans")
    state, imported, warnings = ensure_state(core, plan, now=now, owner_host=owner_host, options=options)
    base_rev = state.get("rev", 1) if expected_rev is None else expected_rev
    stamp = now.astimezone(timezone.utc).isoformat(timespec="seconds")

    # Apply row updates on top of state items.
    by_id = {it["id"]: dict(it) for it in state.get("items") or []}
    ordered_ids = [it["id"] for it in state.get("items") or []]
    for row in rows:
        rid = row.get("id", "")
        changes = row.get("changes")
        if rid not in by_id:
            by_id[rid] = _row_to_item(row)
            ordered_ids.append(rid)
        if changes is not None:
            by_id[rid] = _apply_changes_to_item(by_id[rid], changes, stamp)

    next_state = dict(state)
    next_state["rev"] = base_rev + 1
    next_state["owner_seen_at"] = stamp
    if owner_host is not None:
        next_state["owner_host"] = owner_host
    if close_note is not None:
        next_state["closed"] = True
        next_state["close_note"] = close_note
    next_state["items"] = [by_id[rid] for rid in ordered_ids]

    # Detect manual edits inside the marked block (or table before markers are added).
    cur_start, cur_end, has_markers = _table_region(plan)
    prev_table_sha = state.get("last_rendered_table_sha256")
    if prev_table_sha is not None:
        actual_table_lines = plan["lines"][cur_start + 1 : cur_end - 1] if has_markers else plan["lines"][cur_start:cur_end]
        if table_digest(actual_table_lines) != prev_table_sha:
            warnings.append(
                f"warn: manual edit detected inside orch:items markers in {os.path.basename(plan['path'])}; "
                "overwritten from state.json; use orch.py item to update items"
            )

    eol = next((chars for ln in plan["lines"] if (chars := ln[len(ln.rstrip("\r\n")):])), "\n")
    rendered_table = _render_table_lines(next_state, eol=eol)
    next_state["last_rendered_table_sha256"] = table_digest(rendered_table)

    # Commit state.json atomically FIRST so item updates are never lost even if Markdown render defers.
    save_state(core, plan["path"], next_state, expected_rev=None if imported else base_rev)

    # CAS-safe Markdown rendering: retry once if prose outside markers changed concurrently.
    current = plan
    render_deferred = False
    for attempt in range(max_retries + 1):
        lines = current["lines"]
        start, end, marked = _table_region(current)
        cur_eol = next((chars for ln in lines if (chars := ln[len(ln.rstrip("\r\n")):])), "\n")
        block = [ITEMS_START_MARKER + cur_eol] + _render_table_lines(next_state, eol=cur_eol) + [ITEMS_END_MARKER + cur_eol]
        if not marked and start and not lines[start - 1].endswith(("\n", "\r")):
            block = [cur_eol] + block
        result = lines[:start] + block + lines[end:]
        if close_note is not None and current.get("span"):
            at = current["span"][0] + 1
            result[at:at] = [f"<!-- orch:closed {stamp} -->{cur_eol}", f"- Closure note: {close_note}{cur_eol}"]
        expected_bytes = "".join(lines).encode("utf-8")

        if _pre_render_hook is not None:
            _pre_render_hook(attempt)

        if core._atomic_text(current["path"], "".join(result), mode=current.get("mode"), expected=expected_bytes):
            plan["items_written"] = True
            return {
                "state": next_state,
                "imported": imported,
                "render_deferred": False,
                "warnings": warnings,
                "text": "".join(result),
            }

        if attempt >= max_retries:
            render_deferred = True
            break

        # Re-read fresh Markdown so concurrent prose edits outside the markers are preserved.
        current = plans_mod._read_plan(core, plan["path"], strict=True)

    if render_deferred:
        warnings.append(
            f"note: Markdown re-render deferred for {os.path.basename(plan['path'])} because prose changed concurrently; "
            f"state committed in {os.path.basename(state_path(plan['path']))} (rev {next_state['rev']}); "
            "run orch.py plan-check or orch.py item to retry render"
        )
    return {
        "state": next_state,
        "imported": imported,
        "render_deferred": render_deferred,
        "warnings": warnings,
        "text": None,
    }


def _extract_ref_keys(core, text, default_repo=None):
    keys = set()
    if not text:
        return keys
    for match in _REF_TOKEN.finditer(text):
        raw_repo = match.group("url") or match.group("repo") or default_repo
        repo = core._forge_repo(raw_repo) if raw_repo else None
        num = int(match.group("num"))
        keys.add((repo, num))
    return keys


def resolve_item_by_ref(core, rows, ref, *, repo=None, default_repo=None, options=None):
    """Exact (repo-qualified when given) ref lookup (#492). Never mutates state."""
    eff_default = repo or default_repo or (options.get("default_repo") if options else None)
    norm_repo = core._forge_repo(repo) if repo else None
    target_keys = _extract_ref_keys(core, ref, default_repo=norm_repo)
    if not target_keys:
        return {
            "status": "not_found",
            "ref": ref,
            "matches": [],
            "action": f"pass a ref like #N or owner/repo#N, or set --ref on the right item",
        }

    matches = []
    closest = None
    for row in rows:
        item_keys = _extract_ref_keys(core, str(row.get("ref") or ""), default_repo=eff_default)
        hit = False
        for t_repo, t_num in target_keys:
            for i_repo, i_num in item_keys:
                if i_num != t_num:
                    continue
                if t_repo is None or i_repo is None or t_repo == i_repo:
                    hit = True
                    break
            if hit:
                break
        if hit:
            matches.append(row)
        elif closest is None and any(abs(i_num - t_num) <= 2 for _, t_num in target_keys for _, i_num in item_keys):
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
    """Order ready items deterministically by (unblocks_downstream_count DESC, phase_remaining ASC, position)."""
    rows = list(all_rows) if all_rows is not None else list(ready_rows)
    by_id = {r["id"]: r for r in rows if r.get("id")}
    children = {rid: set() for rid in by_id}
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

    def downstream_count(start):
        seen, stack = set(), list(children.get(start, ()))
        while stack:
            cur = stack.pop()
            if cur == start or cur in seen:
                continue
            seen.add(cur)
            stack.extend(children.get(cur, ()))
        return len(seen)

    def phase_remaining(start, visiting=None):
        visiting = set() if visiting is None else visiting
        if start in visiting:
            return 1
        visiting.add(start)
        deps = [c for c in children.get(start, ()) if c not in visiting]
        best = 1 + max((phase_remaining(c, visiting) for c in deps), default=0)
        visiting.remove(start)
        return best

    positions = {id(r): i for i, r in enumerate(ready_rows)}
    return sorted(
        ready_rows,
        key=lambda r: (-downstream_count(r.get("id", "")), phase_remaining(r.get("id", "")), positions[id(r)]),
    )


def _norm_glob(pat):
    return str(pat or "").strip().replace("\\", "/").lstrip("./")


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
    pa, pb = _glob_prefix(na), _glob_prefix(nb)
    if pa and pb and (pa.startswith(pb) or pb.startswith(pa)):
        # If both share a concrete directory prefix and at least one is a wildcard, treat conservatively as overlapping.
        if any(c in na for c in "*?[") or any(c in nb for c in "*?["):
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
