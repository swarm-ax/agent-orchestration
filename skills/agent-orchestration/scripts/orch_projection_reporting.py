"""Compare shadow actions at the rendering boundary without directing the CLI."""


def render_action(decision):
    return decision.typed_next_action.value


def compare_projection(core, active, project, *advisories, attempt=None):
    try:
        projection = core._sibling_module("orch_gate_projection")
        decision = project(projection)
        # These three commands can describe next steps, but cannot authorize landing.
        if (render_action(decision), decision.attempt, decision.permission, decision.exit_code) != (active, attempt, False, 0):
            print("advisory: decision projection mismatch; compare the gate story with the active action")
        for line in projection.run_isolated_advisories(decision, *advisories):
            print("advisory: " + line)
    except Exception:
        print("advisory: decision projection unavailable; retry on the next run")
