"""Render review-evidence diagnostics as an advisory, read-only plan."""

import argparse
import os
import re


class Advice(str):
    """A legacy diagnostic with its commands attached for the planner."""

    def __new__(cls, message, *steps, replan=False):
        advice = super().__new__(cls, message)
        advice.steps = steps
        advice.replan = replan
        return advice


def full_advice(core, a, root, repo, ref, base, head, message):
    return Advice(message, core._review_fix_command(a, root, repo, ref, base, head))


def newer_base_advice(core, a, root, repo, ref, base, head, remote):
    command = core._review_fix_command(a, root, repo, ref, base, head)
    message = (f"the recorded review base is newer than the fetched tip. "
               f"If you have not fetched yet, run git fetch {core.shlex.quote(remote)} in {core.shlex.quote(root)}. "
               f"If the tip is current, re-review the full range {base}..{head} and record with {command}")
    return Advice(message, command)


class _PlanGate:
    def __init__(self, core, a):
        ap = core._opt_str(a, "assets") or core.def_assets()
        self.path = os.path.expanduser(core._opt_str(a, "ledger") or core.def_ledger(ap))
        self.grants = {}
        self.steps = ()
        self.replan = False
        self.action = None

    def hold(self, reason, action=None, *, record=False, detail=None):
        self.action = action
        return 3


def _steps(commands):
    print("review plan:")
    for number, command in enumerate(commands, 1):
        print(f"{number}. {command}")


def _plan_command(core, a):
    if receipt := core._opt_str(a, "receipt"):
        return core._land_check_command(a, "--plan", "--write-receipt", receipt, omit=("operation", "receipt"))
    return core._land_check_command(a, "--plan")


def review_advisory(core, gate, a, error):
    advice = error.args[0] if isinstance(error, ValueError) and error.args else error
    steps = getattr(advice, "steps", ())
    replan = getattr(advice, "replan", False)
    if isinstance(gate, _PlanGate):
        gate.steps, gate.replan = steps, replan
        return

    def inline_plan(_decision):
        commands = (*steps, _plan_command(core, a)) if replan or not steps else steps
        return ("review plan:", *(f"{number}. {command}" for number, command in enumerate(commands, 1)))

    gate.defer_reminder(inline_plan, prefix="")


def _checkout_range(core, a, root):
    base = core._review_commit(root, core._opt_str(a, "base"))
    head = core._review_commit(root, core._opt_str(a, "head") or "HEAD")
    return (base, head) if base and head else None


def _alternate_ref(core, a, preflight, policy, target):
    """Identify split labels for display. Keep each label's proofs in its own scope."""
    item = preflight.item or core.ForgeItem.parse(a.ref)
    short = re.fullmatch(r"PR-([1-9][0-9]*)", a.ref, re.IGNORECASE)
    if not item and not short:
        return None
    candidates = set()
    rows = core._review_rows(
        policy.ledger_path, policy.repo, aliases=policy.aliases, names=policy.trusted_names, strict=True,
        row_filter=lambda row: row.get("dirty") is False and (row.get("base"), row.get("head")) == target,
    )
    for row in rows:
        ref = row.get("ref")
        if not isinstance(ref, str) or ref == policy.ref:
            continue
        alternate = core.ForgeItem.parse(ref)
        if item:
            if item == alternate or ref.upper() == f"PR-{item.item_id}":
                candidates.add(ref)
        elif alternate and alternate.item_id == short[1] and core._checkout_has_forge_repo(preflight.repo_dir, alternate.repo):
            candidates.add(ref)
    return next(iter(candidates)) if len(candidates) == 1 else None


def _canonical_preflight(core, preflight, item):
    source = ("--adapter", "github") if item.repo.startswith("github.com/") else ()
    command = core._land_check_command(
        preflight.replay, "--plan", "--repo", preflight.repo_dir, "--ref", item.ref, "--target", item.ref, *source,
        omit=("repo", "ref", "base", "head", "now"),
    )
    if not source:
        command += ' --forge-state "$FORGE_STATE"'
    return command + ' --write-receipt "$LANDING_RECEIPT"'


def _verify_command(core, preflight, review_steps=()):
    # Exact committed fixes can be pinned. When the fix is still to be written, use its eventual SHA.
    new_head = not preflight.receipt_mode and any(' --head "$REVIEW_HEAD"' in step for step in review_steps)
    omit = ("repo", "head") if new_head else ("repo",)
    command = core._land_check_command(preflight.replay, "--repo", preflight.repo_dir, omit=omit)
    return command + ' --head "$REVIEW_HEAD"' if new_head else command


def _stale_update(core, a, preflight, target, policy):
    tip = preflight.target_tip
    root = preflight.repo_dir
    if not tip or core._git(root, "--no-replace-objects", "merge-base", "--is-ancestor", tip, target[1])[0] != 1:
        return None
    loaded = core._load_repo_policy(root, check_fs=False, decode_errors="strict", base_tip=tip)
    options = loaded["parsed"]
    if loaded["errors"] or options.get("Merged-result check") or policy.queue:
        return None
    if core._review_commit(root, "HEAD") != target[1]:
        return None
    git = ("git", "-C", root)
    check = core.shlex.join((*git, "rev-parse", "HEAD"))
    merge = core.shlex.join((*git, "merge", "--no-edit", "--no-ff", tip))
    # Re-evaluate the new committed range after the update. A forge read still needs the pushed head.
    opts = ("repo",) if preflight.receipt_mode else ("repo", "base", "head")
    after = core._land_check_command(preflight.replay, "--plan", "--repo", root, omit=opts)
    steps = [f'test "$({check})" = {target[1]} && {merge}']
    if preflight.receipt_mode:
        steps.append(core.shlex.join((*git, "push")))
    return (*steps, after)


def _plan_range(core, a, preflight, policy, review_evidence, review_approval):
    reporting = core._sibling_module("orch_projection_reporting")
    gate = preflight.gate
    retry = _verify_command(core, preflight)
    target = ((a.base, preflight.prepared.state["head"]) if preflight.prepared
              else _checkout_range(core, a, preflight.repo_dir))
    if not target:
        return reporting.stop(
            core, "pass --base and --head for a committed range with an ancestral base, or use a fetched target", 1)
    root = preflight.repo_dir
    rc, status = core._git(root, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=no",
                           "--ignore-submodules=none")
    if rc or status.strip():
        legacy = preflight.item is None
        ref = core._ledger_ref_key(policy.ref) if legacy else policy.ref
        rows = core._review_rows(policy.ledger_path, policy.repo, ref, aliases=policy.aliases,
                                 names=policy.trusted_names, legacy=legacy,
                                 defer_range_diff_validation=True)
        if rows and rows[-1].get("candidate_sha256"):
            candidate = core._sibling_module("orch_review_candidate")
            if action := candidate.pending_action(core, a, root, rows, *target):
                return reporting.stop(core, action, 0)
        resume = core._land_check_command(preflight.replay, "--plan", "--repo", root, omit=("repo",))
        return reporting.stop(
            core, f"review {target[0]}..{target[1]} from a clean checkout, then run {resume}", 0)
    projection = core._sibling_module("orch_gate_projection")
    if core._git(root, "--no-replace-objects", "merge-base", "--is-ancestor", *target)[0]:
        update = target[0] == preflight.target_tip and _stale_update(core, a, preflight, target, policy)
        if not update:
            return reporting.stop(
                core, "pass --base with the merge base of the target tip and the proposed --head, then rerun land-check --plan", 1)
        ready = None
    else:
        evidence, cap_recovery, cap_final = review_evidence(core, a, preflight, policy)
        ready = None if isinstance(evidence, int) else evidence.ready
        update = None
        if (ready is not None or gate.steps) and not (cap_recovery or cap_final):
            update = _stale_update(core, a, preflight, target, policy)
    steps = tuple(update or gate.steps)
    approved = False
    if ready and not steps:
        approved = not isinstance(review_approval(core, a, preflight, policy, evidence, cap_recovery), int)
    runs = tuple(row["run_id"] for row in ready or () if "run_id" in row)
    decision = projection.project_plan(steps, ready, approved, runs)
    if reminder := getattr(gate, "protocol_reminder", None):
        reporting.advise(core, decision, reminder)
    if decision.typed_next_action == projection.Action.VERIFY:
        core._action(f"run {retry} to verify landing")
    elif decision.typed_next_action == projection.Action.RECOVER:
        core._action(gate.action or f"run {retry}")
    elif update:
        _steps(decision.pending_obligations)
        core._action("follow the numbered review plan")
    else:
        alternate = _alternate_ref(core, a, preflight, policy, target)
        if alternate:
            reporting.advise(
                core, decision, lambda _: f"matching range recorded under {alternate}; keep the review and landing ref consistent")
        if not preflight.receipt_mode:
            item = core.ForgeItem.parse(a.ref) or (core.ForgeItem.parse(alternate) if alternate else None)
            if item and core._checkout_has_forge_repo(root, item.repo):
                core._action(f"run {_canonical_preflight(core, preflight, item)}")
                return decision.exit_code
        full = core._review_fix_command(a, root, policy.repo, policy.ref, *target)
        commands = gate.steps or (full,)
        after = (_plan_command(core, preflight.replay) if gate.replan
                 else _verify_command(core, preflight, commands))
        _steps((*commands, after))
        core._action("follow the numbered review plan")
    return decision.exit_code


def land_plan_cmd(core, a, landing_inputs, landing_policy, review_evidence, review_approval):
    reporting = core._sibling_module("orch_projection_reporting")
    if any(core._opt_str(a, name) for name in ("operation", "receipt", "clear_followup", "entry")):
        return reporting.stop(core, "rerun land-check --plan with preflight arguments", 1)
    a = argparse.Namespace(**vars(a))
    gate = _PlanGate(core, a)
    preflight = landing_inputs(core, a, gate_factory=lambda *args, **kwargs: gate)
    if isinstance(preflight, int):
        return reporting.stop(core, gate.action, 1)
    policy = landing_policy(core, a, preflight)
    if isinstance(policy, int):
        if policy == 0:
            return 0
        return reporting.stop(core, gate.action, 1)
    return _plan_range(core, a, preflight, policy, review_evidence, review_approval)
