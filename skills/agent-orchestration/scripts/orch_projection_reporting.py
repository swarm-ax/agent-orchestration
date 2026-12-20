"""Render projected decisions and compare the remaining shadow consumers."""

from contextlib import redirect_stderr, redirect_stdout
from copy import copy
from io import StringIO


def reminders(core, decision, *producers, prefix=""):
    projection = core._sibling_module("orch_gate_projection")
    with redirect_stdout(StringIO()), redirect_stderr(StringIO()):
        lines = projection.run_isolated_advisories(decision, *producers)
    return tuple(("advisory: " if line == projection.REMINDER_UNAVAILABLE else prefix) + line for line in lines)


def advise(core, decision, *producers):
    for line in reminders(core, decision, *producers, prefix="advisory: "):
        print(line)


def render_action(decision):
    return decision.typed_next_action.value


def compare_projection(core, active, project, *advisories, attempt=None):
    try:
        projection = core._sibling_module("orch_gate_projection")
        decision = project(projection)
        if (render_action(decision), decision.attempt, decision.permission, decision.exit_code) != (active, attempt, False, 0):
            print("advisory: decision projection mismatch; compare the gate story with the active action")
        advise(core, decision, *advisories)
    except Exception:
        print("advisory: decision projection unavailable; retry on the next run")


def stop(core, message, rc=3):
    decision = core._sibling_module("orch_gate_projection").project_stop(rc)
    if message:
        core._action(message)
    return decision.exit_code


def render_selection(core, a, plan, gate, ref, tracked, res, decision):
    projection = core._sibling_module("orch_gate_projection")
    if rule := core._opt_str(a, "surface_rule"):
        print(f"surface: {core._rule_surface(rule)} ({rule})")
    res = core._sibling_module("orch_coordinator_routing").selection(core, a, res)
    pacing_prefix = core._sibling_module("orch_quota_pacing").ADVISORY_PREFIX
    pacing_shown = False
    if reminder := res.get("floor_reminder"):
        res["lines"].extend(reminders(core, decision, reminder, prefix="advisory: "))
    if notes := res.get("selection_notes"):
        res["lines"].extend(reminders(core, decision, notes))
    for line in res["lines"]:
        if line.startswith(pacing_prefix):
            if pacing_shown:
                continue
            pacing_shown = True
        print(line)
    if (not ref
            and any(line.startswith(("followup recorded:", "followup updated:")) and "] current-task (" in line
                    for line in res["lines"])
            and next(core._checkout_forge_remotes(core._default_repo_dir(), None), None) is not None):
        print("note: pass --ref ITEM once the item exists")
    if decision.typed_next_action in (projection.Action.STAGE, projection.Action.HOLD):
        gate.retry_after = res.get("resume_iso")
        followups = core._gate_resume_entries(gate.ap, ref, gate.retry_after)
        reason = decision.review_state if decision.review_state != "stop" else "stop-" + str(decision.exit_code)
        if tracked:
            gate.hold(reason, followups=followups)
        core._selection_action(a, plan, res["action"])
    else:
        if tracked and decision.exit_code == 0:
            gate.passed()
        core._action(res["action"])
    return decision.exit_code


def pending_approval_notes(core, catalog, assets, evaluate, available=None):
    approvals = core._approval_lists(assets)
    pending = [
        (key, entry, target, until) for key, entries in approvals.items()
        for entry, target, until, _ in core._approval_entries(catalog, key, entries)
        if target is not None and isinstance(until, str) and "bound" not in entry
    ]
    if not pending:
        return []

    baseline = evaluate(assets, False)
    notes = []
    for key, entry, target, until in pending:
        standing = {field: value for field, value in entry.items() if field not in ("until", "backstop")}
        snapshot = copy(assets)
        snapshot.update(preferences={**core._assets._preference_container(assets), key: [*approvals[key], standing]})
        alternative = evaluate(snapshot, False)
        if (alternative["rc"], alternative["action"]) != (baseline["rc"], baseline["action"]):
            shown = target
            if available is not None:
                offered = {part.strip() for pair in available for part in (pair.partition(":")[0], pair.partition(":")[2])}
                base = target.removesuffix(":*").partition("@")[0]
                if base not in offered:
                    shown = "for a discovered offer"
            notes.append(f"note: {key} {shown} ({until}) is pending; run probe to pin its reset, then rerun select")
    return core._capped(dict.fromkeys(notes))
