// The final-review cap cycle of one change: `transition_cap` and `fold_cap` in
// orch_gate_rule_budget.py over the cap records of orch_gate_contract.py. The caller proves which
// ranges carry the same patch; this module only decides which events may follow which.
import { isAscii, isPrintable } from "../../commands-dispatch/pycompat.ts";
import { defer } from "../review/node-round-helpers.ts";

export type CapPhase = "SPENT" | "RESERVED" | "BOUND" | "RECORDED";
export type CapEvent =
  | "INSPECT"
  | "RESERVE_CURRENT"
  | "RESERVE_NEW"
  | "BIND"
  | "REPLAY_BINDING"
  | "RECORD"
  | "REPLAY_VERDICT";
export type CapRange = Readonly<{ base: string; head: string }>;
/** The ordinary review that spent the last round. */
export type CapSpendWitness = Readonly<
  Record<"run" | "patch" | "target", string> & { coordinates: CapRange }
>;
export type CapReservation = Readonly<{ tag: "reservation"; cycle: string }> &
  Readonly<{ coordinates: CapRange; candidate: "ORIGINAL" | "FIX" }>;
export type CapBinding = Readonly<{ tag: "binding"; reservation: CapReservation }> &
  Readonly<{ selection: string; worker: string }>;
export type CapVerdict = Readonly<{ tag: "verdict"; binding: CapBinding }> &
  Readonly<{ receipt: string; clean: boolean }>;
export type CapObservation = CapReservation | CapBinding | CapVerdict;
export type CapIntent = Readonly<{
  tag: "intent";
  event: CapEvent;
  evidence: CapObservation | null;
}>;
/** An intent, or an explicit close, which no phase can refuse. */
export type CapAction = CapIntent | Readonly<{ tag: "close" }>;
export type CapEvidence = Readonly<{ position: number; receipt: string; action: CapAction }>;
export type CapFacts = Readonly<{
  tag: "facts";
  witness: CapSpendWitness;
  phase: CapPhase;
  active: CapReservation | null;
  fixOrigin: CapRange | null;
  bindings: readonly CapBinding[];
  verdict: CapVerdict | null;
  closed: boolean;
}>;
export type CapFailure = "ILLEGAL_TRANSITION" | "CLOSED" | "CONFLICTING_EVIDENCE";
export type CapRejected = Readonly<{ tag: "rejected"; facts: CapFacts; reason: CapFailure }>;
export type CapResult = CapFacts | CapRejected;

/** `_TRANSITIONS`: the phase after each event in each phase; null is an illegal transition. */
const TRANSITIONS: Readonly<Record<CapEvent, Record<CapPhase, CapPhase | null>>> = {
  INSPECT: { SPENT: "SPENT", RESERVED: "RESERVED", BOUND: "BOUND", RECORDED: "RECORDED" },
  RESERVE_CURRENT: { SPENT: null, RESERVED: "RESERVED", BOUND: "BOUND", RECORDED: null },
  RESERVE_NEW: { SPENT: "RESERVED", RESERVED: "RESERVED", BOUND: "RESERVED", RECORDED: null },
  BIND: { SPENT: null, RESERVED: "BOUND", BOUND: null, RECORDED: null },
  REPLAY_BINDING: { SPENT: null, RESERVED: null, BOUND: "BOUND", RECORDED: null },
  RECORD: { SPENT: null, RESERVED: null, BOUND: "RECORDED", RECORDED: null },
  REPLAY_VERDICT: { SPENT: null, RESERVED: null, BOUND: null, RECORDED: "RECORDED" },
};

/** Every field of a piece of evidence in a fixed order, so equal lists are equal dataclasses. */
function fields(value: CapObservation | null): string[] {
  if (value === null) return [];
  if (value.tag === "reservation") {
    const { base, head } = value.coordinates;
    return [value.tag, value.cycle, value.candidate, base, head];
  }
  if (value.tag === "binding")
    return [value.tag, value.selection, value.worker, ...fields(value.reservation)];
  return [value.tag, value.receipt, String(value.clean), ...fields(value.binding)];
}
const same = (a: CapObservation | null, b: CapObservation | null): boolean =>
  JSON.stringify(fields(a)) === JSON.stringify(fields(b));
const sameRange = (a: CapRange, b: CapRange): boolean => a.base === b.base && a.head === b.head;
const sameAction = (a: CapAction, b: CapAction): boolean =>
  a.tag === "close" || b.tag === "close"
    ? a.tag === b.tag
    : a.event === b.event && same(a.evidence, b.evidence);

/** `IdentityValue`: Python raises on blank text and control characters. */
export function checkCapIdentities(texts: readonly string[]): void {
  for (const text of texts) {
    if (!isAscii(text)) defer("non-ASCII cap identity");
    if (text.trim() === "" || !isPrintable(text)) defer("invalid cap identity");
  }
}

function check(texts: readonly string[], action?: CapAction): void {
  const evidence = action?.tag === "intent" ? action.evidence : null;
  if (evidence?.tag === "verdict" && typeof evidence.clean !== "boolean")
    defer("non-boolean cap verdict");
  checkCapIdentities([...texts, ...fields(evidence)]);
}

/** `_active_cap_binding`: the binding already recorded for the active reservation. */
export function activeCapBinding(facts: CapFacts): CapBinding | null {
  const { active } = facts;
  if (active === null) return null;
  return facts.bindings.find((binding) => same(binding.reservation, active)) ?? null;
}

function reserveNew(
  facts: CapFacts,
  evidence: CapObservation | null,
  phase: CapPhase,
): CapFacts | null {
  if (evidence?.tag !== "reservation") return null;
  const { active, fixOrigin } = facts;
  if (
    active !== null &&
    (active.cycle !== evidence.cycle || sameRange(active.coordinates, evidence.coordinates))
  )
    return null;
  if (fixOrigin !== null && evidence.candidate === "ORIGINAL") return null;
  const reused = facts.bindings.some(
    ({ reservation }) =>
      sameRange(reservation.coordinates, evidence.coordinates) && !same(reservation, evidence),
  );
  if (reused) return null;
  const origin = fixOrigin ?? (evidence.candidate === "FIX" ? evidence.coordinates : null);
  return { ...facts, phase, active: evidence, fixOrigin: origin };
}

function bind(facts: CapFacts, evidence: CapObservation | null, phase: CapPhase): CapFacts | null {
  const { active } = facts;
  if (evidence?.tag !== "binding" || active === null) return null;
  if (!same(evidence.reservation, active)) return null;
  const { worker, selection } = evidence;
  if (facts.witness.run === worker || facts.witness.run === selection) return null;
  const taken = facts.bindings.some(
    (old) =>
      !same(old.reservation, active) && (old.worker === worker || old.selection === selection),
  );
  if (taken) return null;
  const stored = activeCapBinding(facts);
  if (stored !== null && !same(stored, evidence)) return null;
  const bindings = stored === null ? [...facts.bindings, evidence] : facts.bindings;
  return { ...facts, phase, bindings };
}

/** The facts after a legal event, or null. */
function advance(facts: CapFacts, { event, evidence }: CapIntent): CapFacts | null {
  const phase = TRANSITIONS[event][facts.phase];
  if (phase === null) return null;
  const matches = (expected: CapObservation | null) =>
    evidence !== null && same(evidence, expected);
  switch (event) {
    case "INSPECT":
      return evidence === null ? facts : null;
    case "RESERVE_CURRENT":
      return matches(facts.active) ? facts : null;
    case "RESERVE_NEW":
      return reserveNew(facts, evidence, phase);
    case "BIND":
      return bind(facts, evidence, phase);
    case "REPLAY_BINDING":
      return matches(activeCapBinding(facts)) ? facts : null;
    case "RECORD":
      return evidence?.tag === "verdict" && same(evidence.binding, activeCapBinding(facts))
        ? { ...facts, phase, verdict: evidence }
        : null;
    case "REPLAY_VERDICT":
      return matches(facts.verdict) ? facts : null;
  }
}

function reject(facts: CapFacts, reason: CapFailure): CapRejected {
  return { tag: "rejected", facts, reason };
}

/** `transition_cap`: apply one verified event. A refused event returns the facts it found. */
export function transitionCap(facts: CapFacts, intent: CapIntent): CapResult {
  check([], intent);
  if (facts.closed) return reject(facts, "CLOSED");
  return advance(facts, intent) ?? reject(facts, "ILLEGAL_TRANSITION");
}

/** `fold_cap`: fold one change's evidence in ledger order, keeping the original spend witness. */
export function foldCap(witness: CapSpendWitness, history: readonly CapEvidence[]): CapResult {
  const { run, patch, target, coordinates } = witness;
  check([run, patch, target, coordinates.base, coordinates.head]);
  for (const row of history) {
    if (!Number.isSafeInteger(row.position)) defer("inexact cap position");
    check([row.receipt], row.action);
  }
  let facts: CapFacts = {
    tag: "facts",
    witness,
    phase: "SPENT",
    active: null,
    fixOrigin: null,
    bindings: [],
    verdict: null,
    closed: false,
  };
  const seen = new Map<string, CapAction>();
  const ordered = [...history].sort((a, b) => a.position - b.position);
  for (const [index, row] of ordered.entries()) {
    // The first row of a position stands for all of them, so the others must repeat it exactly.
    if (ordered[index - 1]?.position === row.position) continue;
    const twins = ordered.filter((other) => other.position === row.position);
    if (twins.some((o) => o.receipt !== row.receipt || !sameAction(o.action, row.action)))
      return reject(facts, "CONFLICTING_EVIDENCE");
    const { receipt, action } = row;
    const earlier = seen.get(receipt);
    if (earlier !== undefined) {
      if (!sameAction(earlier, action)) return reject(facts, "CONFLICTING_EVIDENCE");
      continue;
    }
    seen.set(receipt, action);
    if (action.tag === "close") {
      facts = { ...facts, closed: true };
      continue;
    }
    let result = transitionCap(facts, action);
    if (result.tag === "rejected") return result;
    // A return to a range that already has a reviewer restores that binding.
    const stored = action.event === "RESERVE_NEW" ? activeCapBinding(result) : null;
    if (stored !== null)
      result = transitionCap(result, { tag: "intent", event: "BIND", evidence: stored });
    if (result.tag === "rejected") return result;
    facts = result;
  }
  return facts;
}
