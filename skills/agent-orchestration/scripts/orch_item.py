"""Plan item commands and update reporting."""

from functools import partial
import json
import os
import re


def _item_owner_action(core, a, plan, options, decision="none", *, owner=None):
    if not plan.get("items_written") or core._owning_thread(plan, {}, options["thread_id_max_chars"]):
        return decision
    if a is not None:
        owner = core._opt_str(a, "owner_thread") or core._harness_thread_id(options["thread_id_max_chars"])
    value = owner if core._thread_id(owner, options["thread_id_max_chars"]) else "<owning-thread-id>"
    action = f"add Owner thread: {value} as the first field under Current state in {core._shown(os.path.basename(plan['path']))}"
    return action if decision == "none" or decision.startswith("none;") else f"{action}; then {decision}"


def _needs_decision(core, row, options):
    return row.get("needs") or core._state_kind(row.get("state", ""), options) == "needs-owner"


def _relay_state(state, blocked=False):
    return " ".join((state if blocked else state.partition(":")[0]).casefold().split())


def _item_update_fields(core, a, mode, options):
    changes = core._item_changes(a, options["thread_id_max_chars"])
    has_selection = core._opt_str(a, "selection") is not None or a.expected is not None
    if (has_selection or a.observed is not None or a.pay_per_use_approved or core._dispatch_flags(a)) and (
        not a.dispatch or not a.thread or not has_selection
    ):
        raise ValueError("use --selection or --expected and any observation with item --dispatch STEP --thread ID")
    retired = 0
    report = None
    if a.relayed_from is not None:
        if (mode or a.json or a.dispatch or a.complete_event or
                not core._thread_id(a.relayed_from, options["thread_id_max_chars"])):
            raise ValueError("pass --from with a valid child thread for a regular item update")
    if a.source is not None and (mode or not core._thread_id(a.source, options["thread_id_max_chars"])):
        raise ValueError("pass --source with the conversation ID for a regular item update")
    if a.failure_class is not None:
        if a.relayed_from is None:
            raise ValueError("pass --from with --failure-class")
        changes["failure_class"] = "" if a.failure_class == "none" else a.failure_class
    if a.owner_thread is not None and not core._thread_id(a.owner_thread, options["thread_id_max_chars"]):
        raise ValueError("pass a valid owning conversation ID with --owner-thread")
    if a.worker_run is not None and (not a.dispatch or not a.thread_harness
                                     or not core._runs.key(a.worker_run)):
        raise ValueError("pass --worker-run with --dispatch, --thread and --thread-harness")
    if a.abandon_dispatch and (a.dispatch is None or changes):
        raise ValueError("pass --dispatch STEP --abandon-dispatch after confirming no child was created")
    if mode and (changes or a.new or a.json or a.dispatch is not None or a.complete_event is not None):
        raise ValueError("pass item fields and --json to item <plan> <id-or-title>")
    return changes, retired, report


def _print_by_ref_lookup(core, a, path, ref, options):
    queries = core._sibling_module("orch_plan_queries")
    plan = core._read_plan(path)
    if not plan["span"]:
        raise ValueError("use a plan with a Current state section")
    queries.validate_item_markers(plan)
    rows = core._item_rows(plan)
    matches = queries.lookup_items_by_ref(rows, ref)
    if a.json:
        normalized = queries.normalize_plan_ref(ref)
        print(json.dumps({
            "plan": path,
            "ref": ref,
            "normalized": normalized[3] if normalized else None,
            "matches": [
                {
                    "id": row["id"],
                    "title": row["title"],
                    "state": row["state"],
                    "ref": row.get("ref", ""),
                    "matched_ref": row["matched_ref"],
                    "after": row.get("after", []),
                    "threads": row.get("threads", []),
                }
                for row in matches
            ],
        }, ensure_ascii=False))
        return 0
    if not matches:
        print(f"lookup: 0 matches for {core._shown(ref, 60)}")
        core._action("none")
        return 0
    for row in core._capped(matches):
        print(f"match: {core._shown(row['id'], 60)} [{core._shown(row['state'], 30)}] "
              f"{core._handoff_text(row['title'])} ({core._shown(row.get('ref', ''), 60)})")
    core._action("none")
    return 0


def _write_plan_item_change(core, path, plan, row, rows, changes, options, assets, now):
    queries = core._sibling_module("orch_plan_queries")
    state_mode = queries.plans_state_mode(core, assets)
    stamp = now.isoformat(timespec="seconds")
    if state_mode == "structured":
        supported = {"state", "note", "ref", "after", "owner", "updated"}
        item_changes = dict(row.get("changes") or changes)
        if row.get("line") is not None and set(item_changes).issubset(supported):
            item_changes["updated"] = stamp
            queries.structured_plan_update(path, row["id"], item_changes, int(now.timestamp() * 1000))
            plan["items_written"] = True
            return
        raise ValueError(
            f"structured plan mode does not support this mutation directly; "
            f"run plan sync --file {path} --rollback first"
        )
    if queries.catalog_db_exists(path):
        queries.enter_markdown_rollback(path)
    with queries.cas_lock(path):
        core._write_items(plan, rows, now, options=options)


def _apply_by_ref_update(core, a, path, by_ref, changes, options, assets, policy, ap, now):
    queries = core._sibling_module("orch_plan_queries")
    os.stat(path)
    with core._file_lock(path + ".items.lock"):
        plan = core._read_plan(path, strict=True)
        if not plan["span"] or plan["closed"]:
            raise ValueError("use an open plan with a Current state section")
        queries.validate_item_markers(plan)
        rows = core._item_rows(plan)
        matches = queries.lookup_items_by_ref(rows, by_ref)
        if not matches:
            raise ValueError(f"no item matching ref {core._shown(by_ref, 60)}")
        if len(matches) > 1:
            ids = ", ".join(m["id"] for m in matches)
            raise ValueError(
                f"ref {core._shown(by_ref, 60)} matches multiple items ({ids}); "
                "qualify owner/repo#N or use an explicit item ID"
            )
        target_id = matches[0]["id"]
        row = core._apply_item(
            plan, target_id, changes, options, new=False,
            replace_thread=a.replace_thread, thread_harness=a.thread_harness,
        )
        advisory = _blocked_item_advisory(core, a, plan, row, options, assets, ap, now)
        decisions = core._item_decisions(row) if a.json else []
        _record_question_revision(core, a, row, changes, options, now)
        _write_plan_item_change(core, path, plan, row, rows, changes, options, assets, now)
        retired = (core._retire_item_dispatches(path, {row["id"]})
                   if "state" in changes and core._state_kind(changes["state"], options) == "done"
                   else 0)
    advisory = _item_retro_advisory(core, a, changes, options, row, assets, plan, policy, ap, now, advisory)
    return _print_item_update(core, a, path, row=row, changes=changes, options=options, plan=plan, ap=ap,
                              report=None, decisions=decisions, retired=retired, advisory=advisory)


def _run_ready_mode(core, a, plan, options, assets):
    queries = core._sibling_module("orch_plan_queries")
    queries.validate_item_markers(plan)
    dispatch = core._sibling_module("orch_item_dispatch")
    receipts = core._dispatch_receipts(plan["path"])
    pending = [(key, record) for key, record in dispatch._pending_dispatch(core, receipts, plan, options)
               if record["item"] not in a.skip]
    ready = dispatch._ready_items(core, plan, options, receipts, a.skip)
    rows = core._item_rows(plan)
    ready = queries.critical_path_order(rows, ready, options, core._state_kind)
    overlap_mode = queries.plans_overlap_mode(core, assets)
    overlaps = () if overlap_mode == "off" else queries.open_item_overlaps(rows, options, core._state_kind)
    lines = [f"reconcile: {core._shown(record['item'], 60)} --dispatch {core._shown(record['step'], 80)} request {key}"
             for key, record in pending]
    lines.extend(f"ready: {core._shown(row['id'], 60)} {core._handoff_text(row['title'])}" for row in ready)
    for ref_key, item_ids in overlaps:
        lines.append(f"overlap ({overlap_mode}): {core._shown(ref_key, 60)} shared by {', '.join(item_ids)}")
    for line in core._capped(lines):
        print(line)
    if overlaps and overlap_mode == "hold":
        decisions = ["resolve overlapping refs or set preferences.plans.overlap to advisory"]
    else:
        decisions = (["reconcile the listed dispatch requests"] if pending else []) + (
            ["select and prepare the next step for each listed ready item"] if ready else [])
    if len(lines) > core.CAP and not core._FULL:
        decisions.append("rerun with --full for remaining items")
    decision = "; then ".join([*core.plan_holds(plan), *decisions]) or "none"
    core._action(_item_owner_action(core, a, plan, options, decision))
    return 1 if (overlaps and overlap_mode == "hold") else 0


def _run_item_mode(core, a, mode, *, path, options, assets, policy, ap, now):
    if mode == "lifecycle":
        return core._apply_lifecycle(a, path, options, assets, policy, now)
    if mode == "handoff" and (a.multi_item or a.check_plan) and not core._check_managed_plan(a, path, ap, a.multi_item):
        return 1
    plan = core._read_plan(path)
    if not plan["span"] or plan["closed"]:
        raise ValueError("use an open plan with a Current state section")
    if mode == "sync":
        core._sync_items(a, plan, options, ap, now)
    elif mode == "ready":
        return _run_ready_mode(core, a, plan, options, assets)
    else:
        pending = core._pending_dispatch(core._dispatch_receipts(path), plan, options, a.only)
        if pending:
            key, record = pending[0]
            print(f"dispatch: {core._shown(record['item'], 60)} --dispatch {core._shown(record['step'], 80)}")
            core._plan_gate(a, "item-dispatch", path, record["item"], assets=assets,
                       repo=core._plan_repo(plan, options), now=now).hold("dispatch-reconcile")
            core._action(core._reconcile_dispatch(key))
        else:
            core._handoff(plan, options, a.only)
    return 0


def _dispatch_item_update(core, a, path, *, changes, options, now, assets, ap):
    if (not core.RUN_ID.fullmatch(a.dispatch) or a.new or a.json or a.replace_thread
            or set(changes) - {"state", "threads"}
            or (a.thread is None and a.state is not None)
            or (a.thread is not None and (len(a.thread) != 1 or not changes["threads"]))
            or (a.state is not None and core._state_kind(a.state, options) != "in-progress")):
        raise ValueError("use --dispatch STEP with an optional single --thread and in-progress --state")
    check, receipt, bind_selection = None, None, None
    harness = a.thread_harness or core._CURRENT_HARNESS
    ledger = os.path.expanduser(a.ledger or core.def_ledger(ap))
    if core._opt_str(a, "selection") is not None:
        if not harness:
            raise ValueError("pass the worker harness with --thread-harness")
        dispatch = core._sibling_module("orch_dispatch_check")
        check, receipt = dispatch._check_receipt_dispatch(
            core=core, a=a, ap=ap, assets=assets, now=now, path=ledger, ref=a.item, harness=harness, worker=a.thread[0],
        )
        if check[0] != "mismatch":
            a.thread_harness = harness
            a.worker_run = check[-1]["binding"]["run"]
            bind_selection = partial(_bind_item_selection, core, a, assets, ledger, receipt, a.item, now, check)
    elif a.expected is not None:
        check = core._check_dispatch(a=a, ap=ap, assets=assets, now=now, harness=harness, worker=a.thread[0], run=a.worker_run)
    os.stat(path)
    with core._file_lock(path + ".items.lock"):
        plan = core._read_plan(path, strict=True)
        if plan["closed"]:
            raise ValueError("use an open plan to dispatch an item")
        queries = core._sibling_module("orch_plan_queries")
        queries.validate_item_markers(plan)
        row = core._item_target(plan, a.item.strip())
        if (row is None or row["id"] != a.item or not core._ITEM_ID.fullmatch(row["id"])
                or not row["wide"] or "id" not in plan["layout"]["columns"]):
            raise ValueError("dispatch using an existing explicit item ID")
        if queries.plans_overlap_mode(core, assets) == "hold":
            for ref_key, item_ids in queries.open_item_overlaps(core._item_rows(plan), options, core._state_kind):
                if row["id"] in item_ids:
                    raise ValueError(
                        f"overlap (hold): {core._shown(ref_key, 60)} shared by {', '.join(item_ids)}; "
                        "resolve overlapping refs or set preferences.plans.overlap to advisory"
                    )
        if queries.plans_state_mode(core, assets) == "structured":
            raise ValueError(
                f"structured plan mode does not support --dispatch directly; "
                f"run plan sync --file {path} --rollback first"
            )
        if queries.catalog_db_exists(path):
            queries.enter_markdown_rollback(path)
        gate = core._plan_gate(a, "item-dispatch", path, row["id"], assets=assets,
                          repo=core._plan_repo(plan, options), now=now)
        with queries.cas_lock(path):
            decision = core._item_dispatch(a, plan, row, changes, options, now, gate, assets, ap,
                                           bind_selection=bind_selection)
    if check is not None:
        success = decision + " and verified" if check[0] == "ok" else decision
        rc, decision = core._dispatch_result(
            a=a, ap=ap, assets=assets, now=now, check=check, ref=row["id"],
            request=core._dispatch_key(plan, row, a.dispatch),
            repo=receipt["repo"] if receipt else core._plan_repo(plan, options), success=success,
        )
        core._action(decision if rc else _item_owner_action(core, a, plan, options, decision))
        return rc
    if a.thread and core._preference(assets, "dispatch.verify", "check") != "off":
        print("dispatch-check: unverified (selection missing)")
    core._action(_item_owner_action(core, a, plan, options, decision))
    return 0


def _bind_item_selection(core, a, assets, ledger, receipt, ref, now, check):
    receipts = core._sibling_module("orch_selection_receipts")
    try:
        core._sibling_module("orch_retro_reservations").bind_retro_dispatch(
            core, a, assets, ledger, receipt, ref, now, check,
            lambda companion: receipts.bind(core, ledger, receipt, ref, now, check, companion=companion),
        )
    except (OSError, UnicodeError):
        raise ValueError("restore ledger write access and rerun the same item --dispatch command with the same observation") from None


def _blocked_item_advisory(core, a, plan, row, options, assets, ap, now):
    changes = row["changes"]
    if not options["warn_blocked_without_friction"]:
        return None
    if a.needs_owner is None and core._state_kind(changes.get("state", ""), options) not in ("blocked", "needs-owner"):
        return None
    _, unblocks = core._plans_module._unblock_times(core, plan)
    aliases = core._repo_aliases(assets)
    forge_repo = core._plan_repo(plan, options)
    repo = core._log_repo(None, aliases, core._default_repo_dir(a.repo))
    repo = core._alias_repo(core._repo_key(forge_repo), aliases) if forge_repo else repo or "unknown"
    updated_ref = changes.get("ref", row.get("ref", ""))
    refs = {(repo, core._clean_ref(row["id"]))}
    default_forge_repo = forge_repo or f"local/{repo}"
    for linked in core._decision_keys(updated_ref, default_forge_repo, options):
        if isinstance(linked, tuple):
            name, number = linked
            linked_repo = core._alias_repo(core._repo_key(name), aliases)
            refs.update((linked_repo, core._clean_ref(value)) for value in (
                f"#{number}", f"PR-{number}", f"{name}#{number}", f"github.com/{name}#{number}",
                f"https://github.com/{name}/issues/{number}", f"https://github.com/{name}/pull/{number}",
            ))
        else:
            refs.update((repo, core._clean_ref(ref)) for ref in re.split(r"[,;]", linked) if ref.strip())
    refs.add((repo, core._ledger_ref_key(updated_ref)))
    since = core._ts({"ts": unblocks.get(row["id"])})
    for _, entry in core._ledger.backend(core.def_ledger(ap)).iter_entries():
        key = core._alias_repo(entry.get("repo"), aliases), core._ledger_ref_key(entry.get("ref"))
        if key[1] and key in refs and entry.get("event") in ("friction", "failure"):
            when = core._ts(entry)
            if when and (since is None or since <= when) and when <= now:
                return None
    repo_args = ("--repo", repo) if repo else ()
    command = core._orch_command(a, "log", "--event", "friction", "--ref", row["id"], *repo_args, preserve=("assets",))
    return (f"item {row['id']} is blocked/needs-owner with no friction logged; "
            f'run: {command} --note "${{FRICTION_NOTE:?set a one-line obstacle summary}}"; '
            "file repo or tool gaps separately")


def _print_item_update(core, a, path, *, row, changes, options, plan, ap, report, decisions, retired, advisory):
    state = changes.get("state", row["state"])
    written = row.get("changes", {})
    threads = core._after_ids(written["threads"]) if "threads" in written else row.get("threads", [])
    decision = "none"
    if core._state_kind(state, options) == "in-progress" and not threads:
        decision = "fill <id> and <harness> from the dispatch and run " + core._item_action(
            a, None, path, row["id"], "--thread=<id>", "--thread-harness=<harness>")
    if not a.json and ("state" in changes or "owner" in changes):
        updated = {**row, **written}
        owner = core._decision_owner(plan, options)
        targets = []
        if a.source and owner != a.source and core._OWNER_RE.fullmatch(updated["owner"]):
            if updated["owner"] != "no" or core._state_kind(state, options) == "needs-owner":
                targets.append((plan, updated, owner))
        if core._decision_keys(updated.get("ref", ""), core._plan_repo(plan, options), options):
            index = core._decision_rows(core._plans_dir(a, ap), options, plan)
            for other, candidate in core._decision_matches(index, plan, updated, options):
                if not other["closed"] and _needs_decision(core, candidate, options):
                    other_owner = core._decision_owner(other, options)
                    if other_owner != owner or (a.source and other_owner != a.source):
                        targets.append((other, candidate, other_owner))
        for other, candidate, thread in core._capped(targets):
            route = core._decide_action(a, other, candidate, "<owner answer>")
            prefix = f"decision route: {core._shown(thread, 65)} | " if thread else "decision route: "
            print(core._decision_command_line(prefix, route))
    if report is not None:
        decision = "report" if report else "silent"
    decision = _item_owner_action(core, a, plan, options, decision)
    if advisory and not a.json:
        print("advisory: " + advisory)
    if a.json:
        harnesses = (json.loads(written["thread_harnesses"] or "{}") if "thread_harnesses" in written
                     else row.get("thread_harnesses", {}))
        print(json.dumps({"id": row["id"], "title": row["title"], "state": state, "threads": threads,
                          **({"thread_harnesses": harnesses} if harnesses else {}),
                          **({"decisions": decisions} if decisions else {}),
                          **({"advisory": advisory} if advisory else {}),
                          "decision": "action: " + decision}, ensure_ascii=False))
        return 0
    if retired:
        print(f"note: retired {retired} pending dispatch receipt(s) for the closed item")
    print(f"item: {core._shown(row['id'], 40)} {core._shown(row['title'], 130)} -> {core._shown(state, 80)}")
    if decisions:
        print("owner decision: " + core._shown(decisions[-1]["text"], 135))
    core._action(decision)
    return 0


def _record_question_revision(core, a, row, changes, options, now):
    stamp = now.isoformat(timespec="microseconds")
    if a.needs_owner is not None and (row["owner"] != changes["owner"] or not row.get("asked_at")):
        row["changes"].update(asked_at=stamp, rejected_decisions="")
    elif "state" in changes:
        owner = core._OWNER_RE.fullmatch(changes.get("owner", row["owner"]))
        if (owner and owner[2] and core._state_kind(row["state"], options) == "done"
                and core._state_kind(changes["state"], options) != "done"):
            row["changes"]["asked_at"] = stamp


def item_cmd(core, a):
    core._begin(a)
    mode = a.plan if a.plan in ("sync", "handoff", "ready", "lifecycle") else None
    by_ref = getattr(a, "by_ref", None)
    if by_ref is None and (not a.item or ((a.apply or a.receipt) and mode != "sync") or (a.only is not None and mode != "handoff")
            or (bool(a.event_file or a.snapshot) != (mode == "lifecycle"))
            or ((a.multi_item or a.check_plan) and mode != "handoff") or (a.skip and mode != "ready")):
        core._action("pass a plan and item, or use item lifecycle <plan> with --event-file or --snapshot; see item --help")
        return 1
    ap = core._opt_str(a, "assets") or core.def_assets()
    assets, policy = core._assets_at(ap), core._project_options(a.repo)
    options = core._board_options(assets, policy)
    now = core.get_now(a.now)
    path = core._item_path(a, a.item if mode else a.plan, ap)
    advisory = None
    try:
        changes, retired, report = _item_update_fields(core, a, mode, options)
        if by_ref is not None:
            if mode or a.item or a.new or a.dispatch is not None or a.complete_event is not None:
                raise ValueError("use --by-ref with optional item update flags or --json, without positional item ID")
            if changes:
                return _apply_by_ref_update(core, a, path, by_ref, changes, options, assets, policy, ap, now)
            return _print_by_ref_lookup(core, a, path, by_ref, options)
        if mode:
            return _run_item_mode(core, a, mode, path=path, options=options, assets=assets, policy=policy,
                                  ap=ap, now=now)
        if not a.item.strip() or not a.item.isprintable():
            raise ValueError("give the item a single-line title or ID")
        if a.complete_event is not None:
            if (not core._runs.key(a.complete_event) or a.new or a.json or a.replace_thread
                    or a.dispatch is not None or a.thread_harness or set(changes) != {"threads", "state"}
                    or len(a.thread) != 1 or not changes["threads"] or not core._state_kind(changes["state"], options)):
                raise ValueError("use --complete-event RUN with one assigned --thread and a valid --state")
            os.stat(path)
            with core._file_lock(path + ".items.lock"):
                plan = core._read_plan(path, strict=True)
                if plan["closed"]:
                    core._action("none; plan closed")
                    return 0
                row = core._item_target(plan, a.item.strip())
                if row is None or row["id"] != a.item or not row["wide"]:
                    raise ValueError("complete using an existing item ID")
                queries = core._sibling_module("orch_plan_queries")
                if queries.plans_state_mode(core, assets) == "structured":
                    raise ValueError(
                        f"structured plan mode does not support --complete-event directly; "
                        f"run plan sync --file {path} --rollback first"
                    )
                if queries.catalog_db_exists(path):
                    queries.enter_markdown_rollback(path)
                with queries.cas_lock(path):
                    plan, receipts = core._item_completion(a, plan, row, changes["state"], options, now)
            retro = (_item_retro_advisory(core, a, changes, options, row, assets, plan, policy, ap, now, None)
                     if plan.get("items_written") else None)
            if retro:
                print("advisory: " + retro)
            if core._current_dispatch_worker(row, a.thread[0], receipts):
                core._print_lifecycle_report(a, core._completion_key(row["id"], a.thread[0], a.complete_event))
                core._advance_items(plan, options, receipts, a=a, completed={row["id"]}, report=True)
            else:
                core._advance_items(plan, options, receipts, a=a)
            return 0
        if a.dispatch is not None:
            return _dispatch_item_update(core, a, path, changes=changes, options=options, now=now, assets=assets, ap=ap)
        if a.json and not (changes or a.new):
            plan = core._read_plan(path)
            row = core._item_target(plan, a.item.strip())
            if row is None or not row["wide"]:
                raise ValueError("use a readable item row or pass --new to create it")
            decisions = core._item_decisions(row)
        else:
            os.stat(path)
            with core._file_lock(path + ".items.lock"):
                plan = core._read_plan(path, strict=True)
                if not plan["span"] or plan["closed"]:
                    raise ValueError("use an open plan with a Current state section")
                row = core._apply_item(plan, a.item.strip(), changes, options, new=a.new, replace_thread=a.replace_thread,
                                  thread_harness=a.thread_harness)
                advisory = _blocked_item_advisory(core, a, plan, row, options, assets, ap, now)
                decisions = core._item_decisions(row) if not changes or a.json else []
                _record_question_revision(core, a, row, changes, options, now)
                if a.relayed_from is not None:
                    mode = core._progress_mode(assets, policy)
                    state_changed = "state" in changes and (
                        _relay_state(changes["state"], core._state_kind(changes["state"], options) == "blocked") !=
                        _relay_state(row["state"], core._state_kind(row["state"], options) == "blocked") or
                        core._state_kind(changes["state"], options) != core._state_kind(row["state"], options))
                    changed = row["line"] is None or state_changed or any(
                        key in changes and changes[key] != row.get(key, "") for key in ("owner", "failure_class"))
                    report = mode == "always" or changed
                rows = core._item_rows(plan)
                if not rows:
                    rows = [row]
                if a.relayed_from is None or row["line"] is None or any(
                        value != row.get(key, "") for key, value in row["changes"].items()):
                    _write_plan_item_change(core, path, plan, row, rows, changes, options, assets, now)
                if "state" in changes and core._state_kind(changes["state"], options) == "done":
                    retired = core._retire_item_dispatches(path, {row["id"]})
    except (OSError, UnicodeError):
        core._action("use a readable plan file and grant write access for item updates")
        return 1
    except ValueError as exc:
        core._action(str(exc))
        return 1
    advisory = _item_retro_advisory(core, a, changes, options, row, assets, plan, policy, ap, now, advisory)
    return _print_item_update(core, a, path, row=row, changes=changes, options=options, plan=plan, ap=ap,
                              report=report, decisions=decisions, retired=retired, advisory=advisory)


def _item_retro_advisory(core, a, changes, options, row, assets, plan, policy, ap, now, advisory):
    if ("state" in changes and core._state_kind(changes["state"], options) == "done"
            and core._state_kind(row["state"], options) != "done"):
        projection = core._sibling_module("orch_gate_projection")
        decision = projection.DecisionProjection("done", (), (), (), projection.Action.DONE)

        def reminder(_decision):
            aliases = core._repo_aliases(assets)
            name = core._plan_repo(plan, options)
            repo = (core._alias_repo(core._repo_key(name), aliases) if name else
                    core._log_repo(None, aliases, core._default_repo_dir(a.repo)))
            return core._sibling_module("orch_retro").retro_advisory(
                core, a, assets, policy, core._opt_str(a, "ledger") or core.def_ledger(ap), repo, now, "advise_on_item_done")

        for line in projection.run_isolated_advisories(decision, reminder):
            advisory = "; ".join(filter(None, (advisory, line)))
    return advisory
