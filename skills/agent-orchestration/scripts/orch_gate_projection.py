"""Read-only projections of command decisions. No adapter or ledger access."""

from collections.abc import Callable
from dataclasses import dataclass
from enum import Enum
import re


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
    DISPATCH = "dispatch"
    HOLD = "hold"
    REPORT = "report"
    CONTINUE = "continue"
    STAGE = "stage"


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


REMINDER_UNAVAILABLE = "reminder unavailable; retry on the next run"
_PATH_ARG = r"(?:'[^']*'|[^\s;|&<>]+)"


def _valid_reminder(line):
    if type(line) is not str or not line.isprintable() or not line.strip() or "action:" in line:
        return False
    if re.search(r"(?i)\b(?:(?:token|secret|password)\s*[=:]|(?:gh[pousr]_|github_pat_|sk-|AKIA)\w{8,})", line):
        return False
    if "Traceback (most recent call last)" in line:
        return False
    line = re.sub(rf"^\d+\. git -C {_PATH_ARG} (?=(?:range-diff|diff|(?:--no-replace-objects )?show)(?: |$))", "", line)
    if re.match(r"^\d+\. orch\.py (?:--harness \S+ )?land-check --plan(?: |$)", line):
        line = re.sub(rf" --(?:adapter|forge-state|write-receipt|receipt|attestation) {_PATH_ARG}(?= |$)", "", line)
    if "orch.py " in line:
        line = re.sub(r" --(?:repo|repo-dir|ledger|assets|catalog) (?:'[^']*'|\S+)", "", line)
    return not re.search(r"""(?:^|[\s='"(])(?:/|~/|[A-Za-z]:\\)""", line)


def run_isolated_advisories(decision: DecisionProjection,
                            *advisories: Callable[[DecisionProjection], str | tuple[str, ...] | None]) -> tuple[str, ...]:
    lines = []
    for advisory in advisories:
        try:
            result = advisory(decision)
            batch = result if type(result) is tuple else (() if result is None else (result,))
            if not all(_valid_reminder(line) for line in batch):
                raise ValueError
            lines.extend(batch)
        except (Exception, SystemExit):
            lines.append(REMINDER_UNAVAILABLE)
    return tuple(lines)


def project_stop(rc):
    """A precondition failed before the requested operation could run."""
    action = Action.HOLD if rc == 3 else Action.RECOVER
    return DecisionProjection("blocked", (action.value,), (), (), action, exit_code=rc)


def project_select(kind, rc, candidate, in_place, run):
    if kind == "stage":
        action = Action.STAGE
    elif kind in ("queue_step", "hold", "ask", "gate", "stop"):
        action = Action.HOLD
    elif rc or not candidate or kind not in ("dispatch", "dispatch_reviewer", "dispatch_orchestrator"):
        action = Action.RECOVER
    else:
        action = Action.CONTINUE if in_place else Action.DISPATCH
    allowed = not rc and candidate and action in (Action.DISPATCH, Action.STAGE)
    pending = (kind,) if action in (Action.HOLD, Action.STAGE, Action.RECOVER) else ()
    return DecisionProjection(kind, pending, (), (), action, allowed, run if allowed else None, rc)


def project_dispatch(result, run):
    action = {"ok": Action.OK, "off": Action.CONTINUE, "unverified": Action.REPORT, "mismatch": Action.HOLD}[result]
    allowed = action != Action.HOLD
    evidence = (run,) if run and action == Action.OK else ()
    return DecisionProjection(result, () if allowed else ("settings",), evidence, (), action,
                              allowed, run if allowed else None, 0 if allowed else 3)


def project_landing(rc, run=None, *, approved=False):
    if rc:
        return DecisionProjection("held", ("landing",), (), (), Action.HOLD, exit_code=rc)
    if not approved:
        return DecisionProjection("settled", (), (), (), Action.DONE)
    return DecisionProjection("approved", (), (run,) if run else (), (), Action.LAND, True, run)


def project_cap(facts, selection):
    """Render only the active slot. A clean verdict still needs landing checks."""
    if facts.closed or (facts.verdict and not facts.verdict.clean):
        return Action.REDESIGN
    if facts.verdict:
        return Action.CONTINUE
    if not facts.active:
        return Action.CAP
    if any(binding.reservation == facts.active for binding in facts.bindings):
        return Action.REVIEW
    return Action.DISPATCH if selection else Action.RECOVER
