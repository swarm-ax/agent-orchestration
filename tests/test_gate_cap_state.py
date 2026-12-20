"""The cap lifecycle contract, exercised without the CLI or a ledger."""

from dataclasses import FrozenInstanceError, replace
import unittest

from tests.test_gate_contract import budget, c, core


S, R, B, V = c.CapPhase
Event = c.CapEvent
H0 = c.CapRange("base", "original")
H1 = c.CapRange("base", "correction")
H1_REBASE = c.CapRange("new-base", "rebased-correction")
WITNESS = c.CapSpendWitness("ordinary", H0, "original-patch", "main")
ORIGINAL = c.CapReservation("cycle", H0, c.CapCandidate.ORIGINAL)
FIX = c.CapReservation("cycle", H1, c.CapCandidate.FIX)
REBASE = c.CapReservation("cycle", H1_REBASE, c.CapCandidate.FIX)
BINDING = c.CapBinding(FIX, "selection-1", "worker-1")
VERDICT = c.CapVerdict(BINDING, "report-1", True)
STATES = {
    S: c.CapFacts(WITNESS),
    R: c.CapFacts(WITNESS, R, FIX, H1),
    B: c.CapFacts(WITNESS, B, FIX, H1, (BINDING,)),
    V: c.CapFacts(WITNESS, V, FIX, H1, (BINDING,), VERDICT),
}
INTENTS = {
    Event.INSPECT: c.CapIntent(Event.INSPECT),
    Event.RESERVE_CURRENT: c.CapIntent(Event.RESERVE_CURRENT, FIX),
    Event.RESERVE_NEW: c.CapIntent(Event.RESERVE_NEW, REBASE),
    Event.BIND: c.CapIntent(Event.BIND, BINDING),
    Event.REPLAY_BINDING: c.CapIntent(Event.REPLAY_BINDING, BINDING),
    Event.RECORD: c.CapIntent(Event.RECORD, VERDICT),
    Event.REPLAY_VERDICT: c.CapIntent(Event.REPLAY_VERDICT, VERDICT),
}


def row(position, event, evidence=None):
    return c.CapEvidence(position, f"row-{position}", c.CapIntent(event, evidence))


class CapBudget(unittest.TestCase):
    def test_binding_cannot_reuse_a_turn_or_selection(self):
        reserved = budget.transition_cap(STATES[B], INTENTS[Event.RESERVE_NEW])
        for selection, run in (("new", WITNESS.run), ("new", BINDING.worker), (BINDING.selection, "new")):
            action = c.CapIntent(Event.BIND, c.CapBinding(REBASE, selection, run))
            self.assertEqual(budget.transition_cap(reserved, action), c.CapRejected(reserved, c.CapFailure.ILLEGAL_TRANSITION))

    def test_corrected_budget_retains_range_and_other_checks(self):
        clear = c.CheckFacts()
        facts = c.GateObservation(c.Spend(1, 1), "family", ("family",), (), "repo", "origin",
                                  clear, clear, cap=STATES[R])
        self.assertEqual(core.combine(c.Operation.SELECT, facts), c.Denied(c.Blocker.LIMIT))
        self.assertEqual(core.combine(c.Operation.SELECT, replace(facts, final_review=True)), c.Continue())
        bound = replace(facts, cap=STATES[B])
        observed = core.evaluate_gate(c.Operation.LAND, bound).budget
        self.assertEqual((observed.remaining, observed.attempt, observed.consumed), (0, BINDING.worker, (BINDING.worker,)))
        self.assertEqual(core.combine(c.Operation.LAND, bound).obligation.key.scope, ("cycle", H1.base, H1.head))
        verdict = replace(facts, cap=STATES[V])
        self.assertEqual(core.combine(c.Operation.LAND, verdict), c.Continue())
        self.assertIsInstance(core.combine(c.Operation.LAND, replace(verdict, external=None)), c.GateHold)
        blocked = replace(STATES[V], verdict=replace(VERDICT, clean=False))
        self.assertEqual(core.combine(c.Operation.LAND, replace(facts, cap=blocked)), c.Stop(c.Blocker.BLOCKING_FINAL))

    def test_transition_matrix(self):
        cases = (
            (S, Event.INSPECT, S),
            (S, Event.RESERVE_CURRENT, None),
            (S, Event.RESERVE_NEW, R),
            (S, Event.BIND, None),
            (S, Event.REPLAY_BINDING, None),
            (S, Event.RECORD, None),
            (S, Event.REPLAY_VERDICT, None),
            (R, Event.INSPECT, R),
            (R, Event.RESERVE_CURRENT, R),
            (R, Event.RESERVE_NEW, R),
            (R, Event.BIND, B),
            (R, Event.REPLAY_BINDING, None),
            (R, Event.RECORD, None),
            (R, Event.REPLAY_VERDICT, None),
            (B, Event.INSPECT, B),
            (B, Event.RESERVE_CURRENT, B),
            (B, Event.RESERVE_NEW, R),
            (B, Event.BIND, None),
            (B, Event.REPLAY_BINDING, B),
            (B, Event.RECORD, V),
            (B, Event.REPLAY_VERDICT, None),
            (V, Event.INSPECT, V),
            (V, Event.RESERVE_CURRENT, None),
            (V, Event.RESERVE_NEW, None),
            (V, Event.BIND, None),
            (V, Event.REPLAY_BINDING, None),
            (V, Event.RECORD, None),
            (V, Event.REPLAY_VERDICT, V),
        )
        self.assertEqual({(source, event) for source, event, _ in cases},
                         {(phase, event) for phase in c.CapPhase for event in Event})
        for source, event, expected in cases:
            with self.subTest(source=source, event=event):
                facts = STATES[source]
                result = budget.transition_cap(facts, INTENTS[event])
                if expected is None:
                    self.assertEqual(result, c.CapRejected(facts, c.CapFailure.ILLEGAL_TRANSITION))
                    self.assertIs(result.facts, facts)
                elif event is Event.RESERVE_NEW:
                    self.assertEqual(result, replace(facts, phase=R, active=REBASE, fix_origin=facts.fix_origin or H1_REBASE))
                elif expected is source:
                    self.assertIs(result, facts)
                else:
                    self.assertEqual(result, STATES[expected])

    def test_fold_orders_and_deduplicates_without_moving_the_anchor(self):
        reserve = row(10, Event.RESERVE_NEW, FIX)
        bind = row(20, Event.BIND, BINDING)
        record = row(30, Event.RECORD, VERDICT)
        duplicate = replace(bind, position=40)
        result = budget.fold_cap(WITNESS, (record, duplicate, bind, reserve))
        self.assertEqual(result, STATES[V])
        self.assertIs(result.witness, WITNESS)
        with self.assertRaises(FrozenInstanceError):
            result.witness.coordinates = H1
        with self.assertRaises(FrozenInstanceError):
            result.fix_origin = H0

    def test_fold_restores_binding_only_for_its_exact_range(self):
        original_binding = c.CapBinding(ORIGINAL, "original-selection", "original-worker")
        history = (
            row(1, Event.RESERVE_NEW, ORIGINAL), row(2, Event.BIND, original_binding),
            row(3, Event.RESERVE_NEW, FIX), row(4, Event.BIND, BINDING),
            row(5, Event.RESERVE_NEW, REBASE),
        )
        rebased = budget.fold_cap(WITNESS, history)
        self.assertEqual((rebased.phase, rebased.active, rebased.fix_origin), (R, REBASE, H1))
        result = budget.fold_cap(WITNESS, (*history, row(6, Event.RESERVE_NEW, FIX)))
        self.assertEqual(result, replace(STATES[B], bindings=(original_binding, BINDING)))
        rejected = budget.fold_cap(WITNESS, (*history, row(6, Event.RESERVE_NEW, ORIGINAL)))
        self.assertEqual(rejected, c.CapRejected(rebased, c.CapFailure.ILLEGAL_TRANSITION))

    def test_conflicting_evidence_and_mismatched_replays_hold(self):
        reserve = row(1, Event.RESERVE_NEW, FIX)
        for conflict in (replace(reserve, action=INTENTS[Event.RESERVE_NEW]),
                         replace(row(1, Event.INSPECT), receipt="another-row")):
            result = budget.fold_cap(WITNESS, (reserve, conflict))
            self.assertEqual(result, c.CapRejected(STATES[S], c.CapFailure.CONFLICTING_EVIDENCE))
            self.assertEqual(result, budget.fold_cap(WITNESS, (conflict, reserve)))
        for facts, intent in (
            (STATES[B], c.CapIntent(Event.REPLAY_BINDING, replace(BINDING, worker="different"))),
            (STATES[V], c.CapIntent(Event.REPLAY_VERDICT, replace(VERDICT, clean=False))),
            (STATES[B], c.CapIntent(Event.RECORD, replace(VERDICT, binding=replace(BINDING, worker="different")))),
            (STATES[B], c.CapIntent(Event.RESERVE_NEW, replace(REBASE, cycle="different"))),
        ):
            self.assertEqual(budget.transition_cap(facts, intent), c.CapRejected(facts, c.CapFailure.ILLEGAL_TRANSITION))

    def test_explicit_close_is_a_terminal_veto_in_every_phase(self):
        for facts in STATES.values():
            closed = replace(facts, closed=True)
            for event, intent in INTENTS.items():
                with self.subTest(phase=facts.phase, event=event):
                    result = budget.transition_cap(closed, intent)
                    self.assertEqual(result, c.CapRejected(closed, c.CapFailure.CLOSED))
                    self.assertIs(result.facts, closed)
        close = c.CapEvidence(2, "close", c.CapClose())
        history = (row(1, Event.RESERVE_NEW, FIX), close)
        closed = replace(STATES[R], closed=True)
        self.assertEqual(budget.fold_cap(WITNESS, history), closed)
        self.assertEqual(budget.fold_cap(WITNESS, (*history, row(3, Event.BIND, BINDING))),
                         c.CapRejected(closed, c.CapFailure.CLOSED))
