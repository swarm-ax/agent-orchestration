"""Plan item overlap policy: one active owner per issue or PR ref (#492)."""

import itertools
import os

MODES = ("off", "advisory", "hold")


def overlap_mode(core, assets):
    mode = core._preference(assets, "plans.overlap", "advisory")
    if mode not in MODES:
        raise ValueError(f"set preferences.plans.overlap to off, advisory or hold (found {core._shown(str(mode), 30)})")
    return mode


def _ref_keys(queries, ref, repo):
    """Canonical `owner/repo#N` keys; a bare `#N` is scoped only to the plan's declared Repo:."""
    keys = set()
    for (kind, ref_repo, number, _), _raw in queries.extract_plan_refs(ref):
        if kind == "repo_number":
            keys.add(f"{ref_repo}#{number}")
        elif kind == "number" and repo:
            keys.add(f"{repo.lower()}#{number}")
    return keys


def _active_claims(core, queries, plan, options, receipts):
    """(key, item, step) for rows in progress or holding an unsettled reservation; closed and paused rows never claim."""
    repo = core._plan_repo(plan, {"default_repo": None})
    reserved = {record["item"]: record["step"] for _, record in core._pending_dispatch(receipts, plan, options)}
    for row in core._item_rows(plan):
        if row["id"] in reserved or (core._state_kind(row["state"], options) == "in-progress"
                                     and not core.plan_hold(plan, ref=row["id"])):
            for key in sorted(_ref_keys(queries, row.get("ref", ""), repo)):
                yield key, row["id"], reserved.get(row["id"])


def _other_plans(core, queries, a, ap, path, problem):
    pdir = core._plans_dir(a, ap)
    try:
        names = os.listdir(pdir)
    except FileNotFoundError:
        return
    plans = core._sibling_module("orch_plans")
    for name, plan_file, _ in core._board_paths(pdir, names):
        if not plan_file or os.path.realpath(plan_file) == os.path.realpath(path):
            continue
        try:
            other = core._read_plan(plan_file)
        except (OSError, ValueError):
            problem(name, "cannot be read; fix its access")
            continue
        if not other["span"] or other["closed"]:
            continue
        try:
            queries.validate_item_markers(other)
            queries.validate_single_current_state(other["plain"], plans=plans)
            queries.validate_single_items_table(other, plans=plans)
        except ValueError as exc:
            problem(name, f"is ambiguous ({exc}); fix the plan")
            continue
        try:
            receipts = core._dispatch_receipts(plan_file)
        except (OSError, ValueError):
            problem(name, "has unreadable dispatch receipts; restore its .dispatch.json")
            receipts = {}
        yield name, other, receipts


def check_new_reservation(core, a, plan, row, options, assets, ap):
    """Print advisory overlaps or raise ValueError when `hold` forbids reserving `row`."""
    mode = overlap_mode(core, assets)
    queries = core._sibling_module("orch_plan_queries")
    mine = _ref_keys(queries, row.get("ref", ""), core._plan_repo(plan, {"default_repo": None}))
    if mode == "off" or not mine:
        return

    def problem(name, reason):
        text = f"plan {core._shown(name, 60)}.md {reason}"
        if mode == "hold":
            raise ValueError(f"overlap (hold): {text}, or set preferences.plans.overlap to advisory or off")
        print(f"note: overlap check is incomplete because {text}")

    own = os.path.splitext(os.path.basename(plan["path"]))[0]
    sources = itertools.chain([(own, plan, core._dispatch_receipts(plan["path"]))],
                              _other_plans(core, queries, a, ap, plan["path"], problem))
    for name, source, receipts in sources:
        try:
            claims = list(_active_claims(core, queries, source, options, receipts))
        except core.PauseStateError:
            if source is plan:
                raise
            problem(name, "has a malformed orch:paused marker; fix it")
            continue
        for key, item, step in claims:
            if key not in mine or (source is plan and item == row["id"]):
                continue
            where = f"plan {core._shown(name, 60)} item {core._shown(item, 60)}"
            if mode == "advisory":
                print(f"overlap (advisory): {core._shown(key, 60)} is also active in {where}")
                continue
            fix = (f"retire its unrecorded dispatch with {core._item_action(a, None, source['path'], item, '--dispatch', step, '--abandon-dispatch')}"
                   if step else "finish it")
            raise ValueError(f"overlap (hold): {core._shown(key, 60)} is active in {where}; {fix}, "
                             "or set preferences.plans.overlap to advisory or off")
