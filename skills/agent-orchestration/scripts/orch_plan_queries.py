"""Plan ref lookup, marker validation, iterative critical-path ordering, overlap checks and structured sync."""

import errno
import json
import os
import re
import shutil
import subprocess
from collections import deque
from contextlib import contextmanager

_REF_MD_LINK_RE = re.compile(r"\[[^\]]*\]\((https?://[^)\s]+)\)")
_REF_URL_RE = re.compile(r"^https?://[^/]+/([^/\s]+/[^/\s]+)/(?:pull|issues)/([0-9]+)(?:[/?#].*)?$", re.I)
_REF_REPO_NUM_RE = re.compile(r"^([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)#([0-9]+)$")
_REF_PR_NUM_RE = re.compile(r"^pr[-#\s]?([0-9]+)$", re.I)
_REF_HASH_NUM_RE = re.compile(r"^#([0-9]+)$")
_REF_SPLIT_RE = re.compile(r"[,;\s]+")

_MARKER_PREFIX_RE = re.compile(r"<!--\s*orch:items\b")
_MARKER_START = "<!-- orch:items:start -->"
_MARKER_END = "<!-- orch:items:end -->"
_CHECKOUT_ENGINE = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", "engine"))


@contextmanager
def cas_lock(plan_path):
    """Acquire the cooperative exclusive lockfile shared with the plan-catalog replace path."""
    lock_path = f"{plan_path}.items.cas.lock"
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    try:
        fd = os.open(lock_path, flags, 0o600)
    except OSError as exc:
        if exc.errno == errno.EEXIST:
            raise ValueError(f"plan file is locked by another writer ({lock_path}); retry") from None
        raise
    try:
        info = os.fstat(fd)
        dev, ino = info.st_dev, info.st_ino
    finally:
        os.close(fd)
    try:
        yield lock_path
    finally:
        try:
            current = os.lstat(lock_path)
            if current.st_dev == dev and current.st_ino == ino:
                os.unlink(lock_path)
        except FileNotFoundError:
            pass


def plans_state_mode(core, assets):
    value = core._preference(assets, "plans.state", "markdown")
    return value if value in ("markdown", "structured") else "markdown"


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
    token = raw.strip().rstrip(".,;:)]}>")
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


def extract_plan_refs(ref_text):
    refs = []
    text = ref_text or ""

    def _collect_link(match):
        url = match.group(1)
        normalized = normalize_plan_ref(url)
        if normalized is not None:
            refs.append((normalized, url))
        return " "

    remainder = _REF_MD_LINK_RE.sub(_collect_link, text)
    for part in _REF_SPLIT_RE.split(remainder):
        normalized = normalize_plan_ref(part)
        if normalized is not None:
            refs.append((normalized, part.strip().rstrip(".,;:)]}>")))
    return refs


def plan_refs_match(query, candidate):
    q_kind, q_repo, q_val, _ = query
    c_kind, c_repo, c_val, _ = candidate
    if q_kind == "repo_number":
        if c_kind == "repo_number":
            return q_repo == c_repo and q_val == c_val
        return c_kind == "number" and q_val == c_val
    if q_kind == "number":
        return c_kind in ("number", "repo_number") and q_val == c_val
    return c_kind == "literal" and q_val == c_val


def lookup_items_by_ref(rows, ref):
    query = normalize_plan_ref(ref)
    if query is None:
        return []
    matches = []
    for row in rows:
        hit = next((raw for candidate, raw in extract_plan_refs(row.get("ref", ""))
                    if plan_refs_match(query, candidate)), None)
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


def open_item_overlaps(rows, options, state_kind_fn):
    by_key = {}
    repo_keys_by_num = {}
    order = {}
    for idx, row in enumerate(rows):
        item_id = row.get("id", "")
        if not item_id or state_kind_fn(row.get("state", ""), options) == "done":
            continue
        order.setdefault(item_id, idx)
        for normalized, _ in extract_plan_refs(row.get("ref", "")):
            kind, _, num, key = normalized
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


def _catalog_db_path(plan_path):
    return plan_path[:-3] + ".catalog.sqlite" if plan_path.endswith(".md") else plan_path + ".catalog.sqlite"


def catalog_db_exists(plan_path):
    return os.path.isfile(_catalog_db_path(plan_path))


def _resolve_engine_root():
    candidates = []
    if env_dir := os.environ.get("AO_ENGINE_DIR"):
        candidates.append(os.path.abspath(os.path.expanduser(env_dir)))
    if orch_bin := os.environ.get("ORCH_BIN"):
        resolved = os.path.realpath(os.path.expanduser(orch_bin))
        parent = os.path.dirname(resolved)
        candidates.extend((os.path.join(parent, "engine"), os.path.dirname(parent)))
    candidates.append(_CHECKOUT_ENGINE)
    for root in candidates:
        catalog_ts = os.path.join(root, "src", "plan-catalog", "catalog.ts")
        crdt_ts = os.path.join(root, "src", "plan-catalog", "crdt.ts")
        if os.path.isfile(catalog_ts) and os.path.isfile(crdt_ts):
            return root
    raise ValueError(
        "structured plan mode requires Node.js and the TypeScript engine "
        "(engine/src/plan-catalog/catalog.ts); set AO_ENGINE_DIR to an engine checkout "
        "or set preferences.plans.state to markdown"
    )


def _run_catalog_script(script, payload):
    node = shutil.which("node")
    if not node:
        raise ValueError(
            "structured plan mode requires Node.js on PATH; "
            "set preferences.plans.state to markdown to roll back"
        )
    proc = subprocess.run(
        [node, "--input-type=module", "--eval", script, json.dumps(payload)],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip() or f"exit {proc.returncode}"
        raise ValueError(f"structured plan sync failed: {detail}")
    return json.loads(proc.stdout)


def structured_plan_update(plan_path, item_id, changes, now_ms):
    field_map = {
        "state": "state",
        "note": "note",
        "ref": "prIssue",
        "after": "after",
        "owner": "needsOwner",
        "updated": "updated",
    }
    scalar_delta = {field_map[k]: v for k, v in changes.items() if k in field_map}
    if not scalar_delta:
        return None
    engine_root = _resolve_engine_root()
    catalog_url = "file://" + os.path.join(engine_root, "src", "plan-catalog", "catalog.ts")
    crdt_url = "file://" + os.path.join(engine_root, "src", "plan-catalog", "crdt.ts")
    script = (
        f"import {{ basename, dirname }} from 'node:path';"
        f"import {{ PlanCatalog }} from {json.dumps(catalog_url)};"
        f"import {{ emptyItem, nextClock }} from {json.dumps(crdt_url)};"
        f"const input = JSON.parse(process.argv[1]);"
        f"const catalog = new PlanCatalog(dirname(input.path), input.db);"
        f"try {{"
        f"  const pre = catalog.sync(basename(input.path));"
        f"  if (pre.status !== 'synced') {{ console.log(JSON.stringify(pre)); process.exit(0); }}"
        f"  const existing = catalog.state(basename(input.path))?.[input.id] ?? emptyItem();"
        f"  const clock = nextClock('python-item', input.nowMs, ...Object.values(existing.fields).map((r) => r.clock));"
        f"  const fields = {{ ...existing.fields }};"
        f"  for (const [k, v] of Object.entries(input.fields)) fields[k] = {{ value: v, clock }};"
        f"  const res = catalog.update(basename(input.path), {{ [input.id]: {{ ...existing, fields }} }});"
        f"  console.log(JSON.stringify(res));"
        f"}} finally {{ catalog.close(); }}"
    )
    result = _run_catalog_script(
        script,
        {"path": plan_path, "db": _catalog_db_path(plan_path), "id": item_id, "fields": scalar_delta, "nowMs": now_ms},
    )
    if result.get("status") != "synced":
        raise ValueError(
            f"structured plan update deferred ({result.get('reason', 'unknown')}); "
            f"reconcile or run plan sync --file {plan_path}"
        )
    return result


def enter_markdown_rollback(plan_path):
    db_path = _catalog_db_path(plan_path)
    if not os.path.isfile(db_path):
        return None
    engine_root = _resolve_engine_root()
    catalog_url = "file://" + os.path.join(engine_root, "src", "plan-catalog", "catalog.ts")
    script = (
        f"import {{ basename, dirname }} from 'node:path';"
        f"import {{ PlanCatalog }} from {json.dumps(catalog_url)};"
        f"const input = JSON.parse(process.argv[1]);"
        f"const catalog = new PlanCatalog(dirname(input.path), input.db);"
        f"try {{ console.log(JSON.stringify(catalog.enterMarkdownRollback(basename(input.path)))); }}"
        f"finally {{ catalog.close(); }}"
    )
    result = _run_catalog_script(script, {"path": plan_path, "db": db_path})
    if not (result.get("status") == "deferred" and result.get("reason") == "Markdown rollback is active"):
        raise ValueError(
            f"cannot enter Markdown rollback ({result.get('reason', 'unknown')}); "
            f"reconcile or run plan sync --file {plan_path} --rollback"
        )
    return result


def structured_plan_sync_check(plan_path):
    db_path = _catalog_db_path(plan_path)
    if not os.path.isfile(db_path):
        return None
    engine_root = _resolve_engine_root()
    catalog_url = "file://" + os.path.join(engine_root, "src", "plan-catalog", "catalog.ts")
    script = (
        f"import {{ basename, dirname }} from 'node:path';"
        f"import {{ PlanCatalog }} from {json.dumps(catalog_url)};"
        f"const input = JSON.parse(process.argv[1]);"
        f"const catalog = new PlanCatalog(dirname(input.path), input.db);"
        f"try {{ console.log(JSON.stringify(catalog.sync(basename(input.path)))); }}"
        f"finally {{ catalog.close(); }}"
    )
    result = _run_catalog_script(script, {"path": plan_path, "db": db_path})
    if result.get("status") != "synced":
        raise ValueError(
            f"structured plan diverged ({result.get('reason', 'unknown')}); "
            f"reconcile or run plan sync --file {plan_path}"
        )
    return result
