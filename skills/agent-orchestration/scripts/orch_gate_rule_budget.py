"""Pure review budget rules."""

from dataclasses import replace
from itertools import groupby
from types import MappingProxyType

import orch_gate_contract as c


def counts(identity: c.Identity, legacy_match: bool) -> bool:
    if identity.relation is c.SameItem.UNRESOLVED:
        return legacy_match
    return identity.relation is c.SameItem.SAME


def evaluate_budget(spend: c.Spend) -> c.Budget | c.Problem:
    if spend.count < 0 or spend.limit < 1:
        return c.Problem(c.GateFailure.UNKNOWN, c.Fact.COUNT if spend.count < 0 else c.Fact.LIMIT)
    remaining = max(0, spend.limit - spend.count)
    if remaining:
        return c.Budget(spend.count, remaining, c.Phase.ORDINARY, None)
    return c.Budget(spend.count, 0, c.Phase.CAPPED, c.Blocker.LIMIT)


S, R, B, V = c.CapPhase
_TRANSITIONS = MappingProxyType({
    S: MappingProxyType({
        c.CapEvent.INSPECT: S, c.CapEvent.RESERVE_CURRENT: None, c.CapEvent.RESERVE_NEW: R,
        c.CapEvent.BIND: None, c.CapEvent.REPLAY_BINDING: None, c.CapEvent.RECORD: None,
        c.CapEvent.REPLAY_VERDICT: None,
    }),
    R: MappingProxyType({
        c.CapEvent.INSPECT: R, c.CapEvent.RESERVE_CURRENT: R, c.CapEvent.RESERVE_NEW: R,
        c.CapEvent.BIND: B, c.CapEvent.REPLAY_BINDING: None, c.CapEvent.RECORD: None,
        c.CapEvent.REPLAY_VERDICT: None,
    }),
    B: MappingProxyType({
        c.CapEvent.INSPECT: B, c.CapEvent.RESERVE_CURRENT: B, c.CapEvent.RESERVE_NEW: R,
        c.CapEvent.BIND: None, c.CapEvent.REPLAY_BINDING: B, c.CapEvent.RECORD: V,
        c.CapEvent.REPLAY_VERDICT: None,
    }),
    V: MappingProxyType({
        c.CapEvent.INSPECT: V, c.CapEvent.RESERVE_CURRENT: None, c.CapEvent.RESERVE_NEW: None,
        c.CapEvent.BIND: None, c.CapEvent.REPLAY_BINDING: None, c.CapEvent.RECORD: None,
        c.CapEvent.REPLAY_VERDICT: V,
    }),
})


def _active_cap_binding(facts: c.CapFacts):
    return next((binding for binding in facts.bindings if binding.reservation == facts.active), None)


def transition_cap(facts: c.CapFacts, intent: c.CapIntent) -> c.CapResult:
    """Apply a verified event for this change. The caller proves range equivalence."""
    if facts.closed:
        return c.CapRejected(facts, c.CapFailure.CLOSED)
    phase = _TRANSITIONS[facts.phase][intent.event]
    rejected = c.CapRejected(facts, c.CapFailure.ILLEGAL_TRANSITION)
    if phase is None:
        return rejected

    active, evidence = facts.active, intent.evidence
    match intent.event:
        case c.CapEvent.INSPECT:
            return facts if evidence is None else rejected
        case c.CapEvent.RESERVE_CURRENT:
            return facts if active is not None and evidence == active else rejected
        case c.CapEvent.RESERVE_NEW:
            if not isinstance(evidence, c.CapReservation):
                return rejected
            if active and (active.cycle != evidence.cycle or active.coordinates == evidence.coordinates):
                return rejected
            if facts.fix_origin and evidence.candidate is c.CapCandidate.ORIGINAL:
                return rejected
            if any(binding.reservation.coordinates == evidence.coordinates and binding.reservation != evidence
                   for binding in facts.bindings):
                return rejected
            origin = facts.fix_origin
            if origin is None and evidence.candidate is c.CapCandidate.FIX:
                origin = evidence.coordinates
            return replace(facts, phase=phase, active=evidence, fix_origin=origin)
        case c.CapEvent.BIND:
            stored = _active_cap_binding(facts)
            if not isinstance(evidence, c.CapBinding) or evidence.reservation != active:
                return rejected
            if facts.witness.run in (evidence.worker, evidence.selection):  # run-identity-exempt: immutable canonical keys
                return rejected
            if any(old.reservation != active and (old.worker == evidence.worker or
                   (old.selection is not None and old.selection == evidence.selection)) for old in facts.bindings):
                return rejected
            if stored is not None and stored != evidence:
                return rejected
            return replace(facts, phase=phase, bindings=facts.bindings if stored else (*facts.bindings, evidence))
        case c.CapEvent.REPLAY_BINDING:
            return facts if evidence is not None and evidence == _active_cap_binding(facts) else rejected
        case c.CapEvent.RECORD:
            if isinstance(evidence, c.CapVerdict) and evidence.binding == _active_cap_binding(facts):
                return replace(facts, phase=phase, verdict=evidence)
            return rejected
        case c.CapEvent.REPLAY_VERDICT:
            return facts if evidence is not None and evidence == facts.verdict else rejected


def fold_cap(witness: c.CapSpendWitness, history: tuple[c.CapEvidence, ...]) -> c.CapResult:
    """Fold one admitted change in ledger order, retaining the original spend witness."""
    facts = c.CapFacts(witness)
    seen = {}
    ordered = sorted(history, key=lambda row: row.position)
    for _, group in groupby(ordered, key=lambda row: row.position):
        row = next(group)
        if any(other != row for other in group):
            return c.CapRejected(facts, c.CapFailure.CONFLICTING_EVIDENCE)
        if row.receipt in seen:
            if seen[row.receipt] != row.action:
                return c.CapRejected(facts, c.CapFailure.CONFLICTING_EVIDENCE)
            continue
        seen[row.receipt] = row.action
        if isinstance(row.action, c.CapClose):
            facts = replace(facts, closed=True)
            continue
        result = transition_cap(facts, row.action)
        if isinstance(result, c.CapRejected):
            return result
        if row.action.event is c.CapEvent.RESERVE_NEW and (stored := _active_cap_binding(result)):
            result = transition_cap(result, c.CapIntent(c.CapEvent.BIND, stored))
            if isinstance(result, c.CapRejected):
                return result
        facts = result
    return facts


def cap_budget(budget, facts, operation, final_review=False):
    """Only a pending final selection or exact verdict can advance beyond the limit."""
    if facts.closed:
        return c.Stop(c.Blocker.REDESIGN)
    if not budget.capped or not facts.active:
        return budget
    if isinstance(transition_cap(facts, c.CapIntent(c.CapEvent.INSPECT)), c.CapRejected):
        return c.Problem(c.GateFailure.UNKNOWN, c.Fact.LEDGER)
    if facts.verdict and not facts.verdict.clean:
        return c.Stop(c.Blocker.BLOCKING_FINAL)
    active = _active_cap_binding(facts)
    consumed = tuple(binding.worker for binding in facts.bindings)
    attempt = active.worker if active else facts.active.coordinates.head
    denial = None
    obligations = ()
    if operation is c.Operation.SELECT:
        if not final_review or facts.phase != R:
            denial = c.Blocker.LIMIT
    elif not facts.verdict:
        coords = facts.active.coordinates
        key = c.Key(c.ObligationKind.COVERAGE, (facts.active.cycle, coords.base, coords.head), (attempt,))
        obligations = (c.Obligation(key, attempt, 0),)
    return replace(budget, denial=denial, attempt=attempt, consumed=consumed, obligations=obligations)
