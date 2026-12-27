"""Catalog and assets check command and installed skill age."""

import json, os, re, shutil, subprocess
from datetime import timedelta, timezone


STALE_INSTALL_DAYS = 7
ENGINE_CLI_SOURCES = (
    "cli-routes.ts",
    "cli.ts",
    "contracts.ts",
    "dispatcher.ts",
    "encode-page.ts",
    "encoding.ts",
    "exit-status.ts",
    "main.ts",
    "parity/regex.ts",
    "review-projection.ts",
    "reviews.ts", "rpc-wire.ts",
)


def check_gh_version():
    gh = shutil.which("gh")
    if not gh:
        return []
    try:
        output = subprocess.run([gh, "--version"], timeout=2, stdin=subprocess.DEVNULL,
                                capture_output=True, text=True).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    match = re.search(r"gh version (\d+)\.(\d+)(?:\.(\d+))?[^\s]*", output)
    if match and tuple(map(int, match.group(1, 2))) < (2, 48):
        version = match.group(0).removeprefix("gh version ")
        return [f"warning: gh {version} is older than required 2.48 (needed for gh api --paginate --slurp); upgrade GitHub CLI (gh) to >= 2.48"]
    return []


def check_install_staleness(core, now, lockfile_override=None):
    notes = []
    if lockfile_override is not None:
        candidates_locks = [(lockfile_override, "global", "-g")]
    else:
        candidates_locks = [
            (os.path.expanduser("~/.agents/.skill-lock.json"), "global", "-g"),
            (os.path.join(os.getcwd(), "skills-lock.json"), "project", "-p"),
        ]

    for path, scope_name, flag in candidates_locks:
        if not os.path.isfile(path):
            continue
        try:
            with open(path, encoding="utf-8") as fh:
                data = json.load(fh)
        except Exception:
            continue
        skill = ((data.get("skills") or {}) if isinstance(data, dict) else {}).get("agent-orchestration")
        if not isinstance(skill, dict):
            continue
        ts = core.parse_time(skill.get("updatedAt") or skill.get("installedAt"), now)
        if ts is None:
            try:
                ts = core.datetime.fromtimestamp(os.path.getmtime(path), timezone.utc)
            except OSError:
                continue
        if (now - ts) > timedelta(days=STALE_INSTALL_DAYS):
            text = (
                f"[note] installed agent-orchestration ({scope_name}) last updated {ts.date().isoformat()} "
                f"(>{STALE_INSTALL_DAYS}d ago); run: npx skills check {flag} && npx skills update agent-orchestration {flag}"
            )
            notes.append((text, "", text))
    return notes


def _check_note_lines(core, items):
    """Lines for check's `(reason, item, text)` notes: grouped by reason (compact) or the original text (--full)."""
    if core._FULL:
        return [text for _, _, text in items]
    groups = {}
    for reason, item, text in items:
        groups.setdefault(reason, []).append(item)
    lines = []
    for reason, members in groups.items():
        if members == [""]:  # a note that carries its own advice: keep its text
            lines.append(next(t for r, _, t in items if r == reason))
        else:
            lines.append(f"note: {reason}: " + ", ".join(core._capped(members)))
    return core._capped(lines)


def source_available():
    """Only a prepared development checkout provides the source and pinned runtime."""
    from pathlib import Path

    engine = Path(__file__).resolve().parent.parent.parent.parent / "engine"
    modules = engine / "node_modules"
    node = modules / ".bin/node"
    package = modules / "node"
    if not node.is_file() or not os.access(node, os.X_OK):
        return False
    if not all((engine / "src" / name).is_file() for name in ENGINE_CLI_SOURCES):
        return False
    try:
        if not node.samefile(package / "bin/node"):
            return False
        metadata = json.loads((package / "package.json").read_text(encoding="utf-8"))
        version = metadata["version"]
        pin = (engine.parent / ".nvmrc").read_text(encoding="utf-8").strip()
        parts = version.split(".") if isinstance(version, str) else []
        return (metadata["name"] == "node" and version == pin and len(parts) == 3
                and all(part.isdecimal() for part in parts) and int(parts[0]) >= 26)
    except (OSError, ValueError, KeyError, TypeError):
        return False


def runtime_settings(core, assets):
    errors = []
    engines = ("python", "hybrid", "ts")
    absent = object()
    engine = core._preference(assets, "runtime.engine", absent)
    native = core._preference(assets, "runtime.native", absent)
    if engine is not absent and engine not in engines:
        errors.append("set preferences.runtime.engine to python, hybrid or ts")
    if native is not absent and not isinstance(native, bool):
        errors.append("set preferences.runtime.native to true or false")
    override = os.environ.get("AO_ENGINE")
    if override and override not in engines:
        errors.append("unset AO_ENGINE or use python, hybrid or ts")
    native_override = os.environ.get("AO_NATIVE")
    if native_override not in (None, "", "0", "1"):
        errors.append("unset AO_NATIVE or use 0 or 1")
    if errors:
        return "python", False, "; ".join(errors) + " and rerun orch.py check", None, None
    pin = None if engine is absent else engine
    requested = "python" if "python" in (pin, override) else override or pin or "python"
    enabled = native is not False and native_override != "0"
    return requested, enabled, None, pin, native if native is not absent else None


def _check_runtime(core, assets):
    requested, _, error, pin, native = runtime_settings(core, assets)
    if error:
        return 1, error, None
    errors = []
    mode = core._preference(assets, "daemon.mode", "off")
    idle = core._preference(assets, "daemon.idle_exit_seconds", 1800)
    port = core._preference(assets, "daemon.http_port")
    delay = core._preference(assets, "daemon.group_commit_ms", 2)
    if type(delay) is not int or not 0 <= delay <= 25:
        errors.append("set preferences.daemon.group_commit_ms to an integer from 0 to 25")
    if core._preference(assets, "daemon.durability", "off") not in ("off", "on"):
        errors.append("set preferences.daemon.durability to off or on")
    sources = core._preference(assets, "tick.sources", "llm")
    if sources not in (None, "llm", "local", "auto") and not (type(sources) is list and sources and all(s in ("llm", "local") for s in sources)):
        errors.append("set preferences.tick.sources to llm, local, auto, or a list of llm and local")
    timer = core._preference(assets, "tick.timer_minutes")
    if timer is not None and (type(timer) is not int or not 2 <= timer <= 60):
        errors.append("set preferences.tick.timer_minutes to an integer from 2 to 60")
    capacity = core._preference(assets, "daemon.event_capacity", 4096)
    if type(capacity) is not int or not 1 <= capacity <= 65536:
        errors.append("set preferences.daemon.event_capacity to an integer from 1 to 65536")
    if port is not None and (type(port) is not int or not 0 <= port <= 65535):
        errors.append("set preferences.daemon.http_port to null or an integer from 0 to 65535")
    if mode not in ("off", "auto", "on"):
        errors.append("set preferences.daemon.mode to off, auto or on")
    if type(idle) is not int or not 1 <= idle <= 2147483:
        errors.append("set preferences.daemon.idle_exit_seconds to an integer from 1 to 2147483")
    if errors:
        return 1, "; ".join(errors) + " and rerun orch.py check", None
    override, native_override = os.environ.get("AO_ENGINE"), os.environ.get("AO_NATIVE")
    conflicts = []
    if pin and override and pin != override:
        conflicts.append(f"AO_ENGINE={override} conflicts with preferences.runtime.engine={pin}, "
                         f"using {requested}. Run unset AO_ENGINE in the exporting harness")
    if native is not None and native_override and native != (native_override == "1"):
        conflicts.append(f"AO_NATIVE={native_override} conflicts with preferences.runtime.native={str(native).lower()}, "
                         "using native=false. Run unset AO_NATIVE in the exporting harness")
    if conflicts:
        return 0, ". ".join(conflicts), None
    if requested != "python" and not os.environ.get("AO_PYTHON_CLI") and not source_available():
        return 0, None, SOURCE_NOTE
    if requested == "ts" and not os.environ.get("AO_PYTHON_CLI"):
        return 0, None, "note: Node source hooks can exceed the latency budget. Use AO_ENGINE=python only on the hook command"
    return 0, None, None


SOURCE_NOTE = ("note: Node 26 or TypeScript source unavailable, using Python. "
               "Run scripts/worktree-setup.sh in a development checkout to enable the requested engine")
DEFAULT_CATALOG_STALE_DAYS = 90


def _active_catalog_models(core, catalog, loaded_assets, avail_str):
    resolve = core._catalog_model_resolver(catalog)
    avoid = core._assets.model_avoid_match(loaded_assets, resolve) or (lambda _mid: False)
    models = [m for m in catalog.get("models") or [] if isinstance(m, dict) and m.get("id")]
    ppu_providers = {
        core.norm(p["id"]) for p in (loaded_assets.get("providers") or [])
        if isinstance(p, dict) and p.get("id") and p.get("pay_per_use") is True
    }
    active, ppu_missing = {}, set()
    if avail_str:
        pairs = [x.strip() for x in avail_str.split(",") if x.strip()]
        bad = set(core.bad_available_entries(pairs, catalog))
        for pair in pairs:
            if pair in bad:
                continue
            prov, _, mid = pair.partition(":")
            m, _ = resolve(mid)
            if not m or avoid(mid) or avoid(m["id"]):
                continue
            active[m["id"]] = m
            if (m.get("pay_per_use") is True or core.norm(prov) in ppu_providers) and "usage_usd_per_million" not in m:
                ppu_missing.add(m["id"])
        return models, active, ppu_missing
    for m in models:
        if avoid(m["id"]):
            continue
        if m.get("rating") == "rated" and m.get("source"):
            active[m["id"]] = m
        if m.get("pay_per_use") is True and "usage_usd_per_million" not in m:
            ppu_missing.add(m["id"])
    for p in (loaded_assets.get("providers") or []):
        if not isinstance(p, dict) or p.get("pay_per_use") is not True or p.get("policy") == "avoid":
            continue
        raw_models = [raw for g in (p.get("groups") or []) if isinstance(g, dict) and g.get("policy") != "avoid"
                      for raw in core._assets.group_model_names(g)]
        raw_models.extend(k for k in core._map(p.get("model_efforts")) if isinstance(k, str))
        for raw in raw_models:
            m, _ = resolve(raw)
            if m and not avoid(raw) and not avoid(m["id"]) and "usage_usd_per_million" not in m:
                ppu_missing.add(m["id"])
    return models, active, ppu_missing


def _stale_index_warnings(core, catalog, loaded_assets, active, now):
    stale_days = core._preference(loaded_assets, "catalog.stale_days", DEFAULT_CATALOG_STALE_DAYS)
    stale_days = DEFAULT_CATALOG_STALE_DAYS if stale_days is None else stale_days
    if stale_days <= 0:
        return []
    by_source = {}
    for m in active.values():
        if source := m.get("source"):
            by_source.setdefault(source, []).append(m["id"])
    index_versions = core._map(catalog.get("index_versions"))
    epoch_date = core._sibling_module("orch_calibration").epoch_date
    warnings = []
    for source in sorted(by_source):
        meta = index_versions.get(source)
        if not isinstance(meta, dict):
            continue
        ids = ", ".join(core._capped(sorted(by_source[source])))
        raw_date = meta.get("retrieved")
        retrieved = epoch_date(raw_date)
        if retrieved is None:
            warnings.append(
                f"catalog index source {source} lacks a valid retrieved YYYY-MM-DD date "
                f"({len(by_source[source])} active model(s): {ids}); update index_versions.{source}.retrieved in catalog.yaml"
            )
        elif (age_days := (now.date() - retrieved.date()).days) > stale_days:
            warnings.append(
                f"catalog index source {source} retrieved {raw_date} is {age_days}d old "
                f"(>{stale_days}d; {len(by_source[source])} active model(s): {ids}); "
                f"refresh index_versions.{source}.retrieved in catalog.yaml or set preferences.catalog.stale_days: 0"
            )
    return warnings


def _catalog_hygiene(core, catalog, loaded_assets, now, avail_str):
    """Return `(lineage_items, warnings)` for catalog staleness, missing metered prices, and replaces: lineage."""
    models, active, ppu_missing = _active_catalog_models(core, catalog, loaded_assets, avail_str)
    warnings = _stale_index_warnings(core, catalog, loaded_assets, active, now)
    warnings.extend(
        f"pay_per_use model {mid} lacks usage_usd_per_million; "
        f"add usage_usd_per_million to {mid} in catalog.local.yaml or catalog.yaml"
        for mid in sorted(ppu_missing)
    )
    lineage = [
        ("catalog lineage", f"{m['id']} replaces {m['replaces']}", f"[note] catalog lineage: {m['id']} replaces {m['replaces']}")
        for m in sorted(models, key=lambda entry: entry["id"])
        if isinstance(m.get("replaces"), str) and m["replaces"].strip()
    ]
    return lineage, warnings


def _discovery_drift_lines(core, drift):
    lines = []
    for field, entries in drift.items():
        label = field.replace("_", " ")
        for entry in entries:
            if isinstance(entry, dict):
                before = ", ".join(entry["before"] or []) if entry["before"] is not None else "unreported"
                after = ", ".join(entry["after"] or []) if entry["after"] is not None else "unreported"
                entry = f"{entry['model']} ({before or 'none'} -> {after or 'none'})"
            lines.append(f"advisory: discovery {label}: {core._show_entry(entry)}")
    return core._capped(lines)


def check(core, a):
    core._begin(a)
    now = core.get_now(core._opt_str(a, "now"))
    errs, unlisted_approvals, unknown_windows = [], set(), set()
    ap = core._opt_str(a, "assets") or core.def_assets()
    local_ids, coordinator_overrides = set(), set()
    c = core.load_catalog_with_local(core._opt_str(a, "catalog") or core.DEF_CATALOG, ap,
                                     local_ids=local_ids, coordinator_overrides=coordinator_overrides)
    core._assets_check._catalog_quirk_errors(core, c, errs)
    core._assets_check._catalog_model_errors(core, c, errs)
    loaded_assets, harness_notes = {}, []
    diagnostics = []
    no_assets = not os.path.exists(ap)
    if no_assets:
        core._detail(f"[note] no assets file at {ap}: defaults apply (all discovered providers ok, policy normal)")
    else:
        loaded_assets, harness_notes, unlisted_approvals, unknown_windows = core._assets_check._check_assets(core, ap, c, now, errs, diagnostics)
    if core._assets_check.report_retro_cap_preferences(
        core, a, ap, loaded_assets, diagnostics, check_errors=errs,
    ):
        return 1
    if errs:
        return core._assets_check._report_check_errors(core, ap, errs)
    invalid, runtime_action, runtime_note = _check_runtime(core, loaded_assets)
    if invalid:
        core._action(runtime_action)
        return 1
    mapping = {core._repo_key(old): core._repo_key(new)
               for old, new in core._map(core._preference(loaded_assets, "ledger.repo_aliases")).items()
               if core._ledger._valid_repo_alias(old, new)}
    for start in mapping:
        path, current = [], start
        while current in mapping and current not in path:
            path.append(current)
            current = mapping[current]
        if current in path:
            name = min(path[path.index(current):])
            print(f"warning: repo alias cycle; point {name} in preferences.ledger.repo_aliases to a name that is not itself aliased")
            break
    root = core._default_repo_dir()
    policy = core._load_repo_policy(root, check_fs=False)
    core._policy_module.report_compatibility(core, root, policy)
    core._sibling_module("orch_review_policy").warn_inactive(core, core._asset_view(loaded_assets), policy["parsed"])
    if core._policy_module.report_retro_cap_config(core, a, root, policy, warn_exemption=True):
        return 1
    items = []
    avail_str = core._opt_str(a, "available")
    if avail_str:
        items += core.check_available_notes(c, ap, loaded_assets, avail_str)
    if local_ids:
        offers = [pair.strip() for pair in avail_str.split(",")] if avail_str else None
        offered = core._exposed_review_models(c, loaded_assets, offers)
        for mid in core._capped(sorted(coordinator_overrides)):
            print(f"warning: coordinator override ignored for {mid}; remove coordinator from its entry in catalog.local.yaml")
        core._sibling_module("orch_review_policy").warn_vouching(core, c["models"], local_ids, offered, available_given=bool(offers))
    for line in check_gh_version():
        print(line)
    items += check_install_staleness(core, now, lockfile_override=core._opt_str(a, "lockfile"))
    lineage_items, hygiene_warnings = _catalog_hygiene(core, c, loaded_assets, now, avail_str)
    items += lineage_items
    for line in _check_note_lines(core, items):
        print(line)
    for line in _discovery_drift_lines(core, core._map(getattr(a, "discovery_drift", None))):
        print(line)
    for note in core._capped([*harness_notes, *core._assets_check.model_policy_notes(core, c, loaded_assets, ap), *hygiene_warnings]):
        print("warning: " + note)
    if unlisted_approvals:
        print("warning: approvals reference providers absent from assets: " + ", ".join(core._capped(sorted(unlisted_approvals))))
    if unknown_windows:
        label = "warning: unknown approval reset windows"
        print(f"{label}: " + ", ".join(sorted(unknown_windows)) if core._FULL else core._cap_inline_list(label, sorted(unknown_windows)))
    fast_defaults = core._fast_default_actions(c, core._asset_view(loaded_assets), now)
    if policy.get("glob_errors"):
        for line in core._capped([f"error: {issue}" for issue in policy["glob_errors"]]):
            print(line)
        for action in core._capped(core._policy_module._glob_repair_actions(core, policy["fields"], policy["source_rel"])):
            core._action(action)
        repair = (f"repair policy globs in {policy['source_rel']}: list allowed characters instead of negated classes "
                  "and use normalized repo-relative paths, then rerun check")
        if fast_defaults:
            core._print_tier_actions(fast_defaults, then=repair)
        else:
            core._action(repair)
        return 1
    return _success(core, fast_defaults, no_assets, runtime_action, runtime_note)


def _success(core, fast_defaults, no_assets, runtime_action, runtime_note):
    if not fast_defaults:
        print("ok: catalog and assets valid" + (" (no assets file: defaults apply)" if no_assets else ""))
    if runtime_note:
        print(runtime_note)
    if fast_defaults:
        core._print_tier_actions(fast_defaults, then=runtime_action)
    elif runtime_action:
        core._action(runtime_action)
    return 0
