"""Render the existing review cap reports and recovery commands."""


def cap_command(core, a, ref, repo, root=None, *range_args):
    return core._orch_command(
        a, "review-round", "--cap", "--ref", ref, *(("--repo-name", repo) if repo else ()),
        *(("--repo-dir", root) if root else ()), *range_args, preserve=("assets", "catalog", "ledger"),
    )



def cap_action(core, a, ref, repo, options, root=None, decision=None):
    next_command = cap_command(core, a, ref, repo, root)
    if (decision or options["on_cap"]) == "ask":
        return f"run {next_command}, then report it to the user with the evidence"
    return f"run {next_command}"



def _redesign(core, a, path, assets, repo, ref, rounds=None):
    if rounds is None:
        rounds = core._sibling_module("orch_review_cap").redesign_rounds(core, path, assets, repo, ref)
    print(f"redesign evidence for {ref}:")
    for row in rounds:
        details = [row.get("run_id"), row.get("result"), row.get("report"), *(row.get("evidence") or [])]
        print("  " + " | ".join(core._shown(value, 200) for value in details if isinstance(value, str)))
    receipt = core._orch_command(a, "log", "--event", "friction", "--repo", repo, "--ref", ref,
                                 "--run-id", rounds[-1]["run_id"], preserve=("assets", "ledger")) if (
                                     rounds and rounds[-1].get("run_id")) else None
    action = "close or park the PR, keep the base behavior, and file a redesign issue with the round evidence"
    if receipt:
        action += f'; then run {receipt} --note "redesign: $REDESIGN_REF"'
    core._action(action)



def _land(core, a, root, repo, ref, row, options):
    command_line = core._orch_command(a, "land-check", "--repo", root, "--repo-name", repo, "--ref", ref,
                                      "--base", row["base"], "--head", row["head"], preserve=("assets", "catalog", "ledger"))
    counts = core._sibling_module("orch_review_adjudicate").projected(row, options) or {}
    accepted = counts.get("accepted-risk", 0) if "accepted-risk" in options["after_cap_nonblocking"] else 0
    followups = (
        core._sibling_module("orch_review_policy").followup_disposition(sum(counts.values()) - accepted, accepted, options) + ", then "
        if counts else ""
    )
    retry_ci = f'rerun the failing checks on {row["head"]}, then ' if row.get("red_ci") else ""
    core._action(f'{retry_ci}{followups}run {command_line} --risk "$REVIEW_RISK" and follow its landing action')



def report_cap_decision(core, a, root, repo, ref, path, assets, decision, final, options, *, rounds=None):
    outcome = "close-and-redesign" if decision["decision"] == "close-and-redesign" else (final.get("cap_decision") or decision["decision"])
    print(f"review cap: {ref}: {outcome}")
    if outcome == "land":
        _land(core, a, root, repo, ref, final, options)
    elif outcome == "close-and-redesign":
        _redesign(core, a, path, assets, repo, ref, rounds)
    elif outcome == "ask":
        core._action("report it to the user with the round evidence and ask whether to land or close and redesign")
    else:
        print(f"review range: {decision['base']}..{decision['head']} (full)")
        print("Final review brief. Compare the exact head with the base. Block only for regressions vs base, "
              "security issues, data loss, false passes, or hangs. Record any other observations as follow-ups.")
        if run := decision.get("worker_run"):
            retry = core._orch_command(a, "review-round", "--ref", ref, "--repo-name", repo, "--repo-dir", root,
                                       "--base", decision["base"], "--head", decision["head"], "--run-id", run,
                                       preserve=("assets", "catalog", "ledger"))
            core._action(f'record that review with {retry} --reviewer "$REVIEWER" --implementer "$IMPLEMENTER" '
                         '--from-report "$REVIEW_REPORT" --evidence "$REVIEW_EVIDENCE"')
        else:
            select = core._orch_command(a, "select", "--final-review", "--role", "reviewer", "--ref", ref,
                                        "--repo", repo, "--repo-dir", root, "--run-id", "auto",
                                        preserve=("assets", "catalog", "ledger"))
            core._action(f'run {select} --implementer "$IMPLEMENTER" --available "$AVAILABLE_MODELS" '
                         '--complexity "$TASK_COMPLEXITY" --risk "$REVIEW_RISK"')



def close_cap_command(core, a, ref, repo, root=None):
    return cap_command(core, a, ref, repo, root, "--close-and-redesign")



def _resume_regular_review(core, a, root, repo, ref, count, maximum):
    command = core._orch_command(a, "select", "--role", "reviewer", "--ref", ref, "--repo", repo, "--repo-dir", root,
                                 preserve=("assets", "catalog", "ledger"))
    return (f'review cap has not been reached ({count}/{maximum}); run {command} --implementer "$IMPLEMENTER" '
            '--available "$AVAILABLE_MODELS" --complexity "$TASK_COMPLEXITY" --risk "$REVIEW_RISK"')



def _range_implementer(core, a, root, repo, ref, final, base, head):
    ap = core._opt_str(a, "assets") or core.def_assets()
    path = core._opt_str(a, "ledger") or core.def_ledger(ap)
    aliases = core._repo_aliases(core._assets_at(ap))
    _, primary = core._sibling_module("orch_cap_update").authors(core, root, path, repo, ref, aliases, final, base, head, a=a)
    catalog = core.load_catalog_with_local(core._opt_str(a, "catalog") or core.DEF_CATALOG, ap)
    if isinstance(primary, str) and (model := core.resolve_implementer(catalog, primary)):
        primary = model["id"]
    return path, primary


def updated_range_action(core, a, root, repo, ref, final, base, head, *, required=False, selection_only=False):
    try:
        path, implementer = _range_implementer(core, a, root, repo, ref, final, base, head)
    except ValueError as exc:
        return str(exc)
    prefix = "review-" + head
    used = {core._runs.key(row.get("run_id")) for _, row in core._sibling_module("orch_selection_history").ranking_rows(core, path)
            if row.get("event") in ("select-receipt", "dispatch-check", "select")}
    selection = next(f"{prefix}-{n}" for n in range(1, len(used) + 2) if f"{prefix}-{n}" not in used)
    risk = core._opt_str(a, "risk") or "high"
    offers = core._opt_str(a, "available") or "@available-models.txt"
    if change := core._refs.current_change():
        ref = change.raw or ref
    common = ("--ref", ref, "--repo-dir", root, "--base", base, "--head", head)
    files = ("assets", "catalog", "ledger")
    select = core._orch_command(a, "select", "--role", "reviewer", "--final-review", "--repo", repo, *common,
                                "--implementer", implementer, "--complexity", "hard", "--risk", "high" if required else risk,
                                "--available", offers, "--run-id", selection, preserve=files)
    if selection_only:
        setup = "save current provider:model offers in available-models.txt; " if offers.startswith("@") else ""
        return f"{setup}run {select}"
    dispatch = core._orch_command(a, "dispatch-check", "--final-review", *common, "--selection", selection,
                                  "--observed", selection + ".json", preserve=files)
    record = core._orch_command(a, "review-round", "--repo-name", repo, *common, "--selection", selection,
                                "--implementer", implementer, "--from-report", selection + ".md",
                                "--evidence", selection, preserve=files)
    land = core._land_check_command(a, "--repo", root, "--repo-name", repo, "--ref", ref, "--risk", risk,
                                    "--base", base, "--head", head, omit=("repo", "repo_name", "ref", "risk", "base", "head"))
    setup = ""
    if offers.startswith("@"):
        setup = "save current provider:model offers in available-models.txt; "
        land += " --available @available-models.txt"
    return (f"{setup}run {select}; dispatch the selected reviewer for {base}..{head} (full), "
            f"save the observation in {selection}.json and the verdict in {selection}.md; "
            f"run {dispatch}; run {record}; run {land}")



def rebase_stale_action(core, a, root, repo, ref, final, tip):
    git = ("git", "-C", root)
    check = core.shlex.join((*git, "rev-parse", "HEAD"))
    command = core.shlex.join((*git, "rebase", "--onto", tip, final["base"]))
    retry = core._land_check_command(a, "--base", tip, omit=("base", "head"))
    return f'run test "$({check})" = {final["head"]} && {command} && {retry} --head "$({check})"'



def exhausted_escalation_action(core, a, ref, repo, options):
    if options["on_cap"] == "ask":
        return "report it to the user with the evidence"
    command = core._orch_command(a, "log", "--event", "friction", "--repo", repo or "$REVIEW_REPO",
                                 "--ref", ref, preserve=("assets", "ledger"))
    command = command.replace("'$REVIEW_REPO'", '"$REVIEW_REPO"')
    return ("close or park the PR, keep the base behavior, and file a redesign issue with the round evidence, "
            f'then run {command} --note "redesign: $REDESIGN_REF"')


def pending_correction(core, a, root, repo, ref, cycle):
    slot = cycle.slot
    base, head = slot["base"], slot["head"]
    selection, worker = slot.get("selection"), slot.get("worker_run")
    common = ("--ref", ref, "--repo-dir", root, "--base", base, "--head", head)
    files = ("assets", "catalog", "ledger")
    projection = core._sibling_module("orch_gate_projection")
    action = projection.project_cap(cycle.facts, selection)
    if cycle.changed and worker:
        return "run " + cap_command(core, a, ref, repo, root, "--base", base, "--head", head)
    if action == projection.Action.RECOVER:
        return updated_range_action(core, a, root, repo, ref, cycle.spend, base, head, selection_only=True)
    if action == projection.Action.DISPATCH:
        command = core._orch_command(a, "dispatch-check", "--final-review", *common, "--selection", selection,
                                     "--observed", selection + ".json", preserve=files)
        return "run " + command
    if action in (projection.Action.CONTINUE, projection.Action.REDESIGN):
        return "rerun land-check for the recorded final verdict"
    try:
        _, implementer = _range_implementer(core, a, root, repo, ref, cycle.spend, base, head)
    except ValueError as exc:
        return str(exc)
    identity = ("--selection", selection) if selection else ("--run-id", worker, "--reviewer", "$REVIEWER")
    record = core._orch_command(a, "review-round", "--repo-name", repo, *common, *identity,
                                "--implementer", implementer, "--from-report", "$REVIEW_REPORT",
                                "--evidence", "$REVIEW_EVIDENCE", preserve=files)
    for var in ("REVIEWER", "REVIEW_REPORT", "REVIEW_EVIDENCE"):
        record = record.replace("'$" + var + "'", '"$' + var + '"')
    land = core._orch_command(a, "land-check", "--repo", root, "--repo-name", repo, "--ref", ref,
                              "--base", base, "--head", head, "--risk", core._opt_str(a, "risk") or "high", preserve=files)
    return f"worker {core.shlex.quote(worker)}; run {record}; run {land}"
