"""Diff scope checks and implementation receipts."""

from contextlib import redirect_stdout
import fnmatch
import io
import os
import re


MANIFEST_GLOBS = (
    "package.json", "bun.lock*", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "pyproject.toml",
    "requirements*.txt", "uv.lock", "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "Gemfile*", "composer.*",
)
STRAY_GLOBS = ("*.orig", "*.rej", "*.log", ".DS_Store", "*.tmp", "*.bak")
STRAY_DIRS = ("scratch", "tmp")
STRAY_TOP = 5  # largest files named when only the size budget is exceeded


def _scope_fail(core, msg):
    print(f"error: {msg}")
    core._action("fix the --base or --repo argument and rerun scope")
    return 1


def _scope_route(core, a, root):
    if not core._opt_str(a, "task"):
        return None
    if a.role is None or a.risk is None:
        core._action("pass --role and --risk with --task")
        return 1
    if (a.task, a.role, a.risk) != ("implementation", "orchestrator", "high"):
        return None
    ap = core._opt_str(a, "assets") or core.def_assets()
    assets = core._assets_at(ap)
    loaded = core._load_repo_policy(core._default_repo_dir(root), check_fs=False, decode_errors="strict")
    if loaded.get("read_error") or "Surface" in loaded["invalid_fields"]:
        core._action("repair the repository's surface policy and rerun scope")
        return 1
    policy = loaded["parsed"]
    if not core._process_option(core._map(policy.get("Surface")), "delegate_high_risk",
                           core._preference(assets, "surface.delegate_high_risk"), core.SURFACE_DEFAULTS["delegate_high_risk"], core._BOOL):
        return None
    if not all(value and value.strip() and value.isprintable() for value in (a.outcome, a.stop)):
        core._action("pass a one-line --outcome and --stop criterion for the implementation brief")
        return 1
    print(f"Outcome: {a.outcome.strip()}\nStop criterion: {a.stop.strip()}")
    print(f"OWNER_LANGUAGE: {core._owner_language(assets, policy, None)}")
    if implement := policy.get("Implement"):
        print(f"Implement: {implement}")
    print("Review: return the committed range, effective author setting and verification evidence")
    if review := policy.get("Review"):
        print(f"Review policy: {review}")
    print(f"Supervision: handle completion in the delivery turn; tick every {core._tick_options(assets, policy)['interval']} min if needed")
    core._action("select --role implementer and dispatch the worker with this brief")
    return 0


def _input_ref(core, ref):
    """Return the command's own URL `--ref` for a ledger key such as `https:-github...`, which records no verified identity."""
    change = core._refs.current_change()
    return change.raw.strip() if change and change.raw and "://" in change.raw and re.match(r"https?:-", ref, re.I) else ref


def _committed_scope_command(core, a, repo_dir, ref, base, head, *, author="AUTHOR"):
    command = core._orch_command(a, "scope", "--repo", repo_dir, "--base", base, "--head", head,
                                 "--ref", _input_ref(core, ref), preserve=("assets", "catalog", "ledger"))
    return command + f' --author "${author}" --author-role "${author}_ROLE"'


def _scope_receipts(core, path, repo, ref, aliases, legacy, *, events=("implementation",), ref_key=None, names=None):
    bundle = core._sibling_module("orch_identity_shadow_router").ensure_bundle(core, reader="scope", path=path, repo=repo, ref=ref)
    if bundle and bundle.snapshot.request.target and not ref_key:
        legacy = True
    expected = ref_key(core, ref) if ref_key else (core._ledger_ref_key(ref) if legacy else ref)
    repo_names = names if names is not None else {repo}
    for _, row in core._ledger.backend(path).iter_entries(strict=True):
        if row.get("event") not in events:
            continue
        named = core._repo_identity.matches_row(core, row, repo_names, aliases)
        label = row.get("ref")
        actual = ref_key(core, label) if ref_key else (core._ledger_ref_key(label) if legacy else label)
        if core._refs.shadow_match(row, named and actual == expected, "scope", repo, aliases=aliases):
            yield {**row, "ref": ref} if legacy or ref_key else row


def _unique_scope_receipt(rows):
    def evidence(row):
        return {key: value for key, value in row.items() if key not in ("ref_identity", "ref_shadow")}

    if rows and any(evidence(row) != evidence(rows[0]) for row in rows):
        raise ValueError("reconcile conflicting scope author receipts for the current range")
    return rows[0] if rows else {}


def _implementation_receipt(core, path, repo, ref, aliases, base, head, *, legacy=False, ref_key=None):
    rows = [row for row in _scope_receipts(core, path, repo, ref, aliases, legacy, ref_key=ref_key)
            if (row.get("base"), row.get("head")) == (base, head)]
    return _unique_scope_receipt(rows)


def _implementation_receipts(core, path, repo, ref, aliases, *, legacy=False, ref_key=None):
    by_range = {}
    for row in _scope_receipts(core, path, repo, ref, aliases, legacy, ref_key=ref_key):
        base, head = row.get("base"), row.get("head")
        if isinstance(base, str) and isinstance(head, str):
            by_range.setdefault((base, head), []).append(row)

    def author_for(base, head):
        return _unique_scope_receipt(by_range.get((base, head), ()))

    return author_for


def _scope_tail(core, change, snapshot, aliases):
    """A new witness, plan, correction or parent can reclassify existing rows."""
    scope = core._sibling_module("orch_gate_identity_scope")
    io = core._sibling_module("orch_identity_scope_io")
    modules = io.load_scope_modules(core)
    request = snapshot.request.row
    parents = {item.entry.parent_row_id for item in snapshot.items if item.entry.parent_row_id}
    tokens = set(scope._extract_keys(request)[0])
    for item in snapshot.candidates:
        tokens.update(scope._direct_spelling_witness(request, item.entry.row)[2])
    forge = modules.plan_edges._plan_is_forge_shaped(modules.contract, request)

    def invalidates(row):
        event = row.get("event")
        if event in ("usage", "gate", "quota-sample"):
            return False
        if (not isinstance(event, str) or event == "identity-correction" or not isinstance(row.get("ref"), str)
                or not row["ref"] or row.get("linked_issues") or row.get("parent_conflict")
                or row.get("component") == core._ledger.SKILL_COMPONENT):
            return True
        entry = io.build_scope_entry(core, 0, row, aliases=aliases)
        if (entry.parent_row_id or entry.digest in parents or entry.digest in snapshot.by_digest
                or tokens.intersection(scope._extract_keys(entry.row)[0])
                or scope._direct_spelling_witness(request, entry.row)[0]):
            return True
        if event in ("implementation", "review-round") and forge and entry.base and entry.head:
            if modules.plan_edges._plan_local_identity(modules.contract, entry.row, aliases):
                return True
        if event == "implementation":
            prior = core._refs._decode(core, row)
            target, number = change.target(snapshot.request.project)
            relation = core._refs._compare_refs(core, prior, target, aliases)
            return relation == "same" or (relation == "unresolved" and number and number == core._refs._candidate_number(core, row))
        return False

    return invalidates


def _consulted_commits(core, snapshot, aliases):
    """Commits whose presence can change a decision. Without a shared witness, a row matters only as a local plan."""
    plan = core._sibling_module("orch_gate_identity_plan_edges")
    contract = core._sibling_module("orch_gate_contract")
    forge = plan._plan_is_forge_shaped(contract, snapshot.request.row)

    def consulted(item):
        entry = item.entry
        return item.outcome.value != "no_candidate" or (
            forge and entry.event in ("implementation", "review-round") and entry.base and entry.head
            and plan._plan_local_identity(contract, entry.row, aliases))

    return frozenset(sha for item in snapshot.items if consulted(item) for sha in item.entry.commits)


def _effective_author(core, a, ap):
    catalog = core.load_catalog_with_local(core._opt_str(a, "catalog") or core.DEF_CATALOG, ap)
    effective = core._parse_pme(a.author, allow_slash=True)
    model = core.resolve_implementer(catalog, effective[1]) if effective else None
    return effective, model and (model["id"], core.review_family(model))


def _scope_author(core, a, root, base, head):
    ap = core._opt_str(a, "assets") or core.def_assets()
    admission = core._sibling_module("orch_identity_admission")
    router = core._sibling_module("orch_identity_shadow_router")
    change = core._refs.current_change()
    asset_stamps = {}
    original = admission.checkout_revision(core, a, root, ap, asset_stamps, tips=False)
    catalogs = (core._opt_str(a, "catalog") or core.DEF_CATALOG,
                os.path.join(os.path.dirname(os.path.abspath(ap)), "catalog.local.yaml"))

    def catalog_stamps():
        return tuple(map(admission._identity_file_stamp, catalogs))

    catalog_original = catalog_stamps()
    author = effective, model = _effective_author(core, a, ap)
    aliases = core._repo_aliases(core._assets_at(ap))
    repo = core._log_repo(None, aliases, root)
    if not model or not repo or not a.ref or not a.author_role or not head:
        raise ValueError("pass --ref, --author P:M@E and --author-role from the effective author of the committed range")
    model_id, family = model
    if not family:
        raise ValueError(f"set a non-empty family for {model_id} in the catalog and rerun scope")
    ref = core._review_checkout_ref(root, a.ref)
    path = core._opt_str(a, "ledger") or core.def_ledger(ap)
    row = {"event": "implementation", "repo": repo, "ref": ref, "base": base, "head": head,
           "role": a.author_role, "provider": effective[0], "model": model_id,
           "effort": effective[2], "family": family}
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)

    retry = "identity evidence changed; rerun " + core._orch_command(
        a, "scope", preserve=("repo", "base", "head", "ref", "author", "author_role", "assets", "catalog", "ledger"))
    request = vars(a).copy()
    locality = core._sibling_module("orch_identity_locality_io")
    commits = present = frozenset()

    def inputs():
        return (vars(a) == request and admission.checkout_revision(core, a, root, ap, asset_stamps, tips=False) == original
                and (catalog_stamps() == catalog_original or _effective_author(core, a, ap) == author)
                and locality.batch_check_present_commits(root, commits) == present
                and core._review_commit(root, core._opt_str(a, "head") or "HEAD") == head
                and core._git(root, "--no-replace-objects", "merge-base", "--", a.base, head) == (0, base + "\n")
                and (core._opt_str(a, "head") or core._git(root, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=no") == (0, "")))

    tail = None

    def prepare():
        nonlocal tail, commits, present
        router.configure_context(core, base=base, head=head, repo_dir=root, assets_path=ap)
        if not router.ensure_bundle(core, repo=repo, path=path, reader="scope"):
            router._state(change).context["prepared_failure"] = True
            return None
        bundle = router._state(change).bundle
        commits = _consulted_commits(core, bundle.snapshot, aliases)
        present = bundle.present_commits & commits
        tail = _scope_tail(core, change, bundle.snapshot, aliases)
        output = io.StringIO()
        with core._refs.change_input(core, a), redirect_stdout(output):
            lookup = core._refs.current_change()
            lookup.defer_cache = []
            router._state(lookup).bundle = router._state(change).bundle
            try:
                previous = _implementation_receipt(core, path, repo, ref, aliases, base, head)
            except (ValueError, OSError) as exc:
                previous = exc.with_traceback(None)
            return previous, lookup, output.getvalue()

    def reset():
        nonlocal tail
        tail = None
        vars(change).clear()
        vars(change).update(vars(core._refs.Change(core, a)))

    def invalidates(entry):
        return tail is None or tail(entry)

    with admission.prepared_lock(core, path, inputs=inputs, prepare=prepare, reset=reset, retry=retry,
                                 invalidates=invalidates) as result:
        if hold := router.admission_hold(core, repo=repo, path=path, reader="scope"):
            core._action(hold)
            return 3
        previous, lookup, advisory = result
        for publish in lookup.defer_cache:
            publish()
        change.differences.extend(lookup.differences)
        change.reported = lookup.reported
        change.source_observations.update(lookup.source_observations)
        router._state(change).mismatches.extend(router._state(lookup).mismatches)
        print(advisory, end="")
        if isinstance(previous, Exception):
            raise previous
        if previous and any(previous.get(key) != value for key, value in row.items()):
            raise ValueError("use the original effective author for this range or reconcile its scope receipt")
        if not previous:
            core._append_ledger(path, {**row, "ts": core.get_now(core._opt_str(a, "now")).isoformat(timespec="seconds")})
    print(f"implementation receipt: {ref} {base}..{head}; {row['role']} {row['family']}")


def scope_cmd(core, a):
    core._begin(a)
    root = core._opt_str(a, "repo") or os.getcwd()
    core._sibling_module("orch_policy").report_compatibility(core, root)
    base = core._opt_str(a, "base")
    if (route := _scope_route(core, a, root)) is not None:
        return route
    max_files, max_lines = core._opt_int(a, "max_files"), core._opt_int(a, "max_lines")
    expect = [e for e in (getattr(a, "expect", None) or []) if isinstance(e, str)]
    rc, out = core._git(root, "rev-parse", "--is-inside-work-tree")
    if rc != 0 or out.strip() != "true":
        print("error: not a git repository" if rc != 127 else "error: git not found")
        print("action: run scope inside the target repo" if rc != 127 else "action: install git, then rerun scope")
        return 1
    selected_head = core._opt_str(a, "head")
    head = core._review_commit(root, selected_head if selected_head is not None else "HEAD")
    if selected_head is not None and (not head or not core.COMMIT_SHA.fullmatch(selected_head.lower())):
        core._action("pass --head with a full commit SHA available in the repository and rerun scope")
        return 1
    rc, mb = core._git(root, "--no-replace-objects", "merge-base", "--", base, head or "HEAD")
    mb = mb.strip()
    if rc != 0 or not mb:
        return _scope_fail(core, f"cannot find a merge-base with {base} (run: git fetch origin; on a shallow clone run: git fetch --unshallow)")
    if any(core._opt_str(a, key) is not None for key in ("author", "author_role", "ref")):
        try:
            if selected_head is None:
                rc, status = core._git(root, "status", "--porcelain=v1", "--untracked-files=no")
                if rc or status:
                    raise ValueError("record the implementation receipt from a clean tracked tree")
            if held := _scope_author(core, a, root, mb, head):
                return held
        except (OSError, UnicodeError):
            core._action("restore access to the implementation ledger")
            return 1
        except ValueError as exc:
            core._action(str(exc))
            return 1
    committed = (head,) if selected_head is not None else ()
    rc, num = core._git(root, "--no-replace-objects", "diff", "--numstat", "-z", "-M", mb, *committed, "--")
    if rc != 0:
        return _scope_fail(core, f"git diff against merge-base {mb[:7]} failed: {num.strip() or 'no output'}")
    new = ""
    if selected_head is None:
        rc, new = core._git(root, "ls-files", "--others", "--exclude-standard", "-z")
        if rc != 0:
            return _scope_fail(core, f"git ls-files failed: {new.strip() or 'no output'}")
    changed = {}  # path -> changed lines
    toks, i = num.split("\0"), 0
    while i < len(toks):
        added, _, rest = toks[i].partition("\t")
        deleted, _, path = rest.partition("\t")
        i += 1
        if not rest:
            continue
        if not path:  # rename record: "added<TAB>deleted<TAB>" NUL old NUL new
            path, i = toks[i + 1], i + 2
        changed[path] = (int(added) + int(deleted)) if added.isdigit() and deleted.isdigit() else 0  # binary: 0 lines
    for path in (r for r in new.split("\0") if r):
        try:
            with open(os.path.join(root, path), "rb") as fh:
                data = fh.read()
            changed[path] = 0 if b"\0" in data else data.count(b"\n") + (1 if data and not data.endswith(b"\n") else 0)
        except OSError:
            changed[path] = 0
    return _report_scope(core, base, mb, max_files, max_lines, expect, changed, selected_head or "HEAD")


def _report_scope(core, base, mb, max_files, max_lines, expect, changed, head):
    files, lines = len(changed), sum(changed.values())
    manifests = sorted(p for p in changed if any(fnmatch.fnmatchcase(os.path.basename(p), g) for g in MANIFEST_GLOBS))
    patterns = [core._glob_re(g) for g in expect]
    outside = sorted(p for p in changed if patterns and not any(r.match(p) for r in patterns))
    stray = sorted(
        p for p in changed
        if any(fnmatch.fnmatchcase(os.path.basename(p), g) for g in STRAY_GLOBS) or set(p.split("/")[:-1]) & set(STRAY_DIRS)
    )
    core._detail(f"base: {mb[:7]} (merge-base of {base} and {head})")
    core._detail(f"files: {files}" + (f"/{max_files}" if max_files is not None else ""))
    core._detail(f"lines: {lines}" + (f"/{max_lines}" if max_lines is not None else ""))
    core._detail("manifests/lockfiles: " + (", ".join(manifests) or "none"))
    if patterns:
        core._detail("outside --expect: " + (", ".join(outside) or "none"))
    core._detail("stray: " + (", ".join(stray) or "none"))
    over = []
    if max_files is not None and files > max_files:
        over.append(f"files {files}>{max_files}")
    if max_lines is not None and lines > max_lines:
        over.append(f"lines {lines}>{max_lines}")
    flagged = sorted(set(manifests) | set(outside) | set(stray))
    core._sibling_module("orch_projection_reporting").compare_projection(
        core, "trim" if flagged or over else "ok",
        lambda p: p.project_scope_budget(files, lines, max_files, max_lines, bool(manifests or outside or stray)),
    )
    if over and not flagged:
        flagged = sorted(changed, key=lambda p: (-changed[p], p))[:STRAY_TOP]
    if not flagged and not over:
        core._action("ok")
        return 0
    shown = flagged
    if not core._FULL:  # compact: say why each file is flagged
        why = {p: [] for p in flagged}
        for label, group in (("manifest", manifests), ("outside", outside), ("stray", stray)):
            for p in group:
                why[p].append(label)
        shown = [f"{p} ({', '.join(why[p])})" if why[p] else f"{p} (largest)" for p in flagged]
    core._action(
        "trim: ask the implementer to justify or drop: " + ", ".join(core._capped(shown, 5))  # labeled names are long: 5 keep the line short
        + (f"; over budget: {', '.join(over)}" if over else "")
    )
    return 0
