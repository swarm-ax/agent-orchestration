"""Pure-Python CARB convergence evaluator and hygiene-delta classifier."""

import fnmatch
import math
import os
import subprocess

DEFAULT_HYGIENE_PATHS = ()
SURGICAL_MAX_HARD_BLOCKING = 2
SURGICAL_MAX_PROD_LOC = 150
DIVERGENCE_ROUND_LIMIT = 2
_MISSING = object()

REVIEW_BUDGET_TRANSITIONS = {
    "ordinary": {
        "clean_full": "landed_review", "clean_verified_delta": "landed_review",
        "ci_hygiene_delta": "ordinary", "converging_findings": "ordinary",
        "diverging_findings": "redesign_required", "cap_convergent": "surgical_reserved",
        "cap_divergent": "redesign_required", "bind_surgical": None,
        "surgical_clean": None, "surgical_hard_fail": None,
        "post_land_ci_delta": None, "lineage_v3_monolith": "redesign_required",
    },
    "surgical_reserved": {
        "clean_full": None, "clean_verified_delta": "landed_review",
        "ci_hygiene_delta": "surgical_reserved", "converging_findings": None,
        "diverging_findings": "redesign_required", "cap_convergent": None,
        "cap_divergent": "redesign_required", "bind_surgical": "surgical_bound",
        "surgical_clean": None, "surgical_hard_fail": None,
        "post_land_ci_delta": None, "lineage_v3_monolith": "redesign_required",
    },
    "surgical_bound": {
        "clean_full": None, "clean_verified_delta": None,
        "ci_hygiene_delta": "surgical_bound", "converging_findings": None,
        "diverging_findings": "redesign_required", "cap_convergent": None,
        "cap_divergent": "redesign_required", "bind_surgical": None,
        "surgical_clean": "final_pending", "surgical_hard_fail": "redesign_required",
        "post_land_ci_delta": None, "lineage_v3_monolith": "redesign_required",
    },
    "final_pending": {
        "clean_full": "landed_review", "clean_verified_delta": "landed_review",
        "ci_hygiene_delta": "final_pending", "converging_findings": None,
        "diverging_findings": "redesign_required", "cap_convergent": None,
        "cap_divergent": "redesign_required", "bind_surgical": None,
        "surgical_clean": "landed_review", "surgical_hard_fail": "redesign_required",
        "post_land_ci_delta": None, "lineage_v3_monolith": "redesign_required",
    },
    "landed_review": {
        "clean_full": None, "clean_verified_delta": None,
        "ci_hygiene_delta": "landed_review", "converging_findings": None,
        "diverging_findings": None, "cap_convergent": None,
        "cap_divergent": None, "bind_surgical": None,
        "surgical_clean": None, "surgical_hard_fail": None,
        "post_land_ci_delta": "final_pending", "lineage_v3_monolith": "redesign_required",
    },
    "redesign_required": {
        "clean_full": None, "clean_verified_delta": None,
        "ci_hygiene_delta": None, "converging_findings": None,
        "diverging_findings": None, "cap_convergent": None,
        "cap_divergent": None, "bind_surgical": None,
        "surgical_clean": None, "surgical_hard_fail": None,
        "post_land_ci_delta": None, "lineage_v3_monolith": None,
    },
}


def is_degraded():
    """Return True when daemon/engine execution is disabled by environment flags."""
    return os.environ.get("AO_NO_DAEMON") == "1" or os.environ.get("AO_ENGINE") == "python"


def _normalize_pattern(entry):
    value = str(entry).strip().removeprefix("./")
    if value.startswith("source:"):
        value = value.removeprefix("source:").strip().removeprefix("./")
    return value


def _extract_high_risk_patterns(policy, high_risk_patterns):
    """Extract glob/source High risk patterns while ignoring class: directives."""
    if high_risk_patterns is not None:
        raw_items = high_risk_patterns.split(";") if isinstance(high_risk_patterns, str) else high_risk_patterns
        return [_normalize_pattern(item) for item in raw_items
                if isinstance(item, str) and item.strip() and not item.strip().startswith("class:")]
    raw = (policy or {}).get("High risk")
    if not raw:
        return []
    if isinstance(raw, str):
        return [_normalize_pattern(item) for item in raw.split(";")
                if item.strip() and not item.strip().startswith("class:")]
    patterns = []
    if isinstance(raw, (list, tuple)):
        for item in raw:
            if isinstance(item, dict):
                if item.get("kind") in ("glob", "source") and isinstance(item.get("value"), str):
                    if val := _normalize_pattern(item["value"]):
                        patterns.append(val)
            elif isinstance(item, str) and item.strip() and not item.strip().startswith("class:"):
                patterns.append(_normalize_pattern(item))
    return patterns


def _matches_pattern(core, path, pattern):
    norm_path, norm_pat = path.removeprefix("./"), _normalize_pattern(pattern)
    if not norm_pat:
        return False
    if norm_pat.endswith("/"):
        return norm_path.startswith(norm_pat)
    glob_re = getattr(core, "_glob_re", None) if core is not None else None
    if glob_re is not None:
        return glob_re(norm_pat).fullmatch(norm_path) is not None
    return fnmatch.fnmatchcase(norm_path, norm_pat)


def _normalize_policy_for_matcher(policy):
    raw = (policy or {}).get("High risk")
    if not isinstance(raw, str):
        return policy
    rules = []
    for item in raw.split(";"):
        entry = item.strip()
        if not entry:
            continue
        if entry.startswith("class:"):
            rules.append({"kind": "class", "value": entry.removeprefix("class:").strip()})
        elif entry.startswith("source:"):
            rules.append({"kind": "source", "value": entry.removeprefix("source:").strip()})
        else:
            rules.append({"kind": "glob", "value": entry})
    normalized = dict(policy)
    normalized["High risk"] = rules
    return normalized


def _require_safe_ref(ref, name):
    if (
        not isinstance(ref, str)
        or not ref
        or ref.startswith("-")
        or ".." in ref
        or any(ord(ch) < 32 or ch == "\x7f" or ch.isspace() for ch in ref)
    ):
        raise ValueError(f"invalid {name} ref")
    return ref


def is_hygiene_delta(core, root, base, head, policy, *, high_risk_patterns=None):
    """Return True iff every changed file is in hygiene_paths and none is High risk."""
    if not root or not base or not head:
        return False
    try:
        base_ref = _require_safe_ref(base, "base")
        head_ref = _require_safe_ref(head, "head")
    except ValueError:
        return False
    try:
        proc = subprocess.run(
            ["git", "-C", str(root), "--no-replace-objects", "diff", "--name-only", "--no-renames", "-z", base_ref, head_ref, "--"],
            capture_output=True, text=False, timeout=5, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    if proc.returncode != 0:
        return False
    try:
        decoded = proc.stdout.decode("utf-8")
    except UnicodeDecodeError:
        return False
    files = [part for part in decoded.split("\0") if part]
    if not files:
        return False

    policy = policy or {}
    review_opts = core._map(policy.get("Review-options")) if core is not None else (policy.get("Review-options") or {})
    raw_hygiene = review_opts.get("hygiene_paths")
    hygiene_paths = DEFAULT_HYGIENE_PATHS if raw_hygiene is None else tuple(raw_hygiene)
    if not hygiene_paths:
        return False

    risk_matcher = None
    if high_risk_patterns is None and core is not None:
        matcher_policy = _normalize_policy_for_matcher(policy)
        raw_rules = matcher_policy.get("High risk")
        if isinstance(raw_rules, (list, tuple)) and any(
            isinstance(item, dict) and item.get("kind") in ("class", "source", "glob") for item in raw_rules
        ):
            risk_matcher = core._sibling_module("orch_risk_paths").risk_path_matcher(core, matcher_policy)
    risk_patterns = _extract_high_risk_patterns(policy, high_risk_patterns) if risk_matcher is None else []

    for path in files:
        if any(_matches_pattern(core, path, pat) for pat in risk_patterns):
            return False
        if risk_matcher is not None and risk_matcher(path):
            return False
        if not any(_matches_pattern(core, path, pat) for pat in hygiene_paths):
            return False
    return True


def _assert_finite_min(value, fallback, minimum, name):
    if value is _MISSING:
        return fallback
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a finite number >= {minimum}")
    if isinstance(value, float) and (not math.isfinite(value) or not value.is_integer()):
        raise ValueError(f"{name} must be an integer >= {minimum}")
    if value < minimum:
        raise ValueError(f"{name} must be a finite number >= {minimum}")
    return value


def _has_valid_patch_prod_loc(patch_prod_loc):
    if isinstance(patch_prod_loc, bool) or not isinstance(patch_prod_loc, (int, float)):
        return False
    if isinstance(patch_prod_loc, float) and not math.isfinite(patch_prod_loc):
        return False
    return patch_prod_loc >= 0


def _decide(state, event, action, charge, allow_surgical_slot, reason):
    table = REVIEW_BUDGET_TRANSITIONS.get(state)
    next_state = table.get(event) if table is not None else None
    if next_state is None:
        return {
            "event": event, "nextState": state, "action": "illegal-transition",
            "charge": 0, "allowSurgicalSlot": False, "transitionError": "illegal-transition",
            "reason": f"Illegal transition {state} -> {event}; preserving state.",
        }
    return {
        "event": event, "nextState": next_state, "action": action,
        "charge": charge, "allowSurgicalSlot": allow_surgical_slot, "reason": reason,
    }


def _evaluate_clean(inp):
    state = inp["state"]
    if state == "surgical_bound":
        return _decide(state, "surgical_clean", "final-pending", 1, False,
                       "Surgical fix passed clean; await final landing check.")
    if inp.get("isDelta"):
        if inp.get("verifiedCleanDelta") is True:
            return _decide(state, "clean_verified_delta", "land", 1, False,
                           "Verified clean delta closes without delta-at-cap trap.")
        return _decide(state, "converging_findings", "continue", 0, False,
                       "Unverified clean delta cannot land; verify delta or run a full review.")
    return _decide(state, "clean_full", "land", 1, False, "Clean review ready for landing.")


def _evaluate_surgical_bound_findings(inp):
    if inp["hardBlocking"] == 0 and not inp.get("designGap") and inp.get("structuralRegression") is not True:
        action = "land" if inp["state"] == "final_pending" else "final-pending"
        return _decide(inp["state"], "surgical_clean", action, 1, False,
                       "Surgical fix has zero hard blockers (follow-up/accepted-risk tolerated).")
    return _decide(inp["state"], "surgical_hard_fail", "redesign-required", 1, False,
                   "Surgical fix failed with hard blockers or structural gap.")


def _evaluate_step(inp):
    max_hard = _assert_finite_min(
        inp.get("surgicalMaxHardBlocking", _MISSING), SURGICAL_MAX_HARD_BLOCKING, 0, "surgicalMaxHardBlocking"
    )
    max_loc = _assert_finite_min(
        inp.get("surgicalMaxProdLoc", _MISSING), SURGICAL_MAX_PROD_LOC, 0, "surgicalMaxProdLoc"
    )
    div_limit = _assert_finite_min(
        inp.get("divergenceRoundLimit", _MISSING), DIVERGENCE_ROUND_LIMIT, 1, "divergenceRoundLimit"
    )
    state = inp["state"]
    if state == "landed_review" and inp.get("ciHygieneOnly") is True:
        return _decide(state, "post_land_ci_delta", "final-pending", 0, False,
                       "Post-land CI hygiene delta requires focused delta verification.")
    if inp.get("ciHygieneOnly") is True:
        return _decide(state, "ci_hygiene_delta", "hygiene-noop", 0, False,
                       "Mechanical CI hygiene delta carries zero review-budget charge.")
    if inp.get("lineageV3Monolith") is True:
        return _decide(state, "lineage_v3_monolith", "redesign-required", 1, False,
                       "Lineage v3 monolith requires redesign and decomposition.")
    if inp["verdict"] == "clean":
        return _evaluate_clean(inp)
    if state in ("surgical_bound", "final_pending"):
        return _evaluate_surgical_bound_findings(inp)

    streak = inp["consecutiveDivergingRounds"] + 1 if inp["newBlocking"] >= inp["resolvedBlocking"] else 0
    is_diverging = bool(inp.get("designGap")) or inp.get("structuralRegression") is True or streak >= div_limit
    at_cap = inp["round"] >= inp["maxRounds"]
    if is_diverging:
        return _decide(state, "cap_divergent" if at_cap else "diverging_findings", "redesign-required", 1, False,
                       "Divergence circuit-breaker tripped; stop and redesign.")
    if at_cap:
        patch_loc = inp.get("patchProdLoc")
        eligible = (_has_valid_patch_prod_loc(patch_loc) and inp["hardBlocking"] <= max_hard
                    and not inp.get("designGap") and inp["surgicalSlotsRemaining"] >= 1 and patch_loc <= max_loc)
        if eligible:
            if state == "surgical_reserved":
                return _decide(state, "bind_surgical", "bind-surgical", 1, True,
                               "Bind reserved bounded surgical fix slot.")
            return _decide(state, "cap_convergent", "reserve-surgical", 1, True,
                           "Convergent at cap; reserve one bounded surgical fix slot.")
        return _decide(state, "cap_divergent", "redesign-required", 1, False,
                       "At cap and ineligible for surgical fix slot.")
    return _decide(state, "converging_findings", "continue", 1, False,
                   "Findings are converging within review round budget.")


def evaluate_carb_decision(convergence_input):
    """Evaluate CARB convergence, chaining surgical_clean -> final_pending -> landed_review in one call."""
    decision = _evaluate_step(convergence_input)
    if (convergence_input.get("state") == "surgical_bound"
            and not decision.get("transitionError")
            and decision.get("nextState") == "final_pending"):
        resolved = _evaluate_step(dict(
            convergence_input, state="final_pending", verdict="clean", isDelta=False,
            hardBlocking=0, designGap=False, structuralRegression=False,
            ciHygieneOnly=False, lineageV3Monolith=False,
        ))
        resolved["resolutionChain"] = ["surgical_bound", "final_pending", resolved["nextState"]]
        return resolved
    return decision
