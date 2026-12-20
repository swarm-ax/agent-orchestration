"""Board text rendering."""

from contextlib import suppress
from datetime import datetime, timedelta, timezone
import shlex


def _board_conversation_lines(core, a, pdir, alerts, now):
    for alert in alerts[:None if core._FULL else core.CAP]:
        activity = core._ts({"ts": alert.get("last_activity_at")})
        stamp = activity or core._ts({"ts": alert["observed_at"]})
        age = max(0, int((now - stamp).total_seconds() // 60))
        label = "activity" if activity else "observed"
        plan = alert["plan"]
        recipient = alert["owning_thread"] or "unassigned"
        if not core._FULL:
            plan, recipient = core._shown(plan, 40), core._shown(recipient, 40)
        yield f"conversation: {plan}/{alert['item']} | {alert['classification']} | {label} {age}m ago | recipient {recipient}"
        if core._FULL:
            if alert["thread"]:
                yield f"  Worker ID: {alert['thread']}"
            for step in core._conversation_steps(a, pdir, [alert]):
                yield "  " + step
    if not core._FULL and len(alerts) > core.CAP:
        yield core._more(len(alerts) - core.CAP)


def _board_row_lines(core, view, cell, unreadable):
    def owner(row):
        if "reuse_decision" in row:
            return "answer available, " + cell(row["reuse_decision"])
        if row.get("owner_question_reported"):
            return "yes, already reported" + (f": {cell(row['decision'])}" if core._FULL else "")
        if row["needs"]:
            return "yes, " + cell(row["decision"])
        return "no" if row["needs"] is False else f"? ({cell(row['problem'])})"
    lines = []
    for pl, r in sorted(view.rows, key=lambda item: (
        not item[1].get("owner_question_due"), item[1]["group"] != "needs-owner",
    )):
        line = (f"{cell(pl)}: {cell(r['item'])} | {cell(r['state'])} | {cell(r['ref'])} | needs owner: {owner(r)}"
                f" | {cell(r['id'])}: {r['group']}, {r['readiness']}"
                + (" (forge done)" if r["lagging"] else "")
                + (f" ({cell(r['blockers'][0])})" if r["blockers"] and r["group"] != "needs-owner" else ""))
        if "hold" in r:
            line += " | paused"
        elif r["group"] == "needs-owner":
            route = f" | plan {shlex.quote(view.plans[pl]['path'])} | item {r['id']}"
            if not core._FULL and len(line + route) > core.PLAN_LINE_MAX:
                if len(route) > core.PLAN_LINE_MAX - 80:
                    route = " | rerun board with --full or --json for the plan path and item ID"
                line = core._shown(line, core.PLAN_LINE_MAX - len(route))
            line += route
            if "earlier_decision" in r:
                line += " | earlier decision: " + r["earlier_decision"]
            peers = r["decision_plans"]
            summary = " | owner: " + cell(peers[0]["owner"]) if peers[0].get("owner") else ""
            if len(peers) > 1:
                labels = [f"{cell(peer['plan'])}/{cell(peer['item'])}"
                          + (f" ({cell(peer['owner'])})" if peer.get("owner") else "") for peer in peers[1:]]
                summary += " | also: " + ", ".join(core._capped(labels))
            if core._FULL or len(line + summary) <= core.PLAN_LINE_MAX:
                line += summary
            else:
                line = core._shown(line, core.PLAN_LINE_MAX - len(" | see --full for owner and related plans")) + " | see --full for owner and related plans"
        with suppress(ValueError):
            if r["group"] != "needs-owner" and (decisions := core._item_decisions(r)):
                answer = f" | owner decision: {cell(decisions[-1]['text'])}"
                if not core._FULL and len(line + answer) > core.PLAN_LINE_MAX:
                    line = core._shown(line, core.PLAN_LINE_MAX - len(answer))
                line += answer
        lines.append(line)
    lines += [f"{cell(pl)}: unreadable plan file ({cell(core._safe_path(path))})" for pl, path in unreadable.items()]
    lines += [f"{cell(pl)}: no Items table in Current state" for pl in view.no_table]
    lines += [f"{cell(p['plan'])}: {cell(t['id'])} | {t['role']} | {cell(t['state'])} | {cell(t['ref'])}"
              for p in view.plans.values() for t in p["threads"]]
    return lines


def _print_board(core, a, pdir, *, view, unreadable, version_notes, version_ack, alerts, now, notes,
                 nudges, extra, decision):
    cell = (lambda t: t or "-") if core._FULL else (lambda t: core._shown(t, 50) if t else "-")
    n_threads = sum(len(p["threads"]) for p in view.plans.values())
    print(f"board: {len(view.plans)} plan(s), {len(view.rows)} item(s), {view.n_owner} need the owner"
          + (f"; {n_threads} open thread(s)" if n_threads else "")
          + (f"; {len(unreadable)} unreadable" if unreadable else ""))
    for note in core._capped(version_notes):
        print("note: " + note)
    if version_ack:
        if not core._FULL and len(version_ack) + len("acknowledge: ") > core.PLAN_LINE_MAX:
            version_ack = "rerun board with --full to show the acknowledgement command"
        print("acknowledge: " + version_ack)
    for name in core._capped(view.close_due):
        print(f"close due: {cell(name)}")
    for cmd in core._capped(view.answers.values()):
        print(core._decision_command_line("apply: ", cmd))
    earlier_lines = []
    for day, items in view.earlier_answers.items():
        note = f"{core._earlier_decision_note(day)} ({len(items)} item(s))"
        earlier_lines.append(note)
    for note in core._capped(earlier_lines):
        print(note)
    for line in _board_conversation_lines(core, a, pdir, alerts, now):
        print(line)
    lines = _board_row_lines(core, view, cell, unreadable)
    for line in core._capped(lines):
        print(line)
    for line in core._capped(
        f"{'stale' if p['stale'] else 'plan'}: {cell(p['plan'])} | updated {p['age_hours']:g}h ago"
        f" | {p['lag_count']} lagging | owner: {cell(p['owning_thread'])}" for p in view.plans.values()
        if core._FULL or p["stale"] or p["lag_count"]
    ):
        print(line)
    for line in view.backlog:
        print(line)
    for note in notes:
        print("note: " + note)
    for line in core._capped("  " + nudge["action"] for nudge in nudges.values()):
        print(line)
    if extra:
        print(core._more(extra))
    print(decision)
    return 0


def model_event_cutoff(now):
    return now - min(timedelta(hours=24), now - datetime.min.replace(tzinfo=now.tzinfo))


def recent_model_events(core, now, entries):
    earliest = model_event_cutoff(now)
    kinds = core._sibling_module("orch_selection_history").MODEL_EVENTS
    events = []
    sightings = []
    for pos, row in entries:
        kind = row["event"]
        model = row["model"] if isinstance(row.get("model"), str) else ""
        if kind in kinds and (stamp := core._ts(row)) and earliest <= stamp <= now:
            events.append((stamp, kind, model))
        if (kind == "select" and row.get("verified") is not False
                and model and isinstance(row.get("executed_model"), str)
                and (stamp := core._ts(row)) and stamp <= now):
            calibration = core._sibling_module("orch_calibration")
            if snapshot := calibration._dated_snapshot(row["executed_model"]):
                sightings.append((stamp, pos, str(row.get("provider") or ""), model, snapshot))
    previous = {}
    for stamp, _, provider, model, snapshot in sorted(sightings):
        key = provider, model
        if stamp >= earliest and key in previous and previous[key] != snapshot:
            events.append((stamp, "model-snapshot", model))
        previous[key] = snapshot
    return [(stamp.astimezone(timezone.utc).isoformat(), kind, model)
            for stamp, kind, model in sorted(set(events), reverse=True)]
