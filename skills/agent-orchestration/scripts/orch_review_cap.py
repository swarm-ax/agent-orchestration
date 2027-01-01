"""Review cap decisions and the one exact-range final review."""

import copy
import io
import os
import re
from contextlib import redirect_stdout
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4


_spec = spec_from_file_location("orch_review_policy", Path(__file__).with_name("orch_review_policy.py"))
_policy = module_from_spec(_spec)
_spec.loader.exec_module(_policy)


_spec = spec_from_file_location("orch_review_cap_report", Path(__file__).with_name("orch_review_cap_report.py"))
_report = module_from_spec(_spec)
_spec.loader.exec_module(_report)

cap_command = _report.cap_command
cap_action = _report.cap_action
report_cap_decision = _report.report_cap_decision
close_cap_command = _report.close_cap_command
_resume_regular_review = _report._resume_regular_review
updated_range_action = _report.updated_range_action
rebase_stale_action = _report.rebase_stale_action
exhausted_escalation_action = _report.exhausted_escalation_action

POLICIES = ("final-review", "close-and-redesign", "ask")
FINAL_BLOCKING = _policy.REVIEW_CAP_BLOCKING_CLASSES
WORKERS = ("implementer", "reviewer")


def valid_policy(value):
    return value in POLICIES


def cap_ref_key(core, ref):
    key = core._ledger_ref_key(ref)
    if key and (match := re.fullmatch(r"(?:pr-|.*#)([0-9]+)", ref.strip(), re.IGNORECASE)):
        return "PR-" + (match[1].lstrip("0") or "0")
    return key


def _closed_round(rounds):
    return next((row for row in reversed(rounds) if row.get("cap_decision") == "close-and-redesign"), None)


def history(core, path, repo, ref, assets, entries=None, *, snapshots=None):
    aliases = core._repo_aliases(assets)
    change = core._refs.current_change()
    held = change and getattr(change, "prepared_history", None)
    if (held and hasattr(change, "prepared_guard") and (entries is None or entries is held.rows)
            and held.key == _history_key(core, change, path, repo, ref, aliases)):
        rounds, moved, caps = _accept_history(core, change, held)
    else:
        if entries is None:
            entries = core._sibling_module("orch_selection_history").ranking_rows(core, path, strict=True)
        rounds, moved, caps = _scan_history(core, path, repo, ref, aliases, entries)
    if snapshots is not None:
        snapshots.extend(caps)
    close_cap = next((row for row in caps if row.get("decision") == "close-and-redesign"), None)
    decision = (close_cap or next(row for row in reversed(caps) if "cap_v1" in row)) if (
        close_cap is not None or any("cap_v1" in row for row in caps)) else (caps[-1] if caps else {})
    final = _closed_round(rounds) or (
        {} if decision.get("cap_v1") and snapshots is not None else next((
            row for row in rounds if row.get("cap_decision")
            and core._runs.same(row.get("run_id"), decision.get("worker_run"))), {}))
    return moved, decision, final


def _scan_history(core, path, repo, ref, aliases, rows):
    """Match the ledger rows of one subject. Reads evidence and decides nothing."""
    ref_key = cap_ref_key(core, ref)
    bundle = core._sibling_module("orch_identity_shadow_router").ensure_bundle(core, reader="cap", path=path, repo=repo)
    scoped = [(pos, row) for pos, row in rows if row.get("event") in ("review-round", "review-cap")
              and core._refs.shadow_match(row, core._repo_identity.matches_row(core, row, {repo}, aliases)
                                          and cap_ref_key(core, row.get("ref")) == ref_key, "cap", repo, aliases=aliases)]
    scoped = core._runs.historical(scoped, evidence=core._review_rounds._round_evidence)
    rounds = core._review_rows(path, repo, entries=scoped, aliases=aliases, ref_key=lambda value: cap_ref_key(core, value),
                               defer_range_diff_validation=True)
    caps = [row for _, row in scoped if row.get("event") == "review-cap"]
    core._sibling_module("orch_identity_shadow_router").observe_rows(core, "cap", rounds, path=path, repo=repo, ref=ref)
    moved = rounds
    if bundle and any(it.reason_code == "verified_transfer" for it in bundle.snapshot.same_items):
        moved = [dict(row, _transferred=bundle.snapshot.request.raw_ref) for row in rounds]
    return rounds, moved, caps


def _history_key(core, change, path, repo, ref, aliases):
    return os.path.realpath(path), repo, cap_ref_key(core, ref), aliases, frozenset(change.checkout_names)


def prepare_history(core, path, repo, ref, assets):
    """Call from `prepare` of `prepared_lock`, so that `history` and strict `ranking_rows` read nothing under the lock.

    Output, diagnostics and errors wait for the first `history` call of the accepted attempt. A ledger tail
    keeps the attempt only when the projection rule of `scope` clears every row and `_extend_prepared` can add
    the rows to the prepared view. A consumer that derives anything else from the ledger, such as its own
    ranking, passes `invalidates`, and both must clear a row.
    """
    change = core._refs.current_change()
    router = core._sibling_module("orch_identity_shadow_router")
    aliases = core._repo_aliases(assets)
    held = SimpleNamespace(key=_history_key(core, change, path, repo, ref, aliases), path=os.path.realpath(path),
                           rows=None, parts=None, error=None, output="", lookup=None, end=None)
    failed = not router.ensure_bundle(core, reader="cap", path=path, repo=repo)
    if failed:
        router._state(change).context["prepared_failure"] = True
    try:
        held.rows = core._sibling_module("orch_selection_history").ranking_rows(core, path, strict=True)
    except (ValueError, OSError) as exc:
        held.error = exc.with_traceback(None)
    held.end = getattr(held.rows, "end", None)
    bundle = router._state(change).bundle
    held.invalidates = (core._sibling_module("orch_scope")._scope_tail(core, change, bundle.snapshot, aliases)
                        if bundle else lambda row: True)
    held.extend = lambda: _extend_prepared(core, held, ref)
    if held.error is None:
        output = io.StringIO()
        with core._refs.change_input(core, change.args), redirect_stdout(output):
            lookup = held.lookup = core._refs.current_change()
            lookup.preparing, lookup.prepared_history, lookup.defer_cache = True, held, []
            lookup.checkout_names.update(change.checkout_names)
            vars(lookup).update({k: v for k, v in vars(change).items() if k in ("fact", "remotes", "corrections", "_target")})
            state = router._state(lookup)
            state.bundle = router._state(change).bundle
            state.context["prepared_failure"] = failed
            try:
                held.parts = _scan_history(core, path, repo, ref, aliases, held.rows)
            except (ValueError, OSError) as exc:
                held.error = exc.with_traceback(None)
        held.output = output.getvalue()
    change.prepared_history = held


def _extend_prepared(core, held, ref):
    """Add appended rows to the prepared view. False means a fresh preparation could differ, so prepare again.

    The caller has already cleared every appended row against the projection. Ranking rows then grow as a fresh
    read would. The history result stays valid only while no appended review row belongs to this subject.
    """
    if held.end is None or held.error is not None or core._ledger.backend(held.path).ordered():
        return False
    device, inode, offset = held.end
    with open(held.path, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (info.st_dev, info.st_ino) != (device, inode) or not 0 <= info.st_size - offset <= 262144:
            return False
        stream.seek(offset)
        delta = stream.read(info.st_size - offset)
    if not delta:
        return True
    if not delta.endswith(b"\n") or b"\r" in delta:
        return False
    try:
        lines = ((held.path, n, line) for n, line in enumerate(delta.decode("utf-8").split("\n")[:-1], 1))
        appended = [row for _, row in core._ledger._decode_lines(lines, True, True)]
    except (ValueError, RecursionError):
        return False
    ref_key = cap_ref_key(core, ref)
    if any(row.get("event") == "ReviewFindingAdjudicated" or (
            row.get("event") in ("review-round", "review-cap") and cap_ref_key(core, row.get("ref")) == ref_key)
           for row in appended):
        return False
    core._sibling_module("orch_selection_history").extend_rows(core, held.rows, appended)
    held.end = device, inode, offset + len(delta)
    return True


def _accept_history(core, change, held):
    """Publish the staged diagnostics as a read at this point would, then return private copies."""
    if lookup := held.lookup:
        while lookup.defer_cache:
            lookup.defer_cache.pop(0)()
        router = core._sibling_module("orch_identity_shadow_router")
        state, staged = router._state(change), router._state(lookup)
        if not change.reported:
            print(held.output, end="")
        change.reported = change.reported or lookup.reported
        change.differences.extend(d for d in lookup.differences if d not in change.differences)
        change.source_observations.update(lookup.source_observations)
        for name in ("source_history", "source_requests"):
            for key, value in getattr(lookup, name).items():
                getattr(change, name).setdefault(key, value)
        for key in ("fact", "remotes", "corrections"):
            if key in vars(lookup):
                vars(change).setdefault(key, vars(lookup)[key])
        for target, source in ((state.mismatches, staged.mismatches), (state.errors, staged.errors)):
            for rec in source:
                key = (rec.reader, rec.digest, rec.failed_component, rec.current, rec.shadow, rec.reason)
                if key not in state.mismatch_keys:
                    state.mismatch_keys.add(key)
                    target.append(rec)
        for name in staged.readers:
            router._record_reader(state, name)
    if held.error is not None:
        raise held.error
    return tuple([copy.copy(row) for row in part] for part in held.parts)


def revalidate_key(core, args, invoke, previous):
    """Never repeat the stored mutation. A manual landing preflight has no external effect."""
    if args.cmd == "land-check":
        if vars(args).get("clear_followup"):
            return previous
        args._revalidate_only = True
        result = invoke(args)
        return result if result["status"] else previous
    import io
    from contextlib import redirect_stdout

    output = io.StringIO()
    with redirect_stdout(output), core._refs.change_input(core, args):
        ap = core._opt_str(args, "assets") or core.def_assets()
        path = core._opt_str(args, "ledger") or core.def_ledger(ap)
        assets = core._assets_at(ap)
        role, repo = core._opt_str(args, "role") or "implementer", None
        if args.cmd == "dispatch-check" and args.selection is not None:
            receipts = core._sibling_module("orch_selection_receipts")
            loaded = receipts.lookup(core, args.selection, assets, path, core.get_now(args.now))
            role, repo = dispatch_context(args, loaded)
        root, repo, options = context(core, args, assets, repo)
        router = core._sibling_module("orch_identity_shadow_router")
        hold = router.admission_hold(core, repo=repo, path=path, reader="cap")
        if (not hold and args.cmd in ("select", "dispatch-check") and role in WORKERS
                and not core._opt_bool(args, "final_review")):
            rounds, decision, _ = history(core, path, repo, args.ref, assets)
            if decision or ordinary_budget(core, rounds, options).capped:
                hold = cap_action(core, args, args.ref, repo, options, root, decision.get("decision"))
        if not hold and (core._opt_bool(args, "final_review") or args.cmd == "review-round"):
            correction = core._sibling_module("orch_review_correction")
            try:
                with core._reviews_lock(path):
                    refresh_locked_scope(core)
                    hold = correction.revalidate(core, args, root, repo, path, assets, options)
            except ValueError as exc:
                hold = str(exc)
        if not hold:
            return previous
        core._action(hold)
    text = output.getvalue()
    if core._opt_bool(args, "json"):
        text = core._sibling_module("orch_json").command_output(args, 3, text)
    return {"status": 3, "stdout": text, "stderr": ""}


def recorded_ref(rounds, decision, fallback):
    if transferred := next((row.get("_transferred") for row in rounds if row.get("_transferred")), None):
        return transferred
    return decision.get("ref") or (rounds[-1]["ref"] if rounds else fallback)


def context(core, a, assets, repo=None):
    root = core._default_repo_dir(core._opt_str(a, "repo_dir"))
    aliases = core._repo_aliases(assets)
    local = core._log_repo(None, aliases, root)
    repo = repo or core._log_repo(a, aliases, root)
    policy = core._project_options(root) if repo == local or core._opt_str(a, "repo_dir") else {}
    return root, repo, core._review_options(assets, policy)


def _filter_authors(core, a, assets, root, repo, ref, authors):
    update = core._sibling_module("orch_cap_update")
    catalog = core.load_catalog_with_local(core._opt_str(a, "catalog") or core.DEF_CATALOG,
                                           core._opt_str(a, "assets") or core.def_assets())
    offers = core._review_discovery(a)
    policy = getattr(a, "_target_policy", None)
    if policy is None:
        policy = core._project_options(root)
    options = core._review_options(assets, policy)
    required = bool(options["cross_family_high_risk"]) and a.risk == "high"
    families = core._review_families(core._exposed_review_models(catalog, assets, offers))
    now = core.get_now(core._opt_str(a, "now"))
    floor = core._author_reviewer_floor(catalog, assets, core._opt_str(a, "implementer"),
                                         risk=a.risk, complexity=core._opt_str(a, "complexity"))
    usable_families = core._review_families(core._usable_review_models(catalog, assets, offers, now, floor=floor))
    excluded, blocked = update.exclusions(core, catalog, authors, required, options, policy, families, usable_families=usable_families)
    a.review_families = sorted(families)
    a.usable_review_families = sorted(usable_families)
    allowed = [offer for offer in offers if not any(model["id"] in excluded or core.review_family(model) in blocked
               for model in core._exposed_review_models(catalog, assets, [offer]))]
    if not allowed:
        final = ("--final-review",) if core._opt_bool(a, "final_review") else ()
        retry = core._orch_command(a, "select", "--role", "reviewer", *final, "--repo", repo,
                                   "--repo-dir", root, *(("--ref", ref) if ref else ()), "--available", "@available-models.txt",
                                   preserve=("base", "head", "implementer", "complexity", "risk", "run_id",
                                             "assets", "catalog", "ledger"))
        return f"save offers including an independent reviewer in available-models.txt and run {retry}"
    a.review_discovery = a.available
    a.available = ",".join(allowed)
    return None


def _update_conflict(core, path, repo, assets, decision, selection, run, base, head):
    aliases = core._repo_aliases(assets)
    entries = core._sibling_module("orch_selection_history").ranking_rows(core, path, strict=True)
    for _, row in entries:
        if (row.get("event") != "select" or row.get("role") != "reviewer"
                or not core._refs.shadow_match(row, core._repo_identity.matches_row(core, row, {repo}, aliases),
                                               "cap", repo, aliases=aliases)
                or row.get("cycle") != decision.get("cycle")):
            continue
        bound = core._runs.replays(row, "worker_run", run, core._ledger.backend(path).iter_decisions())
        if _reviewed_range(row) == (base, head):
            if not core._runs.same(row.get("run_id"), selection) or not bound:
                return f"rerun dispatch-check --final-review with --selection={row['run_id']} and --worker-run={row['worker_run']}"
        elif bound:
            return "dispatch a fresh reviewer turn and rerun dispatch-check --final-review with its --worker-run"
    return None


def dispatch_context(a, loaded):
    if loaded and loaded[0].get("base") and loaded[0].get("head"):
        a.final_review = True
    return (loaded[0]["role"], loaded[0]["repo"]) if loaded else (a.role or "implementer", None)


def refresh_locked_scope(core, invalidates=None):
    """Discard a projection that changed while waiting for the review lock."""
    router = core._sibling_module("orch_identity_shadow_router")
    state = router._active_state(core)
    if state and state.bundle:
        ledger, checkout, assets_path, revision = state.effects["revision"]
        if (current := core._sibling_module("orch_identity_admission").revision(core, ledger, checkout, assets_path)) != revision:
            if invalidates and current[1] == revision[1] and core._ledger.backend(ledger)._unaffected(revision[0], current[0], ledger, invalidates, validate=True):
                state.effects["revision"] = (ledger, checkout, assets_path, current)
                return False
            core._sibling_module("orch_ledger_snapshot").invalidate_active(ledger)
            state.context.pop("shadow_rows", None)
            core._refs.current_change().source_requests.clear()
            router.configure_context(core, force_refresh=True, repo_name=state.bundle.snapshot.request.project)
            return True
    return False


def dispatch_hold(core, a, path, assets, ref, role, repo=None, *, run=None, now=None, entries=None, verifying=False, bind=None):
    final_flag = core._opt_bool(a, "final_review")
    if not ref or (role not in WORKERS and not final_flag):
        return None
    root, repo, options = context(core, a, assets, repo)

    def check():
        router = core._sibling_module("orch_identity_shadow_router")
        if hold := router.admission_hold(core, repo=repo, path=path, reader="cap"):
            return hold
        snapshots = []
        rounds, decision, final = history(core, path, repo, ref, assets, entries, snapshots=snapshots)
        correction = core._sibling_module("orch_review_correction")
        if final_flag and role == "reviewer" and decision.get("decision") in (None, "final-review"):
            current = correction.policy(core, a, root, assets, options)
            if correction.enabled(current) and ordinary_budget(core, rounds, current).capped:
                try:
                    cycle = correction.replay_cycle(core, a, root, repo, ref, rounds, snapshots, current)
                except ValueError as exc:
                    return str(exc)
                decision, final = cycle.slot, _closed_round(rounds) or cycle.final
                if final and (a.head == final["head"] or final.get("cap_decision") != "land"):
                    return correction.pending(core, a, root, repo, ref, cycle)
                if not final:
                    return correction.dispatch_correction(core, a, root, repo, ref, path, assets, rounds, cycle, run, now, bind)
            elif decision.get("cap_v1"):
                return correction.DISABLED
        if role == "reviewer" and decision.get("decision") == "final-review" and final.get("cap_decision") == "land":
            base, head = core._opt_str(a, "base"), core._opt_str(a, "head")
            if (base and head and base != head and head != final["head"]
                    and core._review_commit(root, head) == head and core._review_commit(root, base) == base
                    and core._landing_preflight._landing_merge_base(core, root, base, head) == base
                    and (core._opt_str(a, "selection") or core._opt_str(a, "available"))):
                update = core._sibling_module("orch_cap_update")
                if hold := update.patch_hold(core, a, root, repo, ref, final, base, head):
                    return hold
                try:
                    authors, _ = update.authors(core, root, path, repo, ref, core._repo_aliases(assets), final, base, head, a=a, include_rebases=True)
                except ValueError as exc:
                    return str(exc)
                if core._opt_str(a, "available"):
                    a.review_cycle = decision.get("cycle")
                    a.final_review = True
                    a.run_id = core._opt_str(a, "run_id") or "auto"
                    return _filter_authors(core, a, assets, root, repo, ref, authors)
                if bind:
                    conflict = _update_conflict(core, path, repo, assets, decision, a.selection, run, base, head)
                    if conflict:
                        return conflict
                    bind(None)
                return None
        if final_flag:
            if (role == "reviewer" and decision.get("decision") == "final-review" and not final
                    and (not decision.get("worker_run") or verifying or (now is not None and core._runs.replays(
                        decision, "worker_run", run, core._ledger.backend(path).iter_decisions())))):
                if now is not None:
                    if not isinstance(run, str) or not core._runs.key(run):
                        retry = core._orch_command(a, "dispatch-check", "--final-review", "--ref", ref,
                                                   "--role", "reviewer", preserve=("selection", "expected", "assets", "ledger"))
                        return f'run {retry} --worker-run "$REVIEW_RUN_ID"'
                    if any(core._runs.same(row.get("run_id"), run) for row in rounds):
                        return "dispatch a fresh reviewer turn and rerun dispatch-check --final-review with its --worker-run"
                    decision = dict(decision, ref_identity=core._refs.inherited_ref(core, decision))
                    bind(core._sibling_module("orch_cap_update").claim_final_range(core, a, root, decision, run, now))
                return None
        elif not decision and not ordinary_budget(core, rounds, options).capped:
            return None
        canonical = recorded_ref(rounds, decision, ref)
        checkout = root if core._opt_str(a, "repo_dir") else None
        return cap_action(core, a, canonical, repo, options, checkout, decision.get("decision"))

    if final_flag and now is not None:
        with core._reviews_lock(path):
            refresh_locked_scope(core)
            hold = check()
    else:
        hold = check()
    core._sibling_module("orch_identity_shadow_router").observe_decision(
        core, "dispatch_hold", active_allow=(hold is None), path=path, repo=repo, ref=ref, repo_dir=root,
    )
    return hold


def redesign_rounds(core, path, assets, repo, ref):
    return core._review_rows(path, repo, cap_ref_key(core, ref), aliases=core._repo_aliases(assets),
                             ref_key=lambda value: cap_ref_key(core, value),
                             strict=True, defer_range_diff_validation=True)


def decide(core, a, root, repo, ref, path, assets, options, now, receipt_fields):
    if any((a.text_only, a.brief, a.self_review, a.run_id, *receipt_fields)):
        core._action("run " + cap_command(core, a, ref, repo, root))
        return 1
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with core._reviews_lock(path):
        refresh_locked_scope(core)
        snapshots = []
        rounds, decision, final = history(core, path, repo, ref, assets, snapshots=snapshots)
        correction = core._sibling_module("orch_review_correction")
        options = correction.policy(core, a, root, assets, options)
        budget = ordinary_budget(core, rounds, options)
        core._sibling_module("orch_identity_shadow_router").observe_decision(
            core, "cap_decide", active_allow=bool(decision or budget.capped),
            path=path, repo=repo, ref=ref, repo_dir=root,
        )
        ref = recorded_ref(rounds, decision, ref)
        count = budget.count
        if not decision and not budget.capped:
            core._action(_resume_regular_review(core, a, root, repo, ref, count, options["max_rounds"]))
            return 3
        if not a.close_and_redesign and decision.get("decision") in (None, "final-review"):
            if correction.enabled(options):
                if not a.base or not a.head:
                    core._action("run " + cap_command(core, a, ref, repo, root) + ' --base "$REVIEW_BASE" --head "$PR_HEAD" with the current PR range')
                    return 3
                cycle = correction.replay_cycle(core, a, root, repo, ref, rounds, snapshots, options)
                decision, final = cycle.slot, _closed_round(rounds) or cycle.final
                if cycle.changed:
                    core._append_ledger(path, dict(decision, ts=now.isoformat(timespec="seconds")))
                if not final:
                    core._action(correction.pending(core, a, root, repo, ref, cycle._replace(changed=False)))
                    return 0
            elif decision.get("cap_v1"):
                core._action(correction.DISABLED)
                return 3
        if not a.close_and_redesign and final.get("cap_decision") == "land" and a.head and a.head != final["head"]:
            base = a.base or final["base"]
            hold = core._sibling_module("orch_cap_update").patch_hold(core, a, root, repo, ref, final, base, a.head)
            core._action(hold or updated_range_action(core, a, root, repo, ref, final, base, a.head))
            return 3
        if (a.close_and_redesign and decision.get("decision") != "close-and-redesign"
                and (decision or options["on_cap"] != "ask")):
            inherited = {"ref_identity": core._refs.inherited_ref(core, decision)} if decision else {}
            decision = {**inherited, "event": "review-cap", "repo": repo, "ref": ref, "decision": "close-and-redesign",
                        "ts": now.isoformat(timespec="seconds")}
            core._append_ledger(path, decision)
        pin = not decision and options["on_cap"] == "final-review"
        correct = (decision.get("decision") == "final-review" and not decision.get("worker_run")
                   and not final and (a.base or a.head))
        if pin or correct:
            current = core._sibling_module("orch_cap_update").pin_range(core, a, root, repo, ref, assets, decision)
            if not current:
                return 3
            if correct and current != _reviewed_range(decision):
                decision = dict(decision, base=current[0], head=current[1], ref_identity=core._refs.inherited_ref(core, decision))
                core._append_ledger(path, decision)
        if not decision:
            decision = {"event": "review-cap", "repo": repo, "ref": ref, "decision": options["on_cap"],
                        "ts": now.isoformat(timespec="seconds")}
            if decision["decision"] == "final-review":
                decision.update(base=current[0], head=current[1], cycle=uuid4().hex)
            core._append_ledger(path, decision)
    report_cap_decision(core, a, root, repo, ref, path, assets, decision, final, options)
    return 0


def check_result(core, a, row, decision, final, root, retry):
    if (decision["decision"] != "final-review" or final or not core._runs.same(decision.get("worker_run"), row["run_id"])):
        raise ValueError("run " + cap_command(core, a, row["ref"], row["repo"], root))
    if ((row.get("base"), row.get("head")) != (decision["base"], decision["head"])
            or row.get("dirty") is not False or row.get("delta_from") or row.get("scope")):
        pinned = {**row, "base": decision["base"], "head": decision["head"], "delta_from": None}
        raise ValueError("record a clean-tree full review of the pinned range with " + retry(pinned, ()))
    if not core._review_ranges._identified_review_run(core, row):
        raise ValueError("record the pinned reviewer identity and evidence with " + retry(row, ()))
    finding_classes = row.get("finding_classes") or {}
    result = row["result"]
    blocking = result == "regression" or any(kind in finding_classes for kind in FINAL_BLOCKING)
    if result != "clean" and not blocking and not finding_classes:
        raise ValueError("classify the final review findings using --finding-class and rerun with the same --run-id")
    row["cap_decision"] = "close-and-redesign" if blocking else "land"


def validate_new_round(core, path, row, assets, command_args, repo_dir, retry, names, aliases, options):
    snapshots = []
    rounds, decision, final = history(core, path, row["repo"], row["ref"], assets, snapshots=snapshots)
    correction = core._sibling_module("orch_review_correction")
    options = correction.policy(core, command_args, repo_dir, assets, options, target=getattr(command_args, "_review_target", None))
    budget = ordinary_budget(core, rounds, options)
    core._sibling_module("orch_identity_shadow_router").observe_decision(
        core, "validate_new_round",
        active_allow=(bool(decision) or not budget.capped),
        path=path, repo=row["repo"], ref=row["ref"], repo_dir=repo_dir,
    )
    projection = core._sibling_module("orch_identity_shadow_router").ensure_bundle(core, reader="cap", path=path, repo=row["repo"])
    adjacent = projection and projection.count_view.dedup_slots
    earlier = [] if adjacent and adjacent[-1].unresolved else rounds
    if correction.enabled(options) and not decision and not budget.capped:
        if budget.count + 1 >= options["max_rounds"]:
            correction.coordinates(core, command_args, repo_dir, row["repo"], row["ref"])
    carb = core._sibling_module("orch_review_carb")
    if decision or not budget.capped:
        record_patch(core, repo_dir, row, earlier, command_args, retry, ordinary=not decision, options=options)
        carb.annotate_round(core, repo_dir, row, earlier, options, args=command_args, ordinary=not decision)
        carb.check_divergence(core, row, earlier, options)
    elif carb.annotate_round(core, repo_dir, dict(row), earlier, options, args=command_args, ordinary=True).get("hygiene_delta"):
        record_patch(core, repo_dir, row, earlier, command_args, retry, ordinary=True, options=options)
        carb.annotate_round(core, repo_dir, row, earlier, options, args=command_args, ordinary=True)
        return rounds, decision, final
    if not decision:
        if budget.capped:
            ref = recorded_ref(rounds, decision, row["ref"])
            raise ValueError(cap_action(core, command_args, ref, row["repo"], options, command_args.repo_dir))
        return rounds, decision, final
    core._sibling_module("orch_cap_update").require_coordinates(core, command_args, row, retry)
    cycle = None
    if decision.get("decision") == "final-review":
        if correction.enabled(options):
            cycle = correction.replay_cycle(core, command_args, repo_dir, row["repo"], row["ref"], rounds, snapshots, options)
            decision, final = cycle.slot, cycle.final
            if not final:
                correction.validate(core, command_args, path, repo_dir, assets, options, row, cycle)
        elif decision.get("cap_v1"):
            raise ValueError(correction.DISABLED)
    final = _closed_round(rounds) or final
    if decision.get("decision") != "close-and-redesign" and final.get("cap_decision") == "land":
        check_cap_rebase(core, command_args, row, final, rounds, repo_dir)
        if not selected_review(core, path, aliases, row, final, repo_dir, command_args, assets, options,
                               allow_close=(row.get("cap_decision") == "close-and-redesign")):
            raise ValueError(updated_range_action(core, command_args, repo_dir, row["repo"], row["ref"],
                                                  final, row["base"], row["head"]))
    else:
        check_result(core, command_args, row, decision, final, repo_dir, retry)
        if cycle:
            correction.accept_verdict(core, cycle, row, options)
            row.update(cap_cycle=decision["cycle"], cap_selection=decision.get("selection"))
    if core._runs.key(row["run_id"]) in core._review_author_runs(path, row["ref"], names, aliases, strict=True,
                                                 key=lambda label: cap_ref_key(core, label),
                                                 roles=("implementer", "orchestrator")):
        command = cap_command(core, command_args, row["ref"], row["repo"], repo_dir)
        raise ValueError(f"run {command} and record the independent reviewer run")
    return rounds, decision, final


def report_recorded_cap(core, a, root, repo, ref, path, assets, n, recorded, options, snapshot):
    rounds, decision, _ = snapshot
    # An amendment can add evidence such as --report to a round in the pre-write snapshot.
    if any(core._runs.same(row.get("run_id"), recorded["run_id"]) for row in rounds):
        rounds = [recorded if core._runs.same(row.get("run_id"), recorded["run_id"]) else row for row in rounds]
    else:
        rounds = [*rounds, recorded]
    number = next((count for count, row in numbered_rounds(rounds, options)
                   if core._runs.same(row.get("run_id"), recorded["run_id"])), n)
    bundle = core._sibling_module("orch_identity_shadow_router").ensure_bundle(core, reader="cap", path=path, repo=repo)
    if bundle:
        counted = bundle.count_view
        if not any(core._runs.same(slot.latest_entry.run_id, recorded["run_id"]) for slot in counted.dedup_slots):
            if counted.unresolved_slot_digests and not recorded.get("cap_decision"):
                number = max(number, counted.lower_display_count + 1)
    if not recorded.get("cap_decision"):
        return number, False
    if cap_rebase_receipt(recorded):
        if not recorded.get("finding_classes"):
            core._action("review complete")
            return number, True
    else:
        print(f"round: {number + 1}/{options['max_rounds']} for {ref} (final review)")
    if bundle and any(it.reason_code == "verified_transfer" for it in bundle.snapshot.same_items):
        ref = bundle.snapshot.request.raw_ref
    report_cap_decision(core, a, root, repo, ref, path, assets, decision, recorded, options, rounds=rounds)
    return number, True


def cap_rebase_receipt(row):
    return row.get("cap_decision") == "land" and (row.get("scope") == "range-diff" or row.get("full_rebase") is True)


def record_patch(core, root, row, earlier, args, retry, *, ordinary, options):
    if row.get("dirty") is not False or not row.get("base") or not row.get("head"):
        return
    evidence = {}
    patch = core._review_patch_id(root, row["base"], row["head"], verified=True, evidence=evidence)
    if patch:
        row["patch_id"] = patch[0].decode("ascii") + ":" + patch[1].hex()
    if not ordinary:
        return
    row["charge_v1"] = 1
    if not patch:
        row["version_diff"] = evidence.get("diff", "unreadable")
        row["budget_key"] = f"range:{row['base']}..{row['head']}"
    target = getattr(args, "_review_target", None)
    bridge = core._sibling_module("orch_gate_version_io")
    observation = bridge.VersionObservation(core, root, row["ref"], target)
    prior = next((r for r in reversed(earlier) if not r.get("cap_decision")), {})
    observation.load_objects(row, prior)
    new = observation.current(row, args._coordinates, getattr(args, "_snapshot_tip", None))
    if isinstance(new, observation.v.Unavailable):
        raise ValueError(f"missing {new.missing} for {' '.join(new.endpoints)}; {new.recovery}; retry {retry(row, ())}")
    if new.target:
        row["version_target"] = [new.target.ref, new.target.tip, new.target.remote]
    if new.source.kind == "snapshot":
        row["version_source"] = new.source.kind
    if new.supplied != row["base"]:
        row["supplied_base"] = new.supplied
    key = prior.get("patch_id") or prior.get("budget_key")
    if not (key and prior.get("base") and prior.get("head")):
        return
    result = observation.compare(prior, new, allow_rewrite=True, allow_union_conflict=True)
    if result.error:
        if options.get("round_counting") == "review":
            return
        error = result.error
        raise ValueError(f"missing {error.missing} for {' '.join(error.endpoints)}; {error.recovery}; retry {retry(row, ())}")
    if result.kind != "patch-changed":
        row["charge_v1"] = 0
        row["preserved_from"] = key


def numbered_rounds(rows, options):
    """Keep every receipt in ledger order, independently of its cap contribution."""
    previous = None
    count = 0
    for row in rows:
        if not row.get("cap_decision"):
            patch = row.get("patch_id") or row.get("budget_key")
            if not isinstance(patch, str) or not patch:
                patch = None
            hygiene = row.get("hygiene_delta") is True and row.get("charge_v1") == 0
            if not hygiene and (options.get("round_counting") == "review" or row.get("charge_v1") == 1 or not previous or not patch
                                or (patch != previous and row.get("preserved_from") != previous)):
                count += 1
            if not hygiene:
                previous = patch
        yield count, row


def ordinary_budget(core, rounds, options):
    """Apply the pure budget rule to the history admitted by Scope."""
    import sys
    sys.modules.setdefault("orch_gate_contract", core._sibling_module("orch_gate_contract"))
    rule = core._sibling_module("orch_gate_rule_budget")
    answer = rule.evaluate_budget(rule.c.Spend(ordinary_rounds(rounds, options), options["max_rounds"]))
    if not isinstance(answer, rule.c.Budget):
        raise ValueError("repair Review-options.max_rounds and retry")
    return answer


def ordinary_rounds(rows, options=None):
    return max((count for count, _ in numbered_rounds(rows, options or {})), default=0)


def _reviewed_range(row):
    return row.get("base"), row.get("head")


def selected_review(core, path, aliases, row, final, root, a, assets, options, *, required=None, allow_close=False):
    """Require a fresh selection and bound worker between the final and updated reviews."""
    allowed = row.get("cap_decision") == "close-and-redesign" if allow_close else (
        row.get("cap_decision") == "land" and core._review_outcome(row, 1, options) == "clean"
    )
    if (not allowed
            or row.get("dirty") is not False or row.get("delta_from") or core._has_range_diff(row)
            or not core._review_ranges._identified_review_run(core, row)):
        return False
    update = core._sibling_module("orch_cap_update")
    authors, primary = update.authors(core, root, path, row["repo"], row["ref"], aliases, final, *_reviewed_range(row), a=a, include_rebases=True)
    if core._runs.key(row["run_id"]) in core._review_author_runs(path, row["ref"], {row["repo"]}, aliases, strict=True,
                                                 key=lambda label: cap_ref_key(core, label),
                                                 roles=("implementer", "orchestrator")):
        return False
    catalog = core.load_catalog_with_local(core._opt_str(a, "catalog") or core.DEF_CATALOG,
                                           core._opt_str(a, "assets") or core.def_assets())
    resolve = core._catalog_model_resolver(catalog)
    reviewer, _ = resolve(row["model"])
    implementer = row.get("implementer")
    if (not reviewer or not isinstance(implementer, str) or not isinstance(primary, str)
            or not (author := resolve(implementer)[0]) or author != resolve(primary)[0]):
        return False
    receipts = {}
    started = bound = False
    target = core._refs.comparison_target(core, row)
    key = cap_ref_key(core, row["ref"])
    for _, entry in core._sibling_module("orch_selection_history").ranking_rows(core, path, strict=True):
        if not core._refs.shadow_match(entry, core._repo_identity.matches_row(core, entry, {row["repo"]}, aliases)
                                       and cap_ref_key(core, entry.get("ref")) == key,
                                       "selected-review", row["repo"], aliases=aliases, target=target):
            continue
        event, run = entry.get("event"), entry.get("run_id")
        if event == "review-round":
            if core._runs.same(run, row["run_id"]):
                break
            if core._runs.same(run, final["run_id"]):
                started = True
        if not started or entry.get("role") != "reviewer" or _reviewed_range(entry) != _reviewed_range(row):
            continue
        if event == "select-receipt":
            receipts[run] = entry.get("rung")
        if event == "select" and entry.get("worker_run") and not core._runs.same(entry["worker_run"], row["run_id"]):
            return False
        if (event == "select" and core._runs.same(entry.get("worker_run"), row["run_id"])
                and receipts.get(run) and receipts[run] == entry.get("requested")
                and all(entry.get(k) == row.get(k) for k in ("provider", "effort"))
                and isinstance(model := entry.get("model"), str) and resolve(model)[0] == reviewer):
            bound = entry
            break
    if not bound:
        return False
    if required is None:
        required = bool(options["cross_family_high_risk"]) and bound.get("risk") == "high"
        families = set(bound.get("review_families", ()))
        if isinstance(bound.get("usable_review_families"), list):
            usable_families = set(bound["usable_review_families"])
        elif (offers := core._review_discovery(a)) is not None:
            floor = core._author_reviewer_floor(catalog, assets, author["id"],
                                                 risk=bound.get("risk") or "high", complexity=bound.get("complexity"))
            usable_families = core._review_families(
                core._usable_review_models(catalog, assets, offers, core.get_now(core._opt_str(a, "now")), floor=floor),
            )
        else:
            usable_families = None
    else:
        offers = core._review_discovery(a)
        families = core._review_families(core._exposed_review_models(catalog, assets, offers))
        floor = core._author_reviewer_floor(
            catalog, assets, author["id"],
            risk="high" if required else (bound.get("risk") or core._opt_str(a, "risk") or "low"),
            complexity=bound.get("complexity"),
        )
        usable_families = core._review_families(
            core._usable_review_models(catalog, assets, offers, core.get_now(core._opt_str(a, "now")), floor=floor),
        )
    policy = a._review_target.policy if final.get("cap_cycle") else core._project_options(root)
    ids, blocked = update.exclusions(core, catalog, authors, required, options, policy, families, usable_families=usable_families)
    ok = reviewer["id"] not in ids and core.review_family(reviewer) not in blocked
    core._sibling_module("orch_identity_shadow_router").observe_decision(
        core, "selected-review", active_allow=ok, path=path, repo=row["repo"], ref=row["ref"], repo_dir=root,
    )
    return ok


def check_cap_rebase(core, a, row, final, rounds, root):
    ref, repo = row["ref"], row["repo"]
    base, head = _reviewed_range(row)
    update = core._sibling_module("orch_cap_update")
    if hold := update.patch_hold(core, a, root, repo, ref, final, base, head):
        raise ValueError(hold)
    if (base and head and base != final["base"] and head != final["head"] and base != head
            and not core._has_range_diff(row) and not row.get("delta_from") and row.get("dirty") is False
            and core._review_ranges._identified_review_run(core, row)
            and all(not core._runs.same(prior.get("run_id"), row["run_id"]) for prior in rounds)
            and core._landing_preflight._landing_merge_base(core, root, base, head) == base):
        decision = "close-and-redesign" if update.blocking_rebase(row, FINAL_BLOCKING) else "land"
        row.update(full_rebase=True, cap_decision=decision)
        return
    if base and head and head != final["head"] and base != final["base"]:
        raise ValueError(updated_range_action(core, a, root, repo, ref, final, base, head))
    raise ValueError("run " + close_cap_command(core, a, ref, repo, root))


def _accepted_update(core, a, preflight, policy, rounds, final, base, head):
    ref = policy.ref if preflight.item is not None else core._ledger_ref_key(policy.ref)
    for row in reversed(rounds):
        if (row.get("full_rebase") is not True or row.get("cap_decision") != "land"
                or _reviewed_range(row) != (base, head)
                or not core._refs.shadow_match(row, (row["ref"] if preflight.item else core._ledger_ref_key(row["ref"])) == ref,
                                               "cap-update", policy.repo, aliases=policy.aliases)
                or not selected_review(core, policy.ledger_path, policy.aliases, row, final, preflight.repo_dir,
                                       a, policy.assets, policy.options, required=policy.required)):
            continue
        catalog = core._range_diff_catalog(preflight.catalog_path, preflight.assets_path)
        author = core.resolve_implementer(catalog, row["implementer"])
        if not author:
            raise ValueError(f"restore model {row['implementer']!r} in the catalog and run orch.py check")
        review_policy = core._sibling_module("orch_review_policy")
        offers = core._review_discovery(a)
        families = core._review_families(core._exposed_review_models(catalog, policy.assets, offers))
        floor = core._sibling_module("orch_selection_receipts").reviewer_floor(
            core, catalog, policy.assets, author["id"],
            risk="high" if policy.required else (core._opt_str(a, "risk") or "low"),
            path=policy.ledger_path, repo=policy.repo, ref=policy.ref, aliases=policy.aliases,
            base=base, head=head, names=policy.names, legacy=preflight.item is None, ref_key=cap_ref_key,
        )
        usable_families = core._review_families(core._usable_review_models(catalog, policy.assets, offers, policy.now, floor=floor))
        explicit = review_policy.explicit_cross_family(core, policy.parsed)
        same = review_policy.same_family_allowed(
            policy.required, policy.options, explicit, families, core.review_family(author), usable_families=usable_families)
        if core._qualifying_review([row], [row], catalog, {"model": author["id"]}, core.review_family(author),
                                   same_family_range=(base, head) if same else None):
            core._sibling_module("orch_identity_shadow_router").observe_decision(
                core, "cap-update", active_allow=True, path=policy.ledger_path, repo=policy.repo, ref=policy.ref,
                repo_dir=preflight.repo_dir,
            )
            return row
    core._sibling_module("orch_identity_shadow_router").observe_decision(
        core, "cap-update", active_allow=False, path=policy.ledger_path, repo=policy.repo, ref=policy.ref,
        repo_dir=preflight.repo_dir,
    )
    return None


def landing_recovery(core, a, preflight, policy, entries):
    snapshots = []
    rounds, decision, final = history(core, policy.ledger_path, policy.repo, policy.ref, policy.assets, entries, snapshots=snapshots)
    router = core._sibling_module("orch_identity_shadow_router")
    budget = ordinary_budget(core, rounds, policy.options)
    router.observe_decision(
        core, "landing_recovery",
        active_allow=(not decision and not budget.capped),
        path=policy.ledger_path, repo=policy.repo, ref=policy.ref, repo_dir=preflight.repo_dir,
    )
    limit = policy.options["max_rounds"]
    if not decision and not budget.capped:
        return None, None, None
    gate = preflight.gate

    def hold_cap(reason, action, *, record=True):
        detail = f"reason={reason} rounds={budget.count}/{limit}"
        return gate.hold("review-cap", action, record=record, detail=detail), None, None

    ref = recorded_ref(rounds, decision, policy.ref)
    root, repo = preflight.repo_dir, policy.repo
    pending = cap_action(core, a, ref, repo, policy.options, root, decision.get("decision"))
    correction = core._sibling_module("orch_review_correction")
    if decision.get("decision") in (None, "final-review") and correction.enabled(policy.options):
        try:
            cycle = correction.replay_cycle(core, a, root, repo, ref, rounds, snapshots, policy.options, propose=bool(decision))
            decision, final = cycle.slot, cycle.final
            if final and decision.get("cap_v1") and final.get("cap_decision") == "land":
                correction.validate(core, a, policy.ledger_path, root, policy.assets, policy.options, final, cycle, landing=True)
            if decision and not final:
                pending = correction.pending(core, a, root, repo, ref, cycle)
                return hold_cap("post-cap-correction-pending", f"hold landing; {pending}", record=False)
            if not decision:
                pending = "run " + cap_command(core, a, ref, repo, root, "--base", a.base, "--head", a.head)
        except ValueError as exc:
            return hold_cap("post-cap-correction-invalid", f"hold landing; {exc}", record=False)
    elif decision.get("cap_v1"):
        return hold_cap("post-cap-correction-disabled", correction.DISABLED, record=False)
    elif not final and decision.get("decision") == "final-review":
        pending = core._sibling_module("orch_cap_update").recover_pin(core, a, root, repo, ref, decision, pending)
    if decision.get("decision") in ("ask", "close-and-redesign") or (decision and not final):
        reason = {"ask": "post-cap-policy-hold", "close-and-redesign": "close-and-redesign"}.get(
            decision.get("decision"), "cap-reached-final-review-needed",
        )
        return hold_cap(reason, f"hold landing; {pending}")
    if not final:
        last = next((row for n, row in reversed(list(numbered_rounds(rounds, policy.options)))
                     if n == limit and not row.get("cap_decision")), {})
        observed = (core._review_commit(root, a.base or ""), core._review_commit(root, a.head or ""))
        if last.get("candidate_sha256") and all(observed):
            last, = core._sibling_module("orch_review_candidate").bind_candidate(core, root, [last], *observed)
        elif last.get("candidate_manifest_sha256") and all(observed):
            last, = core._sibling_module("orch_review_manifest").bind_manifest(core, root, [last], *observed)
        run = core._runs.key(last.get("run_id"))
        if (decision or budget.count != limit or not run or last.get("result") != "clean"
                or last.get("dirty") is not False
                or core._sibling_module("orch_review_carb").delta_blocks_cap_landing(core, last, rounds, observed)
                or core._has_range_diff(last) or not all(observed) or _reviewed_range(last) != observed):
            projection = router.ensure_bundle(core, reader="landing_rows")
            if (projection and not core._opt_bool(a, "plan") and core._suspicious_repo(core._repo_key(root))
                    and not any(it.entry.cap_decision for it in projection.snapshot.candidates)):
                gate.last_reason = "review-evidence"
                core._action(f"hold landing; {pending}")
                return 3, None, None
            reason = ("cap-reached-final-review-needed" if policy.options.get("on_cap", "final-review") == "final-review"
                      else "cap-decision-needed")
            return hold_cap(reason, f"hold landing; {pending}")
        a._limit_run = run
        return None, pending, None
    if final["cap_decision"] != "land" or _closed_round(rounds):
        close = close_cap_command(core, a, ref, repo, root)
        return hold_cap("final-review-failed", f"hold landing; run {close}")
    head = core._review_commit(root, core._opt_str(a, "head") or "")
    base = core._review_commit(root, core._opt_str(a, "base")) or preflight.local_tip
    if not head:
        retry = core._land_check_command(a, *(("--plan",) if a.plan else ()), omit=("head",))
        return hold_cap("post-cap-head-missing", f'hold landing; run {retry} --head "$REVIEW_HEAD" with the current PR SHA')
    if preflight.target_tip:
        base = core._landing_preflight._landing_merge_base(core, root, preflight.target_tip, head)
        if not base:
            command = core.shlex.join(("git", "-C", root, "fetch", "--all"))
            return hold_cap("post-cap-merge-base-unavailable", f"hold landing; run {command} and restore a unique merge base")
    if base and (base, head) != _reviewed_range(final):
        try:
            update = core._sibling_module("orch_cap_update")
            if blocked := update.patch_hold_detail(core, a, root, repo, ref, final, base, head):
                reason, action = blocked
                return hold_cap(reason, f"hold landing; {action}")
            verified = _accepted_update(core, a, preflight, policy, rounds, final, base, head)
            if verified:
                a.base = base
                a.cap_source = _reviewed_range(final)
                return None, None, verified
            action = updated_range_action(core, a, root, repo, policy.ref, final, base, head, required=policy.required)
        except (OSError, ValueError) as exc:
            action = (str(exc) if isinstance(exc, ValueError) else
                      "restore ledger and catalog access, then run " + core._land_check_command(a))
            return hold_cap("post-cap-update-blocked", f"hold landing; {action}")
        return hold_cap("post-cap-base-update", f"hold landing; {action}")
    return None, None, final
