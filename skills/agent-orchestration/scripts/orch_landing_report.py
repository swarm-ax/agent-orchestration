"""Landing reminders and the one-call command's final status."""

import io
from contextlib import redirect_stdout


class LandingReport:
    """Emit the advisory only after the landing gate has passed."""

    def __init__(self, gate, core, a, policy, decision):
        object.__setattr__(self, "_gate", gate)
        object.__setattr__(self, "_advisory_args", (core, a, policy, decision))

    def __getattr__(self, name):
        return getattr(self._gate, name)

    def __setattr__(self, name, value):
        setattr(self._gate, name, value)

    def passed(self, **kwargs):
        result = self._gate.passed(**kwargs)
        core, a, policy, decision = self._advisory_args

        def reminder(_decision):
            return core._sibling_module("orch_retro").retro_advisory(
                core, a, policy.assets, policy.parsed, policy.ledger_path, policy.repo, policy.now, "advise_on_land")

        core._sibling_module("orch_projection_reporting").advise(core, decision, reminder)
        return result


def land_one_call(core, a, check_landing):
    forge = core._sibling_module("orch_landing_once")
    if not a.target and (item := core.ForgeItem.parse(a.ref)):
        a.target = item.ref
    a._landing_recovery = None
    a._observed_landing = None
    manual = not (a.adapter or a.forge_state or a.clear_followup)
    output = io.StringIO()
    with redirect_stdout(output):
        try:
            if manual:
                local = type(a)(**{**vars(a), "operation": None, "target": None})
                result = check_landing(core, local)
            else:
                result = check_landing(core, a)
        except forge._LandingSettled as settled:
            print(str(settled))
            result = 0
    lines = output.getvalue().splitlines()
    if lines and ((lines[-1] in ("queued", "merged") and result == 0) or (result == 3 and "preferences.review.repo_transfers" in lines[-1])):
        print(output.getvalue(), end="")
        return result
    detail = lines.pop().removeprefix("action: ").removeprefix("hold landing; ") if lines else "landing preflight failed"
    for line in lines:
        print(line)
    retry = vars(a).get("_landing_recovery")
    if (observed := vars(a).get("_observed_landing")) and not detail.startswith("removed from the merge queue"):
        status, head = observed
        if not retry and a.head == head:
            retry = core._review_fix_command(a, core._default_repo_dir(a.repo or "."), a.repo_name, a.target, a.base, head)
        detail = f"{status} head {head} could not be confirmed against the reviewed range; {detail}"
    if manual:
        retry = core._land_check_command(a, omit=("operation", "target"))
        if result == 0:
            if land := vars(local).get("_manual_land"):
                retry = " ".join(land.split())
            detail = "no live forge adapter; use the repository landing process after local preflight"
    if not retry:
        if detail.startswith("live review range ") and "; rerun with " in detail:
            detail, retry = detail.split("; rerun with ", 1)
        elif detail.startswith("use the PR ref") and a.target:
            retry = core._land_check_command(a, "--ref", a.target, omit=("ref",))
        else:
            retry = core._land_check_command(a, "--plan", omit=("operation", "adapter", "forge_state", "target", "merge_method"))
    detail = " ".join(detail.split()).replace("; action:", ", action:")
    print(f"held: {detail}; action: {retry}")
    return 3


def fetch_reminder(core, preflight, _decision):
    if preflight.local_remote and core._git(preflight.repo_dir, "remote", "get-url", "--", preflight.local_remote)[0] == 0:
        remote = core.shlex.quote(preflight.local_remote)
        return f"run git fetch {remote} immediately before land-check to verify the current target"
    return None


def protocol_reminder(core, a, policy, entries, _decision):
    protocol = core._sibling_module("orch_protocol_advisories")
    targets = {(policy.repo, core._ledger_ref_key(policy.ref))} if policy.repo else set()
    actions = protocol.review_actions(core, a, entries, targets, policy.assets, policy.options, policy.ledger_path)
    return tuple(core._capped(message for _, state, kind, message in actions if (kind, state) != ("review-cap", "land")))


def checked_reviews(core, a, preflight, policy, decide):
    """Keep reminders before the action, but compute them only after the gate finishes."""
    gate = preflight.gate
    output = io.StringIO()
    pending = []
    gate.defer_reminder = lambda producer, prefix="advisory: ": pending.append((output.tell(), producer, prefix))
    offset = 0
    try:
        with redirect_stdout(output):
            rc = decide(core, a, preflight, policy)
        decision = getattr(gate, "landing_decision", None)
        if decision is None or rc != decision.exit_code:
            decision = core._sibling_module("orch_gate_projection").project_landing(rc)
        reporting = core._sibling_module("orch_projection_reporting")
        reporting.advise(core, decision, gate.protocol_reminder)
        for position, producer, prefix in pending:
            print(output.getvalue()[offset:position], end="")
            offset = position
            for line in reporting.reminders(core, decision, producer, prefix=prefix):
                print(line)
    finally:
        print(output.getvalue()[offset:], end="")
    router = core._sibling_module("orch_identity_shadow_router")
    return router.observe_landing_gate(core, a, preflight, policy, decision.exit_code)
