"""Machine-owned plan state (<slug>.state.json), CAS-safe Markdown rendering,
by-ref lookup (#492), critical-path ready ordering, and advisory path overlap."""

from contextlib import contextmanager, suppress
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
import re
import tempfile
import threading


def _load_queries():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "orch_plan_queries.py")
    spec = importlib.util.spec_from_file_location("orch_plan_queries", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_queries = _load_queries()
critical_path_order = _queries.critical_path_order
detect_path_overlaps = _queries.detect_path_overlaps
format_overlap_note = _queries.format_overlap_note
patterns_overlap = _queries.patterns_overlap
resolve_item_by_ref = _queries.resolve_item_by_ref


STATE_SCHEMA = "orch.plan_state.v1"
STATE_SUFFIX = ".state.json"
BACKUP_SUFFIX = ".bak"
ITEMS_START_MARKER = "<!-- orch:items:start -->"
ITEMS_END_MARKER = "<!-- orch:items:end -->"

DEFAULT_PLANS_STATE = "markdown"
DEFAULT_OVERLAP_ADVISORY = "on"
DEFAULT_OWNER_STALE_HOURS = 24
DEFAULT_ARCHIVE_CLOSED = False

_STANDARD_ITEM_HEADERS = (
    ("id", "ID"),
    ("item", "Item"),
    ("state", "State"),
    ("ref", "PR / issue"),
    ("owner", "Needs owner"),
    ("note", "Note"),
    ("after", "After"),
    ("updated", "Updated"),
)

_EXTRA_ITEM_HEADERS = (
    ("threads", "Threads"),
    ("thread_harnesses", "Thread harnesses"),
    ("decisions", "Decisions"),
    ("failure_class", "Failure class"),
    ("asked_at", "Asked at"),
    ("rejected_decisions", "Rejected decisions"),
)

_UNBLOCK_MARKER = re.compile(r"<!-- orch:unblocked (.+) -->")
_HELD_LOCKS = threading.local()


def _pref(core, assets, key, default=None):
    # orch_assets.py is unchanged while sibling PR #1162 is open; follow-up registers plans.* in PREFERENCE_KEYS.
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


@contextmanager
def plan_lock(core, plan_path):
    lock_file = os.path.realpath(plan_path + ".items.lock")
    held = getattr(_HELD_LOCKS, "paths", None)
    if held is None:
        held = set()
        _HELD_LOCKS.paths = held
    if lock_file in held:
        yield
        return
    with core._file_lock(plan_path + ".items.lock"):
        held.add(lock_file)
        try:
            yield
        finally:
            held.discard(lock_file)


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
    with plan_lock(core, plan_path):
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


def mark_markdown_diverged(core, plan_path):
    """Record that Markdown rollback mode modified `<slug>.md` after `<slug>.state.json` was written."""
    with plan_lock(core, plan_path):
        state = read_state(plan_path)
        if state is None:
            return
        if not state.get("markdown_diverged"):
            state["markdown_diverged"] = True
            save_state(core, plan_path, state, expected_rev=state.get("rev"))


def _sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _stat_sig(path):
    st = os.stat(path)
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)


def _atomic_replace_checked(core, path, text, *, mode=None, expected_bytes=None, expected_stat=None, _before_replace_hook=None):
    """Stage replacement and verify stat + bytes right before os.replace (reduces TOCTOU window)."""
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)), prefix=".orch-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
            ledger = getattr(core, "_ledger", None)
            if ledger is not None and getattr(ledger, "_group", None) is not None:
                fh.flush()
                ledger._group.touch(path, fh.fileno(), replace=True)
        if mode is not None:
            os.chmod(tmp, mode)
        if _before_replace_hook is not None:
            _before_replace_hook()
        if expected_stat is not None:
            try:
                if _stat_sig(path) != expected_stat:
                    return False
            except OSError:
                return False
        if expected_bytes is not None:
            try:
                with open(path, "rb") as cur:
                    if cur.read() != expected_bytes:
                        return False
            except OSError:
                return False
        os.replace(tmp, path)
        ledger = getattr(core, "_ledger", None)
        if ledger is not None and hasattr(ledger, "_record_output"):
            ledger._record_output(path, False)
        return True
    finally:
        if os.path.exists(tmp):
            with suppress(OSError):
                os.unlink(tmp)


def validate_markers(plain, *, span=None, layout=None, check_bounds=False):
    """Validate marker presence, uniqueness, order, and (when requested) Current state + table bounds."""
    starts = [i for i, line in enumerate(plain) if line.strip() == ITEMS_START_MARKER]
    ends = [i for i, line in enumerate(plain) if line.strip() == ITEMS_END_MARKER]
    if not starts and not ends:
        return "missing", None
    if len(starts) > 1:
        return "invalid", "duplicate orch:items:start marker"
    if len(ends) > 1:
        return "invalid", "duplicate orch:items:end marker"
    if starts and not ends:
        return "invalid", "missing orch:items:end marker"
    if ends and not starts:
        return "invalid", "missing orch:items:start marker"
    start, end = starts[0], ends[0]
    if end <= start:
        return "invalid", "orch:items:end appears before orch:items:start"
    if check_bounds or span is not None or layout is not None:
        if not span or not (span[0] < start < end < span[1]):
            return "invalid", "orch:items markers must be inside the Current state section"
        if not layout or start + 1 != layout["start"] or end != layout["end"]:
            return "invalid", "orch:items markers must wrap only the Items table (no prose or blank lines inside)"
    return "ok", (start, end)


def marker_span(plain):
    status, span = validate_markers(plain)
    return span if status == "ok" else None


def _check_duplicate_ids(items):
    seen, dups = set(), []
    for it in items:
        rid = str(it.get("id") or "")
        if not rid:
            continue
        if rid in seen and rid not in dups:
            dups.append(rid)
        seen.add(rid)
    if dups:
        raise ValueError(f"duplicate item ID(s) {', '.join(dups)}; give every row a unique ID before updating")


def _table_region(plan):
    status, mspan = validate_markers(plan["plain"], span=plan.get("span"), layout=plan.get("layout"), check_bounds=True)
    if status == "invalid":
        raise ValueError(f"invalid item markers in {os.path.basename(plan['path'])}: {mspan}; repair the markers and retry")
    if status == "ok":
        return mspan[0], mspan[1] + 1, True
    layout = plan.get("layout")
    if layout:
        return layout["start"], layout["end"], False
    end = plan["span"][1] if plan.get("span") else len(plan["lines"])
    return end, end, False


def prose_digest(lines, start, end):
    return _sha256_text("".join(lines[:start] + lines[end:]))


def table_digest(lines):
    return _sha256_text("".join(lines))


def _row_to_item(row, layout=None):
    known_indices = set((layout or {}).get("columns", {}).values())
    raw_cells = row.get("cells") or []
    extra_cols = {}
    if known_indices and raw_cells:
        for idx, cell in enumerate(raw_cells):
            if idx not in known_indices:
                extra_cols[str(idx)] = re.sub(r"\\([\\|])", r"\1", str(cell))
    return {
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
        "extra_cols": extra_cols,
    }


def _apply_changes_to_item(item, changes, stamp):
    updated = dict(item)
    threads_changed = "threads" in changes
    for key, value in changes.items():
        if key == "after":
            updated["after"] = [p.strip() for p in value.split(",") if p.strip()] if isinstance(value, str) else list(value)
        elif key == "threads":
            updated["threads"] = [p.strip() for p in value.split(",") if p.strip()] if isinstance(value, str) else list(value)
        elif key == "thread_harnesses":
            if isinstance(value, str):
                if not value.strip():
                    updated["thread_harnesses"] = {}
                else:
                    with suppress(ValueError):
                        parsed = json.loads(value)
                        updated["thread_harnesses"] = parsed if isinstance(parsed, dict) else {}
            elif isinstance(value, dict):
                updated["thread_harnesses"] = dict(value)
        elif key == "paths":
            updated["paths"] = [p.strip() for p in value.split(",") if p.strip()] if isinstance(value, str) else list(value)
        else:
            updated[key] = value
    if threads_changed and "thread_harnesses" not in changes:
        keep = set(updated.get("threads") or ())
        old_harnesses = updated.get("thread_harnesses") or {}
        updated["thread_harnesses"] = {tid: tag for tid, tag in old_harnesses.items() if tid in keep}
    updated["updated"] = stamp
    return updated


def _item_field_text(item, key):
    value = item.get(key, "")
    if key in ("after", "threads", "paths"):
        return ", ".join(value) if isinstance(value, list) else str(value or "")
    if key == "thread_harnesses":
        return json.dumps(value, ensure_ascii=False) if value else ""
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
        "rendered_rev": 1,
        "repo": _extract_repo(core, plan, options),
        "owner_host": owner_host,
        "owner_seen_at": stamp,
        "closed": bool(plan.get("closed")),
        "markdown_diverged": False,
        "unblocked": dict(unblocks),
        "layout": stored_layout,
        "last_rendered_table_sha256": None,
        "items": [_row_to_item(r, layout) for r in rows],
    }


def _render_layout(state):
    plans_layout = state.get("layout") or {}
    head = list(plans_layout.get("head") or [label for _, label in _STANDARD_ITEM_HEADERS])
    columns = dict(plans_layout.get("columns") or {key: idx for idx, (key, _) in enumerate(_STANDARD_ITEM_HEADERS)})
    separator = plans_layout.get("separator")
    if separator and len(separator) != len(head):
        separator = None
    separator = list(separator) if separator else ["---"] * len(head)

    items = state.get("items") or []
    for key, label in _STANDARD_ITEM_HEADERS:
        if key not in columns:
            columns[key] = len(head)
            head.append(label)
            separator.append("---")
    for key, label in _EXTRA_ITEM_HEADERS:
        if key not in columns and any(_item_field_text(it, key) for it in items):
            columns[key] = len(head)
            head.append(label)
            separator.append("---")
    return head, columns, separator


def _render_table_lines(state, *, eol="\n"):
    head, columns, separator = _render_layout(state)
    items = state.get("items") or []

    def table_line(cells):
        return "| " + " | ".join(cells) + " |" + eol

    lines = [table_line(head), table_line(separator)]
    for item in items:
        cells = [""] * len(head)
        for idx_str, val in (item.get("extra_cols") or {}).items():
            with suppress(ValueError):
                idx = int(idx_str)
                if 0 <= idx < len(cells):
                    cells[idx] = _escape_cell(val)
        for key, idx in columns.items():
            if idx < len(cells):
                if key == "item" and "what" in columns:
                    cells[idx] = _escape_cell(item.get("id", ""))
                elif key == "what":
                    cells[idx] = _escape_cell(item.get("title", ""))
                else:
                    cells[idx] = _escape_cell(_item_field_text(item, key))
        lines.append(table_line(cells))
    return lines


def _item_to_row(item, columns, line_index=None, head_len=None):
    width = head_len if head_len is not None else max(columns.values(), default=0) + 1
    cells = [""] * width
    for idx_str, val in (item.get("extra_cols") or {}).items():
        with suppress(ValueError):
            idx = int(idx_str)
            if 0 <= idx < len(cells):
                cells[idx] = str(val)
    for key, idx in columns.items():
        if idx < len(cells):
            if key == "item" and "what" in columns:
                cells[idx] = str(item.get("id", ""))
            elif key == "what":
                cells[idx] = str(item.get("title", ""))
            else:
                cells[idx] = _item_field_text(item, key)
    owner_text = str(item.get("owner") or "no")
    owner_match = re.fullmatch(r"(?i)^(?:(no)|yes\s*:\s*(\S.*))$", owner_text)
    return {
        "id": item.get("id", ""),
        "title": item.get("title", ""),
        "item": item.get("item", item.get("title", "")),
        "state": item.get("state", ""),
        "ref": item.get("ref", ""),
        "owner": owner_text,
        "note": item.get("note", ""),
        "after": list(item.get("after") or ()),
        "updated": item.get("updated", ""),
        "threads": list(item.get("threads") or ()),
        "thread_harnesses": dict(item.get("thread_harnesses") or {}),
        "decisions": item.get("decisions", ""),
        "failure_class": item.get("failure_class", ""),
        "asked_at": item.get("asked_at", ""),
        "rejected_decisions": item.get("rejected_decisions", ""),
        "paths": list(item.get("paths") or ()),
        "extra_cols": dict(item.get("extra_cols") or {}),
        "legacy_key": "",
        "line": line_index,
        "cells": cells,
        "wide": True,
        "needs": None if not owner_match else not owner_match[1],
        "decision": owner_match[2] if owner_match else None,
        "problem": None if owner_match else owner_text,
    }


def hydrate_plan_from_state(core, plan, options=None):
    """Overlay authoritative `<slug>.state.json` onto a parsed plan dict when in JSON mode."""
    if not options or options.get("plans_state") != "json":
        return plan
    state = read_state(plan["path"])
    if state is None:
        return plan
    head, columns, separator = _render_layout(state)
    rows = [_item_to_row(it, columns, idx, len(head)) for idx, it in enumerate(state.get("items") or [])]
    orig_layout = plan.get("layout") or {}
    plan["layout"] = {
        "start": orig_layout.get("start", plan["span"][1] if plan.get("span") else 0),
        "end": orig_layout.get("end", plan["span"][1] if plan.get("span") else 0),
        "head": head,
        "columns": columns,
        "separator": separator,
        "rows": rows,
    }
    plan["closed"] = bool(state.get("closed"))
    plan["unblocked_state"] = dict(state.get("unblocked") or {})
    plan["state_loaded"] = True
    return plan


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
    md_cols = layout.get("columns") or {}
    state_by_id = {it["id"]: it for it in state_items}
    compare_fields = ("title", "state", "ref", "owner", "note", "after", "updated", "threads", "thread_harnesses")
    for row in md_rows:
        rid = row.get("id", "")
        it = state_by_id.get(rid)
        if it is None:
            mismatches.append(f"item {rid!r} present in Markdown but missing from state.json")
            continue
        for field in compare_fields:
            if field == "thread_harnesses" and "thread_harnesses" not in md_cols and not it.get("thread_harnesses"):
                continue
            md_val = row.get(field, "")
            st_val = it.get(field, "")
            if field in ("after", "threads"):
                md_norm = list(md_val or ())
                st_norm = list(st_val or ())
            elif field == "thread_harnesses":
                md_norm = dict(md_val or {})
                st_norm = dict(st_val or {})
            else:
                md_norm = str(md_val or "")
                st_norm = str(st_val or "")
            if md_norm != st_norm:
                mismatches.append(f"item {rid!r} field {field!r} differs (markdown={md_norm!r}, state={st_norm!r})")
        st_extra = it.get("extra_cols") or {}
        if st_extra:
            raw_cells = row.get("cells") or []
            for idx_str, st_val in st_extra.items():
                with suppress(ValueError):
                    idx = int(idx_str)
                    md_extra = re.sub(r"\\([\\|])", r"\1", str(raw_cells[idx])) if 0 <= idx < len(raw_cells) else ""
                    if md_extra != str(st_val):
                        mismatches.append(f"item {rid!r} column {idx} differs (markdown={md_extra!r}, state={st_val!r})")
    return mismatches


def ensure_state(core, plan, *, now=None, owner_host=None, options=None):
    """Lazily and idempotently import `<slug>.md` into `<slug>.state.json` with a `.md.bak` backup."""
    status, mspan = validate_markers(plan["plain"], span=plan.get("span"), layout=plan.get("layout"), check_bounds=True)
    if status == "invalid":
        raise ValueError(f"invalid item markers in {os.path.basename(plan['path'])}: {mspan}; repair the markers and retry")
    with plan_lock(core, plan["path"]):
        existing = read_state(plan["path"])
        if existing is not None:
            return existing, False, []
        _check_duplicate_ids((plan.get("layout") or {}).get("rows") or [])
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


def _update_unblock_marker(lines, span, unblocked_map, eol):
    if not unblocked_map or not span:
        return lines
    data = json.dumps(unblocked_map, separators=(",", ":")).replace("--", r"--")
    marker = f"<!-- orch:unblocked {data} -->{eol}"
    out = list(lines)
    for idx in range(span[0] + 1, min(span[1], len(out))):
        if _UNBLOCK_MARKER.fullmatch(out[idx].rstrip("\r\n")):
            out[idx] = marker
            return out
    out.insert(span[0] + 1, marker)
    return out


def _apply_closure_markers(lines, span, closed, close_note, stamp, eol):
    if not span:
        return lines
    out, i = [], 0
    while i < len(lines):
        if span[0] < i < span[1] and re.fullmatch(r"<!-- orch:closed [^ ]+ -->", lines[i].rstrip("\r\n")):
            i += 1
            if i < span[1] and lines[i].startswith("- Closure note: "):
                i += 1
            continue
        out.append(lines[i])
        i += 1
    if closed and close_note is not None:
        at = span[0] + 1
        out[at:at] = [f"<!-- orch:closed {stamp} -->{eol}", f"- Closure note: {close_note}{eol}"]
    return out


def _table_diverged(plan_obj, prev_table_sha):
    if prev_table_sha is None:
        return False
    status, mspan = validate_markers(plan_obj["plain"], span=plan_obj.get("span"), layout=plan_obj.get("layout"), check_bounds=True)
    if status == "invalid":
        return False
    if status == "ok":
        actual = plan_obj["lines"][mspan[0] + 1 : mspan[1]]
    elif plan_obj.get("layout"):
        actual = plan_obj["lines"][plan_obj["layout"]["start"] : plan_obj["layout"]["end"]]
    else:
        return False
    return table_digest(actual) != prev_table_sha


def _matches_pending_state_render(plan_obj, state):
    if state.get("rendered_rev", state.get("rev")) == state.get("rev"):
        return False
    status, mspan = validate_markers(plan_obj["plain"], span=plan_obj.get("span"), layout=plan_obj.get("layout"), check_bounds=True)
    if status == "invalid":
        return False
    actual = (
        plan_obj["lines"][mspan[0] + 1 : mspan[1]] if status == "ok"
        else plan_obj["lines"][plan_obj["layout"]["start"] : plan_obj["layout"]["end"]] if plan_obj.get("layout")
        else None
    )
    if not actual:
        return False
    eol = next((chars for ln in actual if (chars := ln[len(ln.rstrip("\r\n")):])), "\n")
    return table_digest(actual) == table_digest(_render_table_lines(state, eol=eol))


def _require_reconciled(plan_obj, state):
    if state.get("markdown_diverged"):
        raise ValueError(
            f"plan {os.path.basename(plan_obj['path'])} was modified in markdown rollback mode; "
            "reconcile or re-import state.json before resuming json mode"
        )
    if _table_diverged(plan_obj, state.get("last_rendered_table_sha256")) and not _matches_pending_state_render(plan_obj, state):
        raise ValueError(
            f"manual or rollback edit detected inside orch:items markers in {os.path.basename(plan_obj['path'])}; "
            "reconcile Markdown changes with state.json (use orch.py item to update items) before resuming json mode"
        )


def _render_loop(
    core, plan, next_state, warnings, *, prev_table_sha, close_note=None, update_closed=False,
    stamp="", max_retries=1, _pre_render_hook=None, _before_replace_hook=None,
):
    plans_mod = core._sibling_module("orch_plans")
    current = plan
    for attempt in range(max_retries + 1):
        lines = current["lines"]
        start, end, marked = _table_region(current)
        cur_eol = next((chars for ln in lines if (chars := ln[len(ln.rstrip("\r\n")):])), "\n")
        rendered_table = _render_table_lines(next_state, eol=cur_eol)
        block = [ITEMS_START_MARKER + cur_eol] + rendered_table + [ITEMS_END_MARKER + cur_eol]
        if not marked and start and not lines[start - 1].endswith(("\n", "\r")):
            block = [cur_eol] + block
        result = lines[:start] + block + lines[end:]
        if next_state.get("unblocked") and current.get("span"):
            result = _update_unblock_marker(result, current["span"], next_state["unblocked"], cur_eol)
        if update_closed and current.get("span"):
            result = _apply_closure_markers(result, current["span"], next_state.get("closed"), close_note, stamp, cur_eol)
        expected_bytes = "".join(lines).encode("utf-8")
        try:
            expected_stat = _stat_sig(current["path"])
        except OSError:
            expected_stat = None
        if _pre_render_hook is not None:
            _pre_render_hook(attempt)
        if attempt > 0 and _table_diverged(current, prev_table_sha):
            msg = (
                f"warn: manual edit detected inside orch:items markers in {os.path.basename(current['path'])}; "
                "deferred overwrite to preserve changes; use orch.py item to update items and reconcile"
            )
            if msg not in warnings:
                warnings.append(msg)
            return True, None, None
        replace_hook = (lambda att=attempt: _before_replace_hook(att)) if _before_replace_hook is not None else None
        if _atomic_replace_checked(
            core, current["path"], "".join(result), mode=current.get("mode"),
            expected_bytes=expected_bytes, expected_stat=expected_stat, _before_replace_hook=replace_hook,
        ):
            plan["items_written"] = True
            return False, "".join(result), table_digest(rendered_table)
        if attempt >= max_retries:
            return True, None, None
        current = plans_mod._read_plan(core, plan["path"], strict=True)
    return True, None, None


def _record_rendered_digest(core, plan_path, state, rendered_sha):
    updated = dict(state, last_rendered_table_sha256=rendered_sha, rendered_rev=state.get("rev", 1))
    save_state(core, plan_path, updated, expected_rev=state.get("rev"))
    return updated


def write_state_and_render(
    core, plan, rows, now, *, options=None, close_note=None, reopen=False,
    expected_rev=None, owner_host=None, max_retries=1, _pre_render_hook=None, _before_replace_hook=None,
):
    """Commit `<slug>.state.json` with CAS on `rev` under plan_lock, then CAS-render ONLY the marked Items block."""
    plans_mod = core._sibling_module("orch_plans")
    status, mspan = validate_markers(plan["plain"], span=plan.get("span"), layout=plan.get("layout"), check_bounds=True)
    if status == "invalid":
        raise ValueError(f"invalid item markers in {os.path.basename(plan['path'])}: {mspan}; repair the markers and retry")
    with plan_lock(core, plan["path"]):
        state, imported, warnings = ensure_state(core, plan, now=now, owner_host=owner_host, options=options)
        _require_reconciled(plan, state)
        _check_duplicate_ids(state.get("items") or [])
        _check_duplicate_ids(rows)
        base_rev = state.get("rev", 1) if expected_rev is None else expected_rev
        stamp = now.astimezone(timezone.utc).isoformat(timespec="seconds")
        unblocked = dict(state.get("unblocked") or {})
        by_id = {it["id"]: dict(it) for it in state.get("items") or []}
        ordered_ids = [it["id"] for it in state.get("items") or []]
        for row in rows:
            rid, changes = row.get("id", ""), row.get("changes")
            if rid not in by_id:
                by_id[rid] = _row_to_item(row, plan.get("layout"))
                ordered_ids.append(rid)
            if changes is not None:
                if options and options.get("warn_blocked_without_friction"):
                    old_state, old_owner = by_id[rid].get("state", ""), by_id[rid].get("owner", "no")
                    if (plans_mod._item_blocked(old_state, old_owner, options)
                            and not plans_mod._item_blocked(changes.get("state", old_state), changes.get("owner", old_owner), options)):
                        unblocked[rid] = stamp
                by_id[rid] = _apply_changes_to_item(by_id[rid], changes, stamp)
        next_state = dict(state, rev=base_rev + 1, owner_seen_at=stamp, unblocked=unblocked, markdown_diverged=False,
                          items=[by_id[rid] for rid in ordered_ids])
        if owner_host is not None:
            next_state["owner_host"] = owner_host
        if reopen:
            next_state["closed"] = False
            next_state.pop("close_note", None)
            next_state.pop("closed_at", None)
        elif close_note is not None:
            next_state.update(closed=True, close_note=close_note, closed_at=stamp)
        prev_table_sha = state.get("last_rendered_table_sha256")
        save_state(core, plan["path"], next_state, expected_rev=base_rev)
        render_deferred, rendered_text, rendered_sha = _render_loop(
            core, plan, next_state, warnings, prev_table_sha=prev_table_sha, close_note=close_note,
            update_closed=(reopen or close_note is not None), stamp=stamp, max_retries=max_retries,
            _pre_render_hook=_pre_render_hook, _before_replace_hook=_before_replace_hook,
        )
        if not render_deferred:
            next_state = _record_rendered_digest(core, plan["path"], next_state, rendered_sha)
    if render_deferred and not any("orch:items markers" in w for w in warnings):
        warnings.append(
            f"note: Markdown re-render deferred for {os.path.basename(plan['path'])} because prose changed concurrently; "
            f"state committed in {os.path.basename(state_path(plan['path']))} (rev {next_state['rev']}); "
            "run orch.py item sync to retry render"
        )
    return {"state": next_state, "imported": imported, "render_deferred": render_deferred,
            "warnings": warnings, "text": rendered_text}


def render_state_to_markdown(core, plan, *, options=None, max_retries=1):
    """Recover deferred `<slug>.md` projection directly from `<slug>.state.json` without advancing `rev`."""
    status, mspan = validate_markers(plan["plain"], span=plan.get("span"), layout=plan.get("layout"), check_bounds=True)
    if status == "invalid":
        raise ValueError(f"invalid item markers in {os.path.basename(plan['path'])}: {mspan}; repair the markers and retry")
    with plan_lock(core, plan["path"]):
        state = read_state(plan["path"])
        if state is None:
            return {"render_deferred": False, "warnings": [], "text": None}
        _require_reconciled(plan, state)
        _check_duplicate_ids(state.get("items") or [])
        warnings = []
        render_deferred, rendered_text, rendered_sha = _render_loop(
            core, plan, state, warnings, prev_table_sha=state.get("last_rendered_table_sha256"),
            close_note=state.get("close_note"), update_closed=True,
            stamp=state.get("closed_at") or "", max_retries=max_retries,
        )
        if not render_deferred:
            _record_rendered_digest(core, plan["path"], state, rendered_sha)
        return {"render_deferred": render_deferred, "warnings": warnings, "text": rendered_text}
