"""Read-only projections of command decisions. No adapter or ledger access."""

from collections.abc import Callable
from dataclasses import dataclass
from enum import Enum


class Action(Enum):
    OK = "ok"
    TRIM = "trim"
    REVIEW = "review"
    CLASSIFY = "classify"
    REDESIGN = "redesign"
    CAP = "cap"
    COMMIT = "commit"
    FIX_CI = "fix-ci"
    COMPLETE = "complete"
    DISPOSE = "dispose"
    PLAN = "plan"
    RECOVER = "recover"
    VERIFY = "verify"
    LAND = "land"
    DONE = "done"


@dataclass(frozen=True, slots=True)
class ProjectionBudget:
    used: int
    limit: int | None


@dataclass(frozen=True, slots=True)
class DecisionProjection:
    review_state: str
    pending_obligations: tuple[str, ...]
    evidence_used: tuple[str, ...]
    budget: tuple[ProjectionBudget, ...]
    typed_next_action: Action
    permission: bool = False
    attempt: str | None = None
    exit_code: int = 0


def project_scope_budget(files, lines, max_files, max_lines, flagged):
    budget = (ProjectionBudget(files, max_files), ProjectionBudget(lines, max_lines))
    over = any(b.limit is not None and b.used > b.limit for b in budget)
    pending = ("justify-or-drop",) if flagged or over else ()
    return DecisionProjection("scope", pending, ("diff",), budget, Action.TRIM if pending else Action.OK)


def project_review(outcome, run, number, limit, candidate, dirty, failed_ci):
    if candidate and outcome == "clean":
        action = Action.COMMIT
    elif number >= limit and (failed_ci or dirty or outcome not in ("clean", "nonblocking")):
        action = Action.CAP
    elif dirty and outcome in ("clean", "nonblocking"):
        action = Action.REVIEW
    elif outcome == "nonblocking":
        action = Action.DISPOSE
    elif outcome == "redesign":
        action = Action.REDESIGN
    elif outcome == "classify":
        action = Action.CLASSIFY
    elif outcome != "clean":
        action = Action.REVIEW
    else:
        action = Action.FIX_CI if failed_ci else Action.COMPLETE
    pending = () if action == Action.COMPLETE else (action.value,)
    return DecisionProjection(outcome, pending, (run,), (ProjectionBudget(number, limit),), action, attempt=run)


def project_plan(steps, ready, approved, evidence):
    if ready is None and not steps:
        action = Action.RECOVER
    elif steps or not ready:
        action = Action.PLAN
    else:
        action = Action.VERIFY if approved else Action.RECOVER
    return DecisionProjection("ready" if ready else "pending", steps or (action.value,), evidence, (), action)


def run_isolated_advisories(decision: DecisionProjection,
                            *advisories: Callable[[DecisionProjection], str | None]) -> tuple[str, ...]:
    lines = []
    for advisory in advisories:
        try:
            line = advisory(decision)
            if line is not None:
                if type(line) is not str or line.splitlines() != [line]:
                    raise ValueError
                lines.append(line)
        except (Exception, SystemExit):
            lines.append("reminder unavailable; retry on the next run")
    return tuple(lines)
